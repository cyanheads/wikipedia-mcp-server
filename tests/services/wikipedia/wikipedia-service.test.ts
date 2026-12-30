/**
 * @fileoverview Tests for WikipediaService initialization, language validation, HTTP error
 * handling, and data-mapping logic.
 * @module tests/services/wikipedia/wikipedia-service.test
 */

import { readFileSync } from 'node:fs';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { createFetchMock, createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { decodeCursor, encodeCursor, logger } from '@cyanheads/mcp-ts-core/utils';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { escapeMarkdownOutsideBlocks } from '@/mcp-server/tools/utils/escape-markdown.js';
import {
  articleTableRead,
  articleUrl,
  buildBaseUrl,
  DATA_TABLE_MAX_BYTES,
  type EditionIndex,
  extractReferences,
  GEOSEARCH_MAX_LIMIT,
  getWikipediaService,
  htmlSectionToPlainText,
  initWikipediaService,
  isBlankTitle,
  isInvalidTitle,
  isMalformedLanguage,
  LEAD_SECTION_TITLE,
  parseSiteMatrix,
  redirectInfo,
  referencesContinuation,
  resolvesWithoutRedirect,
  type ScriptVariant,
  SEARCH_MAX_LIMIT,
  SEARCH_RESULT_WINDOW,
  SEARCH_SORTS,
  splitArticleIntoSections,
  tocLineToPlainText,
  tocSectionIndex,
  WikipediaService,
} from '@/services/wikipedia/wikipedia-service.js';
import { readBackText } from '../../helpers/commonmark.js';
import { expectLinearGrowth } from '../../helpers/cpu-growth.js';
import { listFixture, mercurySummary } from '../../helpers/list-fixtures.js';
import { ZH_VARIANTS } from '../../helpers/zh-variants.js';

/**
 * `apiGet` is the private fetch seam every public method funnels through. Spying on it needs the
 * method declared as a function: `vi.spyOn` narrows its key parameter to the callable properties of
 * the object it is handed, so an `{ apiGet: unknown }` cast leaves it with none to choose from.
 */
type PrivateApiGet = { apiGet: (...args: unknown[]) => Promise<unknown> };

const mockConfig = {} as AppConfig;
const TEST_USER_AGENT =
  'wikipedia-mcp-server/test (https://github.com/cyanheads/wikipedia-mcp-server)';

/** In-memory StorageService stand-in; the backing map is cleared before every test. */
const storageBacking = new Map<string, unknown>();
const mockStorage = {
  get: async (key: string) => storageBacking.get(key) ?? null,
  set: async (key: string, value: unknown) => {
    storageBacking.set(key, value);
  },
} as unknown as StorageService;

/**
 * Edition index the tests resolve hosts against. Covers a plain edition, a langcode≠subdomain
 * pair (`gsw` → `als`), a closed edition (`aa`), and an edition the pre-sitematrix allowlist
 * rejected (`ht`).
 */
const TEST_EDITION_INDEX: EditionIndex = {
  hosts: {
    en: 'https://en.wikipedia.org',
    es: 'https://es.wikipedia.org',
    fr: 'https://fr.wikipedia.org',
    de: 'https://de.wikipedia.org',
    ht: 'https://ht.wikipedia.org',
    als: 'https://als.wikipedia.org',
    gsw: 'https://als.wikipedia.org',
    aa: 'https://aa.wikipedia.org',
    'bat-smg': 'https://bat-smg.wikipedia.org',
    simple: 'https://simple.wikipedia.org',
  },
  fetchedAt: '2026-07-29T00:00:00.000Z',
};

/**
 * Initialize the service with the sitematrix fetch stubbed, so no test in this file reaches the
 * network for the edition index.
 */
function initService(baseUrl?: string): WikipediaService {
  initWikipediaService(mockConfig, mockStorage, TEST_USER_AGENT, baseUrl);
  const svc = getWikipediaService();
  vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue(TEST_EDITION_INDEX);
  return svc;
}

beforeEach(() => {
  storageBacking.clear();
});

/**
 * Silence and record `logger.warning` for one test. `vi.spyOn` hands back the *existing* spy when
 * one is already installed, so the recorded calls have to be cleared per test and the original
 * restored afterwards — otherwise a later test reads an earlier one's warning.
 */
function captureWarnings() {
  const spy = vi.spyOn(logger, 'warning').mockImplementation(() => undefined);
  spy.mockClear();
  onTestFinished(() => {
    spy.mockRestore();
  });
  return spy;
}

it.each(['', ' colspan="0" rowspan="0"', ' colspan="bad" rowspan="bad"'])(
  'characterizes absent or invalid spans as one cell: %s',
  (attributes) => {
    expect(
      htmlSectionToPlainText(
        `<table class="wikitable"><tr><th>A</th><th>B</th></tr><tr><td${attributes}>X</td><td>Y</td></tr></table>`,
      ),
    ).toBe('| A | B |\n| --- | --- |\n| X | Y |');
  },
);

describe('WikipediaService init/accessor', () => {
  beforeEach(() => {
    initService();
  });

  it('getWikipediaService returns the initialized instance', () => {
    const svc = getWikipediaService();
    expect(svc).toBeInstanceOf(WikipediaService);
  });
});

describe('WikipediaService language validation', () => {
  beforeEach(() => {
    initService();
  });

  it('rejects an invalid language code with ValidationError', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    // The structural check runs during host resolution inside restGet, before any lookup.
    await expect(
      svc.restGet('not_a_valid_BCP47!!!', '/page/summary/Test', ctx),
    ).rejects.toMatchObject({ message: expect.stringContaining('Invalid language code') });
  });

  it('rejects a structurally valid but non-existent Wikipedia edition (issue #6)', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    // 'xx' is valid BCP 47 but has no Wikipedia edition.
    // Without the edition check this would burn the whole retry ladder before failing.
    await expect(svc.restGet('xx', '/page/summary/Test', ctx)).rejects.toMatchObject({
      message: expect.stringContaining('does not exist on Wikipedia'),
    });
  });

  it('accepts valid 2-char language codes', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    // 'fr' is valid — host resolution should not throw. The call may resolve (live
    // network) or reject with a network/API error, but never with a language
    // validation error. Use Promise.allSettled to inspect the outcome either way.
    const [result] = await Promise.allSettled([svc.restGet('fr', '/page/summary/Python', ctx)]);
    if (result.status === 'rejected') {
      expect(result.reason).not.toMatchObject({
        message: expect.stringContaining('Invalid language code'),
      });
    }
    // If resolved, language validation passed — nothing more to assert.
  });
});

describe('isMalformedLanguage — structural gate', () => {
  it('accepts 2- and 3-letter codes and hyphenated variants', () => {
    for (const code of ['en', 'gsw', 'zh-min-nan', 'be-tarask', 'roa-rup', 'map-bms']) {
      expect(isMalformedLanguage(code)).toBe(false);
    }
  });

  it('accepts "simple", a live edition longer than three letters', () => {
    // simple.wikipedia.org is a language row in the sitematrix, not a special; a 2–3 character
    // first-subtag bound rejected it outright and made the edition unreachable.
    expect(isMalformedLanguage('simple')).toBe(false);
  });

  it('rejects codes that cannot name an edition on shape alone', () => {
    for (const code of ['', 'e', 'not_a_code!!', 'toolongsubtag', 'en_US', 'en-']) {
      expect(isMalformedLanguage(code)).toBe(true);
    }
  });
});

describe('buildBaseUrl — compose vs single-instance override (issue #16)', () => {
  it('composes a per-language host when no override is set', () => {
    expect(buildBaseUrl('en')).toBe('https://en.wikipedia.org');
    expect(buildBaseUrl('als')).toBe('https://als.wikipedia.org');
  });

  it('rejects a nonexistent edition in compose mode', () => {
    expect(() => buildBaseUrl('zz')).toThrow('does not exist on Wikipedia');
  });

  it('uses the override verbatim and ignores language when set', () => {
    expect(buildBaseUrl('en', 'https://wiki.example.com')).toBe('https://wiki.example.com');
    // Language is not validated in override mode — any code maps to the one fixed host.
    expect(buildBaseUrl('zz', 'https://wiki.example.com')).toBe('https://wiki.example.com');
  });

  it('strips a trailing slash from the override', () => {
    expect(buildBaseUrl('en', 'https://wiki.example.com/')).toBe('https://wiki.example.com');
  });
});

describe('WikipediaService.isUnknownEdition — edition-check scoping (issues #16, #18, #26)', () => {
  it('flags a structurally-valid code that names no Wikipedia edition in compose mode', async () => {
    const svc = initService();
    const ctx = createMockContext();
    expect(await svc.isUnknownEdition('zz', ctx)).toBe(true);
    expect(await svc.isUnknownEdition('fr', ctx)).toBe(false);
    expect(await svc.isUnknownEdition('als', ctx)).toBe(false);
  });

  it('flags a malformed code without consulting the registry', async () => {
    const svc = initService();
    const ctx = createMockContext();
    expect(await svc.isUnknownEdition('not_a_code!!', ctx)).toBe(true);
  });

  it('accepts a real edition the pre-sitematrix allowlist rejected (issue #26)', async () => {
    const svc = initService();
    const ctx = createMockContext();
    // ht.wikipedia.org answers HTTP 200; the hand-maintained allowlist called it nonexistent.
    expect(await svc.isUnknownEdition('ht', ctx)).toBe(false);
  });

  it('rejects the phantom "hat" entry the allowlist waved through (issue #26)', async () => {
    const svc = initService();
    const ctx = createMockContext();
    // Haitian Creole is served at ht.wikipedia.org; "hat" is no subdomain at all.
    expect(await svc.isUnknownEdition('hat', ctx)).toBe(true);
    // The fallback set must not carry it either, or a degraded run reintroduces the bug.
    expect(() => buildBaseUrl('hat')).toThrow('does not exist on Wikipedia');
  });

  it('accepts the MediaWiki language code of a langcode≠subdomain edition (issue #24)', async () => {
    const svc = initService();
    const ctx = createMockContext();
    // Alemannic: code "gsw", edition on "als". Both spellings resolve to the same host.
    expect(await svc.isUnknownEdition('gsw', ctx)).toBe(false);
    expect(await svc.editionHost('gsw', ctx)).toBe('https://als.wikipedia.org');
    expect(await svc.editionHost('als', ctx)).toBe('https://als.wikipedia.org');
  });

  it('accepts "simple" through both the registry and the offline set', async () => {
    const svc = initService();
    const ctx = createMockContext();
    expect(await svc.isUnknownEdition('simple', ctx)).toBe(false);
    expect(await svc.editionHost('simple', ctx)).toBe('https://simple.wikipedia.org');
    expect(buildBaseUrl('simple')).toBe('https://simple.wikipedia.org');
  });

  it('accepts a closed edition — read-only is not gone', async () => {
    const svc = initService();
    const ctx = createMockContext();
    expect(await svc.isUnknownEdition('aa', ctx)).toBe(false);
  });

  it('skips the edition check when a single-instance override is configured', async () => {
    const svc = initService('https://wiki.example.com');
    const ctx = createMockContext();
    // A custom host may serve any editions, so nothing is treated as unknown.
    expect(await svc.isUnknownEdition('zz', ctx)).toBe(false);
    expect(await svc.isUnknownEdition('fr', ctx)).toBe(false);
  });

  it('does not fetch the sitematrix in single-instance override mode', async () => {
    const svc = initService('https://wiki.example.com');
    const ctx = createMockContext();
    await svc.isUnknownEdition('fr', ctx);
    expect(svc.fetchEditionIndex).not.toHaveBeenCalled();
    expect(await svc.editionHost('fr', ctx)).toBeUndefined();
  });
});

describe('parseSiteMatrix — sitematrix parsing (issue #26)', () => {
  const matrix = {
    sitematrix: {
      count: 1072,
      '0': {
        code: 'aa',
        name: 'Qafár af',
        // A closed edition — its host still answers, so it stays in the index.
        site: [
          { url: 'https://aa.wikipedia.org', code: 'wiki', closed: true },
          { url: 'https://aa.wiktionary.org', code: 'wiktionary', closed: true },
        ],
      },
      '1': {
        code: 'gsw',
        name: 'Alemannisch',
        site: [{ url: 'https://als.wikipedia.org', code: 'wiki' }],
      },
      '2': {
        code: 'simple',
        name: 'Simple English',
        site: [{ url: 'https://simple.wikipedia.org', code: 'wiki' }],
      },
      // No Wikipedia edition — only sibling projects.
      '3': {
        code: 'xyz',
        name: 'No Wiki',
        site: [{ url: 'https://xyz.wiktionary.org', code: 'wiktionary' }],
      },
      // Malformed url for one language must not discard the rest of the matrix.
      '4': { code: 'bad', name: 'Bad', site: [{ url: 'not a url', code: 'wiki' }] },
    },
  };

  it('indexes each edition by subdomain and by MediaWiki language code', () => {
    const index = parseSiteMatrix(matrix);
    expect(index.hosts.als).toBe('https://als.wikipedia.org');
    expect(index.hosts.gsw).toBe('https://als.wikipedia.org');
  });

  it('keeps closed editions', () => {
    expect(parseSiteMatrix(matrix).hosts.aa).toBe('https://aa.wikipedia.org');
  });

  it('keeps simple.wikipedia.org, which the matrix lists as a language rather than a special', () => {
    expect(parseSiteMatrix(matrix).hosts.simple).toBe('https://simple.wikipedia.org');
  });

  it('skips languages with no wikipedia edition and unparseable hosts', () => {
    const { hosts } = parseSiteMatrix(matrix);
    expect(hosts.xyz).toBeUndefined();
    expect(hosts.bad).toBeUndefined();
  });

  it('ignores the count sibling and stamps fetchedAt', () => {
    const index = parseSiteMatrix(matrix);
    expect(index.hosts.count).toBeUndefined();
    expect(Date.parse(index.fetchedAt)).not.toBeNaN();
  });

  it('throws when the response lists no editions rather than returning an empty index', () => {
    expect(() => parseSiteMatrix({ sitematrix: { count: 0 } })).toThrow('no language editions');
  });
});

describe('WikipediaService edition index — cache and fallback (issue #26)', () => {
  it('persists a fetched index to storage and reuses it without refetching', async () => {
    const svc = initService();
    const ctx = createMockContext();

    await svc.isUnknownEdition('ht', ctx);
    expect(svc.fetchEditionIndex).toHaveBeenCalledTimes(1);
    expect(storageBacking.get('wikipedia/edition-index')).toMatchObject({
      hosts: expect.objectContaining({ ht: 'https://ht.wikipedia.org' }),
    });

    // Second call is served by the process memo.
    await svc.isUnknownEdition('fr', ctx);
    expect(svc.fetchEditionIndex).toHaveBeenCalledTimes(1);
  });

  it('reads a warm storage entry instead of fetching', async () => {
    storageBacking.set('wikipedia/edition-index', TEST_EDITION_INDEX);
    const svc = initService();
    const ctx = createMockContext();

    expect(await svc.isUnknownEdition('ht', ctx)).toBe(false);
    expect(svc.fetchEditionIndex).not.toHaveBeenCalled();
  });

  it('issues one fetch for concurrent resolutions', async () => {
    const svc = initService();
    const ctx = createMockContext();

    await Promise.all([
      svc.isUnknownEdition('fr', ctx),
      svc.isUnknownEdition('de', ctx),
      svc.isUnknownEdition('ht', ctx),
    ]);
    expect(svc.fetchEditionIndex).toHaveBeenCalledTimes(1);
  });

  it('falls back to the offline edition set when the sitematrix fetch fails', async () => {
    initWikipediaService(mockConfig, mockStorage, TEST_USER_AGENT);
    const svc = getWikipediaService();
    const fetchSpy = vi
      .spyOn(svc, 'fetchEditionIndex')
      .mockRejectedValue(new Error('sitematrix unreachable'));
    const ctx = createMockContext();

    // The guard still rejects a nonexistent subdomain rather than opening the gate.
    expect(await svc.isUnknownEdition('zz', ctx)).toBe(true);
    // And a code in the offline set still resolves rather than failing every call.
    expect(await svc.isUnknownEdition('fr', ctx)).toBe(false);
    // The failure suppresses further attempts for a window instead of refetching per call.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // A real edition absent from the incomplete offline set is the cost of the degraded path.
    expect(await svc.isUnknownEdition('ht', ctx)).toBe(true);
    expect(await svc.editionHost('gsw', ctx)).toBeUndefined();
  });

  it('refetches when storage holds an index with no hosts', async () => {
    storageBacking.set('wikipedia/edition-index', { hosts: {}, fetchedAt: 'x' });
    const svc = initService();
    const ctx = createMockContext();

    expect(await svc.isUnknownEdition('ht', ctx)).toBe(false);
    expect(svc.fetchEditionIndex).toHaveBeenCalledTimes(1);
  });

  it('refetches and warns when the storage read throws', async () => {
    const warned = captureWarnings();
    const throwingStorage = {
      get: async () => {
        throw new Error('storage backend offline');
      },
      set: async (key: string, value: unknown) => {
        storageBacking.set(key, value);
      },
    } as unknown as StorageService;
    initWikipediaService(mockConfig, throwingStorage, TEST_USER_AGENT);
    const svc = getWikipediaService();
    vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue(TEST_EDITION_INDEX);
    const ctx = createMockContext();

    // An unreadable cache degrades to a refetch, not to a failed call.
    expect(await svc.isUnknownEdition('ht', ctx)).toBe(false);
    expect(svc.fetchEditionIndex).toHaveBeenCalledTimes(1);

    expect(warned).toHaveBeenCalledWith(
      expect.stringContaining('unreadable from storage'),
      expect.anything(),
    );
    const [, payload] = warned.mock.calls[0] ?? [];
    // The correlation fields survive, and the underlying failure reaches the emitted line —
    // `withExtra` rides `extra`, which the logger flattens into the same field the old context
    // spread wrote directly.
    expect(payload).toMatchObject({ requestId: ctx.requestId });
    expect(JSON.stringify(payload)).toContain('storage backend offline');
  });

  it('serves the index from the memo and warns when persisting it fails', async () => {
    const warned = captureWarnings();
    const readOnlyStorage = {
      get: async (key: string) => storageBacking.get(key) ?? null,
      set: async () => {
        throw new Error('storage is read-only');
      },
    } as unknown as StorageService;
    initWikipediaService(mockConfig, readOnlyStorage, TEST_USER_AGENT);
    const svc = getWikipediaService();
    vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue(TEST_EDITION_INDEX);
    const ctx = createMockContext();

    // A failed write is memo-only, not a failed resolution — and the second call is still served
    // from the memo rather than refetching.
    expect(await svc.isUnknownEdition('gsw', ctx)).toBe(false);
    expect(await svc.editionHost('gsw', ctx)).toBe('https://als.wikipedia.org');
    expect(svc.fetchEditionIndex).toHaveBeenCalledTimes(1);

    expect(warned).toHaveBeenCalledWith(
      expect.stringContaining('could not be persisted'),
      expect.anything(),
    );
    const [, payload] = warned.mock.calls[0] ?? [];
    expect(payload).toMatchObject({ requestId: ctx.requestId });
    expect(JSON.stringify(payload)).toContain('storage is read-only');
  });

  it('warns with the upstream failure detail when the sitematrix fetch fails', async () => {
    const warned = captureWarnings();
    initWikipediaService(mockConfig, mockStorage, TEST_USER_AGENT);
    const svc = getWikipediaService();
    vi.spyOn(svc, 'fetchEditionIndex').mockRejectedValue(new Error('sitematrix unreachable'));
    const ctx = createMockContext();

    await svc.isUnknownEdition('fr', ctx);

    expect(warned).toHaveBeenCalledWith(
      expect.stringContaining('sitematrix unavailable'),
      expect.anything(),
    );
    const [, payload] = warned.mock.calls[0] ?? [];
    expect(payload).toMatchObject({ requestId: ctx.requestId });
    expect(JSON.stringify(payload)).toContain('sitematrix unreachable');
  });

  it('forwards expectedStatuses from restGet to the fetch layer', async () => {
    const svc = initService();
    const ctx = createMockContext();
    const spy = vi
      .spyOn(svc as unknown as PrivateApiGet, 'apiGet')
      .mockResolvedValue({ extract: 'x' });

    await svc.restGet('en', '/page/summary/Test', ctx, { expectedStatuses: [404] });
    expect(spy.mock.calls[0]?.[4]).toEqual({ expectedStatuses: [404] });
  });

  it('resolves request hosts from the registry, including a langcode≠subdomain code', async () => {
    const svc = initService();
    const ctx = createMockContext();
    const fetchSpy = vi
      .spyOn(svc as unknown as PrivateApiGet, 'apiGet')
      .mockResolvedValue({ query: { pages: {} } });

    await svc.actionGet('gsw', { action: 'query' }, ctx).catch(() => undefined);
    expect(fetchSpy.mock.calls[0]?.[0]).toContain('https://als.wikipedia.org/w/api.php');
  });

  it('answers an inherited Object property name as no edition at all', async () => {
    const svc = initService();
    const ctx = createMockContext();
    // `editionHost` takes caller-supplied codes, so a prototype key must not read back as a host.
    expect(await svc.editionHost('constructor', ctx)).toBeUndefined();
    expect(await svc.editionHost('__proto__', ctx)).toBeUndefined();
  });
});

/**
 * A sitematrix slice in the live response's shape: one row per language, its Wikipedia site under
 * `code: 'wiki'`. `be-x-old` is listed the way the live matrix lists it — a language with no wiki
 * of its own — so the parser skips it and only the legacy-code table can resolve it.
 */
function siteMatrixOf(rows: ReadonlyArray<readonly [code: string, subdomain?: string]>) {
  const sitematrix: Record<string, unknown> = { count: rows.length + 1 };
  rows.forEach(([code, subdomain = code], i) => {
    sitematrix[String(i)] = {
      code,
      name: code,
      site: [{ url: `https://${subdomain}.wikipedia.org`, code: 'wiki' }],
    };
  });
  sitematrix[String(rows.length)] = { code: 'be-x-old', name: 'be-x-old', site: [] };
  return { sitematrix };
}

const LEGACY_TARGETS_MATRIX = siteMatrixOf([
  ['en'],
  ['zh'],
  ['no'],
  ['be-tarask'],
  ['eml'],
  ['gsw', 'als'],
]);

describe('WikipediaService edition registry — legacy language codes (issue #80)', () => {
  it('keys nb, be-x-old, and egl to the editions they name, and not zh-cn or zh-tw', () => {
    const { hosts } = parseSiteMatrix(LEGACY_TARGETS_MATRIX);
    expect(hosts.nb).toBe('https://no.wikipedia.org');
    expect(hosts['be-x-old']).toBe('https://be-tarask.wikipedia.org');
    expect(hosts.egl).toBe('https://eml.wikipedia.org');
    // Script variants of zh, routed to zh.wikipedia.org by the interwiki map but no edition.
    expect(hosts['zh-cn']).toBeUndefined();
    expect(hosts['zh-tw']).toBeUndefined();
  });

  it('leaves a legacy code out when the edition it names is not listed', () => {
    const { hosts } = parseSiteMatrix(siteMatrixOf([['en'], ['eml']]));
    expect(hosts.egl).toBe('https://eml.wikipedia.org');
    expect(hosts.nb).toBeUndefined();
    expect(hosts['be-x-old']).toBeUndefined();
  });

  it('never lets a legacy code displace an edition the sitematrix lists under that code', () => {
    const { hosts } = parseSiteMatrix(siteMatrixOf([['no'], ['nb', 'nb-own']]));
    expect(hosts.nb).toBe('https://nb-own.wikipedia.org');
  });

  it('resolves legacy codes on every registry lookup, request host included', async () => {
    initWikipediaService(mockConfig, mockStorage, TEST_USER_AGENT);
    const svc = getWikipediaService();
    vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue(parseSiteMatrix(LEGACY_TARGETS_MATRIX));
    const ctx = createMockContext();

    for (const [code, host] of [
      ['nb', 'https://no.wikipedia.org'],
      ['be-x-old', 'https://be-tarask.wikipedia.org'],
      ['EGL', 'https://eml.wikipedia.org'],
    ] as const) {
      expect(await svc.isUnknownEdition(code, ctx)).toBe(false);
      expect(await svc.editionHost(code, ctx)).toBe(host);
    }
    expect(await svc.isUnknownEdition('zh-cn', ctx)).toBe(true);
    expect(await svc.isUnknownEdition('zh-tw', ctx)).toBe(true);

    // Both request paths every tool's reads go through route the legacy code at its edition.
    const apiGet = vi
      .spyOn(svc as unknown as PrivateApiGet, 'apiGet')
      .mockResolvedValue({ query: { pages: [] } });
    await svc.actionGet('nb', { action: 'query' }, ctx);
    await svc.restGet('nb', '/page/summary/Jorden', ctx);
    expect(apiGet.mock.calls.map(([url]) => new URL(String(url)).origin)).toEqual([
      'https://no.wikipedia.org',
      'https://no.wikipedia.org',
    ]);
  });

  it('gives an index persisted before the legacy codes were keyed the same answers', async () => {
    // Written by a release whose parser knew no legacy codes; its 24 h TTL outlives an upgrade.
    storageBacking.set('wikipedia/edition-index', {
      hosts: {
        en: 'https://en.wikipedia.org',
        no: 'https://no.wikipedia.org',
        'be-tarask': 'https://be-tarask.wikipedia.org',
        eml: 'https://eml.wikipedia.org',
      },
      fetchedAt: '2026-11-01T00:00:00.000Z',
    });
    const svc = initService();
    const ctx = createMockContext();

    expect(await svc.isUnknownEdition('nb', ctx)).toBe(false);
    expect(await svc.editionHost('be-x-old', ctx)).toBe('https://be-tarask.wikipedia.org');
    expect(await svc.editionHost('egl', ctx)).toBe('https://eml.wikipedia.org');
    expect(svc.fetchEditionIndex).not.toHaveBeenCalled();
  });

  it('resolves legacy codes on the offline set while the sitematrix is unavailable', async () => {
    initWikipediaService(mockConfig, mockStorage, TEST_USER_AGENT);
    const svc = getWikipediaService();
    vi.spyOn(svc, 'fetchEditionIndex').mockRejectedValue(new Error('sitematrix unreachable'));
    const ctx = createMockContext();

    expect(await svc.isUnknownEdition('nb', ctx)).toBe(false);
    expect(await svc.isUnknownEdition('be-x-old', ctx)).toBe(false);
    expect(await svc.isUnknownEdition('zh-cn', ctx)).toBe(true);
    expect(buildBaseUrl('nb')).toBe('https://no.wikipedia.org');
    expect(buildBaseUrl('egl')).toBe('https://eml.wikipedia.org');
  });
});

describe('WikipediaService edition index — caller cancellation during a cold build', () => {
  /**
   * Answer the sitematrix the way a real fetch does — rejecting once its own signal has fired —
   * after `onRequest` runs, so a test can cancel a caller while the request is in flight.
   */
  function stubSitematrix(onRequest: () => void) {
    const requests: Array<{ url: string; signalAborted: boolean | undefined }> = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      onRequest();
      const signalAborted = init?.signal?.aborted;
      requests.push({ url: input instanceof Request ? input.url : String(input), signalAborted });
      if (signalAborted) throw new DOMException('The operation was aborted.', 'AbortError');
      return Response.json(siteMatrixOf([['en'], ['fr'], ['gsw', 'als']]));
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
    return requests;
  }

  it('rejects only the cancelled caller; the others get the built index and no back-off is armed', async () => {
    // The real sitematrix request is under test, so fetchEditionIndex is not stubbed.
    initWikipediaService(mockConfig, mockStorage, TEST_USER_AGENT);
    const svc = getWikipediaService();
    const first = new AbortController();
    const reason = new DOMException('first caller went away', 'AbortError');
    const requests = stubSitematrix(() => first.abort(reason));

    const [cancelled, served] = await Promise.allSettled([
      svc.isUnknownEdition('gsw', { ...createMockContext(), signal: first.signal }),
      svc.isUnknownEdition('gsw', createMockContext()),
    ]);

    expect(cancelled).toEqual({ status: 'rejected', reason });
    // `gsw` is absent from the offline set, so `false` is an answer only the built index gives.
    expect(served).toEqual({ status: 'fulfilled', value: false });
    // One request, never cancelled by the caller that left.
    expect(requests).toEqual([
      { url: expect.stringContaining('sitematrix'), signalAborted: false },
    ]);
    // No back-off: the next call is served the built index, with no second request.
    expect(await svc.editionHost('gsw', createMockContext())).toBe('https://als.wikipedia.org');
    expect(requests).toHaveLength(1);
  });

  it('starts no build for a caller already cancelled, and arms no back-off for it', async () => {
    initWikipediaService(mockConfig, mockStorage, TEST_USER_AGENT);
    const svc = getWikipediaService();
    const requests = stubSitematrix(() => undefined);
    const gone = new AbortController();
    const reason = new DOMException('already gone', 'AbortError');
    gone.abort(reason);

    await expect(
      svc.isUnknownEdition('gsw', { ...createMockContext(), signal: gone.signal }),
    ).rejects.toBe(reason);
    expect(requests).toHaveLength(0);
    // The next caller builds the index rather than finding the offline set armed for 60 s.
    expect(await svc.isUnknownEdition('gsw', createMockContext())).toBe(false);
    expect(requests).toHaveLength(1);
  });
});

describe('WikipediaService — script variants on converting editions (#88)', () => {
  const ZH_ORIGIN = 'https://zh.wikipedia.org';
  const VARIANT_EDITION_INDEX: EditionIndex = {
    hosts: { ...TEST_EDITION_INDEX.hosts, zh: ZH_ORIGIN, sr: 'https://sr.wikipedia.org' },
    fetchedAt: TEST_EDITION_INDEX.fetchedAt,
  };

  /** A code that already passed `resolveVariant`, as a tool handler holds one. */
  const ZH_CN = 'zh-cn' as ScriptVariant;

  function initVariantService(baseUrl?: string, storage: StorageService = mockStorage) {
    initWikipediaService(mockConfig, storage, TEST_USER_AGENT, baseUrl);
    const svc = getWikipediaService();
    vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue(VARIANT_EDITION_INDEX);
    return svc;
  }

  function upstream(routes: Parameters<typeof createFetchMock>[0]) {
    const http = createFetchMock(routes);
    http.install();
    onTestFinished(() => {
      http.restore();
    });
    return http;
  }

  /** A request as its path and query parameters, the shape every request pin below compares. */
  const requestOf = (request: Request) => {
    const url = new URL(request.url);
    return { path: url.pathname, ...Object.fromEntries(url.searchParams) };
  };

  /** Whether a request asked upstream for the zh-cn conversion, on the Action API or REST. */
  const asksZhCn = (request: Request) =>
    new URL(request.url).searchParams.get('variant') === 'zh-cn' ||
    request.headers.get('accept-language') === 'zh-cn';

  /** `meta=siteinfo&siprop=general` on zh, trimmed to the fields beside `variants` that matter. */
  const ZH_SITEINFO = {
    batchcomplete: true,
    query: {
      general: {
        lang: 'zh',
        langconversion: true,
        variants: [
          { code: 'zh', name: '不转换' },
          { code: 'zh-hans', name: '简体' },
          { code: 'zh-hant', name: '繁體' },
          { code: 'zh-cn', name: '大陆简体' },
          { code: 'zh-hk', name: '香港繁體' },
          { code: 'zh-mo', name: '澳門繁體' },
          { code: 'zh-my', name: '大马简体' },
          { code: 'zh-sg', name: '新加坡简体' },
          { code: 'zh-tw', name: '臺灣正體' },
        ],
      },
    },
  };

  /** en's `siprop=general` has no `variants` key at all. */
  const EN_SITEINFO = {
    batchcomplete: true,
    query: { general: { lang: 'en', langconversion: true } },
  };

  const TAIWAN_REVISION = 95743377;
  const TAIWAN_URL = 'https://zh.wikipedia.org/wiki/%E8%87%BA%E7%81%A3';
  const TAIWAN_REDIRECTS = [{ from: '台灣', to: '臺灣' }];

  /**
   * `prop=tocdata` rows of `臺灣` (rev 95743377), trimmed from a live capture. Under zh-cn only the
   * `line`s convert; `index`, `number`, `hLevel`, and `anchor` are the stored ones.
   */
  const taiwanToc = (lines: readonly [string, string, string, string]) => ({
    title: '臺灣',
    pageid: 690,
    revid: TAIWAN_REVISION,
    redirects: TAIWAN_REDIRECTS,
    tocdata: {
      sections: [
        { tocLevel: 1, hLevel: 2, line: lines[0], number: '1', index: '1', anchor: '名稱由來' },
        { tocLevel: 2, hLevel: 3, line: lines[1], number: '1.1', index: '2', anchor: '別稱' },
        {
          tocLevel: 2,
          hLevel: 3,
          line: lines[2],
          number: '1.2',
          index: '3',
          anchor: '「-{臺}-」與「-{台}-」',
        },
        { tocLevel: 2, hLevel: 3, line: lines[3], number: '2.2', index: '6', anchor: '地質水文' },
      ],
    },
  });
  const TOC_STORED = taiwanToc(['名稱由來', '別稱', '「臺」與「台」', '地質水文']);
  const TOC_ZH_CN = taiwanToc(['名称由来', '别称', '“臺”与“台”', '地质水文']);
  const TAIWAN_CATEGORIES = [
    { sortkey: '', category: '台灣', hidden: false },
    { sortkey: '', category: '太平洋島嶼', hidden: false },
    { sortkey: '', category: 'CS1英语来源_(en)', hidden: true },
  ];

  /** The REST summary of `台灣`, stored and under `Accept-Language: zh-cn`, trimmed from captures. */
  const taiwanRest = (extract: string, description: string) => ({
    type: 'standard',
    title: '臺灣',
    pageid: 690,
    wikibase_item: 'Q22502',
    description,
    extract,
    extract_html: `<p>${extract}</p>`,
    content_urls: { desktop: { page: TAIWAN_URL } },
    revision: String(TAIWAN_REVISION),
    timestamp: '2026-11-21T16:39:28Z',
  });
  const REST_STORED = taiwanRest(
    '<b>臺灣</b>，是位於東亞的島嶼，西隔臺灣海峽與亚洲大陆相望。',
    '位於西太平洋的東亞島嶼，現今中華民國的主要國土',
  );
  const REST_ZH_CN = taiwanRest(
    '<b>台湾</b>，是位于东亚的岛屿，西隔台湾海峡与亚洲大陆相望。',
    '位于西太平洋的东亚岛屿，现今中华民国的主要国土',
  );

  /** The `section=0` parse HTML of `臺灣`, its hatnote and first sentence, trimmed from captures. */
  const taiwanLead = (hatnote: string, sentence: string) =>
    `<div class="mw-content-ltr mw-parser-output" lang="zh" dir="ltr"><div role="note" class="hatnote navigation-not-searchable">${hatnote}</div><p>${sentence}</p></div>`;
  const LEAD_STORED = taiwanLead(
    '关于國際社會以「臺灣」代稱的國家政權，请见「<b><a href="/wiki/%E4%B8%AD%E8%8F%AF%E6%B0%91%E5%9C%8B" title="中華民國">中華民國</a></b>」。',
    '<b>臺灣</b>，西隔<a href="/wiki/%E8%87%BA%E7%81%A3%E6%B5%B7%E5%B3%BD" title="臺灣海峽">臺灣海峽</a>與亚洲大陆相望。',
  );
  const LEAD_ZH_CN = taiwanLead(
    '关于国际社会以“台湾”代称的国家政权，请见“<b><a href="/wiki/%E4%B8%AD%E8%8F%AF%E6%B0%91%E5%9C%8B" title="中华民国">中华民国</a></b>”。',
    '<b>台湾</b>，西隔<a href="/wiki/%E8%87%BA%E7%81%A3%E6%B5%B7%E5%B3%BD" title="台湾海峡">台湾海峡</a>与亚洲大陆相望。',
  );

  /** A section-1 parse holding one wikitable, so a table read pages it. */
  const taiwanTable = (heading: string, cells: readonly string[]) =>
    `<div class="mw-parser-output"><h2 id="${heading}">${heading}</h2><table class="wikitable"><tr><th>${cells[0]}</th></tr>${cells
      .slice(1)
      .map((cell) => `<tr><td>${cell}</td></tr>`)
      .join('')}</table></div>`;
  const TABLE_STORED = taiwanTable('行政區劃', ['名稱', '臺北市', '新北市', '臺中市']);
  const TABLE_ZH_CN = taiwanTable('行政区划', ['名称', '台北市', '新北市', '台中市']);

  /** The full-read extract: TextExtracts converts the text and headings, never `data-mw-anchor`. */
  const taiwanExtract = (sentence: string, headings: readonly [string, string], body: string) =>
    `<p>${sentence}</p><h2 data-mw-anchor="名稱由來" data-mw-wikitext="">${headings[0]}</h2><h3 data-mw-anchor="別稱" data-mw-wikitext="">${headings[1]}</h3><p>${body}</p>`;
  const EXTRACT_STORED = taiwanExtract(
    '<b>臺灣</b>，西隔臺灣海峽與亚洲大陆相望。',
    ['名稱由來', '別稱'],
    '福爾摩沙。',
  );
  const EXTRACT_ZH_CN = taiwanExtract(
    '<b>台湾</b>，西隔台湾海峡与亚洲大陆相望。',
    ['名称由来', '别称'],
    '福尔摩沙。',
  );
  const extractsOf = (title: string, extract: string) => ({
    batchcomplete: true,
    query: {
      ...(title === '臺灣' && { redirects: TAIWAN_REDIRECTS }),
      pages: [
        {
          pageid: title === '臺灣' ? 690 : 7,
          ns: 0,
          title,
          extract,
          fullurl: articleUrl(ZH_ORIGIN, title),
          revisions: [{ revid: TAIWAN_REVISION, timestamp: '2026-11-21T16:39:28Z' }],
        },
      ],
    },
  });

  /** A page whose `prop=tocdata` has no rows, so `getSections` falls back to the full-read extract. */
  const NO_TOC_TITLE = '無目錄';

  /** Two footnotes of `珍珠奶茶` (rev 95384724), stored and under zh-cn, from a full-parse capture. */
  const BUBBLE_TEA_REVISION = 95384724;
  const bubbleTeaRefs = (texts: readonly [string, string]) =>
    `<div class="mw-parser-output"><p>珍珠奶茶<sup id="cite_ref-1" class="reference"><a href="#cite_note-1">[1]</a></sup><sup id="cite_ref-2" class="reference"><a href="#cite_note-2">[2]</a></sup></p><ol class="references"><li id="cite_note-1"><span class="mw-cite-backlink"><a href="#cite_ref-1">^</a></span> <span class="reference-text">${texts[0]}</span></li><li id="cite_note-2"><span class="mw-cite-backlink"><a href="#cite_ref-2">^</a></span> <span class="reference-text">${texts[1]}</span></li></ol></div>`;
  const REFS_STORED = bubbleTeaRefs([
    '吳德亮. 珍奶效應另一章　兩大龍頭爭奪發明權. 新台灣新聞週刊. 2004-09-30.',
    '賴俊廷. 十花堂 茶飲連鎖業新悍將. 經濟日報. 2011-12-17.',
  ]);
  const REFS_ZH_CN = bubbleTeaRefs([
    '吴德亮. 珍奶效應另一章　兩大龍頭爭奪發明權. 新台湾新闻周刊. 2004-09-30.',
    '赖俊廷. 十花堂 茶飲連鎖業新悍將. 经济日报. 2011-12-17.',
  ]);

  /**
   * zh upstream for every read path below: each answer is the converted fixture when the request
   * asked for zh-cn and the stored one otherwise, so converted text in a result proves the variant
   * reached the wire. An unexpected request fails the test.
   */
  function serveZh(request: Request): Response {
    const url = new URL(request.url);
    const params = url.searchParams;
    const zhCn = asksZhCn(request);
    const pick = <T>(stored: T, converted: T) => (zhCn ? converted : stored);
    if (url.pathname.startsWith('/api/rest_v1/page/summary/')) {
      return Response.json(pick(REST_STORED, REST_ZH_CN));
    }
    if (params.get('meta') === 'siteinfo') return Response.json(ZH_SITEINFO);
    const page = params.get('page') ?? params.get('titles');
    switch (`${params.get('action')} ${params.get('prop')}`) {
      case 'parse tocdata':
        return Response.json({ parse: pick(TOC_STORED, TOC_ZH_CN) });
      case 'parse tocdata|categories|properties|revid':
        return Response.json({
          parse:
            page === NO_TOC_TITLE
              ? { title: NO_TOC_TITLE, pageid: 7, tocdata: { sections: [] }, categories: [] }
              : { ...pick(TOC_STORED, TOC_ZH_CN), categories: TAIWAN_CATEGORIES, properties: {} },
        });
      case 'parse properties|revid':
        return Response.json({ parse: { revid: TAIWAN_REVISION, properties: {} } });
      case 'parse text|revid': {
        if (page === '珍珠奶茶' || params.get('oldid') === String(BUBBLE_TEA_REVISION)) {
          return Response.json({
            parse: {
              title: '珍珠奶茶',
              pageid: 39746,
              revid: BUBBLE_TEA_REVISION,
              text: pick(REFS_STORED, REFS_ZH_CN),
            },
          });
        }
        const text =
          params.get('section') === '0'
            ? pick(LEAD_STORED, LEAD_ZH_CN)
            : pick(TABLE_STORED, TABLE_ZH_CN);
        return Response.json({
          parse: {
            title: '臺灣',
            pageid: 690,
            revid: TAIWAN_REVISION,
            redirects: TAIWAN_REDIRECTS,
            text,
          },
        });
      }
      case 'parse text|revid|tocdata|properties':
        return Response.json({
          parse:
            page === NO_TOC_TITLE
              ? {
                  title: NO_TOC_TITLE,
                  pageid: 7,
                  revid: TAIWAN_REVISION,
                  text: pick(EXTRACT_STORED, EXTRACT_ZH_CN),
                  tocdata: { sections: [] },
                  properties: {},
                }
              : {
                  title: '臺灣',
                  pageid: 690,
                  revid: TAIWAN_REVISION,
                  redirects: TAIWAN_REDIRECTS,
                  text: pick(EXTRACT_STORED, EXTRACT_ZH_CN),
                  tocdata: pick(TOC_STORED, TOC_ZH_CN).tocdata,
                  properties: {},
                },
        });
      case 'query revisions|info|flagged':
        return Response.json({
          batchcomplete: true,
          query: {
            pages: [
              {
                pageid: 690,
                ns: 0,
                title: '臺灣',
                fullurl: articleUrl(ZH_ORIGIN, '臺灣'),
                revisions: [{ revid: TAIWAN_REVISION, timestamp: '2026-11-21T16:39:28Z' }],
              },
            ],
          },
        });
      case 'query extracts':
        return Response.json(
          extractsOf(
            '臺灣',
            `<p>${pick(REST_STORED.extract, REST_ZH_CN.extract)}</p><p>第二段。</p>`,
          ),
        );
      case 'query pageprops|flagged':
      case 'query flagged':
        return Response.json({ query: { pages: [{ pageid: 690, ns: 0, title: '臺灣' }] } });
    }
    throw new Error(`Unexpected request in the #88 fixture: ${request.url}`);
  }

  const API = '/w/api.php';
  const ACTION = { path: API, format: 'json', formatversion: '2' };
  const PARSE_TEXT = {
    ...ACTION,
    action: 'parse',
    prop: 'text|revid',
    disableeditsection: 'true',
    disabletoc: 'true',
    disablelimitreport: 'true',
  };
  const DISAMBIGUATION_LOOKUP = {
    ...ACTION,
    action: 'query',
    converttitles: 'true',
    titles: '台灣',
    prop: 'pageprops|flagged',
    ppprop: 'disambiguation',
    redirects: 'true',
  };
  const flaggedLookup = (titles: string) => ({
    ...ACTION,
    action: 'query',
    converttitles: 'true',
    titles,
    prop: 'flagged',
    redirects: 'true',
  });
  const fullRead = (page: string) => ({
    ...ACTION,
    action: 'parse',
    page,
    prop: 'text|revid|tocdata|properties',
    redirects: 'true',
    disableeditsection: 'true',
    disabletoc: 'true',
    disablelimitreport: 'true',
  });
  const REV_META_LOOKUP = {
    ...ACTION,
    action: 'query',
    revids: String(TAIWAN_REVISION),
    prop: 'revisions|info|flagged',
    rvprop: 'ids|timestamp',
    inprop: 'url',
  };
  const sectionsRead = (page: string) => ({
    ...ACTION,
    action: 'parse',
    page,
    prop: 'tocdata|categories|properties|revid',
    redirects: 'true',
  });
  const tableCursor = () =>
    encodeCursor({
      kind: 'wikipedia_table_v1',
      title: '台灣',
      language: 'zh',
      sectionIndex: 1,
      tableIndex: 1,
      revisionId: TAIWAN_REVISION,
      offset: 2,
      limit: 2,
    });
  const REFERENCES_CONTINUATION = {
    kind: 'wikipedia_references_v1' as const,
    title: '珍珠奶茶',
    language: 'zh',
    revisionId: BUBBLE_TEA_REVISION,
    offset: 1,
    limit: 1,
  };

  type Ctx = ReturnType<typeof createMockContext>;
  /**
   * Every request each read path sends, in no particular order, and whether its text converts — a
   * converting request carries `variant` (Action API) or `Accept-Language` (REST); a text-free side
   * lookup never does.
   */
  const READ_PATHS: Array<{
    path: string;
    read: (svc: WikipediaService, ctx: Ctx, variant?: ScriptVariant) => Promise<unknown>;
    requests: Array<{ request: Record<string, string>; converts: boolean; variantOnly?: boolean }>;
  }> = [
    {
      path: 'summary, with its redirect lookup',
      read: (svc, ctx, variant) => svc.getSummary('台灣', 'zh', ctx, variant),
      requests: [
        { request: { path: '/api/rest_v1/page/summary/%E5%8F%B0%E7%81%A3' }, converts: true },
        {
          request: {
            ...ACTION,
            action: 'query',
            converttitles: 'true',
            titles: '台灣',
            prop: 'extracts',
            exintro: 'true',
            redirects: 'true',
          },
          converts: true,
          variantOnly: true,
        },
        {
          request: { ...ACTION, action: 'parse', page: '台灣', prop: 'tocdata', redirects: 'true' },
          converts: true,
        },
      ],
    },
    {
      path: 'full read',
      read: (svc, ctx, variant) => svc.getArticleFull('台灣', 'zh', ctx, variant),
      requests: [
        { request: fullRead('台灣'), converts: true },
        { request: REV_META_LOOKUP, converts: false },
      ],
    },
    {
      path: 'section read',
      read: (svc, ctx, variant) => svc.getArticleSection('台灣', 0, 'zh', ctx, undefined, variant),
      requests: [
        {
          request: { ...PARSE_TEXT, page: '台灣', redirects: 'true', section: '0' },
          converts: true,
        },
        { request: DISAMBIGUATION_LOOKUP, converts: false },
      ],
    },
    {
      path: 'table page',
      read: (svc, ctx, variant) =>
        svc.getArticleSection(
          '台灣',
          1,
          'zh',
          ctx,
          articleTableRead('台灣', 'zh', 1, 1, undefined, 2, ctx),
          variant,
        ),
      requests: [
        {
          request: { ...PARSE_TEXT, page: '台灣', redirects: 'true', section: '1' },
          converts: true,
        },
        { request: DISAMBIGUATION_LOOKUP, converts: false },
      ],
    },
    {
      path: 'table continuation',
      read: (svc, ctx, variant) =>
        svc.getArticleSection(
          '台灣',
          1,
          'zh',
          ctx,
          articleTableRead('台灣', 'zh', 1, 1, tableCursor(), 2, ctx),
          variant,
        ),
      requests: [
        {
          request: { ...PARSE_TEXT, oldid: String(TAIWAN_REVISION), section: '1' },
          converts: true,
        },
        {
          request: {
            ...ACTION,
            action: 'parse',
            oldid: String(TAIWAN_REVISION),
            prop: 'properties|revid',
          },
          converts: false,
        },
      ],
    },
    {
      path: 'sections',
      read: (svc, ctx, variant) => svc.getSections('台灣', 'zh', ctx, variant),
      requests: [
        { request: sectionsRead('台灣'), converts: true },
        { request: flaggedLookup('台灣'), converts: false },
      ],
    },
    {
      path: 'sections fallback',
      read: (svc, ctx, variant) => svc.getSections(NO_TOC_TITLE, 'zh', ctx, variant),
      requests: [
        { request: sectionsRead(NO_TOC_TITLE), converts: true },
        { request: flaggedLookup(NO_TOC_TITLE), converts: false },
        { request: fullRead(NO_TOC_TITLE), converts: true },
      ],
    },
    {
      path: 'references',
      read: (svc, ctx, variant) => svc.getReferences('珍珠奶茶', 'zh', ctx, undefined, variant),
      requests: [
        { request: { ...PARSE_TEXT, page: '珍珠奶茶', redirects: 'true' }, converts: true },
        { request: flaggedLookup('珍珠奶茶'), converts: false },
      ],
    },
    {
      path: 'references continuation',
      read: (svc, ctx, variant) =>
        svc.getReferences('珍珠奶茶', 'zh', ctx, REFERENCES_CONTINUATION, variant),
      requests: [
        { request: { ...PARSE_TEXT, oldid: String(BUBBLE_TEA_REVISION) }, converts: true },
      ],
    },
    {
      path: 'table-of-contents lookup',
      read: (svc, ctx, variant) => svc.getArticleToc('臺灣', 'zh', ctx, variant),
      requests: [
        {
          request: { ...ACTION, action: 'parse', page: '臺灣', prop: 'tocdata', redirects: 'true' },
          converts: true,
        },
      ],
    },
  ];

  const EXPECTED_BASE_HEADERS =
    'Bun' in globalThis ? ['accept', 'accept-encoding', 'user-agent'] : ['accept', 'user-agent'];
  const EXPECTED_REST_VARIANT_HEADERS =
    'Bun' in globalThis
      ? ['accept', 'accept-encoding', 'accept-language', 'user-agent']
      : ['accept', 'accept-language', 'user-agent'];

  describe('without variant, every read sends exactly what it sent before (characterization)', () => {
    it.each(READ_PATHS)(
      '$path: the same requests, no Accept-Language, no siteinfo',
      async ({ read, requests }) => {
        const svc = initVariantService();
        const http = upstream([{ match: () => true, respond: serveZh }]);
        await read(svc, createMockContext());

        const expected = requests
          .filter(({ variantOnly }) => !variantOnly)
          .map(({ request }) => request);
        const sent = http.calls.map(({ request }) => requestOf(request));
        expect(sent).toHaveLength(expected.length);
        expect(sent).toEqual(expect.arrayContaining(expected));
        for (const { request } of http.calls) {
          expect([...request.headers.keys()].sort()).toEqual(EXPECTED_BASE_HEADERS);
        }
      },
    );
  });

  describe('with a variant, each converting request carries it and the text-free lookups do not', () => {
    it.each(READ_PATHS)('$path', async ({ read, requests }) => {
      const svc = initVariantService();
      const http = upstream([{ match: () => true, respond: serveZh }]);
      await read(svc, createMockContext(), ZH_CN);

      const expected = requests.map(({ request, converts }) =>
        converts && request.path === API ? { ...request, variant: 'zh-cn' } : request,
      );
      const sent = http.calls.map(({ request }) => requestOf(request));
      expect(sent).toHaveLength(expected.length);
      expect(sent).toEqual(expect.arrayContaining(expected));
      for (const { request } of http.calls) {
        const rest = new URL(request.url).pathname.startsWith('/api/rest_v1/');
        expect([...request.headers.keys()].sort()).toEqual(
          rest ? EXPECTED_REST_VARIANT_HEADERS : EXPECTED_BASE_HEADERS,
        );
        if (rest) expect(request.headers.get('accept-language')).toBe('zh-cn');
      }
    });
  });

  describe('with a variant, the text converts and every identifier stays as stored', () => {
    function readBoth<T>(
      read: (svc: WikipediaService, ctx: Ctx, variant?: ScriptVariant) => Promise<T>,
    ) {
      const svc = initVariantService();
      upstream([{ match: () => true, respond: serveZh }]);
      const ctx = createMockContext();
      return Promise.all([read(svc, ctx), read(svc, ctx, ZH_CN)]);
    }

    it('summary: the extract and description convert; title, url, revision, pageid, and QID do not', async () => {
      const [stored, converted] = await readBoth((svc, ctx, variant) =>
        svc.getSummary('台灣', 'zh', ctx, variant),
      );
      expect(stored.extract).toContain('西隔臺灣海峽與亚洲大陆相望');
      expect(converted.extract).toContain('西隔台湾海峡与亚洲大陆相望');
      expect(converted.description).toBe('位于西太平洋的东亚岛屿，现今中华民国的主要国土');
      const { extract: _e, description: _d, ...identifiers } = converted;
      const { extract: _se, description: _sd, ...storedIdentifiers } = stored;
      expect(identifiers).toEqual(storedIdentifiers);
      expect(converted).toMatchObject({
        title: '臺灣',
        url: TAIWAN_URL,
        revisionId: String(TAIWAN_REVISION),
        redirect: { kind: 'followed', info: { redirected_from: '台灣' } },
      });
    });

    it('summary: a redirect section names the converted heading at the stored index', async () => {
      // A constructed alias whose redirect targets the `別稱` anchor, which stays unconverted.
      const alias = (request: Request) => ({
        parse: {
          ...(asksZhCn(request) ? TOC_ZH_CN : TOC_STORED),
          redirects: [{ from: '台灣別名', to: '臺灣', tofragment: '別稱' }],
        },
      });
      const svc = initVariantService();
      upstream([
        {
          match: (request) => new URL(request.url).searchParams.get('prop') === 'tocdata',
          respond: (request) => Response.json(alias(request)),
        },
        { match: () => true, respond: serveZh },
      ]);
      const ctx = createMockContext();
      const stored = await svc.getSummary('台灣別名', 'zh', ctx);
      const converted = await svc.getSummary('台灣別名', 'zh', ctx, ZH_CN);
      const info = (redirect_section: string) => ({
        kind: 'followed',
        info: { redirected_from: '台灣別名', redirect_section, redirect_section_index: 2 },
      });
      expect(stored.redirect).toEqual(info('別稱'));
      expect(converted.redirect).toEqual(info('别称'));
    });

    describe('summary extract conversion via Action API when REST ignores Accept-Language (#95)', () => {
      const SR_EL = 'sr-el' as ScriptVariant;
      const SR_EC = 'sr-ec' as ScriptVariant;
      const BELGRADE_REST_CYRILLIC = {
        type: 'standard',
        title: 'Београд',
        pageid: 119450,
        wikibase_item: 'Q3711',
        description: 'главни и највећи град Србије',
        extract: 'Београд је главни и највећи град Србије.',
        extract_html: '<p><b>Београд</b> је главни и највећи град Србије.</p>',
        thumbnail: { source: 'https://upload.wikimedia.org/belgrade.jpg' },
        coordinates: { lat: 44.8178, lon: 20.4568 },
        content_urls: {
          desktop: {
            page: 'https://sr.wikipedia.org/wiki/%D0%91%D0%B5%D0%BE%D0%B3%D1%80%D0%B0%D0%B4',
          },
        },
        revision: '30945112',
        timestamp: '2026-11-28T10:00:00Z',
      };
      const belgradeAction = (extract: string) => ({
        batchcomplete: true,
        query: {
          pages: [{ pageid: 119450, ns: 0, title: 'Београд', extract }],
        },
      });

      it('converts sr extract to sr-el and sr-ec even when REST ignores Accept-Language, preserving REST metadata', async () => {
        const svc = initVariantService();
        const http = upstream([
          {
            match: (req) => new URL(req.url).pathname.startsWith('/api/rest_v1/page/summary/'),
            respond: () => Response.json(BELGRADE_REST_CYRILLIC),
          },
          {
            match: (req) => new URL(req.url).searchParams.get('prop') === 'extracts',
            respond: (req) => {
              const v = new URL(req.url).searchParams.get('variant');
              if (v === 'sr-el') {
                return Response.json(
                  belgradeAction(
                    '<p><b>Beograd</b> je glavni i najveći grad Srbije.</p><p>Drugi pasus.</p>',
                  ),
                );
              }
              if (v === 'sr-ec') {
                return Response.json(
                  belgradeAction(
                    '<p><b>Београд</b> је главни и највећи град Србије.</p><p>Други пасус.</p>',
                  ),
                );
              }
              throw new Error(`Unexpected variant: ${v}`);
            },
          },
        ]);
        const ctx = createMockContext();

        const latin = await svc.getSummary('Београд', 'sr', ctx, SR_EL);
        expect(latin).toEqual({
          title: 'Београд',
          pageType: 'standard',
          pageid: 119450,
          wikidataQid: 'Q3711',
          description: 'главни и највећи град Србије',
          extract: 'Beograd je glavni i najveći grad Srbije.',
          thumbnailUrl: 'https://upload.wikimedia.org/belgrade.jpg',
          latitude: 44.8178,
          longitude: 20.4568,
          url: 'https://sr.wikipedia.org/wiki/%D0%91%D0%B5%D0%BE%D0%B3%D1%80%D0%B0%D0%B4',
          revisionId: '30945112',
          revisionUrl: 'https://sr.wikipedia.org/w/index.php?oldid=30945112',
          lastModified: '2026-11-28T10:00:00Z',
          redirect: { kind: 'none' },
        });

        const cyrillic = await svc.getSummary('Београд', 'sr', ctx, SR_EC);
        expect(cyrillic.extract).toBe('Београд је главни и највећи град Србије.');
        expect(http.calls).toHaveLength(4);
      });

      it('works under WIKIPEDIA_BASE_URL without hardcoding sr', async () => {
        const MIRROR = 'https://wiki.internal.example';
        const svc = initVariantService(MIRROR);
        const CUSTOM_VARIANT = 'kk-latn' as ScriptVariant;
        const http = upstream([
          {
            match: (req) => new URL(req.url).pathname.startsWith('/api/rest_v1/page/summary/'),
            respond: () =>
              Response.json({
                type: 'standard',
                title: 'Астана',
                extract: 'Астана — Қазақстанның астанасы.',
                extract_html: '<p>Астана — Қазақстанның астанасы.</p>',
                content_urls: { desktop: { page: `${MIRROR}/wiki/Astana` } },
              }),
          },
          {
            match: (req) => new URL(req.url).searchParams.get('prop') === 'extracts',
            respond: (req) => {
              expect(new URL(req.url).origin).toBe(MIRROR);
              expect(new URL(req.url).searchParams.get('variant')).toBe('kk-latn');
              return Response.json({
                query: {
                  pages: [
                    {
                      pageid: 1,
                      title: 'Астана',
                      extract: '<p>Astana — Qazaqstannıñ astanası.</p><p>Ekinşi abzac.</p>',
                    },
                  ],
                },
              });
            },
          },
        ]);

        const res = await svc.getSummary('Астана', 'kk', createMockContext(), CUSTOM_VARIANT);
        expect(res.extract).toBe('Astana — Qazaqstannıñ astanası.');
        expect(res.url).toBe(`${MIRROR}/wiki/Astana`);
        expect(http.calls).toHaveLength(2);
      });

      it.each([
        ['standard', 'standard'],
        ['absent type', undefined],
      ])(
        'keeps only the first rendered paragraph with scripts intact on %s pages',
        async (_label, restType) => {
          const svc = initVariantService();
          upstream([
            {
              match: (req) => new URL(req.url).pathname.startsWith('/api/rest_v1/page/summary/'),
              respond: () =>
                Response.json({
                  ...(restType !== undefined && { type: restType }),
                  title: 'Вода',
                  extract: 'Вода H2O',
                  extract_html: '<p>Вода H<sub>2</sub>O</p>',
                }),
            },
            {
              match: (req) => new URL(req.url).searchParams.get('prop') === 'extracts',
              respond: () =>
                Response.json({
                  query: {
                    pages: [
                      {
                        pageid: 5,
                        title: 'Вода',
                        extract:
                          '<p class="mw-empty-elt"></p><p><b>Voda</b> (H<sub>2</sub>O) ima 10<sup>23</sup> molekula.</p><p>Drugi pasus ne treba da se vrati.</p>',
                      },
                    ],
                  },
                }),
            },
          ]);

          const res = await svc.getSummary('Вода', 'sr', createMockContext(), SR_EL);
          expect(res.extract).toBe('Voda (H₂O) ima 10²³ molekula.');
        },
      );

      it('keeps the full rendered intro on disambiguation pages so candidate lists survive', async () => {
        const svc = initVariantService();
        upstream([
          {
            match: (req) => new URL(req.url).pathname.startsWith('/api/rest_v1/page/summary/'),
            respond: () =>
              Response.json({
                type: 'disambiguation',
                title: 'Београд (вишезначна одредница)',
                extract: 'Београд је главни град Србије.',
                extract_html: '<p><b>Београд</b> је главни град Србије.</p>',
              }),
          },
          {
            match: (req) => new URL(req.url).searchParams.get('prop') === 'extracts',
            respond: () =>
              Response.json({
                query: {
                  pages: [
                    {
                      pageid: 1405044,
                      title: 'Београд (вишезначна одредница)',
                      extract:
                        '<p><b>Beograd</b> je glavni grad Srbije.</p><p><b>Beograd</b> se takođe može odnositi na:</p><ul><li><i>Beograd</i> (film)</li><li>Beograd (muzički sastav)</li></ul>',
                    },
                  ],
                },
              }),
          },
        ]);

        const res = await svc.getSummary(
          'Београд (вишезначна одредница)',
          'sr',
          createMockContext(),
          SR_EL,
        );
        expect(res.pageType).toBe('disambiguation');
        expect(res.extract).toContain('Beograd je glavni grad Srbije.');
        expect(res.extract).toContain('Beograd se takođe može odnositi na:');
        expect(res.extract).toContain('- Beograd (film)');
        expect(res.extract).toContain('- Beograd (muzički sastav)');
      });

      it.each([
        [
          'type === "no-extract"',
          { type: 'no-extract', title: 'Категорија:Београд' },
          '<p>Unexpected text from Action API</p>',
        ],
        [
          'empty extract/extract_html',
          { type: 'mainpage', title: 'Главна страна', extract: '', extract_html: '' },
          '',
        ],
      ])('preserves empty extract when REST reports %s', async (_label, restBody, actionHtml) => {
        const svc = initVariantService();
        upstream([
          {
            match: (req) =>
              new URL(req.url).searchParams.get('action') === 'query' &&
              !new URL(req.url).searchParams.get('prop'),
            respond: () =>
              Response.json({
                query: { pages: [{ pageid: 11823, ns: 14, title: restBody.title }] },
              }),
          },
          {
            match: (req) => new URL(req.url).pathname.startsWith('/api/rest_v1/page/summary/'),
            respond: () => Response.json(restBody),
          },
          {
            match: (req) => new URL(req.url).searchParams.get('prop') === 'extracts',
            respond: () =>
              Response.json({
                query: { pages: [{ pageid: 11823, title: restBody.title, extract: actionHtml }] },
              }),
          },
        ]);

        const res = await svc.getSummary(restBody.title, 'sr', createMockContext(), SR_EL);
        expect(res.extract).toBe('');
      });

      it.each([
        [
          'Action API error envelope',
          () => Response.json({ error: { code: 'internal_api_error', info: 'Boom' } }),
        ],
        ['HTTP 400 rejection', () => new Response('Bad Request', { status: 400 })],
      ])(
        'succeeds with empty extract on no-extract pages even when unused Action extract fails (%s)',
        async (_label, actionResponse) => {
          const svc = initVariantService();
          upstream([
            {
              match: (req) =>
                new URL(req.url).searchParams.get('action') === 'query' &&
                !new URL(req.url).searchParams.get('prop'),
              respond: () =>
                Response.json({
                  query: { pages: [{ pageid: 11823, ns: 14, title: 'Категорија:Београд' }] },
                }),
            },
            {
              match: (req) => new URL(req.url).pathname.startsWith('/api/rest_v1/page/summary/'),
              respond: () =>
                Response.json({ type: 'no-extract', title: 'Категорија:Београд', pageid: 11823 }),
            },
            {
              match: (req) => new URL(req.url).searchParams.get('prop') === 'extracts',
              respond: actionResponse,
            },
          ]);

          const res = await svc.getSummary('Категорија:Београд', 'sr', createMockContext(), SR_EL);
          expect(res.pageType).toBe('no-extract');
          expect(res.extract).toBe('');
        },
      );

      it('still rejects caller abort on no-extract pages when ctx.signal aborts before Action settles', async () => {
        const svc = initVariantService();
        await svc.isUnknownEdition('sr', createMockContext());
        const caller = new AbortController();
        const restDone = Promise.withResolvers<void>();
        const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
          const url = new URL(typeof input === 'string' ? input : (input as Request).url);
          if (url.searchParams.get('action') === 'query' && !url.searchParams.get('prop')) {
            return Promise.resolve(
              Response.json({
                query: { pages: [{ pageid: 11823, ns: 14, title: 'Категорија:Београд' }] },
              }),
            );
          }
          if (url.pathname.startsWith('/api/rest_v1/page/summary/')) {
            return Promise.resolve(
              Response.json({ type: 'no-extract', title: 'Категорија:Београд', pageid: 11823 }),
            ).finally(() => restDone.resolve());
          }
          return new Promise<Response>((_resolve, reject) => {
            const sig = init?.signal;
            const onAbort = () => reject(sig?.reason ?? new DOMException('Aborted', 'AbortError'));
            if (sig?.aborted) {
              onAbort();
              return;
            }
            sig?.addEventListener('abort', onAbort, { once: true });
            void restDone.promise.then(() => {
              caller.abort(new DOMException('caller cancelled', 'AbortError'));
            });
          });
        });
        onTestFinished(() => {
          spy.mockRestore();
        });

        await expect(
          svc.getSummary(
            'Категорија:Београд',
            'sr',
            { ...createMockContext(), signal: caller.signal },
            SR_EL,
          ),
        ).rejects.toThrow(/caller cancelled|Aborted/i);
      });

      it('accepts formatversion=2 explicit missing: false on Action extract page entry', async () => {
        const svc = initVariantService();
        upstream([
          {
            match: (req) => new URL(req.url).pathname.startsWith('/api/rest_v1/page/summary/'),
            respond: () => Response.json(BELGRADE_REST_CYRILLIC),
          },
          {
            match: (req) => new URL(req.url).searchParams.get('prop') === 'extracts',
            respond: () =>
              Response.json({
                query: {
                  pages: [
                    {
                      pageid: 119450,
                      title: 'Београд',
                      missing: false,
                      extract: '<p>Beograd je glavni grad Srbije.</p>',
                    },
                  ],
                },
              }),
          },
        ]);

        const res = await svc.getSummary('Београд', 'sr', createMockContext(), SR_EL);
        expect(res.extract).toBe('Beograd je glavni grad Srbije.');
      });

      it('aborts the in-flight Action extract request and throws NotFound when REST returns 404', async () => {
        const svc = initVariantService();
        await svc.isUnknownEdition('sr', createMockContext());
        let actionSignal: AbortSignal | undefined;
        const actionStarted = Promise.withResolvers<void>();
        const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : (input as Request).url);
          if (url.searchParams.get('srwhat') === 'nearmatch') {
            return Response.json({ batchcomplete: true, query: { search: [] } });
          }
          if (url.pathname.startsWith('/api/rest_v1/page/summary/')) {
            await actionStarted.promise;
            return new Response(JSON.stringify({ status: 404, title: 'Not found.' }), {
              status: 404,
              headers: { 'content-type': 'application/json' },
            });
          }
          actionSignal = init?.signal ?? undefined;
          actionStarted.resolve();
          return await new Promise<Response>((_resolve, reject) => {
            actionSignal?.addEventListener('abort', () => reject(actionSignal?.reason), {
              once: true,
            });
          });
        });
        onTestFinished(() => {
          spy.mockRestore();
        });

        await expect(
          svc.getSummary('Непостојећи чланак', 'sr', createMockContext(), SR_EL),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          message: expect.stringContaining('No Wikipedia article found for "Непостојећи чланак"'),
        });
        expect(actionSignal?.aborted).toBe(true);
      });

      it('still throws REST NotFound when Action fails first before REST 404 arrives', async () => {
        const svc = initVariantService();
        await svc.isUnknownEdition('sr', createMockContext());
        const actionFailed = Promise.withResolvers<void>();
        const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
          const url = new URL(typeof input === 'string' ? input : (input as Request).url);
          if (url.searchParams.get('srwhat') === 'nearmatch') {
            return Response.json({ batchcomplete: true, query: { search: [] } });
          }
          if (url.pathname.startsWith('/api/rest_v1/page/summary/')) {
            await actionFailed.promise;
            return new Response(JSON.stringify({ status: 404, title: 'Not found.' }), {
              status: 404,
              headers: { 'content-type': 'application/json' },
            });
          }
          actionFailed.resolve();
          return new Response('Bad Request', { status: 400 });
        });
        onTestFinished(() => {
          spy.mockRestore();
        });

        await expect(
          svc.getSummary('Непостојећи чланак', 'sr', createMockContext(), SR_EL),
        ).rejects.toMatchObject({
          code: JsonRpcErrorCode.NotFound,
          message: expect.stringContaining('No Wikipedia article found for "Непостојећи чланак"'),
        });
      });

      it.each([
        [
          'HTTP 400',
          () => new Response('Bad Request', { status: 400 }),
          JsonRpcErrorCode.InvalidParams,
        ],
        [
          'Action API error envelope',
          () =>
            Response.json({
              error: { code: 'internal_api_error', info: 'TextExtracts failed' },
            }),
          JsonRpcErrorCode.ServiceUnavailable,
        ],
        [
          'response omitting extract field',
          () => Response.json({ query: { pages: [{ pageid: 119450, title: 'Београд' }] } }),
          JsonRpcErrorCode.ServiceUnavailable,
        ],
      ])(
        'propagates Action extract failure (%s) when REST succeeds instead of returning unconverted text',
        async (_label, actionResponse, expectedCode) => {
          const svc = initVariantService();
          upstream([
            {
              match: (req) => new URL(req.url).pathname.startsWith('/api/rest_v1/page/summary/'),
              respond: () => Response.json(BELGRADE_REST_CYRILLIC),
            },
            {
              match: (req) => new URL(req.url).searchParams.get('prop') === 'extracts',
              respond: actionResponse,
            },
          ]);

          await expect(
            svc.getSummary('Београд', 'sr', createMockContext(), SR_EL),
          ).rejects.toMatchObject({ code: expectedCode });
        },
      );

      it('aborts both REST and Action requests when caller cancels ctx.signal', async () => {
        const svc = initVariantService();
        await svc.isUnknownEdition('sr', createMockContext());
        const signals: Array<AbortSignal | undefined> = [];
        const bothStarted = Promise.withResolvers<void>();
        const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
          const sig = init?.signal ?? undefined;
          signals.push(sig);
          if (signals.length === 2) bothStarted.resolve();
          return new Promise<Response>((_resolve, reject) => {
            sig?.addEventListener('abort', () => reject(sig.reason), { once: true });
          });
        });
        onTestFinished(() => {
          spy.mockRestore();
        });
        const caller = new AbortController();
        const promise = svc.getSummary(
          'Београд',
          'sr',
          { ...createMockContext(), signal: caller.signal },
          SR_EL,
        );
        await bothStarted.promise;
        caller.abort(new DOMException('caller cancelled', 'AbortError'));

        await expect(promise).rejects.toThrow();
        expect(signals).toHaveLength(2);
        expect(signals.every((s) => s?.aborted)).toBe(true);
      });
    });

    it('full read: the text and its headings convert; title, revision, url, and redirect do not', async () => {
      const [stored, converted] = await readBoth((svc, ctx, variant) =>
        svc.getArticleFull('台灣', 'zh', ctx, variant),
      );
      expect(stored.content).toContain('西隔臺灣海峽與亚洲大陆相望');
      expect(stored.content).toContain('== 名稱由來 ==');
      expect(converted.content).toContain('西隔台湾海峡与亚洲大陆相望');
      expect(converted.content).toContain('== 名称由来 ==');
      expect(converted.content).toContain('=== 别称 ===');
      expect({ ...converted, content: '', toc: undefined }).toEqual({
        ...stored,
        content: '',
        toc: undefined,
      });
      expect(converted).toMatchObject({ title: '臺灣', url: TAIWAN_URL, revisionId: '95743377' });
    });

    it('section 0: the hatnote converts; title, section label, revision, and url do not', async () => {
      const [stored, converted] = await readBoth((svc, ctx, variant) =>
        svc.getArticleSection('台灣', 0, 'zh', ctx, undefined, variant),
      );
      expect(stored.content).toContain('关于國際社會以「臺灣」代稱的國家政權，请见「中華民國」');
      expect(converted.content).toContain('关于国际社会以“台湾”代称的国家政权，请见“中华民国”');
      expect(converted.content).toContain('西隔台湾海峡与亚洲大陆相望');
      expect({ ...converted, content: '', toc: undefined }).toEqual({
        ...stored,
        content: '',
        toc: undefined,
      });
      expect(converted).toMatchObject({
        title: '臺灣',
        sectionTitle: LEAD_SECTION_TITLE,
        revisionId: '95743377',
        url: TAIWAN_URL,
      });
    });

    it('table pages: each page converts by its own call, and a cursor carries no variant and redeems either way', async () => {
      const svc = initVariantService();
      upstream([{ match: () => true, respond: serveZh }]);
      const ctx = createMockContext();
      const read = (cursor?: string, variant?: ScriptVariant) =>
        svc.getArticleSection(
          '台灣',
          1,
          'zh',
          ctx,
          articleTableRead('台灣', 'zh', 1, 1, cursor, 2, ctx),
          variant,
        );

      const first = await read(undefined, ZH_CN);
      const storedFirst = await read();
      // The header row counts toward a page's limit (#85), so limit 2 is the header and one row.
      expect(first.content).toBe('| 名称 |\n| --- |\n| 台北市 |');
      expect(storedFirst.content).toBe('| 名稱 |\n| --- |\n| 臺北市 |');
      const cursorOf = (page: typeof first) => page.tablePage?.next_cursor as string;
      // Position and redirect context, and nothing naming a script.
      expect(decodeCursor(cursorOf(first), ctx)).toEqual({
        kind: 'wikipedia_table_v1',
        title: '台灣',
        language: 'zh',
        sectionIndex: 1,
        tableIndex: 1,
        revisionId: TAIWAN_REVISION,
        offset: 2,
        limit: 2,
        redirect: { redirected_from: '台灣' },
      });
      expect(decodeCursor(cursorOf(storedFirst), ctx)).toEqual(decodeCursor(cursorOf(first), ctx));
      const { next_cursor: _c, ...firstPage } = first.tablePage ?? {};
      const { next_cursor: _s, ...storedFirstPage } = storedFirst.tablePage ?? {};
      expect(firstPage).toEqual(storedFirstPage);

      // Minted under zh-cn, redeemed without it; minted without, redeemed under zh-cn.
      const second = await read(cursorOf(first));
      const convertedSecond = await read(cursorOf(storedFirst), ZH_CN);
      expect(second.content).toBe('| 名稱 |\n| --- |\n| 新北市 |\n| 臺中市 |');
      expect(convertedSecond.content).toBe('| 名称 |\n| --- |\n| 新北市 |\n| 台中市 |');
      expect(convertedSecond.tablePage).toEqual(second.tablePage);
      expect(second.tablePage).toEqual({
        table_index: 1,
        table_count: 1,
        table_rows: 4,
        row_offset: 2,
        rows_returned: 2,
        table_continued: true,
      });
    });

    it('sections: the headings convert; every index, number, level, and category does not', async () => {
      const [stored, converted] = await readBoth((svc, ctx, variant) =>
        svc.getSections('台灣', 'zh', ctx, variant),
      );
      expect(stored.sections.map((row) => row.title)).toEqual([
        '名稱由來',
        '別稱',
        '「臺」與「台」',
        '地質水文',
      ]);
      expect(converted.sections.map((row) => row.title)).toEqual([
        '名称由来',
        '别称',
        '“臺”与“台”',
        '地质水文',
      ]);
      const position = ({ title: _t, ...row }: { title: string }) => row;
      expect(converted.sections.map(position)).toEqual([
        { index: 1, number: '1', level: 2 },
        { index: 2, number: '1.1', level: 3 },
        { index: 3, number: '1.2', level: 3 },
        { index: 6, number: '2.2', level: 3 },
      ]);
      expect(converted.sections.map(position)).toEqual(stored.sections.map(position));
      expect({ ...converted, sections: [] }).toEqual({ ...stored, sections: [] });
      expect(converted).toMatchObject({ title: '臺灣', categories: ['台灣', '太平洋島嶼'] });
    });

    it('sections fallback: the full read behind it converts, numbered as without a variant', async () => {
      const [stored, converted] = await readBoth((svc, ctx, variant) =>
        svc.getSections(NO_TOC_TITLE, 'zh', ctx, variant),
      );
      expect(stored.sections).toEqual([
        { index: 1, number: '1', title: '名稱由來', level: 2 },
        { index: 2, number: '2', title: '別稱', level: 3 },
      ]);
      expect(converted.sections).toEqual([
        { index: 1, number: '1', title: '名称由来', level: 2 },
        { index: 2, number: '2', title: '别称', level: 3 },
      ]);
      expect({ ...converted, sections: [] }).toEqual({ ...stored, sections: [] });
    });

    it('references: footnote text converts; ids, labels, revision, and continuation offsets do not', async () => {
      const [stored, converted] = await readBoth((svc, ctx, variant) =>
        svc.getReferences('珍珠奶茶', 'zh', ctx, undefined, variant),
      );
      // The renderer folds the title's ideographic space (U+3000) to a space, variant or not.
      expect(converted.references.map((entry) => entry.text)).toEqual([
        '吴德亮. 珍奶效應另一章 兩大龍頭爭奪發明權. 新台湾新闻周刊. 2004-09-30.',
        '赖俊廷. 十花堂 茶飲連鎖業新悍將. 经济日报. 2011-12-17.',
      ]);
      const position = ({ text: _t, ...entry }: { text: string }) => entry;
      expect(converted.references.map(position)).toEqual([
        { id: 'cite_note-1', label: '1' },
        { id: 'cite_note-2', label: '2' },
      ]);
      expect(converted.references.map(position)).toEqual(stored.references.map(position));
      expect({ ...converted, references: [] }).toEqual({ ...stored, references: [] });

      const svc = getWikipediaService();
      const next = await svc.getReferences(
        '珍珠奶茶',
        'zh',
        createMockContext(),
        REFERENCES_CONTINUATION,
        ZH_CN,
      );
      expect(next.revisionId).toBe(BUBBLE_TEA_REVISION);
      expect(next.references[REFERENCES_CONTINUATION.offset]?.text).toBe(
        '赖俊廷. 十花堂 茶飲連鎖業新悍將. 经济日报. 2011-12-17.',
      );
    });

    it('table-of-contents lookup: the lines convert; index, number, level, and anchor do not', async () => {
      const [stored, converted] = await readBoth((svc, ctx, variant) =>
        svc.getArticleToc('臺灣', 'zh', ctx, variant),
      );
      expect(converted?.tocdata?.sections?.map((row) => row.line)).toEqual(
        TOC_ZH_CN.tocdata.sections.map((row) => row.line),
      );
      const position = ({ line: _l, ...row }: { line?: string }) => row;
      expect(converted?.tocdata?.sections?.map(position)).toEqual(
        stored?.tocdata?.sections?.map(position),
      );
      expect(converted?.title).toBe('臺灣');
    });
  });

  describe('resolveVariant — the per-edition variant list', () => {
    const isSiteinfo = (request: Request) =>
      new URL(request.url).searchParams.get('meta') === 'siteinfo';
    const siteinfo = (body: unknown = ZH_SITEINFO) => ({
      match: isSiteinfo,
      respond: () => Response.json(body),
    });
    const SITEINFO_REQUEST = { ...ACTION, action: 'query', meta: 'siteinfo', siprop: 'general' };
    const SR_SITEINFO = {
      batchcomplete: true,
      query: {
        general: {
          lang: 'sr',
          variants: [
            { code: 'sr', name: 'Ћир./lat.' },
            { code: 'sr-ec', name: 'Ћирилица' },
            { code: 'sr-el', name: 'Latinica' },
          ],
        },
      },
    };
    const hex = (text: string) => Buffer.from(text).toString('hex');
    const storageKey = (origin: string) => `wikipedia/variants/${hex(origin)}`;

    /** Storage that records each variant-list write with its TTL. */
    function recordingStorage() {
      const writes: Array<{ key: string; value: unknown; ttl: number | undefined }> = [];
      const storage = {
        get: async (key: string) => storageBacking.get(key) ?? null,
        set: async (key: string, value: unknown, _ctx: unknown, options?: { ttl?: number }) => {
          if (key.startsWith('wikipedia/variants/')) writes.push({ key, value, ttl: options?.ttl });
          storageBacking.set(key, value);
        },
      } as unknown as StorageService;
      return { storage, writes };
    }

    it('returns no variant, and sends no request, when none is asked for', async () => {
      const svc = initVariantService();
      const http = upstream([{ match: () => true, respond: serveZh }]);
      expect(await svc.resolveVariant('zh', undefined, createMockContext())).toEqual({ ok: true });
      expect(http.calls).toHaveLength(0);
    });

    it.each([
      { language: 'zh', body: ZH_SITEINFO, asked: 'zh-cn', variant: 'zh-cn' },
      { language: 'zh', body: ZH_SITEINFO, asked: 'zh-CN', variant: 'zh-cn' },
      { language: 'zh', body: ZH_SITEINFO, asked: 'ZH-HANT', variant: 'zh-hant' },
      { language: 'zh', body: ZH_SITEINFO, asked: 'zh', variant: 'zh' },
      { language: 'sr', body: SR_SITEINFO, asked: 'sr-EL', variant: 'sr-el' },
    ])(
      'resolves $asked on $language to $variant, the list spelling, from one siteinfo request',
      async ({ language, body, asked, variant }) => {
        const svc = initVariantService();
        const http = upstream([siteinfo(body)]);
        expect(await svc.resolveVariant(language, asked, createMockContext())).toEqual({
          ok: true,
          variant,
        });
        expect(http.calls.map(({ request }) => requestOf(request))).toEqual([SITEINFO_REQUEST]);
        expect(new URL(http.calls[0]!.request.url).origin).toBe(
          VARIANT_EDITION_INDEX.hosts[language],
        );
        expect([...http.calls[0]!.request.headers.keys()].sort()).toEqual(EXPECTED_BASE_HEADERS);
      },
    );

    it('reports the edition codes for one it does not list (zh-xx on zh)', async () => {
      const svc = initVariantService();
      upstream([siteinfo()]);
      expect(await svc.resolveVariant('zh', 'zh-xx', createMockContext())).toEqual({
        ok: false,
        variants: ZH_VARIANTS,
      });
    });

    it('reports no codes on an edition without a converter (zh-cn on en)', async () => {
      const svc = initVariantService();
      upstream([siteinfo(EN_SITEINFO)]);
      expect(await svc.resolveVariant('en', 'zh-cn', createMockContext())).toEqual({
        ok: false,
        variants: [],
      });
    });

    it('caches each edition for 24 hours from the fetch, in the memo and in storage', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-11-27T00:00:00.000Z'));
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const { storage, writes } = recordingStorage();
      const svc = initVariantService(undefined, storage);
      const http = upstream([siteinfo()]);
      const ctx = createMockContext();

      await svc.resolveVariant('zh', 'zh-cn', ctx);
      expect(await svc.resolveVariant('zh', 'zh-tw', ctx)).toEqual({ ok: true, variant: 'zh-tw' });
      expect(http.calls).toHaveLength(1);
      expect(writes).toEqual([
        {
          key: storageKey(ZH_ORIGIN),
          value: { variants: ZH_VARIANTS, fetchedAt: Date.parse('2026-11-27T00:00:00.000Z') },
          ttl: 86_400,
        },
      ]);

      // A new process reads the stored list instead of fetching it.
      const restarted = initVariantService(undefined, storage);
      vi.setSystemTime(new Date('2026-11-27T23:59:59.000Z'));
      expect(await restarted.resolveVariant('zh', 'zh-hk', ctx)).toEqual({
        ok: true,
        variant: 'zh-hk',
      });
      expect(http.calls).toHaveLength(1);

      // 24 hours after the fetch, the list is read again.
      vi.setSystemTime(new Date('2026-11-28T00:00:00.000Z'));
      await restarted.resolveVariant('zh', 'zh-cn', ctx);
      expect(http.calls).toHaveLength(2);
    });

    it('keys the list by edition host, so two codes of one edition share it', async () => {
      const svc = initVariantService();
      const http = upstream([siteinfo(EN_SITEINFO)]);
      const ctx = createMockContext();
      expect(await svc.resolveVariant('gsw', 'gsw-ch', ctx)).toEqual({ ok: false, variants: [] });
      expect(await svc.resolveVariant('als', 'gsw-ch', ctx)).toEqual({ ok: false, variants: [] });
      expect(http.calls.map(({ request }) => new URL(request.url).origin)).toEqual([
        'https://als.wikipedia.org',
      ]);
    });

    it('sends one lookup for concurrent callers', async () => {
      const svc = initVariantService();
      const http = upstream([siteinfo()]);
      const results = await Promise.all(
        ['zh-cn', 'zh-tw', 'zh-xx'].map((code) =>
          svc.resolveVariant('zh', code, createMockContext()),
        ),
      );
      expect(results).toEqual([
        { ok: true, variant: 'zh-cn' },
        { ok: true, variant: 'zh-tw' },
        { ok: false, variants: ZH_VARIANTS },
      ]);
      expect(http.calls).toHaveLength(1);
    });

    it('gives each of two editions looked up at once its own list, from one request per host', async () => {
      const svc = initVariantService();
      const SR_ORIGIN = 'https://sr.wikipedia.org';
      const fromHost = (origin: string) => (request: Request) =>
        isSiteinfo(request) && new URL(request.url).origin === origin;
      const http = upstream([
        { match: fromHost(ZH_ORIGIN), respond: () => Response.json(ZH_SITEINFO) },
        { match: fromHost(SR_ORIGIN), respond: () => Response.json(SR_SITEINFO) },
      ]);
      const ctx = createMockContext();

      expect(
        await Promise.all([
          svc.resolveVariant('zh', 'zh-cn', ctx),
          svc.resolveVariant('sr', 'sr-el', ctx),
        ]),
      ).toEqual([
        { ok: true, variant: 'zh-cn' },
        { ok: true, variant: 'sr-el' },
      ]);
      const origins = () => http.calls.map(({ request }) => new URL(request.url).origin).sort();
      expect(origins()).toEqual([SR_ORIGIN, ZH_ORIGIN]);
      // Each list is kept under its own host: neither edition is asked again or answered the other's.
      expect(await svc.resolveVariant('sr', 'zh-tw', ctx)).toEqual({
        ok: false,
        variants: ['sr', 'sr-ec', 'sr-el'],
      });
      expect(await svc.resolveVariant('zh', 'sr-ec', ctx)).toEqual({
        ok: false,
        variants: ZH_VARIANTS,
      });
      expect(origins()).toEqual([SR_ORIGIN, ZH_ORIGIN]);
    });

    it.each([
      [
        'an error envelope',
        () =>
          Response.json({
            error: { code: 'unknown_siprop', info: 'Unrecognized value for parameter "siprop".' },
          }),
      ],
      ['a body without siteinfo', () => Response.json({ batchcomplete: true })],
      [
        'variants of another shape',
        () => Response.json({ query: { general: { variants: ['zh-cn'] } } }),
      ],
      ['a 404', () => new Response('Not Found', { status: 404 })],
    ])(
      'fails as ServiceUnavailable on %s with nothing cached, caches nothing, and asks again next call',
      async (_label, failure) => {
        const { storage, writes } = recordingStorage();
        const svc = initVariantService(undefined, storage);
        const http = upstream([{ match: isSiteinfo, respond: failure, once: true }, siteinfo()]);
        const ctx = createMockContext();

        const error = await svc.resolveVariant('zh', 'zh-cn', ctx).then(
          () => undefined,
          (err: unknown) => err,
        );
        expect(error).toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
          message:
            'Could not read the script variants the "zh" edition accepts, so variant cannot be checked. Retry the call, or omit variant to read the text as stored.',
        });
        expect(writes).toEqual([]);
        expect(http.calls).toHaveLength(1);

        expect(await svc.resolveVariant('zh', 'zh-cn', ctx)).toEqual({
          ok: true,
          variant: 'zh-cn',
        });
        expect(http.calls).toHaveLength(2);
      },
    );

    it('rejects only a cancelled caller; the shared lookup it started completes for the others', async () => {
      const svc = initVariantService();
      // Warm the edition index, so the caller started first is the one that starts the lookup.
      await svc.isUnknownEdition('zh', createMockContext());
      const sent = Promise.withResolvers<void>();
      const answer = Promise.withResolvers<void>();
      const requestSignals: Array<AbortSignal | undefined> = [];
      // Answer the way a real fetch does: reject once the request's own signal aborts.
      const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
        const signal = init?.signal ?? undefined;
        requestSignals.push(signal);
        const aborted = Promise.withResolvers<never>();
        signal?.addEventListener('abort', () => aborted.reject(signal.reason), { once: true });
        sent.resolve();
        signal?.throwIfAborted();
        await Promise.race([answer.promise, aborted.promise]);
        return Response.json(ZH_SITEINFO);
      });
      onTestFinished(() => {
        spy.mockRestore();
      });
      const first = new AbortController();
      const reason = new DOMException('first caller went away', 'AbortError');

      const cancelled = svc.resolveVariant('zh', 'zh-cn', {
        ...createMockContext(),
        signal: first.signal,
      });
      await sent.promise;
      const served = svc.resolveVariant('zh', 'zh-tw', createMockContext());
      first.abort(reason);
      answer.resolve();

      expect(await Promise.allSettled([cancelled, served])).toEqual([
        { status: 'rejected', reason },
        { status: 'fulfilled', value: { ok: true, variant: 'zh-tw' } },
      ]);
      // One request, and the caller that left never cancelled it.
      expect(requestSignals).toHaveLength(1);
      expect(requestSignals[0]?.aborted).toBe(false);
      // The lookup the cancelled caller started finished and was cached for everyone.
      expect(await svc.resolveVariant('zh', 'zh-cn', createMockContext())).toEqual({
        ok: true,
        variant: 'zh-cn',
      });
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('bounds a stalled lookup at 6 s, retry included, so the read it gates fits a 60 s client timeout', async () => {
      vi.useFakeTimers();
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const svc = initVariantService();
      await svc.isUnknownEdition('zh', createMockContext());
      let requests = 0;
      const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
        requests++;
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
      });
      onTestFinished(() => {
        spy.mockRestore();
      });
      const startedAt = Date.now();

      const outcome = svc.resolveVariant('zh', 'zh-cn', createMockContext()).then(
        () => undefined,
        (err: unknown) => err,
      );
      await vi.runAllTimersAsync();

      expect(await outcome).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
      expect(Date.now() - startedAt).toBeLessThanOrEqual(6_000);
      expect(requests).toBe(2);
    });

    it('starts no lookup for a caller already cancelled', async () => {
      const svc = initVariantService();
      const http = upstream([siteinfo()]);
      // Warm the edition index, so the cancellation is the variant lookup's own check.
      await svc.isUnknownEdition('zh', createMockContext());
      const gone = new AbortController();
      const reason = new DOMException('already gone', 'AbortError');
      gone.abort(reason);

      await expect(
        svc.resolveVariant('zh', 'zh-cn', { ...createMockContext(), signal: gone.signal }),
      ).rejects.toBe(reason);
      expect(http.calls).toHaveLength(0);
    });

    it('reads the list from the configured host in single-instance override mode', async () => {
      const MIRROR = 'https://mirror.example.org';
      const svc = initVariantService(MIRROR);
      const http = upstream([siteinfo()]);
      const ctx = createMockContext();

      expect(await svc.resolveVariant('zh', 'zh-CN', ctx)).toEqual({ ok: true, variant: 'zh-cn' });
      // Every language routes at the one host, so they share its one list.
      expect(await svc.resolveVariant('fr', 'zh-tw', ctx)).toEqual({ ok: true, variant: 'zh-tw' });
      expect(http.calls.map(({ request }) => new URL(request.url).origin)).toEqual([MIRROR]);
      expect(storageBacking.get(storageKey(MIRROR))).toMatchObject({ variants: ZH_VARIANTS });
      expect(svc.fetchEditionIndex).not.toHaveBeenCalled();
    });

    it('names the configured Wikipedia host when the variant list cannot be read in override mode (#96)', async () => {
      const MIRROR = 'https://sr.wikipedia.org';
      const svc = initVariantService(MIRROR);
      const http = upstream([
        { match: isSiteinfo, respond: () => Response.json({ error: { code: 'internal' } }) },
      ]);
      const ctx = createMockContext();

      const error = await svc.resolveVariant('zh', 'sr-el', ctx).then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message:
          'Could not read the script variants the configured Wikipedia host accepts, so variant cannot be checked. Retry the call, or omit variant to read the text as stored.',
      });
      expect(http.calls.map(({ request }) => new URL(request.url).origin)).toEqual([MIRROR]);
    });

    it.each([
      ['another shape', { variants: 'zh-cn' }],
      ['no fetch time', { variants: ZH_VARIANTS }],
    ])('refetches when storage holds an entry of %s', async (_label, entry) => {
      storageBacking.set(storageKey(ZH_ORIGIN), entry);
      const svc = initVariantService();
      const http = upstream([siteinfo()]);
      expect(await svc.resolveVariant('zh', 'zh-cn', createMockContext())).toEqual({
        ok: true,
        variant: 'zh-cn',
      });
      expect(http.calls).toHaveLength(1);
    });

    it('refetches and warns when the storage read throws', async () => {
      const warned = captureWarnings();
      const throwingStorage = {
        get: async () => {
          throw new Error('storage backend offline');
        },
        set: async () => undefined,
      } as unknown as StorageService;
      const svc = initVariantService(undefined, throwingStorage);
      const http = upstream([siteinfo()]);

      expect(await svc.resolveVariant('zh', 'zh-cn', createMockContext())).toEqual({
        ok: true,
        variant: 'zh-cn',
      });
      expect(http.calls).toHaveLength(1);
      expect(warned).toHaveBeenCalledWith(
        expect.stringContaining('variant list unreadable from storage'),
        expect.anything(),
      );
    });
  });
});

describe('WikipediaService — caller cancellation', () => {
  /** Record the `signal` the upstream request was issued with, answering a minimal 200. */
  function stubFetch() {
    const seen: (AbortSignal | null | undefined)[] = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      seen.push(init?.signal);
      return Promise.resolve(
        new Response('{"extract":"x"}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
    return seen;
  }

  it("composes the handler context's AbortSignal into the upstream request", async () => {
    const svc = initService();
    const seen = stubFetch();
    const controller = new AbortController();
    // The live handler `Context` carries a signal; `RequestContext` does not declare one, and
    // `fetchWithTimeout` strips non-serializable context fields — so the service has to pass it
    // through explicitly for a client disconnect to cancel the in-flight request.
    const ctx = { ...createMockContext(), signal: controller.signal };

    await svc.restGet('en', '/page/summary/Test', ctx);

    const issued = seen[0];
    expect(issued).toBeInstanceOf(AbortSignal);
    expect(issued?.aborted).toBe(false);

    controller.abort();
    expect(issued?.aborted).toBe(true);
  });

  it('issues the request when the context carries no signal', async () => {
    const svc = initService();
    const seen = stubFetch();
    const { signal: _unused, ...ctx } = createMockContext();

    await expect(svc.restGet('en', '/page/summary/Test', ctx)).resolves.toMatchObject({
      extract: 'x',
    });
    // The timeout deadline is still armed — only the caller-cancellation half is absent.
    expect(seen[0]).toBeInstanceOf(AbortSignal);
  });
});

describe('isBlankTitle — blank/whitespace title guard (issue #20)', () => {
  it('flags empty and whitespace-only titles', () => {
    expect(isBlankTitle('')).toBe(true);
    expect(isBlankTitle('   ')).toBe(true);
    expect(isBlankTitle('\t\n ')).toBe(true);
  });

  it('accepts a non-blank title (surrounding whitespace is not blank)', () => {
    expect(isBlankTitle('Python')).toBe(false);
    expect(isBlankTitle('  Python  ')).toBe(false);
  });
});

describe('WikipediaService — redirect resolution (issue #19)', () => {
  beforeEach(() => {
    initService();
  });

  it('getArticleFull requests redirect resolution and surfaces the resolved title/pageid', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    const spy = vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: {
        redirects: [{ from: 'NYC', to: 'New York City' }],
        pageid: 645042,
        title: 'New York City',
        text: '<p>New York City is the most populous city in the United States.</p>',
        tocdata: { sections: [] },
        properties: {},
      },
    });

    const result = await svc.getArticleFull('NYC', 'en', ctx);
    // The alias resolves to the target article rather than an empty redirect stub.
    expect(spy).toHaveBeenCalledWith(
      'en',
      expect.objectContaining({ action: 'parse', page: 'NYC', redirects: 'true' }),
      ctx,
      { timeoutMs: 25_000 },
    );
    expect(result.title).toBe('New York City');
    expect(result.pageid).toBe(645042);
    expect(result.content).toContain('New York City');
  });

  it('getArticleSection requests redirect resolution and surfaces the resolved title', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    const spy = vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: {
        title: 'New York City',
        pageid: 645042,
        text: '<div class="mw-heading mw-heading2"><h2 id="Etymology">Etymology</h2></div>\n<p>In 1664, New York was named after the Duke of York.\n</p>',
      },
    });

    const result = await svc.getArticleSection('NYC', 1, 'en', ctx);
    expect(spy).toHaveBeenCalledWith('en', expect.objectContaining({ redirects: 'true' }), ctx);
    expect(result.title).toBe('New York City');
    expect(result.content).toContain('New York');
  });

  it('getSections requests redirect resolution via prop=tocdata and surfaces the resolved title', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    const spy = vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: {
        title: 'New York City',
        pageid: 645042,
        tocdata: {
          sections: [{ tocLevel: 1, hLevel: 2, line: 'Etymology', number: '1', index: '1' }],
        },
      },
    });

    const result = await svc.getSections('NYC', 'en', ctx);
    // Migrated off deprecated prop=sections and resolving the alias in one call.
    expect(spy).toHaveBeenCalledWith(
      'en',
      expect.objectContaining({ prop: 'tocdata|categories|properties|revid', redirects: 'true' }),
      ctx,
    );
    expect(result.title).toBe('New York City');
    expect(result.pageid).toBe(645042);
    expect(result.sections).toHaveLength(1);
    expect(result.sections[0]).toEqual({ index: 1, number: '1', title: 'Etymology', level: 2 });
  });
});

describe('WikipediaService.search — HTML entity decoding (issue #3)', () => {
  beforeEach(() => {
    initService();
  });

  it('decodes HTML entities in search snippets', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    // Stub actionGet to return a snippet with raw HTML entities.
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        searchinfo: { totalhits: 1 },
        search: [
          {
            title: 'Test',
            pageid: 1,
            snippet: 'sous le nom d&#039;« hôtel Nikko »&amp;more<b>highlight</b>',
            wordcount: 500,
          },
        ],
      },
    });

    const { results } = await svc.search('test', 1, 'fr', ctx);
    expect(results[0]?.snippet).toBe("sous le nom d'« hôtel Nikko »&morehighlight");
  });
});

describe('WikipediaService.getArticleSection — formatversion=2 parse text (issue #1)', () => {
  beforeEach(() => {
    initService();
  });

  it('reads parse.text as a plain string (formatversion=2 shape)', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    // formatversion=2: text is `string`, not `{ '*': string }`.
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: {
        title: 'Albert Einstein',
        pageid: 736,
        text: '<div class="mw-heading mw-heading2"><h2 id="Special_relativity">Special relativity</h2></div>\n<p>Einstein developed special relativity.\n</p>',
      },
    });

    const result = await svc.getArticleSection('Albert Einstein', 28, 'en', ctx);
    expect(result.sectionTitle).toBe('Special relativity');
    expect(result.content).not.toBe('');
    expect(result.content).toContain('Einstein');
  });
});

describe('WikipediaService.getLanguages — formatversion=2 langlinks (issue #2)', () => {
  beforeEach(() => {
    initService();
  });

  it('reads langlinks using title key (not "*") and url from llprop=url', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    // formatversion=2: langlinks use `title` and optionally `url`.
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        pages: {
          '23862': {
            pageid: 23862,
            title: 'Python (programming language)',
            langlinks: [
              {
                lang: 'fr',
                title: 'Python (langage)',
                url: 'https://fr.wikipedia.org/wiki/Python_%28langage%29',
              },
            ],
          },
        },
      },
    });

    const { languages } = await svc.getLanguages('Python (programming language)', 'en', ctx);
    expect(languages).toHaveLength(1);
    expect(languages[0]?.title).toBe('Python (langage)');
    expect(languages[0]?.url).toBe('https://fr.wikipedia.org/wiki/Python_%28langage%29');
    expect(languages[0]?.languageCode).toBe('fr');
    expect(languages[0]?.editionCode).toBe('fr');
  });
});

describe('WikipediaService.getLanguages — editionCode derivation (issue #17)', () => {
  beforeEach(() => {
    initService();
  });

  it('derives editionCode from the URL host when code and subdomain diverge', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    // Alemannic: language code "gsw" but the edition lives on the "als" subdomain.
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        pages: {
          '23862': {
            pageid: 23862,
            title: 'Python (programming language)',
            langlinks: [
              {
                lang: 'gsw',
                title: 'Python (Programmiersprache)',
                url: 'https://als.wikipedia.org/wiki/Python_(Programmiersprache)',
              },
            ],
          },
        },
      },
    });

    const { languages } = await svc.getLanguages('Python (programming language)', 'en', ctx);
    expect(languages[0]?.languageCode).toBe('gsw');
    expect(languages[0]?.editionCode).toBe('als');
  });

  it('handles hyphenated edition subdomains as a single host label', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        pages: {
          '1': {
            pageid: 1,
            title: 'Test',
            langlinks: [
              { lang: 'nan', title: 'Test', url: 'https://zh-min-nan.wikipedia.org/wiki/Test' },
            ],
          },
        },
      },
    });

    const { languages } = await svc.getLanguages('Test', 'en', ctx);
    expect(languages[0]?.editionCode).toBe('zh-min-nan');
  });
});

describe('WikipediaService.search — empty results', () => {
  beforeEach(() => {
    initService();
  });

  it('returns empty results array and zero total when search has no hits', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        searchinfo: { totalhits: 0 },
        search: [],
      },
    });

    const { results, totalResults } = await svc.search('xyzzy_no_match', 10, 'en', ctx);
    expect(results).toHaveLength(0);
    expect(totalResults).toBe(0);
  });

  it('falls back to result array length when searchinfo is absent', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        search: [{ title: 'T', pageid: 1, snippet: 'S', wordcount: 10 }],
      },
    });

    const { totalResults } = await svc.search('test', 10, 'en', ctx);
    expect(totalResults).toBe(1);
  });

  it('strips HTML tags from snippets', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        searchinfo: { totalhits: 1 },
        search: [
          {
            title: 'Test',
            pageid: 1,
            snippet: '<span class="searchmatch">Python</span> is a <b>language</b>.',
            wordcount: 100,
          },
        ],
      },
    });

    const { results } = await svc.search('Python', 1, 'en', ctx);
    expect(results[0]?.snippet).toBe('Python is a language.');
    expect(results[0]?.snippet).not.toContain('<');
  });
});

describe('WikipediaService.getArticleFull — not_found handling', () => {
  beforeEach(() => {
    initService();
  });

  it('throws NotFound when parse object is absent', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({});

    await expect(svc.getArticleFull('Nonexistent', 'en', ctx)).rejects.toMatchObject({
      message: expect.stringContaining('No Wikipedia article found'),
    });
  });

  it('throws NotFound on missingtitle when near-match finds nothing', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet')
      .mockResolvedValueOnce({
        error: { code: 'missingtitle', info: "The page you specified doesn't exist." },
      })
      .mockResolvedValueOnce({ batchcomplete: true, query: { search: [] } });

    await expect(svc.getArticleFull('Nonexistent', 'en', ctx)).rejects.toMatchObject({
      message: expect.stringContaining('No Wikipedia article found'),
    });
  });

  it('throws NotFound when parsed text is empty string', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: { pageid: 1, title: 'Stub', text: '' },
    });

    await expect(svc.getArticleFull('Stub', 'en', ctx)).rejects.toMatchObject({
      message: expect.stringContaining('no readable content'),
    });
  });

  it('returns content when parsed text is present', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: {
        pageid: 23862,
        title: 'Python (programming language)',
        text: '<p>Python is a programming language.</p>',
      },
    });

    const result = await svc.getArticleFull('Python (programming language)', 'en', ctx);
    expect(result.title).toBe('Python (programming language)');
    expect(result.content).toContain('Python is a programming language');
    expect(result.pageid).toBe(23862);
  });

  it('reads the formatversion=2 parse text string, the shape upstream actually sends (characterization)', async () => {
    const svc = getWikipediaService();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: {
        pageid: 41545,
        title: 'Avogadro constant',
        text: '<p>The Avogadro constant is a ratio.</p>',
      },
    });

    const result = await svc.getArticleFull('Avogadro constant', 'en', createMockContext());
    expect(result).toMatchObject({
      title: 'Avogadro constant',
      pageid: 41545,
      content: 'The Avogadro constant is a ratio.',
    });
  });
});

describe('WikipediaService.getSummary — REST API mapping', () => {
  beforeEach(() => {
    initService();
  });

  it('maps REST summary fields to domain types', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'restGet').mockResolvedValue({
      type: 'standard',
      title: 'Python (programming language)',
      pageid: 23862,
      wikibase_item: 'Q28865',
      description: 'General-purpose programming language',
      extract: 'Python is a high-level language.',
      thumbnail: { source: 'https://example.com/python.png' },
    });

    const result = await svc.getSummary('Python (programming language)', 'en', ctx);
    expect(result.title).toBe('Python (programming language)');
    expect(result.pageType).toBe('standard');
    expect(result.pageid).toBe(23862);
    expect(result.wikidataQid).toBe('Q28865');
    expect(result.description).toBe('General-purpose programming language');
    expect(result.extract).toBe('Python is a high-level language.');
    expect(result.thumbnailUrl).toBe('https://example.com/python.png');
  });

  it('returns metadata and an empty extract when REST summary has none', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'restGet').mockResolvedValue({
      type: 'standard',
      title: 'Empty Article',
      pageid: 1,
    });

    await expect(svc.getSummary('Empty Article', 'en', ctx)).resolves.toMatchObject({
      title: 'Empty Article',
      pageid: 1,
      extract: '',
    });
  });

  it('marks 404 an expected status so an article miss is not logged as an error', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    const spy = vi.spyOn(svc, 'restGet').mockResolvedValue({
      type: 'standard',
      title: 'Test',
      extract: 'Content.',
    });

    await svc.getSummary('Test', 'en', ctx);
    expect(spy).toHaveBeenCalledWith('en', '/page/summary/Test', ctx, {
      expectedStatuses: [404],
    });
  });

  it('maps coordinates, canonical URL, and revision from the REST payload (issue #44)', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'restGet').mockResolvedValue({
      type: 'standard',
      title: 'Eiffel Tower',
      pageid: 9232,
      extract: 'The Eiffel Tower is a tower in Paris.',
      coordinates: { lat: 48.85822222, lon: 2.2945 },
      content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Eiffel_Tower' } },
      revision: '1374916289',
      timestamp: '2026-09-14T20:37:52Z',
    });

    const result = await svc.getSummary('Eiffel Tower', 'en', ctx);
    expect(result.latitude).toBe(48.85822222);
    expect(result.longitude).toBe(2.2945);
    expect(result.url).toBe('https://en.wikipedia.org/wiki/Eiffel_Tower');
    expect(result.revisionId).toBe('1374916289');
    expect(result.lastModified).toBe('2026-09-14T20:37:52Z');
  });

  it('reads an explicit null coordinates the same as an absent one (issue #44)', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    // A non-geotagged article carries the key with a null value rather than omitting it.
    vi.spyOn(svc, 'restGet').mockResolvedValue({
      type: 'standard',
      title: 'Vantablack',
      pageid: 46654049,
      extract: 'Vantablack is a class of super-black coatings.',
      coordinates: null,
      content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Vantablack' } },
      revision: '1372000000',
      timestamp: '2026-08-01T00:00:00Z',
    });

    const result = await svc.getSummary('Vantablack', 'en', ctx);
    expect(result.latitude).toBeUndefined();
    expect(result.longitude).toBeUndefined();
    // The rest of the passthrough is unaffected by the absent coordinate.
    expect(result.url).toBe('https://en.wikipedia.org/wiki/Vantablack');
    expect(result.revisionId).toBe('1372000000');
  });

  it('leaves every added field undefined when the payload omits them (issue #44)', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'restGet').mockResolvedValue({
      type: 'standard',
      title: 'Sparse',
      extract: 'Sparse payload.',
    });

    const result = await svc.getSummary('Sparse', 'en', ctx);
    expect(result.latitude).toBeUndefined();
    expect(result.longitude).toBeUndefined();
    expect(result.url).toBeUndefined();
    expect(result.revisionId).toBeUndefined();
    expect(result.lastModified).toBeUndefined();
  });

  it('drops a half-populated coordinate rather than reporting one axis (issue #44)', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'restGet').mockResolvedValue({
      type: 'standard',
      title: 'Half Coordinate',
      extract: 'Only one axis.',
      coordinates: { lat: 48.8 },
    });

    const result = await svc.getSummary('Half Coordinate', 'en', ctx);
    expect(result.latitude).toBeUndefined();
    expect(result.longitude).toBeUndefined();
  });

  it('wraps NotFound from restGet into a user-friendly message', async () => {
    const { McpError, JsonRpcErrorCode } = await import('@cyanheads/mcp-ts-core/errors');
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'restGet').mockRejectedValue(
      new McpError(JsonRpcErrorCode.NotFound, 'Not found'),
    );

    await expect(svc.getSummary('Missing', 'en', ctx)).rejects.toMatchObject({
      message: expect.stringContaining('No Wikipedia article found'),
    });
  });
});

describe('WikipediaService.getArticleSection — error codes', () => {
  beforeEach(() => {
    initService();
  });

  it('throws ValidationError for nosuchsection error code', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      error: { code: 'nosuchsection', info: 'There is no section 99.' },
    });

    await expect(svc.getArticleSection('Python', 99, 'en', ctx)).rejects.toMatchObject({
      message: expect.stringContaining('does not exist'),
    });
  });

  it('throws NotFound for missingtitle error code', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      error: { code: 'missingtitle', info: 'The page you requested does not exist.' },
    });

    await expect(svc.getArticleSection('Nonexistent', 1, 'en', ctx)).rejects.toMatchObject({
      message: expect.stringContaining('No Wikipedia article found'),
    });
  });

  it('throws ServiceUnavailable for unknown API error codes', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      error: { code: 'unknownerror', info: 'Something went wrong.' },
    });

    await expect(svc.getArticleSection('Python', 1, 'en', ctx)).rejects.toMatchObject({
      message: expect.stringContaining('Wikipedia API error'),
    });
  });

  it('derives sectionTitle from the rendered heading, markup stripped', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: {
        title: 'Roman Empire',
        pageid: 25507,
        // tocdata reports this heading as `<i>Pax Romana</i>`; the rendered text carries no markup.
        text: '<div class="mw-heading mw-heading3"><h3 id="Pax_Romana"><i>Pax Romana</i></h3></div>\n<p>The Roman peace lasted two centuries.\n</p>',
      },
    });

    const result = await svc.getArticleSection('Roman Empire', 3, 'en', ctx);
    expect(result.sectionTitle).toBe('Pax Romana');
    expect(result.content).toContain('Roman peace');
  });

  it('falls back to "Section N" title when the rendered section has no heading', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: {
        title: 'Article',
        pageid: 42,
        text: '<p>Just plain text without a heading.\n</p>',
      },
    });

    const result = await svc.getArticleSection('Article', 5, 'en', ctx);
    expect(result.sectionTitle).toBe('Section 5');
  });
});

describe('WikipediaService.getSections — error codes and fallback', () => {
  beforeEach(() => {
    initService();
  });

  it('throws NotFound for missingtitle error code', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      error: { code: 'missingtitle', info: 'The page does not exist.' },
    });

    await expect(svc.getSections('Nonexistent', 'en', ctx)).rejects.toMatchObject({
      message: expect.stringContaining('No Wikipedia article found'),
    });
  });

  it('throws ServiceUnavailable for unknown API error codes', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      error: { code: 'unknownerror', info: 'Something went wrong.' },
    });

    await expect(svc.getSections('Python', 'en', ctx)).rejects.toMatchObject({
      message: expect.stringContaining('Wikipedia API error'),
    });
  });

  it('maps section fields from parse.tocdata.sections correctly (issue #25)', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    // prop=tocdata shape: sections nest under parse.tocdata and hLevel is a number (prop=sections
    // put them at parse.sections with a string `level`). Output must be identical either way.
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: {
        title: 'Python (programming language)',
        pageid: 23862,
        tocdata: {
          sections: [
            { tocLevel: 1, hLevel: 2, line: 'History', number: '1', index: '1' },
            { tocLevel: 2, hLevel: 3, line: 'Origins', number: '1.1', index: '2' },
          ],
        },
      },
    });

    const result = await svc.getSections('Python (programming language)', 'en', ctx);
    expect(result.title).toBe('Python (programming language)');
    expect(result.pageid).toBe(23862);
    expect(result.sections).toHaveLength(2);
    expect(result.sections[0]).toEqual({ index: 1, number: '1', title: 'History', level: 2 });
    expect(result.sections[1]).toEqual({ index: 2, number: '1.1', title: 'Origins', level: 3 });
  });
});

describe('WikipediaService.getSections — tocdata line is rendered HTML (issue #36)', () => {
  beforeEach(() => {
    initService();
  });

  it('strips tags, decodes entities once, and folds no-break spaces in section titles', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    // `line` is rendered HTML, not plain text. The first two entries are verbatim from
    // es:Semana Santa en Sevilla, whose Roman-numeral century template wraps its numeral in a
    // <span> and whose heading wikitext used `&nbsp;`, reaching the API as a literal U+00A0. The
    // last three cover the two entity cases and a line that is already plain.
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: {
        title: 'Semana Santa en Sevilla',
        pageid: 1174639,
        tocdata: {
          sections: [
            {
              tocLevel: 2,
              hLevel: 3,
              line: 'Siglos <span>XVI</span> y <span>XVII</span>',
              number: '5.1',
              index: '32',
            },
            {
              tocLevel: 2,
              hLevel: 3,
              line: 'Siglo <span>XVIII</span>',
              number: '5.2',
              index: '33',
            },
            { tocLevel: 1, hLevel: 2, line: 'Pasos &amp; palios', number: '6', index: '36' },
            {
              tocLevel: 1,
              hLevel: 2,
              line: 'El tag &amp;lt;ref&amp;gt;',
              number: '7',
              index: '37',
            },
            { tocLevel: 1, hLevel: 2, line: 'Historia', number: '8', index: '38' },
          ],
        },
      },
    });

    const result = await svc.getSections('Semana Santa en Sevilla', 'es', ctx);

    expect(result.sections.map((s) => s.title)).toEqual([
      'Siglos XVI y XVII',
      'Siglo XVIII',
      // One decode pass: `&amp;` becomes `&` …
      'Pasos & palios',
      // … and the same pass leaves `&amp;lt;` as the literal text `&lt;` rather than re-reading it
      // as a tag delimiter (issue #3's single-pass rule).
      'El tag &lt;ref&gt;',
      // A line that is already plain text comes back unchanged.
      'Historia',
    ]);
    for (const section of result.sections) {
      expect(section.title).not.toMatch(/[<> ]/);
    }
  });

  it('leaves the empty-tocdata fallback deriving headings from the article text', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockImplementation(async (_lang, params) => {
      if (params.prop === 'flagged') {
        return { batchcomplete: true, query: { pages: [{ pageid: 42, title: 'Stubby' }] } };
      }
      if (params.prop?.includes('tocdata|categories')) {
        return { parse: { title: 'Stubby', pageid: 42, tocdata: { sections: [] } } };
      }
      return {
        parse: {
          pageid: 42,
          title: 'Stubby',
          // Parser HTML: headings arrive as heading elements.
          text: '<p>Lead text.\n</p>\n<h2><span id="First">First</span></h2>\n<p>Body.\n</p>\n<h3><span id="Nested">Nested</span></h3>\n<p>More.\n</p>',
        },
      };
    });

    const result = await svc.getSections('Stubby', 'en', ctx);
    expect(result.sections).toEqual([
      { index: 1, number: '1', title: 'First', level: 2 },
      { index: 2, number: '2', title: 'Nested', level: 3 },
    ]);
  });
});

describe('WikipediaService.getSections — transcluded headings (issue #91)', () => {
  beforeEach(() => {
    initService();
  });

  const PAGE = 'New_Glenn';
  const LIST = 'List_of_New_Glenn_launches';
  /**
   * `prop=tocdata` rows 6–7 of New Glenn (revid 1388069267) as `[hLevel, line, number, index,
   * fromTitle]`. Each heading transcluded from the launch list carries a `T-N` index that restarts
   * per transclusion — `T-1` under 6.1, 6.2 and 6.3 alike — and no `codepointOffset`.
   */
  const NEW_GLENN_ROWS: Array<[number, string, string, string, string]> = [
    [2, 'Launch history', '6', '14', PAGE],
    [3, 'Statistics', '6.1', '15', PAGE],
    [4, 'Rocket configurations', '6.1.1', 'T-1', LIST],
    [4, 'Launch outcomes', '6.1.2', 'T-2', LIST],
    [4, 'Booster landings', '6.1.3', 'T-3', LIST],
    [3, 'List of launches', '6.2', '16', PAGE],
    [4, '2025', '6.2.1', 'T-1', LIST],
    [4, '2026', '6.2.2', 'T-2', LIST],
    [3, 'Planned launches', '6.3', '17', PAGE],
    [4, '2027', '6.3.1', 'T-1', LIST],
    [4, '2028', '6.3.2', 'T-2', LIST],
    [4, '2029 and beyond', '6.3.3', 'T-3', LIST],
    [2, 'See also', '7', '18', PAGE],
  ];
  const NEW_GLENN_TOC = {
    sections: NEW_GLENN_ROWS.map(([hLevel, line, number, index, fromTitle]) => ({
      tocLevel: hLevel - 1,
      hLevel,
      line,
      number,
      index,
      fromTitle,
      anchor: line.replaceAll(' ', '_'),
    })),
  };

  it.each([
    ['0', 0],
    ['15', 15],
    ['9007199254740991', 9007199254740991],
    ['T-1', undefined],
    ['', undefined],
    ['3a', undefined],
    ['05', undefined],
    ['-1', undefined],
    ['-0', undefined],
    ['1e2', undefined],
    ['0x10', undefined],
    ['1.0', undefined],
    [' 7', undefined],
    ['7 ', undefined],
    ['9007199254740993', undefined],
    [undefined, undefined],
  ])('reads tocdata index %j as section_index %j', (raw, expected) => {
    expect(tocSectionIndex(raw)).toBe(expected);
  });

  it('characterizes a redirect into a transcluded heading as naming the section without an index', () => {
    const toc = { tocdata: NEW_GLENN_TOC };
    // A fragment that resolves to a numbered heading earns its index…
    expect(redirectInfo([{ from: 'Alias', tofragment: 'Statistics' }], toc)).toEqual({
      redirected_from: 'Alias',
      redirect_section: 'Statistics',
      redirect_section_index: 15,
    });
    // …and one that resolves to a transcluded heading keeps its name only: `T-1` reads no section.
    expect(redirectInfo([{ from: 'Alias', tofragment: 'Rocket_configurations' }], toc)).toEqual({
      redirected_from: 'Alias',
      redirect_section: 'Rocket configurations',
    });
  });

  it.each(['05', ' 15', '1e1', ''])(
    'names the section a redirect targets without an index when its tocdata index is %j',
    (index) => {
      const toc = { tocdata: { sections: [{ line: 'Statistics', index, anchor: 'Statistics' }] } };
      expect(redirectInfo([{ from: 'Alias', tofragment: 'Statistics' }], toc)).toEqual({
        redirected_from: 'Alias',
        redirect_section: 'Statistics',
      });
    },
  );

  it('keeps only the numbered rows, in order with their upstream index, number and level', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    const spy = vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: { title: 'New Glenn', pageid: 51585988, tocdata: NEW_GLENN_TOC },
    });

    const result = await svc.getSections('New Glenn', 'en', ctx);
    expect(result.sections).toEqual([
      { index: 14, number: '6', title: 'Launch history', level: 2 },
      { index: 15, number: '6.1', title: 'Statistics', level: 3 },
      { index: 16, number: '6.2', title: 'List of launches', level: 3 },
      { index: 17, number: '6.3', title: 'Planned launches', level: 3 },
      { index: 18, number: '7', title: 'See also', level: 2 },
    ]);
    expect(result.unindexedHeadings).toBe(8);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenCalledWith('en', expect.objectContaining({ action: 'parse' }), ctx);
    expect(spy).toHaveBeenCalledWith(
      'en',
      expect.objectContaining({ action: 'query', prop: 'flagged' }),
      expect.anything(),
      expect.objectContaining({ maxRetries: 0 }),
    );
  });

  it('reports no unindexed headings for a table of contents whose rows are all numbered', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: {
        title: 'Python (programming language)',
        tocdata: {
          sections: [{ tocLevel: 1, hLevel: 2, line: 'History', number: '1', index: '1' }],
        },
      },
    });

    const result = await svc.getSections('Python (programming language)', 'en', ctx);
    expect(result.sections).toEqual([{ index: 1, number: '1', title: 'History', level: 2 }]);
    expect(result.unindexedHeadings).toBe(0);
  });

  it('answers a table of contents of transcluded rows alone from that one request, never the extract fallback', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    const spy = vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: {
        title: 'Transcluder',
        pageid: 7,
        tocdata: {
          sections: [
            { hLevel: 2, line: 'Borrowed', number: '1', index: 'T-1', fromTitle: 'Source' },
            { hLevel: 2, line: 'Generated', number: '2', index: '' },
          ],
        },
      },
    });

    const result = await svc.getSections('Transcluder', 'en', ctx);
    expect(result).toMatchObject({
      title: 'Transcluder',
      pageid: 7,
      sections: [],
      unindexedHeadings: 2,
    });
    // The extract fallback would number these headings by position, counting the transcluded ones.
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenCalledWith('en', expect.objectContaining({ action: 'parse' }), ctx);
    expect(spy).not.toHaveBeenCalledWith(
      'en',
      expect.objectContaining({ prop: 'text|revid|tocdata|properties' }),
      expect.anything(),
    );
  });
});

describe('WikipediaService — disambiguation flag and categories (issues #77, #83)', () => {
  beforeEach(() => {
    initService();
  });

  const actionIs = (action: string) => (request: Request) =>
    new URL(request.url).searchParams.get('action') === action;
  const paramsOf = (call: { request: Request }) => new URL(call.request.url).searchParams;

  /** `action=parse&prop=tocdata|categories|properties` for Mercury, trimmed from the live payload. */
  const MERCURY_PARSE = {
    parse: {
      title: 'Mercury',
      pageid: 19007,
      tocdata: {
        sections: [
          { tocLevel: 1, hLevel: 2, line: 'Companies', number: '1', index: '1' },
          { tocLevel: 1, hLevel: 2, line: 'Computing', number: '2', index: '2' },
        ],
      },
      categories: [
        { sortkey: '', category: 'All_article_disambiguation_pages', hidden: true },
        { sortkey: '', category: 'Disambiguation_pages' },
        { sortkey: '', category: 'All_disambiguation_pages_in_need_of_cleanup', hidden: true },
        { sortkey: '', category: 'Place_name_disambiguation_pages' },
        { sortkey: '', category: 'Ship_disambiguation_pages' },
      ],
      properties: {
        'wikibase-shortdesc': 'Topics referred to by the same term',
        disambiguation: '',
        wikibase_item: 'Q48397',
      },
    },
  };

  it('reads the TOC, the visible categories, and the disambiguation flag from one parse request', async () => {
    const http = createFetchMock([
      { match: actionIs('parse'), respond: Response.json(MERCURY_PARSE) },
    ]);
    http.install();
    try {
      const result = await getWikipediaService().getSections('Mercury', 'en', createMockContext());
      expect(result.sections.map((s) => s.title)).toEqual(['Companies', 'Computing']);
      // Hidden maintenance categories stay out; the rest keep upstream order, underscores as spaces.
      expect(result.categories).toEqual([
        'Disambiguation pages',
        'Place name disambiguation pages',
        'Ship disambiguation pages',
      ]);
      expect(result.disambiguation).toBe(true);
      expect(http.calls).toHaveLength(2);
      expect(paramsOf(http.calls[0]!).get('prop')).toBe('tocdata|categories|properties|revid');
      expect(paramsOf(http.calls[0]!).get('redirects')).toBe('true');
      expect(paramsOf(http.calls[1]!).get('prop')).toBe('flagged');
    } finally {
      http.restore();
    }
  });

  it('reports an ordinary article unflagged, and its categories with the punctuation they carry', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Peace of Westphalia',
            pageid: 24398,
            tocdata: { sections: [{ hLevel: 2, line: 'Background', number: '1', index: '1' }] },
            categories: [
              { sortkey: '', category: 'Articles_with_short_description', hidden: true },
              { sortkey: '', category: '1648_treaties' },
              { sortkey: '', category: "Thirty_Years'_War_treaties" },
              { sortkey: '', category: 'Christina,_Queen_of_Sweden' },
              { sortkey: '', category: '"Weird_Al"_Yankovic' },
            ],
            properties: { defaultsort: 'Westphalia, Peace of', wikibase_item: 'Q154705' },
          },
        }),
      },
    ]);
    http.install();
    try {
      const result = await getWikipediaService().getSections(
        'Peace of Westphalia',
        'en',
        createMockContext(),
      );
      expect(result.categories).toEqual([
        '1648 treaties',
        "Thirty Years' War treaties",
        'Christina, Queen of Sweden',
        '"Weird Al" Yankovic',
      ]);
      expect(result.disambiguation).toBe(false);
    } finally {
      http.restore();
    }
  });

  it('carries a German category name through without a namespace prefix to strip', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Westfälischer Friede',
            tocdata: { sections: [{ hLevel: 2, line: 'Vorgeschichte', number: '1', index: '1' }] },
            categories: [
              { sortkey: '', category: 'Westfälischer_Friede' },
              { sortkey: '', category: 'Vertrag_(17._Jahrhundert)' },
              { sortkey: '', category: '1648' },
            ],
            properties: {},
          },
        }),
      },
    ]);
    http.install();
    try {
      const result = await getWikipediaService().getSections(
        'Westfälischer Friede',
        'de',
        createMockContext(),
      );
      expect(result.categories).toEqual([
        'Westfälischer Friede',
        'Vertrag (17. Jahrhundert)',
        '1648',
      ]);
      expect(new URL(http.calls[0]!.request.url).origin).toBe('https://de.wikipedia.org');
    } finally {
      http.restore();
    }
  });

  it('returns an empty category list when the page has none, and skips an entry with no name', async () => {
    for (const categories of [
      undefined,
      [],
      [{ sortkey: '' }, { category: 'Kept', sortkey: '' }],
    ]) {
      const http = createFetchMock([
        {
          match: actionIs('parse'),
          respond: Response.json({
            parse: {
              title: 'Bare',
              tocdata: { sections: [{ hLevel: 2, line: 'Only', number: '1', index: '1' }] },
              ...(categories && { categories }),
            },
          }),
        },
      ]);
      http.install();
      try {
        const result = await getWikipediaService().getSections('Bare', 'en', createMockContext());
        expect(result.categories).toEqual(categories?.length ? ['Kept'] : []);
        expect(result.disambiguation).toBe(false);
      } finally {
        http.restore();
      }
    }
  });

  it('takes the flag and categories of a headingless page from the first parse in the fallback', async () => {
    const http = createFetchMock([
      {
        match: (request) =>
          new URL(request.url).searchParams.get('prop') === 'tocdata|categories|properties|revid',
        respond: Response.json({
          parse: {
            title: 'Libby Creek',
            pageid: 4567,
            tocdata: { sections: [] },
            categories: [
              { sortkey: '', category: 'All_disambiguation_pages', hidden: true },
              { sortkey: '', category: 'Disambiguation_pages' },
            ],
            properties: { disambiguation: '' },
          },
        }),
      },
      {
        match: (request) =>
          new URL(request.url).searchParams.get('prop') === 'text|revid|tocdata|properties',
        // The fallback full parse carries no properties here, so a flag can only come from the first parse.
        respond: Response.json({
          parse: {
            pageid: 4567,
            title: 'Libby Creek',
            text: '<p>Libby Creek may refer to:</p><ul><li>Libby Creek (Wyoming)</li></ul>',
            tocdata: { sections: [] },
            properties: {},
          },
        }),
      },
    ]);
    http.install();
    try {
      const result = await getWikipediaService().getSections(
        'Libby Creek',
        'en',
        createMockContext(),
      );
      expect(result.sections).toEqual([]);
      expect(result.categories).toEqual(['Disambiguation pages']);
      expect(result.disambiguation).toBe(true);
      expect(http.calls.map((call) => paramsOf(call).get('action'))).toEqual([
        'parse',
        'query',
        'parse',
      ]);
    } finally {
      http.restore();
    }
  });

  it('flags the full read from properties riding its parse request', async () => {
    const cases = [
      { properties: { disambiguation: '' }, expected: true },
      { properties: {}, expected: false },
    ];
    for (const { properties, expected } of cases) {
      const http = createFetchMock([
        {
          match: actionIs('parse'),
          respond: Response.json({
            parse: {
              redirects: [{ from: 'Alias', to: 'Mercury' }],
              pageid: 19007,
              title: 'Mercury',
              text: '<p>Mercury most commonly refers to:</p>',
              tocdata: { sections: [] },
              properties,
            },
          }),
        },
      ]);
      http.install();
      try {
        const result = await getWikipediaService().getArticleFull(
          'Alias',
          'en',
          createMockContext(),
        );
        expect(result.disambiguation).toBe(expected);
        expect(result.content).toBe('Mercury most commonly refers to:');
        expect(http.calls).toHaveLength(1);
        const params = paramsOf(http.calls[0]!);
        expect(params.get('prop')).toBe('text|revid|tocdata|properties');
        expect(params.get('redirects')).toBe('true');
      } finally {
        http.restore();
      }
    }
  });

  it('runs the section read’s page-property lookup beside the parse, not after it', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const startedAt = Date.now();
    const { promise: lookupArrived, resolve: markLookup } = Promise.withResolvers<void>();
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        // The parse answers only once the lookup has been sent: a lookup issued after the parse
        // settles would leave this request to time out.
        respond: () =>
          lookupArrived.then(() =>
            Response.json({
              parse: { title: 'Mercury', pageid: 19007, revid: 5, text: '<p>Lead.</p>' },
            }),
          ),
      },
      {
        match: actionIs('query'),
        respond: () => {
          markLookup();
          return Response.json({
            query: {
              pages: [{ pageid: 19007, title: 'Mercury', pageprops: { disambiguation: '' } }],
            },
          });
        },
      },
    ]);
    http.install();
    try {
      const pending = getWikipediaService().getArticleSection(
        'Mercury',
        0,
        'en',
        createMockContext(),
      );
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.disambiguation).toBe(true);
      expect(result.content).toBe('Lead.');
      expect(Date.now() - startedAt).toBe(0);
      expect(http.calls.map((call) => paramsOf(call).get('action'))).toEqual(['parse', 'query']);
      const lookup = paramsOf(http.calls[1]!);
      expect(Object.fromEntries(lookup)).toMatchObject({
        titles: 'Mercury',
        prop: 'pageprops|flagged',
        ppprop: 'disambiguation',
        redirects: 'true',
      });
    } finally {
      http.restore();
    }
  });

  it('reports an unflagged page false and a page the lookup cannot see as unknown', async () => {
    for (const [lookupBody, expected] of [
      [{ query: { pages: [{ pageid: 9232, title: 'Eiffel Tower' }] } }, false],
      [{ query: { pages: [{ title: 'Eiffel Tower', missing: true }] } }, undefined],
    ] as const) {
      const http = createFetchMock([
        {
          match: actionIs('parse'),
          respond: Response.json({
            parse: { title: 'Eiffel Tower', revid: 5, text: '<p>Lead.</p>' },
          }),
        },
        { match: actionIs('query'), respond: Response.json(lookupBody) },
      ]);
      http.install();
      try {
        const result = await getWikipediaService().getArticleSection(
          'Eiffel Tower',
          0,
          'en',
          createMockContext(),
        );
        expect(result.disambiguation).toBe(expected);
      } finally {
        http.restore();
      }
    }
  });

  it('settles a failed parse without waiting on the lookup, and stops the lookup', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    captureWarnings();
    const startedAt = Date.now();
    let lookupSignal: AbortSignal | undefined;
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          error: { code: 'missingtitle', info: 'The page does not exist.' },
        }),
      },
      {
        match: (request) => new URL(request.url).searchParams.get('srwhat') === 'nearmatch',
        respond: Response.json({ batchcomplete: true, query: { search: [] } }),
      },
      {
        match: actionIs('query'),
        // A lookup that never answers on its own.
        respond: (request) => {
          lookupSignal = request.signal;
          return new Promise<Response>((_, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason), {
              once: true,
            });
          });
        },
      },
    ]);
    http.install();
    try {
      const pending = getWikipediaService()
        .getArticleSection('Nonexistent', 1, 'en', createMockContext())
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      await vi.advanceTimersByTimeAsync(0);
      const error = await pending;
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        message: expect.stringContaining('No Wikipedia article found'),
      });
      expect(Date.now() - startedAt).toBe(0);
      expect(lookupSignal?.aborted).toBe(true);
    } finally {
      http.restore();
    }
  });
});

describe('WikipediaService.getLanguages — missing page handling', () => {
  beforeEach(() => {
    initService();
  });

  it('throws NotFound when page has missing flag', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        pages: {
          '-1': { title: 'Nonexistent', missing: '' },
        },
      },
    });

    await expect(svc.getLanguages('Nonexistent', 'en', ctx)).rejects.toMatchObject({
      message: expect.stringContaining('No Wikipedia article found'),
    });
  });

  it('returns empty languages array when langlinks is absent', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        pages: {
          '1': { pageid: 1, title: 'Local Article' },
        },
      },
    });

    const { languages } = await svc.getLanguages('Local Article', 'en', ctx);
    expect(languages).toHaveLength(0);
  });

  it('resolves the host from the edition registry when llprop=url is absent (issue #24)', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        pages: {
          '1': {
            pageid: 1,
            title: 'Test',
            langlinks: [{ lang: 'de', title: 'Test (Deutsch)' }],
          },
        },
      },
    });

    const { languages } = await svc.getLanguages('Test', 'en', ctx);
    expect(languages[0]?.url).toBe('https://de.wikipedia.org/wiki/Test_(Deutsch)');
    expect(languages[0]?.editionCode).toBe('de');
  });

  it('resolves the real subdomain for a langcode≠subdomain edition rather than interpolating the code (issue #24)', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        pages: {
          '1': {
            pageid: 1,
            title: 'Test',
            // Alemannic: code "gsw" but the edition lives on "als" — interpolating the code
            // would compose the nonexistent host https://gsw.wikipedia.org.
            langlinks: [{ lang: 'gsw', title: 'Test (Alemannisch)' }],
          },
        },
      },
    });

    const { languages } = await svc.getLanguages('Test', 'en', ctx);
    expect(languages[0]?.url).toBe('https://als.wikipedia.org/wiki/Test_(Alemannisch)');
    expect(languages[0]?.editionCode).toBe('als');
    expect(languages[0]?.languageCode).toBe('gsw');
  });

  it('omits url and editionCode when no host is known for the language code (issue #24)', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        pages: {
          '1': {
            pageid: 1,
            title: 'Test',
            langlinks: [{ lang: 'zzz', title: 'Test (Unknown)' }],
          },
        },
      },
    });

    const { languages } = await svc.getLanguages('Test', 'en', ctx);
    expect(languages).toHaveLength(1);
    expect(languages[0]?.languageCode).toBe('zzz');
    expect(languages[0]?.title).toBe('Test (Unknown)');
    // A fabricated https://zzz.wikipedia.org is worse than an absent field.
    expect(languages[0]?.url).toBeUndefined();
    expect(languages[0]?.editionCode).toBeUndefined();
  });

  it.each(['constructor', '__proto__', 'Constructor'])(
    'resolves no host for a url-less langlink coded %s, which only the prototype answers',
    async (lang) => {
      const svc = getWikipediaService();
      vi.spyOn(svc, 'actionGet').mockResolvedValue({
        query: {
          pages: { '1': { pageid: 1, title: 'Test', langlinks: [{ lang, title: 'Test' }] } },
        },
      });

      const { languages } = await svc.getLanguages('Test', 'en', createMockContext());
      expect(languages).toEqual([{ languageCode: lang, title: 'Test' }]);
    },
  );

  it('does not consult the registry when every entry carries a url', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        pages: {
          '1': {
            pageid: 1,
            title: 'Test',
            langlinks: [{ lang: 'fr', title: 'Test', url: 'https://fr.wikipedia.org/wiki/Test' }],
          },
        },
      },
    });

    await svc.getLanguages('Test', 'en', ctx);
    expect(svc.fetchEditionIndex).not.toHaveBeenCalled();
  });
});

describe('WikipediaService.getLanguages — redirect resolution (issue #27)', () => {
  beforeEach(() => {
    initService();
  });

  it('requests redirect resolution and returns the resolved title', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    const spy = vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        redirects: [{ from: 'NYC', to: 'New York City' }],
        pages: {
          '645042': {
            pageid: 645042,
            title: 'New York City',
            langlinks: [
              { lang: 'fr', title: 'New York', url: 'https://fr.wikipedia.org/wiki/New_York' },
            ],
          },
        },
      },
    });

    const result = await svc.getLanguages('NYC', 'en', ctx);
    // Without redirects=true the alias is a stub carrying no interwiki links at all.
    expect(spy).toHaveBeenCalledWith(
      'en',
      expect.objectContaining({ redirects: 'true', llprop: 'url', lllimit: '500' }),
      ctx,
    );
    expect(result.title).toBe('New York City');
    expect(result.languages).toHaveLength(1);
  });

  it('falls back to the requested title when the response omits one', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        pages: {
          '1': {
            pageid: 1,
            langlinks: [{ lang: 'fr', title: 'T', url: 'https://fr.wikipedia.org/wiki/T' }],
          },
        },
      },
    });

    const result = await svc.getLanguages('Requested', 'en', ctx);
    expect(result.title).toBe('Requested');
  });
});

describe('WikipediaService.searchNearby — result mapping', () => {
  beforeEach(() => {
    initService();
  });

  it('maps geosearch fields to domain shape', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        geosearch: [
          { pageid: 34567, ns: 0, title: 'Space Needle', lat: 47.6205, lon: -122.3493, dist: 150 },
        ],
      },
    });

    const { results } = await svc.searchNearby(47.6205, -122.3493, 1000, 10, 'en', ctx);
    expect(results).toHaveLength(1);
    expect(results[0]).toEqual({
      title: 'Space Needle',
      pageid: 34567,
      latitude: 47.6205,
      longitude: -122.3493,
      distance_meters: 150,
    });
  });

  it('returns empty results array when geosearch returns nothing', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: { geosearch: [] },
    });

    const { results, truncated } = await svc.searchNearby(0, 0, 1000, 10, 'en', ctx);
    expect(results).toHaveLength(0);
    expect(truncated).toBe(false);
  });
});

describe('WikipediaService.searchNearby — limit ceiling and truncation (issue #29)', () => {
  beforeEach(() => {
    initService();
  });

  const geoResults = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      pageid: i + 1,
      ns: 0,
      title: `Place ${i + 1}`,
      lat: 0,
      lon: 0,
      dist: i * 10,
    }));

  it('raises the upstream limit to the geosearch ceiling', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    const spy = vi
      .spyOn(svc, 'actionGet')
      .mockResolvedValue({ query: { geosearch: geoResults(200) } });

    const { results } = await svc.searchNearby(0, 0, 10_000, 200, 'en', ctx);
    // 50 was 10x stricter than upstream; 200 results are now reachable in one call.
    expect(results).toHaveLength(200);
    expect(spy).toHaveBeenCalledWith('en', expect.objectContaining({ gslimit: '201' }), ctx);
  });

  it('clamps a limit above the ceiling to the ceiling', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    const spy = vi
      .spyOn(svc, 'actionGet')
      .mockResolvedValue({ query: { geosearch: geoResults(0) } });

    await svc.searchNearby(0, 0, 1000, 5000, 'en', ctx);
    expect(spy).toHaveBeenCalledWith(
      'en',
      expect.objectContaining({ gslimit: String(GEOSEARCH_MAX_LIMIT) }),
      ctx,
    );
  });

  it('reports truncated false when the match count equals the limit exactly', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    // Upstream returns no total, so truncation is established by the probe result: exactly `limit`
    // matches means the probe found nothing extra.
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: { geosearch: geoResults(10) },
    });

    const { results, truncated } = await svc.searchNearby(0, 0, 1000, 10, 'en', ctx);
    expect(results).toHaveLength(10);
    expect(truncated).toBe(false);
  });

  it('reports truncated true on genuine overflow and trims the probe result', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: { geosearch: geoResults(11) },
    });

    const { results, truncated } = await svc.searchNearby(0, 0, 1000, 10, 'en', ctx);
    // The extra result is a probe, never returned to the caller.
    expect(results).toHaveLength(10);
    expect(truncated).toBe(true);
  });

  it('reports truncated at the ceiling, where there is no room to probe', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: { geosearch: geoResults(GEOSEARCH_MAX_LIMIT) },
    });

    const { results, truncated } = await svc.searchNearby(
      0,
      0,
      10_000,
      GEOSEARCH_MAX_LIMIT,
      'en',
      ctx,
    );
    expect(results).toHaveLength(GEOSEARCH_MAX_LIMIT);
    expect(truncated).toBe(true);
  });
});

describe('WikipediaService — HTML/JSON detection in responses', () => {
  beforeEach(() => {
    initService();
  });

  it('actionGet rejects language codes not in known editions set', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    // 'zz' is BCP47 valid but no Wikipedia edition — should fail before network call
    await expect(
      svc.actionGet('zz', { action: 'query', list: 'search', srsearch: 'test' }, ctx),
    ).rejects.toMatchObject({
      message: expect.stringContaining('does not exist on Wikipedia'),
    });
  });

  /** The one message every 2xx body that is not a JSON object gets, on either runtime. */
  const notJson = (api: string) =>
    `Wikipedia ${api} returned a response that is not a JSON object — likely rate-limited or under maintenance.`;

  it.each([
    [
      'an XML body',
      '<?xml version="1.0" encoding="utf-8"?><api servedby="mw-api-ext"><error code="maxlag" info="Waiting for db1234"/></api>',
    ],
    [
      'an HTML error page',
      '<!DOCTYPE html><html><head><title>Wikimedia Error</title></head></html>',
    ],
    [
      'an HTML body without a doctype',
      '<html lang="en"><body>Servers under maintenance</body></html>',
    ],
    ['a truncated JSON body', '{"query":{"pages":[{"title":"Python (programming'],
    ['plain text', 'upstream hiccup: please retry'],
    ['an empty body', ''],
    ['a JSON null', 'null'],
    ['a JSON number', '42'],
    ['a JSON string', '"ok"'],
    ['a JSON array', '[{"title":"Python"}]'],
  ])(
    'reports %s on HTTP 200 as one fixed, retried ServiceUnavailable carrying none of it',
    async (_name, body) => {
      useFakeClock();
      const svc = getWikipediaService();
      const { calls } = stubUpstream(anyActionRequest, () => new Response(body));

      const { error } = await settle(
        svc.actionGet('en', { action: 'query', titles: 'Python' }, createMockContext()),
      );

      expect(calls()).toBe(4);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: `${notJson('Action API')} (failed after 4 attempts)`,
      });
      expect((error as { data?: unknown }).data).toEqual({
        retryAttempts: 4,
        operation: 'WikipediaService.actionGet',
      });
    },
  );

  it('gives a non-JSON 200 body from the REST API the same fixed message', async () => {
    useFakeClock();
    const svc = getWikipediaService();
    const { calls } = stubUpstream(
      (url) => url.pathname.startsWith('/api/rest_v1/'),
      () => new Response('<?xml version="1.0"?><error servedby="mw-api-ext"/>'),
    );

    const { error } = await settle(svc.restGet('en', '/page/summary/Python', createMockContext()));

    expect(calls()).toBe(4);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: `${notJson('REST API')} (failed after 4 attempts)`,
    });
    expect((error as { data?: unknown }).data).toEqual({
      retryAttempts: 4,
      operation: 'WikipediaService.restGet',
    });
  });
});

describe('WikipediaService — output contains no secrets', () => {
  beforeEach(() => {
    initService();
  });

  it('getSummary result does not contain env var names', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'restGet').mockResolvedValue({
      type: 'standard',
      title: 'Test',
      pageid: 1,
      extract: 'Some content.',
    });

    const result = await svc.getSummary('Test', 'en', ctx);
    const resultStr = JSON.stringify(result);
    expect(resultStr).not.toMatch(/WIKIPEDIA_USER_AGENT|WIKIPEDIA_BASE_URL/);
  });

  it('search result snippets do not contain Authorization headers', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        searchinfo: { totalhits: 1 },
        search: [{ title: 'Test', pageid: 1, snippet: 'Normal snippet content.', wordcount: 100 }],
      },
    });

    const { results } = await svc.search('test', 1, 'en', ctx);
    expect(results[0]?.snippet).not.toMatch(/Authorization|Bearer|api.key/i);
  });
});

describe('WikipediaService.search — pagination (issue #22)', () => {
  beforeEach(() => {
    initService();
  });

  it('passes sroffset and surfaces nextOffset from continue.sroffset', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    const spy = vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        searchinfo: { totalhits: 100 },
        search: [{ title: 'R', pageid: 1, snippet: 'S', wordcount: 10 }],
      },
      continue: { sroffset: 10 },
    });

    const { results, totalResults, nextOffset } = await svc.search('q', 5, 'en', ctx, 5);
    expect(spy).toHaveBeenCalledWith('en', expect.objectContaining({ sroffset: '5' }), ctx);
    expect(results).toHaveLength(1);
    expect(totalResults).toBe(100);
    expect(nextOffset).toBe(10);
  });

  it('leaves nextOffset undefined at the end of results (no continue block)', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        searchinfo: { totalhits: 6 },
        search: [{ title: 'Last', pageid: 9, snippet: 'S', wordcount: 10 }],
      },
    });

    const { nextOffset } = await svc.search('q', 10, 'en', ctx, 5);
    expect(nextOffset).toBeUndefined();
  });

  it('defaults sroffset to "0" when offset is omitted (backward-compat)', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    const spy = vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: { searchinfo: { totalhits: 0 }, search: [] },
    });

    await svc.search('q', 10, 'en', ctx);
    expect(spy).toHaveBeenCalledWith('en', expect.objectContaining({ sroffset: '0' }), ctx);
  });

  it('returns an empty result array for an offset past totalhits (no error)', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();

    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: { searchinfo: { totalhits: 12 }, search: [] },
    });

    const { results, totalResults, nextOffset } = await svc.search('q', 10, 'en', ctx, 9999);
    expect(results).toHaveLength(0);
    expect(totalResults).toBe(12);
    expect(nextOffset).toBeUndefined();
  });
});

describe('splitArticleIntoSections — section splitting (issues #23, #119)', () => {
  it('splits on == Heading == markers with level 1 for the lead and level 2..6 for headings', () => {
    const parts = splitArticleIntoSections(
      'Lead text.\n\n== History ==\n\nHist body.\n\n== Syntax ==\n\nSyntax body.',
    );
    expect(parts).toEqual([
      { heading: 'Introduction', level: 1, body: 'Lead text.' },
      { heading: 'History', level: 2, body: 'Hist body.' },
      { heading: 'Syntax', level: 2, body: 'Syntax body.' },
    ]);
  });

  it('preserves heading levels 2 through 6 and empty section bodies in document order', () => {
    const parts = splitArticleIntoSections(
      [
        '== Level 2 ==',
        '=== Level 3 ===',
        '==== Level 4 ====',
        '===== Level 5 =====',
        '====== Level 6 ======',
        '',
        'Deep body.',
        '',
        '== Skipped Parent ==',
        '==== Skipped Child ====',
        '== Tail ==',
      ].join('\n'),
    );
    expect(parts).toEqual([
      { heading: 'Level 2', level: 2, body: '' },
      { heading: 'Level 3', level: 3, body: '' },
      { heading: 'Level 4', level: 4, body: '' },
      { heading: 'Level 5', level: 5, body: '' },
      { heading: 'Level 6', level: 6, body: 'Deep body.' },
      { heading: 'Skipped Parent', level: 2, body: '' },
      { heading: 'Skipped Child', level: 4, body: '' },
      { heading: 'Tail', level: 2, body: '' },
    ]);
  });

  it('distinguishes synthetic lead (level 1) from a real == Introduction == heading (level 2)', () => {
    const parts = splitArticleIntoSections('Lead.\n\n== Introduction ==\n\n=== Notes ===');
    expect(parts).toEqual([
      { heading: 'Introduction', level: 1, body: 'Lead.' },
      { heading: 'Introduction', level: 2, body: '' },
      { heading: 'Notes', level: 3, body: '' },
    ]);
  });

  it('handles subsection heading levels (=== ... ===)', () => {
    const parts = splitArticleIntoSections('== A ==\n\nA body.\n\n=== A.1 ===\n\nSub body.');
    expect(parts).toEqual([
      { heading: 'A', level: 2, body: 'A body.' },
      { heading: 'A.1', level: 3, body: 'Sub body.' },
    ]);
  });

  it('returns a single Introduction part with level 1 when there are no headings', () => {
    expect(splitArticleIntoSections('Just a lead, no sections.')).toEqual([
      { heading: 'Introduction', level: 1, body: 'Just a lead, no sections.' },
    ]);
  });

  it('returns an empty array for empty content', () => {
    expect(splitArticleIntoSections('')).toEqual([]);
  });
});

/**
 * Fixture shaped like `action=parse&prop=text&section=N` for a section that has subsections, with
 * the noise the parser attaches to an isolated section parse: a deduplicated template stylesheet, a
 * `[1]` footnote marker whose target is not in the payload, and the reference list plus cite-error
 * complaint appended after the content. Inline `{{code}}` templates arrive already expanded, which
 * is the property the wikitext path could not have.
 */
const SECTION_WITH_SUBSECTIONS_HTML = `<div class="mw-content-ltr mw-parser-output" lang="en" dir="ltr">
<div class="mw-heading mw-heading2"><h2 id="Syntax_and_semantics">Syntax and semantics</h2></div>
<style data-mw-deduplicate="TemplateStyles:r1">.mw-parser-output .hatnote{font-style:italic}</style>
<p>Python is meant to be an easily readable language.<sup id="cite_ref-1" class="reference"><a href="#cite_note-1"><span class="cite-bracket">&#91;</span>1<span class="cite-bracket">&#93;</span></a></sup>
</p>
<div class="mw-heading mw-heading3"><h3 id="Indentation">Indentation</h3></div>
<p>Python uses <a href="/wiki/Whitespace_character" title="Whitespace character">whitespace</a> indentation to delimit blocks.
</p>
<div class="mw-heading mw-heading3"><h3 id="Statements_and_control_flow">Statements and control flow</h3></div>
<p>Python's statements include the following:
</p>
<ul><li>The assignment statement, using a single equals sign <code>=</code></li>
<li>The <code>if</code> statement, which conditionally executes a block of code, along with <code>else</code> and <code>elif</code> (a contraction of <code>else if</code>)</li></ul>
<div class="mw-heading mw-heading3"><h3 id="Function_syntax">Function syntax</h3></div>
<p>Here is an example:
</p>
<pre><span class="kw">def</span> printer(input1):
    print(input1)

printer(<span class="st">"hello"</span>)
</pre>
<div class="reflist"><ol class="references">
<li id="cite_note-1"><span class="reference-text">Some citation.</span></li>
</ol></div><p><span class="error mw-ext-cite-error" lang="en" dir="ltr">Cite error: There are <code>&lt;ref&gt;</code> tags on this page.</span></p></div>`;

describe('htmlSectionToPlainText — parser HTML rendering (issue #28)', () => {
  const text = htmlSectionToPlainText(SECTION_WITH_SUBSECTIONS_HTML);

  it('keeps every subsection heading attached to its own body, in document order', () => {
    // The wikitext path hoisted all headings into one leading block, so the body that followed had
    // no headings inside it and no way to tell where one subsection ended and the next began.
    expect(text).toContain(
      '=== Indentation ===\n\nPython uses whitespace indentation to delimit blocks.',
    );
    expect(text.indexOf('== Syntax and semantics ==')).toBeLessThan(
      text.indexOf('Python is meant to be an easily readable language.'),
    );
    expect(text.indexOf('Python is meant to be an easily readable language.')).toBeLessThan(
      text.indexOf('=== Indentation ==='),
    );
    expect(text.indexOf('=== Indentation ===')).toBeLessThan(
      text.indexOf('=== Statements and control flow ==='),
    );
    // No two headings are adjacent — that adjacency was the fake table of contents.
    expect(text).not.toMatch(/^={2,6} .+ ={2,6}\n\n={2,6} /m);
  });

  it('preserves inline template text that wikitext stripping dropped', () => {
    expect(text).toContain(
      'The if statement, which conditionally executes a block of code, along with else and elif (a contraction of else if)',
    );
    expect(text).toContain('The assignment statement, using a single equals sign =');
  });

  it('renders each list item on its own line, behind its marker (#81)', () => {
    expect(text).toContain(
      "Python's statements include the following:\n\n- The assignment statement, using a single equals sign =\n- The if statement,",
    );
  });

  it('preserves line breaks and indentation inside a pre block', () => {
    expect(text).toContain('def printer(input1):\n    print(input1)\n\nprinter("hello")');
  });

  it('drops stylesheets, footnote markers, the appended reference list, and the cite-error notice', () => {
    expect(text).not.toContain('mw-parser-output');
    expect(text).not.toContain('font-style');
    expect(text).not.toContain('[1]');
    expect(text).not.toContain('Some citation.');
    expect(text).not.toContain('Cite error');
  });

  it('leaves no HTML tags, entities, or sentinels in the output', () => {
    expect(text).not.toMatch(/<\/?[a-z][a-z0-9]*[\s>/]/i);
    expect(text).not.toMatch(/&(?:[a-z]+|#\d+|#x[0-9a-f]+);/i);
    expect(text).not.toMatch(/\uFFFF/);
  });

  it('drops a furniture table whole, including one nested inside another', () => {
    const nested =
      '<p>Before.</p><table class="navbox"><tr><td>outer cell<table><tr><td>inner cell</td></tr></table>trailing outer cell</td></tr></table><p>After.</p>';
    expect(htmlSectionToPlainText(nested)).toBe('Before.\n\nAfter.');
  });

  it('drops an element hidden with an inline style, whatever its tag', () => {
    expect(
      htmlSectionToPlainText(
        '<p>Kept.</p><div style="display:none">Hidden.</div><p>Also kept.</p>',
      ),
    ).toBe('Kept.\n\nAlso kept.');
    // Casing, spacing, and neighbouring declarations are all things MediaWiki emits.
    expect(
      htmlSectionToPlainText('<p>A</p><span style="border:1px; display: NONE;padding:0">B</span>'),
    ).toBe('A');
    // Only `none` hides an element — every other display value is visible content.
    expect(htmlSectionToPlainText('<p>A</p><div style="display:block">B</div>')).toBe('A\n\nB');
  });

  it('does not consume the rest of the payload for a hidden void element', () => {
    // `<img>` has no end tag, so a nesting walk started from it would find no close and delete
    // everything after it.
    expect(
      htmlSectionToPlainText('<p>Before.</p><img style="display:none" src="x"><p>After.</p>'),
    ).toBe('Before.\n\nAfter.');
  });

  it('drops figures but keeps a same-tag element without the required class', () => {
    expect(
      htmlSectionToPlainText('<p>Text.</p><figure><figcaption>Caption.</figcaption></figure>'),
    ).toBe('Text.');
    // `sup` is dropped only when it carries the `reference` class; any other renders (issue #48).
    expect(htmlSectionToPlainText('<p>E = mc<sup>2</sup></p>')).toBe('E = mc²');
  });

  it('decodes named and numeric entities', () => {
    expect(
      htmlSectionToPlainText('<p>Tom &amp; Jerry &#8212; &quot;quoted&quot; &lt;tag&gt;</p>'),
    ).toBe('Tom & Jerry — "quoted" <tag>');
  });

  it('decodes each entity once, so an escaped reference stays literal text', () => {
    // An article writing *about* a character reference arrives as `&amp;#39;` and means the six
    // characters `&#39;` — decoding the ampersand and then re-reading the result yields an
    // apostrophe instead.
    expect(htmlSectionToPlainText('<p>Escape it as &amp;#39; or &amp;amp; in wikitext.</p>')).toBe(
      'Escape it as &#39; or &amp; in wikitext.',
    );
  });

  it('keeps a numeric reference outside Unicode range as written', () => {
    // `String.fromCodePoint` throws above U+10FFFF, and `&amp;#1114112;` is exactly what an article
    // documenting the range limit contains.
    expect(htmlSectionToPlainText('<p>&amp;#1114112; is out of range.</p>')).toBe(
      '&#1114112; is out of range.',
    );
    expect(htmlSectionToPlainText('<p>so is &amp;#x110000;</p>')).toBe('so is &#x110000;');
  });

  it('cannot be made to inject a pre block into surrounding prose', () => {
    // The `<pre>` placeholder is a U+FFFF-delimited index. Decoding must not be able to synthesize
    // that shape from escaped text, or the parked block lands in the middle of the paragraph.
    expect(
      htmlSectionToPlainText('<p>lead &amp;#xFFFF;0&amp;#xFFFF; tail</p><pre>  code</pre>'),
    ).toBe('lead &#xFFFF;0&#xFFFF; tail\n\n```\n  code\n```');
  });

  it('returns an empty string for empty input', () => {
    expect(htmlSectionToPlainText('')).toBe('');
  });
});

/**
 * Fixture shaped like `{{col-begin}}`'s output: two `<ul>` lists laid out in columns by a
 * `role="presentation"` table, preceded by a hatnote. This is the whole body of a Discography or
 * Filmography section, so dropping the table leaves the heading and the hatnote alone.
 */
const LAYOUT_TABLE_HTML = `<div class="mw-heading mw-heading2"><h2 id="Discography">Discography</h2></div>
<div role="note" class="hatnote navigation-not-searchable">Main article: <a href="/wiki/D" title="D">D</a></div>
<div>
<table class="col-begin" role="presentation">
<tbody><tr>
<td class="col-break col-break-2">
<p><b>Studio albums</b>
</p>
<ul><li><i><a href="/wiki/One" title="One">One</a></i> (2006)</li>
<li><i><a href="/wiki/Two" title="Two">Two</a></i> (2008)</li></ul>
</td>
<td class="col-break col-break-2">
<p><b>Re-recorded albums</b>
</p>
<ul><li><i><a href="/wiki/Three" title="Three">Three</a></i> (2021)</li></ul>
</td></tr></tbody></table></div>`;

describe('htmlSectionToPlainText — layout vs data tables (issue #32)', () => {
  it('keeps the lists a layout table wraps, one item per line behind its marker', () => {
    const text = htmlSectionToPlainText(LAYOUT_TABLE_HTML);
    expect(text).toBe(
      '== Discography ==\n\nMain article: D\n\nStudio albums\n\n- One (2006)\n- Two (2008)\n\nRe-recorded albums\n\n- Three (2021)',
    );
  });

  it('separates adjacent cells instead of concatenating them into one line', () => {
    // Without `td` as a block boundary the two columns run together as `Two (2008)Re-recorded`.
    expect(htmlSectionToPlainText(LAYOUT_TABLE_HTML)).not.toMatch(/\(2008\)[^\n]/);
    expect(
      htmlSectionToPlainText(
        '<table role="presentation"><tbody><tr><th>Header</th></tr><tr><td>Left</td><td>Right</td></tr></tbody></table>',
      ),
    ).toBe('Header\n\nLeft\n\nRight');
  });

  it('renders a data table as rows rather than running its cells into the prose (issue #50)', () => {
    // Reverses this block's original "drops a data table whole": a `wikitable` now renders as pipe
    // rows. Its cells still never reach the prose as paragraphs of their own.
    const data =
      '<p>Lead.</p><table class="wikitable"><tbody><tr><th>Year</th><th>Title</th></tr><tr><td>2006</td><td>One</td></tr></tbody></table><p>Trailing.</p>';
    expect(htmlSectionToPlainText(data)).toBe(
      'Lead.\n\n| Year | Title |\n| --- | --- |\n| 2006 | One |\n\nTrailing.',
    );
  });

  // The two nesting cases below use named furniture (`navbox` / `sidebar`) — tables the renderer
  // drops explicitly. Ordinary unclassed tables render since issue #115.
  it('drops a layout table nested inside a furniture table along with its parent', () => {
    const nested =
      '<p>Lead.</p><table class="navbox"><tbody><tr><td>cell<table role="presentation"><tbody><tr><td><ul><li>list item</li></ul></td></tr></tbody></table>trailing cell</td></tr></tbody></table><p>After.</p>';
    const text = htmlSectionToPlainText(nested);
    expect(text).toBe('Lead.\n\nAfter.');
    expect(text).not.toContain('list item');
  });

  it('drops a furniture table nested inside a layout table while keeping the layout table content', () => {
    const nested =
      '<table role="presentation"><tbody><tr><td><ul><li>keep me</li></ul><table class="sidebar"><tbody><tr><td>drop me</td></tr></tbody></table><p>keep me too</p></td></tr></tbody></table>';
    const text = htmlSectionToPlainText(nested);
    expect(text).toBe('- keep me\n\nkeep me too');
    expect(text).not.toContain('drop me');
  });

  it('drops a maintenance banner, which is a layout table carrying an editor notice', () => {
    // The ambox family is `role="presentation"` plus `class="metadata"` — page furniture about the
    // article, not the article.
    const ambox =
      '<p>Body.</p><table class="box-Update plainlinks metadata ambox ambox-content" role="presentation"><tbody><tr><td class="mbox-text">This article needs to be updated. (November 2024)</td></tr></tbody></table>';
    expect(htmlSectionToPlainText(ambox)).toBe('Body.');
  });
});

describe('htmlSectionToPlainText — constructs the list walk leaves alone (characterization)', () => {
  it.each([
    [
      'list items in a data-table cell, joined with "; "',
      '<table class="wikitable"><tr><th>Artist</th><th>Albums</th></tr><tr><td>A</td><td><ul><li>One</li><li>Two<ol><li>Deep</li></ol></li></ul></td></tr></table>',
      '| Artist | Albums |\n| --- | --- |\n| A | One; Two; Deep |',
    ],
    [
      'list items in infobox cells',
      '<table class="infobox"><tr><th class="infobox-above">Box</th></tr><tr><th>Genres</th><td><div class="hlist"><ul><li>Rock</li><li>Pop</li></ul></div></td></tr><tr><th>Members</th><td><ul><li>A</li>\n<li>B</li></ul></td></tr></table>',
      'Box\nGenres: Rock; Pop\nMembers: A; B',
    ],
    [
      'a definition list outside any list',
      '<p>Intro:</p><dl><dt>Term</dt><dd>First definition.</dd>\n<dd>Second <i>definition</i>.</dd></dl><p>After.</p>',
      'Intro:\n\nTerm\n\nFirst definition.\n\nSecond definition.\n\nAfter.',
    ],
    [
      'a clade tree',
      '<table class="clade"><tbody><tr><td class="clade-label">Root</td><td class="clade-leaf"><table class="clade"><tbody><tr><td class="clade-label">A</td><td class="clade-leaf">Alpha</td></tr><tr><td class="clade-label"></td><td class="clade-leaf">Beta</td></tr></tbody></table></td></tr></tbody></table>',
      '```\n- Root\n  - A\n    - Alpha\n  - Beta\n```',
    ],
    [
      'a code sample, its blank lines and indentation kept',
      '<p>Example:</p><pre>  indented\n\tline &lt;b&gt; ``` \n\n\nafter blank lines\n</pre><p>Next.</p>',
      'Example:\n\n````\n  indented\n\tline <b> ```\n\n\nafter blank lines\n````\n\nNext.',
    ],
    [
      'the reference list a section payload carries, list inside a footnote included',
      '<p>Claim.<sup class="reference"><a href="#cite_note-1">[1]</a></sup></p><div class="reflist"><ol class="references"><li id="cite_note-1"><span class="reference-text">Source <ul><li>nested</li></ul></span></li></ol></div><p>Tail.</p>',
      'Claim.\n\nTail.',
    ],
  ])('renders %s as before', (_name, html, expected) => {
    expect(htmlSectionToPlainText(html)).toBe(expected);
  });
});

describe('htmlSectionToPlainText — lists keep their markers and nesting (#81)', () => {
  /** `text` as the `content[]` surface renders it, read back through a CommonMark parse. */
  const readBack = (text: string) => readBackText(escapeMarkdownOutsideBlocks(text));

  describe('captured sections', () => {
    it('numbers an ordered list (Twelve-step program §3)', () => {
      const text = htmlSectionToPlainText(listFixture('twelve-step-program-s3'));
      expect(text).toContain(
        '\n\n1. We admitted we were powerless over alcohol—that our lives had become unmanageable.\n2. Came to believe that a power greater than ourselves could restore us to sanity.\n3. Made a decision to turn our will and our lives over to the care of God, as we understood Him.\n',
      );
      expect(text).toMatch(
        /\n10\. Continued to take personal inventory, and when we were wrong, promptly admitted it\.\n11\. Sought through prayer and meditation .*\n12\. Having had a spiritual awakening as the result of these steps, /,
      );
      expect(readBack(text)).toBe(text);
    });

    it('indents a nested list two spaces per level, with no blank line inside it (Outline of geography §8)', () => {
      const text = htmlSectionToPlainText(listFixture('outline-of-geography-s8'));
      expect(text).toMatch(
        /\n\n- Cultural geography – study of cultural products .* spatially\.\n {2}- Children's geographies – study of places .* includes:\n {4}- Children and the city\n {4}- Children and the countryside\n(?: {4}- .*\n)* {4}- Otherness of childhood\n {2}- Animal geographies – /,
      );
      expect(readBack(text)).toBe(text);
    });

    it('counts a reversed list down from its item count (Late Show Top Ten List §2)', () => {
      const text = htmlSectionToPlainText(listFixture('late-show-top-ten-list-s2'));
      expect(text).toContain(
        '\n\n10. State dinners are at IHOP\n9. Country renamed United States of ditech.com\n',
      );
      expect(text).toContain(
        '\n2. Price of a stamp is now two grand\n1. Cheney was spotted strolling into a bank carrying his 12-gauge',
      );
      expect(readBack(text)).toBe(text);
    });

    it('starts a list at its start attribute (Multiple sclerosis §22)', () => {
      const text = htmlSectionToPlainText(listFixture('multiple-sclerosis-s22'));
      expect(text).toContain('\n\n5. Radiologically isolated syndrome');
      expect(text).toContain(
        '\n\n1. Relapsing-remitting MS (RRMS)\n2. Primary progressive MS (PPMS)\n',
      );
      expect(readBack(text)).toBe(text);
    });

    it('numbers from an item value, parsed as HTML parses an integer, and skips hidden items (Messiah §14)', () => {
      const text = htmlSectionToPlainText(listFixture('messiah-handel-s14'));
      expect(text).toContain(
        '\n\n5. Thus saith the Lord of hosts (accompanied recitative for bass)\n6. But who may abide the day of His coming (soprano, alto or bass)\n7. And he shall purify the sons of Levi (chorus)\n\n',
      );
      expect(text).toContain(
        '\n\n13. Pifa ("pastoral symphony": instrumental)\n14. (a) There were shepherds abiding in the fields (secco recitative for soprano)\n14. (b) And lo, the angel of the Lord (accompanied recitative for soprano)\n15. And the angel said unto them (secco recitative for soprano)\n',
      );
      expect(readBack(text)).toBe(text);
    });

    it('writes decimal markers whatever the list type (World Heritage Site §6)', () => {
      const text = htmlSectionToPlainText(listFixture('world-heritage-site-s6'));
      expect(text).toContain('\n\n1. "To represent a masterpiece of human creative genius"\n2. ');
      expect(text).toMatch(/\n\n7\. "To contain superlative .*"\n8\. .*\n9\. .*\n10\. .*$/);
      expect(readBack(text)).toBe(text);
    });

    it('nests a list inside an item and resumes the outer count after it (Tree traversal §10)', () => {
      const text = htmlSectionToPlainText(listFixture('tree-traversal-s10'));
      expect(text).toContain(
        "\n\n1. If the current node is empty then return.\n2. Visit the current node for pre-order traversal.\n3. For each i from 1 to the current node's number of subtrees − 1, or from the latter to the former for reverse traversal, do:\n  1. Recursively traverse the current node's i-th subtree.\n  2. Visit the current node for in-order traversal.\n4. Recursively traverse the current node's last subtree.\n5. Visit the current node for post-order traversal.\n\n",
      );
      expect(readBack(text)).toBe(text);
    });

    it("indents an item's block lines two spaces past its marker line (Tree traversal §3)", () => {
      const text = htmlSectionToPlainText(listFixture('tree-traversal-s3'));
      expect(text).toContain(
        "\n\n1. If the current node is empty then return.\n2. Execute the following three operations in a certain order:\n  N: Visit the current node.\n  L: Recursively traverse the current node's left subtree.\n  R: Recursively traverse the current node's right subtree.\n\n",
      );
      expect(readBack(text)).toBe(text);
    });

    it('keeps the hierarchy of a full-article extract seven levels deep (Outline of geography)', async () => {
      initService();
      const svc = getWikipediaService();
      stubNycFullRead(svc, listFixture('outline-of-geography-extract'));
      const { content } = await svc.getArticleFull(
        'Outline of geography',
        'en',
        createMockContext(),
      );
      expect(content).toMatch(/^ {12}- \S/m);
      expect(content).not.toMatch(/^ {14}/m);
      expect(content).not.toMatch(/^- .*\n\n {2}- /m);
      expect(readBack(content)).toBe(content);
    });

    it('numbers the same list on a full read (Twelve-step program)', async () => {
      initService();
      const svc = getWikipediaService();
      stubNycFullRead(svc, listFixture('twelve-step-program-s3'));
      const { content } = await svc.getArticleFull(
        'Twelve-step program',
        'en',
        createMockContext(),
      );
      expect(content).toContain(
        '\n\n1. We admitted we were powerless over alcohol—that our lives had become unmanageable.\n2. Came to believe',
      );
      expect(content).toMatch(/\n12\. Having had a spiritual awakening /);
    });
  });

  it.each([
    [
      'five levels deep, mixing bullets and numbers',
      '<p>Intro:</p><ul><li>One<ol><li>Two<ul><li>Three<ol start="3"><li>Four<ul><li>Five</li></ul></li></ol></li></ul></li></ol></li><li>Back</li></ul><p>After.</p>',
      'Intro:\n\n- One\n  1. Two\n    - Three\n      3. Four\n        - Five\n- Back\n\nAfter.',
    ],
    [
      'block lines inside an item',
      '<ol><li>Lead<p>Paragraph two</p>line<br>after a break<dl><dd>N: node</dd>\n<dd>L: left</dd></dl></li><li>Next</li></ol>',
      '1. Lead\n  Paragraph two\n  line\n  after a break\n  N: node\n  L: left\n2. Next',
    ],
    [
      'text after a nested list, still its item’s',
      '<ul><li>A<ul><li>B</li></ul>tail of A</li><li>C</li></ul>',
      '- A\n  - B\n  tail of A\n- C',
    ],
    [
      'an item that opens with a nested list, and an empty item',
      '<ol><li><ul><li>B</li></ul></li><li></li><li>c</li></ol>',
      '1.\n  - B\n2.\n3. c',
    ],
    [
      'a data table inside an item',
      '<ul><li>Results:<table class="wikitable"><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>x | y</td></tr></table></li><li>Next</li></ul>',
      '- Results:\n  | A | B |\n  | --- | --- |\n  | 1 | x \\| y |\n- Next',
    ],
    [
      'a code sample inside an item',
      '<ul><li>Run:<pre>x = 1\n  y ```</pre>then</li></ul>',
      '- Run:\n  ````\n  x = 1\n    y ```\n  ````\n  then',
    ],
    [
      'inline markup and entities in an item',
      '<ul><li><b>Bold</b> &amp; <a href="/wiki/X">link</a>&nbsp;&lt;tag&gt;\n  spread</li></ul>',
      '- Bold & link <tag> spread',
    ],
    [
      'hidden empty items, which are not counted',
      '<ol><li class="mw-empty-elt"></li><li>a</li><li class="mw-empty-elt"></li><li>b</li></ol><ol reversed=""><li class="mw-empty-elt"></li><li>c</li><li>d</li></ol>',
      '1. a\n2. b\n\n2. c\n1. d',
    ],
    [
      'item values, start, and reversed together',
      '<ol start="3"><li>c</li><li value="10">j</li><li>k</li><li value="-2">minus two</li><li>minus one</li></ol><ol reversed="" start="1"><li>one</li><li>zero</li><li>past zero</li></ol>',
      '3. c\n10. j\n11. k\n-2. minus two\n-1. minus one\n\n1. one\n0. zero\n-1. past zero',
    ],
    [
      'attribute values HTML does not read as an integer',
      '<ol start="x"><li value="">a</li><li value="v2">b</li><li value=" +7">c</li><li value="99999999999999999999">d</li></ol><ul><li value="5">bullet</li></ul><ol data-start="9" class="reversed"><li data-value="4">e</li></ol>',
      '1. a\n2. b\n7. c\n8. d\n\n- bullet\n\n1. e',
    ],
    [
      'a list a layout table wraps, its cells still separate paragraphs',
      '<table role="presentation"><tr><td><ol><li>a</li></ol></td><td><ol start="2"><li>b</li></ol></td></tr></table>',
      '1. a\n\n2. b',
    ],
  ])('renders %s', (_name, html, expected) => {
    const text = htmlSectionToPlainText(html);
    expect(text).toBe(expected);
    expect(text).not.toContain('￿');
    expect(readBack(text)).toBe(text);
  });

  it.each([
    ['an item closed by the next item', '<ul><li>a<li>b</ul><p>After.</p>', '- a\n- b\n\nAfter.'],
    [
      'a nested list closed by its end tag',
      '<ol><li>a<ol><li>b</ol><li>c</ol>',
      '1. a\n  1. b\n2. c',
    ],
    [
      'a list closed by the end of the element around it',
      '<div><ul><li>a<li>b</div><p>After.</p>',
      '- a\n- b\n\nAfter.',
    ],
    [
      'lists closed by their table cells',
      '<table role="presentation"><tr><td><ul><li>a</td><td><ol><li>b</td></tr></table><p>After.</p>',
      '- a\n\n1. b\n\nAfter.',
    ],
    [
      'a list a heading follows',
      '<ul><li>a<h2>Next</h2><p>After.</p>',
      '- a\n\n== Next ==\n\nAfter.',
    ],
    [
      'text after the last closed item',
      '<ul><li>a</li><li>b</li><p>After.</p>',
      '- a\n- b\n\nAfter.',
    ],
    ['a list the input ends inside', '<p>Lead.</p><ol><li>a<li>b', 'Lead.\n\n1. a\n2. b'],
    ['an item outside any list', '<p>a</p><li>b</li><li>c</li>', 'a\n\nb\nc'],
  ])('closes an unclosed list where HTML would: %s', (_name, html, expected) => {
    const text = htmlSectionToPlainText(html);
    expect(text).toBe(expected);
    expect(readBack(text)).toBe(text);
  });

  it('indents nesting past sixteen levels no further than the sixteenth', () => {
    const levels = 20;
    const html = `${'<ul><li>x'.repeat(levels)}${'</li></ul>'.repeat(levels)}`;
    const lines = htmlSectionToPlainText(html).split('\n');
    expect(lines.map((line) => line.indexOf('-'))).toEqual(
      Array.from({ length: levels }, (_, level) => 2 * Math.min(level, 16)),
    );
  });
});

describe('htmlSectionToPlainText — a source line break inside a paragraph is a space', () => {
  it('runs a wrapped paragraph onto one line (Twelve-step program §3)', () => {
    const text = htmlSectionToPlainText(listFixture('twelve-step-program-s3'));
    expect(text).toContain(
      'as we understand Him") sometimes occur to avoid gender-specific pronouns',
    );
  });

  it('runs a wrapped paragraph onto one line on a full read', async () => {
    initService();
    const svc = getWikipediaService();
    stubNycFullRead(svc, '<p>First line\nsecond line\r\n\tthird line.</p><p>Next.</p>');
    const { content } = await svc.getArticleFull('NYC', 'en', createMockContext());
    expect(content).toBe('First line second line third line.\n\nNext.');
  });

  it('keeps the line breaks a break tag, a heading, or a block makes', () => {
    expect(htmlSectionToPlainText('<h2>Head\ning</h2><p>a\nb<br>c\n</p>\n<div>d\ne</div>')).toBe(
      '== Head ing ==\n\na b\nc\n\nd e',
    );
  });

  it.each([
    [
      'Japanese',
      '<p>削除をご検討ください。\n後述する方針</p>',
      '削除をご検討ください。後述する方針',
    ],
    ['Chinese', '<p>中文 \n 文本</p>', '中文文本'],
    ['fullwidth punctuation', '<p>（注）\n本文</p>', '（注）本文'],
  ])(
    'joins %s text across a line break without a space, as a browser does',
    (_name, html, text) => {
      expect(htmlSectionToPlainText(html)).toBe(text);
    },
  );

  it.each([
    ['Korean', '<p>한국어\n문서</p>', '한국어 문서'],
    ['Latin beside wide text', '<p>abc\n漢字\nxyz</p>', 'abc 漢字 xyz'],
    ['wide text across spaces with no line break', '<p>漢字  漢字</p>', '漢字 漢字'],
  ])('keeps a space across a line break in %s', (_name, html, text) => {
    expect(htmlSectionToPlainText(html)).toBe(text);
  });
});

describe('htmlSectionToPlainText — list rendering stays linear in the payload (#81)', () => {
  beforeEach(() => vi.restoreAllMocks());

  /** `size` characters of `unit` repeated, so every shape grows by the same count. */
  const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));

  // Every shape reaches a regex scan, so each starts at 625 characters and its 64× span ends at
  // 40,000, below the size where Bun's regex engine changes mode; a whole page of list markup costs
  // enough per character that the smaller span keeps each case well inside the test timeout.
  it.each([
    ['one long line ending in a break', (n: number) => `${fill('§1 x', n)}\ny`],
    ['breaks throughout', (n: number) => fill('  \r\n', n)],
    ['a long line inside a list item', (n: number) => `<ul><li>${fill('§1 x', n)}\ny</li></ul>`],
    ['breaks throughout a list item', (n: number) => `<ul><li>${fill('  \r\n', n)}</li></ul>`],
    ['wrapped paragraphs', (n: number) => fill('<p>a\nb</p>\n', n)],
    ['items in one list', (n: number) => `<ol>${fill('<li>x', n)}`],
    ['lists', (n: number) => fill('<ol>', n)],
    ['nested lists', (n: number) => fill('<ul><li>x', n)],
    ['nested reversed lists', (n: number) => fill('<ol reversed=""><li>x', n)],
    [
      'nested lists with end tags',
      (n: number) => `${fill('<ol><li>x', n / 2)}${fill('</li></ol>', n / 2)}`,
    ],
    ['link tags', (n: number) => `${fill('<a', n / 2)}${fill('>', n / 2)}`],
    ['list tags', (n: number) => `${fill('<ol', n / 2)}${fill('>', n / 2)}`],
    ['item tags', (n: number) => `<ul>${fill('<li', n)}`],
    ['divs in a list', (n: number) => `${fill('<ul><li>x', n / 2)}${fill('</div>', n / 2)}`],
    ['divs inside list items', (n: number) => fill('<ul><li><div>', n)],
    ['code samples inside list items', (n: number) => `<ul>${fill('<li><pre>x</pre>', n)}</ul>`],
    [
      'one item tag with attributes',
      (n: number) => `<ol><li${fill(' value value= start reversedx', n)}>x</li></ol>`,
    ],
    ['one item with a padded value', (n: number) => `<ol><li value="${fill(' ', n)}x">a</li></ol>`],
  ])('stays linear on %s', (_name, shape) => {
    expectLinearGrowth(htmlSectionToPlainText, shape, 625);
  });
});

describe('htmlSectionToPlainText — headings, code samples, and comments pair as before (characterization)', () => {
  it.each([
    ['a heading holding another open heading', '<h2>a<h2>b</h2>c', '== ab ==\n\nc'],
    [
      'a heading with no end tag of its level',
      '<p>Lead.</p><h3>a</h2><h2>b</h2><p>c</p>',
      'Lead.\n\na\n\n== b ==\n\nc',
    ],
    ['heading tags in any case', '<H2 class="x">Up</h2 ><p>Down.</p>', '== Up ==\n\nDown.'],
    [
      'an unclosed heading before a closed one',
      '<h2>open<p>body</p><h3>Sub</h3><p>more</p>',
      'open\n\nbody\n\n=== Sub ===\n\nmore',
    ],
    ['a code sample holding another open one', '<pre>a<pre>b</pre>c', '```\nab\n```\n\nc'],
    [
      'an unclosed code sample',
      '<p>Lead.</p><pre>never closed<p>after</p>',
      'Lead.\n\nnever closed\n\nafter',
    ],
    [
      'code sample tags in any case',
      '<pre>one</pre><PRE class="x">two</pre >',
      '```\none\n```\n\n```\ntwo\n```',
    ],
    ['a comment holding another comment opener', '<p>a<!-- one <!-- two --> b --></p>', 'a b -->'],
    ['an unclosed comment', '<p>a</p><!-- open <p>b</p>', 'a\n\n<!-- open\n\nb'],
    ['empty and near-empty comments', '<p>a<!---->b<!-->c--></p>', 'ab'],
  ])('renders %s as before', (_name, html, expected) => {
    expect(htmlSectionToPlainText(html)).toBe(expected);
  });
});

describe('htmlSectionToPlainText — headings, code samples, and comments stay linear in the payload', () => {
  beforeEach(() => vi.restoreAllMocks());

  /** `size` characters of `unit` repeated, so every shape grows by the same count. */
  const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));

  // Every shape reaches a regex scan, so each starts at 625 characters and its 64× span ends at
  // 40,000, below the size where Bun's regex engine changes mode and well inside the test timeout.
  it.each([
    ['one long line ending in a break', (n: number) => `${fill('§1 x', n)}\ny`],
    ['breaks throughout', (n: number) => fill('  \r\n', n)],
    ['headings', (n: number) => fill('<h2>', n)],
    ['heading tags', (n: number) => `${fill('<h2', n / 2)}${fill('>', n / 2)}`],
    [
      'headings and end tags of another level',
      (n: number) => `${fill('<h2>', n / 2)}${fill('</h3>', n / 2)}`,
    ],
    ['code samples', (n: number) => fill('<pre>', n)],
    ['code sample tags', (n: number) => `${fill('<pre', n / 2)}${fill('>', n / 2)}`],
    ['comments', (n: number) => fill('<!--', n)],
    ['wide text across line breaks', (n: number) => `<p>${fill('漢\n', n)}</p>`],
    ['wide text beside spaces and tabs', (n: number) => `<p>漢${fill(' \t', n)}x</p>`],
    ['wide text beside blank lines', (n: number) => `<p>漢${fill(' \n', n)}x</p>`],
  ])('stays linear on %s', (_name, shape) => {
    expectLinearGrowth(htmlSectionToPlainText, shape, 625);
  });
});

/**
 * Fixture shaped like the Math extension's output for one display formula: a `display:none` MathML
 * twin for screen readers, then the fallback `<img>` whose `alt` carries the TeX.
 */
const DISPLAY_MATH_HTML = `<p>The time evolution of a quantum state is described by the Schrödinger equation:
<span class="mwe-math-element mwe-math-element-block"><span class="mwe-math-mathml-display mwe-math-mathml-a11y" style="display: none;"><math display="block" xmlns="http://www.w3.org/1998/Math/MathML" alttext="{\\displaystyle i\\hbar {\\frac {\\partial }{\\partial t}}\\psi (t)=H\\psi (t).}">
  <semantics>
    <mrow class="MJX-TeXAtom-ORD">
      <mstyle displaystyle="true" scriptlevel="0">
        <mi>i</mi>
        <mi class="MJX-variant">&#x210F;</mi>
        <mi>&#x03C8;</mi>
        <mo>=</mo>
        <mi>H</mi>
        <mo>.</mo>
      </mstyle>
    </mrow>
    <annotation encoding="application/x-tex">{\\displaystyle i\\hbar {\\frac {\\partial }{\\partial t}}\\psi (t)=H\\psi (t).}</annotation>
  </semantics>
</math></span><img src="https://wikimedia.org/api/rest_v1/media/math/render/svg/5c41b5" class="mwe-math-fallback-image-display mw-invert skin-invert" aria-hidden="true" style="vertical-align: -2.005ex;" alt="{\\displaystyle i\\hbar {\\frac {\\partial }{\\partial t}}\\psi (t)=H\\psi (t).}"></span>
</p>
<p>Here <span class="mwe-math-element mwe-math-element-inline"><span class="mwe-math-mathml-inline mwe-math-mathml-a11y" style="display: none;"><math xmlns="http://www.w3.org/1998/Math/MathML" alttext="{\\displaystyle H}"><semantics><mrow><mi>H</mi></mrow><annotation encoding="application/x-tex">{\\displaystyle H}</annotation></semantics></math></span><img src="https://wikimedia.org/api/rest_v1/media/math/render/svg/75a9ed" class="mwe-math-fallback-image-inline mw-invert skin-invert" aria-hidden="true" alt="{\\displaystyle H}"></span> denotes the Hamiltonian.
</p>`;

/**
 * Fixture shaped like a `{{calculator}}` gadget: an outer container the page hides until the gadget
 * script runs, holding button labels, per-step state, and the hidden formula fields that drive it.
 */
const CALCULATOR_GADGET_HTML = `<div class="mw-heading mw-heading3"><h3 id="Optimizing_bubble_sort">Optimizing bubble sort</h3></div>
<div class="bubble-sort-demo calculator-container calculatorgadget-enabled" style="border: 1px solid #a2a9b1; float: right; display:none;padding:0.5em">
<p><b>Step by step bubble sort</b>
</p>
<p><span class="calculator-field-button cdx-button cdx-button--action-destructive">Reset</span>
<span class="calculator-field-button cdx-button cdx-button--weight-primary">Next step</span>
</p>
<p><span class="calculator-field">44</span> <span class="calculator-field">3</span>
</p>
<p><span class="calculator-field calculator-hideifzero">Comparing A and A</span><span class="calculator-field">Swapping since &gt;</span>
</p>
<span class="calculator-field" id="calculator-field-step" data-calculator-type="hidden" style="display:none;">0</span>
</div>
<p>The bubble sort algorithm can be optimized by observing that the n-th pass finds the n-th largest element.
</p>`;

/**
 * Fixture shaped like `Barack Obama`'s `External links` section: `{{Library resources box}}` and
 * `{{Sister project links}}` — both `<div class="side-box metadata …">`, which the `<table>` rule
 * never reached — then `{{Spoken Wikipedia}}`, which carries neither `metadata` nor `side-box`. The
 * section's own content is the `Official` subsection below all three.
 */
const SIDE_BOX_SECTION_HTML = `<div class="mw-content-ltr mw-parser-output" lang="en" dir="ltr">
<div class="mw-heading mw-heading2"><h2 id="External_links">External links</h2></div>
<div class="side-box metadata side-box-right"><style data-mw-deduplicate="TemplateStyles:r1126788409">.mw-parser-output .plainlist ol{list-style:none}</style>
<div class="side-box-abovebelow">
<a href="/wiki/Wikipedia:The_Wikipedia_Library" title="Wikipedia:The Wikipedia Library">Library resources</a> about <br /> <b>Barack Obama</b> <hr /></div>
<div class="side-box-flex">
<div class="side-box-text plainlist"><ul><li><a class="external text" href="https://ftl.toolforge.org/x?st=viaf">Online books</a></li>
<li><a class="external text" href="https://ftl.toolforge.org/y?st=viaf">Resources in your library</a></li></ul></div></div>
<div class="side-box-abovebelow"><b>By Barack Obama</b>
<div class="plainlist"><ul><li><a class="external text" href="https://ftl.toolforge.org/z?at=viaf">Online books</a></li></ul></div></div>
</div>
<div role="navigation" aria-labelledby="sister-projects" class="side-box metadata side-box-right sister-box sistersitebox plainlinks">
<div class="side-box-abovebelow">
<b>Barack Obama</b>  at Wikipedia's <a href="/wiki/Wikipedia:Wikimedia_sister_projects" title="Wikipedia:Wikimedia sister projects"><span id="sister-projects">sister projects</span></a></div>
<div class="side-box-flex">
<div class="side-box-text plainlist"><ul><li><span class="sister-link"><a href="https://commons.wikimedia.org/wiki/Barack_Obama" class="extiw" title="c:Barack Obama">Media</a> from Commons</span></li><li><span class="sister-link"><a href="https://www.wikidata.org/wiki/Q76" class="extiw" title="d:Q76">Data</a> from Wikidata</span></li></ul></div></div>
</div>
<div class="spoken-wikipedia noprint haudio"><div class="spoken-wikipedia-header"><span class="spoken-wikipedia-listen-to">Listen to this article</span><br />(3&#160;parts, <span class="duration"><span class="h">2</span> hours and <span class="min">11</span> minutes</span>)</div><div class="spoken-wikipedia-files">
<ol><li><span typeof="mw:File"><span><audio id="mwe_player_2" controls="" preload="none" class="mw-file-element"><source src="//upload.wikimedia.org/wikipedia/commons/2/22/En-Barack_Obama_1of3-article.ogg" type="audio/ogg" /></audio></span></span></li></ol>
</div><div class="spoken-wikipedia-disclaimer">These audio files were created from a revision of this article dated 3&#160;July&#160;2026<span style="display: none;">&#160;(<span class="bday dtstart published updated itvstart">2026-07-03</span>)</span>, and do not reflect subsequent edits.</div><div class="spoken-wikipedia-footer">(<a href="/wiki/Wikipedia:Media_help" class="mw-redirect" title="Wikipedia:Media help">Audio help</a>&#160;· <a href="/wiki/Wikipedia:Spoken_articles" title="Wikipedia:Spoken articles">More spoken articles</a>)</div></div>
<div class="mw-heading mw-heading3"><h3 id="Official">Official</h3></div>
<ul><li><span class="official-website"><span class="url"><a rel="nofollow" class="external text" href="https://www.obama.org/">Official website</a> of The Obama Foundation</span></span></li></ul></div>`;

describe('htmlSectionToPlainText — side boxes and furniture bars (issue #34)', () => {
  const text = htmlSectionToPlainText(SIDE_BOX_SECTION_HTML);

  it('leaves the section with its heading and its own content only', () => {
    expect(text).toBe(
      '== External links ==\n\n=== Official ===\n\n- Official website of The Obama Foundation',
    );
  });

  it('drops the library-resources side box, labels and all', () => {
    for (const label of [
      'Library resources',
      'Online books',
      'Resources in your library',
      'By Barack Obama',
    ]) {
      expect(text).not.toContain(label);
    }
  });

  it('drops the sister-projects side box', () => {
    for (const label of [
      "at Wikipedia's sister projects",
      'Media from Commons',
      'Data from Wikidata',
    ]) {
      expect(text).not.toContain(label);
    }
  });

  it('drops the spoken-article box, which asserts a recording plain text cannot reach', () => {
    for (const label of [
      'Listen to this article',
      'hours and',
      'do not reflect subsequent edits',
      'More spoken articles',
    ]) {
      expect(text).not.toContain(label);
    }
  });

  it('drops a portal bar and a sister bar, which carry the marker with role="navigation"', () => {
    const bars = `<p>Body.</p><div class="portal-bar noprint metadata noviewer portal-bar-bordered" role="navigation" aria-label="Portals"><span class="portal-bar-header"><a href="/wiki/Wikipedia:Contents/Portals" title="Wikipedia:Contents/Portals">Portals</a>:</span><ul class="portal-bar-content"><li class="portal-bar-item"><a href="/wiki/Portal:Cities" title="Portal:Cities">Cities</a></li></ul></div><div class="noprint metadata sister-bar" role="navigation" aria-label="sister-projects"><div class="sister-bar-header"><b>Mathematics</b> at Wikipedia's sister projects:</div><ul class="sister-bar-content"><li class="sister-bar-item"><span class="sister-bar-link"><a href="https://en.wiktionary.org/wiki/x" class="extiw" title="wikt:x"><b>Definitions</b></a> from Wiktionary</span></li></ul></div>`;
    expect(htmlSectionToPlainText(bars)).toBe('Body.');
  });

  it('drops a maintenance banner emitted as a div, not only the table form', () => {
    // English Wikipedia's ambox family is a `role="presentation"` table the table rule already
    // dropped; several other editions emit the same banner as a `<div>`.
    const divAmbox = `<p>Lead.</p><div class="mbox-Нет_источников plainlinks metadata ambox ambox-content"><div class="mbox-text"><div class="mbox-text-div">В статье <b>не хватает ссылок на источники</b>.</div><div class="mbox-textsmall-div hide-when-compact"><span class="hide-when-compact"> Информация должна быть проверяема.</span> <span class="mbox-date"><i>(<span class="date">17 декабря 2024</span>)</i></span></div></div></div><p>Trailing.</p>`;
    expect(htmlSectionToPlainText(divAmbox)).toBe('Lead.\n\nTrailing.');
  });

  it('keeps a hatnote that carries the marker, which names an article to read next', () => {
    // French Wikipedia's `{{Article détaillé}}` — the counterpart of English Wikipedia's `{{Main}}` —
    // is a `bandeau-container` carrying `metadata`, so dropping every element with the marker would
    // delete the pointer. `fr:Paris` alone has 46 of them.
    const detail = `<div class="bandeau-container bandeau-section metadata bandeau-niveau-information"><div class="bandeau-cell bandeau-icone-css loupe">Article détaillé&#160;: <a href="/wiki/Plans_de_Paris" title="Plans de Paris">Plans de Paris</a>.</div></div>
<p>Au milieu du Bassin parisien, deux îles sur la Seine constituent le cœur historique de Paris.</p>`;
    expect(htmlSectionToPlainText(detail)).toBe(
      'Article détaillé : Plans de Paris.\n\nAu milieu du Bassin parisien, deux îles sur la Seine constituent le cœur historique de Paris.',
    );
  });

  it('keeps a side box without the marker, whose captions are the article describing a recording', () => {
    // `{{Listen}}` is `class="side-box side-box-right listen noprint"` with no `metadata`, and its
    // captions are prose about the audio, so the marker is what separates the two side-box uses.
    const listen = `<div class="side-box side-box-right listen noprint">
<div class="side-box-flex">
<div class="side-box-text plainlist"><div class="haudio">
<div class="listen-file-header"><a href="/wiki/File:Taylor_Swift_-_Our_Song.ogg" title="File:Taylor Swift - Our Song.ogg">"Our Song" (2006)</a></div>
<div class="description">Swift sings with a <a href="/wiki/Southern_American_English" title="Southern American English">Southern</a> accent in "Our Song".</div></div></div></div>
</div>`;
    const rendered = htmlSectionToPlainText(listen);
    expect(rendered).toContain('"Our Song" (2006)');
    expect(rendered).toContain('Swift sings with a Southern accent in "Our Song".');
  });

  it('keeps content beside a side box nested inside a layout table', () => {
    // A dropped element inside a kept one: the walk enters the layout table, then removes only the
    // side box's own subtree.
    const nested = `<table role="presentation"><tbody><tr><td><ul><li>keep me</li></ul><div class="side-box metadata side-box-right"><div class="side-box-abovebelow">Library resources</div><div class="side-box-text"><ul><li>Online books</li></ul></div></div><p>keep me too</p></td></tr></tbody></table>`;
    const rendered = htmlSectionToPlainText(nested);
    expect(rendered).toBe('- keep me\n\nkeep me too');
    expect(rendered).not.toContain('Library resources');
    expect(rendered).not.toContain('Online books');
  });

  it('drops a layout table nested inside a side box along with its parent', () => {
    // The reverse nesting: a kept-by-its-own-rule element inside a dropped one goes with the box,
    // because the box's whole body is furniture.
    const nested = `<p>Lead.</p><div class="side-box metadata side-box-right"><div class="side-box-text"><table role="presentation"><tbody><tr><td><ul><li>Online books</li></ul></td></tr></tbody></table></div></div><p>After.</p>`;
    const rendered = htmlSectionToPlainText(nested);
    expect(rendered).toBe('Lead.\n\nAfter.');
    expect(rendered).not.toContain('Online books');
  });

  it('consumes the whole side box, not up to the first nested close tag', () => {
    // Every real side box wraps its body in `side-box-abovebelow`/`side-box-flex` divs. A non-greedy
    // match would end the box at the first inner `</div>` and spill the rest into the prose.
    const sameTag = `<p>Before.</p><div class="side-box metadata side-box-right"><div>inner one</div><div>inner two</div>trailing box text</div><p>After.</p>`;
    expect(htmlSectionToPlainText(sameTag)).toBe('Before.\n\nAfter.');
  });

  it('drops an unclosed side box through to the end of the payload', () => {
    // Same contract the table rule already has: an unclosed element runs to the end rather than
    // leaving the walk to guess where it stopped.
    expect(
      htmlSectionToPlainText('<p>Before.</p><div class="side-box metadata"><p>Library resources'),
    ).toBe('Before.');
  });

  it('does not treat a void element carrying the marker as a container', () => {
    // A nesting walk started from a void tag would find no close and delete the rest of the payload.
    expect(
      htmlSectionToPlainText('<p>Before.</p><img class="side-box metadata" src="x"><p>After.</p>'),
    ).toBe('Before.\n\nAfter.');
  });

  it('still keeps a layout table that carries neither the marker nor a box class', () => {
    expect(htmlSectionToPlainText(LAYOUT_TABLE_HTML)).toBe(
      '== Discography ==\n\nMain article: D\n\nStudio albums\n\n- One (2006)\n- Two (2008)\n\nRe-recorded albums\n\n- Three (2021)',
    );
  });
});

describe('htmlSectionToPlainText — tables the renderer still drops (characterization)', () => {
  it('drops a navbox, whose tables carry neither a data-table class nor the layout role', () => {
    const navbox = `<p>Before.</p><div role="navigation" class="navbox" aria-label="Navbox"><table class="nowraplinks navbox-inner"><tbody><tr><th class="navbox-group">Topics</th><td class="navbox-list"><ul><li>Alpha</li><li>Beta</li></ul></td></tr></tbody></table></div><p>After.</p>`;
    expect(htmlSectionToPlainText(navbox)).toBe('Before.\n\nAfter.');
  });

  it('drops a sidebar table', () => {
    const sidebar = `<table class="sidebar nomobile nowraplinks"><tbody><tr><th class="sidebar-title">Series</th></tr><tr><td class="sidebar-content">Part one</td></tr></tbody></table><p>Body.</p>`;
    expect(htmlSectionToPlainText(sidebar)).toBe('Body.');
  });

  it('drops an unclassed chart table, such as the bar boxes beside a results table', () => {
    const barbox = `<p>Lead.</p><div class="barbox"><table><caption class="bb-default">Popular vote</caption><tbody><tr><td colspan="2" class="bb-min8"><b>Trump</b></td><td class="bb-b"><div style="width:49.80%">&#8203;</div></td><td colspan="2" class="bb-r">49.80%</td></tr></tbody></table></div><p>After.</p>`;
    expect(htmlSectionToPlainText(barbox)).toBe('Lead.\n\nAfter.');
  });

  it('renders a succession box as layout prose — the layout role outranks its wikitable class', () => {
    const succession = `<table role="presentation" class="wikitable succession-box noprint"><tbody><tr><td class="succession-before">Preceded by<br /><b>Alpha</b></td><td class="succession-title">Office</td><td class="succession-after">Succeeded by<br /><b>Beta</b></td></tr></tbody></table>`;
    expect(htmlSectionToPlainText(succession)).toBe(
      'Preceded by\nAlpha\n\nOffice\n\nSucceeded by\nBeta',
    );
  });

  it('renders an unclosed pre as prose, losing none of its text', () => {
    expect(htmlSectionToPlainText('<p>Lead.</p><pre>  x &lt; y')).toBe('Lead.\n\nx < y');
  });

  it('renders an unclosed superscript as its text, losing none of what follows', () => {
    expect(htmlSectionToPlainText('<p>10<sup>23 and the rest</p>')).toBe('1023 and the rest');
  });
});

describe('htmlSectionToPlainText — superscripts and subscripts (issue #48)', () => {
  it('renders exponents as Unicode superscripts, so they stay apart from the digits beside them', () => {
    expect(
      htmlSectionToPlainText(
        '<p>the exact value 6.02214076×10<sup>23</sup>&#160;<a href="/wiki/Mole_(unit)">mol</a><sup>−1</sup> (reciprocal mole)</p>',
      ),
    ).toBe('the exact value 6.02214076×10²³ mol⁻¹ (reciprocal mole)');
    expect(htmlSectionToPlainText('<p>about 1.496×10<sup>8</sup>&#160;kilometres</p>')).toBe(
      'about 1.496×10⁸ kilometres',
    );
    expect(htmlSectionToPlainText('<p>O(<i>n</i><sup>2</sup>) and 2<sup>n-1</sup></p>')).toBe(
      'O(n²) and 2ⁿ⁻¹',
    );
  });

  it('renders digit subscripts as Unicode subscripts', () => {
    expect(htmlSectionToPlainText('<p>H<sub>2</sub>O and CO<sub>2</sub></p>')).toBe('H₂O and CO₂');
    expect(htmlSectionToPlainText('<p><sup>1</sup>⁄<sub>2</sub> cup</p>')).toBe('¹⁄₂ cup');
  });

  it('marks a superscript with no Unicode form by a caret, parenthesized past one character', () => {
    expect(htmlSectionToPlainText('<p>e<sup>x</sup> in the 19<sup>th</sup> century</p>')).toBe(
      'e^x in the 19^(th) century',
    );
  });

  it('marks a subscript with no Unicode form by an underscore', () => {
    expect(htmlSectionToPlainText('<p>denoted <i>N</i><sub>A</sub> or v<sub>max</sub></p>')).toBe(
      'denoted N_A or v_(max)',
    );
  });

  it('keeps a bracketed or symbol-only superscript as written — a marker, not an exponent', () => {
    expect(
      htmlSectionToPlainText(
        '<p>Claim.<sup class="noprint Inline-Template Template-Fact">[<i>citation needed</i>]</sup> Tallest<sup class="citation nobold">[I]</sup> tower<sup>†</sup> (<a>listen</a><sup class="ext-phonos-attribution">ⓘ</sup>)</p>',
      ),
    ).toBe('Claim.[citation needed] Tallest[I] tower† (listenⓘ)');
  });

  it('still drops a footnote reference marker whole', () => {
    expect(
      htmlSectionToPlainText(
        '<p>Mass 1.989×10<sup>30</sup>&#160;kg<sup id="cite_ref-1" class="reference"><a href="#cite_note-1">[1]</a></sup></p>',
      ),
    ).toBe('Mass 1.989×10³⁰ kg');
  });

  it('decodes a caret-marked superscript once', () => {
    expect(htmlSectionToPlainText('<p>x<sup>a&amp;lt;b</sup></p>')).toBe('x^(a&lt;b)');
  });

  it('renders a superscript inside a heading', () => {
    expect(htmlSectionToPlainText('<h2>Order 2<sup>n</sup></h2><p>Body.</p>')).toBe(
      '== Order 2ⁿ ==\n\nBody.',
    );
  });

  it('keeps an abbreviation superscript joined, as its edition writes it in plain text', () => {
    // French Wikipedia wraps ordinals and abbreviations in `<abbr>`: {{s|XIX}}, {{1er}}, {{Mme}}, {{n°}}.
    const html =
      '<p>Au <abbr class="abbr" title="Dix-neuvième"><span class="romain" style="text-transform:uppercase">XIX</span><sup style="font-size:72%">e</sup></abbr> siècle, le <abbr class="abbr" title="premier">1<sup>er</sup></abbr> mai, <abbr class="abbr" title="Madame">M<sup>me</sup></abbr> Curie, <abbr class="abbr" title="numéro">n<sup>o</sup></abbr> 5, <abbr class="abbr" title="Douzième">12<sup>e</sup></abbr>/14.</p>';
    expect(htmlSectionToPlainText(html)).toBe(
      'Au XIXe siècle, le 1er mai, Mme Curie, no 5, 12e/14.',
    );
  });

  it('still marks an exponent outside an abbreviation, and renders glyph digits inside one', () => {
    expect(
      htmlSectionToPlainText(
        '<p>N &lt; 2<sup>K</sup>, e<sup>x</sup>, 12<sup>e</sup> and 40 <abbr title="mètres carrés">m<sup>2</sup></abbr></p>',
      ),
    ).toBe('N < 2^K, e^x, 12^e and 40 m²');
  });

  it('does not let an unclosed abbreviation reach past a block to join a later exponent', () => {
    expect(htmlSectionToPlainText('<p><abbr>XIX</p><p>Then e<sup>x</sup>.</abbr></p>')).toBe(
      'XIX\n\nThen e^x.',
    );
  });

  it('renders a nested script from the inside out, so an inner exponent stays an exponent', () => {
    expect(
      htmlSectionToPlainText(
        '<p>∫ e<sup>−t<sup>2</sup></sup> dt, x<sup>a<sub>i</sub></sup>, 2<sup>2<sup>n</sup></sup></p>',
      ),
    ).toBe('∫ e^(−t²) dt, x^(a_i), 2^(2ⁿ)');
  });
});

describe('htmlSectionToPlainText — fenced code blocks (issue #49)', () => {
  it('fences a pre block and keeps its lines and indentation verbatim', () => {
    const html =
      '<p>Program:</p><div class="mw-highlight mw-highlight-lang-python"><pre><span></span><span class="k">if</span> n &lt; 0:\n    factorial *= i\n</pre></div><p>After.</p>';
    expect(htmlSectionToPlainText(html)).toBe(
      'Program:\n\n```\nif n < 0:\n    factorial *= i\n```\n\nAfter.',
    );
  });

  it('makes the fence longer than any backtick run inside the block', () => {
    expect(htmlSectionToPlainText('<pre>a ``` b\n````\nc</pre>')).toBe(
      '`````\na ``` b\n````\nc\n`````',
    );
  });

  it('omits a pre block with no text rather than emitting an empty fence', () => {
    expect(htmlSectionToPlainText('<p>Lead.</p><pre>\n  \n</pre><p>After.</p>')).toBe(
      'Lead.\n\nAfter.',
    );
  });

  it('cannot be made to inject a parked block through a decoded placeholder character', () => {
    // A block is parked behind a U+FFFF-delimited index. A numeric reference decoding to U+FFFF
    // would let prose rebuild that placeholder and pull the block into the middle of a sentence.
    const text = htmlSectionToPlainText('<p>lead &#xFFFF;0&#xFFFF; tail</p><pre>code</pre>');
    expect(text).toBe('lead &#xFFFF;0&#xFFFF; tail\n\n```\ncode\n```');
    expect(text.match(/code/g)).toHaveLength(1);
  });
});

describe('WikipediaService — revision-pinned table pages (#67)', () => {
  function fixture(html: string) {
    const svc = initService();
    const action = vi
      .spyOn(svc, 'actionGet')
      .mockResolvedValue({ parse: { title: 'Tables', revid: 42, text: html } });
    const ctx = createMockContext();
    const read = (cursor?: string, index = 1, limit?: number) =>
      svc.getArticleSection(
        'Tables',
        1,
        'en',
        ctx,
        articleTableRead('Tables', 'en', 1, index, cursor, limit, ctx),
      );
    return { action, read, svc, ctx };
  }

  /** A wikitable of a header row and `count` data rows `| r1 |` … `| r<count> |`. */
  const numberedTable = (count: number) =>
    `<table class="wikitable"><tr><th>H</th></tr>${Array.from({ length: count }, (_, i) => `<tr><td>r${i + 1}</td></tr>`).join('')}</table>`;

  /** Walk a table from its first page to its last at `limit`, returning every page. */
  async function walkTable(read: ReturnType<typeof fixture>['read'], limit?: number) {
    const pages = [];
    let cursor: string | undefined;
    do {
      const page = await read(cursor, 1, limit);
      pages.push(page);
      cursor = page.tablePage?.next_cursor;
    } while (cursor);
    return pages;
  }

  it('walks a 504-row table at limit 20: every row once, in order, the header on every page (#85)', async () => {
    const { read, action } = fixture(numberedTable(503));
    const pages = await walkTable(read, 20);

    expect(pages).toHaveLength(26);
    expect(pages.map((page) => page.tablePage?.row_offset)).toEqual(
      Array.from({ length: 26 }, (_, i) => i * 20),
    );
    expect(pages.map((page) => page.tablePage?.rows_returned)).toEqual([
      ...Array.from({ length: 25 }, () => 20),
      4,
    ]);
    expect(pages.every((page) => page.tablePage?.table_rows === 504)).toBe(true);
    expect(pages.map((page) => page.tablePage?.table_continued)).toEqual([
      false,
      ...Array.from({ length: 25 }, () => true),
    ]);
    // Every page opens with the header row and its delimiter; the rows it counts follow.
    for (const page of pages) expect(page.content.startsWith('| H |\n| --- |\n')).toBe(true);
    const counted = pages.flatMap((page) => page.content.split('\n').slice(2));
    expect(counted).toEqual(Array.from({ length: 503 }, (_, i) => `| r${i + 1} |`));
    expect(pages.at(-1)?.tablePage?.next_cursor).toBeUndefined();

    const parses = action.mock.calls.filter(([, params]) => params.prop === 'text|revid');
    expect(parses).toHaveLength(26);
    for (const call of parses.slice(1)) expect(call[1]).toMatchObject({ oldid: '42' });
    const checks = action.mock.calls.filter(([, params]) => params.prop === 'properties|revid');
    expect(checks).toHaveLength(25);
    for (const call of checks)
      expect(call[1]).toEqual({ action: 'parse', prop: 'properties|revid', oldid: '42' });
  });

  it.each([
    { limit: 252, pages: [252, 252] },
    { limit: 500, pages: [500, 4] },
    { limit: 504, pages: [500, 4] },
    { limit: undefined, pages: [...Array.from({ length: 20 }, () => 25), 4] },
  ])('pages a 504-row table at limit $limit as $pages rows (#85)', async ({ limit, pages }) => {
    const { read } = fixture(numberedTable(503));
    const walked = await walkTable(read, limit);
    expect(walked.map((page) => page.tablePage?.rows_returned)).toEqual(pages);
    expect(walked.at(-1)?.content.endsWith('| r503 |')).toBe(true);
    expect(walked.at(-1)?.tablePage?.next_cursor).toBeUndefined();
  });

  it('applies limit 25 by default and clamps a limit above 500 to 500 (#85)', () => {
    const ctx = createMockContext();
    expect(articleTableRead('Tables', 'en', 1, 1, undefined, undefined, ctx)).toEqual({
      index: 1,
      limit: 25,
    });
    expect(articleTableRead('Tables', 'en', 1, 1, undefined, 500, ctx)?.limit).toBe(500);
    expect(articleTableRead('Tables', 'en', 1, 1, undefined, 504, ctx)?.limit).toBe(500);
  });

  it("sizes each page from the call's limit and records it in the cursor, never comparing them (#85)", async () => {
    const { read, ctx } = fixture(numberedTable(9));
    const first = await read(undefined, 1, 2);
    expect(first.tablePage).toMatchObject({ row_offset: 0, rows_returned: 2 });
    expect(decodeCursor(first.tablePage?.next_cursor as string, ctx)).toMatchObject({
      offset: 2,
      limit: 2,
    });
    const second = await read(first.tablePage?.next_cursor, 1, 5);
    expect(second.tablePage).toMatchObject({ row_offset: 2, rows_returned: 5 });
    expect(second.content).toBe('| H |\n| --- |\n| r2 |\n| r3 |\n| r4 |\n| r5 |\n| r6 |');
    expect(decodeCursor(second.tablePage?.next_cursor as string, ctx)).toMatchObject({
      offset: 7,
      limit: 5,
    });
    const third = await read(second.tablePage?.next_cursor);
    expect(third.tablePage).toMatchObject({ row_offset: 7, rows_returned: 3 });
    expect(third.tablePage?.next_cursor).toBeUndefined();
  });

  it('returns a row over 40,000 bytes whole inside a page of limit rows, with no size flag (#85)', async () => {
    const huge = 'x'.repeat(40001);
    const { read } = fixture(
      `<table class="wikitable"><tr><th>${huge}</th></tr><tr><td>${huge}</td></tr><tr><td>tail</td></tr></table>`,
    );
    const page = await read();
    expect(page.content).toBe(`| ${huge} |\n| --- |\n| ${huge} |\n| tail |`);
    expect(page.tablePage).toEqual({
      table_index: 1,
      table_count: 1,
      table_rows: 3,
      row_offset: 0,
      rows_returned: 3,
      table_continued: false,
    });
  });

  it.each(['th', 'td'])(
    'pages a nested medal record in a %s as one outer row (#147)',
    async (tag) => {
      const html = `<table class="infobox"><tr><${tag}>Before<table><caption>Medals</caption><tr><th>Event</th><th>1st</th><th>2nd</th></tr><tr><th>Games</th><td>7</td><td>2</td></tr><tr><td><table class="wikitable"><tr><th>Nickname:</th><td>The Austrian Oak</td></tr></table></td></tr></table>After</${tag}></tr><tr><th>Last</th><td>3</td></tr></table>`;
      const { read } = fixture(html);
      const pages = await walkTable(read, 1);
      const first =
        'Before\nMedals\nEvent; 1st; 2nd\nGames: 7; 2\nNickname: The Austrian Oak\nAfter';
      expect(pages.map((page) => page.content)).toEqual([first, 'Last: 3']);
      expect(pages[0]?.tablePage).toMatchObject({
        table_count: 1,
        table_rows: 2,
        rows_returned: 1,
        row_offset: 0,
      });
      expect(pages[1]?.tablePage).toMatchObject({
        table_count: 1,
        table_rows: 2,
        rows_returned: 1,
        row_offset: 1,
      });
      expect(htmlSectionToPlainText(html)).toBe(`${first}\nLast: 3`);
    },
  );

  it('indexes only article data after dropping edition-specific panels (#143)', async () => {
    const html =
      '<table class="infobox plainlinks noprint"><tr><td>Panel</td></tr></table><table role="presentation" class="infobox noprint plainlinks"><tr><td>Panel</td></tr></table><table class="infobox"><tr><td>Value</td><td class="sinottico&#95;piede2 noprint">Manuale</td></tr></table>';
    const { read } = fixture(html);
    expect(await read()).toMatchObject({ content: 'Value', tablePage: { table_count: 1 } });
    expect(htmlSectionToPlainText(html)).toBe('Value');
  });

  it('marks removed and quoted table values and separates adjacent blocks (#145 #146)', async () => {
    const html =
      '<table class="wikitable"><tr><th>A<hr>B</th><td>20<hr />2-13</td><td>140<center><s>145</s></center>145</td><td>INE<span style="display:block"><q>X</q></span>Y</td></tr></table>';
    const { read } = fixture(html);
    const expected =
      '| A B | 20; 2-13 | 140; ~~145~~; 145 | INE; "X"; Y |\n| --- | --- | --- | --- |';
    expect((await read()).content).toBe(expected);
    expect(htmlSectionToPlainText(html)).toBe(expected);
    expect(readBackText(escapeMarkdownOutsideBlocks(expected))).toBe(expected);
  });

  it('keeps the caption on page one and repeats no header on an infobox continuation (#85)', async () => {
    const { read } = fixture(
      '<table class="infobox"><caption>Box</caption><tr><th>One</th><td>1</td></tr><tr><th>Two</th><td>2</td></tr><tr><th>Three</th><td>3</td></tr></table>',
    );
    const [first, second] = await walkTable(read, 2);
    expect(first?.content).toBe('Box\nOne: 1\nTwo: 2');
    expect(second?.content).toBe('Three: 3');
    expect(second?.tablePage).toMatchObject({
      row_offset: 2,
      rows_returned: 1,
      table_continued: true,
    });
  });

  it('keeps the caption on page one only and repeats the header row on a captioned grid (#85)', async () => {
    const { read } = fixture(
      '<table class="wikitable"><caption>Cap</caption><tr><th>H</th></tr><tr><td>a</td></tr><tr><td>b</td></tr></table>',
    );
    const [first, second] = await walkTable(read, 2);
    expect(first?.content).toBe('Cap\n\n| H |\n| --- |\n| a |');
    expect(second?.content).toBe('| H |\n| --- |\n| b |');
  });

  it('preserves source coordinates across invisible charts in nested table cells', async () => {
    const chart = '<div class="chart">Legend</div>';
    const html = `<table class="infobox"><tr><td>First</td></tr><tr style="color:red; visibility: hidden !important"><td>${chart}</td></tr><tr><td>Last</td></tr></table>`;
    const { read, ctx } = fixture(html);
    const page = await read(undefined, 1, 1);
    expect(page.tablePage?.table_rows).toBe(2);
    expect(decodeCursor(page.tablePage?.next_cursor as string, ctx)).toMatchObject({ offset: 2 });
    expect(
      htmlSectionToPlainText(
        `<div style="visibility:hidden"><table class="wikitable"><tr><td>${chart}</td></tr></table></div>${chart}`,
      ),
    ).toBe('[chart omitted]');
  });

  it('keeps a row with only carried text in both inline and selected tables', async () => {
    const html =
      '<table class="wikitable"><tr><th>H</th></tr><tr><td rowspan="2">X</td></tr><tr></tr></table>';
    const expected = '| H |\n| --- |\n| X |\n| X |';
    expect(htmlSectionToPlainText(html)).toBe(expected);
    expect((await fixture(html).read()).content).toBe(expected);
  });

  it('pins every continuation to oldid and preserves repeated rows while skipping blank rows', async () => {
    const value = 'é_*'.repeat(6000);
    const html = `<h2>Rows</h2><table class="wikitable"><caption>Caption</caption><tr><th>H</th></tr><tr><td>A${value}</td></tr><tr><td></td></tr><tr><td>A${value}</td></tr><tr><td>Z</td></tr></table>`;
    const { read, action } = fixture(html);
    const pages = [];
    let cursor: string | undefined;
    do {
      const page = await read(cursor, 1, 3);
      pages.push(page);
      cursor = page.tablePage?.next_cursor;
      // Current content changes after page 1; oldid remains the captured revision.
      action.mockImplementation(async (_language, params) => ({
        parse: {
          title: 'Tables',
          revid: params.oldid ? 42 : 99,
          text: params.oldid ? html : '<table class="wikitable"><tr><td>changed</td></tr></table>',
        },
      }));
    } while (cursor);
    // The caption opens page one only; page two repeats the header row and delimiter above its rows.
    expect(pages.map((page) => page.content)).toEqual([
      `Caption\n\n| H |\n| --- |\n| A${value} |\n| A${value} |`,
      '| H |\n| --- |\n| Z |',
    ]);
    expect(pages.map((page) => page.revisionId)).toEqual(['42', '42']);
    expect(pages.map((page) => page.tablePage?.row_offset)).toEqual([0, 3]);
    expect(pages.map((page) => page.tablePage?.rows_returned)).toEqual([3, 1]);
    const parses = action.mock.calls.filter(([, params]) => params.prop === 'text|revid');
    expect(parses).toHaveLength(2);
    for (const call of parses.slice(1)) {
      expect(call[1]).toMatchObject({ oldid: '42' });
      expect(call[1]).not.toHaveProperty('page');
    }
  });

  it.each(['wikitable', 'infobox'])('counts no rows in an image-only %s', async (kind) => {
    const { read } = fixture(
      `<table class="${kind}"><caption>Images</caption><tr><td><img src="a"></td></tr></table>`,
    );
    const page = await read();
    expect(page.content).toBe('Images');
    expect(page.tablePage).toMatchObject({ table_rows: 0, rows_returned: 0, row_offset: 0 });
    expect(page.tablePage).not.toHaveProperty('next_cursor');
  });

  it('returns a header-only page at limit 1 and advances before the first data row', async () => {
    const { read } = fixture(
      '<table class="wikitable"><caption>C</caption><tr><th>H</th></tr><tr><td>next row</td></tr></table>',
    );
    const first = await read(undefined, 1, 1);
    expect(first.content).toBe('C\n\n| H |\n| --- |');
    expect(first.tablePage).toMatchObject({ rows_returned: 1, row_offset: 0 });
    expect(first.tablePage?.next_cursor).toBeTruthy();
    const next = await read(first.tablePage?.next_cursor, 1, 1);
    expect(next.content).toBe('| H |\n| --- |\n| next row |');
    expect(next.tablePage).toMatchObject({
      row_offset: 1,
      rows_returned: 1,
      table_continued: true,
    });
    expect(next.tablePage?.next_cursor).toBeUndefined();
  });

  it('continues a cursor issued before #85 (limit 40000) at its offset and pinned revision', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => `<tr><td>r${i}</td></tr>`).join('');
    const { read, action } = fixture(`<table class="wikitable"><tr><th>H</th></tr>${rows}</table>`);
    const issued = encodeCursor({
      kind: 'wikipedia_table_v1',
      title: 'Tables',
      language: 'en',
      sectionIndex: 1,
      tableIndex: 1,
      revisionId: 42,
      offset: 3,
      limit: 40000,
    });
    const page = await read(issued);
    expect(page.tablePage).toMatchObject({ row_offset: 3, table_rows: 7, table_continued: true });
    expect(page.content).toContain('| r2 |');
    expect(page.content).not.toContain('| r1 |');
    const parse = action.mock.calls.find(([, params]) => params.action === 'parse');
    expect(parse?.[1]).toMatchObject({ oldid: '42' });
    // The call's default limit, not the cursor's recorded 40000, sizes the page.
    expect(page.content).toBe('| H |\n| --- |\n| r2 |\n| r3 |\n| r4 |\n| r5 |');
    expect(page.tablePage).toMatchObject({ rows_returned: 4 });
    expect(page.tablePage?.next_cursor).toBeUndefined();
  });

  it('fills exactly limit rows and continues with the next complete row', async () => {
    const { read } = fixture(
      '<table class="wikitable"><tr><th>H</th></tr><tr><td>value</td></tr><tr><td>tail</td></tr></table>',
    );
    const first = await read(undefined, 1, 2);
    expect(first.content).toBe('| H |\n| --- |\n| value |');
    expect(first.tablePage).toMatchObject({ rows_returned: 2 });
    const next = await read(first.tablePage?.next_cursor, 1, 2);
    expect(next.content).toBe('| H |\n| --- |\n| tail |');
    expect(next.tablePage).toMatchObject({ row_offset: 2, rows_returned: 1 });
    expect(next.tablePage?.next_cursor).toBeUndefined();
  });

  it('counts only independently rendered tables in order and preserves nested cells and spans', async () => {
    const { read } = fixture(
      '<table role="presentation"><tr><td><table class="wikitable"><tr><th>H</th></tr><tr><td rowspan="2">X<table class="wikitable"><tr><td>Y<table><tr><td>Z</td></tr></table></td></tr></table></td><td>one</td></tr><tr><td>two</td></tr></table></td></tr></table><table class="infobox"><tr><th>Label:</th><td>Value</td></tr></table>',
    );
    const first = await read();
    expect(first.content).toBe('| H |  |\n| --- | --- |\n| X; Y; Z | one |\n| X; Y; Z | two |');
    expect(first.tablePage?.table_count).toBe(2);
    expect((await read(undefined, 2)).content).toBe('Label: Value');
    await expect(read(undefined, 3)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_table', availableCount: 2 },
    });
  });

  it('pages infobox label/value rows and terminates empty tables', async () => {
    const { read } = fixture(
      `<table class="infobox"><caption>Box</caption><tr><th>One</th><td>${'v'.repeat(25)}</td></tr><tr><th>Two:</th><td>${'w'.repeat(25)}</td></tr></table><table class="wikitable"><caption>Empty</caption></table>`,
    );
    const first = await read(undefined, 1, 1);
    expect(first.content).toBe(`Box\nOne: ${'v'.repeat(25)}`);
    const next = await read(first.tablePage?.next_cursor, 1, 1);
    expect(next.content).toBe(`Two: ${'w'.repeat(25)}`);
    expect(next.tablePage?.next_cursor).toBeUndefined();
    const empty = await read(undefined, 2);
    expect(empty.content).toBe('Empty');
    expect(empty.tablePage).toMatchObject({ rows_returned: 0, table_rows: 0 });
    expect(empty.tablePage?.next_cursor).toBeUndefined();
  });

  it('fails when a pinned revision is unavailable or replaced, never reading current content', async () => {
    const { read, action } = fixture(
      '<table class="wikitable"><tr><th>H</th></tr><tr><td>x</td></tr></table>',
    );
    const first = await read(undefined, 1, 1);
    for (const response of [
      { error: { code: 'nosuchrevid', info: 'missing revision' } },
      { parse: { title: 'Tables', revid: 99, text: '<p>changed</p>' } },
      { parse: { revid: 42 } },
    ]) {
      action.mockResolvedValue(response);
      await expect(read(first.tablePage?.next_cursor)).rejects.toMatchObject({
        data: { reason: 'revision_unavailable' },
      });
    }
    // One parse per read, beside each read's page-property lookup.
    expect(action.mock.calls.filter(([, params]) => params.prop === 'text|revid')).toHaveLength(4);
    expect(
      action.mock.calls.filter(([, params]) => params.prop === 'properties|revid'),
    ).toHaveLength(3);
  });
});

describe('table and references cursors — malformed versus mismatched (#85)', () => {
  const ctx = createMockContext();
  const table = {
    kind: 'wikipedia_table_v1',
    title: 'Tables',
    language: 'en',
    sectionIndex: 1,
    tableIndex: 1,
    revisionId: 42,
    offset: 3,
    limit: 25,
  };
  const references = {
    kind: 'wikipedia_references_v1',
    title: 'Seine',
    language: 'en',
    revisionId: 1381786474,
    offset: 10,
    limit: 25,
  };
  const readTable = (cursor: Record<string, unknown>) => () =>
    articleTableRead('Tables', 'en', 1, 1, encodeCursor(cursor as never), undefined, ctx);
  const readReferences = (cursor: Record<string, unknown>) => () =>
    referencesContinuation('Seine', 'en', encodeCursor(cursor as never), ctx);
  const failure = (message: string) =>
    expect.objectContaining({
      code: JsonRpcErrorCode.ValidationError,
      message,
      data: { reason: 'invalid_cursor' },
    });

  it.each([
    { kind: 'wikipedia_references_v1' },
    { extra: true },
    { revisionId: 0 },
    { offset: 0 },
    { sectionIndex: -1 },
    { title: 7 },
  ])('reports a table cursor that fails its schema (%o) as malformed', (change) => {
    expect(readTable({ ...table, ...change })).toThrow(
      failure('The table cursor is malformed. Pass the previous next_cursor unchanged.'),
    );
  });

  it.each([{ title: 'Other' }, { language: 'fr' }, { sectionIndex: 2 }, { tableIndex: 2 }])(
    'reports a well-formed table cursor for another request (%o) as a mismatch',
    (change) => {
      expect(readTable({ ...table, ...change })).toThrow(
        failure('The table cursor does not match this article, language, section, or table.'),
      );
    },
  );

  it.each([
    { kind: 'wikipedia_table_v1' },
    { extra: true },
    { revisionId: 0 },
    { offset: 0 },
    { language: 7 },
  ])('reports a references cursor that fails its schema (%o) as malformed', (change) => {
    expect(readReferences({ ...references, ...change })).toThrow(
      failure('The references cursor is malformed. Pass the previous next_cursor unchanged.'),
    );
  });

  it.each([{ title: 'Loire' }, { language: 'fr' }])(
    'reports a well-formed references cursor for another request (%o) as a mismatch',
    (change) => {
      expect(readReferences({ ...references, ...change })).toThrow(
        failure('The references cursor does not match this article or language.'),
      );
    },
  );

  it.each([1, 25, 40000, 123456])('redeems a cursor whose recorded limit is %i', (limit) => {
    expect(readTable({ ...table, limit })()).toMatchObject({
      index: 1,
      continuation: { offset: 3, limit },
    });
    expect(readReferences({ ...references, limit })()).toMatchObject({ offset: 10, limit });
  });
});

/**
 * Fixture shaped like the `2024 United States presidential election` `Electoral results` table: a
 * caption, two header rows joined by `rowspan`, a `colspan` header over two columns, footnote
 * markers inside header cells, a `colspan` label on a totals row, and a `<th>` row header in the body.
 */
const RESULTS_TABLE_HTML = `<p>Candidates are listed individually below.</p>
<table class="wikitable">
<caption>Electoral results
</caption>
<tbody><tr>
<th rowspan="2">Presidential candidate
</th>
<th colspan="2">Popular vote<sup id="cite_ref-fec_1-1" class="reference"><a href="#cite_note-fec-1">[1]</a></sup>
</th>
<th rowspan="2">Electoral<br />vote
</th></tr>
<tr>
<th>Count
</th>
<th>Percentage
</th></tr>
<tr>
<td><b> <a href="/wiki/Donald_Trump" title="Donald Trump">Donald Trump</a></b>
</td>
<td style="text-align:right;">77,302,580
</td>
<td style="text-align:right;">49.80%
</td>
<td style="text-align:right;">312
</td></tr>
<tr style="text-align:right">
<td colspan="2" style="text-align:left;"><b>Other</b>
</td>
<td>0.30%
</td>
<td>—
</td></tr>
<tr style="text-align:right">
<th colspan="3">Needed to win
</th>
<td>270
</td></tr></tbody></table>
<p>After the table.</p>`;

/** Fixture shaped like the `Eiffel Tower` infobox: title, section headers, and label/value rows. */
const INFOBOX_HTML = `<table class="infobox vcard"><tbody><tr><th colspan="2" class="infobox-above fn org">Eiffel Tower</th></tr><tr><th colspan="2" class="infobox-header">Height</th></tr><tr><th scope="row" class="infobox-label">Architectural</th><td class="infobox-data">300&#160;m (984&#160;ft)<sup id="cite_ref-CTBUH_2-0" class="reference"><a href="#cite_note-CTBUH-2">[2]</a></sup></td></tr><tr><th scope="row" class="infobox-label"><div style="display: inline-block;">Structural engineer</div></th><td class="infobox-data"><a href="/wiki/Maurice_Koechlin">Maurice Koechlin</a><br /><a href="/wiki/%C3%89mile_Nouguier">Émile Nouguier</a></td></tr><tr><th scope="row" class="infobox-label">Coordinates</th><td class="infobox-data"><span class="geo-dms"><span class="latitude">48°51′29.6″N</span> <span class="longitude">2°17′40.2″E</span></span><span style="display:none">48.858222; 2.294500</span></td></tr><tr style="display:none"><td colspan="2">hidden row</td></tr><tr><td colspan="2" class="infobox-full-data"><span class="url"><a href="https://www.toureiffel.paris/en">toureiffel.paris</a></span></td></tr></tbody></table>
<p>The <b>Eiffel Tower</b> is a lattice tower.</p>`;

describe('htmlSectionToPlainText — data tables and infoboxes (issue #50)', () => {
  it('keeps repeated rows and omits blank rows in an inline table (characterization #67)', () => {
    expect(
      htmlSectionToPlainText(
        '<table class="wikitable"><tr><th>H</th></tr><tr><td></td></tr><tr><td>same</td></tr><tr><td>same</td></tr></table>',
      ),
    ).toBe('| H |\n| --- |\n| same |\n| same |');
  });
  it('renders a data table as pipe rows, header row first, with its caption above', () => {
    expect(htmlSectionToPlainText(RESULTS_TABLE_HTML)).toBe(
      [
        'Candidates are listed individually below.',
        '',
        'Electoral results',
        '',
        '| Presidential candidate | Popular vote | Popular vote | Electoral vote |',
        '| --- | --- | --- | --- |',
        '| Presidential candidate | Count | Percentage | Electoral vote |',
        '| Donald Trump | 77,302,580 | 49.80% | 312 |',
        '| Other |  | 0.30% | — |',
        '| Needed to win |  |  | 270 |',
        '',
        'After the table.',
      ].join('\n'),
    );
  });

  it('renders an infobox as one "label: value" line per row', () => {
    expect(htmlSectionToPlainText(INFOBOX_HTML)).toBe(
      [
        'Eiffel Tower',
        'Height',
        'Architectural: 300 m (984 ft)',
        'Structural engineer: Maurice Koechlin; Émile Nouguier',
        'Coordinates: 48°51′29.6″N 2°17′40.2″E',
        'toureiffel.paris',
        '',
        'The Eiffel Tower is a lattice tower.',
      ].join('\n'),
    );
  });

  it('repeats a rowspan cell down every row it covers', () => {
    const html =
      '<table class="wikitable"><tr><th>Year</th><th>Title</th></tr><tr><td rowspan="3">2006</td><td>One</td></tr><tr><td>Two</td></tr><tr><td>Three</td></tr><tr><td>2008</td><td>Four</td></tr></table>';
    expect(htmlSectionToPlainText(html)).toBe(
      '| Year | Title |\n| --- | --- |\n| 2006 | One |\n| 2006 | Two |\n| 2006 | Three |\n| 2008 | Four |',
    );
  });

  it('renders superscripts inside a cell the same way as in prose', () => {
    const html =
      '<table class="wikitable"><tr><th>Quantity</th><th>Value</th></tr><tr><td>Mass</td><td>1.989×10<sup>30</sup> kg</td></tr></table>';
    expect(htmlSectionToPlainText(html)).toContain('| Mass | 1.989×10³⁰ kg |');
  });

  it('escapes a literal pipe in a cell so it cannot split the row', () => {
    const html =
      '<table class="wikitable"><tr><th>Operator</th></tr><tr><td><code>a | b</code></td></tr><tr><td>x\\|y</td></tr></table>';
    expect(htmlSectionToPlainText(html)).toBe('| Operator |\n| --- |\n| a \\| b |\n| x\\\\|y |');
  });

  it('flattens a code block inside a cell onto the cell line', () => {
    const html =
      '<table class="wikitable"><tr><th>Language</th><th>Example</th></tr><tr><td>Python</td><td><pre>def f():\n    return 1</pre></td></tr></table>';
    expect(htmlSectionToPlainText(html)).toBe(
      '| Language | Example |\n| --- | --- |\n| Python | def f(): return 1 |',
    );
  });

  it('flattens a layout table inside a cell into that cell', () => {
    const html =
      '<table class="wikitable"><tr><th>Artist</th><th>Albums</th></tr><tr><td>A</td><td><table role="presentation"><tr><td><ul><li>One</li><li>Two</li></ul></td></tr></table></td></tr></table>';
    expect(htmlSectionToPlainText(html)).toBe(
      '| Artist | Albums |\n| --- | --- |\n| A | One; Two |',
    );
  });

  it('flattens a data table nested two levels deep without letting its rows reach the outer table', () => {
    const html =
      '<table class="wikitable"><tr><th>Outer</th></tr><tr><td>cell<table class="wikitable"><tr><td>inner<table><tr><td>deepest</td></tr></table></td></tr></table>tail</td></tr><tr><td>next</td></tr></table>';
    expect(htmlSectionToPlainText(html)).toBe(
      '| Outer |\n| --- |\n| cell; inner; deepest; tail |\n| next |',
    );
  });

  it('renders a data table nested in a layout table, keeping the layout content around it', () => {
    const html =
      '<table role="presentation"><tbody><tr><td><p>keep me</p><table class="wikitable"><tr><th>Y</th></tr><tr><td>1</td></tr></table><p>keep me too</p></td></tr></tbody></table>';
    expect(htmlSectionToPlainText(html)).toBe('keep me\n\n| Y |\n| --- |\n| 1 |\n\nkeep me too');
  });

  it('drops furniture nested inside a data table while rendering the table', () => {
    const html =
      '<table class="wikitable"><tr><th>A</th></tr><tr><td>kept<div class="side-box metadata"><p>Library resources</p></div><span style="display:none">hidden</span></td></tr></table>';
    expect(htmlSectionToPlainText(html)).toBe('| A |\n| --- |\n| kept |');
  });

  it('leaves a one-line marker in place of a table over the size cap', () => {
    const cell = 'x'.repeat(100);
    const rows = Math.ceil(DATA_TABLE_MAX_BYTES / 100) + 1;
    const html = `<p>Lead.</p><table class="wikitable"><caption>Big</caption><tr><th>H</th></tr>${`<tr><td>${cell}</td></tr>`.repeat(rows)}</table><p>After.</p>`;
    expect(htmlSectionToPlainText(html)).toBe(
      `Lead.\n\nBig\n\n[table omitted: ${rows + 1} rows (table 1)]\n\nAfter.`,
    );
  });

  it('renders a table exactly at the cap in full', () => {
    const header = '| H |\n| --- |\n';
    const cell = 'y'.repeat(DATA_TABLE_MAX_BYTES - header.length - 4);
    const text = htmlSectionToPlainText(
      `<table class="wikitable"><tr><th>H</th></tr><tr><td>${cell}</td></tr></table>`,
    );
    expect(Buffer.byteLength(text)).toBe(DATA_TABLE_MAX_BYTES);
    expect(text).toBe(`${header}| ${cell} |`);
  });

  it('renders nothing for a data table with no cell text, and keeps its caption', () => {
    expect(
      htmlSectionToPlainText(
        '<p>Lead.</p><table class="wikitable"><caption>Empty</caption><tr><td> </td><td></td></tr></table>',
      ),
    ).toBe('Lead.\n\nEmpty');
    expect(htmlSectionToPlainText('<p>Lead.</p><table class="wikitable"></table>')).toBe('Lead.');
  });

  it('renders the rows of an unclosed table and of cells missing their end tags', () => {
    expect(
      htmlSectionToPlainText('<table class="wikitable"><tr><th>A<th>B<tr><td>1<td>2<tr><td>3'),
    ).toBe('| A | B |\n| --- | --- |\n| 1 | 2 |\n| 3 |  |');
  });

  it('writes a header cell alone on its row once, as a group label rather than a column heading', () => {
    const html =
      '<table class="wikitable"><tr><th colspan="3">Season by season</th></tr><tr><th>Team</th><th colspan="2">Result</th></tr><tr><th colspan="3">Group A</th></tr><tr><td>X</td><td>3</td><td>1</td></tr></table>';
    expect(htmlSectionToPlainText(html)).toBe(
      [
        '| Season by season |  |  |',
        '| --- | --- | --- |',
        '| Team | Result | Result |',
        '| Group A |  |  |',
        '| X | 3 | 1 |',
      ].join('\n'),
    );
  });

  it('drops an infobox image caption, which describes a picture the text cannot carry', () => {
    const html =
      '<table class="infobox"><tbody><tr><th colspan="2" class="infobox-above">Eiffel Tower</th></tr><tr><td colspan="2" class="infobox-image"><span typeof="mw:File"><img src="t.jpg" alt="The tower"></span><div class="infobox-caption">Seen from the Champ de Mars, 2009</div></td></tr><tr><td colspan="2" class="infobox-image"><a class="mw-kartographer-map"><img alt="Map" src="m.png"></a><div class="infobox-caption">Interactive map of the Eiffel Tower area</div></td></tr><tr><th class="infobox-label">Height</th><td class="infobox-data">330 m</td></tr></tbody></table>';
    expect(htmlSectionToPlainText(html)).toBe('Eiffel Tower\nHeight: 330 m');
  });

  it('drops the edit links an infobox carries, on each edition’s own markup', () => {
    const html = [
      '<table class="infobox"><tbody><tr><th class="infobox-above">Die Dubarry</th></tr>',
      '<tr><th class="label">Reino:</th><td>Animalia</td></tr>',
      '<tr><td class="noprint" colspan="2"><div class="plainlinks wikidata-link">&#x5b;<a href="https://www.wikidata.org/wiki/Q1">editar datos en Wikidata</a>&#x5d;</div></td></tr>',
      '<tr><td colspan="2"><p class="navbar bordered noprint"><a href="/w/index.php?action=edit">modifier</a></p></td></tr>',
      '<tr><td colspan="2"><div class="plainlinks hlist navbar mini"><ul><li>view</li><li>talk</li><li>edit</li></ul></div></td></tr>',
      '<tr><th class="label">Born</th><td>1908<span class="noprint ForceAgeToShow"> (age 38)</span></td></tr>',
      '</tbody></table>',
    ].join('');
    expect(htmlSectionToPlainText(html)).toBe('Die Dubarry\nReino: Animalia\nBorn: 1908 (age 38)');
  });

  it('keeps the title Module:Navbar sets beside its edit links', () => {
    const html =
      '<div style="font-weight:bold"><div class="navbar plainlinks hlist navbar-collapse navbar-mini"><ul><li class="nv-view"><abbr>v</abbr></li><li class="nv-talk"><abbr>t</abbr></li><li class="nv-edit"><abbr>e</abbr></li></ul></div><div class="navbar-ct-mini">Left-step periodic table (by Charles Janet)</div></div>';
    expect(htmlSectionToPlainText(html)).toBe('Left-step periodic table (by Charles Janet)');
  });

  it('treats a zero or non-numeric span as one cell and clamps a rowspan past the last row', () => {
    const html =
      '<table class="wikitable"><tr><th colspan="0">A</th><th colspan="x">B</th></tr><tr><td rowspan="999">1</td><td>2</td></tr><tr><td>3</td></tr></table>';
    expect(htmlSectionToPlainText(html)).toBe('| A | B |\n| --- | --- |\n| 1 | 2 |\n| 1 | 3 |');
  });
});

describe('htmlSectionToPlainText — elements the page hides (issue #33)', () => {
  it('renders each formula exactly once, as the TeX the fallback image carries', () => {
    const text = htmlSectionToPlainText(DISPLAY_MATH_HTML);
    expect(text).toBe(
      'The time evolution of a quantum state is described by the Schrödinger equation:\n{\\displaystyle i\\hbar {\\frac {\\partial }{\\partial t}}\\psi (t)=H\\psi (t).}\n\nHere {\\displaystyle H} denotes the Hamiltonian.',
    );
    // Two carriers of the same TeX reached here: the hidden `<annotation>` and the image `alt`.
    expect(text.match(/\\psi \(t\)=H\\psi \(t\)\./g)).toHaveLength(1);
    // The MathML leaf text rendered as a column of one glyph per source line.
    expect(text).not.toMatch(/^ℏ$/m);
    expect(text).not.toContain('application/x-tex');
  });

  it('gives a display formula a line of its own, however the source breaks its lines', () => {
    const image = (element: string, image: string, tex: string) =>
      `<span class="mwe-math-element mwe-math-element-${element}"><img src="s" class="mwe-math-fallback-image-${image} mw-invert" alt="${tex}"></span>`;
    expect(
      htmlSectionToPlainText(
        `<p>so that${image('block', 'display', '{\\displaystyle E=mc^{2}}')}where ${image('inline', 'inline', '{\\displaystyle m}')} is the mass.</p>`,
      ),
    ).toBe('so that\n{\\displaystyle E=mc^{2}}\nwhere {\\displaystyle m} is the mass.');
    // TextExtracts' full-article HTML carries a visible <math> with no fallback image.
    expect(
      htmlSectionToPlainText(
        '<p>so that <math display="block" alttext="{\\displaystyle E=mc^{2}}"><mi>E</mi></math> where <math alttext="{\\displaystyle m}"><mi>m</mi></math> is the mass.</p>',
      ),
    ).toBe('so that\n{\\displaystyle E=mc^{2}}\nwhere {\\displaystyle m} is the mass.');
  });

  it('keeps an inline formula glued to its surrounding punctuation', () => {
    const inline =
      '<p>where (<span class="mwe-math-element"><span class="mwe-math-mathml-inline mwe-math-mathml-a11y" style="display: none;"><math><mi>n</mi></math></span><img src="s" class="mwe-math-fallback-image-inline" alt="{\\displaystyle n}"></span>) is the count.</p>';
    expect(htmlSectionToPlainText(inline)).toBe('where ({\\displaystyle n}) is the count.');
  });

  it('decodes an escaped TeX operator once, not twice', () => {
    // The `alt` arrives escaped; inserting it before the single decode pass is what keeps
    // `&amp;` literal rather than re-reading the decoded `&` as another entity.
    const escaped =
      '<p><img src="s" class="mwe-math-fallback-image-inline" alt="{\\displaystyle a&lt;b\\ \\&amp;\\ c&gt;d}"></p>';
    expect(htmlSectionToPlainText(escaped)).toBe('{\\displaystyle a<b\\ \\&\\ c>d}');
  });

  it('drops a math image that carries no alt rather than emitting a placeholder', () => {
    expect(
      htmlSectionToPlainText('<p>x<img src="s" class="mwe-math-fallback-image-inline">y</p>'),
    ).toBe('xy');
  });

  it('leaves no gadget chrome or widget state in a calculator section', () => {
    const text = htmlSectionToPlainText(CALCULATOR_GADGET_HTML);
    expect(text).toBe(
      '=== Optimizing bubble sort ===\n\nThe bubble sort algorithm can be optimized by observing that the n-th pass finds the n-th largest element.',
    );
    for (const chrome of ['Reset', 'Next step', 'Step by step', 'Comparing A and A', 'Swapping']) {
      expect(text).not.toContain(chrome);
    }
  });
});

describe('htmlSectionToPlainText — parse-preview warnings (issue #57)', () => {
  const PREVIEW_WARNINGS =
    '<p><b>White</b> is a community in Ontario.</p><div class="preview-warning"><strong>Preview warning:</strong> Page using <a href="/wiki/Template:Infobox_settlement" title="Template:Infobox settlement">Template:Infobox settlement</a> with deprecated parameter <code>settlement_type</code>. Replace with <code>type</code>.</div><link rel="mw-deduplicated-inline-style" href="mw-data:TemplateStyles:r1"><div class="preview-warning"><strong>Preview warning:</strong> Page using <a href="/wiki/Template:Infobox_settlement">Template:Infobox settlement</a> with deprecated parameter <code>image_caption</code>. Replace with <code>caption</code>.</div><p>It lies on the river.</p>';

  it('drops every preview warning and keeps the prose around them', () => {
    expect(htmlSectionToPlainText(PREVIEW_WARNINGS)).toBe(
      'White is a community in Ontario.\n\nIt lies on the river.',
    );
  });

  it('keeps a div whose class only starts with preview-warning', () => {
    expect(htmlSectionToPlainText('<div class="preview-warning-note">Kept text.</div>')).toBe(
      'Kept text.',
    );
  });
});

describe('htmlSectionToPlainText — Module:Chart charts', () => {
  /**
   * One bar chart from New Glenn, `action=parse&prop=text` section 15 at revision
   * 1388069267 (captured 2026-11-27): a heading, then `Module:Chart`'s `div.chart` of absolutely
   * positioned bars, axis labels, year labels, and a colour legend.
   */
  const BAR_CHART = `<div class="multicol-float" style="">
<div class="mw-heading mw-heading4"><h4 id="Rocket_configurations"> Rocket configurations</h4></div>
<div style="padding-top:10px;margin-top:1em;max-width:350px;" class="chart noresize">
<div style="position:relative;min-height:300px;min-width:350px;max-width:350px;">
<div style="float:right;position:relative;min-height:220px;min-width:250px;max-width:250px;border-left:1px black solid;border-bottom:1px black solid;">
<div style="position:absolute;left:43.5px;top:0px;height:219px;min-width:36px;max-width:36px;color:inherit;background-color:Teal;-webkit-print-color-adjust:exact;border:1px solid Teal;border-bottom:none;overflow:hidden;" title="New: 2"></div>
<div style="position:absolute;left:168.5px;top:110px;height:109px;min-width:36px;max-width:36px;color:inherit;background-color:LightSeaGreen;-webkit-print-color-adjust:exact;border:1px solid LightSeaGreen;border-bottom:none;overflow:hidden;" title="Reused booster: 1"></div>
</div>
<div style="position:absolute;height:220px;min-width:100px;max-width:100px;">
<div style="position:absolute;height=20px;text-align:right;vertical-align:middle;width:90px;top:100px;padding:0 2px">1</div>
<div style="position:absolute;height=1px;min-width:5px;top:110px;left:96px;border:1px solid black;"></div>
<div style="position:absolute;height=20px;text-align:right;vertical-align:middle;width:90px;top:-10px;padding:0 2px">2</div>
<div style="position:absolute;height=1px;min-width:5px;top:0px;left:96px;border:1px solid black;"></div>
</div>
<div style="position:absolute;top:220px;left:100px;width:250px;">
<div style="position:absolute;left:1px;top:10px;min-width:123px;max-width:123px;text-align:center;vertical-align:top;"><a href="#2025">'25</a></div>
<div style="position:absolute;left:62.5px;height:10px;width:1px;border-left:1px solid black;"></div>
<div style="position:absolute;left:126px;top:10px;min-width:123px;max-width:123px;text-align:center;vertical-align:top;">'26</div>
<div style="position:absolute;left:187.5px;height:10px;width:1px;border-left:1px solid black;"></div>
</div>
</div>
<div>
<ul style="list-style:none;column-width:12em;"><li><span style="padding:0 1em;color:inherit;background-color:Teal;border:1px solid Teal;margin-right:1em;-webkit-print-color-adjust:exact;">&#160;</span> New</li>
<li><span style="padding:0 1em;color:inherit;background-color:LightSeaGreen;border:1px solid LightSeaGreen;margin-right:1em;-webkit-print-color-adjust:exact;">&#160;</span> Reused booster</li></ul>
</div>
</div>
</div>`;

  it.each([
    'style="backface-visibility:hidden"',
    'style="--visibility:hidden"',
    'data-x-style="visibility:hidden"',
    'style="visibility:visible"',
    'style="visibility:hiddenish"',
  ])('keeps charts visible with %s', (attribute) => {
    expect(htmlSectionToPlainText(`<div class="chart" ${attribute}>Legend</div>`)).toBe(
      '[chart omitted]',
    );
  });

  it('omits charts hidden by visibility on the chart or its parent', () => {
    expect(
      htmlSectionToPlainText(
        '<div class="chart" style="visibility:hidden">1</div><div style="visibility: hidden;"><div class="chart">2</div></div><div class="chart" style="visibility:visible">3</div>',
      ),
    ).toBe('[chart omitted]');
  });

  it('leaves hidden charts and charts under dropped ancestors out entirely', () => {
    const chart = '<div class="chart">Legend</div>';
    expect(
      htmlSectionToPlainText(
        `<div class="chart" style="display: none">1</div><figure>${chart}</figure><div class="navbar">${chart}</div><div class="chart preview-warning">2</div><table class="navbox"><tr><td>${chart}</td></tr></table>`,
      ),
    ).toBe('');
  });

  it('marks a chart in place without its axis labels or legend', () => {
    expect(htmlSectionToPlainText(`${BAR_CHART}<p>Launch outcomes follow.</p>`)).toBe(
      '==== Rocket configurations ====\n\n[chart omitted]\n\nLaunch outcomes follow.',
    );
  });

  it('marks a chart whose class lists the token anywhere', () => {
    expect(htmlSectionToPlainText('<p>Before.</p><div class="noresize chart">1 2</div>')).toBe(
      'Before.\n\n[chart omitted]',
    );
  });

  it.each([
    [
      "fr's chart frame, whose legend is prose",
      '<div class="chart-cadre"><div class="chart-cadre-legende"><p>Évolution annuelle.</p></div></div>',
      'Évolution annuelle.',
    ],
    ['a longer class token', '<div class="charts">Kept text.</div>', 'Kept text.'],
    ['a lookalike attribute', '<div data-x-class="chart">Kept text.</div>', 'Kept text.'],
  ])('keeps %s (characterization)', (_name, html, expected) => {
    expect(htmlSectionToPlainText(html)).toBe(expected);
  });
});

describe('htmlSectionToPlainText — hidden CS1 messages (issue #75)', () => {
  /**
   * A "Modern sources" bibliography entry from Augustus, `action=parse` at revision 1382367536
   * (captured 2026-10-29), trimmed to the one `<li>`. The page's TemplateStyles hide `.cs1-maint`
   * and `.cs1-hidden-error` (`display:none`) and colour `.cs1-visible-error` without hiding it.
   */
  const CITATION =
    '<link rel="mw-deduplicated-inline-style" href="mw-data:TemplateStyles:r1333433106" /><cite id="CITEREFRowell1962" class="citation book cs1">Rowell, Henry Thompson (1962). <a rel="nofollow" class="external text" href="https://books.google.com/books?id=mGJecvVJ4aUC"><i>Rome in the Augustan Age</i></a>. The Centers of Civilization Series. Vol.&#160;5. Norman, Oklahoma: University of Oklahoma Press. <a href="/wiki/ISBN_(identifier)" class="mw-redirect" title="ISBN (identifier)">ISBN</a>&#160;<a href="/wiki/Special:BookSources/0-8061-0956-4" title="Special:BookSources/0-8061-0956-4"><bdi>0-8061-0956-4</bdi></a>.</cite><span title="ctx&#95;ver=Z39.88-2004&amp;rft.genre=book" class="Z3988"></span>';
  const MAINT =
    '<span class="cs1-maint citation-comment"><code class="cs1-code">{{<a href="/wiki/Template:Cite_book" title="Template:Cite book">cite book</a>}}</code>:  CS1 maint: ignored ISBN errors (<a href="/wiki/Category:CS1_maint:_ignored_ISBN_errors" title="Category:CS1 maint: ignored ISBN errors">link</a>)</span>';
  const ROWELL =
    'Rowell, Henry Thompson (1962). Rome in the Augustan Age. The Centers of Civilization Series. Vol. 5. Norman, Oklahoma: University of Oklahoma Press. ISBN 0-8061-0956-4.';

  it('drops the hidden maintenance message from the captured Augustus entry', () => {
    const text = htmlSectionToPlainText(`<ul><li>${CITATION}${MAINT}</li></ul>`);
    expect(text).not.toContain('CS1 maint');
    expect(text).not.toContain('{{cite book}}');
    expect(text).toBe(`- ${ROWELL}`);
  });

  it('leaves the citation text around a hidden message byte-identical', () => {
    expect(htmlSectionToPlainText(`<ul><li>${CITATION}${MAINT}</li></ul>`)).toBe(
      htmlSectionToPlainText(`<ul><li>${CITATION}</li></ul>`),
    );
  });

  it('drops a hidden CS1 error message', () => {
    const hidden =
      '<span class="cs1-hidden-error citation-comment"><code class="cs1-code">{{cite web}}</code>: Unknown parameter <code class="cs1-code">&#124;agency=</code> ignored</span>';
    expect(htmlSectionToPlainText(`<p>${CITATION}${hidden}</p>`)).toBe(ROWELL);
  });

  it('keeps a visible CS1 error, which readers see', () => {
    const visible =
      '<span class="cs1-visible-error citation-comment"><code class="cs1-code">{{cite web}}</code>: </span><span class="cs1-visible-error citation-comment">Missing or empty <code class="cs1-code">&#124;title=</code> (<a href="/wiki/Help:CS1_errors#citation_missing_title">help</a>)</span>';
    expect(htmlSectionToPlainText(`<p>${CITATION}${visible}</p>`)).toBe(
      `${ROWELL}{{cite web}}: Missing or empty |title= (help)`,
    );
  });
});

describe('WikipediaService.getArticleSection — rendered section reads (issue #28)', () => {
  beforeEach(() => {
    initService();
  });

  /** Stub `actionGet` with the given parse payload and hand back the spy for param assertions. */
  function stubParse(payload: unknown) {
    const svc = getWikipediaService();
    const spy = vi.spyOn(svc, 'actionGet').mockResolvedValue(payload);
    return { svc, spy };
  }

  it('requests rendered section HTML, not wikitext, with the index forwarded verbatim', async () => {
    const { svc, spy } = stubParse({
      parse: { title: 'Python (programming language)', pageid: 23862, text: '<p>Body.</p>' },
    });

    await svc.getArticleSection('Python (programming language)', 4, 'en', createMockContext());

    const params = spy.mock.calls[0]?.[1] as Record<string, string>;
    // `revid` rides the same request for the citation fields (issue #53).
    expect(params.prop).toBe('text|revid');
    expect(params).not.toHaveProperty('wikitext');
    expect(params.prop).not.toContain('wikitext');
    // The index space is the endpoint's own, shared with getSections' tocdata indices.
    expect(params.section).toBe('4');
    expect(params.page).toBe('Python (programming language)');
  });

  it('returns every subsection of the requested section, each under its own heading', async () => {
    const { svc } = stubParse({
      parse: {
        title: 'Python (programming language)',
        pageid: 23862,
        text: SECTION_WITH_SUBSECTIONS_HTML,
      },
    });

    const result = await svc.getArticleSection(
      'Python (programming language)',
      4,
      'en',
      createMockContext(),
    );

    expect(result.sectionTitle).toBe('Syntax and semantics');
    // `section=N` returns the section plus all of its subsections; none may be dropped.
    for (const heading of ['Indentation', 'Statements and control flow', 'Function syntax']) {
      expect(result.content).toContain(`=== ${heading} ===`);
    }
    expect(splitArticleIntoSections(result.content).map((p) => p.heading)).toEqual([
      'Syntax and semantics',
      'Indentation',
      'Statements and control flow',
      'Function syntax',
    ]);
  });

  it('returns a lone heading and body for a section without subsections', async () => {
    const { svc } = stubParse({
      parse: {
        title: 'TypeScript',
        pageid: 25344315,
        text: '<div class="mw-heading mw-heading2"><h2 id="History">History</h2></div>\n<p>TypeScript was first released in October 2012.\n</p>',
      },
    });

    const result = await svc.getArticleSection('TypeScript', 1, 'en', createMockContext());

    expect(result.sectionTitle).toBe('History');
    expect(result.content).toBe('== History ==\n\nTypeScript was first released in October 2012.');
    expect(splitArticleIntoSections(result.content)).toHaveLength(1);
  });

  it('forwards the first and the last section index unchanged', async () => {
    const { svc, spy } = stubParse({
      parse: { title: 'TypeScript', pageid: 25344315, text: '<p>Body.</p>' },
    });
    const ctx = createMockContext();

    await svc.getArticleSection('TypeScript', 1, 'en', ctx);
    await svc.getArticleSection('TypeScript', 15, 'en', ctx);

    // The page-property lookup beside each parse carries no section.
    const sections = spy.mock.calls
      .map((call) => call[1] as Record<string, string>)
      .filter((params) => params.action === 'parse')
      .map((params) => params.section);
    expect(sections).toEqual(['1', '15']);
  });

  it('surfaces an out-of-range index as the API nosuchsection validation error', async () => {
    // Bounds stay with the endpoint: `prop=text` reports `nosuchsection` exactly as `prop=wikitext`
    // did, so no separate check against the section list is needed.
    const { svc } = stubParse({
      error: { code: 'nosuchsection', info: 'There is no section 999 in TypeScript.' },
    });

    await expect(
      svc.getArticleSection('TypeScript', 999, 'en', createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('does not exist'),
    });
  });
});

/** Lead-section HTML as `section=0` renders it: hatnote and paragraphs, no heading of its own. */
const LEAD_SECTION_HTML = `<div class="mw-content-ltr mw-parser-output" lang="en" dir="ltr">
<div role="note" class="hatnote navigation-not-searchable">For other uses, see <a href="/wiki/Quokka_(disambiguation)" title="Quokka (disambiguation)">Quokka (disambiguation)</a>.</div>
<table class="infobox biota"><tbody><tr><td>Conservation status</td></tr></tbody></table>
<p>The <b>quokka</b> is a small macropod about the size of a domestic cat.
</p>
<p>It is the only member of the genus <i>Setonix</i>.
</p></div>`;

describe('WikipediaService.getArticleSection — lead section (issue #40)', () => {
  beforeEach(() => {
    initService();
  });

  it('reads the lead through section=0 and labels it Introduction, not "Section 0"', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    const spy = vi
      .spyOn(svc, 'actionGet')
      .mockResolvedValue({ parse: { title: 'Quokka', pageid: 235329, text: LEAD_SECTION_HTML } });

    const result = await svc.getArticleSection('Quokka', 0, 'en', ctx);

    expect(spy).toHaveBeenCalledWith('en', expect.objectContaining({ section: '0' }), ctx);
    expect(result.sectionTitle).toBe(LEAD_SECTION_TITLE);
    expect(result.sectionTitle).toBe('Introduction');
    // The #7 premise — index 0 renders empty — does not hold on the parser-HTML path.
    expect(result.content).not.toBe('');
    expect(result.content).toContain('quokka');
    expect(result.content).toContain('For other uses');
    // The taxobox is an infobox, rendered ahead of the prose as label/value lines (issue #50).
    expect(result.content).toContain('Conservation status\n\nThe quokka');
  });

  it('keeps the "Section N" fallback for a headless section other than the lead', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: { title: 'Article', pageid: 42, text: '<p>Body without a heading.</p>' },
    });

    const result = await svc.getArticleSection('Article', 5, 'en', ctx);
    expect(result.sectionTitle).toBe('Section 5');
  });

  it('labels the lead Introduction even when its rendered body carries a heading', async () => {
    // The label the outline prints is the contract; a template-emitted heading inside the lead
    // must not rename it to something wikipedia_get_sections never reports.
    const svc = getWikipediaService();
    const ctx = createMockContext();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: {
        title: 'Odd',
        pageid: 7,
        text: '<p>Lead prose.</p><div class="mw-heading mw-heading2"><h2 id="X">Stray</h2></div><p>More.</p>',
      },
    });

    const result = await svc.getArticleSection('Odd', 0, 'en', ctx);
    expect(result.sectionTitle).toBe('Introduction');
  });

  it('agrees with the label splitArticleIntoSections prints for the lead', () => {
    const [lead] = splitArticleIntoSections('Lead text.\n\n== History ==\n\nBody.');
    expect(lead?.heading).toBe(LEAD_SECTION_TITLE);
  });
});

describe('isInvalidTitle — MediaWiki page-name guard (issue #42)', () => {
  it('rejects the illegal characters and the multi-title separator', () => {
    for (const title of ['A<B', 'A>B', 'Foo[bar]', 'A]B', 'A{b}', 'A}b', 'Cat|Dog']) {
      expect(isInvalidTitle(title)).toBe(true);
    }
  });

  it('rejects percent escapes, magic tildes, and relative paths', () => {
    for (const title of [
      'A%41B',
      'A~~~B',
      './Cat',
      '../Cat',
      '.',
      '..',
      'Cat/./Dog',
      'Cat/../Dog',
      'Cat/.',
      'Cat/..',
    ]) {
      expect(isInvalidTitle(title)).toBe(true);
    }
  });

  it('accepts a fragment, which MediaWiki strips before resolving the title', () => {
    for (const title of ['A#B', 'Cat#', 'Python (programming language)#History']) {
      expect(isInvalidTitle(title)).toBe(false);
    }
  });

  it('accepts the forms that look illegal but name real pages', () => {
    for (const title of [
      '100% Cat',
      'A~~B',
      ':Cat',
      'A_B',
      'A+B',
      'AC/DC',
      'Rock & Roll',
      'Python (programming language)',
    ]) {
      expect(isInvalidTitle(title)).toBe(false);
    }
  });
});

describe('WikipediaService — Action API error envelopes on HTTP 200 (issue #41)', () => {
  beforeEach(() => {
    initService();
  });

  it('fails a search carrying an error envelope instead of returning an empty result set', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      error: { code: 'missingparam', info: 'The "srsearch" parameter must be set.' },
    });

    await expect(svc.search('', 10, 'en', ctx)).rejects.toMatchObject({
      message: expect.stringContaining('srsearch'),
    });
  });

  it('maps the offset-too-large refusal to a typed reason naming the window', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      error: {
        code: 'cirrussearch-offset-too-large',
        info: 'Could not retrieve results. Up to 10000 search results are supported, but results starting at 10000 were requested.',
      },
    });

    await expect(svc.search('Python', 10, 'en', ctx, SEARCH_RESULT_WINDOW)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('10,000'),
      data: { reason: 'offset_too_large' },
    });
  });

  it('clamps the requested page size to this server page-size cap', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    const spy = vi
      .spyOn(svc, 'actionGet')
      .mockResolvedValue({ query: { searchinfo: { totalhits: 0 }, search: [] } });

    await svc.search('Python', 999, 'en', ctx);
    expect(spy).toHaveBeenCalledWith(
      'en',
      expect.objectContaining({ srlimit: String(SEARCH_MAX_LIMIT) }),
      ctx,
    );
  });

  it('fails getArticleFull on an error envelope rather than reading past it', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      error: { code: 'unknownerror', info: 'Something went wrong.' },
    });

    await expect(svc.getArticleFull('Python', 'en', ctx)).rejects.toMatchObject({
      message: expect.stringContaining('Wikipedia API error'),
    });
  });

  it('fails getLanguages on an error envelope rather than reporting no language editions', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      error: { code: 'unknownerror', info: 'Something went wrong.' },
    });

    await expect(svc.getLanguages('Python', 'en', ctx)).rejects.toMatchObject({
      message: expect.stringContaining('Wikipedia API error'),
    });
  });

  it('fails searchNearby on an error envelope rather than reporting no nearby articles', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      error: { code: 'invalid-coord', info: 'Invalid coordinate provided.' },
    });

    await expect(svc.searchNearby(999, 999, 1000, 10, 'en', ctx)).rejects.toMatchObject({
      message: expect.stringContaining('Invalid coordinate'),
    });
  });

  it('fails the edition-index build on an error envelope rather than parsing an absent matrix', async () => {
    // The sitematrix fetch itself is under test, so it is not stubbed at the method seam here.
    initWikipediaService(mockConfig, mockStorage, TEST_USER_AGENT);
    const svc = getWikipediaService();
    const ctx = createMockContext();
    vi.spyOn(svc as unknown as PrivateApiGet, 'apiGet').mockResolvedValue({
      error: { code: 'unknownerror', info: 'Sitematrix is unavailable.' },
    });

    await expect(svc.fetchEditionIndex(ctx)).rejects.toMatchObject({
      message: expect.stringContaining('Sitematrix is unavailable'),
    });
  });
});

describe('WikipediaService — invalid page entries and titles (issue #42)', () => {
  beforeEach(() => {
    initService();
  });

  it('getArticleFull refuses an invalidtitle parse error instead of claiming the article exists', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      error: {
        code: 'invalidtitle',
        info: 'The requested page title contains invalid characters: "<".',
      },
    });

    const rejection = await svc.getArticleFull('A<B', 'en', ctx).then(
      () => undefined,
      (err: unknown) => err as { message: string; data?: { reason?: string } },
    );

    expect(rejection?.data?.reason).toBe('invalid_title');
    expect(rejection?.message).not.toContain('exists but has no readable content');
  });

  it('getLanguages refuses an invalid page entry instead of claiming no other editions', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        pages: {
          '-1': {
            title: 'A<B',
            invalid: true,
            invalidreason: 'The requested page title contains invalid characters: "<".',
          },
        },
      },
    });

    const rejection = await svc.getLanguages('A<B', 'en', ctx).then(
      () => undefined,
      (err: unknown) => err as { message: string; data?: { reason?: string } },
    );

    expect(rejection?.data?.reason).toBe('invalid_title');
    expect(rejection?.message).not.toContain('has no other language editions');
  });

  it('maps the parse API invalidtitle code to the typed reason on both parse paths', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    const badTitle = { error: { code: 'invalidtitle', info: 'Bad title "A{b}".' } };

    vi.spyOn(svc, 'actionGet').mockResolvedValue(badTitle);
    await expect(svc.getSections('A{b}', 'en', ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_title' },
    });
    await expect(svc.getArticleSection('A{b}', 1, 'en', ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_title' },
    });
  });
});

// ---------------------------------------------------------------------------
// Issue #87 — titles that name no page: Special:, Media:, and interwiki links
// ---------------------------------------------------------------------------

/** Which endpoint a request reached: an Action API `action`, or the REST summary. */
function endpointOf(request: Request): string {
  const url = new URL(request.url);
  if (url.pathname.startsWith('/api/rest_v1/page/summary/')) return 'rest';
  return url.pathname === '/w/api.php' ? `action=${url.searchParams.get('action')}` : url.pathname;
}

describe('WikipediaService — titles that name no page (issue #87)', () => {
  beforeEach(() => {
    const svc = initService();
    // 特別:おまかせ表示 is read from the Japanese edition.
    vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue({
      ...TEST_EDITION_INDEX,
      hosts: { ...TEST_EDITION_INDEX.hosts, ja: 'https://ja.wikipedia.org' },
    });
  });

  const NO_PAGE_DETAIL =
    "Special: and Media: titles, in any edition's spelling, name no page; a file's description page is in the File: namespace.";
  const INTERWIKI_DETAIL =
    "It begins with an interwiki prefix, which links to another wiki. For another Wikipedia edition, pass the title without the prefix and the edition's code as language.";

  /** `action=parse`'s answer, on every edition, for a title in a namespace that holds no pages. */
  const PAGE_CANNOT_EXIST = {
    error: { code: 'pagecannotexist', info: "Namespace doesn't allow actual pages." },
  };

  /**
   * Virtual-namespace titles and the `action=query` answer each draws, captured live on 2026-11-11
   * (identical for `prop=extracts|info|revisions`, `prop=langlinks`, and no prop at all): `special`
   * alone when the special page or file exists, `special` beside `missing` when it does not. REST
   * answers the Special: namespace with 404 and Media: with 500.
   */
  const NO_PAGE_TITLES = [
    {
      title: 'Special:Random',
      language: 'en',
      query: {
        batchcomplete: true,
        query: { pages: [{ ns: -1, title: 'Special:Random', special: true }] },
      },
      restStatus: 404,
    },
    {
      title: 'Media:Example.jpg',
      language: 'en',
      query: {
        batchcomplete: true,
        query: { pages: [{ ns: -2, title: 'Media:Example.jpg', special: true }] },
      },
      restStatus: 500,
    },
    {
      title: 'Spezial:Zufällige Seite',
      language: 'de',
      query: {
        batchcomplete: true,
        query: { pages: [{ ns: -1, title: 'Spezial:Zufällige Seite', special: true }] },
      },
      restStatus: 404,
    },
    {
      title: '特別:おまかせ表示',
      language: 'ja',
      query: {
        batchcomplete: true,
        query: { pages: [{ ns: -1, title: '特別:おまかせ表示', special: true }] },
      },
      restStatus: 404,
    },
    {
      title: 'special:random',
      language: 'en',
      query: {
        batchcomplete: true,
        query: {
          normalized: [{ fromencoded: false, from: 'special:random', to: 'Special:Random' }],
          pages: [{ ns: -1, title: 'Special:Random', special: true }],
        },
      },
      restStatus: 404,
    },
    {
      title: 'Special:Zzqxnosuchpage',
      language: 'en',
      query: {
        batchcomplete: true,
        query: {
          pages: [{ ns: -1, title: 'Special:Zzqxnosuchpage', special: true, missing: true }],
        },
      },
      restStatus: 404,
    },
    {
      title: 'Media:Zzqx no such file.jpg',
      language: 'en',
      query: {
        batchcomplete: true,
        query: {
          pages: [{ ns: -2, title: 'Media:Zzqx no such file.jpg', special: true, missing: true }],
        },
      },
      restStatus: 500,
    },
  ];

  /** Interwiki titles: `action=query` lists them under `query.interwiki` with no page entry. */
  const INTERWIKI_TITLES = [
    {
      title: 'wikt:cat',
      query: { batchcomplete: true, query: { interwiki: [{ title: 'wikt:cat', iw: 'wikt' }] } },
    },
    {
      title: 'fr:Chat',
      query: { batchcomplete: true, query: { interwiki: [{ title: 'fr:Chat', iw: 'fr' }] } },
    },
  ];

  type Read = (svc: WikipediaService, title: string, language: string) => Promise<unknown>;
  const PARSE_READS: ReadonlyArray<{ read: string; run: Read }> = [
    { read: 'getArticleFull', run: (svc, t, l) => svc.getArticleFull(t, l, createMockContext()) },
    { read: 'getSections', run: (svc, t, l) => svc.getSections(t, l, createMockContext()) },
    { read: 'getReferences', run: (svc, t, l) => svc.getReferences(t, l, createMockContext()) },
    {
      read: 'getArticleSection',
      run: (svc, t, l) => svc.getArticleSection(t, 1, l, createMockContext()),
    },
  ];
  const QUERY_READS: ReadonlyArray<{ read: string; run: Read }> = [
    { read: 'getLanguages', run: (svc, t, l) => svc.getLanguages(t, l, createMockContext()) },
    { read: 'getSummary', run: (svc, t, l) => svc.getSummary(t, l, createMockContext()) },
  ];

  /** Answer each endpoint the way the live API answers one title; unrouted requests fail. */
  function serve(answers: {
    parse?: unknown;
    query?: (request: Request) => Response | Promise<Response>;
    rest?: () => Response;
  }) {
    const http = createFetchMock([
      ...(answers.parse === undefined
        ? []
        : [
            {
              match: (request: Request) => endpointOf(request) === 'action=parse',
              respond: () => Response.json(answers.parse),
            },
          ]),
      ...(answers.query === undefined
        ? []
        : [
            {
              match: (request: Request) => endpointOf(request) === 'action=query',
              respond: answers.query,
            },
          ]),
      ...(answers.rest === undefined
        ? []
        : [{ match: (request: Request) => endpointOf(request) === 'rest', respond: answers.rest }]),
    ]);
    http.install();
    onTestFinished(() => {
      http.restore();
    });
    return http;
  }

  const restError = (status: number) => () =>
    Response.json({ status, type: 'Internal error' }, { status });

  /** Run `call` to completion under fake timers, so a retry ladder's backoff costs no real time. */
  async function settled<T>(call: () => Promise<T>) {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const outcome = call().then(
      (value) => ({ value, error: undefined }),
      (error: unknown) => ({ value: undefined, error }),
    );
    await vi.runAllTimersAsync();
    return outcome;
  }

  const endpoints = (http: ReturnType<typeof createFetchMock>) =>
    http.calls.map((call) => endpointOf(call.request));

  it.each(
    NO_PAGE_TITLES.flatMap((fixture) =>
      [...PARSE_READS, ...QUERY_READS].map((read) => ({ ...fixture, ...read })),
    ),
  )('$read refuses $title ($language) as invalid_title', async (testCase) => {
    const http = serve({
      parse: PAGE_CANNOT_EXIST,
      query: () => Response.json(testCase.query),
      rest: restError(testCase.restStatus),
    });
    const { error } = await settled(() =>
      testCase.run(getWikipediaService(), testCase.title, testCase.language),
    );

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: `"${testCase.title}" is not a valid Wikipedia page name. ${NO_PAGE_DETAIL}`,
    });
    expect((error as { data?: unknown }).data).toEqual({
      title: testCase.title,
      reason: 'invalid_title',
    });
    expect(endpoints(http)).not.toContain('rest');
  });

  it.each(
    INTERWIKI_TITLES.flatMap((fixture) => QUERY_READS.map((read) => ({ ...fixture, ...read }))),
  )('$read refuses the interwiki title $title as invalid_title', async (testCase) => {
    const http = serve({ query: () => Response.json(testCase.query), rest: restError(504) });
    const { error } = await settled(() =>
      testCase.run(getWikipediaService(), testCase.title, 'en'),
    );

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: `"${testCase.title}" is not a valid Wikipedia page name. ${INTERWIKI_DETAIL}`,
    });
    expect((error as { data?: unknown }).data).toEqual({
      title: testCase.title,
      reason: 'invalid_title',
    });
    expect(endpoints(http)).not.toContain('rest');
  });

  it.each(
    INTERWIKI_TITLES.flatMap((fixture) => PARSE_READS.map((read) => ({ ...fixture, ...read }))),
  )(
    '$read refuses the interwiki title $title from its invalidtitle code (characterization)',
    async (testCase) => {
      serve({
        parse: { error: { code: 'invalidtitle', info: `Bad title "${testCase.title}".` } },
        query: () => Response.json(testCase.query),
      });
      const { error } = await settled(() =>
        testCase.run(getWikipediaService(), testCase.title, 'en'),
      );

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: `"${testCase.title}" is not a valid Wikipedia page name. Bad title "${testCase.title}".`,
        data: { reason: 'invalid_title' },
      });
    },
  );

  it('refuses a summary title without a REST request, from one action=query for the title as written', async () => {
    const http = serve({
      query: () => Response.json(NO_PAGE_TITLES[1]!.query),
      rest: restError(500),
    });
    const { error } = await settled(() =>
      getWikipediaService().getSummary('Media:Example.jpg', 'en', createMockContext()),
    );

    expect(error).toMatchObject({ data: { reason: 'invalid_title' } });
    expect(http.calls).toHaveLength(1);
    const url = new URL(http.calls[0]!.request.url);
    expect(url.origin).toBe('https://en.wikipedia.org');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      format: 'json',
      formatversion: '2',
      action: 'query',
      converttitles: 'true',
      titles: 'Media:Example.jpg',
    });
  });

  it('refuses a summary title the pre-check finds invalid, with its reason', async () => {
    const http = serve({
      query: () =>
        Response.json({
          batchcomplete: true,
          query: {
            pages: [
              {
                title: 'Talk:',
                invalidreason:
                  'The requested page title is empty or contains only a namespace prefix.',
                invalid: true,
              },
            ],
          },
        }),
      rest: restError(404),
    });
    const { error } = await settled(() =>
      getWikipediaService().getSummary('Talk:', 'en', createMockContext()),
    );

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message:
        '"Talk:" is not a valid Wikipedia page name. The requested page title is empty or contains only a namespace prefix.',
      data: { reason: 'invalid_title' },
    });
    expect(endpoints(http)).toEqual(['action=query']);
  });

  /** REST's summary of the redirect target, trimmed from a live capture (2026-11-11). */
  const STAR_WARS_REST = {
    type: 'standard',
    title: 'Star Wars (film)',
    pageid: 52549,
    wikibase_item: 'Q17738',
    description: '1977 film by George Lucas',
    extract:
      'Star Wars is a 1977 American epic space opera film written and directed by George Lucas.',
    extract_html:
      '<p><i><b>Star Wars</b></i> is a 1977 American epic space opera film written and directed by George Lucas.</p>',
    content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Star_Wars_(film)' } },
    revision: '1384642098',
    timestamp: '2026-11-09T08:14:40Z',
  };

  /** REST's summary of File:Example.jpg, trimmed from a live capture (2026-11-11). */
  const FILE_EXAMPLE_REST = {
    type: 'no-extract',
    title: 'File:Example.jpg',
    namespace: { id: 6, text: 'File' },
    pageid: 586539,
    thumbnail: {
      source:
        'https://upload.wikimedia.org/wikipedia/en/a/a9/Example.jpg?utm_source=en.wikipedia.org&utm_campaign=api&utm_content=thumbnail_unscaled',
      width: 300,
      height: 300,
    },
    revision: '1373614348',
    timestamp: '2026-09-06T22:34:38Z',
    content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/File%3AExample.jpg' } },
    extract: '',
    extract_html: '',
  };

  /** The summary of FILE_EXAMPLE_REST, as getSummary returned it before the pre-check existed. */
  const FILE_EXAMPLE_SUMMARY = {
    title: 'File:Example.jpg',
    pageType: 'no-extract',
    pageid: 586539,
    wikidataQid: undefined,
    description: undefined,
    extract: '',
    thumbnailUrl:
      'https://upload.wikimedia.org/wikipedia/en/a/a9/Example.jpg?utm_source=en.wikipedia.org&utm_campaign=api&utm_content=thumbnail_unscaled',
    latitude: undefined,
    longitude: undefined,
    url: 'https://en.wikipedia.org/wiki/File:Example.jpg',
    revisionId: '1373614348',
    revisionUrl: 'https://en.wikipedia.org/w/index.php?oldid=1373614348',
    lastModified: '2026-09-06T22:34:38Z',
    redirect: { kind: 'none' },
  };

  /** `action=query` entries (no prop, no redirects) for colon titles that name a page, captured live. */
  const pageEntry = (entry: Record<string, unknown>) => () =>
    Response.json({ batchcomplete: true, query: { pages: [entry] } });

  it('still resolves Star Wars: Episode IV – A New Hope to Star Wars (film) (characterization)', async () => {
    serve({
      query: pageEntry({ pageid: 50756790, ns: 0, title: 'Star Wars: Episode IV – A New Hope' }),
      rest: () => Response.json(STAR_WARS_REST),
      parse: {
        parse: {
          title: 'Star Wars (film)',
          pageid: 52549,
          redirects: [{ from: 'Star Wars: Episode IV – A New Hope', to: 'Star Wars (film)' }],
        },
      },
    });
    const result = await getWikipediaService().getSummary(
      'Star Wars: Episode IV – A New Hope',
      'en',
      createMockContext(),
    );
    expect(result).toMatchObject({
      title: 'Star Wars (film)',
      pageid: 52549,
      wikidataQid: 'Q17738',
      extract:
        'Star Wars is a 1977 American epic space opera film written and directed by George Lucas.',
      url: 'https://en.wikipedia.org/wiki/Star_Wars_(film)',
      redirect: {
        kind: 'followed',
        info: { redirected_from: 'Star Wars: Episode IV – A New Hope' },
      },
    });
  });

  it('still reads Star Wars: Episode IV – A New Hope in full as Star Wars (film) (characterization)', async () => {
    const svc = getWikipediaService();
    vi.spyOn(svc, 'actionGet').mockImplementation(async (_lang, params) =>
      params.action === 'parse'
        ? {
            parse: {
              redirects: [{ from: 'Star Wars: Episode IV – A New Hope', to: 'Star Wars (film)' }],
              pageid: 52549,
              title: 'Star Wars (film)',
              revid: 1384642098,
              text: STAR_WARS_REST.extract_html,
              tocdata: { sections: [] },
              properties: {},
            },
          }
        : {
            batchcomplete: true,
            query: {
              pages: [
                {
                  pageid: 52549,
                  ns: 0,
                  title: 'Star Wars (film)',
                  fullurl: 'https://en.wikipedia.org/wiki/Star_Wars_(film)',
                  revisions: [{ revid: 1384642098, timestamp: '2026-11-09T08:14:40Z' }],
                },
              ],
            },
          },
    );
    const result = await svc.getArticleFull(
      'Star Wars: Episode IV – A New Hope',
      'en',
      createMockContext(),
    );
    expect(result).toMatchObject({
      title: 'Star Wars (film)',
      pageid: 52549,
      redirect: { redirected_from: 'Star Wars: Episode IV – A New Hope' },
    });
  });

  it('still summarizes File:Example.jpg as no-extract (characterization)', async () => {
    serve({
      query: pageEntry({ pageid: 586539, ns: 6, title: 'File:Example.jpg' }),
      rest: () => Response.json(FILE_EXAMPLE_REST),
    });
    const result = await getWikipediaService().getSummary(
      'File:Example.jpg',
      'en',
      createMockContext(),
    );
    expect(result).toEqual(FILE_EXAMPLE_SUMMARY);
  });

  it.each([
    {
      title: 'Star Wars: Episode IV – A New Hope',
      entry: { pageid: 50756790, ns: 0, title: 'Star Wars: Episode IV – A New Hope' },
      rest: STAR_WARS_REST,
      sent: ['action=query', 'rest', 'action=parse'],
    },
    {
      title: 'File:Example.jpg',
      entry: { pageid: 586539, ns: 6, title: 'File:Example.jpg' },
      rest: FILE_EXAMPLE_REST,
      sent: ['action=query', 'rest'],
    },
    {
      title: 'Wikipedia:About',
      entry: { pageid: 63948, ns: 4, title: 'Wikipedia:About' },
      rest: { type: 'standard', title: 'Wikipedia:About', pageid: 63948, extract: 'About.' },
      sent: ['action=query', 'rest'],
    },
    {
      title: 'Talk:Cat',
      entry: { pageid: 17673008, ns: 1, title: 'Talk:Cat' },
      rest: { type: 'standard', title: 'Talk:Cat', pageid: 17673008, extract: 'Talk.' },
      sent: ['action=query', 'rest'],
    },
  ])(
    'checks $title before REST and summarizes it from REST',
    async ({ title, entry, rest, sent }) => {
      const http = serve({
        query: pageEntry(entry),
        rest: () => Response.json(rest),
        parse: {
          parse: {
            title: rest.title,
            pageid: rest.pageid,
            redirects: [{ from: title, to: rest.title }],
          },
        },
      });
      const result = await getWikipediaService().getSummary(title, 'en', createMockContext());
      expect(result.title).toBe(rest.title);
      expect(result.pageid).toBe(rest.pageid);
      expect(endpoints(http)).toEqual(sent);
    },
  );

  it.each(['Special relativity', 'Media studies'])(
    'summarizes %s, a title with no colon, from the one REST request (characterization)',
    async (title) => {
      const http = serve({
        query: pageEntry({ ns: -1, title, special: true }),
        rest: () => Response.json({ type: 'standard', title, pageid: 1, extract: 'Text.' }),
      });
      const result = await getWikipediaService().getSummary(title, 'en', createMockContext());
      expect(result.title).toBe(title);
      expect(endpoints(http)).toEqual(['rest']);
    },
  );

  it('leaves a colon title the pre-check finds missing to REST, which reports it as before', async () => {
    const title = 'Zzqx nonexistent: article title';
    const http = serve({
      query: pageEntry({ ns: 0, title, missing: true }),
      rest: restError(404),
    });
    const { error } = await settled(() =>
      getWikipediaService().getSummary(title, 'en', createMockContext()),
    );
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: `No Wikipedia article found for "${title}" in language "en". Use wikipedia_search_articles to find the correct title.`,
    });
    expect(endpoints(http)).toEqual(['action=query', 'rest', 'action=query']);
  });

  /**
   * Every way the pre-check can fail. Each leaves the title to REST exactly as before the pre-check
   * existed — the same summary, from one more request — and never fails the call on its own.
   */
  const PRECHECK_FAILURES: Array<{ name: string; respond: () => Response | Promise<Response> }> = [
    { name: 'HTTP 404', respond: () => new Response('Not Found', { status: 404 }) },
    { name: 'HTTP 403', respond: () => new Response('Forbidden', { status: 403 }) },
    {
      name: 'HTTP 429 with a long Retry-After',
      respond: () =>
        new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '120' } }),
    },
    { name: 'HTTP 400', respond: () => new Response('Bad Request', { status: 400 }) },
    { name: 'HTTP 410', respond: () => new Response('Gone', { status: 410 }) },
    { name: 'HTTP 500', respond: () => new Response('Internal Server Error', { status: 500 }) },
    { name: 'HTTP 503', respond: () => new Response('Service Unavailable', { status: 503 }) },
    { name: 'HTTP 504', respond: () => new Response('Gateway Timeout', { status: 504 }) },
    { name: 'a network failure', respond: () => Promise.reject(new TypeError('fetch failed')) },
    {
      name: 'an HTML error page',
      respond: () =>
        new Response('<!DOCTYPE html><html><body>Wikimedia Error</body></html>', {
          headers: { 'content-type': 'text/html' },
        }),
    },
    {
      name: 'a body that is not JSON',
      respond: () =>
        new Response('upstream hiccup', { headers: { 'content-type': 'application/json' } }),
    },
    { name: 'a JSON null body', respond: () => Response.json(null) },
    { name: 'a JSON array body', respond: () => Response.json([]) },
    { name: 'a body without query', respond: () => Response.json({ batchcomplete: true }) },
    { name: 'a query that is a string', respond: () => Response.json({ query: 'pages' }) },
    { name: 'pages that are a string', respond: () => Response.json({ query: { pages: 'none' } }) },
    {
      name: 'interwiki that is a string',
      respond: () => Response.json({ query: { interwiki: 'wikt' } }),
    },
    {
      name: 'a special flag that is a string',
      respond: () =>
        Response.json({ query: { pages: [{ ns: 6, title: 'File:Example.jpg', special: 'yes' }] } }),
    },
    {
      name: 'a ratelimited envelope',
      respond: () => Response.json({ error: { code: 'ratelimited', info: 'Too fast.' } }),
    },
    {
      name: 'an unrecognized envelope',
      respond: () =>
        Response.json({
          error: { code: 'internal_api_error_DBQueryError', info: 'A database query error.' },
        }),
    },
  ];

  it.each(PRECHECK_FAILURES)(
    'summarizes the title from REST as before when the pre-check fails on $name',
    async ({ respond }) => {
      const warnings = captureWarnings();
      const http = serve({ query: respond, rest: () => Response.json(FILE_EXAMPLE_REST) });
      const result = await getWikipediaService().getSummary(
        'File:Example.jpg',
        'en',
        createMockContext(),
      );
      expect(result).toEqual(FILE_EXAMPLE_SUMMARY);
      // One attempt: the pre-check is never retried.
      expect(endpoints(http)).toEqual(['action=query', 'rest']);
      expect(warnings).toHaveBeenCalledTimes(1);
    },
  );

  it('answers Special:Random as before — REST not_found — when the pre-check fails', async () => {
    captureWarnings();
    const http = serve({
      query: () => new Response('Service Unavailable', { status: 503 }),
      rest: restError(404),
    });
    const { error } = await settled(() =>
      getWikipediaService().getSummary('Special:Random', 'en', createMockContext()),
    );
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message:
        'No Wikipedia article found for "Special:Random" in language "en". Use wikipedia_search_articles to find the correct title.',
    });
    expect(endpoints(http)).toEqual(['action=query', 'rest', 'action=query']);
  });

  it('gives up on a stalled pre-check at its own 5 s attempt and summarizes from REST', async () => {
    captureWarnings();
    let precheckAbortReason: unknown;
    const http = serve({
      query: (request) =>
        new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener(
            'abort',
            () => {
              precheckAbortReason = request.signal.reason;
              reject(request.signal.reason);
            },
            { once: true },
          );
        }),
      rest: () => Response.json(FILE_EXAMPLE_REST),
    });
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const startedAt = Date.now();
    const outcome = getWikipediaService()
      .getSummary('File:Example.jpg', 'en', createMockContext())
      .then(
        (value) => ({ value, error: undefined }),
        (error: unknown) => ({ value: undefined, error }),
      );
    await vi.runAllTimersAsync();
    const { value, error } = await outcome;

    expect(error).toBeUndefined();
    expect(value).toEqual(FILE_EXAMPLE_SUMMARY);
    expect(Date.now() - startedAt).toBe(5_000);
    // The pre-check's own attempt timeout ended it, not the 30 s request deadline or a caller signal.
    expect(precheckAbortReason).toMatchObject({
      name: 'TimeoutError',
      message: expect.stringContaining('timed out after 5000ms'),
    });
    expect(endpoints(http)).toEqual(['action=query', 'rest']);
  });

  it('propagates a caller cancellation from inside the pre-check as RequestCancelled, never reaching REST', async () => {
    const warnings = captureWarnings();
    const caller = new AbortController();
    const http = serve({
      query: () => {
        caller.abort();
        return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
      },
      rest: () => Response.json(FILE_EXAMPLE_REST),
    });
    const { value, error } = await settled(() =>
      getWikipediaService().getSummary(
        'File:Example.jpg',
        'en',
        createMockContext({ signal: caller.signal }),
      ),
    );

    expect(value).toBeUndefined();
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
      message: 'fetch GET https://en.wikipedia.org/…?… was aborted.',
    });
    expect(endpoints(http)).toEqual(['action=query']);
    expect(warnings).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Issues #51 / #52 — spelling suggestion, and description + QID per search/nearby result
// ---------------------------------------------------------------------------

const EN_ORIGIN = 'https://en.wikipedia.org';

/** The Action API query parameters of a request to the English edition, or undefined otherwise. */
function enActionParams(request: Request): URLSearchParams | undefined {
  const url = new URL(request.url);
  return url.origin === EN_ORIGIN && url.pathname === '/w/api.php' ? url.searchParams : undefined;
}

/**
 * Install a strict fetch fake for one test, routing the `list=search` call and the `pageids=`
 * follow-up separately. Both go through the real `apiGet` → `withRetry` → `fetchWithTimeout`
 * path, so the follow-up's retry policy is what actually runs.
 */
function stubSearchFetch(
  search: Record<string, unknown>,
  followUp: () => Response,
): ReturnType<typeof createFetchMock> {
  const http = createFetchMock([
    {
      match: (request) => enActionParams(request)?.get('list') === 'search',
      respond: () => Response.json(search),
    },
    {
      match: (request) => enActionParams(request)?.has('pageids') === true,
      respond: followUp,
    },
  ]);
  http.install();
  onTestFinished(() => {
    http.restore();
  });
  return http;
}

const followUpCalls = (http: ReturnType<typeof createFetchMock>) =>
  http.calls.filter((call) => enActionParams(call.request)?.has('pageids'));

describe('WikipediaService.search — spelling suggestion (issue #51)', () => {
  beforeEach(() => {
    initService();
  });

  it('returns the suggestion upstream computes for a zero-hit query', async () => {
    const svc = getWikipediaService();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        searchinfo: {
          totalhits: 0,
          suggestion: 'albert einstein relativity',
          suggestionsnippet: 'albert <em>einstein relativity</em>',
        },
        search: [],
      },
    });

    const result = await svc.search('albert einstien relativty', 10, 'en', createMockContext());
    expect(result.suggestion).toBe('albert einstein relativity');
  });

  it('returns the suggestion on a non-empty page too', async () => {
    const svc = getWikipediaService();
    stubSearchFetch(
      {
        query: {
          searchinfo: { totalhits: 8, suggestion: 'einstein' },
          search: [{ title: 'Albert Einstein', pageid: 736, snippet: 'S', wordcount: 10 }],
        },
      },
      () => Response.json({ query: { pages: [{ pageid: 736, title: 'Albert Einstein' }] } }),
    );

    const result = await svc.search('einstien', 10, 'en', createMockContext());
    expect(result.results).toHaveLength(1);
    expect(result.suggestion).toBe('einstein');
  });

  it('omits the suggestion when upstream sends none', async () => {
    const svc = getWikipediaService();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: { searchinfo: { totalhits: 0 }, search: [] },
    });

    const result = await svc.search('Albert Einstein', 10, 'en', createMockContext());
    expect(result).not.toHaveProperty('suggestion');
  });
});

describe('WikipediaService.search — description and QID follow-up (issue #52)', () => {
  beforeEach(() => {
    initService();
  });

  /** A ranked page whose order differs from pageid order, so a merge by position would be wrong. */
  const rankedSearch = {
    query: {
      searchinfo: { totalhits: 4 },
      search: [
        {
          title: 'Pythonidae',
          pageid: 300,
          snippet: 'Snakes',
          wordcount: 800,
          sectiontitle: 'Taxonomy',
          redirecttitle: 'Pythons',
        },
        { title: 'Python (programming language)', pageid: 23862, snippet: 'Lang', wordcount: 5000 },
        { title: 'List of Python software', pageid: 3673376, snippet: 'List', wordcount: 900 },
        { title: 'Deleted since indexing', pageid: 77, snippet: 'Gone', wordcount: 1 },
      ],
    },
    continue: { sroffset: 4 },
  };

  it('merges description and wikibase_item by pageid, keeping the search ranking', async () => {
    const svc = getWikipediaService();
    const http = stubSearchFetch(rankedSearch, () =>
      // Upstream answers in pageid order, not ranking order, and each record varies in shape.
      Response.json({
        batchcomplete: true,
        query: {
          pages: [
            { pageid: 77, missing: true },
            {
              pageid: 300,
              title: 'Pythonidae',
              description: 'Family of snakes',
              descriptionsource: 'local',
              pageprops: { wikibase_item: 'Q2717' },
            },
            {
              pageid: 23862,
              title: 'Python (programming language)',
              description: 'General-purpose programming language',
              descriptionsource: 'local',
              pageprops: { wikibase_item: 'Q28865' },
            },
            {
              // A page whose short description is explicitly "none" arrives as an empty string.
              pageid: 3673376,
              title: 'List of Python software',
              description: '',
              descriptionsource: 'local',
              pageprops: { wikibase_item: 'Q6595251' },
            },
          ],
        },
      }),
    );

    const result = await svc.search('python', 4, 'en', createMockContext());

    expect(result.results.map((r) => r.pageid)).toEqual([300, 23862, 3673376, 77]);
    expect(result.results[0]).toEqual({
      title: 'Pythonidae',
      pageid: 300,
      matched_section: 'Taxonomy',
      matched_redirect: 'Pythons',
      snippet: 'Snakes',
      wordcount: 800,
      description: 'Family of snakes',
      wikibase_item: 'Q2717',
    });
    expect(result.results[1]).toMatchObject({
      description: 'General-purpose programming language',
      wikibase_item: 'Q28865',
    });
    expect(result.results[2]).not.toHaveProperty('description');
    expect(result.results[2]?.wikibase_item).toBe('Q6595251');
    expect(result.results[3]).toEqual({
      title: 'Deleted since indexing',
      pageid: 77,
      snippet: 'Gone',
      wordcount: 1,
    });
    // Existing fields are untouched by the merge.
    expect(result.totalResults).toBe(4);
    expect(result.nextOffset).toBe(4);
    expect(result.metaUnavailableCount).toBe(0);

    const [lookup] = followUpCalls(http);
    const params = lookup ? enActionParams(lookup.request) : undefined;
    expect(params?.get('pageids')).toBe('300|23862|3673376|77');
    expect(params?.get('prop')).toBe('description|pageprops');
    expect(params?.get('ppprop')).toBe('wikibase_item');
    expect(params?.get('action')).toBe('query');
  });

  it('skips the lookup on an empty page', async () => {
    const svc = getWikipediaService();
    const http = stubSearchFetch({ query: { searchinfo: { totalhits: 12 }, search: [] } }, () =>
      Response.json({ query: { pages: [] } }),
    );

    const result = await svc.search('python', 10, 'en', createMockContext(), 9999);
    expect(result.results).toHaveLength(0);
    expect(http.calls).toHaveLength(1);
    expect(followUpCalls(http)).toHaveLength(0);
    expect(result.metaUnavailableCount).toBe(0);
  });

  it('returns the results without the fields, once and without retrying, when the lookup fails', async () => {
    const svc = getWikipediaService();
    const warnings = captureWarnings();
    const http = stubSearchFetch(
      rankedSearch,
      () => new Response('upstream overloaded', { status: 503 }),
    );

    const result = await svc.search('python', 4, 'en', createMockContext());

    expect(followUpCalls(http)).toHaveLength(1);
    expect(result.results.map((r) => r.pageid)).toEqual([300, 23862, 3673376, 77]);
    expect(result.results[0]).toMatchObject({
      matched_section: 'Taxonomy',
      matched_redirect: 'Pythons',
    });
    for (const r of result.results) {
      expect(r).not.toHaveProperty('description');
      expect(r).not.toHaveProperty('wikibase_item');
    }
    expect(result.totalResults).toBe(4);
    expect(result.metaUnavailableCount).toBe(4);
    expect(warnings).toHaveBeenCalled();
  });

  it('treats an Action API error envelope on the lookup as a failed lookup', async () => {
    const svc = getWikipediaService();
    captureWarnings();
    const http = stubSearchFetch(rankedSearch, () =>
      Response.json({ error: { code: 'toomanyvalues', info: 'Too many values supplied.' } }),
    );

    const result = await svc.search('python', 4, 'en', createMockContext());

    expect(followUpCalls(http)).toHaveLength(1);
    expect(result.results).toHaveLength(4);
    expect(result.metaUnavailableCount).toBe(4);
  });

  it('treats a malformed JSON body on the lookup as a failed lookup', async () => {
    const svc = getWikipediaService();
    captureWarnings();
    const http = stubSearchFetch(
      rankedSearch,
      () => new Response('{"query":{"pages":[', { status: 200 }),
    );

    const result = await svc.search('python', 4, 'en', createMockContext());

    expect(followUpCalls(http)).toHaveLength(1);
    expect(result.results.map((r) => r.pageid)).toEqual([300, 23862, 3673376, 77]);
    expect(result.metaUnavailableCount).toBe(4);
  });

  it('propagates a caller cancellation during the lookup instead of degrading', async () => {
    const svc = getWikipediaService();
    const warnings = captureWarnings();
    const controller = new AbortController();
    stubSearchFetch(rankedSearch, () => {
      // The caller goes away while the lookup is in flight.
      controller.abort();
      throw new DOMException('The operation was aborted.', 'AbortError');
    });

    await expect(
      svc.search('python', 4, 'en', createMockContext({ signal: controller.signal })),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(warnings).not.toHaveBeenCalled();
  });

  it('still fails the search itself when the primary request fails', async () => {
    const svc = getWikipediaService();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      error: { code: 'internal_api_error', info: 'boom' },
    });

    await expect(svc.search('python', 4, 'en', createMockContext())).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
    });
  });
});

describe('WikipediaService.search — last_edited timestamp (issue #141)', () => {
  beforeEach(() => {
    initService();
  });

  it.each(SEARCH_SORTS)(
    'requests match hints and last_edited under sort %s with zero extra requests',
    async (sort) => {
      const svc = getWikipediaService();
      const http = stubSearchFetch(
        {
          query: {
            searchinfo: { totalhits: 23308 },
            search: [
              {
                title: 'Inter Milan',
                pageid: 15116,
                wordcount: 15505,
                snippet: 'Lumen Field in <span class="searchmatch">Seattle</span>',
                timestamp: '2026-12-29T14:11:40Z',
              },
              {
                title: 'Boeing B-17 Flying Fortress',
                pageid: 4997,
                wordcount: 17440,
                snippet: 'Chief <span class="searchmatch">Seattle</span>',
                timestamp: '2026-12-29T14:11:37Z',
              },
            ],
          },
          continue: { sroffset: 2 },
        },
        () =>
          Response.json({
            query: {
              pages: [
                {
                  pageid: 15116,
                  title: 'Inter Milan',
                  description: 'Italian football club',
                  pageprops: { wikibase_item: 'Q631' },
                },
                {
                  pageid: 4997,
                  title: 'Boeing B-17 Flying Fortress',
                  description: 'American heavy bomber aircraft',
                  pageprops: { wikibase_item: 'Q180220' },
                },
              ],
            },
          }),
      );

      const result = await svc.search('seattle fire', 2, 'en', createMockContext(), 0, sort);

      // Zero extra requests: one list=search + one page-meta follow-up.
      expect(http.calls).toHaveLength(2);
      const searchCall = http.calls.find(
        (call) => enActionParams(call.request)?.get('list') === 'search',
      );
      const searchParams = searchCall ? enActionParams(searchCall.request) : undefined;
      expect(searchParams?.get('srprop')).toBe(
        'snippet|wordcount|timestamp|sectiontitle|redirecttitle',
      );
      expect(searchParams?.get('srsort')).toBe(sort);

      expect(result.results).toEqual([
        {
          title: 'Inter Milan',
          pageid: 15116,
          snippet: 'Lumen Field in Seattle',
          wordcount: 15505,
          last_edited: '2026-12-29T14:11:40Z',
          description: 'Italian football club',
          wikibase_item: 'Q631',
        },
        {
          title: 'Boeing B-17 Flying Fortress',
          pageid: 4997,
          snippet: 'Chief Seattle',
          wordcount: 17440,
          last_edited: '2026-12-29T14:11:37Z',
          description: 'American heavy bomber aircraft',
          wikibase_item: 'Q180220',
        },
      ]);
    },
  );

  it('omits last_edited when upstream omits timestamp or returns an empty string', async () => {
    const svc = getWikipediaService();
    stubSearchFetch(
      {
        query: {
          searchinfo: { totalhits: 3 },
          search: [
            {
              title: 'Populated',
              pageid: 1,
              snippet: 'Has timestamp',
              wordcount: 100,
              timestamp: '2026-12-29T14:11:40Z',
            },
            {
              title: 'Missing Timestamp',
              pageid: 2,
              snippet: 'No timestamp key',
              wordcount: 200,
            },
            {
              title: 'Empty Timestamp',
              pageid: 3,
              snippet: 'Empty string timestamp',
              wordcount: 300,
              timestamp: '',
            },
          ],
        },
      },
      () => Response.json({ query: { pages: [] } }),
    );

    const result = await svc.search('sparse', 3, 'en', createMockContext());

    expect(result.results[0]?.last_edited).toBe('2026-12-29T14:11:40Z');
    expect(result.results[1]).not.toHaveProperty('last_edited');
    expect(result.results[2]).not.toHaveProperty('last_edited');
  });

  it('keeps last_edited even when the description/QID follow-up fails', async () => {
    const svc = getWikipediaService();
    captureWarnings();
    const http = stubSearchFetch(
      {
        query: {
          searchinfo: { totalhits: 1 },
          search: [
            {
              title: 'Inter Milan',
              pageid: 15116,
              snippet: 'Club',
              wordcount: 15505,
              timestamp: '2026-12-29T14:11:40Z',
            },
          ],
        },
      },
      () => new Response('upstream overloaded', { status: 503 }),
    );

    const result = await svc.search('seattle fire', 1, 'en', createMockContext());

    expect(http.calls).toHaveLength(2);
    expect(result.metaUnavailableCount).toBe(1);
    expect(result.results).toEqual([
      {
        title: 'Inter Milan',
        pageid: 15116,
        snippet: 'Club',
        wordcount: 15505,
        last_edited: '2026-12-29T14:11:40Z',
      },
    ]);
  });
});

describe('WikipediaService.search — 500-result pages and the chunked lookup (issue #84)', () => {
  beforeEach(() => {
    initService();
    useFakeClock();
  });

  /** The abort reason the lookup budget fires with — what tells it apart from a request timeout. */
  const BUDGET_MESSAGE = 'Search description lookup ran past its 5000 ms budget.';

  /** Pageids `from` through `to`, inclusive. */
  const ids = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => from + i);

  /** `n` ranked search hits whose pageids run up from `first`. */
  const hits = (n: number, first: number) =>
    ids(first, first + n - 1).map((pageid) => ({
      title: `Page ${pageid}`,
      pageid,
      snippet: 'S',
      wordcount: 10,
    }));

  /** The pageids one lookup request names, in request order. */
  const lookupIds = (request: Request) =>
    (enActionParams(request)?.get('pageids') ?? '').split('|').map(Number);

  /** A lookup reply carrying a description and QID for every pageid the request names. */
  const metaFor = (request: Request) =>
    Response.json({
      query: {
        pages: lookupIds(request).map((pageid) => ({
          pageid,
          title: `Page ${pageid}`,
          description: `About ${pageid}`,
          pageprops: { wikibase_item: `Q${pageid}` },
        })),
      },
    });

  type Row = { pageid: number; description?: string; wikibase_item?: string };

  /** Results carrying exactly the metadata {@link metaFor} serves for them. */
  const withMeta = (results: Row[]) =>
    results.filter(
      (r) => r.description === `About ${r.pageid}` && r.wikibase_item === `Q${r.pageid}`,
    );

  /** Pageids of the results that carry neither field. */
  const bare = (results: Row[]) =>
    results.filter((r) => !('description' in r) && !('wikibase_item' in r)).map((r) => r.pageid);

  /**
   * Answer `request` with `reply` after `delayMs` — never, when it is omitted — or, as `fetch` does,
   * reject with the abort reason when the request's signal fires first, recording it in `aborts`.
   */
  function answer(
    request: Request,
    aborts: unknown[],
    delayMs?: number,
    reply: () => Response = () => metaFor(request),
  ): Promise<Response> {
    return new Promise((resolve, reject) => {
      let answered = false;
      const timer =
        delayMs === undefined
          ? undefined
          : setTimeout(() => {
              answered = true;
              resolve(reply());
            }, delayMs);
      request.signal.addEventListener(
        'abort',
        () => {
          if (answered) return;
          clearTimeout(timer);
          aborts.push(request.signal.reason);
          reject(request.signal.reason);
        },
        { once: true },
      );
    });
  }

  /**
   * Install a fetch fake whose search serves `srlimit` hits from `sroffset`, cut at `totalhits` and
   * at the 10,000-result window the way CirrusSearch cuts a page, and whose lookups `lookup` answers.
   * Counts the lookups in flight at once across every search a test runs.
   */
  function stubChunkedSearch(
    lookup: (request: Request) => Response | Promise<Response>,
    totalhits = 5_000,
  ) {
    const lookups: Request[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const isSearch = (request: Request) => enActionParams(request)?.get('list') === 'search';
    const http = createFetchMock([
      {
        match: isSearch,
        respond: (request) => {
          const params = enActionParams(request);
          const offset = Number(params?.get('sroffset'));
          const reachable = Math.min(totalhits, SEARCH_RESULT_WINDOW);
          const end = Math.min(offset + Number(params?.get('srlimit')), reachable);
          return Response.json({
            query: {
              searchinfo: { totalhits },
              search: hits(Math.max(0, end - offset), offset + 1),
            },
            ...(end < reachable && { continue: { sroffset: end } }),
          });
        },
      },
      {
        match: (request) => enActionParams(request)?.has('pageids') === true,
        respond: async (request) => {
          lookups.push(request);
          maxInFlight = Math.max(maxInFlight, ++inFlight);
          try {
            return await lookup(request);
          } finally {
            inFlight--;
          }
        },
      },
    ]);
    http.install();
    onTestFinished(() => {
      http.restore();
    });
    return {
      lookups,
      srlimits: () =>
        http.calls
          .filter((call) => isSearch(call.request))
          .map((call) => enActionParams(call.request)?.get('srlimit')),
      maxInFlight: () => maxInFlight,
      resetMaxInFlight: () => {
        maxInFlight = inFlight;
      },
    };
  }

  /** Settle `promise` on the fake clock, also reporting how much fake time passed before it did. */
  async function settleTimed<T>(promise: Promise<T>) {
    let settledAt = Number.NaN;
    const startedAt = Date.now();
    const outcome = await settle(
      promise.finally(() => {
        settledAt = Date.now();
      }),
    );
    return { ...outcome, elapsedMs: settledAt - startedAt };
  }

  it('sends srlimit 500 for a 500-result page, and clamps a larger request to it', async () => {
    const svc = getWikipediaService();
    const http = stubChunkedSearch(metaFor);

    await settle(svc.search('incategory:"Rivers of France"', 500, 'en', createMockContext()));
    await settle(svc.search('incategory:"Rivers of France"', 999, 'en', createMockContext()));

    expect(http.srlimits()).toEqual(['500', '500']);
  });

  it('makes exactly one lookup for a page of 50 or fewer (characterization)', async () => {
    const svc = getWikipediaService();
    const http = stubChunkedSearch(metaFor);

    const fifty = await settle(svc.search('q', 50, 'en', createMockContext()));
    const seven = await settle(svc.search('q', 7, 'en', createMockContext(), 100));

    expect(http.lookups.map(lookupIds)).toEqual([ids(1, 50), ids(101, 107)]);
    expect(withMeta(fifty.value?.results ?? [])).toHaveLength(50);
    expect(withMeta(seven.value?.results ?? [])).toHaveLength(7);
  });

  it('loads description and QID for 500 results from ten 50-id lookups, at most four in flight', async () => {
    const svc = getWikipediaService();
    const http = stubChunkedSearch((request) => answer(request, [], 100));

    const { value } = await settle(
      svc.search('incategory:"Rivers of France"', 500, 'en', createMockContext()),
    );

    expect(value?.results.map((r) => r.pageid)).toEqual(ids(1, 500));
    expect(withMeta(value?.results ?? [])).toHaveLength(500);
    expect(value?.metaUnavailableCount).toBe(0);
    // Ten chunks in ranking order, each at the 50-id anonymous ceiling, four at a time.
    expect(http.lookups.map(lookupIds)).toEqual(
      Array.from({ length: 10 }, (_, i) => ids(i * 50 + 1, i * 50 + 50)),
    );
    expect(http.maxInFlight()).toBe(4);
  });

  it('keeps every other chunk metadata when chunks fail, counting only the failed results', async () => {
    const svc = getWikipediaService();
    const warnings = captureWarnings();
    // Three failure shapes past the first chunk: HTTP 503, an error envelope on 200, a cut body.
    const failures = new Map<number, () => Response>([
      [101, () => new Response('upstream overloaded', { status: 503 })],
      [
        251,
        () =>
          Response.json({
            error: { code: 'internal_api_error_DBQueryError', info: 'Database query error.' },
          }),
      ],
      [401, () => new Response('{"query":{"pages":[', { status: 200 })],
    ]);
    const http = stubChunkedSearch((request) =>
      (failures.get(lookupIds(request)[0] ?? 0) ?? (() => metaFor(request)))(),
    );

    const { value } = await settle(svc.search('q', 500, 'en', createMockContext()));

    expect(value?.results).toHaveLength(500);
    expect(bare(value?.results ?? [])).toEqual([
      ...ids(101, 150),
      ...ids(251, 300),
      ...ids(401, 450),
    ]);
    expect(withMeta(value?.results ?? [])).toHaveLength(350);
    expect(value?.metaUnavailableCount).toBe(150);
    // No retries: each chunk, failed or not, was requested once.
    expect(http.lookups).toHaveLength(10);
    expect(warnings).toHaveBeenCalled();
  });

  it('counts every result when every chunk fails', async () => {
    const svc = getWikipediaService();
    captureWarnings();
    stubChunkedSearch(() => new Response('upstream overloaded', { status: 503 }));

    const { value } = await settle(svc.search('q', 500, 'en', createMockContext()));

    expect(bare(value?.results ?? [])).toEqual(ids(1, 500));
    expect(value?.metaUnavailableCount).toBe(500);
  });

  it('ends the lookup phase at one 5 s budget, queue wait included, failing only unsettled chunks', async () => {
    const svc = getWikipediaService();
    captureWarnings();
    const aborts: unknown[] = [];
    // Each lookup takes 2 s: four start at once, four more at 2 s, the last two at 4 s — due at 6 s.
    const http = stubChunkedSearch((request) => answer(request, aborts, 2_000));

    const { value, elapsedMs } = await settleTimed(svc.search('q', 500, 'en', createMockContext()));

    expect(elapsedMs).toBe(5_000);
    expect(http.lookups).toHaveLength(10);
    expect(withMeta(value?.results ?? []).map((r) => r.pageid)).toEqual(ids(1, 400));
    expect(bare(value?.results ?? [])).toEqual(ids(401, 500));
    expect(value?.metaUnavailableCount).toBe(100);
    // The budget's own signal ended them, not a per-request timeout.
    expect(aborts).toEqual([
      expect.objectContaining({ name: 'TimeoutError', message: BUDGET_MESSAGE }),
      expect.objectContaining({ name: 'TimeoutError', message: BUDGET_MESSAGE }),
    ]);
  });

  it('fails a chunk still queued at the budget without requesting it, then frees every slot', async () => {
    const svc = getWikipediaService();
    captureWarnings();
    const aborts: unknown[] = [];
    let stalling = true;
    // Upstream never answers; only the budget can end the four lookups it holds.
    const http = stubChunkedSearch((request) =>
      answer(request, aborts, stalling ? undefined : 100),
    );

    const stalled = await settleTimed(svc.search('q', 500, 'en', createMockContext()));

    expect(stalled.elapsedMs).toBe(5_000);
    expect(bare(stalled.value?.results ?? [])).toEqual(ids(1, 500));
    expect(stalled.value?.metaUnavailableCount).toBe(500);
    // The six chunks queued behind the four stalled lookups never reached upstream.
    expect(http.lookups).toHaveLength(4);
    expect(aborts).toHaveLength(4);
    for (const reason of aborts) {
      expect(reason).toMatchObject({ name: 'TimeoutError', message: BUDGET_MESSAGE });
    }

    stalling = false;
    http.resetMaxInFlight();
    const next = await settle(svc.search('q', 500, 'en', createMockContext()));

    expect(withMeta(next.value?.results ?? [])).toHaveLength(500);
    expect(http.lookups).toHaveLength(14);
    expect(http.maxInFlight()).toBe(4);
  });

  it('holds overlapping searches to the same four lookup slots between them', async () => {
    const svc = getWikipediaService();
    const http = stubChunkedSearch((request) => answer(request, [], 100));

    const { value } = await settle(
      Promise.all(
        [0, 1000, 2000].map((offset) => svc.search('q', 500, 'en', createMockContext(), offset)),
      ),
    );

    expect(http.lookups).toHaveLength(30);
    expect(http.maxInFlight()).toBe(4);
    expect(value).toHaveLength(3);
    for (const result of value ?? []) {
      expect(withMeta(result.results)).toHaveLength(500);
      expect(result.metaUnavailableCount).toBe(0);
    }
  });

  it('frees every slot after failed chunks, so the next search again runs four lookups at once', async () => {
    const svc = getWikipediaService();
    captureWarnings();
    let failing = true;
    const http = stubChunkedSearch((request) =>
      failing ? new Response('upstream overloaded', { status: 503 }) : answer(request, [], 100),
    );

    const failed = await settle(svc.search('q', 500, 'en', createMockContext()));
    expect(failed.value?.metaUnavailableCount).toBe(500);

    failing = false;
    http.resetMaxInFlight();
    const next = await settle(svc.search('q', 500, 'en', createMockContext()));

    expect(withMeta(next.value?.results ?? [])).toHaveLength(500);
    expect(next.value?.metaUnavailableCount).toBe(0);
    expect(http.lookups).toHaveLength(20);
    expect(http.maxInFlight()).toBe(4);
  });

  it('propagates a caller cancellation that lands while chunks are in flight and queued', async () => {
    const svc = getWikipediaService();
    const warnings = captureWarnings();
    const controller = new AbortController();
    const aborts: unknown[] = [];
    const http = stubChunkedSearch((request) => {
      const pending = answer(request, aborts);
      // The caller leaves once the fourth lookup is in flight, with six more queued behind it.
      if (http.lookups.length === 4) controller.abort();
      return pending;
    });

    const { value, error } = await settle(
      svc.search('q', 500, 'en', createMockContext({ signal: controller.signal })),
    );

    expect(value).toBeUndefined();
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
      message: 'fetch GET https://en.wikipedia.org/…?… was aborted.',
    });
    expect(http.lookups).toHaveLength(4);
    expect(aborts).toHaveLength(4);
    expect(warnings).not.toHaveBeenCalled();
  });

  it("drops a cancelled search's queued lookups unrequested, leaving the search ahead of it whole", async () => {
    const svc = getWikipediaService();
    const warnings = captureWarnings();
    const callerB = new AbortController();
    const reasonB = new DOMException('Caller B went away.', 'AbortError');
    let answered = 0;
    // A's lookups hold every slot for 1 s; B's caller leaves as A's first lookup answers.
    const http = stubChunkedSearch((request) =>
      answer(request, [], 1_000, () => {
        if (++answered === 1) callerB.abort(reasonB);
        return metaFor(request);
      }),
    );

    const a = capture(svc.search('a', 500, 'en', createMockContext()));
    await vi.advanceTimersByTimeAsync(0);
    expect(http.lookups).toHaveLength(4);
    const b = capture(
      svc.search('b', 500, 'en', createMockContext({ signal: callerB.signal }), 1000),
    );
    await vi.advanceTimersByTimeAsync(0);
    // B's ten chunks wait behind A's six.
    expect(http.lookups).toHaveLength(4);

    await vi.runAllTimersAsync();
    const [outcomeA, outcomeB] = await Promise.all([a, b]);

    expect(outcomeB.error).toBe(reasonB);
    expect(withMeta(outcomeA.value?.results ?? [])).toHaveLength(500);
    // Only A's ten lookups ever reached upstream.
    expect(http.lookups.map((request) => lookupIds(request)[0])).toEqual(
      Array.from({ length: 10 }, (_, i) => i * 50 + 1),
    );
    expect(http.maxInFlight()).toBe(4);
    expect(warnings).not.toHaveBeenCalled();
  });
});

describe('WikipediaService.searchNearby — description and QID (issue #52)', () => {
  beforeEach(() => {
    initService();
  });

  it('queries list=geosearch with the coordinate, radius, and probe limit (characterization)', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    const spy = vi.spyOn(svc, 'actionGet').mockResolvedValue({ query: { geosearch: [] } });

    await svc.searchNearby(48.85822222, 2.2945, 500, 10, 'en', ctx);
    expect(spy).toHaveBeenCalledWith(
      'en',
      expect.objectContaining({
        action: 'query',
        list: 'geosearch',
        gscoord: '48.85822222|2.2945',
        gsradius: '500',
        gslimit: '11',
      }),
      ctx,
    );
  });

  it.each([
    { limit: 10, probe: '11' },
    { limit: GEOSEARCH_MAX_LIMIT, probe: String(GEOSEARCH_MAX_LIMIT) },
  ])(
    'runs the same geosearch as a generator for page props at limit $limit',
    async ({ limit, probe }) => {
      const svc = getWikipediaService();
      const ctx = createMockContext();
      const spy = vi.spyOn(svc, 'actionGet').mockResolvedValue({ query: { geosearch: [] } });

      await svc.searchNearby(48.85822222, 2.2945, 20_000, limit, 'en', ctx);
      const params = spy.mock.calls[0]?.[1] as Record<string, string>;
      // The generator must select exactly the page set the list returns, or a result loses its props.
      expect(params.generator).toBe('geosearch');
      expect(params.ggscoord).toBe(params.gscoord);
      expect(params.ggsradius).toBe(params.gsradius);
      expect(params.ggsradius).toBe('10000');
      expect(params.ggslimit).toBe(params.gslimit);
      expect(params.ggslimit).toBe(probe);
      expect(params.prop).toBe('description|pageprops');
      expect(params.ppprop).toBe('wikibase_item');
    },
  );

  it('merges props onto the distance-ordered list by pageid, trimming the probe', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    // Ties at the cap boundary, props in pageid order, and one record of each sparsity shape.
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      batchcomplete: true,
      query: {
        geosearch: [
          { pageid: 9232, ns: 0, title: 'Eiffel Tower', lat: 48.8583, lon: 2.2945, dist: 0 },
          { pageid: 16201796, ns: 0, title: 'Globe Céleste', lat: 48.859, lon: 2.295, dist: 149.4 },
          {
            pageid: 48435351,
            ns: 0,
            title: 'Palazzo Bernardo Nani',
            lat: 48.8583,
            lon: 2.2923,
            dist: 161.2,
          },
          {
            pageid: 27288389,
            ns: 0,
            title: 'Champ de Mars massacre',
            lat: 48.85,
            lon: 2.29,
            dist: 365.7,
          },
          { pageid: 212301, ns: 0, title: 'Champ de Mars', lat: 48.85, lon: 2.29, dist: 365.7 },
        ],
        pages: [
          {
            pageid: 9232,
            title: 'Eiffel Tower',
            description: 'Tower in Paris, France',
            pageprops: { wikibase_item: 'Q243' },
          },
          {
            pageid: 212301,
            title: 'Champ de Mars',
            description: 'Public park in Paris, France',
            pageprops: { wikibase_item: 'Q217925' },
          },
          { pageid: 16201796, title: 'Globe Céleste', pageprops: { wikibase_item: 'Q1468897' } },
          { pageid: 27288389, title: 'Champ de Mars massacre', description: '', pageprops: {} },
          {
            pageid: 48435351,
            title: 'Palazzo Bernardo Nani',
            description: 'Palace on the Grand Canal, Venice',
            pageprops: { wikibase_item: 'Q16585996' },
          },
        ],
      },
    });

    const { results, truncated } = await svc.searchNearby(48.85822222, 2.2945, 500, 4, 'en', ctx);

    expect(truncated).toBe(true);
    expect(results.map((r) => r.pageid)).toEqual([9232, 16201796, 48435351, 27288389]);
    expect(results.map((r) => r.distance_meters)).toEqual([0, 149.4, 161.2, 365.7]);
    expect(results[0]).toEqual({
      title: 'Eiffel Tower',
      pageid: 9232,
      latitude: 48.8583,
      longitude: 2.2945,
      distance_meters: 0,
      description: 'Tower in Paris, France',
      wikibase_item: 'Q243',
    });
    expect(results[1]).not.toHaveProperty('description');
    expect(results[1]?.wikibase_item).toBe('Q1468897');
    expect(results[2]?.description).toBe('Palace on the Grand Canal, Venice');
    expect(results[3]).not.toHaveProperty('description');
    expect(results[3]).not.toHaveProperty('wikibase_item');
  });

  it('leaves a result bare when the generator returned no page for it', async () => {
    const svc = getWikipediaService();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        geosearch: [{ pageid: 5, ns: 0, title: 'Only in the list', lat: 1, lon: 2, dist: 3 }],
        pages: [{ pageid: 6, title: 'Only in the generator', description: 'Elsewhere' }],
      },
    });

    const { results } = await svc.searchNearby(1, 2, 100, 10, 'en', createMockContext());
    expect(results).toEqual([
      { title: 'Only in the list', pageid: 5, latitude: 1, longitude: 2, distance_meters: 3 },
    ]);
  });
});

/**
 * A TextExtracts HTML-mode extract (`prop=extracts` without `explaintext`) in the shape upstream
 * sends it: bare `<hN>` headings, superscripts and subscripts kept, class attributes mostly gone, an
 * inline formula as visible MathML whose `alttext` holds the TeX — including a literal `>` — and a
 * `<pre>` sample.
 */
const HTML_EXTRACT = `<p class="mw-empty-elt">
</p>
<p>In chemistry, the <b>Avogadro constant</b>, commonly denoted <span><b><i>N</i><sub>A</sub></b></span>, has the exact value <span><span data-sort-value="7023602214076000000♠"></span>6.022<span>140</span><span>76</span><span>×</span>10<sup>23</sup> mol<sup>−1</sup></span>.
</p>
<h2><span id="History">History</span></h2>
<p>Named after Amedeo Avogadro.
</p>
<h3><span id="Definition">Definition</span></h3>
<p>For every <span><span><math xmlns="http://www.w3.org/1998/Math/MathML" class="mathjax_ignore" alttext="{\\displaystyle \\varepsilon >0,\\ a&lt;b}">
  <semantics>
    <mrow class="MJX-TeXAtom-ORD">
      <mi>ε</mi>
      <mo>&gt;</mo>
      <mn>0</mn>
    </mrow>
    <annotation encoding="application/x-tex">{\\displaystyle \\varepsilon >0,\\ a&lt;b}</annotation>
  </semantics>
</math></span></span>, it holds.
</p>
<h4><span id="Pseudocode">Pseudocode</span></h4>
<pre>if n &lt; 0:
    x *= 2
</pre>
<ul><li>First</li>
<li>Second</li></ul>`;

/** {@link HTML_EXTRACT} as the full-article path must render it. */
const HTML_EXTRACT_TEXT = [
  'In chemistry, the Avogadro constant, commonly denoted N_A, has the exact value 6.02214076×10²³ mol⁻¹.',
  '',
  '== History ==',
  '',
  'Named after Amedeo Avogadro.',
  '',
  '=== Definition ===',
  '',
  'For every {\\displaystyle \\varepsilon >0,\\ a<b}, it holds.',
  '',
  '==== Pseudocode ====',
  '',
  '```',
  'if n < 0:',
  '    x *= 2',
  '```',
  '',
  '- First',
  '- Second',
].join('\n');

/** A full-read parse response for the alias `NYC`, carrying the redirect target's revision and TOC. */
function nycFullReadResponse(text: string) {
  return {
    parse: {
      redirects: [{ from: 'NYC', to: 'New York City' }],
      pageid: 645042,
      title: 'New York City',
      revid: 1376082128,
      text,
      tocdata: { sections: [] },
      properties: {},
    },
  };
}

/** Pinned revids metadata response matching {@link nycFullReadResponse}. */
const NYC_REV_META_RESPONSE = {
  batchcomplete: true,
  query: {
    pages: [
      {
        pageid: 645042,
        ns: 0,
        title: 'New York City',
        touched: '2026-09-22T15:27:10Z',
        lastrevid: 1376082128,
        fullurl: 'https://en.wikipedia.org/wiki/New_York_City',
        canonicalurl: 'https://en.wikipedia.org/wiki/New_York_City',
        revisions: [{ revid: 1376082128, parentid: 1376061545, timestamp: '2026-09-21T23:42:01Z' }],
      },
    ],
  },
};

function stubNycFullRead(svc: WikipediaService, text: string) {
  return vi
    .spyOn(svc, 'actionGet')
    .mockImplementation(async (_lang, params) =>
      params.action === 'parse' ? nycFullReadResponse(text) : NYC_REV_META_RESPONSE,
    );
}

describe('WikipediaService.getArticleFull — parsed HTML full read (issues #48, #123)', () => {
  beforeEach(() => {
    initService();
  });

  it('requests action=parse with tocdata+properties and pinned revids citation metadata (issues #48, #53, #123)', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    const spy = stubNycFullRead(svc, '<p>New York City.</p>');

    await svc.getArticleFull('NYC', 'en', ctx);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenNthCalledWith(
      1,
      'en',
      {
        action: 'parse',
        page: 'NYC',
        prop: 'text|revid|tocdata|properties',
        redirects: 'true',
        disableeditsection: 'true',
        disabletoc: 'true',
        disablelimitreport: 'true',
      },
      ctx,
      { timeoutMs: 25_000 },
    );
    expect(spy).toHaveBeenNthCalledWith(
      2,
      'en',
      {
        action: 'query',
        revids: '1376082128',
        prop: 'revisions|info|flagged',
        rvprop: 'ids|timestamp',
        inprop: 'url',
      },
      ctx,
      { timeoutMs: 5_000, maxRetries: 0 },
    );
  });

  it('renders headings as == markers, keeps superscripts, fences code, and renders a formula once', async () => {
    const svc = getWikipediaService();
    stubNycFullRead(svc, HTML_EXTRACT);

    const { content } = await svc.getArticleFull('NYC', 'en', createMockContext());
    expect(content).toBe(HTML_EXTRACT_TEXT);
    expect(splitArticleIntoSections(content).map((s) => s.heading)).toEqual([
      LEAD_SECTION_TITLE,
      'History',
      'Definition',
      'Pseudocode',
    ]);
  });

  it('loses no text after an unclosed tag, and every heading still splits a section', async () => {
    const svc = getWikipediaService();
    // Unclosed <b>, <i>, <p>, <sup>, and <math>, each followed by more text and a heading. The
    // superscript and the formula each have a closed twin further on that must not reach back.
    const unbalanced = [
      '<p>Lead with an unclosed <b>bold run and 10<sup>8 km of text',
      '<h2>Alpha</h2>',
      '<p>Alpha body <i>never closed, then c<sup>2</sup>.',
      '<p>Formula <math alttext="{\\displaystyle x>1}"><mi>x</mi> left open, still prose.',
      '<h2>Beta</h2>',
      '<p>Beta body <math alttext="{\\displaystyle y}"><mi>y</mi></math> closes.</p>',
    ].join('\n');
    stubNycFullRead(svc, unbalanced);

    const { content } = await svc.getArticleFull('NYC', 'en', createMockContext());
    for (const text of [
      'Lead with an unclosed bold run and 108 km of text',
      'Alpha body never closed, then c².',
      'left open, still prose.',
      'Beta body {\\displaystyle y} closes.',
    ]) {
      expect(content).toContain(text);
    }
    expect(splitArticleIntoSections(content).map((s) => s.heading)).toEqual([
      LEAD_SECTION_TITLE,
      'Alpha',
      'Beta',
    ]);
  });

  it('reports no readable content when the parsed HTML renders to nothing', async () => {
    const svc = getWikipediaService();
    stubNycFullRead(svc, '<p class="mw-empty-elt">\n</p>\n\n<p class="mw-empty-elt">\n\n</p>');

    await expect(svc.getArticleFull('NYC', 'en', createMockContext())).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringContaining('no readable content'),
    });
  });
});

describe('WikipediaService.getArticleFull — citation fields (issue #53)', () => {
  beforeEach(() => {
    initService();
  });

  it("returns the redirect target's revision, that revision's timestamp, and its canonical URL", async () => {
    const svc = getWikipediaService();
    stubNycFullRead(svc, '<p>New York City.</p>');

    const result = await svc.getArticleFull('NYC', 'en', createMockContext());
    expect(result).toEqual({
      title: 'New York City',
      pageid: 645042,
      content: 'New York City.',
      redirect: { redirected_from: 'NYC' },
      redirects: [{ from: 'NYC', to: 'New York City' }],
      revisionId: '1376082128',
      revisionUrl: 'https://en.wikipedia.org/w/index.php?oldid=1376082128',
      // The revision's own timestamp, never `touched`, which moves without an edit.
      lastModified: '2026-09-21T23:42:01Z',
      url: 'https://en.wikipedia.org/wiki/New_York_City',
      disambiguation: false,
      toc: nycFullReadResponse('<p>New York City.</p>').parse,
    });
  });

  it('leaves the citation fields undefined when upstream omits them', async () => {
    const svc = getWikipediaService();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: { pageid: 1, text: '<p>Body.</p>' },
    });

    const result = await svc.getArticleFull('Sparse', 'en', createMockContext());
    expect(result.revisionId).toBeUndefined();
    expect(result.lastModified).toBeUndefined();
    expect(result.url).toBeUndefined();
  });
});

/**
 * Titles paired with the `fullurl` MediaWiki reports for them (`action=query&prop=info&inprop=url`
 * without `redirects`, so each title is encoded as written). Covers every character class
 * `wfUrlencode` treats specially: `/ : ; @ $ ! * ( ) , ~` stay literal, `? & + = % " '` are escaped,
 * and non-ASCII is percent-encoded UTF-8.
 */
const LIVE_FULLURLS: ReadonlyArray<readonly [host: string, title: string, fullurl: string]> = [
  ['https://en.wikipedia.org', 'AC/DC', 'https://en.wikipedia.org/wiki/AC/DC'],
  [
    'https://en.wikipedia.org',
    'Star Trek: The Original Series',
    'https://en.wikipedia.org/wiki/Star_Trek:_The_Original_Series',
  ],
  ['https://en.wikipedia.org', 'C++', 'https://en.wikipedia.org/wiki/C%2B%2B'],
  ['https://en.wikipedia.org', 'Zürich', 'https://en.wikipedia.org/wiki/Z%C3%BCrich'],
  [
    'https://en.wikipedia.org',
    "Who's Afraid of Virginia Woolf?",
    'https://en.wikipedia.org/wiki/Who%27s_Afraid_of_Virginia_Woolf%3F',
  ],
  [
    'https://en.wikipedia.org',
    'Procter & Gamble',
    'https://en.wikipedia.org/wiki/Procter_%26_Gamble',
  ],
  ['https://en.wikipedia.org', 'AT&T', 'https://en.wikipedia.org/wiki/AT%26T'],
  [
    'https://en.wikipedia.org',
    'M*A*S*H (TV series)',
    'https://en.wikipedia.org/wiki/M*A*S*H_(TV_series)',
  ],
  ['https://en.wikipedia.org', '@midnight', 'https://en.wikipedia.org/wiki/@midnight'],
  ['https://en.wikipedia.org', 'Ke$ha', 'https://en.wikipedia.org/wiki/Ke$ha'],
  ['https://en.wikipedia.org', 'E=MC²', 'https://en.wikipedia.org/wiki/E%3DMC%C2%B2'],
  ['https://en.wikipedia.org', '100%', 'https://en.wikipedia.org/wiki/100%25'],
  [
    'https://en.wikipedia.org',
    '"Hello, World!" program',
    'https://en.wikipedia.org/wiki/%22Hello,_World!%22_program',
  ],
  ['https://en.wikipedia.org', 'A;B', 'https://en.wikipedia.org/wiki/A;B'],
  ['https://en.wikipedia.org', 'A~B', 'https://en.wikipedia.org/wiki/A~B'],
  [
    'https://en.wikipedia.org',
    'What If...? (TV series)',
    'https://en.wikipedia.org/wiki/What_If...%3F_(TV_series)',
  ],
  [
    'https://en.wikipedia.org',
    'Mass–energy equivalence',
    'https://en.wikipedia.org/wiki/Mass%E2%80%93energy_equivalence',
  ],
  [
    'https://en.wikipedia.org',
    'Talk:Python (programming language)',
    'https://en.wikipedia.org/wiki/Talk:Python_(programming_language)',
  ],
  ['https://de.wikipedia.org', 'Straße', 'https://de.wikipedia.org/wiki/Stra%C3%9Fe'],
  [
    'https://ja.wikipedia.org',
    '東京都',
    'https://ja.wikipedia.org/wiki/%E6%9D%B1%E4%BA%AC%E9%83%BD',
  ],
];

describe('articleUrl — MediaWiki title encoding (issue #53)', () => {
  it.each(LIVE_FULLURLS)('encodes %s %s byte-identically to fullurl', (host, title, fullurl) => {
    expect(articleUrl(host, title)).toBe(fullurl);
  });
});

describe('WikipediaService.getArticleSection — citation fields (issue #53)', () => {
  beforeEach(() => {
    initService();
  });

  const SECTION_HTML =
    '<div class="mw-heading mw-heading2"><h2 id="Etymology">Etymology</h2></div>\n<p>In 1664, New York was named after the Duke of York.</p>';

  it('requests the revision with the section and composes the URL from the resolved title', async () => {
    const svc = getWikipediaService();
    const ctx = createMockContext();
    const spy = vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: {
        title: 'New York City',
        pageid: 645042,
        revid: 1376082128,
        redirects: [{ from: 'NYC', to: 'New York City' }],
        text: SECTION_HTML,
      },
    });

    const result = await svc.getArticleSection('NYC', 1, 'en', ctx);
    expect(spy).toHaveBeenCalledWith('en', expect.objectContaining({ prop: 'text|revid' }), ctx);
    expect(result).toEqual({
      title: 'New York City',
      pageid: 645042,
      sectionTitle: 'Etymology',
      redirect: { redirected_from: 'NYC' },
      content: 'In 1664, New York was named after the Duke of York.'.replace(
        /^/,
        '== Etymology ==\n\n',
      ),
      revisionId: '1376082128',
      revisionUrl: 'https://en.wikipedia.org/w/index.php?oldid=1376082128',
      url: 'https://en.wikipedia.org/wiki/New_York_City',
    });
    // action=parse carries no revision timestamp, and a second request is not spent on one.
    expect(result).not.toHaveProperty('lastModified');
  });

  it.each(LIVE_FULLURLS)('composes %s %s as fullurl reports it', async (host, title, fullurl) => {
    const svc = getWikipediaService();
    const language = new URL(host).hostname.split('.')[0] as string;
    vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue({
      ...TEST_EDITION_INDEX,
      hosts: { ...TEST_EDITION_INDEX.hosts, [language]: host },
    });
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: { title, pageid: 1, revid: 2, text: SECTION_HTML },
    });

    const result = await svc.getArticleSection(title, 1, language, createMockContext());
    expect(result.url).toBe(fullurl);
  });

  it('omits the URL under a single-instance override, whose article path is unknown', async () => {
    const svc = initService('https://mirror.example.org/');
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: { title: 'New York City', pageid: 645042, revid: 1376082128, text: SECTION_HTML },
    });

    const result = await svc.getArticleSection('New York City', 1, 'en', createMockContext());
    expect(result.revisionId).toBe('1376082128');
    expect(result.url).toBeUndefined();
  });

  it('leaves the revision undefined when the parse payload omits it', async () => {
    const svc = getWikipediaService();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: { title: 'Sparse', pageid: 1, text: SECTION_HTML },
    });

    const result = await svc.getArticleSection('Sparse', 1, 'en', createMockContext());
    expect(result.revisionId).toBeUndefined();
    expect(result.url).toBe('https://en.wikipedia.org/wiki/Sparse');
  });
});

describe('WikipediaService.getSummary — extract_html (issue #48)', () => {
  beforeEach(() => {
    initService();
  });

  /** Live `extract` / `extract_html` pair for `Avogadro constant`, trimmed to three sentences. */
  const AVOGADRO_SUMMARY = {
    type: 'standard',
    title: 'Avogadro constant',
    pageid: 41545,
    extract:
      'In chemistry, the Avogadro constant, commonly denoted NA, is a conversion constant. It is an SI defining constant with the exact value 6.02214076×1023 mol−1 (reciprocal mole). It was derived from the number of atoms in 12 grams of carbon-12 (12C).',
    extract_html:
      '<p>In chemistry, the <b>Avogadro constant</b>, commonly denoted <span class="texhtml "><b><i>N</i><sub>A</sub></b></span>, is a conversion constant. It is an SI defining constant with the exact value <span class="nowrap">6.022<span>140</span><span>76</span><span>×</span>10<sup>23</sup> mol<sup>−1</sup></span> (reciprocal mole). It was derived from the number of atoms in 12 grams of carbon-12 (<sup>12</sup>C).</p>',
    revision: '1360615018',
    timestamp: '2026-06-22T16:08:35Z',
  };

  it('reads superscripts and subscripts from extract_html instead of the flattened extract', async () => {
    const svc = getWikipediaService();
    vi.spyOn(svc, 'restGet').mockResolvedValue(AVOGADRO_SUMMARY);

    const result = await svc.getSummary('Avogadro constant', 'en', createMockContext());
    expect(result.extract).toBe(
      'In chemistry, the Avogadro constant, commonly denoted N_A, is a conversion constant. It is an SI defining constant with the exact value 6.02214076×10²³ mol⁻¹ (reciprocal mole). It was derived from the number of atoms in 12 grams of carbon-12 (¹²C).',
    );
    // The #44 citation fields ride along unchanged.
    expect(result.revisionId).toBe('1360615018');
    expect(result.lastModified).toBe('2026-06-22T16:08:35Z');
  });

  it('keeps a disambiguation list one bulleted entry per line, apart from the sentence that introduces it (#81)', async () => {
    const svc = getWikipediaService();
    vi.spyOn(svc, 'restGet').mockResolvedValue(mercurySummary());

    const result = await svc.getSummary('Mercury', 'en', createMockContext());
    expect(result.extract).toBe(
      'Mercury most commonly refers to:\n\n- Mercury (planet), the closest planet to the Sun\n- Mercury (element), a chemical element\n- Mercury (mythology), a Roman deity',
    );
  });

  it('falls back to the plain extract when the payload carries no extract_html', async () => {
    const svc = getWikipediaService();
    const { extract_html: _omitted, ...plainOnly } = AVOGADRO_SUMMARY;
    vi.spyOn(svc, 'restGet').mockResolvedValue(plainOnly);

    const result = await svc.getSummary('Avogadro constant', 'en', createMockContext());
    expect(result.extract).toBe(AVOGADRO_SUMMARY.extract);
  });

  it('renders available HTML even when the plain REST extract is empty', async () => {
    const svc = getWikipediaService();
    vi.spyOn(svc, 'restGet').mockResolvedValue({
      type: 'mainpage',
      title: 'Main Page',
      extract: '',
      extract_html: '<p>Welcome to Wikipedia, the free encyclopedia.</p>',
    });

    await expect(svc.getSummary('Main Page', 'en', createMockContext())).resolves.toMatchObject({
      extract: 'Welcome to Wikipedia, the free encyclopedia.',
    });
  });
});

describe('resolvesWithoutRedirect — the summary redirect gate (issue #86)', () => {
  it.each([
    { input: 'Eiffel Tower', resolved: 'Eiffel Tower', skips: true },
    { input: 'seine', resolved: 'Seine', skips: true },
    { input: 'Seine#Course', resolved: 'Seine', skips: true },
    { input: 'seine#Course#x', resolved: 'Seine', skips: true },
    { input: 'New  York   City', resolved: 'New York City', skips: true },
    { input: 'New_York__City', resolved: 'New York City', skips: true },
    // MediaWiki folds its whole title-whitespace set, runs mixed with underscores included.
    { input: 'New _\u00A0York\u3000City', resolved: 'New York City', skips: true },
    { input: '  Seine_ ', resolved: 'Seine', skips: true },
    { input: 'Cafe\u0301', resolved: 'Café', skips: true },
    { input: 'école', resolved: 'École', skips: true },
    { input: '\u{10428}x', resolved: '\u{10400}x', skips: true },
    // MediaWiki keeps ß and Georgian letters as written; their JS uppercase is never trusted.
    { input: 'ßtest', resolved: 'ßtest', skips: true },
    { input: 'ßtest', resolved: 'SStest', skips: false },
    { input: 'საქართველო', resolved: 'საქართველო', skips: true },
    // MediaWiki titlecases these (ǆ → ǅ, ﬀ → Ff), which uppercasing does not produce: one lookup.
    { input: 'ǆungla', resolved: 'ǅungla', skips: false },
    { input: 'ﬀoo', resolved: 'Ffoo', skips: false },
    // An edition that does not capitalize first letters resolves the title as written.
    { input: 'seine', resolved: 'seine', skips: true },
    { input: 'SEINE', resolved: 'Seine', skips: false },
    // A BOM is not title whitespace, so this names a different page.
    { input: 'Seine\uFEFF', resolved: 'Seine', skips: false },
    { input: 'category:physics', resolved: 'Category:Physics', skips: false },
    { input: '2018 Paris flood', resolved: 'Seine', skips: false },
    { input: 'NYC', resolved: 'New York City', skips: false },
  ])('$input → $resolved needs no lookup: $skips', ({ input, resolved, skips }) => {
    expect(resolvesWithoutRedirect(input, resolved)).toBe(skips);
  });
});

describe('WikipediaService.getSummary — redirect lookup and canonical URL (issue #86)', () => {
  beforeEach(() => {
    initService();
  });

  const SEINE_SUMMARY = {
    type: 'standard',
    title: 'Seine',
    pageid: 54006,
    extract: 'The Seine is a river in northern France.',
    content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Seine' } },
    revision: '1384649318',
    timestamp: '2026-11-09T09:42:16Z',
  };

  /** The lookup's answer for `2018 Paris flood`, trimmed from a live `prop=tocdata` capture. */
  const PARIS_FLOOD_TOC = {
    parse: {
      title: 'Seine',
      pageid: 54006,
      redirects: [{ from: '2018 Paris flood', to: 'Seine', tofragment: '2018 Paris flood' }],
      tocdata: {
        sections: [
          { tocLevel: 1, hLevel: 2, line: 'Course', number: '2', index: '2', anchor: 'Course' },
          {
            tocLevel: 2,
            hLevel: 3,
            line: 'Flooding',
            number: '4.1',
            index: '6',
            anchor: 'Flooding',
          },
          {
            tocLevel: 2,
            hLevel: 3,
            line: '2018 Paris flood',
            number: '4.2',
            index: '7',
            anchor: '2018_Paris_flood',
          },
        ],
      },
    },
  };

  const isRestSummary = (url: URL) => url.pathname.startsWith('/api/rest_v1/page/summary/');
  const isLookup = (url: URL) =>
    url.pathname === '/w/api.php' && url.searchParams.get('action') === 'parse';

  /** Answer the REST summary with `rest` and the redirect lookup with `lookup`, at the fetch seam. */
  function stubSummary(
    rest: unknown,
    lookup: (request: Request) => Response | Promise<Response> = () =>
      Response.json(PARIS_FLOOD_TOC),
  ) {
    const http = createFetchMock([
      {
        match: (request) => isRestSummary(new URL(request.url)),
        respond: () => Response.json(rest),
      },
      { match: (request) => isLookup(new URL(request.url)), respond: lookup },
    ]);
    http.install();
    onTestFinished(() => {
      http.restore();
    });
    return http;
  }

  it('makes the one REST request when the input already names the article (characterization)', async () => {
    const http = stubSummary(SEINE_SUMMARY);
    const result = await getWikipediaService().getSummary('Seine', 'en', createMockContext());
    expect(http.calls).toHaveLength(1);
    expect(new URL(http.calls[0]!.request.url).pathname).toBe('/api/rest_v1/page/summary/Seine');
    expect(result).toMatchObject({
      title: 'Seine',
      pageType: 'standard',
      extract: 'The Seine is a river in northern France.',
      url: 'https://en.wikipedia.org/wiki/Seine',
    });
  });

  it('reports no redirect without a lookup for an input that only folds to the title', async () => {
    const http = stubSummary(SEINE_SUMMARY);
    const result = await getWikipediaService().getSummary(
      'seine#Course',
      'en',
      createMockContext(),
    );
    expect(result.redirect).toEqual({ kind: 'none' });
    expect(http.calls).toHaveLength(1);
  });

  it('reads a section redirect and its verified index from one lookup request', async () => {
    const http = stubSummary(SEINE_SUMMARY);
    const result = await getWikipediaService().getSummary(
      '2018 Paris flood',
      'en',
      createMockContext(),
    );
    expect(result.title).toBe('Seine');
    expect(result.redirect).toEqual({
      kind: 'followed',
      info: {
        redirected_from: '2018 Paris flood',
        redirect_section: '2018 Paris flood',
        redirect_section_index: 7,
      },
    });
    expect(http.calls).toHaveLength(2);
    expect(Object.fromEntries(new URL(http.calls[1]!.request.url).searchParams)).toEqual({
      format: 'json',
      formatversion: '2',
      action: 'parse',
      page: '2018 Paris flood',
      prop: 'tocdata',
      redirects: 'true',
    });
  });

  it('reads a plain redirect with no section', async () => {
    stubSummary({ ...SEINE_SUMMARY, title: 'New York City' }, () =>
      Response.json({
        parse: { title: 'New York City', redirects: [{ from: 'NYC', to: 'New York City' }] },
      }),
    );
    const result = await getWikipediaService().getSummary('NYC', 'en', createMockContext());
    expect(result.redirect).toEqual({ kind: 'followed', info: { redirected_from: 'NYC' } });
  });

  it('names the first alias of a redirect chain and the fragment its last hop carries', async () => {
    stubSummary(SEINE_SUMMARY, () =>
      Response.json({
        parse: {
          ...PARIS_FLOOD_TOC.parse,
          redirects: [
            { from: 'Paris floods', to: '2018 Paris flood' },
            { from: '2018 Paris flood', to: 'Seine', tofragment: 'Flooding' },
          ],
        },
      }),
    );
    const result = await getWikipediaService().getSummary(
      'Paris floods',
      'en',
      createMockContext(),
    );
    expect(result.redirect).toEqual({
      kind: 'followed',
      info: {
        redirected_from: 'Paris floods',
        redirect_section: 'Flooding',
        redirect_section_index: 6,
      },
    });
  });

  it.each([
    { name: 'no anchor', sections: PARIS_FLOOD_TOC.parse.tocdata.sections.slice(0, 2) },
    {
      name: 'two anchors',
      sections: [
        ...PARIS_FLOOD_TOC.parse.tocdata.sections,
        { line: '2018 Paris flood', index: '9', anchor: '2018_Paris_flood' },
      ],
    },
  ])('keeps the raw fragment and no index when $name match it', async ({ sections }) => {
    stubSummary(SEINE_SUMMARY, () =>
      Response.json({ parse: { ...PARIS_FLOOD_TOC.parse, tocdata: { sections } } }),
    );
    const result = await getWikipediaService().getSummary(
      '2018 Paris flood',
      'en',
      createMockContext(),
    );
    expect(result.redirect).toEqual({
      kind: 'followed',
      info: { redirected_from: '2018 Paris flood', redirect_section: '2018 Paris flood' },
    });
  });

  it('reports no redirect when the lookup finds none for a title the gate does not fold', async () => {
    const http = stubSummary(
      { ...SEINE_SUMMARY, type: 'no-extract', title: 'Category:Physics', extract: '' },
      () => Response.json({ parse: { title: 'Category:Physics', pageid: 44 } }),
    );
    // A colon title is checked for a namespace that holds no pages before REST (issue #87).
    http.route({
      match: (request) => new URL(request.url).searchParams.get('action') === 'query',
      respond: () =>
        Response.json({ query: { pages: [{ pageid: 44, ns: 14, title: 'Category:Physics' }] } }),
    });
    const result = await getWikipediaService().getSummary(
      'category:physics',
      'en',
      createMockContext(),
    );
    expect(result.redirect).toEqual({ kind: 'none' });
    expect(http.calls.map((call) => endpointOf(call.request))).toEqual([
      'action=query',
      'rest',
      'action=parse',
    ]);
  });

  it('gives up on a stalled lookup at its own 5 s attempt, leaving the summary answered', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    let lookupAbortReason: unknown;
    stubSummary(
      SEINE_SUMMARY,
      (request) =>
        new Promise<Response>((_resolve, reject) => {
          request.signal.addEventListener(
            'abort',
            () => {
              lookupAbortReason = request.signal.reason;
              reject(request.signal.reason);
            },
            { once: true },
          );
        }),
    );
    const startedAt = Date.now();
    const outcome = getWikipediaService()
      .getSummary('2018 Paris flood', 'en', createMockContext())
      .then(
        (value) => ({ value, error: undefined }),
        (error: unknown) => ({ value: undefined, error }),
      );
    await vi.runAllTimersAsync();
    const { value, error } = await outcome;

    expect(error).toBeUndefined();
    expect(value).toMatchObject({ title: 'Seine', redirect: { kind: 'unchecked' } });
    expect(Date.now() - startedAt).toBe(5_000);
    // The lookup's own attempt timeout ended it, not the 30 s request deadline or a caller signal.
    expect(lookupAbortReason).toMatchObject({
      name: 'TimeoutError',
      message: expect.stringContaining('timed out after 5000ms'),
    });
  });

  /**
   * The REST summary's `content_urls` page beside the `fullurl` MediaWiki reports
   * (`prop=info&inprop=url`, captured live) for the same title. REST encodes the title with
   * `encodeURIComponent`, so the two differ wherever `/ , : @ '` appear.
   */
  const SUMMARY_URLS = [
    ['en', 'AC/DC', 'https://en.wikipedia.org/wiki/AC%2FDC', 'https://en.wikipedia.org/wiki/AC/DC'],
    [
      'en',
      'Washington, D.C.',
      'https://en.wikipedia.org/wiki/Washington%2C_D.C.',
      'https://en.wikipedia.org/wiki/Washington,_D.C.',
    ],
    [
      'en',
      "Ender's Game",
      "https://en.wikipedia.org/wiki/Ender's_Game",
      'https://en.wikipedia.org/wiki/Ender%27s_Game',
    ],
    ['en', 'C++', 'https://en.wikipedia.org/wiki/C%2B%2B', 'https://en.wikipedia.org/wiki/C%2B%2B'],
    ['en', '100%', 'https://en.wikipedia.org/wiki/100%25', 'https://en.wikipedia.org/wiki/100%25'],
    ['en', 'AT&T', 'https://en.wikipedia.org/wiki/AT%26T', 'https://en.wikipedia.org/wiki/AT%26T'],
    [
      'en',
      '"Weird Al" Yankovic',
      'https://en.wikipedia.org/wiki/%22Weird_Al%22_Yankovic',
      'https://en.wikipedia.org/wiki/%22Weird_Al%22_Yankovic',
    ],
    [
      'en',
      'São Paulo',
      'https://en.wikipedia.org/wiki/S%C3%A3o_Paulo',
      'https://en.wikipedia.org/wiki/S%C3%A3o_Paulo',
    ],
    [
      'fr',
      "L'Étranger",
      "https://fr.wikipedia.org/wiki/L'%C3%89tranger",
      'https://fr.wikipedia.org/wiki/L%27%C3%89tranger',
    ],
  ] as const;

  it.each(SUMMARY_URLS)('cites %s %s at its fullurl', async (language, title, restUrl, fullurl) => {
    const svc = getWikipediaService();
    vi.spyOn(svc, 'restGet').mockResolvedValue({
      type: 'standard',
      title,
      extract: 'Text.',
      content_urls: { desktop: { page: restUrl } },
    });
    const result = await svc.getSummary(title, language, createMockContext());
    expect(result.url).toBe(fullurl);
  });

  it('keeps the upstream URL under a single-instance override', async () => {
    const svc = initService('https://mirror.example.org/');
    vi.spyOn(svc, 'restGet').mockResolvedValue({
      type: 'standard',
      title: 'AC/DC',
      extract: 'Text.',
      content_urls: { desktop: { page: 'https://mirror.example.org/wiki/AC%2FDC' } },
    });
    const result = await svc.getSummary('AC/DC', 'en', createMockContext());
    expect(result.url).toBe('https://mirror.example.org/wiki/AC%2FDC');
  });
});

describe('htmlSectionToPlainText — visible MathML and unbalanced scripts (issues #48, #53)', () => {
  it('renders a visible formula once, as the TeX its alttext carries, even past a literal >', () => {
    const html =
      '<p>For <math class="mathjax_ignore" alttext="{\\displaystyle (\\forall \\varepsilon >0)\\,(0&lt;|x-p|)}"><semantics><mrow><mi>ε</mi><mo>&gt;</mo></mrow><annotation encoding="application/x-tex">{\\displaystyle (\\forall \\varepsilon >0)}</annotation></semantics></math>, done.</p>';
    expect(htmlSectionToPlainText(html)).toBe(
      'For {\\displaystyle (\\forall \\varepsilon >0)\\,(0<|x-p|)}, done.',
    );
  });

  it('still renders a section-read formula once, from the fallback image, with its hidden twin dropped', () => {
    const html =
      '<p>Here <span class="mwe-math-element"><span class="mwe-math-mathml-inline mwe-math-mathml-a11y" style="display: none;"><math alttext="{\\displaystyle H>0}"><mi>H</mi></math></span><img src="s" class="mwe-math-fallback-image-inline" alt="{\\displaystyle H&gt;0}"></span> holds.</p>';
    expect(htmlSectionToPlainText(html)).toBe('Here {\\displaystyle H>0} holds.');
  });

  it('does not let an unclosed superscript reach across a heading to a later one', () => {
    const html = '<p>About 10<sup>8 km away.</p>\n<h2>Orbit</h2>\n<p>Speed c<sup>2</sup>.</p>';
    expect(htmlSectionToPlainText(html)).toBe('About 108 km away.\n\n== Orbit ==\n\nSpeed c².');
  });
});

// ---------------------------------------------------------------------------
// Issue #55 — transient Action API error envelopes on HTTP 200
// ---------------------------------------------------------------------------

/** One upstream reply, built fresh per request so a body is never read twice. */
type Reply = () => Response;

/** An Action API error envelope on HTTP 200, the shape every refusal arrives in. */
const envelope =
  (code: string, info = `${code} from upstream.`, headers?: Record<string, string>): Reply =>
  () =>
    Response.json({ error: { code, info } }, headers ? { headers } : undefined);

const okReply =
  (body: unknown): Reply =>
  () =>
    Response.json(body);

/**
 * Install a strict fetch fake at the network seam, below `apiGet`, so `withRetry` and the envelope
 * classification both run. Requests `match` selects are answered with `replies` in order, the last
 * one repeating; any other Action API request (the search description lookup) gets an empty page.
 */
function stubUpstream(match: (url: URL) => boolean, ...replies: Reply[]) {
  let next = 0;
  const http = createFetchMock([
    {
      match: (request) => match(new URL(request.url)),
      respond: () => (replies[Math.min(next++, replies.length - 1)] as Reply)(),
    },
    {
      match: (request) => new URL(request.url).pathname === '/w/api.php',
      respond: () => Response.json({ query: { pages: [] } }),
    },
  ]);
  http.install();
  onTestFinished(() => {
    http.restore();
  });
  return {
    http,
    /** Requests `match` selected — the upstream call count under test. */
    calls: () => http.calls.filter((call) => match(new URL(call.request.url))).length,
  };
}

const anyActionRequest = (url: URL) => url.pathname === '/w/api.php';
const searchRequest = (url: URL) => url.searchParams.get('list') === 'search';

/** Fake the clock for one test, so a retry ladder runs without sleeping through its backoff. */
function useFakeClock(): void {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
}

/** Drive `promise` to completion on the fake clock, capturing its outcome without a rejection. */
async function settle<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  const outcome = promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await vi.runAllTimersAsync();
  return await outcome;
}

describe('WikipediaService — contract envelopes stay single-request (issue #55, characterization)', () => {
  beforeEach(() => {
    initService();
    useFakeClock();
  });

  it('keeps an unknown refusal as a single-attempt service failure', async () => {
    const { calls } = stubUpstream(
      searchRequest,
      envelope('unrecognized-refusal', 'Unknown refusal.'),
    );
    const { error } = await settle(
      getWikipediaService().search('river intitle:/river/', 3, 'en', createMockContext()),
    );
    expect(calls()).toBe(1);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'Wikipedia API error: Unknown refusal.',
    });
  });

  it('missingtitle: one request, NotFound', async () => {
    const svc = getWikipediaService();
    // The parse alone: its page-property lookup is a separate request with its own failure mode.
    const { calls } = stubUpstream(
      (url) => url.searchParams.get('action') === 'parse',
      envelope('missingtitle'),
    );

    const { error } = await settle(
      svc.getArticleSection('Nonexistent', 1, 'en', createMockContext()),
    );

    expect(calls()).toBe(1);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringContaining('No Wikipedia article found for "Nonexistent"'),
    });
  });

  it('nosuchsection: one request, ValidationError naming the index', async () => {
    const svc = getWikipediaService();
    const { calls } = stubUpstream(
      (url) => url.searchParams.get('action') === 'parse',
      envelope('nosuchsection'),
    );

    const { error } = await settle(svc.getArticleSection('Python', 99, 'en', createMockContext()));

    expect(calls()).toBe(1);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringContaining('Section index 99 does not exist'),
      data: { reason: 'invalid_section', title: 'Python', sectionIndex: 99 },
    });
  });

  it.each([
    ['river insource:/[/', 'cirrussearch-regex-syntax-error'],
    ['insource:/a{99999}/', 'cirrussearch-regex-too-complex-error'],
    ['river intitle:/[/', 'cirrussearch-regex-syntax-error'],
    ['intitle:/a{99999}/', 'cirrussearch-regex-too-complex-error'],
  ])('classifies the regex refusal for %s without retrying', async (query, upstreamCode) => {
    const { calls } = stubUpstream(searchRequest, envelope(upstreamCode!, 'Regex refused.'));
    const { error } = await settle(
      getWikipediaService().search(query!, 3, 'en', createMockContext()),
    );
    expect(calls()).toBe(1);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'invalid_query',
        upstreamCode,
        recovery: { hint: expect.stringContaining('regex') },
      },
    });
  });

  it.each([
    {
      label: 'cirrussearch-query-too-long (#140)',
      query: 'a'.repeat(340),
      upstreamCode: 'cirrussearch-query-too-long',
      info: 'Search request is longer than the maximum allowed length. (Actual: 340; allowed: 300)',
      hint: 'Shorten the query to 300 characters or fewer.',
    },
    {
      label: 'cirrussearch-query-too-long-with-exemptions (#140)',
      query: `incategory:"History of Seattle" ${'a'.repeat(320)}`,
      upstreamCode: 'cirrussearch-query-too-long-with-exemptions',
      info: 'Search request is longer than the maximum allowed length. (Actual: 352, allowed: 300, not counting incategory)',
      hint: 'Shorten the query to 300 characters or fewer.',
    },
    {
      label: 'cirrussearch-query-too-complex-error',
      query: 'a* b* c* d* e* f* g* h*',
      upstreamCode: 'cirrussearch-query-too-complex-error',
      info: 'Your search query is too complex. It may contain too many wildcard characters, which can generate more conditions than the server is able to process. Try simplifying your query and search again.',
      hint: 'Simplify the query or reduce wildcard characters and try again.',
    },
  ])(
    'classifies $label as invalid_query without retrying',
    async ({ query, upstreamCode, info, hint }) => {
      const { calls } = stubUpstream(searchRequest, envelope(upstreamCode, info));
      const { error } = await settle(
        getWikipediaService().search(query, 3, 'en', createMockContext()),
      );
      expect(calls()).toBe(1);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        message: `Wikipedia API error (${upstreamCode}): ${info}`,
        data: {
          reason: 'invalid_query',
          upstreamCode,
          recovery: { hint },
        },
      });
    },
  );

  it('invalidtitle: one request, the invalid_title reason', async () => {
    const svc = getWikipediaService();
    const { calls } = stubUpstream(
      (url) => url.searchParams.get('action') === 'parse',
      envelope('invalidtitle', 'Bad title "A{b}".'),
    );

    const { error } = await settle(svc.getSections('A{b}', 'en', createMockContext()));

    expect(calls()).toBe(1);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_title' },
    });
  });

  it('cirrussearch-offset-too-large: one request, the offset_too_large reason', async () => {
    const svc = getWikipediaService();
    const { calls } = stubUpstream(searchRequest, envelope('cirrussearch-offset-too-large'));

    const { error } = await settle(
      svc.search('Python', 10, 'en', createMockContext(), SEARCH_RESULT_WINDOW),
    );

    expect(calls()).toBe(1);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'offset_too_large' },
    });
  });

  it('a code outside the transient set is not retried: one request, ServiceUnavailable', async () => {
    const svc = getWikipediaService();
    const { calls } = stubUpstream(
      searchRequest,
      envelope(
        'cirrussearch-backend-error',
        'We could not complete your search due to a temporary problem. Please try again later.',
      ),
    );

    const { error } = await settle(svc.search('Python', 10, 'en', createMockContext()));

    expect(calls()).toBe(1);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message:
        'Wikipedia API error: We could not complete your search due to a temporary problem. Please try again later.',
    });
  });

  it('the description lookup degrades on its one attempt when it meets a transient envelope', async () => {
    const svc = getWikipediaService();
    captureWarnings();
    const lookupRequest = (url: URL) => url.searchParams.has('pageids');
    const http = createFetchMock([
      {
        match: (request) => searchRequest(new URL(request.url)),
        respond: okReply({
          query: {
            searchinfo: { totalhits: 1 },
            search: [{ title: 'Python', pageid: 24, snippet: 'Snakes', wordcount: 10 }],
          },
        }),
      },
      {
        match: (request) => lookupRequest(new URL(request.url)),
        respond: envelope('cirrussearch-too-busy-error', 'Search is currently too busy.', {
          'retry-after': '1',
        }),
      },
    ]);
    http.install();
    onTestFinished(() => {
      http.restore();
    });

    const { value } = await settle(svc.search('Python', 10, 'en', createMockContext()));

    expect(http.calls.filter((call) => lookupRequest(new URL(call.request.url)))).toHaveLength(1);
    expect(value?.results.map((r) => r.pageid)).toEqual([24]);
    expect(value?.metaUnavailableCount).toBe(1);
  });
});

const TOO_BUSY = 'Search is currently too busy. Please try again later.';

const SEARCH_HIT = {
  query: {
    searchinfo: { totalhits: 1 },
    search: [{ title: 'Python', pageid: 24, snippet: 'Snakes', wordcount: 10 }],
  },
};

/** Capture `promise`'s outcome without driving the clock, for tests that step it by hand. */
function capture<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  return promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

describe('WikipediaService — transient envelopes are retried (issue #55)', () => {
  beforeEach(() => {
    initService();
    useFakeClock();
  });

  it.each([
    'ratelimited',
    'readonly',
    'cirrussearch-too-busy-error',
    'cirrussearch-regex-too-busy-error',
  ])('%s: retried, then the search succeeds', async (code) => {
    const svc = getWikipediaService();
    const { calls } = stubUpstream(searchRequest, envelope(code), okReply(SEARCH_HIT));

    const { value, error } = await settle(svc.search('Python', 10, 'en', createMockContext()));

    expect(error).toBeUndefined();
    expect(calls()).toBe(2);
    expect(value?.results.map((r) => r.title)).toEqual(['Python']);
    expect(value?.totalResults).toBe(1);
  });

  it('exhausts the default ladder: four requests, then the envelope as ServiceUnavailable', async () => {
    const svc = getWikipediaService();
    const { calls } = stubUpstream(
      searchRequest,
      envelope('cirrussearch-too-busy-error', TOO_BUSY),
    );

    const { error } = await settle(svc.search('the', 10, 'en', createMockContext(), 9990));

    expect(calls()).toBe(4);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: `Wikipedia API error: ${TOO_BUSY} (failed after 4 attempts)`,
      data: { retryAttempts: 4 },
    });
  });

  it('retries an empty result page into a normal empty success', async () => {
    const svc = getWikipediaService();
    const { calls } = stubUpstream(
      searchRequest,
      envelope('ratelimited'),
      okReply({ query: { searchinfo: { totalhits: 0 }, search: [] } }),
    );

    const { value } = await settle(svc.search('xyzzy', 10, 'en', createMockContext()));

    expect(calls()).toBe(2);
    expect(value).toMatchObject({ results: [], totalResults: 0, metaUnavailableCount: 0 });
  });

  const callers: Array<{
    name: string;
    success: unknown;
    run: (svc: WikipediaService) => Promise<unknown>;
    expected: Record<string, unknown>;
    /** The request under test, when the caller sends a side request beside it. */
    request?: (url: URL) => boolean;
  }> = [
    {
      name: 'getArticleFull',
      success: {
        parse: {
          pageid: 23862,
          title: 'Python',
          text: '<p>Python is a language.</p>',
          tocdata: { sections: [] },
          properties: {},
        },
      },
      run: (svc) => svc.getArticleFull('Python', 'en', createMockContext()),
      expected: { title: 'Python', content: 'Python is a language.' },
      request: (url) => url.searchParams.get('action') === 'parse',
    },
    {
      name: 'getArticleSection',
      success: { parse: { title: 'Python', pageid: 23862, revid: 5, text: '<p>Body.</p>' } },
      run: (svc) => svc.getArticleSection('Python', 0, 'en', createMockContext()),
      expected: { title: 'Python', content: 'Body.' },
      request: (url) => url.searchParams.get('action') === 'parse',
    },
    {
      name: 'getSections',
      success: {
        parse: {
          title: 'Python',
          pageid: 23862,
          tocdata: { sections: [{ hLevel: 2, line: 'History', number: '1', index: '1' }] },
        },
      },
      run: (svc) => svc.getSections('Python', 'en', createMockContext()),
      expected: { sections: [{ index: 1, number: '1', title: 'History', level: 2 }] },
      request: (url) => url.searchParams.get('action') === 'parse',
    },
    {
      name: 'getLanguages',
      success: {
        query: {
          pages: [
            {
              pageid: 23862,
              title: 'Python',
              langlinks: [
                { lang: 'fr', title: 'Python', url: 'https://fr.wikipedia.org/wiki/Python' },
              ],
            },
          ],
        },
      },
      run: (svc) => svc.getLanguages('Python', 'en', createMockContext()),
      expected: { languages: [expect.objectContaining({ languageCode: 'fr' })] },
    },
    {
      name: 'searchNearby',
      success: {
        query: {
          geosearch: [{ pageid: 9232, title: 'Eiffel Tower', lat: 48.858, lon: 2.294, dist: 12 }],
        },
      },
      run: (svc) => svc.searchNearby(48.858, 2.294, 1000, 10, 'en', createMockContext()),
      expected: { results: [expect.objectContaining({ title: 'Eiffel Tower' })] },
    },
  ];

  it.each(callers)('$name picks up the retry', async ({ success, run, expected, request }) => {
    const svc = getWikipediaService();
    const { calls } = stubUpstream(
      request ?? anyActionRequest,
      envelope('ratelimited'),
      okReply(success),
    );

    const { value, error } = await settle(run(svc));

    expect(error).toBeUndefined();
    expect(calls()).toBe(2);
    expect(value).toMatchObject(expected);
  });

  it('fetchEditionIndex picks up the retry within its one-retry budget', async () => {
    // The sitematrix fetch itself is under test, so it is not stubbed at the method seam here.
    initWikipediaService(mockConfig, mockStorage, TEST_USER_AGENT);
    const svc = getWikipediaService();
    const { calls } = stubUpstream(
      anyActionRequest,
      envelope('readonly'),
      okReply({
        sitematrix: {
          count: 1,
          '0': { code: 'en', site: [{ url: 'https://en.wikipedia.org', code: 'wiki' }] },
        },
      }),
    );

    const { value } = await settle(svc.fetchEditionIndex(createMockContext()));

    expect(calls()).toBe(2);
    expect(value?.hosts.en).toBe('https://en.wikipedia.org');
  });

  it('retries the nested full-article read behind the section-list fallback', async () => {
    const svc = getWikipediaService();
    const fullParseRequest = (url: URL) =>
      url.searchParams.get('prop') === 'text|revid|tocdata|properties';
    let fullParseCalls = 0;
    const http = createFetchMock([
      {
        match: (request) =>
          new URL(request.url).searchParams.get('prop') === 'tocdata|categories|properties|revid',
        respond: okReply({ parse: { title: 'Python', pageid: 1, tocdata: { sections: [] } } }),
      },
      {
        match: (request) => fullParseRequest(new URL(request.url)),
        respond: () =>
          fullParseCalls++ === 0
            ? envelope('ratelimited')()
            : Response.json({
                parse: {
                  pageid: 1,
                  title: 'Python',
                  text: '<p>Lead.</p><h2>History</h2><p>Past.</p>',
                  tocdata: { sections: [] },
                  properties: {},
                },
              }),
      },
    ]);
    http.install();
    onTestFinished(() => {
      http.restore();
    });

    const { value } = await settle(svc.getSections('Python', 'en', createMockContext()));

    expect(fullParseCalls).toBe(2);
    expect(value?.sections).toEqual([{ index: 1, number: '1', title: 'History', level: 2 }]);
  });

  it('waits the Retry-After the 200 response names instead of the exponential backoff', async () => {
    const svc = getWikipediaService();
    const { calls } = stubUpstream(
      searchRequest,
      envelope('cirrussearch-too-busy-error', TOO_BUSY, { 'retry-after': '3' }),
      okReply(SEARCH_HIT),
    );

    const outcome = capture(svc.search('Python', 10, 'en', createMockContext()));
    // Past the widest exponential first backoff (1,000 ms + 25% jitter), short of the header's 3 s.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls()).toBe(2);

    await vi.runAllTimersAsync();
    expect((await outcome).value?.results).toHaveLength(1);
  });

  it('fails fast, Retry-After intact, when the named wait exceeds the retry budget', async () => {
    const svc = getWikipediaService();
    const { calls } = stubUpstream(
      searchRequest,
      envelope('ratelimited', 'You have exceeded your rate limit.', { 'retry-after': '60' }),
      okReply(SEARCH_HIT),
    );

    const { error } = await settle(svc.search('Python', 10, 'en', createMockContext()));

    expect(calls()).toBe(1);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: 'Wikipedia API error: You have exceeded your rate limit.',
      data: { retryAfter: '60' },
    });
  });

  it('keeps honored Retry-After waits inside the 30 s request deadline', async () => {
    const svc = getWikipediaService();
    const { calls } = stubUpstream(
      searchRequest,
      envelope('cirrussearch-too-busy-error', TOO_BUSY, { 'retry-after': '20' }),
    );
    const startedAt = Date.now();

    const { error } = await settle(svc.search('Python', 10, 'en', createMockContext()));

    // 0 s, then 20 s; a second 20 s wait would end past the 30 s deadline, so the ladder stops.
    expect(calls()).toBe(2);
    expect(Date.now() - startedAt).toBeLessThanOrEqual(30_000);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
      message: `Wikipedia API error: ${TOO_BUSY}`,
      data: { retryAfter: '20' },
    });
  });

  it('bounds a stalled upstream at the 30 s request deadline', async () => {
    const svc = getWikipediaService();
    let requests = 0;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      requests++;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
    const startedAt = Date.now();

    const { error } = await settle(svc.search('Python', 10, 'en', createMockContext()));

    expect(Date.now() - startedAt).toBeLessThanOrEqual(30_000);
    expect(requests).toBe(2);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', deadlineMs: 30_000 },
    });
  });

  it('stops the ladder when the caller cancels during a backoff', async () => {
    const svc = getWikipediaService();
    const controller = new AbortController();
    const { calls } = stubUpstream(
      searchRequest,
      envelope('cirrussearch-too-busy-error', TOO_BUSY),
      okReply(SEARCH_HIT),
    );

    const outcome = capture(
      svc.search('Python', 10, 'en', createMockContext({ signal: controller.signal })),
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(calls()).toBe(1);
    controller.abort();
    await vi.runAllTimersAsync();

    expect(calls()).toBe(1);
    expect((await outcome).error).toMatchObject({ name: 'AbortError' });
  });
});

/** The same-table sibling labels must pair only with the leaf in their own row. */
const TREE =
  '<table class="clade"><tr><td class="clade-label">Family</td><td class="clade-leaf"><table class="clade"><tr><td class="clade-label">Rosoideae</td><td class="clade-leaf"><table class="clade"><tr><td class="clade-label"></td><td class="clade-leaf">Roseae</td></tr><tr><td class="clade-label"></td><td class="clade-leaf">Rubeae</td></tr></table></td></tr><tr><td class="clade-slabel"></td></tr><tr><td class="clade-label">Dryadoideae</td><td class="clade-leaf">Dryadeae</td></tr></table></td></tr><tr><td class="clade-label"></td><td class="clade-leaf">outgroup</td></tr></table>';
const RENDERED_TREE =
  '```\n- Family\n  - Rosoideae\n    - Roseae\n    - Rubeae\n  - Dryadoideae\n    - Dryadeae\n- outgroup\n```';

describe('rendering compatibility characterization', () => {
  it('keeps nested cell tables flat and excluded furniture invisible', () => {
    expect(
      htmlSectionToPlainText(
        '<p>Before.</p><table class="wikitable"><tr><th>H</th></tr><tr><td>A<table><tr><td>B</td></tr></table>C</td></tr></table><table class="navbox"><tr><td>hidden</td></tr></table><div class="barbox"><table><tr><td>chart</td></tr></table></div><p>After.</p>',
      ),
    ).toBe('Before.\n\n| H |\n| --- |\n| A; B; C |\n\nAfter.');
  });

  it('retains once-decoded TOC entities and conservative redirect indices', () => {
    expect(tocLineToPlainText(' <span>A&nbsp; B</span> &amp;lt;ref&amp;gt; ')).toBe(
      'A B &lt;ref&gt;',
    );
    expect(
      redirectInfo([{ from: 'Alias', tofragment: 'Missing' }], { tocdata: { sections: [] } }),
    ).toEqual({ redirected_from: 'Alias', redirect_section: 'Missing' });
  });
});

describe('clade row pairing (#68)', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('keeps sibling ancestry and terminal order through nested forks', () => {
    expect(htmlSectionToPlainText(TREE)).toBe(RENDERED_TREE);
    expect(
      htmlSectionToPlainText(
        `<table class="clade"><tr><td class="clade-label"></td><td class="clade-leaf">${TREE}</td></tr></table>`,
      ),
    ).toBe(
      '```\n-\n  - Family\n    - Rosoideae\n      - Roseae\n      - Rubeae\n    - Dryadoideae\n      - Dryadeae\n  - outgroup\n```',
    );
  });

  it.each([
    '<table class="clade"></table>',
    '<table class="clade"><tr><td class="clade-label">unpaired</td></tr></table>',
    '<table class="clade"><tr><td class="clade-label"></td><td class="clade-leaf"></td></tr></table>',
    '<table class="clade"><tr><td class="clade-label">A</td><td class="clade-leaf">B',
    '<table class="clade"><tr><td class="clade-label">A</td><td class="clade-leaf"><table><tr><td>B</td></tr></table></td></tr></table>',
  ])('marks unparseable trees: %s', (html) => {
    expect(htmlSectionToPlainText(html)).toBe('[table omitted: unparseable clade]');
  });

  it('normalizes inline scripts, formulas, entities and sizes a safe fence', () => {
    expect(
      htmlSectionToPlainText(
        '<table class="clade"><tr><td class="clade-label">CO<sub>2</sub></td><td class="clade-leaf"><math alttext="x^{2}"><mi>x</mi></math> &amp;lt; ```</td></tr></table>',
      ),
    ).toBe('````\n- CO₂\n  - x^{2} &lt; ```\n````');
  });
});

describe('shared scientific heading normalization (#71)', () => {
  beforeEach(() => vi.restoreAllMocks());

  it.each([
    (size: number) => '<sup'.repeat(Math.ceil(size / 4)),
    (size: number) => '<sup>'.repeat(Math.ceil(size / 5)),
    (size: number) => `${'x'.repeat(size)}\n`,
    (size: number) => 'x\n'.repeat(Math.ceil(size / 2)),
    (size: number) =>
      `<table class="clade"><tr><td class="clade-label"></td><td class="clade-leaf">${'<table class="clade">'.repeat(Math.ceil(size / 21))}`,
  ])('keeps normalization work bounded across input sizes', (input) => {
    const samples: number[] = [];
    for (const size of [1250, 2500, 5000, 10000, 20000, 40000, 80000]) {
      const html = input(size);
      tocLineToPlainText(html);
      let fastestMs = Infinity;
      for (let run = 0; run < 5; run++) {
        const started = process.threadCpuUsage();
        tocLineToPlainText(html);
        const cpu = process.threadCpuUsage(started);
        fastestMs = Math.min(fastestMs, (cpu.user + cpu.system) / 1000);
      }
      expect(fastestMs).toBeLessThan(2000);
      samples.push(fastestMs);
    }
    expect((samples.at(-1) as number) / Math.max(samples[0] as number, 0.01)).toBeLessThanOrEqual(
      256,
    );
  });

  it.each([
    ['CO<sub>2</sub> fertilization effect', 'CO₂ fertilization effect'],
    ['x<sup>n</sup> N<sub>A</sub> 19<sup>th</sup>', 'xⁿ N_A 19^(th)'],
    ['x<sup>a<sub>i</sub></sup>', 'x^(a_i)'],
    ['<abbr>XIX<sup>e</sup></abbr> <abbr>1<sup>er</sup></abbr>', 'XIXe 1er'],
    ['<span> A&nbsp; <b>B</b> </span> &amp;lt;ref&amp;gt;', 'A B &lt;ref&gt;'],
    ['<math alttext="x^{2}"><mi>x</mi></math>', 'x^{2}'],
    [
      '<span style="display:none"><math alttext="x"><mi>x</mi></math></span><img class="mwe-math-fallback-image-inline" alt="x &amp; y">',
      'x & y',
    ],
  ])('agrees with article headings for %s', (html, expected) => {
    expect(tocLineToPlainText(html)).toBe(expected);
    expect(htmlSectionToPlainText(`<h2>${html}</h2>`)).toBe(`== ${expected} ==`);
  });
});

/**
 * MediaWiki passes an editor's `data-*` attributes through to parser HTML, and `\b` matches after a
 * hyphen, so an attribute rule must not read `data-x-class` as `class` or `data-x-style` as `style`.
 * Each case puts the lookalike beside or before the real attribute, or in place of it.
 */
describe('htmlSectionToPlainText — attribute names read whole, never after a hyphen', () => {
  it.each([
    [
      'HIDDEN_BY_STYLE',
      '<p>Keep <span data-x-style="display:none">this</span> text.</p>',
      'Keep this text.',
    ],
    [
      'NOT_CONTENT',
      '<div role="navigation" data-x-class="metadata">Nav prose.</div>',
      'Nav prose.',
    ],
    [
      'FURNITURE_BOX',
      '<div class="metadata" data-x-class="side-box">Pointer prose.</div>',
      'Pointer prose.',
    ],
    [
      'NAVIGATION_ROLE',
      '<div class="metadata" data-x-role="navigation">Nav prose.</div>',
      'Nav prose.',
    ],
    [
      'PRESENTATION_ROLE',
      '<p>Before.</p><table data-x-role="presentation"><tr><td>Chart cell</td></tr></table>',
      'Before.\n\n| Chart cell |\n| --- |',
    ],
    [
      'ICON_WIDTH_HEIGHT',
      '<p>See <img data-x-width="13" data-x-height="13" width="100" height="100" alt="Large"> and <img data-x-width="100" width="13" data-x-height="100" height="13" alt="Icon">.</p>',
      'See and (Icon).',
    ],
    [
      'CLASS_ATTRIBUTE',
      '<table data-x-class="infobox" class="wikitable"><tr><th>H</th></tr><tr><td>v</td></tr></table>',
      '| H |\n| --- |\n| v |',
    ],
    ['hasClass', '<p>10<sup data-x-class="reference" class="x">2</sup> m</p>', '10² m'],
    [
      'MATH_FALLBACK_IMAGE',
      '<p>See <img data-x-class="mwe-math-fallback-image-inline" class="photo" alt="caption"> here.</p>',
      'See here.',
    ],
    [
      'ALT_ATTRIBUTE',
      '<p>Let <img class="mwe-math-fallback-image-inline" data-x-alt="wrong" alt="{\\displaystyle x}"> be.</p>',
      'Let {\\displaystyle x} be.',
    ],
    [
      'ALTTEXT_ATTRIBUTE',
      '<p>Let <math data-x-alttext="wrong" alttext="y^{2}"><mi>y</mi></math> be.</p>',
      'Let y^{2} be.',
    ],
    [
      'colspan',
      '<table class="wikitable"><tr><th>A</th><th>B</th></tr><tr><td data-x-colspan="2">a</td><td>b</td></tr></table>',
      '| A | B |\n| --- | --- |\n| a | b |',
    ],
    [
      'rowspan',
      '<table class="wikitable"><tr><th>A</th><th>B</th></tr><tr><td data-x-rowspan="2">a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>',
      '| A | B |\n| --- | --- |\n| a | b |\n| c | d |',
    ],
  ])('%s ignores a data- attribute ending in its name', (_rule, html, expected) => {
    expect(htmlSectionToPlainText(html)).toBe(expected);
  });
});

/** A footnote list entry as legacy parser HTML writes it: escaped id, backlink, reference text. */
const footnote = (id: string, body: string) =>
  `<li id="${id.replaceAll('_', '&#95;')}"><span class="mw-cite-backlink"><b><a href="#cite_ref-${id}">^</a></b></span> <span class="reference-text">${body}</span></li>`;
const marker = (id: string, label: string) =>
  `<sup id="cite_ref-${id}" class="reference"><a href="#${id}"><span class="cite-bracket">&#91;</span>${label}<span class="cite-bracket">&#93;</span></a></sup>`;

describe('extractReferences — footnote shapes (#72)', () => {
  it('reads ids, groups, and labels across lists in document order', () => {
    const html = `<p>Claim.${marker('cite_note-a_1-1', 'a')} Other.${marker('cite_note-2', '1')}</p><ol class="references" data-mw-group="note&#95;group">${footnote('cite_note-a_1-1', 'A note.')}</ol><ol class="references">${footnote('cite_note-2', 'Main source.')}</ol>`;
    expect(extractReferences(html).references).toEqual([
      { id: 'cite_note-a_1-1', group: 'note_group', label: 'a', text: 'A note.' },
      { id: 'cite_note-2', label: '1', text: 'Main source.' },
    ]);
  });

  it('labels a footnote cited only inside another, and keeps that marker in the citing text', () => {
    const html = `<p>Claim.${marker('cite_note-1', 'a')}</p><ol class="references" data-mw-group="lower-alpha">${footnote('cite_note-1', `See both.${marker('cite_note-2', '1')}${marker('cite_note-3', '2')}`)}</ol><ol class="references">${footnote('cite_note-2', 'First.')}${footnote('cite_note-3', 'Second.')}</ol>`;
    const { references } = extractReferences(html);
    expect(references.map((entry) => [entry.id, entry.label, entry.text])).toEqual([
      ['cite_note-1', 'a', 'See both.[1][2]'],
      ['cite_note-2', '1', 'First.'],
      ['cite_note-3', '2', 'Second.'],
    ]);
  });

  it('trims the whitespace around a marker from its label', () => {
    const html = `<p>Claim.<sup id="cite_ref-1" class="reference">&#8202; <a href="#cite_note-1"><span class="cite-bracket">&#91;</span>7<span class="cite-bracket">&#93;</span></a>&#8202; </sup></p><ol class="references">${footnote('cite_note-1', 'Source.')}</ol>`;
    expect(extractReferences(html).references).toEqual([
      { id: 'cite_note-1', label: '7', text: 'Source.' },
    ]);
  });

  /**
   * `cite_note-TrumpMakesClaimsOfElectionFraud-294` and its first in-text marker from Joe Biden,
   * revision 1382315866, verbatim. Each `{{rp}}` page number (`sup.reference.nowrap`) is set off by
   * hair spaces, which the page shows as "[288]: 3–4 [289]".
   */
  const BIDEN_RP_FOOTNOTE =
    '<p>Claim.<sup id="cite&#95;ref-TrumpMakesClaimsOfElectionFraud&#95;294-0" class="reference"><a href="#cite_note-TrumpMakesClaimsOfElectionFraud-294"><span class="cite-bracket">&#91;</span>e<span class="cite-bracket">&#93;</span></a></sup></p><ol class="references" data-mw-group="lower-alpha"><li id="cite&#95;note-TrumpMakesClaimsOfElectionFraud-294"><span class="mw-cite-backlink"><b><a href="#cite_ref-TrumpMakesClaimsOfElectionFraud_294-0">^</a></b></span> <span class="reference-text">Attributed to multiple references:<sup id="cite&#95;ref-JackSmithReportVol1&#95;292-0" class="reference"><a href="#cite_note-JackSmithReportVol1-292"><span class="cite-bracket">&#91;</span>288<span class="cite-bracket">&#93;</span></a></sup><sup class="reference nowrap"><span title="Pages: 3–4">&#58;&#8202;3–4&#8202;</span></sup><sup id="cite&#95;ref-JanuarySixFinalReport&#95;293-0" class="reference"><a href="#cite_note-JanuarySixFinalReport-293"><span class="cite-bracket">&#91;</span>289<span class="cite-bracket">&#93;</span></a></sup><sup class="reference nowrap"><span title="Pages: 195–233">&#58;&#8202;195–233&#8202;</span></sup></span>\n</li></ol>';

  it('keeps the space that ends an {{rp}} page number before the next marker (Joe Biden)', () => {
    expect(extractReferences(BIDEN_RP_FOOTNOTE).references).toEqual([
      {
        id: 'cite_note-TrumpMakesClaimsOfElectionFraud-294',
        group: 'lower-alpha',
        label: 'e',
        text: 'Attributed to multiple references:[288]: 3–4 [289]: 195–233',
      },
    ]);
  });

  it('leaves the label out when no marker links to a footnote', () => {
    const html = `<ol class="references">${footnote('cite_note-orphan-1', 'Unused.')}</ol>`;
    expect(extractReferences(html).references).toEqual([
      { id: 'cite_note-orphan-1', text: 'Unused.' },
    ]);
  });

  // A reference list nested in a footnote is not a footnote list of its own: the renderer drops it
  // with every other `ol.references`, and its entries are not listed twice.
  it('treats a list inside a footnote as its text, not as more footnotes', () => {
    const html = `<ol class="references">${footnote('cite_note-1', 'Two sources:<ul><li>One.<ol><li>Page 2.</li></ol></li><li>Two.</li></ul>')}<li id="cite_note-2"><span class="reference-text">Next.<ol class="references"><li id="cite_note-inner">Nested.</li></ol></span></li></ol>`;
    expect(extractReferences(html).references.map((entry) => [entry.id, entry.text])).toEqual([
      ['cite_note-1', 'Two sources:\n\n- One.\n  1. Page 2.\n- Two.'],
      ['cite_note-2', 'Next.'],
    ]);
  });

  it('falls back to the whole entry when it has no reference-text span', () => {
    const html = '<ol class="references"><li id="cite_note-9">Bare <i>entry</i>.</li></ol>';
    expect(extractReferences(html).references).toEqual([
      { id: 'cite_note-9', text: 'Bare entry.' },
    ]);
  });

  it('keeps each external link once and verbatim, and reads DOIs from doi.org links', () => {
    const body = [
      '<a rel="nofollow" class="external text" href="https://example.org/a?x=1&amp;y=2">A</a>',
      '<a rel="nofollow" class="external text" href="https://web.archive.org/web/2020/https://example.org/a?x=1&amp;y=2">Archived</a>',
      '<a rel="nofollow" class="external text" href="https://example.org/a?x=1&amp;y=2">again</a>',
      '<a rel="nofollow" class="external text" href="https://doi.org/10.1017%2FCBO9781316412299">10.1017/CBO9781316412299</a>',
      '<a rel="nofollow" class="external text" href="https://dx.doi.org/10.4000/physio-geo.2181">x</a>',
      '<a rel="nofollow" class="external text" href="https://doi.org/10.1000/bad%E0%A4%A">bad</a>',
      '<a rel="nofollow" class="external text" href="https://doi.org/">root</a>',
      '<a rel="nofollow" class="external free" href="https://notdoi.org/10.1/x">x</a>',
      '<a href="/wiki/Digital_object_identifier" title="Digital object identifier">doi</a>',
      // The parser upgrades links to HSTS hosts and keeps the editor's URL in an earlier attribute.
      '<a rel="nofollow" class="external text" data-mw-original-href="http://www.pewglobal.org/2016/x/" href="https://www.pewglobal.org/2016/x/">Pew</a>',
    ].join(' ');
    const [entry] = extractReferences(
      `<ol class="references">${footnote('cite_note-1', body)}</ol>`,
    ).references;
    expect(entry?.urls).toEqual([
      'https://example.org/a?x=1&y=2',
      'https://web.archive.org/web/2020/https://example.org/a?x=1&y=2',
      'https://doi.org/10.1017%2FCBO9781316412299',
      'https://dx.doi.org/10.4000/physio-geo.2181',
      'https://doi.org/10.1000/bad%E0%A4%A',
      'https://doi.org/',
      'https://notdoi.org/10.1/x',
      'https://www.pewglobal.org/2016/x/',
    ]);
    expect(entry?.dois).toEqual([
      '10.1017/CBO9781316412299',
      '10.4000/physio-geo.2181',
      '10.1000/bad%E0%A4%A',
    ]);
  });

  it('resolves short citations to the anchored full citations, once each', () => {
    const html = `<ol class="references">${footnote('cite_note-1', '<a href="#CITEREFSmith&#95;2000">Smith 2000</a>, p. 1; <a href="#CITEREFLost1999">Lost 1999</a>.')}${footnote('cite_note-2', '<a href="#CITEREFSmith_2000">Smith 2000</a>, p. 2.')}</ol><ul><li><cite id="CITEREFSmith&#95;2000" class="citation book cs1">Smith, J. (2000). <i>Title</i>. <a rel="nofollow" class="external text" href="https://doi.org/10.1%2Fx">doi</a>.</cite><span class="cs1-maint citation-comment">CS1 maint: extra text</span></li><li><cite id="CITEREFUnused" class="citation">Unused.</cite></li></ul>`;
    const { references, works } = extractReferences(html);
    expect(references.map((entry) => entry.work_ids)).toEqual([
      ['CITEREFSmith_2000', 'CITEREFLost1999'],
      ['CITEREFSmith_2000'],
    ]);
    expect([...works.values()]).toEqual([
      {
        id: 'CITEREFSmith_2000',
        text: 'Smith, J. (2000). Title. doi.',
        urls: ['https://doi.org/10.1%2Fx'],
        dois: ['10.1/x'],
      },
    ]);
  });

  it('drops hidden CS1 messages from footnote text and keeps visible ones (#75)', () => {
    const body =
      '<cite class="citation web cs1">"Title".</cite><span class="cs1-maint citation-comment"><code class="cs1-code">{{cite web}}</code>: CS1 maint: url-status (<a href="/wiki/Category:CS1_maint:_url-status">link</a>)</span><span class="cs1-visible-error citation-comment">Missing or empty |url=</span>';
    expect(
      extractReferences(`<ol class="references">${footnote('cite_note-1', body)}</ol>`)
        .references[0]?.text,
    ).toBe('"Title".Missing or empty |url=');
  });

  it('keeps reading to the end of the payload when the last list or entry is unclosed', () => {
    const html = `<p>${marker('cite_note-1', '1')}</p><ol class="references">${footnote('cite_note-1', 'Closed.')}<li id="cite_note-2"><span class="reference-text">Unclosed <b>text`;
    expect(extractReferences(html).references.map((entry) => [entry.id, entry.text])).toEqual([
      ['cite_note-1', 'Closed.'],
      ['cite_note-2', 'Unclosed'],
    ]);
  });

  it('finds no footnotes in an article without a reference list', () => {
    expect(extractReferences('<p>Prose only.</p><ul><li>Item</li></ul>')).toEqual({
      references: [],
      works: new Map(),
    });
  });
});

describe('WikipediaService.getReferences — one deadline across attempts (#72)', () => {
  beforeEach(() => {
    initService();
    useFakeClock();
  });

  const PARSE = {
    parse: {
      title: 'Seine',
      pageid: 1,
      revid: 5,
      text: `<p>${marker('cite_note-1', '1')}</p><ol class="references">${footnote('cite_note-1', 'Source.')}</ol>`,
    },
  };

  /** A fetch that answers after `delayMs`, or rejects when its signal aborts first. */
  function delayedFetch(delayMs: number) {
    let parseRequests = 0;
    let flaggedRequests = 0;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      expect(url.hostname).toBe('en.wikipedia.org');
      if (url.searchParams.get('action') === 'parse') parseRequests++;
      else if (url.searchParams.get('prop') === 'flagged') flaggedRequests++;
      return new Promise<Response>((resolve, reject) => {
        // An infinite delay never answers: setTimeout would clamp it to 1 ms.
        const timer = Number.isFinite(delayMs)
          ? setTimeout(() => resolve(Response.json(PARSE)), delayMs)
          : undefined;
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            reject(init.signal?.reason);
          },
          { once: true },
        );
      });
    });
    onTestFinished(() => {
      spy.mockRestore();
    });
    return { parse: () => parseRequests, flagged: () => flaggedRequests };
  }

  it('lets one slow full-page parse finish past the default 15 s attempt timeout', async () => {
    const requests = delayedFetch(20_000);
    const startedAt = Date.now();
    const { value, error } = await settle(
      getWikipediaService().getReferences('Seine', 'en', createMockContext()),
    );
    expect(error).toBeUndefined();
    expect(value?.references).toEqual([{ id: 'cite_note-1', label: '1', text: 'Source.' }]);
    expect(requests.parse()).toBe(1);
    expect(requests.flagged()).toBe(1);
    expect(Date.now() - startedAt).toBe(20_000);
  });

  it('bounds a stalled parse at the 30 s request deadline, retry included', async () => {
    const requests = delayedFetch(Number.POSITIVE_INFINITY);
    const startedAt = Date.now();
    const { error } = await settle(
      getWikipediaService().getReferences('Seine', 'en', createMockContext()),
    );
    expect(Date.now() - startedAt).toBeLessThanOrEqual(30_000);
    expect(requests.parse()).toBe(2);
    expect(requests.flagged()).toBe(1);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.Timeout,
      data: { reason: 'retry_deadline_exceeded', deadlineMs: 30_000 },
    });
  });

  it('rethrows the caller’s cancellation mid-parse without retrying', async () => {
    const requests = delayedFetch(Number.POSITIVE_INFINITY);
    const controller = new AbortController();
    const outcome = capture(
      getWikipediaService().getReferences(
        'Seine',
        'en',
        createMockContext({ signal: controller.signal }),
      ),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    controller.abort();
    await vi.runAllTimersAsync();
    expect(requests.parse()).toBe(1);
    expect(requests.flagged()).toBe(1);
    expect((await outcome).error).toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
      message: expect.stringContaining('was aborted'),
    });
  });
});

describe('extractReferences — work stays linear in the payload (#72)', () => {
  beforeEach(() => vi.restoreAllMocks());

  /** Fastest of five runs, in milliseconds of this thread's CPU time. */
  function cpuMs(html: string): number {
    extractReferences(html);
    let fastest = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 5; run++) {
      const started = process.threadCpuUsage();
      extractReferences(html);
      const used = process.threadCpuUsage(started);
      fastest = Math.min(fastest, (used.user + used.system) / 1000);
    }
    return fastest;
  }

  /** `size` characters of `unit` repeated, so every shape grows by the same count. */
  const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));
  const inEntry = (inner: string) =>
    `<ol class="references"><li id="cite_note-1"><span class="reference-text">${inner}</span></li></ol>`;

  /**
   * Grow `shape` by doubling across a 64× span and bound each size before running the next, so a
   * quadratic regression fails at the first oversized step instead of hanging on the largest. The
   * full-span ratio stays under 256: linear work grows 64×, quadratic 4096×.
   */
  function expectLinear(shape: (size: number) => string, from: number): void {
    const samples: number[] = [];
    for (let size = from; size <= from * 64; size *= 2) {
      const ms = cpuMs(shape(size));
      expect(ms).toBeLessThan(1_000);
      samples.push(ms);
    }
    expect((samples.at(-1) as number) / Math.max(samples[0] as number, 0.05)).toBeLessThan(256);
  }

  // Shapes that reach a regex scan start at 1,250 characters, so their 64× span ends at 80,000,
  // below the size where Bun's regex engine changes mode. The digit run carries 5,000 → 320,000.
  it.each([
    ['one long line ending in a break', (n: number) => `${fill('§1 x', n)}\ny`],
    ['breaks throughout', (n: number) => fill('  \r\n', n)],
    ['a long line inside a footnote', (n: number) => inEntry(`${fill('§1 x', n)}\ny`)],
    ['breaks throughout a footnote', (n: number) => inEntry(fill('  \r\n', n))],
    ['repeated list openers, never closed', (n: number) => fill('<ol class="references">', n)],
    [
      'repeated entry openers in an open list',
      (n: number) => `<ol class="references">${fill('<li id="cite_note-1">', n)}`,
    ],
    ['repeated marker openers, never closed', (n: number) => fill('<sup class="reference">', n)],
    [
      'repeated marker prefixes',
      (n: number) => `${fill('<sup class="reference"><a href="#cite_note-', n)}>`,
    ],
    [
      'repeated work anchors, never closed',
      (n: number) =>
        `${inEntry(fill('<a href="#CITEREFa">a</a>', n / 2))}${fill('<cite id="CITEREFa">', n / 2)}`,
    ],
    ['nested openers', (n: number) => `${fill('<a', n / 2)}${fill('>', n / 2)}`],
    ['nested list openers', (n: number) => `${fill('<ol', n / 2)}${fill('>', n / 2)}`],
    [
      'repeated external links in a footnote',
      (n: number) => inEntry(fill('<a class="external" href="https://doi.org/10.1%2F', n)),
    ],
    // The renderer's attribute rules, reached through the footnote text it renders.
    ['image tags in a footnote', (n: number) => inEntry(`${fill('<img ', n)}>`)],
    [
      'formula images in a footnote',
      (n: number) => inEntry(`${fill('<img class="mwe-math-fallback-image-', n)}>`),
    ],
    ['formulas in a footnote', (n: number) => inEntry(`${fill('<math alttext="x', n)}>`)],
    [
      'one open tag of attributes ending in a rule’s name',
      (n: number) =>
        inEntry(
          `<span${fill(' data-x-class="metadata side-box" data-x-style="display:none" data-x-role="navigation" data-x-alt="a"', n)} class="x">t</span>`,
        ),
    ],
    [
      'one open tag of attribute names without values',
      (n: number) => inEntry(`<div${fill(' class style role alt alttext', n)}>t</div>`),
    ],
    [
      'one class value of near-miss tokens',
      (n: number) => inEntry(`<div class="${fill('metadatax side-boxy referencex ', n)}">t</div>`),
    ],
    [
      'one style value of near-misses',
      (n: number) => inEntry(`<span style="${fill('display: displa ', n)}">t</span>`),
    ],
    [
      'one table cell of span lookalikes',
      (n: number) =>
        inEntry(
          `<table class="wikitable"><tr><td${fill(' data-x-colspan="2" rowspan', n)}>a</td></tr></table>`,
        ),
    ],
  ])('stays linear on %s', (_name, shape) => {
    expectLinear(shape, 1_250);
  });

  it('stays linear on a long digit run inside a footnote, 5,000 to 320,000 characters', () => {
    expectLinear((n) => inEntry(fill('1', n)), 5_000);
  });
});

describe('unclassed tables (#115) and icon alt text (#116) — characterization', () => {
  it('keeps French bandeau-container metadata hatnotes, math fallback images, and integral glyphs', () => {
    expect(
      htmlSectionToPlainText(
        '<div class="bandeau-container bandeau-section metadata bandeau-niveau-information">Article détaillé : Paris.</div>',
      ),
    ).toBe('Article détaillé : Paris.');
    expect(
      htmlSectionToPlainText(
        '<p>Formula <img class="mwe-math-fallback-image-inline" width="13" height="13" alt="x^2"> and <img class="mw-file-element" width="13" height="13" alt="\\oiint">.</p>',
      ),
    ).toBe('Formula x^2 and ∯.');
  });

  it('keeps headings, TOC lines, and pre blocks free of image alt text', () => {
    const heading = '<img width="13" height="13" alt="Yes"> Overview';
    expect(tocLineToPlainText(heading)).toBe('Overview');
    expect(htmlSectionToPlainText(`<h2>${heading}</h2>`)).toBe('== Overview ==');
    expect(htmlSectionToPlainText('<pre><img width="13" height="13" alt="Yes">code()</pre>')).toBe(
      '```\ncode()\n```',
    );
  });

  it('drops images above 30px or without explicit integer width and height', () => {
    expect(
      htmlSectionToPlainText(
        '<p>A <img width="31" height="13" alt="TooWide"> <img width="13" height="31" alt="TooTall"> <img width="0" height="13" alt="Zero"> <img width="13px" height="13" alt="Px"> <img width="13.5" height="13" alt="Float"> <img width="-5" height="13" alt="Neg"> <img width="13" alt="NoH"> <img data-x-width="13" data-x-height="13" alt="DataOnly"> <img title="width=13 height=13" alt="InTitle"> B</p>',
      ),
    ).toBe('A B');
  });
});

describe('unclassed tables (#115)', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('renders leaf unclassed and custom-classed tables as pipe rows with rowspan/colspan', () => {
    const fevent =
      '<table class="fevent"><tr><th>Spain</th><th>1–0 (a.e.t.)</th><th>Argentina</th></tr><tr><td>Torres 106\'</td><td></td><td></td></tr></table>';
    expect(htmlSectionToPlainText(fevent)).toBe(
      "| Spain | 1–0 (a.e.t.) | Argentina |\n| --- | --- | --- |\n| Torres 106' |  |  |",
    );

    const draw =
      '<table><tr><th colspan="2">Semi-finals</th><th>Final</th></tr><tr><td rowspan="2">Alcaraz</td><td>6</td><td rowspan="2">Alcaraz</td></tr><tr><td>7</td></tr></table>';
    expect(htmlSectionToPlainText(draw)).toBe(
      '| Semi-finals | Semi-finals | Final |\n| --- | --- | --- |\n| Alcaraz | 6 | Alcaraz |\n| Alcaraz | 7 | Alcaraz |',
    );
  });

  it('adds nothing for an empty unclassed leaf table with no cell text or caption', () => {
    expect(
      htmlSectionToPlainText(
        '<p>Before.</p><table><tr><td></td><td>   </td></tr></table><p>After.</p>',
      ),
    ).toBe('Before.\n\nAfter.');
    expect(htmlSectionToPlainText('<table><tr><td></td></tr></table>')).toBe('');
  });

  it('treats an unclassed table containing a nested table as layout while still dropping nested furniture', () => {
    const html =
      '<table><tr><td><table><tr><th>Spain</th></tr><tr><td>Simón</td></tr></table></td><td><table><tr><th>Argentina</th></tr><tr><td>Martínez</td></tr></table></td><td><table class="navbox"><tr><td>Nav</td></tr></table><div class="barbox"><table><tr><td>Bar</td></tr></table></div></td></tr></table>';
    const text = htmlSectionToPlainText(html);
    expect(text).toBe('| Spain |\n| --- |\n| Simón |\n\n| Argentina |\n| --- |\n| Martínez |');
  });

  it('reads through an outer unclassed wrapper around a presentation table and inner leaf tables plus prose commentary', () => {
    const html =
      '<table align="right"><tr><td><table class="col-begin" role="presentation"><tr><td><table><tr><td>8</td><td>a8</td></tr></table></td><td><table><tr><td>1</td><td>h1</td></tr></table></td></tr></table>Position after 17.Nc4.</td></tr></table>';
    expect(htmlSectionToPlainText(html)).toBe(
      '| 8 | a8 |\n| --- | --- |\n\n| 1 | h1 |\n| --- | --- |\n\nPosition after 17.Nc4.',
    );
  });

  it('drops named navbox, sidebar, metadata table, and barbox furniture while preserving whole-token non-matches', () => {
    const dropped = [
      '<div class="navbox"><table><tr><td>A</td></tr></table></div>',
      '<div class="navbox-container"><table><tr><td>B</td></tr></table></div>',
      '<table class="navbox"><tr><td>C</td></tr></table>',
      '<table class="navbox-inner"><tr><td>D</td></tr></table>',
      '<table class="navbox-subgroup"><tr><td>E</td></tr></table>',
      '<table class="vertical-navbox"><tr><td>F</td></tr></table>',
      '<table class="sidebar"><tr><td>G</td></tr></table>',
      '<table class="metadata"><tr><td>H</td></tr></table>',
      '<div class="barbox"><table><tr><td>I</td></tr></table></div>',
    ].join('');
    expect(htmlSectionToPlainText(`<p>Keep.</p>${dropped}<p>End.</p>`)).toBe('Keep.\n\nEnd.');

    const kept =
      '<table class="my-navbox" data-x-class="metadata"><tr><td>Kept cell</td></tr></table><div class="barbox-extra" data-x-class="barbox">Kept div</div>';
    expect(htmlSectionToPlainText(kept)).toBe('| Kept cell |\n| --- |\n\nKept div');
  });

  it('keeps table_index stable and renders newly rendered tables and tables inside newly rendered layout wrappers whole without omission markers', async () => {
    const huge = 'x'.repeat(DATA_TABLE_MAX_BYTES + 100);
    const html =
      `<table class="us-census-pop"><tr><th>Year</th><th>Pop</th></tr><tr><td>1860</td><td>${huge}</td></tr></table>` +
      `<table><tr><td><table class="wikitable"><tr><th>NestedWiki</th></tr><tr><td>${huge}</td></tr></table><table role="presentation"><tr><td><table class="infobox"><tr><th>Box</th><td>${huge}</td></tr></table></td></tr></table></td></tr></table>` +
      '<table role="presentation"><tr><td><table class="wikitable"><tr><th>Indexed1</th></tr><tr><td>One</td></tr></table></td></tr></table>' +
      '<table class="wikitable"><tr><th>Indexed2</th></tr><tr><td>Two</td></tr></table>';

    const inline = htmlSectionToPlainText(html);
    expect(inline).not.toContain('[table omitted:');
    expect(inline).toContain(`| 1860 | ${huge} |`);
    expect(inline).toContain(`| ${huge} |`);
    expect(inline).toContain(`Box: ${huge}`);

    const svc = initService();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: { title: 'Seattle', revid: 99, text: html },
    });
    const ctx = createMockContext();
    const t1 = await svc.getArticleSection(
      'Seattle',
      9,
      'en',
      ctx,
      articleTableRead('Seattle', 'en', 9, 1, undefined, undefined, ctx),
    );
    expect(t1.content).toBe('| Indexed1 |\n| --- |\n| One |');
    expect(t1.tablePage?.table_count).toBe(2);

    const t2 = await svc.getArticleSection(
      'Seattle',
      9,
      'en',
      ctx,
      articleTableRead('Seattle', 'en', 9, 2, undefined, undefined, ctx),
    );
    expect(t2.content).toBe('| Indexed2 |\n| --- |\n| Two |');
  });
});

describe('icon alt text (#116) and wikidata-linkback fold-in', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('drops wikidata-linkback edit chrome while ignoring data-x-class and partial-token lookalikes', () => {
    expect(
      htmlSectionToPlainText(
        '<table class="infobox"><tr><th>Site</th><td>paris.fr <span class="noprint wikidata-linkback">Modifier <img alt="Voir et modifier les données sur Wikidata" width="10" height="10" /></span></td></tr></table>',
      ),
    ).toBe('Site: paris.fr');
    expect(
      htmlSectionToPlainText(
        '<p><span data-x-class="wikidata-linkback" class="wikidata-linkback-extra">Keep</span></p>',
      ),
    ).toBe('Keep');
  });

  it('drops edition-agnostic Wikidata statement-edit anchors while keeping item links and lookalikes', () => {
    const enInfobox =
      '<table class="infobox"><tr><th>Website</th><td><a href="https://seattle.gov">seattle.gov</a> <span class="mw-valign-text-top noprint" typeof="mw:File/Frameless"><a href="https://www.wikidata.org/wiki/Q5083#P856" title="Edit this at Wikidata"><img alt="Edit this at Wikidata" width="10" height="10" /></a></span></td></tr></table>';
    expect(htmlSectionToPlainText(enInfobox)).toBe('Website: seattle.gov');

    const enTableNoNoprint =
      '<table class="wikitable"><tr><th>Distro</th><th>Latest</th></tr><tr><td>Debian</td><td>13.8 <span class="mw-valign-text-top" typeof="mw:File/Frameless"><a href="https://www.wikidata.org/wiki/Q106601457?uselang=en#P348" title="Edit this on Wikidata"><img alt="Edit this on Wikidata" width="10" height="10" /></a></span></td></tr></table>';
    expect(htmlSectionToPlainText(enTableNoNoprint)).toBe(
      '| Distro | Latest |\n| --- | --- |\n| Debian | 13.8 |',
    );

    const nlInfobox =
      '<table class="infobox"><tr><th>Geboortedatum</th><td>14 maart 1879 <span class="mw-valign-text-top"><a href="https://www.wikidata.org/wiki/Q937?uselang=nl#P569" title="Bewerken op Wikidata"><img alt="Bewerken op Wikidata" width="10" height="10" /></a></span></td></tr></table>';
    expect(htmlSectionToPlainText(nlInfobox)).toBe('Geboortedatum: 14 maart 1879');

    // Ordinary Wikidata item/property links and non-href attribute lookalikes stay intact.
    expect(
      htmlSectionToPlainText(
        '<p><a href="https://www.wikidata.org/wiki/Q42">Douglas Adams</a> and <a href="https://www.wikidata.org/wiki/Property:P31">instance of</a> and <a data-href="https://www.wikidata.org/wiki/Q5083#P856" href="/wiki/Seattle">Seattle</a>.</p>',
      ),
    ).toBe('Douglas Adams and instance of and Seattle.');
  });

  it('drops French hatnote div.bandeau-icone decorative icon cells while keeping hatnote text and bandeau-icone-css', () => {
    const frHatnote =
      '<div class="bandeau-container metadata homonymie hatnote"><div class="bandeau-cell bandeau-icone"><span class="noviewer"><a href="/wiki/Aide:Homonymie"><img alt="Page d’aide sur l’homonymie" width="20" height="15" /></a></span></div><div class="bandeau-cell">Pour les articles homonymes, voir <a href="/wiki/Paris_(homonymie)">Paris</a>.</div></div>';
    expect(htmlSectionToPlainText(frHatnote)).toBe('Pour les articles homonymes, voir Paris.');

    const partialToken =
      '<div class="bandeau-container bandeau-section metadata"><div class="bandeau-cell bandeau-icone-css loupe">Article détaillé : <a href="/wiki/Plans_de_Paris">Plans de Paris</a>.</div></div>';
    expect(htmlSectionToPlainText(partialToken)).toBe('Article détaillé : Plans de Paris.');
  });

  it('renders a lone icon bare in cells, chess piece divs, lists, infoboxes, prose, and footnotes', () => {
    const table =
      '<table class="wikitable"><tr><th>Lang</th><th>Code</th><th>ICU</th><th>Google</th><th>MS</th></tr>' +
      '<tr><td>Abkhaz</td><td>ab</td><td><img width="13" height="13" alt="No"></td><td><span style="display:none">Y</span><img width="13" height="13" alt="Yes"><sup class="reference">[1]</sup></td><td><img width="176" height="176" alt="Bg"><img width="13" height="13" alt="No"></td></tr></table>';
    expect(htmlSectionToPlainText(table)).toBe(
      '| Lang | Code | ICU | Google | MS |\n| --- | --- | --- | --- | --- |\n| Abkhaz | ab | No | Yes | No |',
    );

    const chess =
      '<table><tr><td colspan="2" rowspan="2"><div class="chess-pieces"><img width="176" height="176" src="board.png"><div><img width="22" height="22" alt="b8 black rook"></div><div><img width="22" height="22" alt="c8 black bishop"></div></div></td></tr><tr></tr></table>';
    expect(htmlSectionToPlainText(chess)).toBe(
      '| b8 black rook; c8 black bishop |  |\n| --- | --- |\n| b8 black rook; c8 black bishop |  |',
    );

    expect(
      htmlSectionToPlainText(
        '<ul><li><img width="1" height="1" alt="Min"></li><li><img width="30" height="30" alt="Max"></li></ul>',
      ),
    ).toBe('- Min\n- Max');
    expect(
      htmlSectionToPlainText(
        '<table class="infobox"><tr><th>Status</th><td><img width="13" height="13" alt="Active"></td></tr></table>',
      ),
    ).toBe('Status: Active');
    expect(htmlSectionToPlainText('<p><img width="13" height="13" alt="Yes"></p>')).toBe('Yes');
  });

  it('wraps icons in parentheses beside other text or beside another icon, spacing cleanly', () => {
    const senate =
      '<table class="wikitable"><tr><th>Candidates</th></tr><tr><td><ul><li><span style="color:#0044C9">▌</span><span><img alt="Green tick" width="13" height="13" /></span><span style="display:none">Y</span> <b>Adam Schiff</b> (Democratic) 58.8%</li></ul></td></tr></table>';
    expect(htmlSectionToPlainText(senate)).toBe(
      '| Candidates |\n| --- |\n| ▌ (Green tick) Adam Schiff (Democratic) 58.8% |',
    );

    const cards =
      '<table><tr><td><img alt="Yellow card" width="10" height="13" />&#160;82\'&#160;<img alt="Yellow-red card" width="12" height="12" />&#160;90+3\'</td></tr></table>';
    expect(htmlSectionToPlainText(cards)).toBe(
      "| (Yellow card) 82' (Yellow-red card) 90+3' |\n| --- |",
    );

    expect(
      htmlSectionToPlainText(
        '<p>Foo<img alt="Yes" width="13" height="13">. (2023 <img alt="en diminution" width="11" height="11">) <img alt="A" width="13" height="13"><img alt="B" width="13" height="13"></p>',
      ),
    ).toBe('Foo (Yes). (2023 (en diminution)) (A) (B)');

    expect(
      htmlSectionToPlainText(
        '<table><tr><td><img alt="Yellow card" width="10" height="13"><img alt="Red card" width="10" height="13"></td></tr></table>',
      ),
    ).toBe('| (Yellow card) (Red card) |\n| --- |');
  });

  it('drops icons inside dropped ancestors, on hidden imgs, and when alt is empty or whitespace-only', () => {
    const html =
      '<p>Keep' +
      '<figure><img width="13" height="13" alt="Fig"></figure>' +
      '<span style="display:none"><img width="13" height="13" alt="Hidden"></span>' +
      '<img style="display:none" width="13" height="13" alt="SelfHidden">' +
      '<div class="infobox-caption"><img width="13" height="13" alt="Cap"></div>' +
      '<div class="navbox"><img width="13" height="13" alt="Nav"></div>' +
      '<sup class="reference"><img width="13" height="13" alt="Ref"></sup>' +
      '<img width="13" height="13" alt="">' +
      '<img width="13" height="13" alt="   ">' +
      '<img width="13" height="13" alt="&nbsp;">' +
      '<img width="13" height="13">' +
      '</p>';
    expect(htmlSectionToPlainText(html)).toBe('Keep');
  });

  it('decodes icon alt entities once without stripping tag-like text, and round-trips pipes and Markdown safely', () => {
    const html =
      '<table class="wikitable"><tr><th>Col</th></tr>' +
      '<tr><td><img width="13" height="13" alt="Drapeau de l&#39;Italie"></td></tr>' +
      '<tr><td><img width="13" height="13" alt="&amp;lt;tag&amp;gt; and &lt;b&gt;bold&lt;/b&gt;"></td></tr>' +
      '<tr><td><img width="13" height="13" alt="A | B *c*"></td></tr></table>' +
      '<p>Lead <img width="13" height="13" alt="&#xFFFF;0&#xFFFF;"> tail</p><pre>code</pre>';
    const plain = htmlSectionToPlainText(html);
    expect(plain).toBe(
      "| Col |\n| --- |\n| Drapeau de l'Italie |\n| &lt;tag&gt; and <b>bold</b> |\n| A \\| B *c* |\n\nLead (&#xFFFF;0&#xFFFF;) tail\n\n```\ncode\n```",
    );
    expect(plain).not.toMatch(/\uFFFF/);
    const md = escapeMarkdownOutsideBlocks(plain);
    expect(md).toContain('| A \\| B \\*c\\* |');
    expect(readBackText(escapeMarkdownOutsideBlocks('Lead (A *b* &lt;tag&gt;) tail'))).toBe(
      'Lead (A *b* &lt;tag&gt;) tail',
    );
  });

  it('renders footnote icons through extractReferences and pages icon-only rows through table_index', async () => {
    const refs = extractReferences(
      '<ol class="references"><li id="cite_note-1"><span class="reference-text"><img width="9" height="14" alt="Accès payant"> Le Monde.</span></li></ol>',
    );
    expect(refs.references[0]?.text).toBe('(Accès payant) Le Monde.');

    const svc = initService();
    const html =
      '<table class="wikitable"><tr><th>Lang</th><th>Yes/No</th></tr>' +
      '<tr><td><img width="13" height="13" alt="Yes"></td><td><img width="13" height="13" alt="No"></td></tr>' +
      '<tr><td>Abkhaz</td><td><img width="13" height="13" alt="Yes"></td></tr></table>';
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: { title: 'MT', revid: 55, text: html },
    });
    const ctx = createMockContext();
    const first = await svc.getArticleSection(
      'MT',
      2,
      'en',
      ctx,
      articleTableRead('MT', 'en', 2, 1, undefined, 2, ctx),
    );
    expect(first.content).toBe('| Lang | Yes/No |\n| --- | --- |\n| Yes | No |');
    expect(first.tablePage).toMatchObject({ table_rows: 3, rows_returned: 2, row_offset: 0 });
    const second = await svc.getArticleSection(
      'MT',
      2,
      'en',
      ctx,
      articleTableRead('MT', 'en', 2, 1, first.tablePage?.next_cursor, 2, ctx),
    );
    expect(second.content).toBe('| Lang | Yes/No |\n| --- | --- |\n| Abkhaz | Yes |');
    expect(second.tablePage?.next_cursor).toBeUndefined();
  });

  it('matches verbatim captured upstream HTML fixtures for #115, #116, and fr-seine footnotes', () => {
    const { cases } = JSON.parse(
      readFileSync(
        new URL('../../fixtures/tables/unclassed-and-icons.json', import.meta.url),
        'utf8',
      ),
    ) as { cases: Record<string, string> };

    expect(htmlSectionToPlainText(cases.wc2026_fevent as string)).toBe(
      "| Spain | 1–0 (a.e.t.) | Argentina |\n| --- | --- | --- |\n| Torres 106' |  |  |",
    );
    expect(htmlSectionToPlainText(cases.wc2026_enzo_row as string)).toBe(
      "| CM | 24 | Enzo Fernández | (Yellow card) 82' (Yellow-red card) 90+3' |\n| --- | --- | --- | --- |",
    );
    expect(htmlSectionToPlainText(cases.us_senate_california as string)).toContain(
      '▌ (Green tick) Adam Schiff (Democratic) 58.8%; ▌Steve Garvey (Republican) 41.2%',
    );
    expect(htmlSectionToPlainText(cases.fr_paris_wikidata_linkback as string)).toBe(
      'Site web: paris.fr',
    );
    expect(htmlSectionToPlainText(cases.mt_apps_abkhaz_row as string)).toBe(
      '| Abkhaz | ab | No | Yes | No | No | Yes | No | No | No | No |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    );

    const frSeine = JSON.parse(
      readFileSync(new URL('../../fixtures/references/fr-seine.json', import.meta.url), 'utf8'),
    ) as { parse?: { text?: string }; html?: string };
    const { references } = extractReferences(frSeine.parse?.text ?? frSeine.html ?? '');
    const paywalled = references.find((ref) => ref.id === 'cite_note-:0-65');
    expect(paywalled?.text).toContain(
      '« A Paris, le réseau de froid lutte contre la canicule » (Accès payant), sur lemonde.fr',
    );
  });
});

describe('unclassed tables (#115) and icon alt text (#116) — linear-time bounds', () => {
  const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));

  // Each scan stays linear across a 64x input-size span (ratio < 256).
  it.each([
    ['unclosed img openers with trailing close', (n: number) => `${fill('<img ', n)}>`],
    ['unclosed img openers without close', (n: number) => fill('<img ', n)],
    ['unclosed nested tables', (n: number) => fill('<table>', n)],
    [
      'balanced nested tables',
      (n: number) => `${fill('<table>', n / 2)}${fill('</table>', n / 2)}`,
    ],
    [
      'data-prefixed width and height attributes',
      (n: number) => `<img${fill(' data-x-width="13" data-x-height="13"', n)} alt="x">`,
    ],
    ['valueless icon attribute names', (n: number) => `<img${fill(' width height alt', n)}>`],
    [
      'long icon alt attribute',
      (n: number) => `<img width="13" height="13" alt="${'a'.repeat(n)}">`,
    ],
    [
      'many small icons on one line',
      (n: number) => fill('<img width="13" height="13" alt="x">', n),
    ],
    [
      'long line with icon and break',
      (n: number) => `<img width="13" height="13" alt="x">${fill('§1 x', n)}\ny`,
    ],
    [
      'breaks throughout with icon',
      (n: number) => `<img width="13" height="13" alt="x">${fill('  \r\n', n)}`,
    ],
  ])(
    'stays linear on %s (1,250 to 80,000)',
    (_label, shape) => {
      expectLinearGrowth(htmlSectionToPlainText, shape, 1_250);
    },
    0,
  );

  it('stays linear on long icon alt and nested tables (5,000 to 320,000)', () => {
    expectLinearGrowth(
      htmlSectionToPlainText,
      (n) => `<img width="13" height="13" alt="${'a'.repeat(n)}">`,
      5_000,
    );
    expectLinearGrowth(htmlSectionToPlainText, (n) => fill('<table>', n), 5_000);
  }, 0);
});

describe('article markup controls (#143, #145, #146, #147)', () => {
  it('keeps mobile layouts, ordinary adjacent lists, hatnotes and lookalike classes', () => {
    const html = [
      '<div class="mobile-stack noprint"><div class="text-container">Age 38</div></div>',
      '<div id="interProject" style="display:none">Other</div><ul><li>Article</li></ul>',
      '<div class="bandeau-container bandeau-section metadata">Détails</div>',
      '<div class="bandeau-container metadata homonymie hatnote">Paris</div>',
      '<div class="asbox-more" data-class="stub" data-id="normdaten">More</div>',
      '<div title=\'A class="asbox" id="normdaten"\'>Quoted</div>',
      '<div class="sisterproject-list">Normal</div>',
    ].join('');
    expect(htmlSectionToPlainText(html)).toBe(
      'Age 38\n\n- Article\n\nDétails\n\nParis\n\nMore\n\nQuoted\n\nNormal',
    );
  });

  it('keeps code, insertions, underline, hidden and empty spans, and flat grid cells', () => {
    expect(htmlSectionToPlainText('<pre><s>raw</s><q>quote</q><center>A</center>B</pre>')).toBe(
      '```\nrawquoteAB\n```',
    );
    expect(
      htmlSectionToPlainText(
        '<ins>New</ins> <u>plain</u><s><span style="display:none">hidden</span></s><q></q>',
      ),
    ).toBe('New plain');
    expect(
      htmlSectionToPlainText(
        '<table class="wikitable"><tr><td>A<table><tr><th>B</th><td>C</td></tr></table>D</td></tr></table>',
      ),
    ).toBe('| A; B; C; D |\n| --- |');
  });
});

describe('article markup regressions', () => {
  const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));
  it.each([
    ['unclosed mobile layouts', (n: number) => fill('<div class="noprint mobile-stack">', n)],
    [
      'broken interProject lists',
      (n: number) =>
        fill(
          '<div style="display:none" id="interProject"></div><ul><li><span><a href="//it.wikiquote.org/wiki/" title="Collabora a Wikiquote">',
          n,
        ),
    ],
    [
      'near-miss sister host',
      (n: number) =>
        `<div class="noprint mobile-stack"><div class="text-container"><a href="//${'a'.repeat(n)}.wiktionary.orgx/">Text</a></div></div>`,
    ],
    [
      'nested strikes',
      (n: number) => `${'<s>'.repeat(Math.ceil(n / 7))}x${'</s>'.repeat(Math.ceil(n / 7))}`,
    ],
    ['unclosed nested block openers', (n: number) => fill('<span style="display:block">', n)],
    ['long decorated line', (n: number) => `<q><s>${fill('§1 x', n)}\ny</s></q>`],
    [
      'repeated breaks',
      (n: number) => `<span style="text-decoration:line-through">${fill('  \r\n', n)}x</span>`,
    ],
    [
      'nested infobox labels',
      (n: number) =>
        `<table class="infobox"><tr><td>${'<table><tr><th>L</th><td>'.repeat(Math.ceil(n / 43))}v${'</td></tr></table>'.repeat(Math.ceil(n / 43) + 1)}`,
    ],
    [
      'incomplete nested infoboxes',
      (n: number) => `<table class="infobox"><tr><td>${fill('<table><tr><td>', n)}`,
    ],
  ])(
    'keeps %s linear (5,000 to 320,000)',
    (_label, shape) => {
      expectLinearGrowth(htmlSectionToPlainText, shape, 5_000);
    },
    0,
  );

  it('retains ordinary text around sister links and recognizes protocol-relative project URLs (#143)', () => {
    const html = [
      '<div class="noprint mobile-stack"><div class="text-container"><a href="//commons.wikimedia.org/wiki/A">Drop</a></div></div>',
      '<div id="interProject" style="display:none"></div><ul><li><span typeof="mw:File"><a href="//zh-min-nan.wikiquote.org/wiki/" title="Collabora a Wikiquote">Drop</a></span></li></ul>',
      '<div class="noprint mobile-stack">Intro<div class="text-container"><a href="https://commons.wikimedia.org/wiki/B">Link</a></div>Tail</div>',
      '<div id="interProject" style="display:none"></div><ul><li><span><a title="Collabora a Wikiquote" href="https://it.wikiquote.org/wiki/">Q</a></span></li><li>Keep</li></ul>',
    ].join('');
    expect(htmlSectionToPlainText(html)).toBe('Intro\n\nLink\n\nTail\n\n- Q\n- Keep');
  });

  it('marks visible icons, skips empty code and spans, and restarts runs on list and block lines (#145)', () => {
    expect(htmlSectionToPlainText('<s><img width="13" height="13" alt="No"></s>')).toBe('~~No~~');
    expect(htmlSectionToPlainText('<s><code></code></s><q> &nbsp; <b> </b></q>')).toBe('');
    expect(htmlSectionToPlainText('<s>A<br><center>B</center><br><q>C</q></s>')).toBe(
      '~~A~~\n~~B~~\n~~"C"~~',
    );
    expect(htmlSectionToPlainText('<s>A<ul><li>B</li><li>C</li></ul>D</s>')).toBe(
      '~~A~~\n\n- ~~B~~\n- ~~C~~\n\n~~D~~',
    );
  });

  it('preserves captions, cell tails and following fields through real table row groups (#147)', () => {
    const table =
      '<table><caption>Career</caption><tbody>\n<tr>\n<th>Height</th>\n<td>6 ft</td>\n</tr>\n</tbody></table>';
    expect(
      htmlSectionToPlainText(
        `<table class="infobox"><tr><td>Before${table}Tail</td><td>More</td></tr></table>`,
      ),
    ).toBe('Before\nCareer\nHeight: 6 ft\nTail; More');
  });

  it('renders deep and incomplete embedded tables without recursing (#147)', () => {
    const start = `<table class="infobox"><tr><td>${'<table><tr><td>'.repeat(5000)}<table><tr><th>Team</th><td>A`;
    expect(htmlSectionToPlainText(start)).toBe('Team: A');
    expect(htmlSectionToPlainText(start + '</td></tr></table>'.repeat(5002))).toBe('Team: A');
  });
  it('drops only recognized maintenance, portal and sister-project wrappers (#143)', () => {
    const html = [
      '<ul class="navigation-box noprint"><li>Portal</li></ul>',
      '<div id="normdaten">Authority</div>',
      ...[
        'asbox',
        'stub',
        'sisterwikilinkT',
        'autres-projets',
        'bandeau-container metadata bandeau-article',
        'mw-authority-control',
        'sisterproject',
        'tfd',
      ].map((name) => `<div class="${name}">Panel</div>`),
      '<div id="interProject" style="display:none">Other</div>\n<ul><li><span typeof="mw:File"><a title="Collabora a Wikiquote" href="https://it.wikiquote.org/wiki/">Q</a></span>Other</li></ul>',
      '<ul><li>Keep</li></ul>',
      '<div class="noprint mobile-stack"><div class="image-container"></div><div class="text-container">O <a href="https://commons.wikimedia.org/wiki/Category:Azille">Commons</a></div></div>',
      '<div class="noprint mobile-stack"><a href="https://commons.wikimedia.org/wiki/Category:Real">Ordinary link</a></div>',
    ].join('');
    expect(htmlSectionToPlainText(html)).toBe('- Keep\n\nOrdinary link');
  });

  it('marks each visible line once inside whitespace and preserves script and overline glyphs (#145)', () => {
    const html =
      '<s> <del>A</del> <strike>B</strike><br> &nbsp;<br> C </s> <span style="text-decoration:overline line-through !important;text-decoration-line:none">K<sup>0</sup></span> <del><q>said &amp;lt;</q></del>';
    const text = htmlSectionToPlainText(html);
    expect(text).toBe('~~A B~~\n\n~~C~~ ~~K̅⁰~~ ~~"said &lt;"~~');
    expect(readBackText(escapeMarkdownOutsideBlocks(text))).toBe(text);
  });

  it('resolves CSS line-through at the shared heading and footnote seam (#145)', () => {
    const html =
      '<span style="text-decoration:line-through;text-decoration-line:none">ok</span> <span style="text-decoration-line:underline/**/line-through">no</span> <q>quote</q>';
    const expected = 'ok ~~no~~ "quote"';
    expect(tocLineToPlainText(html)).toBe(expected);
    expect(htmlSectionToPlainText(`<h2>${html}</h2>`)).toBe(`== ${expected} ==`);
    expect(
      extractReferences(
        `<ol class="references"><li id="cite_note-1"><span class="reference-text">${html}</span></li></ol>`,
      ).references[0]?.text,
    ).toBe(expected);
  });

  it('separates visible blocks once, keeping existing paragraph breaks (#146)', () => {
    expect(
      htmlSectionToPlainText(
        '<p>A<hr><hr><center>B</center><span style="display:block!important;display:inline">C</span>D<span style="display:block;display:inline-block">E</span></p><p>F</p>',
      ),
    ).toBe('A\nB\nC\nDE\n\nF');
  });
});

describe('non-English furniture drops (#122)', () => {
  it('characterizes content, hatnotes, and #115 tables that must stay intact', () => {
    const keptHtml = [
      '<table role="presentation" class="wikitable succession-box noprint"><tbody><tr><td>Preceded by Alpha</td><td>Succeeded by Beta</td></tr></tbody></table>',
      '<div class="side-box side-box-right listen noprint"><div class="side-box-text">Audio recording of the anthem.</div></div>',
      '<div class="bandeau-container bandeau-section metadata bandeau-niveau-information">Article détaillé : Paris.</div>',
      '<div class="hauptartikel" role="navigation">Hauptartikel: Eisen</div>',
      '<div class="sieheauch" role="navigation">Siehe auch: Stahl</div>',
      '<div class="noprint relarticle mainarticle">Osobny artykuł: Polska</div>',
      '<div class="noprint">Докладніше: Україна</div>',
      '<div class="noexcerpt noprint dablink">ראו גם: ישראל</div>',
      '<div class="rellink noprint hatnote">Artículo principal: Hierro</div>',
      '<div class="hatnote noprint">Voce principale: Milano</div>',
      '<div class="hatnote noprint">Podrobněji: Praha</div>',
      '<table class="infobox"><tr><th>Born</th><td>1908<span class="noprint ForceAgeToShow"> (age 38)</span></td></tr><tr><th>Coords</th><td><span id="coordinates" class="coordinates noprint">52°N 13°E</span></td></tr></table>',
      '<table class="wikitable noprint"><tr><th>Year</th><th>Value</th></tr><tr><td>2025</td><td>42</td></tr></table>',
      '<table class="infobox noprint"><tr><th>Key</th><td>Val</td></tr></table>',
      '<table class="table-pale"><tr><th>Year</th><th>Pop</th></tr><tr><td>1900</td><td>560,892</td></tr></table>',
      '<table class="fevent"><tr><th>Spain</th><th>1–0</th><th>Argentina</th></tr></table>',
      '<table class="clade"><tr><td class="clade-label">Root</td><td class="clade-leaf">Leaf</td></tr></table>',
    ].join('');

    const out = htmlSectionToPlainText(keptHtml);
    expect(out).toContain('Preceded by Alpha');
    expect(out).toContain('Audio recording of the anthem.');
    expect(out).toContain('Article détaillé : Paris.');
    expect(out).toContain('Hauptartikel: Eisen');
    expect(out).toContain('Siehe auch: Stahl');
    expect(out).toContain('Osobny artykuł: Polska');
    expect(out).toContain('Докладніше: Україна');
    expect(out).toContain('ראו גם: ישראל');
    expect(out).toContain('Artículo principal: Hierro');
    expect(out).toContain('Voce principale: Milano');
    expect(out).toContain('Podrobněji: Praha');
    expect(out).toContain('Born: 1908 (age 38)');
    expect(out).toContain('Coords: 52°N 13°E');
    expect(out).toContain('| 2025 | 42 |');
    expect(out).toContain('Key: Val');
    expect(out).toContain('| 1900 | 560,892 |');
    expect(out).toContain('| Spain | 1–0 | Argentina |');
    expect(out).toContain('- Root\n  - Leaf');
  });

  it('drops non-English banners, navboxes, authority-control tables, stub boxes, sister boxes, and tr.noprint rows', () => {
    const esAmbox =
      '<table style="" class="noprint plainlinks ambox ambox-content"><tbody><tr><td>En este artículo se detectaron varios problemas.</td></tr></tbody></table><p>Hierro es un elemento.</p>';
    expect(htmlSectionToPlainText(esAmbox)).toBe('Hierro es un elemento.');

    const nlNavigatie =
      '<ul><li><a href="https://amsterdam.nl">Officiële website</a></li></ul>' +
      '<div class="navigatie" role="navigation"><table class="navigatie-tabel vatop"><tbody><tr><th>Hoofdsteden in Europa</th></tr><tr><td>Amsterdam</td></tr></tbody></table></div>' +
      '<table class="navigatie-tabel vatop"><tbody><tr><td>Standalone NL nav</td></tr></tbody></table>';
    expect(htmlSectionToPlainText(nlNavigatie)).toBe('- Officiële website');

    const csNavbox2 =
      '<p>Praha.</p>' +
      '<div role="navigation" class="navbox2 notheme"><table class="nowraplinks hlist navbox2-inner"><tbody><tr><td>Autoritní data</td></tr></tbody></table></div>' +
      '<table class="navbox2"><tr><td>T1</td></tr></table>' +
      '<table class="navbox2-inner"><tr><td>T2</td></tr></table>' +
      '<table class="navbox2-subgroup"><tr><td>T3</td></tr></table>';
    expect(htmlSectionToPlainText(csNavbox2)).toBe('Praha.');

    const itCda =
      '<p>Milano.</p><table class="CdA"><tbody><tr><th>Controllo di autorità</th><td>VIAF 157818740</td></tr></tbody></table>';
    expect(htmlSectionToPlainText(itCda)).toBe('Milano.');

    const deNavileiste =
      '<p>Eisen.</p><div class="klappleiste mw-collapsible navileiste"><table><tr><td>H</td><td>He</td></tr></table></div>';
    expect(htmlSectionToPlainText(deNavileiste)).toBe('Eisen.');

    const plMbox =
      '<div class="metadata plainlinks mbox mbox-content" tabindex="0">Ta sekcja zawiera treści bez źródeł.</div>' +
      '<div class="plainlinks mbox">Unmarked mbox</div>' +
      '<table class="mbox"><tr><td>Table mbox</td></tr></table>' +
      '<p>Twórczość.</p>';
    expect(htmlSectionToPlainText(plMbox)).toBe('Twórczość.');

    const ptStub =
      '<p>Til é um sinal.</p><table class="noprint" style="border-top:none"><tbody><tr><td><img width="30" height="30" alt="Ícone de esboço"></td><td>Este artigo é um esboço.</td></tr></tbody></table>';
    expect(htmlSectionToPlainText(ptStub)).toBe('Til é um sinal.');

    const trSideBox =
      '<p>Rembrandt.</p><div class="side-box side-box-right">Wikimedia Commons Rembrandt</div>';
    expect(htmlSectionToPlainText(trSideBox)).toBe('Rembrandt.');

    const sisterBoxes =
      '<p>Mollusca.</p>' +
      '<div class="side-box side-box-right plainlinks sistersitebox">Wikiquote</div>' +
      '<table class="sistersitebox sistersitebox-left noprint"><tr><td>ויקישיתוף</td></tr></table>' +
      '<aside class="sistersitebox">Tag-agnostic sister box</aside>';
    expect(htmlSectionToPlainText(sisterBoxes)).toBe('Mollusca.');

    const ukFmbox =
      '<p>Українська мова.</p>' +
      '<div class="plainlinks fmbox fmbox-system">Ця сторінка належить до добрих статей.</div>' +
      '<table class="fmbox"><tr><td>Table fmbox</td></tr></table>';
    expect(htmlSectionToPlainText(ukFmbox)).toBe('Українська мова.');

    const jaAndPlInfoboxRows =
      '<table class="infobox"><tbody>' +
      '<tr><th>条約</th><td>ヴェストファーレン条約</td></tr>' +
      '<tr class="noprint"><td colspan="2"><a href="/wiki/Template:条約">テンプレートを表示</a></td></tr>' +
      '<tr class="noprint plainlinks"><td colspan="2"><table><tr><td>Wikimedia Commons</td></tr></table></td></tr>' +
      '</tbody></table>';
    expect(htmlSectionToPlainText(jaAndPlInfoboxRows)).toBe('条約: ヴェストファーレン条約');
  });

  it('enforces whole-class-token and data-* lookalike guards on all #122 rules', () => {
    const html = [
      '<table class="ambox-content mbox-text fmbox-system navbox2-extra navigatie-tabel-extra CdA-extra noprint-extra" data-x-class="noprint"><tr><td>KeepTable</td></tr></table>',
      '<div class="navigatie-extra navbox2-extra navileiste-extra side-box-extra sistersitebox-extra ambox-extra mbox-extra fmbox-extra" data-x-class="side-box">KeepDiv</div>',
      '<table class="infobox"><tbody><tr class="noprint-extra" data-x-class="noprint"><th>Row</th><td>Kept</td></tr></tbody></table>',
      '<div class="side-box side-box-right listen">Kept listen</div>',
      '<div class="side-box side-box-right listen-extra">Dropped non-listen side-box</div>',
    ].join('');
    expect(htmlSectionToPlainText(html)).toBe(
      '| KeepTable |\n| --- |\n\nKeepDiv\n\nRow: Kept\n\nKept listen',
    );
  });
});

describe('noprint narrowing and Hungarian dablink restoration (#133)', () => {
  beforeEach(() => vi.restoreAllMocks());

  const loadFixture = () =>
    JSON.parse(
      readFileSync(
        new URL('../../fixtures/tables/noprint-and-portals.json', import.meta.url),
        'utf8',
      ),
    ) as { cases: Record<string, string> };

  it('restores English chronology/season tr.noprint rows and Hungarian table.dablink while keeping #122 drops', () => {
    const { cases } = loadFixture();

    expect(htmlSectionToPlainText(cases.en_ozymandias_infobox as string)).toBe(
      '"Ozymandias"\n← Previous; "To\'hajiilee"; Next →; "Granite State"\nBreaking Bad season 5',
    );
    expect(htmlSectionToPlainText(cases.en_eras_tour_chronology as string)).toBe(
      'The Eras Tour\nReputation Stadium Tour; (2018); The Eras Tour; (2023–2024)',
    );
    expect(htmlSectionToPlainText(cases.en_wimbledon_2025_chronology as string)).toBe(
      '2025 Wimbledon Championships\n← 2024 ·; Wimbledon Championships; · 2026 →',
    );
    expect(htmlSectionToPlainText(cases.en_bb_season5_chronology as string)).toBe(
      'Breaking Bad season 5\n← Previous; Season 4',
    );
    expect(htmlSectionToPlainText(cases.hu_budapest_s2_dablink as string)).toBe(
      '|  | Bővebben: Budapest története |\n| --- | --- |\n\nBudapest története a római korig nyúlik vissza.',
    );
    expect(htmlSectionToPlainText(cases.pl_jan_pawel_ii_sister_row as string)).toBe(
      'Imię: Karol Józef Wojtyła',
    );
    expect(htmlSectionToPlainText(cases.ja_westphalia_template_row as string)).toBe(
      '条約: ヴェストファーレン条約',
    );
    expect(htmlSectionToPlainText(cases.pt_til_stub as string)).toBe('Til é um sinal.');
    expect(htmlSectionToPlainText(cases.es_espana_spoken as string)).toBe('España es un país.');
  });

  it('drops tr.noprint only for plainlinks or a closed single Template: link with no other visible text', () => {
    const dropped = [
      '<table class="infobox"><tbody>',
      '<tr><th>Title</th><td>Kept</td></tr>',
      '<tr class="noprint"><td><a href="/wiki/Template:%E6%9D%A1%E7%B4%84">テンプレートを表示</a></td></tr>',
      '<tr class="noprint"><td><a href="/wiki/template:infobox_album#top">Edit</a></td></tr>',
      '<tr class="noprint"><td><a href="/wiki/Template%3AInfobox_album">Edit</a></td></tr>',
      '<tr class="noprint"><td><a href=\'/wiki/Template:Single_quoted\'>Edit</a></td></tr>',
      '<tr class="noprint"><td><a href=/wiki/Template:Unquoted>Edit</a></td></tr>',
      '<tr class="noprint"><td><a href="/w/index.php?title=Template:Foo&amp;action=edit&amp;redlink=1">Edit</a></td></tr>',
      '<tr class="noprint"><td><a href="/w/index.php?action=edit&amp;title=Template%3ABar">Edit</a></td></tr>',
      '<tr class="noprint"><td><a href="https://ja.wikipedia.org/wiki/Template:Full">Edit</a></td></tr>',
      '<tr class="noprint"><td><a href="//ja.wikipedia.org/w/index.php?title=Template:ProtoRel&amp;action=edit">Edit</a></td></tr>',
      '<tr class="noprint"><td>&#160;<b><a href="/wiki/Template:Wrapped"><span>テンプレートを表示</span></a></b><img width="16" height="16" alt=""></td></tr>',
      '<tr class="noprint plainlinks"><td><table><tr><td>Sister project</td></tr></table></td></tr>',
      '</tbody></table>',
    ].join('');
    expect(htmlSectionToPlainText(dropped)).toBe('Title: Kept');

    const kept = [
      '<table class="infobox"><tbody>',
      '<tr class="noprint"><td>See <a href="/wiki/Template:Foo">Foo</a></td></tr>',
      '<tr class="noprint"><td><a href="/wiki/Template:Foo">Foo</a> (note)</td></tr>',
      '<tr class="noprint"><th>Template</th><td><a href="/wiki/Template:Foo">Bar</a></td></tr>',
      '<tr class="noprint"><td><img width="16" height="16" alt="Info"><a href="/wiki/Template:Foo">IconRow</a></td></tr>',
      '<tr class="noprint"><td><a href="/wiki/Template:Foo">One</a> <a href="/wiki/Template:Bar">Two</a></td></tr>',
      '<tr class="noprint"><td><a href="/wiki/Template:Foo">One</a> <a href="/wiki/Article">Two</a></td></tr>',
      '<tr class="noprint"><td><table><tr><td><a href="/wiki/Template:Nested">NestedTable</a></td></tr></table></td></tr>',
      '<tr class="noprint"><td><a data-x-href="/wiki/Template:Foo" href="/wiki/Real">DataXHref</a></td></tr>',
      '<tr class="noprint"><td><a data-x-href="/wiki/Template:Foo">NoHref</a></td></tr>',
      '<tr class="noprint"><td><a title=\'href="/wiki/Template:Foo"\' href="/wiki/Real">TitleSpoof</a></td></tr>',
      '<tr class="noprint"><td><a href="/wiki/Real" href="/wiki/Template:Foo">FirstHrefWins</a></td></tr>',
      '<tr class="noprint"><td><a href="/wiki/Template_talk:Foo">TalkLink</a></td></tr>',
      '<tr class="noprint"><td><a href="/wiki/Template:">EmptyTemplateName</a></td></tr>',
      '<tr class="noprint"><td><a href="/w/index.php?title=Article&amp;other=Template:Foo">WrongParam</a></td></tr>',
      '<tr class="noprint"><td><a href="/w/index.php?title=Template_talk:Foo">QueryTalk</a></td></tr>',
      '<tr class="noprint"><td><a href="https://example.org/wiki/Template:External">ExternalHost</a></td></tr>',
      '<tr class="noprint"><td><a href="/\\example.org/wiki/Template:BackslashHost">BackslashHost</a></td></tr>',
      '<tr class="noprint"><td><a href="/wiki/Template:Unclosed">UnclosedAnchor</td></tr>',
      '<tr><td><a href="/wiki/Template:NormalRow">NormalRow</a></td></tr>',
      '<tr class="plainlinks"><td>PlainlinksOnly</td></tr>',
      '<tr class="noprint plainlist"><td>PlainlistRow</td></tr>',
      '<tr class="noprint plainlinks-extra"><td>PlainlinksExtra</td></tr>',
      '<tr class="noprint" data-x-class="plainlinks"><td>DataXPlainlinks</td></tr>',
      '<tr class="noprint-extra plainlinks"><td>NoprintExtra</td></tr>',
      '</tbody></table>',
    ].join('');
    const out = htmlSectionToPlainText(kept);
    for (const expected of [
      'See Foo',
      'Foo (note)',
      'Template: Bar',
      '(Info) IconRow',
      'One Two',
      'NestedTable',
      'DataXHref',
      'NoHref',
      'TitleSpoof',
      'FirstHrefWins',
      'TalkLink',
      'EmptyTemplateName',
      'WrongParam',
      'QueryTalk',
      'ExternalHost',
      'BackslashHost',
      'UnclosedAnchor',
      'NormalRow',
      'PlainlinksOnly',
      'PlainlistRow',
      'PlainlinksExtra',
      'DataXPlainlinks',
      'NoprintExtra',
    ]) {
      expect(out).toContain(expected);
    }

    // Unclosed tr.noprint before EOF is never dropped as a template link row.
    expect(
      htmlSectionToPlainText(
        '<table class="infobox"><tr class="noprint"><td><a href="/wiki/Template:Foo">KeptEOF</a></td>',
      ),
    ).toBe('KeptEOF');
  });

  it('enforces whole-token dablink exemption on table.noprint without shifting table_index ordinals', async () => {
    const html = [
      '<table class="dablink noprint noviewer"><tbody><tr><td></td><td>Bővebben: Budapest története</td></tr></tbody></table>',
      '<table class="dablink-extra noprint"><tbody><tr><td>DroppedExtra</td></tr></tbody></table>',
      '<table class="noprint" data-x-class="dablink"><tbody><tr><td>DroppedDataAttr</td></tr></tbody></table>',
      '<table class="dablink noprint metadata"><tbody><tr><td>DroppedMeta</td></tr></tbody></table>',
      '<table class="dablink noprint ambox"><tbody><tr><td>DroppedAmbox</td></tr></tbody></table>',
      '<table role="presentation" class="wikitable succession-box noprint"><tbody><tr><td>Succession</td></tr></tbody></table>',
      '<table class="wikitable"><tbody><tr><th>Year</th><th>Pop</th></tr><tr><td>1900</td><td>733,358</td></tr></tbody></table>',
    ].join('');

    const rendered = htmlSectionToPlainText(html);
    expect(rendered).toContain('|  | Bővebben: Budapest története |');
    expect(rendered).toContain('Succession');
    expect(rendered).toContain('| 1900 | 733,358 |');
    for (const dropped of ['DroppedExtra', 'DroppedDataAttr', 'DroppedMeta', 'DroppedAmbox']) {
      expect(rendered).not.toContain(dropped);
    }

    const svc = initService();
    vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue({
      ...TEST_EDITION_INDEX,
      hosts: { ...TEST_EDITION_INDEX.hosts, hu: 'https://hu.wikipedia.org' },
    });
    const actionSpy = vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: { title: 'Budapest', revid: 29623487, text: html },
    });
    const ctx = createMockContext();
    const selected = await svc.getArticleSection(
      'Budapest',
      2,
      'hu',
      ctx,
      articleTableRead('Budapest', 'hu', 2, 1, undefined, 25, ctx),
    );
    expect(selected.content).toBe('| Year | Pop |\n| --- | --- |\n| 1900 | 733,358 |');
    expect(selected.tablePage).toMatchObject({ table_index: 1, table_count: 1, table_rows: 2 });
    // Baseline for getArticleSection: 1 action=parse + 1 parallel lookupDisambiguation (0 extra).
    expect(actionSpy).toHaveBeenCalledTimes(2);
  });

  it('restores tr.noprint rows across section, table_index, and full reads with zero extra upstream requests', async () => {
    const { cases } = loadFixture();
    const html = `${cases.en_ozymandias_infobox as string}<p>Episode lead.</p>`;
    const svc = initService();
    const actionSpy = vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: { title: 'Ozymandias (Breaking Bad)', revid: 1389216892, text: html },
    });
    const ctx = createMockContext();

    const section = await svc.getArticleSection('Ozymandias (Breaking Bad)', 0, 'en', ctx);
    expect(section.content).toContain('← Previous; "To\'hajiilee"; Next →; "Granite State"');
    expect(section.content).toContain('Breaking Bad season 5');
    // Baseline for getArticleSection: 1 action=parse + 1 parallel lookupDisambiguation.
    expect(actionSpy).toHaveBeenCalledTimes(2);

    const table = await svc.getArticleSection(
      'Ozymandias (Breaking Bad)',
      0,
      'en',
      ctx,
      articleTableRead('Ozymandias (Breaking Bad)', 'en', 0, 1, undefined, 25, ctx),
    );
    expect(table.content).toContain('← Previous; "To\'hajiilee"; Next →; "Granite State"');
    expect(table.content).toContain('Breaking Bad season 5');
    expect(actionSpy).toHaveBeenCalledTimes(4);

    actionSpy.mockResolvedValueOnce({
      parse: {
        title: 'Ozymandias (Breaking Bad)',
        pageid: 39660454,
        revid: 1389216892,
        text: html,
        tocdata: { sections: [] },
        properties: {},
      },
    });
    const full = await svc.getArticleFull(
      'Ozymandias (Breaking Bad)',
      'en',
      ctx,
      undefined,
      undefined,
      { includeMetadata: false },
    );
    expect(full.content).toContain('← Previous; "To\'hajiilee"; Next →; "Granite State"');
    expect(full.content).toContain('Breaking Bad season 5');
    expect(actionSpy).toHaveBeenCalledTimes(5);
  });

  const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));

  // Each tr.noprint scan stays linear across a 64x input-size span (ratio < 256).
  it.each([
    ['repeated unclosed tr.noprint openers', (n: number) => fill('<tr class="noprint">', n)],
    [
      'balanced nested tr.noprint openers',
      (n: number) => `${fill('<tr class="noprint">', n / 2)}${fill('</tr>', n / 2)}`,
    ],
    [
      'unclosed tr.noprint followed by long text',
      (n: number) => `<tr class="noprint">${'a'.repeat(n)}`,
    ],
    [
      'repeated tr.noprint with overlapping tr-custom prefix tags',
      (n: number) => fill('<tr class="noprint"><tr-custom>x</tr-custom>', n),
    ],
    [
      'unclosed anchor openers inside tr.noprint without >',
      (n: number) => `<tr class="noprint">${fill('<a ', n)}</tr>`,
    ],
    [
      'unclosed anchor openers inside tr.noprint with trailing >',
      (n: number) => `<tr class="noprint">${fill('<a ', n)}></tr>`,
    ],
    [
      'repeated data-x-href attributes inside tr.noprint anchor',
      (n: number) =>
        `<tr class="noprint"><a${fill(' data-x-href="/wiki/Template:X"', n)} href="/wiki/Y">y</a></tr>`,
    ],
    [
      'long Template: href inside tr.noprint',
      (n: number) => `<tr class="noprint"><a href="/wiki/Template:${'a'.repeat(n)}">t</a></tr>`,
    ],
    [
      'long unquoted slash-heavy href inside tr.noprint',
      (n: number) => `<tr class="noprint"><a href=${'/'.repeat(n)}>t</a></tr>`,
    ],
    [
      'long line ending in newline inside dropped tr.noprint',
      (n: number) =>
        `<tr class="noprint"><td><a href="/wiki/Template:X">${fill('§1 x', n)}\ny</a></td></tr>`,
    ],
    [
      'breaks throughout inside dropped tr.noprint',
      (n: number) =>
        `<tr class="noprint"><td><a href="/wiki/Template:X">x</a>${fill('  \r\n', n)}</td></tr>`,
    ],
    [
      'long line ending in newline inside kept tr.noprint',
      (n: number) => `<tr class="noprint"><td>${fill('§1 x', n)}\ny</td></tr>`,
    ],
    [
      'breaks throughout inside kept tr.noprint',
      (n: number) => `<tr class="noprint"><td>${fill('  \r\n', n)}</td></tr>`,
    ],
  ])(
    'keeps tr.noprint scanning linear on %s (1,250 to 80,000)',
    (_label, shape) => {
      expectLinearGrowth(htmlSectionToPlainText, shape, 1_250);
    },
    0,
  );

  it('keeps repeated unclosed tr.noprint linear past 80k (5,000 to 320,000)', () => {
    expectLinearGrowth(htmlSectionToPlainText, (n) => fill('<tr class="noprint">', n), 5_000);
  }, 0);
});

describe('portal boxes (#142) and Italian occhiello portal-box fold-in', () => {
  const loadFixture = () =>
    JSON.parse(
      readFileSync(
        new URL('../../fixtures/tables/noprint-and-portals.json', import.meta.url),
        'utf8',
      ),
    ) as { cases: Record<string, string> };

  it('drops en/zh portalbox, fr/ar bandeau-portail, and Italian itwiki-template-occhiello verbatim fixtures', () => {
    const { cases } = loadFixture();

    expect(htmlSectionToPlainText(cases.en_pulp_fiction_see_also as string)).toBe(
      '== See also ==\n\n' +
        '- The Killers (Hemingway short story)\n' +
        '- The Killers (1946)\n' +
        '- List of cult films\n' +
        '- Plump Fiction\n' +
        '- Pulp Friction\n' +
        '- List of works by Quentin Tarantino',
    );
    expect(htmlSectionToPlainText(cases.zh_photosynthesis_portalbox as string)).toBe('光合作用。');
    expect(htmlSectionToPlainText(cases.fr_photosynthese_portail as string)).toBe(
      'Articles détaillés : chloroplaste et thylakoïde.\n\nLa photosynthèse.',
    );
    expect(htmlSectionToPlainText(cases.ar_photosynthesis_portail as string)).toBe(
      'التركيب الضوئي.',
    );
    expect(htmlSectionToPlainText(cases.it_fotosintesi_occhiello as string)).toBe(
      'La fotosintesi clorofilliana.',
    );
  });

  it('drops portalbox, bandeau-portail, and itwiki-template-occhiello tag-agnostically and preserves negative controls', () => {
    const html = [
      '<p>Lead.</p>',
      '<ul role="navigation" aria-label="Portals" class="noprint portalbox portalright"><li>Unbordered portal</li></ul>',
      '<div class="portalbox"><p>Div portal</p></div>',
      '<table class="portalbox"><tr><td>Table portal</td></tr></table>',
      '<div class="bandeau-portail">Div bandeau-portail</div>',
      '<div class="itwiki-template-occhiello itwiki-template-occhiello-progetto">Progetto Biologia</div>',
      '<section class="itwiki-template-occhiello">Section occhiello</section>',
      '<div class="portal-bar noprint metadata noviewer" role="navigation">Portal bar</div>',
      '<div class="bandeau-container bandeau-section metadata bandeau-niveau-information">Article détaillé : Paris.</div>',
      '<div class="hauptartikel" role="navigation">Hauptartikel: Photosynthese</div>',
      '<div class="sieheauch" role="navigation">Siehe auch: Berlin</div>',
      '<ul><li><a href="/wiki/Portal:Film">Ordinary portal link</a></li></ul>',
      '<ul class="portalbox-extra portalbox-entry" data-x-class="portalbox"><li>KeepPortalLookalike</li></ul>',
      '<ul class="bandeau-portail-extra bandeau-portail-element" data-x-class="bandeau-portail"><li>KeepBandeauLookalike</li></ul>',
      '<div class="itwiki-template-occhiello-extra" data-x-class="itwiki-template-occhiello">KeepOcchielloLookalike</div>',
    ].join('');

    expect(htmlSectionToPlainText(html)).toBe(
      'Lead.\n\n' +
        'Article détaillé : Paris.\n\n' +
        'Hauptartikel: Photosynthese\n\n' +
        'Siehe auch: Berlin\n\n' +
        '- Ordinary portal link\n\n' +
        '- KeepPortalLookalike\n\n' +
        '- KeepBandeauLookalike\n\n' +
        'KeepOcchielloLookalike',
    );
  });
});

describe('EasyTimeline, Extension:Chart, and hyphenated tags (#126)', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('characterizes Kartographer maps, non-timeline image maps, and figures staying unchanged', () => {
    const html = [
      '<p>Map: <a class="mw-kartographer-maplink" href="#map">Boston</a>.</p>',
      '<div class="imagemap"><map name="m1"><area shape="rect" coords="0,0,10,10" href="/a" alt="A"></map><img usemap="#m1" src="x.png">Caption</div>',
      '<figure><img src="a.png" alt="A"><figcaption>Dropped figure</figcaption></figure>',
    ].join('');
    expect(htmlSectionToPlainText(html)).toBe('Map: Boston.\n\nCaption');
  });

  it('marks visible div.timeline-wrapper and <wiki-chart> with [chart omitted] across standalone, captioned thumb, and table cells', async () => {
    const metallica =
      '<div class="mw-heading mw-heading3"><h3 id="Timeline">Timeline</h3></div>' +
      '<div class="timeline-wrapper"><img src="//upload.wikimedia.org/wikipedia/en/timeline/abc.svg" /></div>';
    expect(htmlSectionToPlainText(metallica)).toBe('=== Timeline ===\n\n[chart omitted]');

    const timelineWithMap =
      '<div class="timeline-wrapper"><map name="t1"><area href="/wiki/A" alt="A"></map><img usemap="#t1" src="t.png" /></div>';
    expect(htmlSectionToPlainText(timelineWithMap)).toBe('[chart omitted]');

    const tokyoWikiChart =
      '<div class="mw-heading mw-heading4"><h4 id="Historical_temperature_graph">Historical temperature graph</h4></div>' +
      '<wiki-chart lang="en" class="mw-chart" data-mw-chart="{&quot;version&quot;:1}"><svg><style>.t{fill:#000}</style><g><text>Temperature in degrees Celcius</text><text>Highest temp</text><text>Lowest temp</text></g></svg></wiki-chart>';
    expect(htmlSectionToPlainText(tokyoWikiChart)).toBe(
      '==== Historical temperature graph ====\n\n[chart omitted]',
    );

    const facebookThumb =
      '<div class="thumb floatleft"><div class="thumbinner"><div class="thumbimage noresize">' +
      '<wiki-chart lang="en" class="mw-chart" data-mw-chart="{}"><svg><text>0500100020042022Users (millions)</text></svg></wiki-chart>' +
      '</div><div class="thumbcaption">Facebook popularity. Active users (in millions).</div></div></div>';
    expect(htmlSectionToPlainText(facebookThumb)).toBe(
      '[chart omitted]\n\nFacebook popularity. Active users (in millions).',
    );

    // Inside table cells (inline + table_index pagination)
    const tableHtml =
      '<table class="wikitable">' +
      '<tr><th>Metric</th><th>Graphic</th></tr>' +
      '<tr><td>Timeline</td><td><div class="timeline-wrapper"><img src="t.svg" /></div></td></tr>' +
      '<tr style="visibility:hidden"><td>HiddenRow</td><td><wiki-chart><svg><text>Hidden</text></svg></wiki-chart></td></tr>' +
      '<tr><td>Temp</td><td><wiki-chart lang="en"><svg><text>Axis</text></svg></wiki-chart></td></tr>' +
      '</table>';
    expect(htmlSectionToPlainText(tableHtml)).toBe(
      '| Metric | Graphic |\n| --- | --- |\n| Timeline | [chart omitted] |\n| HiddenRow |  |\n| Temp | [chart omitted] |',
    );

    const svc = initService();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: { title: 'Tokyo', revid: 77, text: tableHtml },
    });
    const ctx = createMockContext();
    const p1 = await svc.getArticleSection(
      'Tokyo',
      1,
      'en',
      ctx,
      articleTableRead('Tokyo', 'en', 1, 1, undefined, 2, ctx),
    );
    expect(p1.content).toBe('| Metric | Graphic |\n| --- | --- |\n| Timeline | [chart omitted] |');
    expect(p1.tablePage).toMatchObject({ table_rows: 4, row_offset: 0, rows_returned: 2 });
    const p2 = await svc.getArticleSection(
      'Tokyo',
      1,
      'en',
      ctx,
      articleTableRead('Tokyo', 'en', 1, 1, p1.tablePage?.next_cursor, 2, ctx),
    );
    expect(p2.content).toBe(
      '| Metric | Graphic |\n| --- | --- |\n| HiddenRow |  |\n| Temp | [chart omitted] |',
    );
    expect(p2.tablePage?.next_cursor).toBeUndefined();
  });

  it('omits hidden or dropped-ancestor timelines and wiki-charts silently, and keeps hyphenated tag boundaries intact', () => {
    expect(
      htmlSectionToPlainText(
        '<p>Before.</p><wiki-chart style="display:none">X</wiki-chart><p>After.</p>',
      ),
    ).toBe('Before.\n\nAfter.');

    expect(
      htmlSectionToPlainText(
        '<div class="timeline-wrapper" style="display:none"><img src="t.svg"></div>' +
          '<div class="timeline-wrapper" style="visibility:hidden"><img src="t.svg"></div>' +
          '<wiki-chart style="visibility:hidden"><svg><text>A</text></svg></wiki-chart>' +
          '<div style="visibility:hidden"><wiki-chart><svg><text>B</text></svg></wiki-chart><div class="timeline-wrapper"><img src="t.svg"></div></div>' +
          '<figure><wiki-chart><svg><text>C</text></svg></wiki-chart></figure>' +
          '<div class="navbox"><div class="timeline-wrapper"><img src="t.svg"></div></div>' +
          '<p>Kept.</p>',
      ),
    ).toBe('Kept.');

    // Prefix-similar hyphenated tags never confuse nesting depth in elementEnd or match wiki-chart.
    expect(
      htmlSectionToPlainText(
        '<div class="navbox"><div-custom>inside</div-custom>dropped</div><p>After.</p>',
      ),
    ).toBe('After.');
    expect(
      htmlSectionToPlainText(
        '<wiki-chart><wiki-chart-inner>nested</wiki-chart-inner><svg><text>Axis</text></svg></wiki-chart><p>After.</p>',
      ),
    ).toBe('[chart omitted]\n\nAfter.');
    expect(
      htmlSectionToPlainText(
        '<wiki-chart-foo>Kept custom</wiki-chart-foo><div class="timeline-wrapper-extra" data-x-class="timeline-wrapper">Kept wrapper</div>',
      ),
    ).toBe('Kept custom\n\nKept wrapper');
  });

  it.each([
    [
      'unclosed hyphenated wiki-chart openers',
      (n: number) => '<wiki-chart'.repeat(Math.ceil(n / 11)),
    ],
    [
      'unclosed hyphenated openers with trailing >',
      (n: number) => `${'<wiki-chart '.repeat(Math.ceil(n / 12))}>`,
    ],
    [
      'dropped div followed by unclosed div openers without >',
      (n: number) => `<div class="navbox">${'<div '.repeat(Math.ceil(n / 5))}`,
    ],
    [
      'overlapping hyphenated prefix tags inside dropped div',
      (n: number) =>
        `<div class="navbox">${'<div-custom>x</div-custom>'.repeat(Math.ceil(n / 26))}</div><p>End</p>`,
    ],
    [
      'long line ending in newline inside wiki-chart',
      (n: number) => `<wiki-chart>${'§1 x'.repeat(Math.ceil(n / 4))}\ny</wiki-chart><p>End</p>`,
    ],
    [
      'breaks throughout inside wiki-chart',
      (n: number) => `<wiki-chart>${'  \r\n'.repeat(Math.ceil(n / 4))}</wiki-chart><p>End</p>`,
    ],
  ])(
    'keeps OPEN_TAG/elementEnd/dropElements linear on %s (1,250 to 80,000)',
    (_label, shape) => {
      expectLinearGrowth(htmlSectionToPlainText, shape, 1_250);
    },
    0,
  );

  it('keeps dropped div + unclosed openers and long wiki-chart open tag linear (5,000 to 320,000)', () => {
    expectLinearGrowth(
      htmlSectionToPlainText,
      (n) => `<div class="navbox">${'<div '.repeat(Math.ceil(n / 5))}`,
      5_000,
    );
    expectLinearGrowth(
      htmlSectionToPlainText,
      (n) =>
        `<wiki-chart lang="en" data-mw-chart="${'a'.repeat(n)}"><svg><text>X</text></svg></wiki-chart>`,
      5_000,
    );
  }, 0);
});

describe('Ahnentafel and Tree chart rendering (#127)', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('renders classed table.ahnentafel sorted ascending without rowspan duplication or blank spacers', () => {
    const html =
      '<table class="collapsible"><tbody>' +
      '<tr><th>Ancestors of Queen Victoria</th></tr>' +
      '<tr><td><table class="ahnentafel"><tbody>' +
      '<tr><td> </td><td rowspan="6"> </td><td rowspan="2" colspan="2">4. George III</td></tr>' +
      '<tr></tr>' +
      '<tr><td rowspan="2">2. Prince Edward</td></tr>' +
      '<tr></tr>' +
      '<tr><td rowspan="2">1. Victoria</td><td rowspan="2">5. Charlotte of Mecklenburg-Strelitz</td></tr>' +
      '<tr></tr>' +
      '<tr><td rowspan="2">3. Princess Victoria of Saxe-Coburg-Saalfeld</td></tr>' +
      '<tr></tr>' +
      '</tbody></table></td></tr>' +
      '</tbody></table>';
    expect(htmlSectionToPlainText(html)).toBe(
      'Ancestors of Queen Victoria\n\n' +
        '1. Victoria\n' +
        '2. Prince Edward\n' +
        '3. Princess Victoria of Saxe-Coburg-Saalfeld\n' +
        '4. George III\n' +
        '5. Charlotte of Mecklenburg-Strelitz',
    );
  });

  it('preserves missing-ancestor gaps, captions, and unnumbered cells on classed table.ahnentafel across both surfaces', () => {
    const html =
      '<table class="ahnentafel">' +
      '<caption>Royal lineage</caption>' +
      '<tbody>' +
      '<tr><td colspan="2">Generation note</td></tr>' +
      '<tr><td rowspan="2">12. Ancestor Twelve</td></tr>' +
      '<tr><td rowspan="2">1. Subject</td><td rowspan="2">3. Mother</td></tr>' +
      '<tr><td>Source footnote</td></tr>' +
      '</tbody></table>';
    const plain = htmlSectionToPlainText(html);
    expect(plain).toBe(
      'Royal lineage\nGeneration note\n1. Subject\n3. Mother\n12. Ancestor Twelve\nSource footnote',
    );
    const md = escapeMarkdownOutsideBlocks(plain);
    expect(md).toContain('1\\. Subject');
    expect(md).toContain('3\\. Mother');
    expect(md).toContain('12\\. Ancestor Twelve');
    expect(readBackText(md)).toBe(plain);
  });

  it('recognizes unclassed leaf ancestry charts (fr/es style) and preserves outer headings', () => {
    const frHtml =
      '<div class="NavFrame"><div class="NavHead">Ascendance de Louis&#160;XIV de France</div><div class="NavContent"><center>' +
      '<table style="border-spacing: 0px;"><tbody>' +
      '<tr><td rowspan="6"><span>&#160;</span></td><td rowspan="2">4. Henri IV</td></tr>' +
      '<tr><td rowspan="2">2. Louis XIII</td></tr>' +
      '<tr><td rowspan="2">1. Louis XIV</td><td rowspan="2">3. Anne d&#39;Autriche</td></tr>' +
      '</tbody></table></center></div></div>';
    expect(htmlSectionToPlainText(frHtml)).toBe(
      "Ascendance de Louis XIV de France\n\n1. Louis XIV\n2. Louis XIII\n3. Anne d'Autriche\n4. Henri IV",
    );

    const esHtml =
      '<table class="collapsible collapsed"><tbody>' +
      '<tr><th>Antepasados de Felipe VI de España</th></tr>' +
      '<tr><td><table cellspacing="0"><tbody>' +
      '<tr><td rowspan="4">&#160;</td><td rowspan="2">2. Juan Carlos I</td></tr>' +
      '<tr><td rowspan="2">1. Felipe VI</td><td rowspan="2">3. Sofía de Grecia</td></tr>' +
      '</tbody></table></td></tr></tbody></table>';
    expect(htmlSectionToPlainText(esHtml)).toBe(
      'Antepasados de Felipe VI de España\n\n1. Felipe VI\n2. Juan Carlos I\n3. Sofía de Grecia',
    );
  });

  it('renders table.tree-chart once per non-empty cell in document order without deduplicating same-named people and joining <br> with spaces', () => {
    const html =
      '<table class="tree-chart" style="border-spacing: 0px;">' +
      '<caption>House of Tudor</caption>' +
      '<tbody>' +
      '<tr><td rowspan="2"></td><td colspan="4" rowspan="2">Edward I<br />1239–1307<br />King of England</td></tr>' +
      '<tr></tr>' +
      '<tr><td rowspan="2">Richard, Duke of York</td><td></td><td rowspan="2">King<br>George V</td></tr>' +
      '<tr></tr>' +
      '<tr><td rowspan="2">Charlotte<br>of Mecklenburg-Strelitz<br>1744–1818</td><td rowspan="2">Richard, Duke of York</td></tr>' +
      '<tr></tr>' +
      '</tbody></table>';
    expect(htmlSectionToPlainText(html)).toBe(
      'House of Tudor\n' +
        '[tree chart: connecting lines omitted]\n' +
        '- Edward I 1239–1307 King of England\n' +
        '- Richard, Duke of York\n' +
        '- King George V\n' +
        '- Charlotte of Mecklenburg-Strelitz 1744–1818\n' +
        '- Richard, Duke of York',
    );
  });

  it('keeps non-chart tables unchanged and leaves outer wikitable/infobox table_index ordinals and omission markers unaffected', async () => {
    // 1-2 cell unclassed numbered tables, non-rowspan numbered table, duplicate numbers, 0-based, unnumbered header, unclassed tree chart, partial/data-x classes
    expect(
      htmlSectionToPlainText(
        '<table><tr><td rowspan="2">1. One</td><td rowspan="2">2. Two</td></tr><tr></tr></table>',
      ),
    ).toBe('| 1. One | 2. Two |\n| --- | --- |\n| 1. One | 2. Two |');
    expect(
      htmlSectionToPlainText(
        '<table><tr><td>1. One</td></tr><tr><td>2. Two</td></tr><tr><td>3. Three</td></tr></table>',
      ),
    ).toBe('| 1. One |\n| --- |\n| 2. Two |\n| 3. Three |');
    expect(
      htmlSectionToPlainText(
        '<table><tr><td rowspan="2">1. A</td><td rowspan="2">1. B</td><td rowspan="2">2. C</td></tr><tr></tr></table>',
      ),
    ).toBe('| 1. A | 1. B | 2. C |\n| --- | --- | --- |\n| 1. A | 1. B | 2. C |');
    expect(
      htmlSectionToPlainText(
        '<table><tr><td rowspan="2">0. Zero</td><td rowspan="2">1. One</td><td rowspan="2">2. Two</td></tr><tr></tr></table>',
      ),
    ).toBe('| 0. Zero | 1. One | 2. Two |\n| --- | --- | --- |\n| 0. Zero | 1. One | 2. Two |');
    expect(
      htmlSectionToPlainText(
        '<table class="ahnentafel-note" data-x-class="tree-chart"><tr><td rowspan="2">A</td></tr><tr></tr></table>',
      ),
    ).toBe('| A |\n| --- |\n| A |');
    expect(
      htmlSectionToPlainText(
        '<table role="presentation"><tr><td rowspan="2">1. One</td><td rowspan="2">2. Two</td><td rowspan="2">3. Three</td></tr><tr></tr></table>',
      ),
    ).toBe('1. One\n\n2. Two\n\n3. Three');

    // Oversized ahnentafel and tree-chart render whole without omission markers and do not shift table_index
    const longName = 'A'.repeat(DATA_TABLE_MAX_BYTES + 100);
    const sectionHtml =
      `<table class="ahnentafel"><tr><td rowspan="2">1. ${longName}</td></tr><tr></tr></table>` +
      `<table class="tree-chart"><tr><td rowspan="2">${longName}</td></tr><tr></tr></table>` +
      '<table class="wikitable"><tr><th>First</th></tr><tr><td>One</td></tr></table>' +
      '<table class="wikitable"><tr><th>Second</th></tr><tr><td>Two</td></tr></table>';
    const inline = htmlSectionToPlainText(sectionHtml);
    expect(inline).not.toContain('[table omitted:');
    expect(inline).toContain(`1. ${longName}`);
    expect(inline).toContain(`- ${longName}`);

    const svc = initService();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: { title: 'Henry VIII', revid: 88, text: sectionHtml },
    });
    const ctx = createMockContext();
    const t1 = await svc.getArticleSection(
      'Henry VIII',
      25,
      'en',
      ctx,
      articleTableRead('Henry VIII', 'en', 25, 1, undefined, undefined, ctx),
    );
    expect(t1.content).toBe('| First |\n| --- |\n| One |');
    expect(t1.tablePage?.table_count).toBe(2);
    const t2 = await svc.getArticleSection(
      'Henry VIII',
      25,
      'en',
      ctx,
      articleTableRead('Henry VIII', 'en', 25, 2, undefined, undefined, ctx),
    );
    expect(t2.content).toBe('| Second |\n| --- |\n| Two |');
  });
});

describe('WikipediaService.getArticleFull — action=parse + pinned revids metadata (issue #123)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initService();
  });

  const revMetaResponse = (revid: number, timestamp: string, fullurl?: string) =>
    Response.json({
      batchcomplete: true,
      query: {
        pages: [
          {
            pageid: 78750,
            ns: 0,
            title: 'The Raven',
            ...(fullurl !== undefined && { fullurl }),
            revisions: [{ revid, timestamp }],
          },
        ],
      },
    });

  it('routes current getArticleFull through action=parse with tocdata+properties, renders div-wrapped content and oversized-table pointer, and fetches pinned revids metadata', async () => {
    const svc = getWikipediaService();
    const bigRows = Array.from(
      { length: 1_500 },
      (_, i) => `<tr><td>Row ${i}</td><td>${'X'.repeat(30)}</td></tr>`,
    ).join('');
    const html = [
      '<div class="mw-parser-output">',
      '<p>Lead prose.</p>',
      '<h2>Synopsis</h2>',
      '<div class="poem"><p>Once upon a midnight dreary,<br>while I pondered, weak and weary.</p></div>',
      '<h2>Top-down implementation</h2>',
      '<div class="mw-highlight"><pre>void sort(int a[]) {\n  return;\n}</pre></div>',
      '<h2>International relations</h2>',
      '<div class="div-col"><ul><li>Bergen, Norway</li><li>Kobe, Japan</li></ul></div>',
      '<h2>Charts &amp; tables</h2>',
      '<div class="timeline-wrapper"><img src="t.png" alt=""></div>',
      `<table class="wikitable"><tr><th>Col</th><th>Val</th></tr>${bigRows}</table>`,
      '</div>',
    ].join('');

    const http = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'parse',
        respond: () =>
          Response.json({
            parse: {
              title: 'The Raven',
              pageid: 78750,
              revid: 1391927279,
              text: html,
              tocdata: {
                sections: [
                  { line: 'Synopsis', index: '1', anchor: 'Synopsis', hLevel: 2 },
                  {
                    line: 'Top-down implementation',
                    index: '2',
                    anchor: 'Top-down_implementation',
                    hLevel: 2,
                  },
                ],
              },
              properties: {},
            },
          }),
      },
      {
        match: (req) =>
          new URL(req.url).searchParams.get('action') === 'query' &&
          new URL(req.url).searchParams.get('revids') === '1391927279',
        respond: () =>
          revMetaResponse(
            1391927279,
            '2026-12-16T19:52:30Z',
            'https://en.wikipedia.org/wiki/The_Raven',
          ),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await svc.getArticleFull('The Raven', 'en', createMockContext());
    expect(http.calls).toHaveLength(2);
    const parseParams = new URL(http.calls[0]!.request.url).searchParams;
    expect(parseParams.get('action')).toBe('parse');
    expect(parseParams.get('page')).toBe('The Raven');
    expect(parseParams.get('prop')).toBe('text|revid|tocdata|properties');
    expect(parseParams.get('redirects')).toBe('true');
    expect(parseParams.get('disableeditsection')).toBe('true');
    expect(parseParams.get('disabletoc')).toBe('true');
    expect(parseParams.get('disablelimitreport')).toBe('true');

    const metaParams = new URL(http.calls[1]!.request.url).searchParams;
    expect(metaParams.get('action')).toBe('query');
    expect(metaParams.get('revids')).toBe('1391927279');
    expect(metaParams.get('prop')).toBe('revisions|info|flagged');
    expect(metaParams.get('rvprop')).toBe('ids|timestamp');
    expect(metaParams.get('inprop')).toBe('url');

    expect(result.content).toContain('Once upon a midnight dreary,');
    expect(result.content).toContain('```\nvoid sort(int a[]) {\n  return;\n}\n```');
    expect(result.content).toContain('- Bergen, Norway\n- Kobe, Japan');
    expect(result.content).toContain('[chart omitted]');
    expect(result.content).toContain(
      '[table omitted: 1501 rows — call with section_index to read]',
    );
    expect(result.content).not.toContain('(table 1)');
    expect(result.revisionId).toBe('1391927279');
    expect(result.lastModified).toBe('2026-12-16T19:52:30Z');
    expect(result.url).toBe('https://en.wikipedia.org/wiki/The_Raven');
    expect(result.toc?.tocdata?.sections).toHaveLength(2);
  });

  it('resolves fragment redirects directly from parse.tocdata without an extra TOC call', async () => {
    const svc = getWikipediaService();
    const http = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'parse',
        respond: () =>
          Response.json({
            parse: {
              title: 'Seine',
              pageid: 27775,
              revid: 1390000001,
              redirects: [
                { from: '2018 Paris flood', to: 'Seine', tofragment: '2018 Paris flood' },
              ],
              text: '<p>The Seine is a river.</p><h2>2018 Paris flood</h2><p>Flooding in 2018.</p>',
              tocdata: {
                sections: [
                  { line: '2018 Paris flood', index: '7', anchor: '2018_Paris_flood', hLevel: 2 },
                ],
              },
              properties: {},
            },
          }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('revids') === '1390000001',
        respond: () =>
          revMetaResponse(
            1390000001,
            '2026-12-10T01:02:03Z',
            'https://en.wikipedia.org/wiki/Seine',
          ),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await svc.getArticleFull('2018 Paris flood', 'en', createMockContext());
    expect(result.redirect).toEqual({
      redirected_from: '2018 Paris flood',
      redirect_section: '2018 Paris flood',
      redirect_section_index: 7,
    });
    expect(result.toc?.tocdata?.sections).toHaveLength(1);
    expect(http.calls).toHaveLength(2);
  });

  it('preserves mirror fullurl under WIKIPEDIA_BASE_URL on revids match, and omits url on revids mismatch or failure', async () => {
    const svc = initService('https://mirror.example.org/wiki-root');
    const warnings = captureWarnings();

    // 1. Match: preserves mirror fullurl and timestamp
    const matchHttp = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'parse',
        respond: () =>
          Response.json({
            parse: {
              title: 'The Raven',
              pageid: 78750,
              revid: 1391927279,
              text: '<p>Poem.</p>',
              tocdata: { sections: [] },
              properties: {},
            },
          }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('revids') === '1391927279',
        respond: () =>
          revMetaResponse(
            1391927279,
            '2026-12-16T19:52:30Z',
            'https://mirror.example.org/custom-path/The_Raven',
          ),
      },
    ]);
    matchHttp.install();
    onTestFinished(() => matchHttp.restore());

    const ok = await svc.getArticleFull('The Raven', 'en', createMockContext());
    expect(ok.lastModified).toBe('2026-12-16T19:52:30Z');
    expect(ok.url).toBe('https://mirror.example.org/custom-path/The_Raven');
    expect(warnings).not.toHaveBeenCalled();

    // 2. Mismatch: logs warning, omits lastModified and url (no guessed URL under baseUrl)
    matchHttp.restore();
    const mismatchHttp = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'parse',
        respond: () =>
          Response.json({
            parse: {
              title: 'The Raven',
              pageid: 78750,
              revid: 1391927279,
              text: '<p>Poem.</p>',
              tocdata: { sections: [] },
              properties: {},
            },
          }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('revids') === '1391927279',
        respond: () =>
          revMetaResponse(
            999999999,
            '2026-12-17T00:00:00Z',
            'https://mirror.example.org/custom-path/Wrong',
          ),
      },
    ]);
    mismatchHttp.install();
    onTestFinished(() => mismatchHttp.restore());

    const mismatched = await svc.getArticleFull('The Raven', 'en', createMockContext());
    expect(mismatched.lastModified).toBeUndefined();
    expect(mismatched.url).toBeUndefined();
    expect(warnings).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'HTTP 404', respond: () => new Response('Not Found', { status: 404 }) },
    {
      label: 'HTTP 429 with Retry-After',
      respond: () =>
        new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '120' } }),
    },
    { label: 'HTTP 500', respond: () => new Response('Server Error', { status: 500 }) },
    { label: 'network error', respond: () => Promise.reject(new TypeError('fetch failed')) },
    {
      label: 'timeout',
      respond: () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
    },
    {
      label: 'badrevids envelope (no pages)',
      respond: () =>
        Response.json({
          batchcomplete: true,
          query: { badrevids: { '1391927279': { revid: 1391927279 } } },
        }),
    },
    {
      label: 'error envelope',
      respond: () => Response.json({ error: { code: 'internal_api_error', info: 'boom' } }),
    },
    {
      label: 'revid mismatch',
      respond: () =>
        revMetaResponse(1391927278, '2026-12-15T00:00:00Z', 'https://en.wikipedia.org/wiki/Wrong'),
    },
  ])(
    'degrades cleanly in 1 attempt (composing url, omitting lastModified) on revids $label',
    async ({ respond }) => {
      const svc = getWikipediaService();
      const warnings = captureWarnings();
      const http = createFetchMock([
        {
          match: (req) => new URL(req.url).searchParams.get('action') === 'parse',
          respond: () =>
            Response.json({
              parse: {
                title: 'The Raven',
                pageid: 78750,
                revid: 1391927279,
                text: '<p>Once upon a midnight dreary.</p>',
                tocdata: { sections: [] },
                properties: {},
              },
            }),
        },
        {
          match: (req) => new URL(req.url).searchParams.get('revids') === '1391927279',
          respond,
        },
      ]);
      http.install();
      onTestFinished(() => http.restore());

      const result = await svc.getArticleFull('The Raven', 'en', createMockContext());
      expect(result.content).toBe('Once upon a midnight dreary.');
      expect(result.revisionId).toBe('1391927279');
      expect(result.lastModified).toBeUndefined();
      expect(result.url).toBe('https://en.wikipedia.org/wiki/The_Raven');
      // Strictly 2 calls: 1 parse + 1 non-retried revids attempt.
      expect(http.calls).toHaveLength(2);
      expect(warnings).toHaveBeenCalledTimes(1);
    },
  );

  it('propagates caller AbortSignal cancellation during revids metadata lookup instead of degrading', async () => {
    const svc = getWikipediaService();
    const caller = new AbortController();
    const http = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'parse',
        respond: () =>
          Response.json({
            parse: {
              title: 'The Raven',
              pageid: 78750,
              revid: 1391927279,
              text: '<p>Once upon a midnight dreary.</p>',
              tocdata: { sections: [] },
              properties: {},
            },
          }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('revids') === '1391927279',
        respond: () => {
          caller.abort();
          return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    await expect(
      svc.getArticleFull('The Raven', 'en', { ...createMockContext(), signal: caller.signal }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(http.calls).toHaveLength(2);
  });

  it('skips revids metadata lookup when getSections uses getArticleFull as its zero-TOC fallback', async () => {
    const svc = getWikipediaService();
    const http = createFetchMock([
      {
        match: (req) =>
          new URL(req.url).searchParams.get('action') === 'parse' &&
          new URL(req.url).searchParams.get('prop') === 'tocdata|categories|properties|revid',
        respond: () =>
          Response.json({
            parse: {
              title: 'Stubby',
              pageid: 42,
              revid: 999,
              tocdata: { sections: [] },
              categories: [],
            },
          }),
      },
      {
        match: (req) =>
          new URL(req.url).searchParams.get('action') === 'parse' &&
          new URL(req.url).searchParams.get('prop') === 'text|revid|tocdata|properties',
        respond: () =>
          Response.json({
            parse: {
              title: 'Stubby',
              pageid: 42,
              revid: 999,
              text: '<p>Lead.</p><h2>First</h2><p>Body.</p>',
              tocdata: { sections: [] },
              properties: {},
            },
          }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('prop') === 'flagged',
        respond: () =>
          Response.json({ batchcomplete: true, query: { pages: [{ title: 'Stubby' }] } }),
      },
      {
        match: (req) => new URL(req.url).searchParams.has('revids'),
        respond: () => new Response('unexpected revids lookup', { status: 500 }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await svc.getSections('Stubby', 'en', createMockContext());
    expect(result.sections).toEqual([{ index: 1, number: '1', title: 'First', level: 2 }]);
    // Initial tocdata parse + concurrent prop=flagged + fallback text parse; 0 revids queries.
    expect(http.calls).toHaveLength(3);
    expect(http.calls.filter((c) => new URL(c.request.url).searchParams.has('revids'))).toEqual([]);
  });
});

describe('WikipediaService — FlaggedRevs pending_review metadata (issue #137)', () => {
  const FLAGGED_EDITIONS: EditionIndex = {
    hosts: {
      ...TEST_EDITION_INDEX.hosts,
      ru: 'https://ru.wikipedia.org',
      pl: 'https://pl.wikipedia.org',
      it: 'https://it.wikipedia.org',
    },
    fetchedAt: '2026-12-29T00:00:00.000Z',
  };

  function initFlaggedService(baseUrl?: string): WikipediaService {
    initWikipediaService(mockConfig, mockStorage, TEST_USER_AGENT, baseUrl);
    const svc = getWikipediaService();
    vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue(FLAGGED_EDITIONS);
    return svc;
  }

  /** Live capture shape from ru:Бронетранспортёр (rev 156250599, stable 137060194). */
  const RU_FLAGGED = {
    stable_revid: 137060194,
    level: 0,
    level_text: 'stable',
    pending_since: '2024-10-29T20:23:28Z',
  };

  it('characterizes fully reviewed (de:Berlin) and non-FlaggedRevs (es:Madrid) reads without pendingReview', async () => {
    const svc = initFlaggedService();
    const http = createFetchMock([
      {
        match: (req) =>
          new URL(req.url).hostname === 'de.wikipedia.org' &&
          new URL(req.url).searchParams.get('action') === 'parse',
        respond: () =>
          Response.json({
            parse: {
              title: 'Berlin',
              pageid: 2552494,
              revid: 273158365,
              text: '<p>Berlin ist die Hauptstadt.</p>',
              tocdata: { sections: [] },
              properties: {},
            },
          }),
      },
      {
        match: (req) =>
          new URL(req.url).hostname === 'de.wikipedia.org' &&
          new URL(req.url).searchParams.get('action') === 'query',
        respond: () =>
          Response.json({
            batchcomplete: true,
            query: {
              pages: [
                {
                  pageid: 2552494,
                  ns: 0,
                  title: 'Berlin',
                  fullurl: 'https://de.wikipedia.org/wiki/Berlin',
                  revisions: [{ revid: 273158365, timestamp: '2026-12-18T11:49:38Z' }],
                  flagged: { stable_revid: 273158365, level: 0, level_text: 'stable' },
                },
              ],
            },
          }),
      },
      {
        match: (req) =>
          new URL(req.url).hostname === 'es.wikipedia.org' &&
          new URL(req.url).searchParams.get('action') === 'parse',
        respond: () =>
          Response.json({
            parse: {
              title: 'Madrid',
              pageid: 1791,
              revid: 176792418,
              text: '<p>Madrid es un municipio.</p>',
              tocdata: { sections: [] },
              properties: {},
            },
          }),
      },
      {
        match: (req) =>
          new URL(req.url).hostname === 'es.wikipedia.org' &&
          new URL(req.url).searchParams.get('action') === 'query',
        respond: () =>
          Response.json({
            batchcomplete: true,
            warnings: { query: { warnings: 'Unrecognized value for parameter "prop": flagged' } },
            query: {
              pages: [
                {
                  pageid: 1791,
                  ns: 0,
                  title: 'Madrid',
                  fullurl: 'https://es.wikipedia.org/wiki/Madrid',
                  revisions: [{ revid: 176792418, timestamp: '2026-12-17T17:32:27Z' }],
                },
              ],
            },
          }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const berlin = await svc.getArticleFull('Berlin', 'de', createMockContext());
    expect(berlin.lastModified).toBe('2026-12-18T11:49:38Z');
    expect(berlin).not.toHaveProperty('pendingReview');

    const madrid = await svc.getArticleFull('Madrid', 'es', createMockContext());
    expect(madrid.lastModified).toBe('2026-12-17T17:32:27Z');
    expect(madrid.url).toBe('https://es.wikipedia.org/wiki/Madrid');
    expect(madrid).not.toHaveProperty('pendingReview');
  });

  it('emits pendingReview on current full, section, sections, and references reads with expected request counts', async () => {
    const svc = initFlaggedService();
    const http = createFetchMock([
      {
        match: (req) => {
          const p = new URL(req.url).searchParams;
          return p.get('action') === 'parse' && p.get('prop') === 'text|revid|tocdata|properties';
        },
        respond: () =>
          Response.json({
            parse: {
              title: 'Бронетранспортёр',
              pageid: 260543,
              revid: 156250599,
              text: '<p>Бронетранспортёр — боевая машина.</p>',
              tocdata: { sections: [{ line: 'История', index: '1', number: '1', hLevel: 2 }] },
              properties: {},
            },
          }),
      },
      {
        match: (req) => {
          const p = new URL(req.url).searchParams;
          return (
            p.get('action') === 'parse' && p.get('prop') === 'tocdata|categories|properties|revid'
          );
        },
        respond: () =>
          Response.json({
            parse: {
              title: 'Бронетранспортёр',
              pageid: 260543,
              revid: 156250599,
              tocdata: { sections: [{ line: 'История', index: '1', number: '1', hLevel: 2 }] },
              categories: [],
              properties: {},
            },
          }),
      },
      {
        match: (req) => {
          const p = new URL(req.url).searchParams;
          return p.get('action') === 'parse' && p.get('prop') === 'text|revid';
        },
        respond: () =>
          Response.json({
            parse: {
              title: 'Бронетранспортёр',
              pageid: 260543,
              revid: 156250599,
              text: '<p>Lead.<sup class="reference"><a href="#cite_note-1">[1]</a></sup></p><ol class="references"><li id="cite_note-1"><span class="reference-text">Source 1.</span></li></ol>',
            },
          }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'query',
        respond: () =>
          Response.json({
            batchcomplete: true,
            query: {
              pages: [
                {
                  pageid: 260543,
                  ns: 0,
                  title: 'Бронетранспортёр',
                  fullurl:
                    'https://ru.wikipedia.org/wiki/%D0%91%D1%80%D0%BE%D0%BD%D0%B5%D1%82%D1%80%D0%B0%D0%BD%D1%81%D0%BF%D0%BE%D1%80%D1%82%D1%91%D1%80',
                  revisions: [{ revid: 156250599, timestamp: '2026-11-18T01:15:20Z' }],
                  flagged: RU_FLAGGED,
                },
              ],
            },
          }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const expected = {
      since: '2024-10-29T20:23:28Z',
      reviewedRevisionId: '137060194',
      reviewedRevisionUrl: 'https://ru.wikipedia.org/w/index.php?oldid=137060194',
    };

    const full = await svc.getArticleFull('Бронетранспортёр', 'ru', createMockContext());
    expect(full).toMatchObject({ pendingReview: expected });
    expect(http.calls).toHaveLength(2);
    expect(new URL(http.calls[1]!.request.url).searchParams.get('prop')).toBe(
      'revisions|info|flagged',
    );

    const section = await svc.getArticleSection('Бронетранспортёр', 0, 'ru', createMockContext());
    expect(section).toMatchObject({ pendingReview: expected });
    expect(http.calls).toHaveLength(4);
    expect(new URL(http.calls[3]!.request.url).searchParams.get('prop')).toBe('pageprops|flagged');

    const sections = await svc.getSections('Бронетранспортёр', 'ru', createMockContext());
    expect(sections).toMatchObject({ pendingReview: expected });
    expect(http.calls).toHaveLength(6);
    expect(
      http.calls
        .slice(4, 6)
        .map((c) => new URL(c.request.url).searchParams.get('prop'))
        .sort(),
    ).toEqual(['flagged', 'tocdata|categories|properties|revid']);

    const refs = await svc.getReferences('Бронетранспортёр', 'ru', createMockContext());
    expect(refs).toMatchObject({ pendingReview: expected });
    expect(http.calls).toHaveLength(8);
    expect(
      http.calls
        .slice(6, 8)
        .map((c) => new URL(c.request.url).searchParams.get('prop'))
        .sort(),
    ).toEqual(['flagged', 'text|revid']);
  });

  it.each([
    {
      label: 'numeric comparison (100 > 99, where string compare would fail)',
      revid: 100,
      flagged: { stable_revid: 99, pending_since: '2026-12-01T00:00:00Z' },
      expected: {
        since: '2026-12-01T00:00:00Z',
        reviewedRevisionId: '99',
        reviewedRevisionUrl: 'https://ru.wikipedia.org/w/index.php?oldid=99',
      },
    },
    {
      label: 'returned revid equal to stable_revid (concurrent review race)',
      revid: 137060194,
      flagged: RU_FLAGGED,
      expected: undefined,
    },
    {
      label: 'returned revid older than stable_revid (stale parse)',
      revid: 137060193,
      flagged: RU_FLAGGED,
      expected: undefined,
    },
    {
      label: 'fully reviewed page (pending_since absent)',
      revid: 273158365,
      flagged: { stable_revid: 273158365, level: 0, level_text: 'stable' },
      expected: undefined,
    },
    {
      label: 'blank pending_since string',
      revid: 156250599,
      flagged: { stable_revid: 137060194, pending_since: '   ' },
      expected: undefined,
    },
    {
      label: 'empty pending_since string',
      revid: 156250599,
      flagged: { stable_revid: 137060194, pending_since: '' },
      expected: undefined,
    },
    {
      label: 'non-positive stable_revid (0)',
      revid: 156250599,
      flagged: { stable_revid: 0, pending_since: '2024-10-29T20:23:28Z' },
      expected: undefined,
    },
    {
      label: 'negative stable_revid',
      revid: 156250599,
      flagged: { stable_revid: -5, pending_since: '2024-10-29T20:23:28Z' },
      expected: undefined,
    },
    {
      label: 'fractional stable_revid',
      revid: 156250599,
      flagged: { stable_revid: 137060.5, pending_since: '2024-10-29T20:23:28Z' },
      expected: undefined,
    },
    {
      label: 'unsafe integer stable_revid',
      revid: 156250599,
      flagged: { stable_revid: Number.MAX_SAFE_INTEGER + 2, pending_since: '2024-10-29T20:23:28Z' },
      expected: undefined,
    },
    {
      label: 'string stable_revid',
      revid: 156250599,
      flagged: { stable_revid: '137060194', pending_since: '2024-10-29T20:23:28Z' },
      expected: undefined,
    },
    {
      label: 'never-reviewed page (flagged absent)',
      revid: 156250599,
      flagged: undefined,
      expected: undefined,
    },
    {
      label: 'malformed flagged null',
      revid: 156250599,
      flagged: null,
      expected: undefined,
    },
    {
      label: 'malformed flagged string',
      revid: 156250599,
      flagged: 'corrupt',
      expected: undefined,
    },
    {
      label: 'malformed flagged array',
      revid: 156250599,
      flagged: [],
      expected: undefined,
    },
    {
      label: 'parse omits revid',
      revid: undefined,
      flagged: RU_FLAGGED,
      expected: undefined,
    },
  ])('enforces the emission guard for $label', async ({ revid, flagged, expected }) => {
    const svc = initFlaggedService();
    const http = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'parse',
        respond: () =>
          Response.json({
            parse: {
              title: 'Бронетранспортёр',
              pageid: 260543,
              ...(revid !== undefined && { revid }),
              text: '<p>Body.</p>',
              tocdata: { sections: [{ line: 'История', index: '1', number: '1', hLevel: 2 }] },
              properties: {},
            },
          }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'query',
        respond: () =>
          Response.json({
            batchcomplete: true,
            query: {
              pages: [
                {
                  pageid: 260543,
                  title: 'Бронетранспортёр',
                  fullurl: 'https://ru.wikipedia.org/wiki/Test',
                  ...(revid !== undefined && {
                    revisions: [{ revid, timestamp: '2026-11-18T01:15:20Z' }],
                  }),
                  ...(flagged !== undefined && { flagged }),
                },
              ],
            },
          }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const full = await svc.getArticleFull('Бронетранспортёр', 'ru', createMockContext());
    expect(full.pendingReview).toEqual(expected);
    if (revid !== undefined) {
      // Malformed flagged must never degrade lastModified or url on full reads.
      expect(full.lastModified).toBe('2026-11-18T01:15:20Z');
      expect(full.url).toBe('https://ru.wikipedia.org/wiki/Test');
    }

    const section = await svc.getArticleSection('Бронетранспортёр', 0, 'ru', createMockContext());
    expect(section.pendingReview).toEqual(expected);
    // Malformed flagged must never degrade disambiguation on section reads.
    expect(section.disambiguation).toBe(false);

    const sections = await svc.getSections('Бронетранспортёр', 'ru', createMockContext());
    expect(sections.pendingReview).toEqual(expected);
  });

  it('preserves disambiguation: true when pageprops is valid and flagged is malformed or non-FlaggedRevs warns (it:Roma)', async () => {
    const svc = initFlaggedService();
    for (const queryBody of [
      {
        batchcomplete: true,
        query: {
          pages: [
            {
              pageid: 2318427,
              title: 'Roma',
              pageprops: { disambiguation: '' },
              flagged: { stable_revid: 'bad', pending_since: 42 },
            },
          ],
        },
      },
      {
        batchcomplete: true,
        warnings: { query: { warnings: 'Unrecognized value for parameter "prop": flagged' } },
        query: {
          pages: [{ pageid: 2318427, title: 'Roma', pageprops: { disambiguation: '' } }],
        },
      },
    ]) {
      const http = createFetchMock([
        {
          match: (req) => new URL(req.url).searchParams.get('action') === 'parse',
          respond: () =>
            Response.json({
              parse: { title: 'Roma', pageid: 2318427, revid: 900, text: '<p>Roma.</p>' },
            }),
        },
        {
          match: (req) => new URL(req.url).searchParams.get('action') === 'query',
          respond: () => Response.json(queryBody),
        },
      ]);
      http.install();
      onTestFinished(() => http.restore());

      const section = await svc.getArticleSection('Roma', 0, 'it', createMockContext());
      expect(section.disambiguation).toBe(true);
      expect(section.pendingReview).toBeUndefined();
    }
  });

  it('derives reviewedRevisionUrl from resolved edition origin (gsw → als.wikipedia.org) and omits it under WIKIPEDIA_BASE_URL', async () => {
    const makeMock = (host: string) =>
      createFetchMock([
        {
          match: (req) =>
            new URL(req.url).hostname === host &&
            new URL(req.url).searchParams.get('action') === 'parse',
          respond: () =>
            Response.json({
              parse: {
                title: 'Züri',
                pageid: 10,
                revid: 500,
                text: '<p>Lead.<sup class="reference"><a href="#cite_note-1">[1]</a></sup></p><ol class="references"><li id="cite_note-1"><span class="reference-text">Ref.</span></li></ol>',
                tocdata: { sections: [{ line: 'Gschicht', index: '1', number: '1', hLevel: 2 }] },
                properties: {},
              },
            }),
        },
        {
          match: (req) =>
            new URL(req.url).hostname === host &&
            new URL(req.url).searchParams.get('action') === 'query',
          respond: () =>
            Response.json({
              batchcomplete: true,
              query: {
                pages: [
                  {
                    pageid: 10,
                    title: 'Züri',
                    revisions: [{ revid: 500, timestamp: '2026-12-20T00:00:00Z' }],
                    flagged: { stable_revid: 400, pending_since: '2026-12-19T12:00:00Z' },
                  },
                ],
              },
            }),
        },
      ]);

    const gswSvc = initFlaggedService();
    const gswHttp = makeMock('als.wikipedia.org');
    gswHttp.install();
    onTestFinished(() => gswHttp.restore());
    const expectedAls = {
      since: '2026-12-19T12:00:00Z',
      reviewedRevisionId: '400',
      reviewedRevisionUrl: 'https://als.wikipedia.org/w/index.php?oldid=400',
    };
    expect((await gswSvc.getArticleFull('Züri', 'gsw', createMockContext())).pendingReview).toEqual(
      expectedAls,
    );
    expect(
      (await gswSvc.getArticleSection('Züri', 0, 'gsw', createMockContext())).pendingReview,
    ).toEqual(expectedAls);
    expect((await gswSvc.getSections('Züri', 'gsw', createMockContext())).pendingReview).toEqual(
      expectedAls,
    );
    expect((await gswSvc.getReferences('Züri', 'gsw', createMockContext())).pendingReview).toEqual(
      expectedAls,
    );
    gswHttp.restore();

    const fixedSvc = initFlaggedService('https://wiki.internal.example');
    const fixedHttp = makeMock('wiki.internal.example');
    fixedHttp.install();
    onTestFinished(() => fixedHttp.restore());
    const expectedFixed = {
      since: '2026-12-19T12:00:00Z',
      reviewedRevisionId: '400',
    };
    for (const pr of [
      (await fixedSvc.getArticleFull('Züri', 'gsw', createMockContext())).pendingReview,
      (await fixedSvc.getArticleSection('Züri', 0, 'gsw', createMockContext())).pendingReview,
      (await fixedSvc.getSections('Züri', 'gsw', createMockContext())).pendingReview,
      (await fixedSvc.getReferences('Züri', 'gsw', createMockContext())).pendingReview,
    ]) {
      expect(pr).toEqual(expectedFixed);
      expect(pr).not.toHaveProperty('reviewedRevisionUrl');
    }
  });

  it('snapshots pendingReview across multi-page table and references cursors at +0 extra queries, honors WIKIPEDIA_BASE_URL, and skips on explicit revision_id or legacy cursors', async () => {
    const svc = initFlaggedService();
    const ctx = createMockContext();
    const html = [
      '<table class="wikitable"><tr><th>Col</th></tr><tr><td>r1</td></tr><tr><td>r2</td></tr><tr><td>r3</td></tr></table>',
      '<p><sup class="reference"><a href="#cite_note-1">[1]</a></sup><sup class="reference"><a href="#cite_note-2">[2]</a></sup><sup class="reference"><a href="#cite_note-3">[3]</a></sup></p>',
      '<ol class="references">',
      '<li id="cite_note-1"><span class="reference-text">One.</span></li>',
      '<li id="cite_note-2"><span class="reference-text">Two.</span></li>',
      '<li id="cite_note-3"><span class="reference-text">Three.</span></li>',
      '</ol>',
    ].join('');

    const http = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('prop') === 'properties|revid',
        respond: () => Response.json({ parse: { revid: 156250599, properties: {} } }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'parse',
        respond: () =>
          Response.json({
            parse: { title: 'Бронетранспортёр', pageid: 260543, revid: 156250599, text: html },
          }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'query',
        respond: () =>
          Response.json({
            batchcomplete: true,
            query: { pages: [{ pageid: 260543, title: 'Бронетранспортёр', flagged: RU_FLAGGED }] },
          }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const expected = {
      since: '2024-10-29T20:23:28Z',
      reviewedRevisionId: '137060194',
      reviewedRevisionUrl: 'https://ru.wikipedia.org/w/index.php?oldid=137060194',
    };

    // 3-page table walk: 1 pageprops|flagged query on page 1, 0 on pages 2 and 3.
    const t1 = await svc.getArticleSection(
      'Бронетранспортёр',
      1,
      'ru',
      ctx,
      articleTableRead('Бронетранспортёр', 'ru', 1, 1, undefined, 2, ctx),
    );
    expect(t1.pendingReview).toEqual(expected);
    const decodedT1 = decodeCursor(t1.tablePage!.next_cursor!, ctx) as Record<string, unknown>;
    expect(decodedT1.pendingReview).toEqual({
      since: '2024-10-29T20:23:28Z',
      reviewedRevisionId: '137060194',
    });
    // Cursor must not store reviewedRevisionUrl (URL is derived from origin on read).
    expect(decodedT1.pendingReview).not.toHaveProperty('reviewedRevisionUrl');

    const queriesAfterT1 = http.calls.filter(
      (c) => new URL(c.request.url).searchParams.get('action') === 'query',
    ).length;
    expect(queriesAfterT1).toBe(1);

    const t2 = await svc.getArticleSection(
      'Бронетранспортёр',
      1,
      'ru',
      ctx,
      articleTableRead('Бронетранспортёр', 'ru', 1, 1, t1.tablePage!.next_cursor, 1, ctx),
    );
    expect(t2.pendingReview).toEqual(expected);
    const t3 = await svc.getArticleSection(
      'Бронетранспортёр',
      1,
      'ru',
      ctx,
      articleTableRead('Бронетранспортёр', 'ru', 1, 1, t2.tablePage!.next_cursor, 1, ctx),
    );
    expect(t3.pendingReview).toEqual(expected);
    expect(
      http.calls.filter((c) => new URL(c.request.url).searchParams.get('action') === 'query'),
    ).toHaveLength(1);

    // Explicit revision_id alongside a cursor carrying pendingReview omits pendingReview.
    const tExplicit = await svc.getArticleSection(
      'Бронетранспортёр',
      1,
      'ru',
      ctx,
      articleTableRead(
        'Бронетранспортёр',
        'ru',
        1,
        1,
        t1.tablePage!.next_cursor,
        1,
        ctx,
        156250599,
      ),
      undefined,
      156250599,
    );
    expect(tExplicit.pendingReview).toBeUndefined();
    expect(
      (decodeCursor(tExplicit.tablePage!.next_cursor!, ctx) as Record<string, unknown>)
        .pendingReview,
    ).toBeUndefined();

    // Legacy table cursor without pendingReview omits it cleanly.
    const legacyTableCursor = encodeCursor({
      kind: 'wikipedia_table_v1',
      title: 'Бронетранспортёр',
      language: 'ru',
      sectionIndex: 1,
      tableIndex: 1,
      revisionId: 156250599,
      offset: 2,
      limit: 2,
    });
    const tLegacy = await svc.getArticleSection(
      'Бронетранспортёр',
      1,
      'ru',
      ctx,
      articleTableRead('Бронетранспортёр', 'ru', 1, 1, legacyTableCursor, 2, ctx),
    );
    expect(tLegacy.pendingReview).toBeUndefined();

    // 3-page references walk: 1 prop=flagged query on page 1, 0 on pages 2 and 3.
    const r1 = await svc.getReferences('Бронетранспортёр', 'ru', ctx);
    expect(r1.pendingReview).toEqual(expected);
    const refQueriesAfterP1 = http.calls.filter(
      (c) => new URL(c.request.url).searchParams.get('prop') === 'flagged',
    ).length;
    expect(refQueriesAfterP1).toBe(1);

    const refC1 = encodeCursor({
      kind: 'wikipedia_references_v1',
      title: 'Бронетранспортёр',
      language: 'ru',
      revisionId: 156250599,
      offset: 1,
      limit: 1,
      redirect: null,
      pendingReview: { since: '2024-10-29T20:23:28Z', reviewedRevisionId: '137060194' },
    });
    const r2 = await svc.getReferences(
      'Бронетранспортёр',
      'ru',
      ctx,
      referencesContinuation('Бронетранспортёр', 'ru', refC1, ctx),
    );
    expect(r2.pendingReview).toEqual(expected);
    expect(
      http.calls.filter((c) => new URL(c.request.url).searchParams.get('prop') === 'flagged'),
    ).toHaveLength(1);

    // Explicit revision_id alongside references cursor omits pendingReview.
    const rExplicit = await svc.getReferences(
      'Бронетранспортёр',
      'ru',
      ctx,
      referencesContinuation('Бронетранспортёр', 'ru', refC1, ctx, 156250599),
      undefined,
      156250599,
    );
    expect(rExplicit.pendingReview).toBeUndefined();

    // Legacy references cursor without pendingReview omits it cleanly.
    const legacyRefCursor = encodeCursor({
      kind: 'wikipedia_references_v1',
      title: 'Бронетранспортёр',
      language: 'ru',
      revisionId: 156250599,
      offset: 1,
      limit: 1,
    });
    const rLegacy = await svc.getReferences(
      'Бронетранспортёр',
      'ru',
      ctx,
      referencesContinuation('Бронетранспортёр', 'ru', legacyRefCursor, ctx),
    );
    expect(rLegacy.pendingReview).toBeUndefined();
  });

  it('skips flagged lookups completely on historical reads (revisionId set) across all 4 paths (+0 requests)', async () => {
    const svc = initFlaggedService();
    const http = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'parse',
        respond: () =>
          Response.json({
            parse: {
              title: 'Бронетранспортёр',
              pageid: 260543,
              revid: 137060194,
              text: '<p>Reviewed.<sup class="reference"><a href="#cite_note-1">[1]</a></sup></p><ol class="references"><li id="cite_note-1"><span class="reference-text">Ref.</span></li></ol>',
              tocdata: { sections: [{ line: 'История', index: '1', number: '1', hLevel: 2 }] },
              categories: [],
              properties: {},
            },
          }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'query',
        respond: () => new Response('unexpected query on historical read', { status: 500 }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const ctx = createMockContext();
    expect(
      (await svc.getArticleFull('Бронетранспортёр', 'ru', ctx, undefined, 137060194)).pendingReview,
    ).toBeUndefined();
    expect(
      (
        await svc.getArticleSection(
          'Бронетранспортёр',
          0,
          'ru',
          ctx,
          undefined,
          undefined,
          137060194,
        )
      ).pendingReview,
    ).toBeUndefined();
    expect(
      (await svc.getSections('Бронетранспортёр', 'ru', ctx, undefined, 137060194)).pendingReview,
    ).toBeUndefined();
    expect(
      (await svc.getReferences('Бронетранспортёр', 'ru', ctx, undefined, undefined, 137060194))
        .pendingReview,
    ).toBeUndefined();
    expect(
      http.calls.filter((c) => new URL(c.request.url).searchParams.get('action') === 'query'),
    ).toEqual([]);
  });

  it.each([
    { label: 'HTTP 400', respond: () => new Response('Bad Request', { status: 400 }) },
    { label: 'HTTP 403', respond: () => new Response('Forbidden', { status: 403 }) },
    { label: 'HTTP 404', respond: () => new Response('Not Found', { status: 404 }) },
    {
      label: 'HTTP 429 with Retry-After',
      respond: () =>
        new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '60' } }),
    },
    { label: 'HTTP 500', respond: () => new Response('Server Error', { status: 500 }) },
    { label: 'HTTP 503', respond: () => new Response('Unavailable', { status: 503 }) },
    {
      label: 'HTML error body',
      respond: () =>
        new Response('<!DOCTYPE html><html><body>Error</body></html>', {
          headers: { 'Content-Type': 'text/html' },
        }),
    },
    { label: 'non-JSON body', respond: () => new Response('not json') },
    { label: 'JSON null', respond: () => Response.json(null) },
    { label: 'omitted query', respond: () => Response.json({ batchcomplete: true }) },
    { label: 'malformed pages', respond: () => Response.json({ query: { pages: 'bad' } }) },
    {
      label: 'API error envelope',
      respond: () =>
        Response.json({ error: { code: 'internal_api_error_DBQueryError', info: 'DB error' } }),
    },
    {
      label: 'transient ratelimited envelope',
      respond: () => Response.json({ error: { code: 'ratelimited', info: 'Slow down' } }),
    },
    {
      label: 'missing page',
      respond: () => Response.json({ query: { pages: [{ title: 'Paris', missing: true }] } }),
    },
    {
      label: 'network failure',
      respond: (): Response => {
        throw new TypeError('fetch failed');
      },
    },
  ])(
    'degrades lookupFlagged cleanly in 1 attempt (0 retries) on $label across getSections and getReferences',
    async ({ respond }) => {
      const svc = initFlaggedService();
      const http = createFetchMock([
        {
          match: (req) => new URL(req.url).searchParams.get('action') === 'parse',
          respond: () =>
            Response.json({
              parse: {
                title: 'Paris',
                pageid: 681159,
                revid: 900,
                text: '<p>Lead.<sup class="reference"><a href="#cite_note-1">[1]</a></sup></p><ol class="references"><li id="cite_note-1"><span class="reference-text">Ref.</span></li></ol>',
                tocdata: { sections: [{ line: 'History', index: '1', number: '1', hLevel: 2 }] },
                categories: [],
                properties: {},
              },
            }),
        },
        {
          match: (req) => new URL(req.url).searchParams.get('prop') === 'flagged',
          respond,
        },
      ]);
      http.install();
      onTestFinished(() => http.restore());

      const sections = await svc.getSections('Paris', 'fr', createMockContext());
      expect(sections.sections).toHaveLength(1);
      expect(sections.pendingReview).toBeUndefined();

      const refs = await svc.getReferences('Paris', 'fr', createMockContext());
      expect(refs.references).toHaveLength(1);
      expect(refs.pendingReview).toBeUndefined();

      // Strictly 1 flagged attempt per read (0 retries).
      expect(
        http.calls.filter((c) => new URL(c.request.url).searchParams.get('prop') === 'flagged'),
      ).toHaveLength(2);
    },
  );

  it('bounds stalled lookupFlagged at 5 s (0 retries), aborts it immediately when parse fails, and propagates caller cancellation', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const svc = initFlaggedService();

    // 1. Stalled lookupFlagged times out at 5 s without failing getSections.
    let flaggedAttempts = 0;
    const stallHttp = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'parse',
        respond: () =>
          Response.json({
            parse: {
              title: 'Paris',
              pageid: 681159,
              revid: 900,
              tocdata: { sections: [{ line: 'History', index: '1', number: '1', hLevel: 2 }] },
              categories: [],
              properties: {},
            },
          }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('prop') === 'flagged',
        respond: (req) => {
          flaggedAttempts++;
          return new Promise<Response>((_, reject) => {
            req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
          });
        },
      },
    ]);
    stallHttp.install();
    const startStall = Date.now();
    const stallPromise = svc.getSections('Paris', 'fr', createMockContext());
    await vi.runAllTimersAsync();
    const stallResult = await stallPromise;
    expect(stallResult.pendingReview).toBeUndefined();
    expect(flaggedAttempts).toBe(1);
    expect(Date.now() - startStall).toBe(5_000);
    stallHttp.restore();

    // 2. Failing parse aborts hanging lookupFlagged immediately (0 ms, not 5 s).
    let flaggedAborted = false;
    const failHttp = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'parse',
        respond: () => Response.json({ error: { code: 'invalidtitle', info: 'Bad title' } }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('prop') === 'flagged',
        respond: (req) =>
          new Promise<Response>((_, reject) => {
            req.signal.addEventListener(
              'abort',
              () => {
                flaggedAborted = true;
                reject(req.signal.reason);
              },
              { once: true },
            );
          }),
      },
    ]);
    failHttp.install();
    const startFail = Date.now();
    await expect(svc.getSections('BadTitle', 'fr', createMockContext())).rejects.toMatchObject({
      data: { reason: 'invalid_title' },
    });
    expect(flaggedAborted).toBe(true);
    expect(Date.now() - startFail).toBe(0);
    failHttp.restore();

    // 3. Caller cancellation during lookupFlagged propagates RequestCancelled on both getSections and getReferences.
    const runs: Array<(signal: AbortSignal) => Promise<unknown>> = [
      (signal) => svc.getSections('Paris', 'fr', createMockContext({ signal })),
      (signal) => svc.getReferences('Paris', 'fr', createMockContext({ signal })),
    ];
    for (const run of runs) {
      const caller = new AbortController();
      const abortHttp = createFetchMock([
        {
          match: (req) => new URL(req.url).searchParams.get('action') === 'parse',
          respond: () =>
            Response.json({
              parse: {
                title: 'Paris',
                pageid: 681159,
                revid: 900,
                text: '<p>Lead.</p>',
                tocdata: { sections: [{ line: 'History', index: '1', number: '1', hLevel: 2 }] },
                categories: [],
                properties: {},
              },
            }),
        },
        {
          match: (req) => new URL(req.url).searchParams.get('prop') === 'flagged',
          respond: (req) =>
            new Promise<Response>((_, reject) => {
              req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
              setTimeout(() => caller.abort(new Error('Caller stopped')), 10);
            }),
        },
      ]);
      abortHttp.install();
      const pending = capture(run(caller.signal));
      await vi.runAllTimersAsync();
      expect((await pending).error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      abortHttp.restore();
    }
  });

  it('reuses concurrent lookupFlagged across zero-TOC getSections fallback and retries on near-match', async () => {
    const svc = initFlaggedService();
    const http = createFetchMock([
      {
        match: (req) => {
          const p = new URL(req.url).searchParams;
          return p.get('action') === 'parse' && p.get('page') === 'великий пожар';
        },
        respond: () => Response.json({ error: { code: 'missingtitle' } }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('srwhat') === 'nearmatch',
        respond: () =>
          Response.json({
            batchcomplete: true,
            query: { search: [{ ns: 0, title: 'Великий Пожар', pageid: 260543 }] },
          }),
      },
      {
        match: (req) => {
          const p = new URL(req.url).searchParams;
          return (
            p.get('action') === 'parse' &&
            p.get('page') === 'Великий Пожар' &&
            p.get('prop') === 'tocdata|categories|properties|revid'
          );
        },
        respond: () =>
          Response.json({
            parse: {
              title: 'Великий Пожар',
              pageid: 260543,
              revid: 156250599,
              tocdata: { sections: [] },
              categories: [],
              properties: {},
            },
          }),
      },
      {
        match: (req) => {
          const p = new URL(req.url).searchParams;
          return (
            p.get('action') === 'parse' &&
            p.get('page') === 'Великий Пожар' &&
            p.get('prop') === 'text|revid|tocdata|properties'
          );
        },
        respond: () =>
          Response.json({
            parse: {
              title: 'Великий Пожар',
              pageid: 260543,
              revid: 156250599,
              text: '<p>Lead.</p><h2>История</h2><p>Body.</p>',
              tocdata: { sections: [] },
              properties: {},
            },
          }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('prop') === 'flagged',
        respond: (req) => {
          const t = new URL(req.url).searchParams.get('titles');
          if (t === 'Великий Пожар') {
            return Response.json({
              batchcomplete: true,
              query: {
                pages: [{ pageid: 260543, title: 'Великий Пожар', flagged: RU_FLAGGED }],
              },
            });
          }
          return Response.json({
            batchcomplete: true,
            query: { pages: [{ title: t, missing: true }] },
          });
        },
      },
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'query',
        respond: () =>
          Response.json({
            batchcomplete: true,
            query: { pages: [{ title: 'великий пожар', missing: true }] },
          }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await svc.getSections('великий пожар', 'ru', createMockContext());
    expect(result.matchedTitle).toBe('Великий Пожар');
    expect(result.sections).toEqual([{ index: 1, number: '1', title: 'История', level: 2 }]);
    expect(result.pendingReview).toEqual({
      since: '2024-10-29T20:23:28Z',
      reviewedRevisionId: '137060194',
      reviewedRevisionUrl: 'https://ru.wikipedia.org/w/index.php?oldid=137060194',
    });
    // Zero revids queries during the zero-TOC getArticleFull fallback.
    expect(http.calls.filter((c) => new URL(c.request.url).searchParams.has('revids'))).toEqual([]);
  });
});

describe('inline formatting — stacked spans (#134), CSS display cascade (#135), overlines and roots (#136)', () => {
  const inlineFixture = JSON.parse(
    readFileSync(
      new URL('../../fixtures/formulas/inline-formatting.json', import.meta.url),
      'utf8',
    ),
  ) as { cases: Record<string, string> };

  describe('stacked inline-block spans (#134)', () => {
    it('flattens live nuclide, ion, particle, and uncertainty stacks without line-break or cell splits', () => {
      expect(htmlSectionToPlainText(inlineFixture.cases.en_uranium235_lead!)).toContain(
        'Uranium-235 (²³⁵U or U-235)',
      );
      const water = htmlSectionToPlainText(inlineFixture.cases.en_water_autoionization!);
      expect(water).toContain('2 H₂O ⇌ H₃O⁺ + OH⁻');
      expect(water).toContain('(OH⁻)');
      expect(water).toContain('(H⁺)');

      expect(htmlSectionToPlainText(inlineFixture.cases.en_trappist1_gravity_row!)).toBe(
        'Surface gravity (log g); 5.14 +0.09 −0.08 cgs',
      );
      expect(htmlSectionToPlainText(inlineFixture.cases.fr_uranium235_symbol_row!)).toBe(
        '| Symbole | 235 92U 143 |\n| --- | --- |',
      );
      expect(htmlSectionToPlainText(inlineFixture.cases.en_proton_symbol_row!)).toBe(
        'Symbol: p, p⁺, N⁺, ¹₁H⁺',
      );
      expect(htmlSectionToPlainText(inlineFixture.cases.en_template_val_nested_span!)).toContain(
        '1.23456 +0.00007 −0.00008×10⁻⁹ m/s',
      );
    });

    it('handles both sup/sub orders, br variants, block boundaries, headings, footnotes, and negative controls', () => {
      // Both </sup><br><sub and </sub><br><sup with whitespace and <br>/<br/>/<br /> variants.
      expect(
        htmlSectionToPlainText(
          '<p>X<span style="display:inline-block;margin-bottom:-0.3em;"><sup>2</sup> <br> <sub>1</sub></span> Y<span style="display:inline-block;margin-bottom:-0.3em;"><sub>3</sub><br/><sup>+</sup></span> Z<span style="display:inline-block;margin-bottom:-0.3em;"><sup></sup><br /><sub>4</sub></span></p>',
        ),
      ).toBe('X²₁ Y₃⁺ Z₄');

      // Block boundary before a stacked uncertainty does not inherit a digit from an earlier cell.
      expect(
        htmlSectionToPlainText(
          '<table class="wikitable"><tr><td>5</td><td><span style="display:inline-block;margin-bottom:-0.3em;">+1<br />−2</span></td></tr></table>',
        ),
      ).toBe('| 5 | +1 −2 |\n| --- | --- |');

      // Negative controls: no negative margin-bottom (including -0 / -0px / positive), and {{chem2}}.
      expect(htmlSectionToPlainText(inlineFixture.cases.en_fastest_computers_inline_block!)).toBe(
        'Performance figures for computers prior to 1983 represent nominal operation rates or peak instruction throughput.\nAn asterisk (*) denotes R_(max) – the highest sustained performance measured using the LINPACK benchmarks suite.',
      );
      expect(
        htmlSectionToPlainText(
          '<p>5<span style="display:inline-block;margin-bottom:-0px;">a<br />b</span> 6<span style="display:inline-block;margin-bottom:0.3em;">c<br />d</span> <span class="chemf nowrap">SO<sub class="template-chem2-sub">4</sub><sup>2−</sup></span></p>',
        ),
      ).toBe('5a\nb 6c\nd SO₄²⁻');

      // Heading/TOC and footnote parity through prepareInlineHtml.
      expect(
        tocLineToPlainText(
          '<span style="display:inline-block;margin-bottom:-0.3em;"><sup>235</sup><br /><sub></sub></span>U decay',
        ),
      ).toBe('²³⁵U decay');
      const { references } = extractReferences(
        '<ol class="references"><li id="cite_note-1"><span class="reference-text">5.14<span style="margin-left:0.3em;"><span style="display:inline-block;margin-bottom:-0.3em;">+0.09<br />−0.08</span></span> cgs.</span></li></ol>',
      );
      expect(references[0]?.text).toBe('5.14 +0.09 −0.08 cgs.');
    });
  });

  describe('CSS display cascade and restored overset/underset (#135)', () => {
    it('restores Photosynthesis underset equations (including nested #134 stacked ions), Gold reactions, and Repeating decimal dots', () => {
      const photo = htmlSectionToPlainText(inlineFixture.cases.en_photosynthesis_equations!);
      expect(photo).toContain(
        'CO₂ carbon dioxide + 2H₂A electron donor + photons light energy → [CH₂O] carbohydrate + 2A oxidized electron donor + H₂O water',
      );
      expect(photo).toContain(
        'CO₂ carbon dioxide + H₂O water + photons light energy → [CH₂O] carbohydrate + O₂ oxygen',
      );
      expect(photo).toContain(
        'CO₂ carbon dioxide + (AsO³⁻₃) arsenite + photons light energy → (AsO³⁻₄) arsenate + CO carbon monoxide(used to build other compounds in subsequent reactions)',
      );

      const gold = htmlSectionToPlainText(inlineFixture.cases.en_gold_halides!);
      expect(gold).toBe(
        'As of 2020, reactions:\n\nAu + O₃ <100 °C → (no reaction)\n\n2 Au + 3 Cl₂ 180 °C → 2 AuCl₃',
      );
      expect(gold).not.toContain('Chemical element with atomic number 79');
      expect(gold).not.toContain('[update]');

      const repDec = htmlSectionToPlainText(inlineFixture.cases.en_repeating_decimal_table!);
      expect(repDec).toContain('| 0.1̅ | 0.1̇ | 0.(1) | 0.1 |');
      expect(repDec).toContain('| 0.8̅1̅ | 0.8̇1̇ | 0.(81) | 0.81 |');
      expect(repDec).toContain('| 0.1̅4̅2̅8̅5̅7̅ | 0.1̇42857̇ | 0.(142857) | 0.142857 |');
      expect(repDec).toContain(
        '| 11.1̅8̅8̅6̅7̅9̅2̅4̅5̅2̅8̅3̅0̅ | 11.1̇886792452830̇ | 11.(1886792452830) | 11.1886792452830 |',
      );

      expect(htmlSectionToPlainText(inlineFixture.cases.en_template_overset_dots!)).toBe(
        'ṙ, ċ, ·· z',
      );
      expect(htmlSectionToPlainText(inlineFixture.cases.en_template_underset_dot!)).toBe('c •');
    });

    it('enforces CSS display cascade in isDropped and iconAlt, preserves ordinary display:block spans, and keeps entities single-decoded', () => {
      // Cascade in elements: truly hidden stays dropped; overridden and custom properties survive.
      expect(
        htmlSectionToPlainText(
          [
            '<p>',
            '<span style="display:none">drop-plain</span>',
            '<span style="display:none; padding:0">drop-padded</span>',
            '<span style="display:none !important; display:inline-block">drop-imp</span>',
            "<span style='display:none'>drop-single</span>",
            '<span style="display&#58;none">drop-entity</span>',
            '<span style="display:none; display: ;">drop-empty-override</span>',
            '<span style="display:none; display:inline-block">keep-override</span> ',
            '<span style="display:none !important; display:inline-block !important">keep-imp-override</span> ',
            '<span style="display:inline-block !important; display:none">keep-imp-first</span> ',
            '<span style="--x-display:none">keep-custom</span> ',
            '<span style="/* display:none; */ display:inline">keep-comment</span>',
            '</p>',
          ].join(''),
        ),
      ).toBe('keep-override keep-imp-override keep-imp-first keep-custom keep-comment');

      // Cascade in iconAlt.
      expect(
        htmlSectionToPlainText(
          '<p><img width="13" height="13" alt="Hidden" style="display:none !important; display:inline-block"><img width="13" height="13" alt="Visible" style="display:none; display:inline-block"></p>',
        ),
      ).toBe('Visible');

      // Single-dot overset boundaries: only ordinary blocks outside restored labels start new lines.
      expect(
        htmlSectionToPlainText(
          [
            '<p>',
            '<span style="display:none;display:inline-block;"><span style="display:block;">˙</span><span style="display:block;">&lt;</span></span> ',
            '<span style="display:none;display:inline-block;"><span style="display:block;">.</span><span style="display:block;">12</span></span> ',
            '<span style="display:none;display:inline-block;"><span style="display:block;">.</span><span style="display:block;">x<sup>2</sup></span></span> ',
            '<span style="display:block;">A</span><span style="display:block;">B</span>',
            '</p>',
          ].join(''),
        ),
      ).toBe('<̇ . 12 . x²\nA\nB');

      // Heading/TOC and footnote parity.
      expect(
        tocLineToPlainText(
          '0.<span style="display:none; display:inline-block;"><span style="display:block;">.</span><span style="display:block;">1</span></span>',
        ),
      ).toBe('0.1̇');
      const { references } = extractReferences(
        '<ol class="references"><li id="cite_note-1"><span class="reference-text"><span style="display:none; display:inline-block;"><span style="display:block;">180&#160;°C</span><span style="display:block;">→</span></span></span></li></ol>',
      );
      expect(references[0]?.text).toBe('180 °C →');
    });
  });

  describe('overlines, Roman vincula, and {{radic}} root spans (#136)', () => {
    it('renders live Kaon antiparticles (en and de <u>), Roman vincula, and {{radic}} roots', () => {
      expect(htmlSectionToPlainText(inlineFixture.cases.en_kaon_infobox_rows!)).toBe(
        [
          'Symbol: K⁺, K⁰, K̅⁰, K⁻',
          'Antiparticle: K⁺: K⁻; K⁰: K̅⁰; K̅⁰: K⁰; K⁻: K⁺',
          'Composition: K⁺: us̅; K⁰: ds̅; K̅⁰: sd̅; K⁻: su̅',
        ].join('\n'),
      );
      expect(htmlSectionToPlainText(inlineFixture.cases.de_kaon_u_overline!)).toBe(
        '|  | K⁻ | K̅⁰ | K⁰ | K⁺ |\n| --- | --- | --- | --- | --- |',
      );
      expect(htmlSectionToPlainText(inlineFixture.cases.en_roman_numerals_vinculum!)).toBe(
        [
          '- I̅V̅ = 4,000',
          '- X̅X̅V̅ = 25,000',
          '',
          '- |X̅I̅I̅I̅| X̅X̅X̅I̅I̅ p. = 1,332,000 paces (1,332 Roman miles).',
        ].join('\n'),
      );
      expect(htmlSectionToPlainText(inlineFixture.cases.en_equation_of_time_radic!)).toContain(
        'e = √(1 − (b/a)²)',
      );
      expect(htmlSectionToPlainText(inlineFixture.cases.en_magnitude_astronomy_radic!)).toContain(
        '⁵√(100)',
      );
      expect(htmlSectionToPlainText(inlineFixture.cases.en_musical_note_radic!)).toBe(
        '¹²√(2) and ¹²⁰⁰√(2)',
      );
    });

    it('handles entity/script safety, CSS decoration cascade, radic variants, nested spans, negative controls, and cross-path parity', () => {
      // Entity- and script-safety, combining marks, pre-existing U+0305, non-en kaon forms.
      expect(
        htmlSectionToPlainText(
          '<p><span style="text-decoration:overline;">&lt;x&nbsp;y&gt;</span> <span style="text-decoration:overline;">&nu;</span> <span style="text-decoration:overline;">&#957;</span><sub>e</sub> <span style="text-decoration:overline;">K<sup>0</sup></span> <span style="text-decoration:overline;">K\u0305 K&#773; e\u0301</span></p>',
        ),
      ).toBe('<̅x̅ y̅>̅ &nu;̅ ν̅_e K̅⁰ K̅ K̅ e\u0301\u0305');

      // CSS text-decoration / text-decoration-line cascade and negative controls.
      expect(
        htmlSectionToPlainText(
          [
            '<p>',
            '<span style="text-decoration: underline overline;">a</span> ',
            '<span style="text-decoration-line: overline;">b</span> ',
            '<span style="text-decoration: overline !important; text-decoration: none;">c</span> ',
            '<span style="text-decoration: overline; text-decoration: none;">d</span> ',
            '<span style="text-decoration: overline; text-decoration-line: none;">e</span> ',
            '<span style="text-decoration-line: overline; text-decoration: none;">f</span> ',
            '<span style="text-decoration: underline;">g</span> ',
            '<span class="roman-numeral">IV</span>',
            '</p>',
          ].join(''),
        ),
      ).toBe('a̅ b̅ c̅ d e f g IV');

      // Radical sign variants (literal √, &#8730;, &#x221a;, &radic;), nested spans, nested radic, and negative controls.
      expect(
        htmlSectionToPlainText(
          [
            '<p>',
            '√<span style="border-top:1px solid;">a + <span>b</span></span>, ',
            '&#x221a; <span style="border-top:1px solid;">1 + &#8730;<span style="border-top:1px solid;">2</span></span>, ',
            '&radic;<span style="border-top:1px solid;">x</span>, ',
            '<span style="border-top:1px solid;">no-radical</span>, ',
            '&#8730;<span style="border-top:none;">n</span>, ',
            '&#8730;<span style="border-top:0px;">z</span>, ',
            '&#8730;<span style="border-top:0em;">e</span>, ',
            '&#8730;<span style="border-top-color:black;">c</span>',
            '</p>',
          ].join(''),
        ),
      ).toBe('√(a + b), √(1 + √(2)), √(x), no-radical, √n, √z, √e, √c');

      // Heading/TOC and footnote parity.
      expect(
        tocLineToPlainText(
          '<span style="text-decoration:overline;">K</span><sup>0</sup> and &#8730;<span style="border-top:1px solid;">2</span>',
        ),
      ).toBe('K̅⁰ and √(2)');
      const { references } = extractReferences(
        '<ol class="references"><li id="cite_note-1"><span class="reference-text"><span class="roman-numeral roman-numeral-tv">XIII</span> = 1,300,000.</span></li></ol>',
      );
      expect(references[0]?.text).toBe('|X̅I̅I̅I̅| = 1,300,000.');
    });
  });

  describe('linear-time bounds (#134, #135, #136)', () => {
    const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));

    it.each([
      [
        'repeated unclosed stacked spans (#134)',
        (n: number) => fill('<span style="display:inline-block;margin-bottom:-0.3em;">', n),
      ],
      [
        'nested balanced stacked spans (#134)',
        (n: number) =>
          `${fill('<span style="display:inline-block;margin-bottom:-0.3em;">', n / 2)}a<br>b${fill('</span>', n / 2)}`,
      ],
      [
        'empty stacked spans after plain spans (#134)',
        (n: number) =>
          `${fill('<span>', n / 2)}${fill('<span style="display:inline-block;margin-bottom:-0.3em;"></span>', n / 2)}`,
      ],
      [
        'repeated unclosed restored elements (#135)',
        (n: number) => fill('<span style="display:none;display:inline-block;">', n),
      ],
      [
        'nested balanced restored elements (#135)',
        (n: number) =>
          `${fill('<span style="display:none;display:inline-block;">', n / 2)}<span style="display:block;">.</span><span style="display:block;">1</span>${fill('</span>', n / 2)}`,
      ],
      [
        'repeated unclosed overlined spans (#136)',
        (n: number) => fill('<span style="text-decoration:overline;">', n),
      ],
      [
        'nested balanced overlined spans (#136)',
        (n: number) =>
          `${fill('<span style="text-decoration:overline;">', n / 2)}x${fill('</span>', n / 2)}`,
      ],
      [
        'repeated unclosed radic spans (#136)',
        (n: number) => fill('&#8730;<span style="border-top:1px solid;">', n),
      ],
      [
        'nested balanced radic spans (#136)',
        (n: number) =>
          `${fill('&#8730;<span style="border-top:1px solid;">', n / 2)}2${fill('</span>', n / 2)}`,
      ],
      [
        'unclosed tag openers with trailing close',
        (n: number) => `${fill('<span style="text-decoration:overline;" ', n)}>`,
      ],
      [
        'long line ending in break inside overlined/restored span',
        (n: number) =>
          `<span style="display:none;display:inline-block;"><span style="text-decoration:overline;">${fill('§1 x', n)}\ny</span></span>`,
      ],
      [
        'repeated CRLF breaks inside restored/overlined span',
        (n: number) =>
          `<span style="display:none;display:inline-block;"><span style="text-decoration:overline;">${fill('  \r\n', n)}x</span></span>`,
      ],
    ])(
      'stays linear on %s (1,250 to 80,000)',
      (_label, shape) => {
        expectLinearGrowth(htmlSectionToPlainText, shape, 1_250);
      },
      0,
    );

    it('handles deeply nested restored display:none spans iteratively without stack overflow', () => {
      const depth = 5_000;
      const html = `${'<span style="display:none;display:inline-block;">'.repeat(depth)}core${'</span>'.repeat(depth)}`;
      expect(htmlSectionToPlainText(html)).toBe('core');
    });
  });
});
