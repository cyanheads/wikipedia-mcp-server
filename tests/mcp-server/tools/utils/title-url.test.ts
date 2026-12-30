/**
 * @fileoverview Comprehensive tests for the shared Wikipedia article URL resolver (#131):
 * URL detection, plain-title preservation, host/edition resolution and alias equivalence,
 * WIKIPEDIA_BASE_URL fixed-host mode, variant paths, ?oldid= handling, io: 'input' JSON Schema
 * parity + validateDefinitions, and linear-time scaling under thread CPU measurement.
 * @module tests/mcp-server/tools/utils/title-url.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { validateDefinitions } from '@cyanheads/mcp-ts-core/linter';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
} from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { allToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { languageInput, readLanguageInput } from '@/mcp-server/tools/utils/language-input.js';
import {
  resolveTitleUrl,
  SUPPORTED_URL_FORMS,
  type TitleUrlLookups,
} from '@/mcp-server/tools/utils/title-url.js';
import {
  getWikipediaService,
  initWikipediaService,
  type WikipediaService,
} from '@/services/wikipedia/wikipedia-service.js';
import { ZH_VARIANTS } from '../../../helpers/zh-variants.js';

const READ_TOOL_NAMES = new Set([
  'wikipedia_get_summary',
  'wikipedia_get_article',
  'wikipedia_get_sections',
  'wikipedia_get_references',
  'wikipedia_get_revisions',
  'wikipedia_compare_revisions',
  'wikipedia_get_pageviews',
  'wikipedia_get_languages',
]);

const SITEINFO: Record<string, unknown> = {
  'zh.wikipedia.org': {
    query: { general: { lang: 'zh', variants: ZH_VARIANTS.map((code) => ({ code })) } },
  },
  'sr.wikipedia.org': {
    query: {
      general: { lang: 'sr', variants: ['sr', 'sr-ec', 'sr-el'].map((code) => ({ code })) },
    },
  },
  'en.wikipedia.org': { query: { general: { lang: 'en' } } },
  'fr.wikipedia.org': { query: { general: { lang: 'fr' } } },
};

const FULL_HOSTS: Record<string, string> = {
  en: 'https://en.wikipedia.org',
  fr: 'https://fr.wikipedia.org',
  de: 'https://de.wikipedia.org',
  zh: 'https://zh.wikipedia.org',
  sr: 'https://sr.wikipedia.org',
  als: 'https://als.wikipedia.org',
  gsw: 'https://als.wikipedia.org',
  no: 'https://no.wikipedia.org',
  nb: 'https://no.wikipedia.org',
  'be-tarask': 'https://be-tarask.wikipedia.org',
  'be-x-old': 'https://be-tarask.wikipedia.org',
  'zh-yue': 'https://zh-yue.wikipedia.org',
  yue: 'https://zh-yue.wikipedia.org',
  simple: 'https://simple.wikipedia.org',
};

function setupRealService(options: { baseUrl?: string; sitematrixUnavailable?: boolean } = {}) {
  initWikipediaService({} as AppConfig, createInMemoryStorage(), 'test', options.baseUrl);
  const svc = getWikipediaService();
  if (options.sitematrixUnavailable) {
    vi.spyOn(svc, 'fetchEditionIndex').mockRejectedValue(new Error('sitematrix down'));
  } else {
    vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue({
      hosts: FULL_HOSTS,
      fetchedAt: '2026-12-23T00:00:00.000Z',
    });
  }
  const http = createFetchMock([
    {
      match: (request) => new URL(request.url).searchParams.get('meta') === 'siteinfo',
      respond: (request) =>
        Response.json(
          SITEINFO[new URL(request.url).host] ?? { query: { general: { lang: 'en' } } },
        ),
    },
  ]);
  http.install();
  onTestFinished(() => http.restore());
  return { svc, http };
}

describe('language-input JSON Schema parity & validateDefinitions', () => {
  it('advertises the exact same io: "input" schema shape (type string, default "en", optional) across all tools', () => {
    const baseSchema = z.toJSONSchema(z.object({ language: languageInput }), {
      io: 'input',
    }) as { properties: Record<string, Record<string, unknown>>; required?: string[] };
    const readSchema = z.toJSONSchema(z.object({ language: readLanguageInput }), {
      io: 'input',
    }) as { properties: Record<string, Record<string, unknown>>; required?: string[] };

    expect(readSchema.properties.language).toMatchObject({
      type: baseSchema.properties.language?.type,
      default: 'en',
    });
    expect(readSchema.required).toBeUndefined();

    // Every registered tool (including those calling .describe(...) on readLanguageInput) keeps default "en" and optionality.
    for (const def of allToolDefinitions) {
      const schema = z.toJSONSchema(def.input, { io: 'input' }) as {
        properties: Record<string, Record<string, unknown>>;
        required?: string[];
      };
      expect(schema.properties.language).toMatchObject({
        type: 'string',
        default: 'en',
      });
      expect(typeof schema.properties.language?.description).toBe('string');
      expect(schema.required ?? []).not.toContain('language');
    }

    // Handler-level distinction: readLanguageInput keeps omitted/"" distinct from explicit "en".
    expect(readLanguageInput.parse(undefined)).toBeUndefined();
    expect(readLanguageInput.parse('')).toBe('');
    expect(readLanguageInput.parse('en')).toBe('en');
    expect(readLanguageInput.parse('fr')).toBe('fr');

    // Non-title tools keep languageInput's existing Zod default/overwrite behavior.
    const nonTitleTools = allToolDefinitions.filter((t) => !READ_TOOL_NAMES.has(t.name));
    expect(nonTitleTools).toHaveLength(3);
    for (const def of nonTitleTools) {
      expect(def.input.shape.language.parse(undefined)).toBe('en');
      expect(def.input.shape.language.parse('')).toBe('en');
    }
  });

  it('passes mcp-ts-core validateDefinitions with 0 errors and 0 warnings', () => {
    const report = validateDefinitions({ tools: allToolDefinitions });
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(report.passed).toBe(true);
  });
});

describe('resolveTitleUrl — plain title preservation', () => {
  let svc: WikipediaService;

  beforeEach(() => {
    vi.restoreAllMocks();
    ({ svc } = setupRealService());
  });

  it.each([
    'Wikipedia.org',
    'AC/DC',
    'C++',
    '//',
    '///',
    '// (disambiguation)',
    'en.wikipedia.org',
    'en.m.wikipedia.org',
    '  Python (programming language)  ',
    '   ',
    'Python (programming language)#History',
    'Special:Search',
    'Media:Example.jpg',
    'wikt:cat',
    'A<B',
    'Cat|Dog',
    'A%41B',
    '~~~',
    './Cat',
    'History of en.wikipedia.org/foo',
  ])('leaves plain title %j untouched (fromUrl: false)', async (plain) => {
    const ctx = createMockContext();
    const res = await resolveTitleUrl(
      svc,
      {
        title: plain,
        language: undefined,
        supportsVariant: true,
        variant: undefined,
        supportsRevisionId: true,
        revisionId: undefined,
      },
      ctx,
    );
    expect(res).toEqual({
      ok: true,
      title: plain,
      language: 'en',
      oldidIgnored: false,
      fromUrl: false,
    });
  });

  it('defaults omitted and "" language to "en" on plain titles and preserves explicit language', async () => {
    const ctx = createMockContext();
    for (const [lang, expected] of [
      [undefined, 'en'],
      ['', 'en'],
      ['en', 'en'],
      ['fr', 'fr'],
      ['EN', 'EN'],
    ] as const) {
      const res = await resolveTitleUrl(
        svc,
        {
          title: 'Seattle',
          language: lang,
          supportsVariant: false,
          supportsRevisionId: false,
        },
        ctx,
      );
      expect(res).toMatchObject({ ok: true, title: 'Seattle', language: expected, fromUrl: false });
    }
  });
});

describe('resolveTitleUrl — default compose mode URL parsing', () => {
  let svc: WikipediaService;

  beforeEach(() => {
    vi.restoreAllMocks();
    ({ svc } = setupRealService());
  });

  it.each([
    ['https://en.wikipedia.org/wiki/Great_Seattle_Fire', 'Great Seattle Fire', 'en'],
    ['http://en.wikipedia.org/wiki/Great_Seattle_Fire', 'Great Seattle Fire', 'en'],
    ['HTTP://FR.WIKIPEDIA.ORG/wiki/Trait%C3%A9s_de_Westphalie', 'Traités de Westphalie', 'fr'],
    ['//en.wikipedia.org/wiki/Great_Seattle_Fire', 'Great Seattle Fire', 'en'],
    ['en.wikipedia.org/wiki/Great_Seattle_Fire', 'Great Seattle Fire', 'en'],
    [
      '  https://en.m.wikipedia.org/wiki/Great_Seattle_Fire#Aftermath  ',
      'Great Seattle Fire',
      'en',
    ],
    ['en.m.wikipedia.org/wiki/Seattle?action=edit&useskin=vector', 'Seattle', 'en'],
    ['https://en.wikipedia.org:443/wiki/Seattle', 'Seattle', 'en'],
    ['http://en.wikipedia.org:80/wiki/Seattle', 'Seattle', 'en'],
    ['https://en.wikipedia.org/wiki/C++', 'C++', 'en'],
    ['https://en.wikipedia.org/wiki/C%2B%2B', 'C++', 'en'],
    ['https://en.wikipedia.org/wiki/AC/DC', 'AC/DC', 'en'],
    ['https://en.wikipedia.org/wiki/AC%2FDC', 'AC/DC', 'en'],
    ['https://en.wikipedia.org/wiki/50%25', '50%', 'en'],
    ['https://en.wikipedia.org/w/index.php?title=Great+Seattle+Fire', 'Great Seattle Fire', 'en'],
    ['https://en.wikipedia.org/w/index.php?title=Great_Seattle_Fire', 'Great Seattle Fire', 'en'],
    ['https://en.wikipedia.org/w/index.php?title=C%2B%2B', 'C++', 'en'],
    [
      'https://en.wikipedia.org/w/index.php?title=Seattle&curid=11388236&useskin=vector#History',
      'Seattle',
      'en',
    ],
    ['https://be-tarask.m.wikipedia.org/wiki/%D0%9C%D1%96%D0%BD%D1%81%D0%BA', 'Мінск', 'be-tarask'],
    ['https://simple.wikipedia.org/wiki/Water', 'Water', 'simple'],
  ])('parses %s → title %j, language %j', async (url, expectedTitle, expectedLanguage) => {
    const ctx = createMockContext();
    const res = await resolveTitleUrl(
      svc,
      {
        title: url,
        language: undefined,
        supportsVariant: false,
        supportsRevisionId: false,
      },
      ctx,
    );
    expect(res).toEqual({
      ok: true,
      title: expectedTitle,
      language: expectedLanguage,
      oldidIgnored: false,
      fromUrl: true,
    });
  });

  it('decodes double-encoded percent escapes so handler isInvalidTitle catches them', async () => {
    const ctx = createMockContext();
    const res = await resolveTitleUrl(
      svc,
      {
        title: 'https://en.wikipedia.org/wiki/A%2541B',
        language: undefined,
        supportsVariant: false,
        supportsRevisionId: false,
      },
      ctx,
    );
    expect(res).toMatchObject({ ok: true, title: 'A%41B', language: 'en', fromUrl: true });
  });

  it.each([
    ['malformed https://', 'https://'],
    ['malformed http://', 'http://'],
    ['malformed protocol-relative port', '//en.wikipedia.org:badport/wiki/Seattle'],
    ['control newline in URL', 'https://en.wikipedia.org/wiki/Seattle\nInjected'],
    ['non-Wikipedia host', 'https://example.com/wiki/Seattle'],
    ['wiktionary sister project', 'https://en.wiktionary.org/wiki/cat'],
    ['protocol-relative non-Wikipedia', '//example.com/wiki/Seattle'],
    ['suffix spoof host', 'https://en.wikipedia.org.evil.com/wiki/Seattle'],
    ['bare wikipedia.org', 'https://wikipedia.org/wiki/Seattle'],
    ['portal www.wikipedia.org', 'https://www.wikipedia.org/wiki/Seattle'],
    ['schemeless portal www', 'www.wikipedia.org/wiki/Seattle'],
    ['portal m.wikipedia.org', 'https://m.wikipedia.org/wiki/Seattle'],
    ['portal www.m.wikipedia.org', 'https://www.m.wikipedia.org/wiki/Seattle'],
    ['multi-label non-mobile subdomain', 'https://a.b.wikipedia.org/wiki/Seattle'],
    ['double mobile segment', 'https://en.m.m.wikipedia.org/wiki/Seattle'],
    ['userinfo username', 'https://user@en.wikipedia.org/wiki/Seattle'],
    ['userinfo user:pass', 'https://user:pass@en.wikipedia.org/wiki/Seattle'],
    ['empty userinfo @', 'https://@en.wikipedia.org/wiki/Seattle'],
    ['non-default https port', 'https://en.wikipedia.org:8443/wiki/Seattle'],
    ['non-default http port', 'http://en.wikipedia.org:8080/wiki/Seattle'],
    ['cross-scheme port 80 on https', 'https://en.wikipedia.org:80/wiki/Seattle'],
    ['no path', 'https://en.wikipedia.org'],
    ['empty /wiki/', 'https://en.wikipedia.org/wiki/'],
    ['blank title /wiki/_', 'https://en.wikipedia.org/wiki/_'],
    ['fragment-only /wiki/%23Section', 'https://en.wikipedia.org/wiki/%23Section'],
    ['malformed percent escape %ZZ', 'https://en.wikipedia.org/wiki/Foo%ZZ'],
    ['curid without title', 'https://en.wikipedia.org/w/index.php?curid=11388236'],
    ['oldid without title', 'https://en.wikipedia.org/w/index.php?oldid=1392448055'],
    ['empty title=', 'https://en.wikipedia.org/w/index.php?title='],
    ['Special:Permalink path', 'https://en.wikipedia.org/wiki/Special:Permalink/1392448055'],
    [
      'case-insensitive Special:PermanentLink',
      'https://en.wikipedia.org/wiki/special:permanentlink/1392448055',
    ],
    [
      'index.php Special:Permalink',
      'https://en.wikipedia.org/w/index.php?title=Special:Permalink/1392448055',
    ],
    ['REST API path', 'https://en.wikipedia.org/api/rest_v1/page/summary/Seattle'],
    ['Action API path', 'https://en.wikipedia.org/w/api.php?action=query'],
    ['static path', 'https://en.wikipedia.org/static/images/logo.png'],
    ['non-variant BCP-47 path on en', 'https://en.wikipedia.org/about/Seattle'],
    ['unknown variant on zh', 'https://zh.wikipedia.org/zh-xx/%E8%87%BA%E7%81%A3'],
  ])('rejects %s (%s) as invalid_title naming supported URL forms', async (_label, url) => {
    const ctx = createMockContext();
    const res = await resolveTitleUrl(
      svc,
      {
        title: url,
        language: undefined,
        supportsVariant: true,
        variant: undefined,
        supportsRevisionId: true,
        revisionId: undefined,
      },
      ctx,
    );
    expect(res).toMatchObject({ ok: false, reason: 'invalid_title' });
    if (!res.ok) {
      expect(res.message).toContain(SUPPORTED_URL_FORMS);
    }
  });

  it('lets unknown edition subdomains flow into invalid_language (and skips siteinfo on variant paths)', async () => {
    const ctx = createMockContext();
    const wikiRes = await resolveTitleUrl(
      svc,
      {
        title: 'https://xx.wikipedia.org/wiki/Foo',
        language: undefined,
        supportsVariant: false,
        supportsRevisionId: false,
      },
      ctx,
    );
    expect(wikiRes).toMatchObject({ ok: true, title: 'Foo', language: 'xx', fromUrl: true });
    expect(await svc.isUnknownEdition('xx', ctx)).toBe(true);

    const varRes = await resolveTitleUrl(
      svc,
      {
        title: 'https://xx.wikipedia.org/zh-cn/Foo',
        language: undefined,
        supportsVariant: true,
        variant: undefined,
        supportsRevisionId: false,
      },
      ctx,
    );
    expect(varRes).toMatchObject({ ok: false, reason: 'invalid_language' });
  });
});

describe('resolveTitleUrl — edition conflict & alias equivalence', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['https://als.wikipedia.org/wiki/Z%C3%BCrich', 'gsw'],
    ['https://gsw.wikipedia.org/wiki/Z%C3%BCrich', 'als'],
    ['https://no.wikipedia.org/wiki/Oslo', 'nb'],
    ['https://be-tarask.wikipedia.org/wiki/%D0%9C%D1%96%D0%BD%D1%81%D0%BA', 'be-x-old'],
    ['https://zh-yue.wikipedia.org/wiki/%E9%A6%99%E6%B8%AF', 'yue'],
    ['https://fr.wikipedia.org/wiki/Paris', 'FR'],
    ['https://fr.wikipedia.org/wiki/Paris', ''],
    ['https://fr.wikipedia.org/wiki/Paris', undefined],
  ])('accepts compatible URL %s with language %j', async (url, language) => {
    const { svc } = setupRealService();
    const res = await resolveTitleUrl(
      svc,
      {
        title: url,
        language,
        supportsVariant: false,
        supportsRevisionId: false,
      },
      createMockContext(),
    );
    expect(res.ok).toBe(true);
  });

  it('accepts legacy aliases (no/nb, be-tarask/be-x-old) even when sitematrix is unavailable', async () => {
    const { svc } = setupRealService({ sitematrixUnavailable: true });
    const ctx = createMockContext();
    const nbRes = await resolveTitleUrl(
      svc,
      {
        title: 'https://no.wikipedia.org/wiki/Oslo',
        language: 'nb',
        supportsVariant: false,
        supportsRevisionId: false,
      },
      ctx,
    );
    expect(nbRes).toMatchObject({ ok: true, title: 'Oslo', language: 'nb' });

    const beRes = await resolveTitleUrl(
      svc,
      {
        title: 'https://be-tarask.wikipedia.org/wiki/%D0%9C%D1%96%D0%BD%D1%81%D0%BA',
        language: 'be-x-old',
        supportsVariant: false,
        supportsRevisionId: false,
      },
      ctx,
    );
    expect(beRes).toMatchObject({ ok: true, title: 'Мінск', language: 'be-x-old' });
  });

  it.each([
    ['https://fr.wikipedia.org/wiki/Paris', 'en'],
    ['https://de.wikipedia.org/wiki/Berlin', 'fr'],
  ])(
    'fails invalid_language naming both editions for %s with explicit language %j',
    async (url, language) => {
      const { svc } = setupRealService();
      const res = await resolveTitleUrl(
        svc,
        {
          title: url,
          language,
          supportsVariant: true,
          variant: undefined,
          supportsRevisionId: false,
        },
        createMockContext(),
      );
      expect(res).toMatchObject({ ok: false, reason: 'invalid_language' });
      if (!res.ok) {
        expect(res.message).toContain(language);
        expect(res.message).toContain(new URL(url).hostname.split('.')[0]);
      }
    },
  );
});

describe('resolveTitleUrl — variant paths and ?oldid= matrix', () => {
  let svc: WikipediaService;

  beforeEach(() => {
    vi.restoreAllMocks();
    ({ svc } = setupRealService());
  });

  it('extracts variant on variant-supporting tools, matches case-insensitively, rejects conflicts, and ignores on non-variant tools', async () => {
    const ctx = createMockContext();
    const autoVar = await resolveTitleUrl(
      svc,
      {
        title: 'https://zh.m.wikipedia.org/zh-cn/%E8%87%BA%E7%81%A3?oldid=12345#History',
        language: undefined,
        supportsVariant: true,
        variant: undefined,
        supportsRevisionId: true,
        revisionId: undefined,
      },
      ctx,
    );
    expect(autoVar).toEqual({
      ok: true,
      title: '臺灣',
      language: 'zh',
      urlVariant: 'zh-cn',
      revisionId: 12345,
      oldidIgnored: false,
      fromUrl: true,
    });

    const matchedCase = await resolveTitleUrl(
      svc,
      {
        title: 'https://sr.wikipedia.org/SR-EL/%D0%91%D0%B5%D0%BE%D0%B3%D1%80%D0%B0%D0%B4',
        language: 'sr',
        supportsVariant: true,
        variant: 'sr-EL',
        supportsRevisionId: false,
      },
      ctx,
    );
    expect(matchedCase).toMatchObject({
      ok: true,
      title: 'Београд',
      language: 'sr',
      urlVariant: 'sr-el',
    });

    const conflict = await resolveTitleUrl(
      svc,
      {
        title: 'https://zh.wikipedia.org/zh-cn/%E8%87%BA%E7%81%A3',
        language: undefined,
        supportsVariant: true,
        variant: 'zh-tw',
        supportsRevisionId: false,
      },
      ctx,
    );
    expect(conflict).toMatchObject({ ok: false, reason: 'invalid_variant' });
    if (!conflict.ok) {
      expect(conflict.message).toContain('zh-tw');
      expect(conflict.message).toContain('zh-cn');
    }

    const ignoredOnNonVariant = await resolveTitleUrl(
      svc,
      {
        title: 'https://zh.wikipedia.org/zh-cn/%E8%87%BA%E7%81%A3',
        language: undefined,
        supportsVariant: false,
        supportsRevisionId: false,
      },
      ctx,
    );
    expect(ignoredOnNonVariant).toEqual({
      ok: true,
      title: '臺灣',
      language: 'zh',
      oldidIgnored: false,
      fromUrl: true,
    });
  });

  it('handles ?oldid= across revision-supporting and non-revision tools, treating empty oldid= as absent', async () => {
    const ctx = createMockContext();

    // Empty oldid= is treated as absent on both tool kinds.
    const emptyOnRev = await resolveTitleUrl(
      svc,
      {
        title: 'https://en.wikipedia.org/wiki/Seattle?oldid=',
        language: undefined,
        supportsVariant: true,
        variant: undefined,
        supportsRevisionId: true,
        revisionId: undefined,
      },
      ctx,
    );
    expect(emptyOnRev).toMatchObject({ ok: true, title: 'Seattle', oldidIgnored: false });
    if (emptyOnRev.ok) expect(emptyOnRev.revisionId).toBeUndefined();

    const emptyOnNonRev = await resolveTitleUrl(
      svc,
      {
        title: 'https://en.wikipedia.org/wiki/Seattle?oldid=',
        language: undefined,
        supportsVariant: false,
        supportsRevisionId: false,
      },
      ctx,
    );
    expect(emptyOnNonRev).toMatchObject({ ok: true, title: 'Seattle', oldidIgnored: false });

    // Valid oldid populates revisionId and accepts matching explicit revision_id.
    const populated = await resolveTitleUrl(
      svc,
      {
        title: 'https://en.wikipedia.org/wiki/Seattle?oldid=1392448055',
        language: undefined,
        supportsVariant: true,
        variant: undefined,
        supportsRevisionId: true,
        revisionId: '1392448055',
      },
      ctx,
    );
    expect(populated).toMatchObject({ ok: true, title: 'Seattle', revisionId: 1392448055 });

    // Disagreeing explicit revision_id fails invalid_revision_id naming both.
    await expect(
      resolveTitleUrl(
        svc,
        {
          title: 'https://en.wikipedia.org/w/index.php?title=Seattle&oldid=1392448055',
          language: undefined,
          supportsVariant: true,
          variant: undefined,
          supportsRevisionId: true,
          revisionId: 999,
        },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: expect.stringMatching(/999[\s\S]*1392448055/),
      data: { reason: 'invalid_revision_id' },
    });

    // Malformed oldid values fail invalid_revision_id on revision-supporting tools.
    for (const bad of ['abc', '0', '-5', '0123', '9007199254740993']) {
      await expect(
        resolveTitleUrl(
          svc,
          {
            title: `https://en.wikipedia.org/wiki/Seattle?oldid=${bad}`,
            language: undefined,
            supportsVariant: true,
            variant: undefined,
            supportsRevisionId: true,
            revisionId: undefined,
          },
          ctx,
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_revision_id' },
      });
    }

    // Duplicate conflicting oldid params fail invalid_revision_id.
    await expect(
      resolveTitleUrl(
        svc,
        {
          title: 'https://en.wikipedia.org/wiki/Seattle?oldid=10&oldid=20',
          language: undefined,
          supportsVariant: true,
          variant: undefined,
          supportsRevisionId: true,
          revisionId: undefined,
        },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_revision_id' },
    });

    // Non-revision tools ignore oldid and flag oldidIgnored: true without throwing.
    const ignored = await resolveTitleUrl(
      svc,
      {
        title: 'https://en.wikipedia.org/w/index.php?title=Seattle&oldid=1392448055',
        language: undefined,
        supportsVariant: false,
        supportsRevisionId: false,
      },
      ctx,
    );
    expect(ignored).toMatchObject({ ok: true, title: 'Seattle', oldidIgnored: true });
  });
});

describe('resolveTitleUrl — WIKIPEDIA_BASE_URL fixed-host mode', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts configured Wikimedia host + .m. twin, rejects other hosts, and does not infer or conflict-check language', async () => {
    const { svc } = setupRealService({ baseUrl: 'https://fr.wikipedia.org' });
    const ctx = createMockContext();

    // Accepts desktop and mobile twin (with scheme or schemeless); language defaults to "en" (not inferred from host).
    for (const url of [
      'https://fr.wikipedia.org/wiki/Paris',
      'https://fr.m.wikipedia.org/wiki/Paris',
      'fr.m.wikipedia.org/wiki/Paris',
    ]) {
      const res = await resolveTitleUrl(
        svc,
        {
          title: url,
          language: undefined,
          supportsVariant: false,
          supportsRevisionId: false,
        },
        ctx,
      );
      expect(res).toMatchObject({ ok: true, title: 'Paris', language: 'en', fromUrl: true });
    }

    // Explicit different language does NOT conflict in fixed-host mode.
    const explicitLang = await resolveTitleUrl(
      svc,
      {
        title: 'https://fr.wikipedia.org/wiki/Paris',
        language: 'de',
        supportsVariant: false,
        supportsRevisionId: false,
      },
      ctx,
    );
    expect(explicitLang).toMatchObject({ ok: true, title: 'Paris', language: 'de' });

    // Other Wikimedia hosts (including schemeless) and non-Wikimedia hosts are rejected as invalid_title.
    for (const wrong of [
      'https://de.wikipedia.org/wiki/Berlin',
      'de.wikipedia.org/wiki/Berlin',
      'https://en.wikipedia.org/wiki/Seattle',
      'https://example.com/wiki/Paris',
    ]) {
      const rejected = await resolveTitleUrl(
        svc,
        {
          title: wrong,
          language: undefined,
          supportsVariant: false,
          supportsRevisionId: false,
        },
        ctx,
      );
      expect(rejected).toMatchObject({ ok: false, reason: 'invalid_title' });
    }
  });

  it('enforces configured non-Wikimedia host, port, and base path prefix', async () => {
    const { svc } = setupRealService({ baseUrl: 'http://wiki.internal.example:8080/mw/' });
    const ctx = createMockContext();

    const okUrls = [
      'http://wiki.internal.example:8080/mw/wiki/Internal_Doc',
      'wiki.internal.example:8080/mw/wiki/Internal_Doc',
      '//wiki.internal.example:8080/mw/w/index.php?title=Internal+Doc&oldid=7',
    ];
    for (const url of okUrls) {
      const res = await resolveTitleUrl(
        svc,
        {
          title: url,
          language: undefined,
          supportsVariant: true,
          variant: undefined,
          supportsRevisionId: true,
          revisionId: undefined,
        },
        ctx,
      );
      expect(res).toMatchObject({ ok: true, title: 'Internal Doc', language: 'en', fromUrl: true });
    }

    for (const bad of [
      'http://wiki.internal.example:9090/mw/wiki/Internal_Doc',
      'http://wiki.internal.example:8080/wiki/Internal_Doc',
      'http://wiki.internal.example:8080/mw2/wiki/Internal_Doc',
      'https://en.wikipedia.org/wiki/Seattle',
    ]) {
      const res = await resolveTitleUrl(
        svc,
        {
          title: bad,
          language: undefined,
          supportsVariant: false,
          supportsRevisionId: false,
        },
        ctx,
      );
      expect(res).toMatchObject({ ok: false, reason: 'invalid_title' });
    }
  });
});

describe('resolveTitleUrl — linear-time scaling under thread CPU', () => {
  const stubSvc: TitleUrlLookups = {
    baseUrl: undefined,
    isUnknownEdition: async () => false,
    resolveVariant: async () => ({ ok: false, variants: [] }),
  };

  async function cpuMs(title: string): Promise<number> {
    const ctx = createMockContext();
    await resolveTitleUrl(
      stubSvc,
      { title, language: undefined, supportsVariant: false, supportsRevisionId: false },
      ctx,
    );
    let fastest = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 5; run++) {
      const started = process.threadCpuUsage();
      await resolveTitleUrl(
        stubSvc,
        { title, language: undefined, supportsVariant: false, supportsRevisionId: false },
        ctx,
      );
      const used = process.threadCpuUsage(started);
      fastest = Math.min(fastest, (used.user + used.system) / 1000);
    }
    return fastest;
  }

  async function expectLinear(shape: (size: number) => string, from: number): Promise<void> {
    const samples: number[] = [];
    for (let size = from; size <= from * 64; size *= 2) {
      const ms = await cpuMs(shape(size));
      expect(ms).toBeLessThan(1_000);
      samples.push(ms);
    }
    expect((samples.at(-1) as number) / Math.max(samples[0] as number, 0.05)).toBeLessThan(256);
  }

  it.each([
    [
      'long /wiki/ title with underscores',
      (n: number) => `https://en.wikipedia.org/wiki/${'Foo_Bar_'.repeat(Math.ceil(n / 8))}`,
    ],
    [
      'long non-matching BCP-47 hyphenated first segment',
      (n: number) => `https://en.wikipedia.org/${'a-'.repeat(Math.ceil(n / 2))}!/Title`,
    ],
    [
      'long plain title with repeated separators and no URL prefix',
      (n: number) => `${'alpha/beta '.repeat(Math.ceil(n / 11))}#tail`,
    ],
    [
      'long repeated query parameters on /w/index.php',
      (n: number) =>
        `https://en.wikipedia.org/w/index.php?title=Seattle${'&x=1'.repeat(Math.ceil(n / 4))}`,
    ],
  ])(
    'scales linearly on %s',
    async (_name, shape) => {
      await expectLinear(shape, 5_000);
    },
    0,
  );
});
