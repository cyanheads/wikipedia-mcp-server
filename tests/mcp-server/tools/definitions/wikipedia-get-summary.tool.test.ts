/**
 * @fileoverview Tests for wikipedia_get_summary tool.
 * @module tests/mcp-server/tools/definitions/wikipedia-get-summary.tool.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  createFetchMock,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { wikipediaGetSummary } from '@/mcp-server/tools/definitions/wikipedia-get-summary.tool.js';
import {
  getWikipediaService,
  initWikipediaService,
} from '@/services/wikipedia/wikipedia-service.js';
import { parseTargets, readBackText } from '../../../helpers/commonmark.js';
import { mercurySummary } from '../../../helpers/list-fixtures.js';
import { mockWikipediaService } from '../../../helpers/wikipedia-service-mock.js';
import { ZH_VARIANTS } from '../../../helpers/zh-variants.js';

/** The joined text of every text block format() returns. */
function renderText(output: Parameters<NonNullable<typeof wikipediaGetSummary.format>>[0]): string {
  return wikipediaGetSummary.format!(output)
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('');
}

/** A StorageService stand-in for the edition index, which the stubbed fetch never needs. */
function fakeStorage(): StorageService {
  return { get: async () => null, set: async () => undefined } as unknown as StorageService;
}

const mockSummary = {
  title: 'Python (programming language)',
  pageType: 'article',
  pageid: 23862,
  wikidataQid: 'Q28865',
  description: 'General-purpose programming language',
  extract: 'Python is a high-level, general-purpose programming language.',
  thumbnailUrl:
    'https://upload.wikimedia.org/wikipedia/commons/thumb/c/c3/Python-logo-notext.svg/100px-Python-logo-notext.svg.png',
  redirect: { kind: 'none' },
};

describe('wikipediaGetSummary', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    // Baseline stub so the pre-fetch edition guard resolves offline; tests that need
    // domain methods call mockWikipediaService again with their own.
    mockWikipediaService();
  });

  it('returns summary fields for a valid article', async () => {
    mockWikipediaService({
      getSummary: vi.fn().mockResolvedValue(mockSummary),
    });

    const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
    const input = wikipediaGetSummary.input.parse({ title: 'Python (programming language)' });
    const result = await wikipediaGetSummary.handler(input, ctx);

    expect(result.title).toBe('Python (programming language)');
    expect(result.page_type).toBe('article');
    expect(result.pageid).toBe(23862);
    expect(result.wikibase_item).toBe('Q28865');
    expect(result.description).toBe('General-purpose programming language');
    expect(result.extract).toBe('Python is a high-level, general-purpose programming language.');
    expect(result.thumbnail_url).toContain('wikimedia');
    expect(result.language).toBe('en');
  });

  it('resolves a real edition the hand-maintained allowlist rejected (issue #26)', async () => {
    const getSummaryFn = vi
      .fn()
      .mockResolvedValue({ ...mockSummary, title: 'Ayiti', extract: 'Ayiti se yon peyi.' });
    mockWikipediaService({ getSummary: getSummaryFn });

    const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
    // ht.wikipedia.org answers HTTP 200 and wikipedia_get_languages advertises "ht", but the
    // allowlist called it nonexistent.
    const input = wikipediaGetSummary.input.parse({ title: 'Ayiti', language: 'ht' });
    const result = await wikipediaGetSummary.handler(input, ctx);

    expect(getSummaryFn).toHaveBeenCalledWith('Ayiti', 'ht', ctx, undefined);
    expect(result.language).toBe('ht');
  });

  it('resolves the "simple" edition, whose code is longer than three letters (issue #26)', async () => {
    const getSummaryFn = vi
      .fn()
      .mockResolvedValue({ ...mockSummary, title: 'Python (programming language)' });
    mockWikipediaService({ getSummary: getSummaryFn });

    const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
    const input = wikipediaGetSummary.input.parse({
      title: 'Python (programming language)',
      language: 'simple',
    });
    const result = await wikipediaGetSummary.handler(input, ctx);

    expect(getSummaryFn).toHaveBeenCalledWith(
      'Python (programming language)',
      'simple',
      ctx,
      undefined,
    );
    expect(result.language).toBe('simple');
  });

  it('rejects the phantom "hat" code up front with no URL in the message (issue #26)', async () => {
    const getSummaryFn = vi.fn().mockResolvedValue(mockSummary);
    mockWikipediaService({ getSummary: getSummaryFn });

    const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
    const input = wikipediaGetSummary.input.parse({ title: 'Ayiti', language: 'hat' });
    // `handler` is declared `Promise<T> | T`, so normalize before attaching a rejection handler.
    const rejection = await Promise.resolve(wikipediaGetSummary.handler(input, ctx)).then(
      () => undefined,
      (err: unknown) => err as { message: string; data: { reason: string } },
    );

    expect(rejection?.data.reason).toBe('invalid_language');
    // The guard exists to stop a bogus subdomain from being retried into a URL-leaking error.
    expect(rejection?.message).not.toMatch(/https?:\/\//);
    expect(getSummaryFn).not.toHaveBeenCalled();
  });

  it('surfaces disambiguation page_type without throwing', async () => {
    mockWikipediaService({
      getSummary: vi.fn().mockResolvedValue({
        ...mockSummary,
        title: 'Python',
        pageType: 'disambiguation',
        wikidataQid: undefined,
        thumbnailUrl: undefined,
      }),
    });

    const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
    const input = wikipediaGetSummary.input.parse({ title: 'Python' });
    const result = await wikipediaGetSummary.handler(input, ctx);

    expect(result.page_type).toBe('disambiguation');
  });

  it('handles sparse upstream (no thumbnail, no QID)', async () => {
    mockWikipediaService({
      getSummary: vi.fn().mockResolvedValue({
        ...mockSummary,
        wikidataQid: undefined,
        thumbnailUrl: undefined,
        description: undefined,
      }),
    });

    const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
    const input = wikipediaGetSummary.input.parse({ title: 'SomePage' });
    const result = await wikipediaGetSummary.handler(input, ctx);

    expect(result.wikibase_item).toBeUndefined();
    expect(result.thumbnail_url).toBeUndefined();
    expect(result.description).toBeUndefined();
  });

  it('format renders title, page_type, extract, and optional fields', () => {
    const output = {
      title: 'Python',
      page_type: 'article',
      pageid: 23862,
      wikibase_item: 'Q28865',
      description: 'A language',
      extract: 'Python is a language.',
      thumbnail_url: 'https://example.com/img.png',
      language: 'en',
    };
    const blocks = wikipediaGetSummary.format!(output);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('Python');
    expect(text).toContain('article');
    expect(text).toContain('Q28865');
    expect(text).toContain('23862');
    expect(text).toContain('Python is a language.');
    expect(text).toContain('**Thumbnail:** ![Python](<https://example.com/img.png>)');
  });

  it('format renders correctly without optional fields', () => {
    const output = {
      title: 'Test',
      page_type: 'disambiguation',
      pageid: undefined,
      wikibase_item: undefined,
      description: undefined,
      extract: 'Test may refer to many things.',
      thumbnail_url: undefined,
      language: 'en',
    };
    const blocks = wikipediaGetSummary.format!(output);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('disambiguation');
    expect(text).toContain('Test may refer to many things.');
  });

  it('throws invalid_language with data.reason when language code is malformed (issue #5)', async () => {
    const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
    const input = wikipediaGetSummary.input.parse({ title: 'Python', language: 'INVALID!!' });
    await expect(wikipediaGetSummary.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_language' },
    });
  });

  it('throws invalid_language with data.reason for a nonexistent edition (issue #18)', async () => {
    const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
    const input = wikipediaGetSummary.input.parse({ title: 'Python', language: 'zz' });
    await expect(wikipediaGetSummary.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_language' },
    });
  });

  it('throws not_found with data.reason when article is missing (issue #12)', async () => {
    const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
    mockWikipediaService({
      getSummary: vi
        .fn()
        .mockRejectedValue(
          notFound('No Wikipedia article found for "ZZZMissing" in language "en".'),
        ),
    });

    const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
    const input = wikipediaGetSummary.input.parse({ title: 'ZZZMissing' });
    await expect(wikipediaGetSummary.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('throws not_found with data.reason for a blank title (issue #20)', async () => {
    const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
    const input = wikipediaGetSummary.input.parse({ title: '' });
    await expect(wikipediaGetSummary.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('throws not_found with data.reason for a whitespace-only title (issue #20)', async () => {
    const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
    const input = wikipediaGetSummary.input.parse({ title: '   ' });
    await expect(wikipediaGetSummary.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('refuses a title MediaWiki cannot name a page with, before any call (issue #42)', async () => {
    const getSummaryFn = vi.fn();
    mockWikipediaService({ getSummary: getSummaryFn });

    for (const title of ['Cat|Dog', 'Foo[bar]', 'A{b}']) {
      const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
      const rejection = await Promise.resolve(
        wikipediaGetSummary.handler(wikipediaGetSummary.input.parse({ title }), ctx),
      ).then(
        () => undefined,
        (err: unknown) => err as { message: string; data: { reason: string } },
      );

      expect(rejection?.data.reason).toBe('invalid_title');
      // Nothing is fetched, so no retry cycle and no fetch URL in the message.
      expect(rejection?.message).not.toMatch(/https?:\/\//);
    }
    expect(getSummaryFn).not.toHaveBeenCalled();
  });

  it('accepts a fragment title and titles that only look illegal (issue #42)', async () => {
    const getSummaryFn = vi.fn().mockResolvedValue(mockSummary);
    mockWikipediaService({ getSummary: getSummaryFn });

    for (const title of [
      'Python (programming language)#History',
      '100% Cat',
      'A_B',
      'A+B',
      ':Cat',
    ]) {
      const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
      await wikipediaGetSummary.handler(wikipediaGetSummary.input.parse({ title }), ctx);
      expect(getSummaryFn).toHaveBeenCalledWith(title, 'en', ctx, undefined);
    }
  });

  it('describes the extract as the truncated fragment it is (issue #40)', () => {
    // The REST extract runs 7–54% of the lead across sampled articles; promising a 2–4 paragraph
    // intro sent agents here for text this tool never returns.
    expect(wikipediaGetSummary.description).not.toMatch(/2–4 paragraph|2-4 paragraph/);
    // The full lead has a documented path now, and the description points at it.
    expect(wikipediaGetSummary.description).toContain('section_index');
  });

  it('passes non-default language to service', async () => {
    const getSummaryFn = vi.fn().mockResolvedValue({ ...mockSummary, title: 'Python (langage)' });
    mockWikipediaService({
      getSummary: getSummaryFn,
    });

    const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
    const input = wikipediaGetSummary.input.parse({ title: 'Python (langage)', language: 'fr' });
    const result = await wikipediaGetSummary.handler(input, ctx);

    expect(getSummaryFn).toHaveBeenCalledWith('Python (langage)', 'fr', ctx, undefined);
    expect(result.language).toBe('fr');
  });

  it('format output does not expose secrets or env var names', () => {
    const output = {
      title: 'Test Article',
      page_type: 'article',
      pageid: 1,
      extract: 'Some content.',
      language: 'en',
    };
    const blocks = wikipediaGetSummary.format!(output);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).not.toMatch(/WIKIPEDIA_USER_AGENT|WIKIPEDIA_BASE_URL|process\.env/i);
    expect(text).not.toMatch(/Bearer\s+\S+|Authorization:/i);
  });

  it('handles unicode article title without error', async () => {
    const getSummaryFn = vi.fn().mockResolvedValue({
      ...mockSummary,
      title: 'Tōkyō Tawā',
    });
    mockWikipediaService({
      getSummary: getSummaryFn,
    });

    const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
    const input = wikipediaGetSummary.input.parse({ title: 'Tōkyō Tawā' });
    const result = await wikipediaGetSummary.handler(input, ctx);
    expect(result.title).toBe('Tōkyō Tawā');
  });

  describe('coordinates, URL, and revision passthrough (issue #44)', () => {
    const geotagged = {
      title: 'Eiffel Tower',
      pageType: 'standard',
      pageid: 9232,
      wikidataQid: 'Q243',
      description: 'Tower in Paris, France',
      extract: 'The Eiffel Tower is a wrought-iron lattice tower in Paris.',
      thumbnailUrl: undefined,
      latitude: 48.85822222,
      longitude: 2.2945,
      url: 'https://en.wikipedia.org/wiki/Eiffel_Tower',
      revisionId: '1374916289',
      lastModified: '2026-09-14T20:37:52Z',
      redirect: { kind: 'none' },
    };

    it('surfaces all five fields on the structured result', async () => {
      mockWikipediaService({ getSummary: vi.fn().mockResolvedValue(geotagged) });

      const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
      const input = wikipediaGetSummary.input.parse({ title: 'Eiffel Tower' });
      const result = wikipediaGetSummary.output.parse(
        await wikipediaGetSummary.handler(input, ctx),
      );

      expect(result.latitude).toBe(48.85822222);
      expect(result.longitude).toBe(2.2945);
      expect(result.url).toBe('https://en.wikipedia.org/wiki/Eiffel_Tower');
      expect(result.revision_id).toBe('1374916289');
      expect(result.last_modified).toBe('2026-09-14T20:37:52Z');
    });

    it('omits latitude and longitude for an article that is not geotagged', async () => {
      mockWikipediaService({
        getSummary: vi.fn().mockResolvedValue({
          ...geotagged,
          title: 'Vantablack',
          latitude: undefined,
          longitude: undefined,
        }),
      });

      const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
      const input = wikipediaGetSummary.input.parse({ title: 'Vantablack' });
      const result = wikipediaGetSummary.output.parse(
        await wikipediaGetSummary.handler(input, ctx),
      );

      expect(result.latitude).toBeUndefined();
      expect(result.longitude).toBeUndefined();
      // The citation fields do not depend on the coordinate.
      expect(result.url).toBe('https://en.wikipedia.org/wiki/Eiffel_Tower');
      expect(result.revision_id).toBe('1374916289');
    });

    it('format renders all five and names the nearby chain', () => {
      const text = wikipediaGetSummary.format!({
        title: 'Eiffel Tower',
        page_type: 'standard',
        pageid: 9232,
        extract: 'A tower in Paris.',
        latitude: 48.85822222,
        longitude: 2.2945,
        url: 'https://en.wikipedia.org/wiki/Eiffel_Tower',
        revision_id: '1374916289',
        last_modified: '2026-09-14T20:37:52Z',
        language: 'en',
      })
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('');

      expect(text).toContain('48.85822222');
      expect(text).toContain('2.2945');
      expect(text).toContain(
        '\n**URL:** [en.wikipedia.org](<https://en.wikipedia.org/wiki/Eiffel_Tower>)\n',
      );
      expect(text).toContain('1374916289');
      expect(text).toContain('2026-09-14T20:37:52Z');
      expect(text).toContain('wikipedia_search_nearby');
    });

    it('format omits the coordinate lines when the article is not geotagged', () => {
      const text = wikipediaGetSummary.format!({
        title: 'Vantablack',
        page_type: 'standard',
        extract: 'A class of super-black coatings.',
        url: 'https://en.wikipedia.org/wiki/Vantablack',
        revision_id: '1372000000',
        last_modified: '2026-08-01T00:00:00Z',
        language: 'en',
      })
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('');

      expect(text).not.toContain('Latitude');
      expect(text).not.toContain('Longitude');
      expect(text).not.toContain('wikipedia_search_nearby');
      expect(text).toContain(
        '\n**URL:** [en.wikipedia.org](<https://en.wikipedia.org/wiki/Vantablack>)\n',
      );
    });

    it('names wikipedia_search_nearby in both coordinate descriptions', () => {
      const shape = wikipediaGetSummary.output.shape;
      expect(shape.latitude.description).toContain('wikipedia_search_nearby');
      expect(shape.longitude.description).toContain('wikipedia_search_nearby');
      expect(wikipediaGetSummary.description).toContain('wikipedia_search_nearby');
    });
  });

  it('escapes markdown-active upstream text in format() and leaves the structured value raw (issue #43)', () => {
    const extract =
      'The markup text <title>This is a title</title> defines the browser page title.\nItalic text may be implemented by _underscores_ or *single-asterisks*.\n# Not a heading';
    const output = {
      title: 'HTML <element>',
      page_type: 'standard',
      pageid: 13782,
      description: 'markup *language*',
      extract,
      language: 'en',
    };
    const text = wikipediaGetSummary.format!(output)
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');

    expect(text).toContain('\\<title\\>');
    expect(text).toContain('\\_underscores\\_');
    expect(text).toContain('\\*single-asterisks\\*');
    expect(text).toContain('\\# Not a heading');
    expect(text).toContain('HTML \\<element\\>');
    expect(text).toContain('markup \\*language\\*');
    expect(text).not.toContain('<title>');
    expect(output.extract).toBe(extract);
    expect(output.title).toBe('HTML <element>');
  });

  it('escapes line-leading list markers and pipes in the extract (characterization)', () => {
    const text = renderText({
      title: 'Mercury',
      page_type: 'disambiguation',
      extract: 'Mercury may refer to:\n- Mercury (planet)\n1. First | second',
      language: 'en',
    });
    expect(text).toContain('Mercury may refer to:\n\\- Mercury (planet)\n1\\. First \\| second');
  });

  describe('end to end through the real service (characterization)', () => {
    beforeEach(() => {
      vi.restoreAllMocks();
      initWikipediaService({} as AppConfig, fakeStorage(), 'wikipedia-mcp-server/test');
      const svc = getWikipediaService();
      vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue({
        hosts: { en: 'https://en.wikipedia.org' },
        fetchedAt: '2026-09-22T00:00:00.000Z',
      });
      vi.spyOn(svc, 'restGet').mockResolvedValue({
        type: 'standard',
        title: 'Eiffel Tower',
        pageid: 9232,
        wikibase_item: 'Q243',
        description: 'Tower in Paris, France',
        extract: 'The Eiffel Tower is a wrought-iron lattice tower in Paris.',
        extract_html: '<p>The <b>Eiffel Tower</b> is a wrought-iron lattice tower in Paris.</p>',
        thumbnail: { source: 'https://upload.wikimedia.org/eiffel.jpg' },
        coordinates: { lat: 48.85822222, lon: 2.2945 },
        content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Eiffel_Tower' } },
        revision: '1374916289',
        timestamp: '2026-09-14T20:37:52Z',
      });
    });

    it('maps every summary field onto structuredContent and content[]', async () => {
      const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
      const input = wikipediaGetSummary.input.parse({ title: 'Eiffel Tower' });
      const result = wikipediaGetSummary.output.parse(
        await wikipediaGetSummary.handler(input, ctx),
      );

      expect(result).toEqual({
        title: 'Eiffel Tower',
        page_type: 'standard',
        pageid: 9232,
        wikibase_item: 'Q243',
        description: 'Tower in Paris, France',
        extract: 'The Eiffel Tower is a wrought-iron lattice tower in Paris.',
        thumbnail_url: 'https://upload.wikimedia.org/eiffel.jpg',
        latitude: 48.85822222,
        longitude: 2.2945,
        url: 'https://en.wikipedia.org/wiki/Eiffel_Tower',
        revision_id: '1374916289',
        revision_url: 'https://en.wikipedia.org/w/index.php?oldid=1374916289',
        last_modified: '2026-09-14T20:37:52Z',
        language: 'en',
      });
      expect(renderText(result)).toBe(
        [
          '# Eiffel Tower',
          '*Tower in Paris, France*',
          '**Type:** standard | **Language:** en',
          '**Page ID:** 9232',
          '**Wikidata QID:** Q243',
          '**Thumbnail:** ![Eiffel Tower](<https://upload.wikimedia.org/eiffel.jpg>)',
          '**URL:** [en.wikipedia.org](<https://en.wikipedia.org/wiki/Eiffel_Tower>)',
          '**Latitude:** 48.85822222',
          '**Longitude:** 2.2945',
          '**Nearby:** pass latitude and longitude to wikipedia_search_nearby for other notable articles around this point.',
          '**Revision ID:** 1374916289',
          '**Revision URL:** [en.wikipedia.org](<https://en.wikipedia.org/w/index.php?oldid=1374916289>)',
          '**Last modified:** 2026-09-14T20:37:52Z',
          '',
          'The Eiffel Tower is a wrought-iron lattice tower in Paris.',
        ].join('\n'),
      );
    });
  });

  describe('superscripts from extract_html (issue #48)', () => {
    beforeEach(() => {
      vi.restoreAllMocks();
      initWikipediaService({} as AppConfig, fakeStorage(), 'wikipedia-mcp-server/test');
      const svc = getWikipediaService();
      vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue({
        hosts: { en: 'https://en.wikipedia.org' },
        fetchedAt: '2026-09-22T00:00:00.000Z',
      });
      vi.spyOn(svc, 'restGet').mockResolvedValue({
        type: 'standard',
        title: 'Avogadro constant',
        pageid: 41545,
        extract:
          'The Avogadro constant, commonly denoted NA, has the exact value 6.02214076×1023 mol−1.',
        extract_html:
          '<p>The <b>Avogadro constant</b>, commonly denoted <span class="texhtml "><b><i>N</i><sub>A</sub></b></span>, has the exact value <span class="nowrap">6.022<span>140</span><span>76</span><span>×</span>10<sup>23</sup> mol<sup>−1</sup></span>.</p>',
        content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Avogadro_constant' } },
        revision: '1360615018',
        timestamp: '2026-06-22T16:08:35Z',
      });
    });

    it('keeps exponents apart from their digits in structuredContent and content[]', async () => {
      const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
      const input = wikipediaGetSummary.input.parse({ title: 'Avogadro constant' });
      const result = wikipediaGetSummary.output.parse(
        await wikipediaGetSummary.handler(input, ctx),
      );

      expect(result.extract).toBe(
        'The Avogadro constant, commonly denoted N_A, has the exact value 6.02214076×10²³ mol⁻¹.',
      );
      expect(renderText(result)).toContain(
        '\nThe Avogadro constant, commonly denoted N\\_A, has the exact value 6.02214076×10²³ mol⁻¹.',
      );
      // The #44 citation fields are unaffected.
      expect(result.url).toBe('https://en.wikipedia.org/wiki/Avogadro_constant');
      expect(result.revision_id).toBe('1360615018');
      expect(result.last_modified).toBe('2026-06-22T16:08:35Z');
    });
  });

  describe('a disambiguation list from extract_html (#81)', () => {
    beforeEach(() => {
      vi.restoreAllMocks();
      initWikipediaService({} as AppConfig, fakeStorage(), 'wikipedia-mcp-server/test');
      const svc = getWikipediaService();
      vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue({
        hosts: { en: 'https://en.wikipedia.org' },
        fetchedAt: '2026-09-22T00:00:00.000Z',
      });
      vi.spyOn(svc, 'restGet').mockResolvedValue(mercurySummary());
    });

    it('keeps each entry behind its bullet in structuredContent, escaped in content[]', async () => {
      const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
      const input = wikipediaGetSummary.input.parse({ title: 'Mercury' });
      const result = wikipediaGetSummary.output.parse(
        await wikipediaGetSummary.handler(input, ctx),
      );

      const list =
        '- Mercury (planet), the closest planet to the Sun\n- Mercury (element), a chemical element\n- Mercury (mythology), a Roman deity';
      expect(result.extract).toBe(`Mercury most commonly refers to:\n\n${list}`);
      const text = renderText(result);
      expect(text).toContain(
        `\nMercury most commonly refers to:\n\n${list.replaceAll('- ', '\\- ')}`,
      );
      expect(readBackText(text.slice(text.indexOf('Mercury most commonly')))).toBe(result.extract);
    });
  });

  it('passes a fenced code block the renderer wrote into content[] raw, escaping the prose around it', () => {
    const text = renderText({
      title: 'Hello',
      page_type: 'standard',
      extract: 'A <tiny> program:\n\n```\nif n < 0:\n    x *= 2\n```',
      language: 'en',
    });
    expect(text).toContain('A \\<tiny\\> program:\n\n```\nif n < 0:\n    x *= 2\n```');
  });

  it('links the URL and shows the thumbnail so CommonMark reads both back byte for byte (#78)', async () => {
    const url = 'https://en.wikipedia.org/wiki/M*A*S*H_(TV_series)';
    const thumbnail =
      'https://upload.wikimedia.org/wikipedia/en/thumb/0/0f/M*A*S*H_-_title_card.jpg/330px-M*A*S*H_-_title_card.jpg';
    mockWikipediaService({
      getSummary: vi.fn().mockResolvedValue({
        title: 'M*A*S*H (TV series)',
        pageType: 'standard',
        extract: 'M*A*S*H is an American war comedy television series.',
        thumbnailUrl: thumbnail,
        url,
        redirect: { kind: 'none' },
      }),
    });
    const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
    const input = wikipediaGetSummary.input.parse({ title: 'M*A*S*H (TV series)' });
    const result = wikipediaGetSummary.output.parse(await wikipediaGetSummary.handler(input, ctx));

    expect(result.url).toBe(url);
    expect(result.thumbnail_url).toBe(thumbnail);
    const text = renderText(result);
    expect(parseTargets(text)).toEqual([
      { kind: 'image', href: thumbnail, text: 'M*A*S*H (TV series)' },
      { kind: 'link', href: url, text: 'en.wikipedia.org' },
    ]);
    expect(text).toContain(`**Thumbnail:** ![M\\*A\\*S\\*H (TV series)](<${thumbnail}>)\n`);
    expect(text).toContain(`**URL:** [en.wikipedia.org](<${url}>)\n`);
  });

  it('non-McpError from service propagates without wrapping', async () => {
    mockWikipediaService({
      getSummary: vi.fn().mockRejectedValue(new TypeError('Unexpected upstream shape')),
    });

    const ctx = createMockContext({ errors: wikipediaGetSummary.errors });
    const input = wikipediaGetSummary.input.parse({ title: 'Python' });
    await expect(wikipediaGetSummary.handler(input, ctx)).rejects.toThrow(
      'Unexpected upstream shape',
    );
  });
});

describe('wikipedia_get_summary — redirects through the real service (issue #86)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, fakeStorage(), 'wikipedia-mcp-server/test');
    vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
      hosts: { en: 'https://en.wikipedia.org' },
      fetchedAt: '2026-11-11T00:00:00.000Z',
    });
  });

  /** REST's summary of Seine, trimmed from a live capture — its answer for an alias of Seine too. */
  const SEINE_REST = {
    type: 'standard',
    title: 'Seine',
    pageid: 54006,
    wikibase_item: 'Q1471',
    description: 'Major river in northern France',
    extract: 'The Seine is a river in northern France.',
    extract_html: '<p>The <b>Seine</b> is a river in northern France.</p>',
    coordinates: { lat: 49.43388889, lon: 0.20666667 },
    content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Seine' } },
    revision: '1384649318',
    timestamp: '2026-11-09T09:42:16Z',
  };

  /** The tool's answer for SEINE_REST before redirects were reported, on each surface. */
  const SEINE_OUTPUT = {
    title: 'Seine',
    page_type: 'standard',
    pageid: 54006,
    wikibase_item: 'Q1471',
    description: 'Major river in northern France',
    extract: 'The Seine is a river in northern France.',
    latitude: 49.43388889,
    longitude: 0.20666667,
    url: 'https://en.wikipedia.org/wiki/Seine',
    revision_id: '1384649318',
    revision_url: 'https://en.wikipedia.org/w/index.php?oldid=1384649318',
    last_modified: '2026-11-09T09:42:16Z',
    language: 'en',
  };
  const SEINE_HEAD = [
    '# Seine',
    '*Major river in northern France*',
    '**Type:** standard | **Language:** en',
  ];
  const SEINE_TAIL = [
    '**Page ID:** 54006',
    '**Wikidata QID:** Q1471',
    '**URL:** [en.wikipedia.org](<https://en.wikipedia.org/wiki/Seine>)',
    '**Latitude:** 49.43388889',
    '**Longitude:** 0.20666667',
    '**Nearby:** pass latitude and longitude to wikipedia_search_nearby for other notable articles around this point.',
    '**Revision ID:** 1384649318',
    '**Revision URL:** [en.wikipedia.org](<https://en.wikipedia.org/w/index.php?oldid=1384649318>)',
    '**Last modified:** 2026-11-09T09:42:16Z',
    '',
    'The Seine is a river in northern France.',
  ];
  const SEINE_TEXT = [...SEINE_HEAD, ...SEINE_TAIL].join('\n');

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
            line: '2018 Paris flood',
            number: '4.2',
            index: '7',
            anchor: '2018_Paris_flood',
          },
        ],
      },
    },
  };

  const UNCHECKED =
    'The redirect could not be checked because the lookup was unavailable, so redirected_from and redirect_section may be missing. Call wikipedia_get_sections with the same title to see the redirect.';
  const SECTION_LEAD =
    'This title redirects to a section of the article, named in redirect_section; the extract summarizes the whole article.';

  /** Answer the REST summary with `rest` and the redirect lookup with `lookup`, at the fetch seam. */
  function stub(rest: unknown, lookup: (request: Request) => Response | Promise<Response>) {
    const http = createFetchMock([
      {
        match: (request) => new URL(request.url).pathname.startsWith('/api/rest_v1/page/summary/'),
        respond: () => Response.json(rest),
      },
      {
        match: (request) => {
          const url = new URL(request.url);
          return url.pathname === '/w/api.php' && url.searchParams.get('action') === 'parse';
        },
        respond: lookup,
      },
    ]);
    http.install();
    onTestFinished(() => {
      http.restore();
    });
    return http;
  }

  const contentText = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('');

  it('answers an ordinary title with the one REST request and no redirect fields (characterization)', async () => {
    const http = stub(SEINE_REST, () => Response.json(PARIS_FLOOD_TOC));
    const result = await runToolContract(wikipediaGetSummary, { title: 'Seine' });
    expect(result.structuredContent).toEqual(SEINE_OUTPUT);
    expect(contentText(result)).toBe(SEINE_TEXT);
    expect(http.calls).toHaveLength(1);
  });

  it('reports a section redirect and the section_index to read it on both surfaces', async () => {
    const http = stub(SEINE_REST, () => Response.json(PARIS_FLOOD_TOC));
    const result = await runToolContract(wikipediaGetSummary, { title: '2018 Paris flood' });
    const notice = `${SECTION_LEAD} Read that section with wikipedia_get_article and section_index: 7.`;

    expect(result.structuredContent).toEqual({
      ...SEINE_OUTPUT,
      redirected_from: '2018 Paris flood',
      redirect_section: '2018 Paris flood',
      notice,
    });
    expect(contentText(result)).toBe(
      `${[...SEINE_HEAD, '**Redirected from:** 2018 Paris flood', '**Redirect section:** 2018 Paris flood', ...SEINE_TAIL].join('\n')}\n\n> ${notice}`,
    );
    expect(http.calls).toHaveLength(2);
  });

  it('points to wikipedia_get_sections, naming no index, when no anchor matches the fragment', async () => {
    stub(SEINE_REST, () =>
      Response.json({
        parse: {
          ...PARIS_FLOOD_TOC.parse,
          redirects: [{ from: 'Seine in art', to: 'Seine', tofragment: 'The *Seine* in art' }],
        },
      }),
    );
    const result = await runToolContract(wikipediaGetSummary, { title: 'Seine in art' });
    const notice = `${SECTION_LEAD} Call wikipedia_get_sections to find that section's section_index.`;

    expect(result.structuredContent).toEqual({
      ...SEINE_OUTPUT,
      redirected_from: 'Seine in art',
      redirect_section: 'The *Seine* in art',
      notice,
    });
    expect(notice).not.toMatch(/section_index: \d/);
    expect(result.structuredContent).not.toHaveProperty('redirect_section_index');
    // The fragment is upstream text: escaped in content[], raw in structuredContent.
    expect(contentText(result)).toContain('\n**Redirect section:** The \\*Seine\\* in art\n');
    expect(contentText(result)).toContain(`\n\n> ${notice}`);
  });

  it('reports a plain redirect with no section field and no notice', async () => {
    stub(
      {
        type: 'standard',
        title: 'New York City',
        pageid: 645042,
        extract: 'New York City is the most populous city in the United States.',
        content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/New_York_City' } },
      },
      () =>
        Response.json({
          parse: { title: 'New York City', redirects: [{ from: 'NYC', to: 'New York City' }] },
        }),
    );
    const result = await runToolContract(wikipediaGetSummary, { title: 'NYC' });
    expect(result.structuredContent).toEqual({
      title: 'New York City',
      redirected_from: 'NYC',
      page_type: 'standard',
      pageid: 645042,
      extract: 'New York City is the most populous city in the United States.',
      url: 'https://en.wikipedia.org/wiki/New_York_City',
      language: 'en',
    });
    expect(contentText(result)).toContain(
      '**Type:** standard | **Language:** en\n**Redirected from:** NYC\n**Page ID:** 645042\n',
    );
    expect(contentText(result)).not.toContain('Redirect section');
  });

  it('joins the empty-extract and unchecked-redirect notices into one', async () => {
    stub(
      {
        type: 'no-extract',
        title: 'Category:Physics',
        pageid: 44,
        extract: '',
        content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Category%3APhysics' } },
      },
      () => new Response('Service Unavailable', { status: 503 }),
    ).route({
      // A colon title is checked for a namespace that holds no pages before REST (issue #87).
      match: (request) => new URL(request.url).searchParams.get('action') === 'query',
      respond: () =>
        Response.json({ query: { pages: [{ pageid: 44, ns: 14, title: 'Category:Physics' }] } }),
    });
    const result = await runToolContract(wikipediaGetSummary, { title: 'category:physics' });
    const notice = `This page has no summary extract. Open its canonical URL, or try wikipedia_get_article with section_index: 0. Namespace pages may contain documentation or descriptive text rather than article prose; a readable lead is not guaranteed. ${UNCHECKED}`;

    expect(result.structuredContent).toEqual({
      title: 'Category:Physics',
      page_type: 'no-extract',
      pageid: 44,
      extract: '',
      url: 'https://en.wikipedia.org/wiki/Category:Physics',
      language: 'en',
      notice,
    });
    expect(contentText(result)).toContain(`\n\n> ${notice}`);
  });

  /**
   * Every way the best-effort lookup can fail. Each leaves the summary as it was before redirects
   * were reported, plus the one notice — never an error, and never the article reported missing.
   */
  const LOOKUP_FAILURES: Array<{ name: string; respond: () => Response | Promise<Response> }> = [
    { name: 'HTTP 404', respond: () => new Response('Not Found', { status: 404 }) },
    { name: 'HTTP 403', respond: () => new Response('Forbidden', { status: 403 }) },
    {
      name: 'HTTP 429 with a long Retry-After',
      respond: () =>
        new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '120' } }),
    },
    { name: 'HTTP 400', respond: () => new Response('Bad Request', { status: 400 }) },
    { name: 'HTTP 410', respond: () => new Response('Gone', { status: 410 }) },
    { name: 'HTTP 422', respond: () => new Response('Unprocessable Content', { status: 422 }) },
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
    { name: 'a parse that is a string', respond: () => Response.json({ parse: 'Seine' }) },
    {
      name: 'a parse with no title',
      respond: () => Response.json({ parse: { redirects: PARIS_FLOOD_TOC.parse.redirects } }),
    },
    {
      name: 'a null redirect hop',
      respond: () => Response.json({ parse: { title: 'Seine', redirects: [null] } }),
    },
    {
      name: 'redirects that are a string',
      respond: () => Response.json({ parse: { title: 'Seine', redirects: '2018 Paris flood' } }),
    },
    {
      name: 'a numeric alias',
      respond: () =>
        Response.json({ parse: { title: 'Seine', redirects: [{ from: 2018, to: 'Seine' }] } }),
    },
    {
      name: 'a numeric fragment',
      respond: () =>
        Response.json({
          parse: {
            title: 'Seine',
            redirects: [{ from: '2018 Paris flood', to: 'Seine', tofragment: 2018 }],
          },
        }),
    },
    {
      name: 'TOC sections that are a string',
      respond: () =>
        Response.json({ parse: { ...PARIS_FLOOD_TOC.parse, tocdata: { sections: 'none' } } }),
    },
    {
      name: 'a missingtitle envelope',
      respond: () =>
        Response.json({
          error: { code: 'missingtitle', info: "The page you specified doesn't exist." },
        }),
    },
    {
      name: 'an invalidtitle envelope',
      respond: () =>
        Response.json({ error: { code: 'invalidtitle', info: 'Bad title "2018 Paris flood".' } }),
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
    {
      name: 'an answer for another page',
      respond: () =>
        Response.json({
          parse: { title: 'Paris', redirects: [{ from: '2018 Paris flood', to: 'Paris' }] },
        }),
    },
  ];

  it.each(LOOKUP_FAILURES)(
    'returns the summary as before plus only the unchecked notice on $name',
    async ({ respond }) => {
      const http = stub(SEINE_REST, respond);
      const result = await runToolContract(wikipediaGetSummary, { title: '2018 Paris flood' });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ ...SEINE_OUTPUT, notice: UNCHECKED });
      expect(contentText(result)).toBe(`${SEINE_TEXT}\n\n> ${UNCHECKED}`);
      expect(http.calls).toHaveLength(2);
    },
  );

  it('propagates the caller’s cancellation from inside the lookup as RequestCancelled', async () => {
    const caller = new AbortController();
    const http = stub(SEINE_REST, () => {
      caller.abort();
      return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
    });
    const result = await runToolContract(
      wikipediaGetSummary,
      { title: '2018 Paris flood' },
      { context: { signal: caller.signal } },
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(contentText(result)).toContain('was aborted');
    expect(http.calls).toHaveLength(2);
  });
});

describe('wikipedia_get_summary — script variants through the real service (#88)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, fakeStorage(), 'wikipedia-mcp-server/test');
    vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
      hosts: {
        en: 'https://en.wikipedia.org',
        zh: 'https://zh.wikipedia.org',
        sr: 'https://sr.wikipedia.org',
      },
      fetchedAt: '2026-11-27T00:00:00.000Z',
    });
  });

  /** The REST summary of `台灣` (rev 95743377), stored and under `Accept-Language: zh-cn`, trimmed. */
  const taiwanRest = (extract: string, description: string) => ({
    type: 'standard',
    title: '臺灣',
    pageid: 690,
    wikibase_item: 'Q22502',
    description,
    extract,
    extract_html: `<p>${extract}</p>`,
    content_urls: { desktop: { page: 'https://zh.wikipedia.org/wiki/%E8%87%BA%E7%81%A3' } },
    revision: '95743377',
    timestamp: '2026-11-21T16:39:28Z',
  });
  const REST_STORED = taiwanRest(
    '臺灣，是位於東亞的島嶼，西隔臺灣海峽與亚洲大陆相望。',
    '位於西太平洋的東亞島嶼，現今中華民國的主要國土',
  );
  const REST_ZH_CN = taiwanRest(
    '台湾，是位于东亚的岛屿，西隔台湾海峡与亚洲大陆相望。',
    '位于西太平洋的东亚岛屿，现今中华民国的主要国土',
  );

  /**
   * zh and en upstream: siteinfo per host, and the REST summary and redirect lookup of `台灣`, each
   * converted only when the request asked for zh-cn — so converted text proves the variant reached
   * the wire. `siteinfo` replaces every siteinfo answer when given. Any other request fails.
   */
  function upstream(siteinfo?: unknown) {
    const http = createFetchMock([
      {
        match: (request) => new URL(request.url).searchParams.get('meta') === 'siteinfo',
        respond: (request) =>
          Response.json(
            siteinfo ??
              (new URL(request.url).host === 'zh.wikipedia.org'
                ? { query: { general: { variants: ZH_VARIANTS.map((code) => ({ code })) } } }
                : { query: { general: { lang: 'en' } } }),
          ),
      },
      {
        match: (request) => new URL(request.url).pathname.startsWith('/api/rest_v1/page/summary/'),
        respond: (request) =>
          Response.json(
            request.headers.get('accept-language') === 'zh-cn' ? REST_ZH_CN : REST_STORED,
          ),
      },
      {
        match: (request) => new URL(request.url).searchParams.get('prop') === 'extracts',
        respond: (request) => {
          const rest =
            new URL(request.url).searchParams.get('variant') === 'zh-cn' ? REST_ZH_CN : REST_STORED;
          return Response.json({
            batchcomplete: true,
            query: {
              redirects: [{ from: '台灣', to: '臺灣' }],
              pages: [
                {
                  pageid: 690,
                  ns: 0,
                  title: '臺灣',
                  extract: `${rest.extract_html}<p>第二段。</p>`,
                },
              ],
            },
          });
        },
      },
      {
        match: (request) => new URL(request.url).searchParams.get('prop') === 'tocdata',
        respond: () =>
          Response.json({
            parse: {
              title: '臺灣',
              pageid: 690,
              redirects: [{ from: '台灣', to: '臺灣' }],
              tocdata: { sections: [] },
            },
          }),
      },
    ]);
    http.install();
    onTestFinished(() => {
      http.restore();
    });
    return http;
  }

  /** Each request as `<what> <variant sent>`: `rest` for REST, else its `meta` or `prop`. */
  const requestsOf = (http: ReturnType<typeof upstream>) =>
    http.calls.map(({ request }) => {
      const url = new URL(request.url);
      return url.pathname.startsWith('/api/rest_v1/')
        ? `rest ${request.headers.get('accept-language') ?? '-'}`
        : `${url.searchParams.get('meta') ?? url.searchParams.get('prop')} ${url.searchParams.get('variant') ?? '-'}`;
    });

  const text = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('');

  /** The answer for `台灣` on both surfaces, stored or converted; `variant` rides only the second. */
  const taiwanOutput = (rest: typeof REST_STORED) => ({
    title: '臺灣',
    redirected_from: '台灣',
    page_type: 'standard',
    pageid: 690,
    wikibase_item: 'Q22502',
    description: rest.description,
    extract: rest.extract,
    url: 'https://zh.wikipedia.org/wiki/%E8%87%BA%E7%81%A3',
    revision_id: '95743377',
    revision_url: 'https://zh.wikipedia.org/w/index.php?oldid=95743377',
    last_modified: '2026-11-21T16:39:28Z',
    language: 'zh',
  });
  const taiwanText = (rest: typeof REST_STORED, variantLine: string[]) =>
    [
      '# 臺灣',
      `*${rest.description}*`,
      '**Type:** standard | **Language:** zh',
      ...variantLine,
      '**Redirected from:** 台灣',
      '**Page ID:** 690',
      '**Wikidata QID:** Q22502',
      '**URL:** [zh.wikipedia.org](<https://zh.wikipedia.org/wiki/%E8%87%BA%E7%81%A3>)',
      '**Revision ID:** 95743377',
      '**Revision URL:** [zh.wikipedia.org](<https://zh.wikipedia.org/w/index.php?oldid=95743377>)',
      '**Last modified:** 2026-11-21T16:39:28Z',
      '',
      rest.extract,
    ].join('\n');

  it('converts the extract and description under a variant, echoing it in the list spelling', async () => {
    const http = upstream();
    const result = await runToolContract(wikipediaGetSummary, {
      title: '台灣',
      language: 'zh',
      variant: 'zh-CN',
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ ...taiwanOutput(REST_ZH_CN), variant: 'zh-cn' });
    expect(result.structuredContent).toMatchObject({
      extract: expect.stringContaining('西隔台湾海峡与亚洲大陆相望'),
    });
    expect(text(result)).toBe(taiwanText(REST_ZH_CN, ['**Variant:** zh-cn']));
    expect(requestsOf(http)).toEqual([
      'siteinfo -',
      'rest zh-cn',
      'extracts zh-cn',
      'tocdata zh-cn',
    ]);
  });

  it.each([
    ['omitted', {}],
    ['""', { variant: '' }],
  ])(
    'reads the stored text with no lookup and no variant field when variant is %s',
    async (_name, extra) => {
      const http = upstream();
      const result = await runToolContract(wikipediaGetSummary, {
        title: '台灣',
        language: 'zh',
        ...extra,
      });

      expect(result.structuredContent).toEqual(taiwanOutput(REST_STORED));
      expect(text(result)).toBe(taiwanText(REST_STORED, []));
      expect(requestsOf(http)).toEqual(['rest -', 'tocdata -']);
    },
  );

  it.each([
    {
      name: "a code zh does not list, naming zh's codes",
      language: 'zh',
      variant: 'zh-xx',
      message:
        'Variant "zh-xx" is not one the "zh" edition converts to. Its variants are "zh", "zh-hans", "zh-hant", "zh-cn", "zh-hk", "zh-mo", "zh-my", "zh-sg", "zh-tw".',
      variants: ZH_VARIANTS,
      hint: 'Pass one of the listed variants as variant, or omit variant to read the text as stored.',
    },
    {
      name: 'any code on en, which has none',
      language: 'en',
      variant: 'zh-cn',
      message:
        'Variant "zh-cn" cannot apply: the "en" edition has no script variants. Omit variant to read its text as stored.',
      variants: [],
      hint: 'Omit variant: the "en" edition has no script variants.',
    },
  ])(
    'refuses $name as invalid_variant before any read',
    async ({ language, variant, message, variants, hint }) => {
      const http = upstream();
      const result = await runToolContract(wikipediaGetSummary, {
        title: '台灣',
        language,
        variant,
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          message,
          data: { language, variant, variants, reason: 'invalid_variant', recovery: { hint } },
        },
      });
      expect(text(result)).toBe(
        `Error: ${message}\n\nRecovery: ${hint}\n\n(reason invalid_variant)`,
      );
      expect(requestsOf(http)).toEqual(['siteinfo -']);
    },
  );

  it('refuses a title that names no page before the variant lookup', async () => {
    const http = upstream();
    const result = await runToolContract(wikipediaGetSummary, {
      title: 'Cat|Dog',
      language: 'zh',
      variant: 'zh-xx',
    });

    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_title' } },
    });
    expect(http.calls).toHaveLength(0);
  });

  it('fails as ServiceUnavailable, with nothing read, when the variant list cannot be read', async () => {
    const http = upstream({ error: { code: 'internal_api_error' } });
    const result = await runToolContract(wikipediaGetSummary, {
      title: '台灣',
      language: 'zh',
      variant: 'zh-cn',
    });

    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        message:
          'Could not read the script variants the "zh" edition accepts, so variant cannot be checked. Retry the call, or omit variant to read the text as stored.',
      },
    });
    expect(requestsOf(http)).toEqual(['siteinfo -']);
  });

  it('names language: "zh" with variant: "zh-cn" when the variant code is passed as language', async () => {
    const http = upstream();
    const result = await runToolContract(wikipediaGetSummary, { title: '台灣', language: 'zh-cn' });
    const hint = 'Pass language: "zh" with variant: "zh-cn".';
    const message = `Language edition "zh-cn" does not exist on Wikipedia: "zh-cn" is a script variant of the "zh" edition. ${hint}`;

    expect(result.structuredContent).toEqual({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message,
        data: { language: 'zh-cn', reason: 'invalid_language', recovery: { hint } },
      },
    });
    expect(text(result)).toBe(`Error: ${message}\n\n(reason invalid_language)`);
    expect(requestsOf(http)).toEqual(['siteinfo -']);
  });

  it('keeps the plain invalid_language message for a code that is no variant of its edition', async () => {
    const http = upstream();
    const result = await runToolContract(wikipediaGetSummary, { title: '台灣', language: 'zh-xx' });

    expect(result.structuredContent).toMatchObject({
      error: {
        message:
          'Language edition "zh-xx" does not exist on Wikipedia. Use a valid Wikipedia language code such as "fr", "de", or "ja".',
        data: {
          language: 'zh-xx',
          reason: 'invalid_language',
          recovery: { hint: 'Use a valid BCP 47 language code such as "fr", "de", or "ja".' },
        },
      },
    });
    expect(requestsOf(http)).toEqual(['siteinfo -']);
  });

  describe('sr extract conversion through Action API (#95)', () => {
    const SR_SITEINFO = {
      query: {
        general: { lang: 'sr', variants: [{ code: 'sr' }, { code: 'sr-ec' }, { code: 'sr-el' }] },
      },
    };
    const BELGRADE_REST = {
      type: 'standard',
      title: 'Београд',
      pageid: 119450,
      wikibase_item: 'Q3711',
      description: 'главни и највећи град Србије',
      extract: 'Београд је главни и највећи град Србије.',
      extract_html: '<p><b>Београд</b> је главни и највећи град Србије.</p>',
      content_urls: {
        desktop: {
          page: 'https://sr.wikipedia.org/wiki/%D0%91%D0%B5%D0%BE%D0%B3%D1%80%D0%B0%D0%B4',
        },
      },
      revision: '30945112',
      timestamp: '2026-11-28T10:00:00Z',
    };

    it('returns Latin extract on sr with variant sr-el on both surfaces while keeping REST metadata', async () => {
      const http = createFetchMock([
        {
          match: (request) => new URL(request.url).searchParams.get('meta') === 'siteinfo',
          respond: () => Response.json(SR_SITEINFO),
        },
        {
          match: (request) =>
            new URL(request.url).pathname.startsWith('/api/rest_v1/page/summary/'),
          respond: () => Response.json(BELGRADE_REST),
        },
        {
          match: (request) => new URL(request.url).searchParams.get('prop') === 'extracts',
          respond: () =>
            Response.json({
              query: {
                pages: [
                  {
                    pageid: 119450,
                    title: 'Београд',
                    extract:
                      '<p><b>Beograd</b> je glavni i najveći grad Srbije.</p><p>Drugi pasus.</p>',
                  },
                ],
              },
            }),
        },
      ]);
      http.install();
      onTestFinished(() => http.restore());

      const result = await runToolContract(wikipediaGetSummary, {
        title: 'Београд',
        language: 'sr',
        variant: 'sr-el',
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        title: 'Београд',
        page_type: 'standard',
        pageid: 119450,
        wikibase_item: 'Q3711',
        description: 'главни и највећи град Србије',
        extract: 'Beograd je glavni i najveći grad Srbije.',
        variant: 'sr-el',
        language: 'sr',
      });
      const rendered = text(result);
      expect(rendered).toContain('# Београд');
      expect(rendered).toContain('**Variant:** sr-el');
      expect(rendered).toContain('Beograd je glavni i najveći grad Srbije.');
      expect(rendered).not.toContain('Drugi pasus.');
      expect(requestsOf(http)).toEqual(['siteinfo -', 'rest sr-el', 'extracts sr-el']);
    });

    it('preserves empty extract and fires no-extract notice on both surfaces with variant set', async () => {
      const http = createFetchMock([
        {
          match: (request) => new URL(request.url).searchParams.get('meta') === 'siteinfo',
          respond: () => Response.json(SR_SITEINFO),
        },
        {
          match: (request) =>
            new URL(request.url).searchParams.get('action') === 'query' &&
            !new URL(request.url).searchParams.get('prop'),
          respond: () =>
            Response.json({
              query: { pages: [{ pageid: 11823, ns: 14, title: 'Категорија:Београд' }] },
            }),
        },
        {
          match: (request) =>
            new URL(request.url).pathname.startsWith('/api/rest_v1/page/summary/'),
          respond: () =>
            Response.json({
              type: 'no-extract',
              title: 'Категорија:Београд',
              pageid: 11823,
            }),
        },
        {
          match: (request) => new URL(request.url).searchParams.get('prop') === 'extracts',
          respond: () =>
            Response.json({
              query: { pages: [{ pageid: 11823, title: 'Категорија:Београд', extract: '' }] },
            }),
        },
      ]);
      http.install();
      onTestFinished(() => http.restore());

      const result = await runToolContract(wikipediaGetSummary, {
        title: 'Категорија:Београд',
        language: 'sr',
        variant: 'sr-el',
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        title: 'Категорија:Београд',
        page_type: 'no-extract',
        extract: '',
        variant: 'sr-el',
        notice: expect.stringContaining('This page has no summary extract.'),
      });
      expect(text(result)).toContain('This page has no summary extract.');
    });

    it('maps REST 404 to not_found on both surfaces and aborts the parallel Action extract', async () => {
      let extractSignal: AbortSignal | undefined;
      const extractStarted = Promise.withResolvers<void>();
      const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : (input as Request).url);
        if (url.searchParams.get('meta') === 'siteinfo') return Response.json(SR_SITEINFO);
        if (url.searchParams.get('srwhat') === 'nearmatch') {
          return Response.json({ batchcomplete: true, query: { search: [] } });
        }
        if (url.pathname.startsWith('/api/rest_v1/page/summary/')) {
          await extractStarted.promise;
          return new Response(JSON.stringify({ status: 404, title: 'Not found.' }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          });
        }
        extractSignal = init?.signal ?? undefined;
        extractStarted.resolve();
        return await new Promise<Response>((_resolve, reject) => {
          extractSignal?.addEventListener('abort', () => reject(extractSignal?.reason), {
            once: true,
          });
        });
      });
      onTestFinished(() => spy.mockRestore());

      const result = await runToolContract(wikipediaGetSummary, {
        title: 'Непостојећи',
        language: 'sr',
        variant: 'sr-el',
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'not_found', title: 'Непостојећи', language: 'sr' },
        },
      });
      expect(text(result)).toContain('No Wikipedia article found for "Непостојећи"');
      expect(text(result)).toContain('(reason not_found)');
      expect(extractSignal?.aborted).toBe(true);
    });

    it('surfaces Action extract failure instead of unconverted REST text on both surfaces', async () => {
      const http = createFetchMock([
        {
          match: (request) => new URL(request.url).searchParams.get('meta') === 'siteinfo',
          respond: () => Response.json(SR_SITEINFO),
        },
        {
          match: (request) =>
            new URL(request.url).pathname.startsWith('/api/rest_v1/page/summary/'),
          respond: () => Response.json(BELGRADE_REST),
        },
        {
          match: (request) => new URL(request.url).searchParams.get('prop') === 'extracts',
          respond: () =>
            Response.json({
              error: { code: 'internal_api_error', info: 'TextExtracts error' },
            }),
        },
      ]);
      http.install();
      onTestFinished(() => http.restore());

      const result = await runToolContract(wikipediaGetSummary, {
        title: 'Београд',
        language: 'sr',
        variant: 'sr-el',
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: expect.stringContaining('TextExtracts error'),
        },
      });
      expect(text(result)).toContain('TextExtracts error');
      expect(text(result)).not.toContain('Београд је главни');
    });
  });
});

describe('wikipedia_get_summary — titles that name no page through the real service (issue #87)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, fakeStorage(), 'wikipedia-mcp-server/test');
    vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
      hosts: { en: 'https://en.wikipedia.org' },
      fetchedAt: '2026-11-11T00:00:00.000Z',
    });
  });

  const RECOVERY =
    'Use wikipedia_search_articles to find the exact article title and pass it verbatim.';

  /** Answer the pre-check with `query` and REST the way it answers this title: with `restStatus`. */
  function upstream(query: unknown, restStatus: number) {
    const http = createFetchMock([
      {
        match: (request) => new URL(request.url).searchParams.get('action') === 'query',
        respond: () => Response.json(query),
      },
      {
        match: (request) => new URL(request.url).pathname.startsWith('/api/rest_v1/page/summary/'),
        respond: () =>
          Response.json({ status: restStatus, type: 'Internal error' }, { status: restStatus }),
      },
    ]);
    http.install();
    onTestFinished(() => {
      http.restore();
    });
    return http;
  }

  const text = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('');

  it.each([
    {
      title: 'Media:Example.jpg',
      query: { query: { pages: [{ ns: -2, title: 'Media:Example.jpg', special: true }] } },
      restStatus: 500,
      detail:
        "Special: and Media: titles, in any edition's spelling, name no page; a file's description page is in the File: namespace.",
    },
    {
      title: 'wikt:cat',
      query: { query: { interwiki: [{ title: 'wikt:cat', iw: 'wikt' }] } },
      restStatus: 504,
      detail:
        "It begins with an interwiki prefix, which links to another wiki. For another Wikipedia edition, pass the title without the prefix and the edition's code as language.",
    },
  ])(
    'refuses $title as invalid_title with the declared recovery on both surfaces, before REST',
    async ({ title, query, restStatus, detail }) => {
      const http = upstream(query, restStatus);
      const result = await runToolContract(wikipediaGetSummary, { title });
      const message = `"${title}" is not a valid Wikipedia page name. ${detail}`;

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          message,
          data: { title, reason: 'invalid_title', recovery: { hint: RECOVERY } },
        },
      });
      expect(text(result)).toBe(
        `Error: ${message}\n\nRecovery: ${RECOVERY}\n\n(reason invalid_title)`,
      );
      expect(
        http.calls.map((call) => new URL(call.request.url).searchParams.get('action')),
      ).toEqual(['query']);
    },
  );
});

describe('wikipedia_get_summary — article URL inputs (#131)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockWikipediaService();
  });

  const text = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('');

  it.each(['Wikipedia.org', 'AC/DC', 'C++', 'en.wikipedia.org'])(
    'preserves plain title %s untouched without URL parsing',
    async (plainTitle) => {
      const getSummaryFn = vi.fn().mockResolvedValue({
        ...mockSummary,
        title: plainTitle,
        extract: `Summary for ${plainTitle}.`,
      });
      mockWikipediaService({ getSummary: getSummaryFn });

      const result = await runToolContract(wikipediaGetSummary, { title: plainTitle });
      expect(result.isError).toBeFalsy();
      expect(getSummaryFn).toHaveBeenCalledWith(plainTitle, 'en', expect.anything(), undefined);
      expect(result.structuredContent).toMatchObject({ title: plainTitle, language: 'en' });
    },
  );

  it('resolves a Wikipedia article URL into title and edition, and supports variant paths', async () => {
    const getSummaryFn = vi.fn().mockResolvedValue({
      ...mockSummary,
      title: 'Traités de Westphalie',
      extract: 'Les traités de Westphalie...',
    });
    mockWikipediaService({ getSummary: getSummaryFn });

    const frRes = await runToolContract(wikipediaGetSummary, {
      title: 'https://fr.wikipedia.org/wiki/Trait%C3%A9s_de_Westphalie#Contexte',
    });
    expect(frRes.isError).toBeFalsy();
    expect(getSummaryFn).toHaveBeenCalledWith(
      'Traités de Westphalie',
      'fr',
      expect.anything(),
      undefined,
    );
    expect(frRes.structuredContent).toMatchObject({
      title: 'Traités de Westphalie',
      language: 'fr',
    });
    expect(text(frRes)).toContain('Traités de Westphalie');
  });

  it('ignores ?oldid= on summary URLs and merges the oldid notice with existing notices', async () => {
    const getSummaryFn = vi.fn().mockResolvedValue({
      ...mockSummary,
      title: 'Seattle',
      extract: '',
    });
    mockWikipediaService({ getSummary: getSummaryFn });

    const res = await runToolContract(wikipediaGetSummary, {
      title: 'https://en.wikipedia.org/w/index.php?title=Seattle&oldid=1392448055',
    });
    expect(res.isError).toBeFalsy();
    expect(getSummaryFn).toHaveBeenCalledWith('Seattle', 'en', expect.anything(), undefined);
    expect(res.structuredContent).toMatchObject({
      title: 'Seattle',
      language: 'en',
      notice: expect.stringContaining('oldid'),
    });
    const notice = (res.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('wikipedia_get_article');
    expect(notice).toContain('wikipedia_get_sections');
    expect(notice).toContain('wikipedia_get_references');
    expect(notice).toContain('no summary extract');
    expect(text(res)).toContain('oldid');
  });

  it('rejects explicit language: "en" conflicting with a non-en URL as invalid_language', async () => {
    const getSummaryFn = vi.fn().mockResolvedValue(mockSummary);
    mockWikipediaService({ getSummary: getSummaryFn });

    const res = await runToolContract(wikipediaGetSummary, {
      title: 'https://fr.wikipedia.org/wiki/Paris',
      language: 'en',
    });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringMatching(/en[\s\S]*fr|fr[\s\S]*en/),
        data: { reason: 'invalid_language' },
      },
    });
    expect(getSummaryFn).not.toHaveBeenCalled();
  });

  it('rejects conflicting variant on a variant-path URL as invalid_variant', async () => {
    const getSummaryFn = vi.fn().mockResolvedValue(mockSummary);
    mockWikipediaService({
      getSummary: getSummaryFn,
      isUnknownEdition: async (code: string) => code !== 'zh',
      resolveVariant: async (_lang: string, variant?: string) =>
        variant && ZH_VARIANTS.includes(variant.toLowerCase() as (typeof ZH_VARIANTS)[number])
          ? { ok: true, variant: variant.toLowerCase() }
          : { ok: false, variants: [...ZH_VARIANTS] },
    });

    const okRes = await runToolContract(wikipediaGetSummary, {
      title: 'https://zh.m.wikipedia.org/zh-cn/%E8%87%BA%E7%81%A3',
    });
    expect(okRes.isError).toBeFalsy();
    expect(getSummaryFn).toHaveBeenCalledWith('臺灣', 'zh', expect.anything(), 'zh-cn');
    expect(okRes.structuredContent).toMatchObject({ language: 'zh', variant: 'zh-cn' });

    const conflict = await runToolContract(wikipediaGetSummary, {
      title: 'https://zh.wikipedia.org/zh-cn/%E8%87%BA%E7%81%A3',
      variant: 'zh-tw',
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringMatching(/zh-tw[\s\S]*zh-cn|zh-cn[\s\S]*zh-tw/),
        data: { reason: 'invalid_variant' },
      },
    });
  });
});

describe('wikipedia_get_summary — FlaggedRevs documentation (#137)', () => {
  it('documents FlaggedRevs reviewed-revision behavior in tool, revision_id, and last_modified descriptions', () => {
    expect(wikipediaGetSummary.description).toContain('FlaggedRevs');
    expect(wikipediaGetSummary.description).toContain('reviewed revision');
    expect(wikipediaGetSummary.description).toContain('wikipedia_get_article');
    expect(wikipediaGetSummary.output.shape.revision_id.description).toContain('FlaggedRevs');
    expect(wikipediaGetSummary.output.shape.revision_id.description).toContain('reviewed revision');
    expect(wikipediaGetSummary.output.shape.last_modified.description).toContain('FlaggedRevs');
    expect(wikipediaGetSummary.output.shape.last_modified.description).toContain(
      'reviewed revision',
    );
  });
});
