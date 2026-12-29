/**
 * @fileoverview Tests for wikipedia_get_sections tool.
 * @module tests/mcp-server/tools/definitions/wikipedia-get-sections.tool.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { wikipediaGetSections } from '@/mcp-server/tools/definitions/wikipedia-get-sections.tool.js';
import {
  getWikipediaService,
  initWikipediaService,
} from '@/services/wikipedia/wikipedia-service.js';
import { parseInlineText, parseTargets } from '../../../helpers/commonmark.js';
import { mockWikipediaService } from '../../../helpers/wikipedia-service-mock.js';
import { ZH_VARIANTS } from '../../../helpers/zh-variants.js';

const mockSections = {
  title: 'Python (programming language)',
  pageid: 23862,
  sections: [
    { index: 1, number: '1', title: 'History', level: 2 },
    { index: 2, number: '2', title: 'Design philosophy', level: 2 },
    { index: 3, number: '2.1', title: 'Syntax', level: 3 },
  ],
  categories: [],
  disambiguation: false,
};

describe('wikipediaGetSections', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    // Baseline stub so the pre-fetch edition guard resolves offline; tests that need
    // domain methods call mockWikipediaService again with their own.
    mockWikipediaService();
  });

  it('returns sections for a valid article', async () => {
    mockWikipediaService({
      getSections: vi.fn().mockResolvedValue(mockSections),
    });

    const ctx = createMockContext({ errors: wikipediaGetSections.errors });
    const input = wikipediaGetSections.input.parse({ title: 'Python (programming language)' });
    const result = await wikipediaGetSections.handler(input, ctx);

    // The upstream table of contents, unchanged, behind the lead entry.
    expect(result.sections.slice(1)).toEqual(mockSections.sections);
    expect(result.total_sections).toBe(4);
    expect(result.pageid).toBe(23862);
  });

  it('lists the lead as index 0 so wikipedia_get_article can reach it (issue #40)', async () => {
    mockWikipediaService({
      getSections: vi.fn().mockResolvedValue(mockSections),
    });

    const ctx = createMockContext({ errors: wikipediaGetSections.errors });
    const input = wikipediaGetSections.input.parse({ title: 'Python (programming language)' });
    const result = await wikipediaGetSections.handler(input, ctx);

    // The two tools agree about the lead: the index reported here is the one the read path takes.
    expect(result.sections[0]).toEqual({
      index: 0,
      number: '0',
      title: 'Introduction',
      level: 1,
    });
    expect(result.total_sections).toBe(result.sections.length);

    const text = wikipediaGetSections.format!(wikipediaGetSections.output.parse(result))
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    expect(text).toContain('Introduction');
    expect(text).toContain('index: 0');
  });

  it('refuses a title MediaWiki cannot name a page with, before any call (issue #42)', async () => {
    const getSectionsFn = vi.fn();
    mockWikipediaService({ getSections: getSectionsFn });

    for (const title of ['Cat|Dog', 'Foo[bar]', 'A{b}']) {
      const ctx = createMockContext({ errors: wikipediaGetSections.errors });
      const rejection = await Promise.resolve(
        wikipediaGetSections.handler(wikipediaGetSections.input.parse({ title }), ctx),
      ).then(
        () => undefined,
        (err: unknown) => err as { message: string; data: { reason: string } },
      );

      expect(rejection?.data.reason).toBe('invalid_title');
      expect(rejection?.message).not.toMatch(/https?:\/\//);
    }
    expect(getSectionsFn).not.toHaveBeenCalled();
  });

  it('accepts a fragment title and titles that only look illegal (issue #42)', async () => {
    const getSectionsFn = vi.fn().mockResolvedValue(mockSections);
    mockWikipediaService({ getSections: getSectionsFn });

    for (const title of ['Python (programming language)#History', '100% Cat', 'A_B', ':Cat']) {
      const ctx = createMockContext({ errors: wikipediaGetSections.errors });
      await wikipediaGetSections.handler(wikipediaGetSections.input.parse({ title }), ctx);
      expect(getSectionsFn).toHaveBeenCalledWith(title, 'en', ctx, undefined, undefined);
    }
  });

  it('carries a cleaned section title into structuredContent and content[] (issue #36)', async () => {
    // The service normalizes the tocdata `line` before the handler sees it; what this pins is that
    // the output schema passes the cleaned bytes through untouched and format() renders them as
    // themselves — markdown-escaped per issue #43, never re-encoded as an HTML entity.
    const cleaned = 'Siglo XVIII & pasos';
    mockWikipediaService({
      getSections: vi.fn().mockResolvedValue({
        title: 'Semana Santa en Sevilla',
        pageid: 1174639,
        sections: [{ index: 33, number: '5.2', title: cleaned, level: 3 }],
        categories: [],
        disambiguation: false,
      }),
    });

    const ctx = createMockContext({ errors: wikipediaGetSections.errors });
    const input = wikipediaGetSections.input.parse({
      title: 'Semana Santa en Sevilla',
      language: 'es',
    });
    // structuredContent is the parsed output, not the raw handler return.
    const structured = wikipediaGetSections.output.parse(
      await wikipediaGetSections.handler(input, ctx),
    );
    expect(structured.sections.find((s) => s.index === 33)?.title).toBe(cleaned);

    const text = wikipediaGetSections.format!(structured)
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    expect(text).toContain('Siglo XVIII \\& pasos');
    expect(text).not.toContain('&amp;');
    expect(text).not.toMatch(/[<> ]/);
  });

  it('throws no_sections when article has no sections', async () => {
    mockWikipediaService({
      getSections: vi.fn().mockResolvedValue({
        title: 'Stub Article',
        pageid: 1,
        sections: [],
        unindexedHeadings: 0,
      }),
    });

    const ctx = createMockContext({ errors: wikipediaGetSections.errors });
    const input = wikipediaGetSections.input.parse({ title: 'Stub Article' });
    await expect(wikipediaGetSections.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'no_sections' },
    });
  });

  it('format renders section indices, levels, and titles', () => {
    const output = {
      title: 'Python',
      pageid: 23862,
      sections: [
        { index: 1, number: '1', title: 'History', level: 2 },
        { index: 2, number: '2', title: 'Design', level: 2 },
      ],
      total_sections: 2,
      language: 'en',
      categories: [],
    };
    const blocks = wikipediaGetSections.format!(output);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('History');
    expect(text).toContain('Design');
    expect(text).toContain('index: 1');
    expect(text).toContain('index: 2');
    expect(text).toContain('2 sections');
  });

  it('throws invalid_language with data.reason when language code is malformed (issue #5)', async () => {
    const ctx = createMockContext({ errors: wikipediaGetSections.errors });
    const input = wikipediaGetSections.input.parse({ title: 'Python', language: 'INVALID!!' });
    await expect(wikipediaGetSections.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_language' },
    });
  });

  it('throws invalid_language with data.reason for a nonexistent edition (issue #18)', async () => {
    const ctx = createMockContext({ errors: wikipediaGetSections.errors });
    const input = wikipediaGetSections.input.parse({ title: 'Python', language: 'zz' });
    await expect(wikipediaGetSections.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_language' },
    });
  });

  it('throws not_found with data.reason when article is missing (issue #12)', async () => {
    const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
    mockWikipediaService({
      getSections: vi
        .fn()
        .mockRejectedValue(
          notFound('No Wikipedia article found for "ZZZMissing" in language "en".'),
        ),
    });

    const ctx = createMockContext({ errors: wikipediaGetSections.errors });
    const input = wikipediaGetSections.input.parse({ title: 'ZZZMissing' });
    await expect(wikipediaGetSections.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('throws not_found with data.reason for a blank title (issue #20)', async () => {
    const ctx = createMockContext({ errors: wikipediaGetSections.errors });
    const input = wikipediaGetSections.input.parse({ title: '' });
    await expect(wikipediaGetSections.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('throws not_found with data.reason for a whitespace-only title (issue #20)', async () => {
    const ctx = createMockContext({ errors: wikipediaGetSections.errors });
    const input = wikipediaGetSections.input.parse({ title: '   ' });
    await expect(wikipediaGetSections.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('surfaces the redirect-resolved title in output (issue #19)', async () => {
    mockWikipediaService({
      getSections: vi.fn().mockResolvedValue({
        title: 'New York City',
        pageid: 645042,
        sections: [{ index: 1, number: '1', title: 'Etymology', level: 2 }],
      }),
    });

    const ctx = createMockContext({ errors: wikipediaGetSections.errors });
    // Caller passes the alias "NYC"; output should carry the resolved article title.
    const input = wikipediaGetSections.input.parse({ title: 'NYC' });
    const result = await wikipediaGetSections.handler(input, ctx);
    expect(result.title).toBe('New York City');
    // One heading upstream plus the lead entry.
    expect(result.total_sections).toBe(2);
  });

  it('passes non-default language to service', async () => {
    const getSectionsFn = vi.fn().mockResolvedValue({
      title: 'Python (langage)',
      pageid: 9999,
      sections: [{ index: 1, number: '1', title: 'Histoire', level: 2 }],
    });
    mockWikipediaService({
      getSections: getSectionsFn,
    });

    const ctx = createMockContext({ errors: wikipediaGetSections.errors });
    const input = wikipediaGetSections.input.parse({ title: 'Python (langage)', language: 'fr' });
    const result = await wikipediaGetSections.handler(input, ctx);

    expect(getSectionsFn).toHaveBeenCalledWith('Python (langage)', 'fr', ctx, undefined, undefined);
    expect(result.language).toBe('fr');
  });

  it('total_sections matches sections array length', async () => {
    mockWikipediaService({
      getSections: vi.fn().mockResolvedValue(mockSections),
    });

    const ctx = createMockContext({ errors: wikipediaGetSections.errors });
    const input = wikipediaGetSections.input.parse({ title: 'Python (programming language)' });
    const result = await wikipediaGetSections.handler(input, ctx);

    expect(result.total_sections).toBe(result.sections.length);
  });

  it('format renders nested section hierarchy with indentation', () => {
    const output = {
      title: 'Python',
      pageid: 23862,
      sections: [
        { index: 1, number: '1', title: 'History', level: 2 },
        { index: 2, number: '2', title: 'Design', level: 2 },
        { index: 3, number: '2.1', title: 'Syntax', level: 3 },
      ],
      total_sections: 3,
      language: 'en',
      categories: [],
    };
    const blocks = wikipediaGetSections.format!(output);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('Syntax');
    expect(text).toContain('2.1');
    expect(text).toContain('3 sections');
  });

  it('format output does not expose secrets or env var names', () => {
    const output = {
      title: 'Python',
      pageid: 1,
      sections: [{ index: 1, number: '1', title: 'Intro', level: 2 }],
      total_sections: 1,
      language: 'en',
      categories: [],
    };
    const blocks = wikipediaGetSections.format!(output);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).not.toMatch(/WIKIPEDIA_USER_AGENT|WIKIPEDIA_BASE_URL|process\.env/i);
    expect(text).not.toMatch(/Bearer\s+\S+|Authorization:/i);
  });

  it('non-McpError from service propagates without wrapping', async () => {
    mockWikipediaService({
      getSections: vi.fn().mockRejectedValue(new Error('Network failure')),
    });

    const ctx = createMockContext({ errors: wikipediaGetSections.errors });
    const input = wikipediaGetSections.input.parse({ title: 'Python' });
    await expect(wikipediaGetSections.handler(input, ctx)).rejects.toThrow('Network failure');
  });

  it('escapes markdown-active upstream titles in format() and leaves the structured values raw (issue #43)', () => {
    const output = {
      title: 'HTML <element>',
      pageid: 13782,
      sections: [
        { index: 0, number: '0', title: 'Introduction', level: 1 },
        { index: 1, number: '1', title: 'The <script> tag and _emphasis_', level: 2 },
      ],
      total_sections: 2,
      language: 'en',
      categories: [],
    };
    const text = wikipediaGetSections.format!(output)
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');

    expect(text).toContain('HTML \\<element\\>');
    expect(text).toContain('The \\<script\\> tag and \\_emphasis\\_');
    expect(text).not.toContain('<script>');
    expect(output.sections[1]?.title).toBe('The <script> tag and _emphasis_');
  });
});

describe('wikipediaGetSections — categories and the disambiguation flag (issues #77, #83)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService(
      {} as AppConfig,
      createInMemoryStorage(),
      'test',
      'https://en.wikipedia.org',
    );
  });

  const text = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content.map((block) => block.text ?? '').join('\n');
  const actionIs = (action: string) => (request: Request) =>
    new URL(request.url).searchParams.get('action') === action;

  /** A sections read answered by one `action=parse` body, plus optional fallback and `prop=flagged`. */
  function upstream(parse: Record<string, unknown>, extract?: string) {
    return createFetchMock([
      {
        match: (request) =>
          actionIs('parse')(request) &&
          !(new URL(request.url).searchParams.get('prop') ?? '').includes('text'),
        respond: Response.json({ parse }),
      },
      {
        match: (request) =>
          actionIs('query')(request) && new URL(request.url).searchParams.get('prop') === 'flagged',
        respond: Response.json({
          batchcomplete: true,
          query: { pages: [{ title: String(parse.title) }] },
        }),
      },
      ...(extract === undefined
        ? []
        : [
            {
              match: (request: Request) =>
                actionIs('parse')(request) &&
                (new URL(request.url).searchParams.get('prop') ?? '').includes('text'),
              respond: Response.json({
                parse: { pageid: 1, title: String(parse.title), text: extract },
              }),
            },
          ]),
    ]);
  }

  const TOC = { sections: [{ hLevel: 2, line: 'Companies', number: '1', index: '1' }] };

  it('flags a disambiguation page and lists its visible categories on both surfaces', async () => {
    const http = upstream({
      title: 'Mercury',
      pageid: 19007,
      tocdata: TOC,
      categories: [
        { sortkey: '', category: 'All_disambiguation_pages', hidden: true },
        { sortkey: '', category: 'Disambiguation_pages' },
        { sortkey: '', category: 'Place_name_disambiguation_pages' },
      ],
      properties: { disambiguation: '', wikibase_item: 'Q48397' },
    });
    http.install();
    try {
      const result = await runToolContract(wikipediaGetSections, { title: 'Mercury' });
      expect(result.isError).toBeFalsy();
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        title: 'Mercury',
        page_type: 'disambiguation',
        categories: ['Disambiguation pages', 'Place name disambiguation pages'],
      });
      const notice = String(structured.notice);
      expect(notice).toContain('disambiguation page');
      expect(notice).toContain('wikipedia_search_articles');
      expect(notice).toContain('wikipedia_get_article');

      const rendered = text(result);
      expect(rendered).toContain('**Page type:** disambiguation');
      expect(rendered).toContain(`> ${notice}`);
      expect(parseInlineText(rendered)).toEqual(
        expect.arrayContaining(['Disambiguation pages', 'Place name disambiguation pages']),
      );
      expect(http.calls).toHaveLength(2);
      expect(new URL(http.calls[0]!.request.url).searchParams.get('prop')).toBe(
        'tocdata|categories|properties|revid',
      );
      expect(new URL(http.calls[1]!.request.url).searchParams.get('prop')).toBe('flagged');
    } finally {
      http.restore();
    }
  });

  it('leaves an ordinary article unflagged, with no notice, and still lists its categories', async () => {
    const http = upstream({
      title: 'Eiffel Tower',
      pageid: 9232,
      tocdata: TOC,
      categories: [
        { sortkey: '', category: 'Articles_with_short_description', hidden: true },
        { sortkey: '', category: 'Towers_in_Paris' },
      ],
      properties: { wikibase_item: 'Q243' },
    });
    http.install();
    try {
      const result = await runToolContract(wikipediaGetSections, { title: 'Eiffel Tower' });
      expect(result.structuredContent).toMatchObject({ categories: ['Towers in Paris'] });
      expect(result.structuredContent).not.toHaveProperty('page_type');
      expect(result.structuredContent).not.toHaveProperty('notice');
      const rendered = text(result);
      expect(rendered).not.toContain('Page type');
      expect(rendered).not.toContain('disambiguation');
      expect(parseInlineText(rendered)).toContain('Towers in Paris');
      expect(http.calls).toHaveLength(2);
    } finally {
      http.restore();
    }
  });

  it('returns categories: [] on both surfaces for an article that has none', async () => {
    const http = upstream({ title: 'Bare', tocdata: TOC });
    http.install();
    try {
      const result = await runToolContract(wikipediaGetSections, { title: 'Bare' });
      expect(result.structuredContent).toMatchObject({ categories: [] });
      expect(text(result)).toContain('**Categories:** none');
    } finally {
      http.restore();
    }
  });

  it('reads category names with Markdown-significant characters back unchanged from content[]', async () => {
    const names = [
      '"Weird Al" Yankovic',
      'C*star* systems',
      'Lists of [bracketed] things',
      '`Backticked` things',
      '1. FC Köln players',
      '- Leading dash',
      'Christina, Queen of Sweden',
      'A & B <tags> #hash ~tilde |pipe \\backslash',
    ];
    const http = upstream({
      title: 'Punctuation',
      tocdata: TOC,
      categories: names.map((name) => ({ sortkey: '', category: name.replaceAll(' ', '_') })),
    });
    http.install();
    try {
      const result = await runToolContract(wikipediaGetSections, { title: 'Punctuation' });
      expect(result.structuredContent).toMatchObject({ categories: names });
      const inline = parseInlineText(text(result));
      for (const name of names) expect(inline).toContain(name);
    } finally {
      http.restore();
    }
  });

  it('returns the redirect target’s categories for an alias', async () => {
    const http = upstream({
      title: 'New York City',
      pageid: 645042,
      redirects: [{ from: 'NYC', to: 'New York City' }],
      tocdata: TOC,
      categories: [{ sortkey: '', category: 'Cities_in_New_York_(state)' }],
      properties: {},
    });
    http.install();
    try {
      const result = await runToolContract(wikipediaGetSections, { title: 'NYC' });
      expect(result.structuredContent).toMatchObject({
        title: 'New York City',
        redirected_from: 'NYC',
        categories: ['Cities in New York (state)'],
      });
      expect(result.structuredContent).not.toHaveProperty('page_type');
    } finally {
      http.restore();
    }
  });

  it('names a headingless disambiguation page in no_sections and points to search (Libby Creek)', async () => {
    const http = upstream(
      {
        title: 'Libby Creek',
        pageid: 4567,
        tocdata: { sections: [] },
        categories: [{ sortkey: '', category: 'Disambiguation_pages' }],
        properties: { disambiguation: '' },
      },
      '<p>Libby Creek may refer to:</p><ul><li>Libby Creek (Wyoming)</li><li>Libby Creek (Washington)</li></ul>',
    );
    http.install();
    try {
      const result = await runToolContract(wikipediaGetSections, { title: 'Libby Creek' });
      expect(result.isError).toBe(true);
      const error = (result.structuredContent as { error: Record<string, unknown> }).error;
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: {
          reason: 'no_sections',
          recovery: { hint: expect.stringContaining('wikipedia_search_articles') },
        },
      });
      expect(error.message).toContain('disambiguation page');
      expect(error.message).not.toContain('stub');
      const rendered = text(result);
      expect(rendered).toContain('disambiguation page');
      expect(rendered).toContain('wikipedia_search_articles');
      expect(http.calls).toHaveLength(3);
    } finally {
      http.restore();
    }
  });

  it('keeps the stub wording of no_sections for a headingless page that is not a disambiguation page', async () => {
    const http = upstream(
      { title: 'Stubby', pageid: 42, tocdata: { sections: [] } },
      '<p>A short article.</p>',
    );
    http.install();
    try {
      const result = await runToolContract(wikipediaGetSections, { title: 'Stubby' });
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          message: 'Article "Stubby" exists but has no sections. It may be a stub.',
          data: {
            reason: 'no_sections',
            recovery: {
              hint: 'Use wikipedia_get_article without section_index to read the full article content.',
            },
          },
        },
      });
    } finally {
      http.restore();
    }
  });

  it('declares no_sections for the headingless disambiguation page as well as the stub', () => {
    const entry = wikipediaGetSections.errors?.find((e) => e.reason === 'no_sections');
    expect(entry?.code).toBe(JsonRpcErrorCode.NotFound);
    expect(entry?.when).toContain('disambiguation page');
    expect(entry?.recovery).toContain('wikipedia_search_articles');
  });
});

describe('wikipediaGetSections — transcluded headings (issue #91)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService(
      {} as AppConfig,
      createInMemoryStorage(),
      'test',
      'https://en.wikipedia.org',
    );
  });

  const text = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content.map((block) => block.text ?? '').join('\n');
  /** A sections read answered by `action=parse` plus concurrent `prop=flagged`. */
  const upstream = (parse: Record<string, unknown>) =>
    createFetchMock([
      { match: /action=parse/, respond: Response.json({ parse }) },
      {
        match: (request) => new URL(request.url).searchParams.get('prop') === 'flagged',
        respond: Response.json({
          batchcomplete: true,
          query: { pages: [{ title: String(parse.title) }] },
        }),
      },
    ]);

  const LEAD = { index: 0, number: '0', title: 'Introduction', level: 1 };
  const LIST = 'List_of_New_Glenn_launches';
  const ONE_LEFT_OUT =
    '1 heading is not listed: it is transcluded from another page and has no section_index of its own. wikipedia_get_article returns it inside the listed section above it.';
  const DISAMBIGUATION =
    'This is a disambiguation page: its sections group the articles the title can refer to rather than covering one topic. Use wikipedia_search_articles to find the intended article, or pass a candidate title the page lists to wikipedia_get_article.';

  it('lists the numbered sections and counts the transcluded ones in a notice on both surfaces (New Glenn)', async () => {
    const http = upstream({
      title: 'New Glenn',
      pageid: 51585988,
      tocdata: {
        sections: [
          { hLevel: 3, line: 'Statistics', number: '6.1', index: '15' },
          {
            hLevel: 4,
            line: 'Rocket configurations',
            number: '6.1.1',
            index: 'T-1',
            fromTitle: LIST,
          },
          { hLevel: 3, line: 'List of launches', number: '6.2', index: '16' },
          { hLevel: 4, line: '2025', number: '6.2.1', index: 'T-1', fromTitle: LIST },
        ],
      },
    });
    http.install();
    try {
      const result = await runToolContract(wikipediaGetSections, { title: 'New Glenn' });
      expect(result.isError).toBeFalsy();
      const notice =
        '2 headings are not listed: they are transcluded from another page and have no section_index of their own. wikipedia_get_article returns each inside the listed section above it.';
      expect(result.structuredContent).toMatchObject({
        sections: [
          LEAD,
          { index: 15, number: '6.1', title: 'Statistics', level: 3 },
          { index: 16, number: '6.2', title: 'List of launches', level: 3 },
        ],
        total_sections: 3,
        notice,
      });
      const rendered = text(result);
      expect(rendered).toContain('6.1. **Statistics** (index: 15, level: 3)');
      expect(rendered).toContain('6.2. **List of launches** (index: 16, level: 3)');
      expect(rendered).not.toContain('Rocket configurations');
      expect(rendered).toContain(`> ${notice}`);
      expect(http.calls).toHaveLength(2);
    } finally {
      http.restore();
    }
  });

  it('answers a page whose every heading is transcluded with the lead and the notice, not no_sections', async () => {
    const http = upstream({
      title: 'Transcluder',
      pageid: 7,
      tocdata: { sections: [{ hLevel: 2, line: 'Borrowed', number: '1', index: 'T-1' }] },
    });
    http.install();
    try {
      const result = await runToolContract(wikipediaGetSections, { title: 'Transcluder' });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        sections: [LEAD],
        total_sections: 1,
        notice: ONE_LEFT_OUT,
      });
      expect(text(result)).toContain(`> ${ONE_LEFT_OUT}`);
      // The table of contents answered: the extract fallback, numbering by position, never ran.
      expect(http.calls).toHaveLength(2);
    } finally {
      http.restore();
    }
  });

  it('joins the transcluded-heading notice to the disambiguation notice in one', async () => {
    const http = upstream({
      title: 'Mercury',
      pageid: 19007,
      tocdata: {
        sections: [
          { hLevel: 2, line: 'Companies', number: '1', index: '1' },
          { hLevel: 3, line: 'Borrowed', number: '1.1', index: 'T-1' },
        ],
      },
      properties: { disambiguation: '' },
    });
    http.install();
    try {
      const result = await runToolContract(wikipediaGetSections, { title: 'Mercury' });
      const notice = `${DISAMBIGUATION} ${ONE_LEFT_OUT}`;
      expect(result.structuredContent).toMatchObject({
        page_type: 'disambiguation',
        sections: [LEAD, { index: 1, number: '1', title: 'Companies', level: 2 }],
        notice,
      });
      expect(text(result)).toContain(`> ${notice}`);
    } finally {
      http.restore();
    }
  });
});

describe('wikipediaGetSections — script variants through the real service (#88)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, createInMemoryStorage(), 'wikipedia-mcp-server/test');
    vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
      hosts: { en: 'https://en.wikipedia.org', zh: 'https://zh.wikipedia.org' },
      fetchedAt: '2026-11-27T00:00:00.000Z',
    });
  });

  /**
   * `prop=tocdata|categories|properties` for `台灣` (rev 95743377), trimmed from a live capture.
   * Under zh-cn only the `line`s convert; `index`, `number`, `hLevel`, and categories are stored.
   */
  const taiwanParse = (lines: readonly [string, string, string, string]) => ({
    title: '臺灣',
    pageid: 690,
    redirects: [{ from: '台灣', to: '臺灣' }],
    tocdata: {
      sections: [
        { tocLevel: 1, hLevel: 2, line: lines[0], number: '1', index: '1', anchor: '名稱由來' },
        { tocLevel: 2, hLevel: 3, line: lines[1], number: '1.1', index: '2', anchor: '別稱' },
        { tocLevel: 2, hLevel: 3, line: lines[2], number: '1.2', index: '3', anchor: '臺與台' },
        { tocLevel: 2, hLevel: 3, line: lines[3], number: '2.2', index: '6', anchor: '地質水文' },
      ],
    },
    categories: [
      { sortkey: '', category: '台灣', hidden: false },
      { sortkey: '', category: '太平洋島嶼', hidden: false },
      { sortkey: '', category: 'CS1英语来源_(en)', hidden: true },
    ],
    properties: {},
  });
  const STORED_LINES = ['名稱由來', '別稱', '「臺」與「台」', '地質水文'] as const;
  const ZH_CN_LINES = ['名称由来', '别称', '“臺”与“台”', '地质水文'] as const;

  /** zh and en siteinfo, and the sections parse — converted only when it asked for zh-cn. */
  function upstream() {
    const http = createFetchMock([
      {
        match: (request) => new URL(request.url).searchParams.get('meta') === 'siteinfo',
        respond: (request) =>
          Response.json(
            new URL(request.url).host === 'zh.wikipedia.org'
              ? { query: { general: { variants: ZH_VARIANTS.map((code) => ({ code })) } } }
              : { query: { general: { lang: 'en' } } },
          ),
      },
      {
        match: (request) => new URL(request.url).searchParams.get('prop') === 'flagged',
        respond: () =>
          Response.json({
            batchcomplete: true,
            query: { pages: [{ pageid: 690, title: '臺灣' }] },
          }),
      },
      {
        match: (request) => new URL(request.url).searchParams.get('action') === 'parse',
        respond: (request) =>
          Response.json({
            parse: taiwanParse(
              new URL(request.url).searchParams.get('variant') === 'zh-cn'
                ? ZH_CN_LINES
                : STORED_LINES,
            ),
          }),
      },
    ]);
    http.install();
    onTestFinished(() => {
      http.restore();
    });
    return http;
  }

  /** Each request as `<meta or prop> <variant sent>`. */
  const requestsOf = (http: ReturnType<typeof upstream>) =>
    http.calls.map(({ request }) => {
      const params = new URL(request.url).searchParams;
      return `${params.get('meta') ?? params.get('prop')} ${params.get('variant') ?? '-'}`;
    });

  const text = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    result.content.map((block) => ('text' in block ? block.text : '')).join('');

  /** The sections of `台灣` with `lines` as their titles, behind the lead entry. */
  const sectionsOf = (lines: readonly [string, string, string, string]) => [
    { index: 0, number: '0', title: 'Introduction', level: 1 },
    { index: 1, number: '1', title: lines[0], level: 2 },
    { index: 2, number: '1.1', title: lines[1], level: 3 },
    { index: 3, number: '1.2', title: lines[2], level: 3 },
    { index: 6, number: '2.2', title: lines[3], level: 3 },
  ];
  const taiwanText = (lines: readonly [string, string, string, string], variantLine: string[]) =>
    [
      '## Table of Contents — 臺灣 (zh)',
      '5 sections | Page ID: 690',
      '',
      ...variantLine,
      '**Redirected from:** 台灣',
      '0. **Introduction** (index: 0, level: 1)',
      `1. **${lines[0]}** (index: 1, level: 2)`,
      `  1.1. **${lines[1]}** (index: 2, level: 3)`,
      `  1.2. **${lines[2]}** (index: 3, level: 3)`,
      `  2.2. **${lines[3]}** (index: 6, level: 3)`,
      '',
      '**Categories (2):**',
      '- 台灣',
      '- 太平洋島嶼',
    ].join('\n');

  it('converts the section titles under a variant and leaves every index, number, level, and category as stored', async () => {
    const http = upstream();
    const stored = await runToolContract(wikipediaGetSections, { title: '台灣', language: 'zh' });
    const converted = await runToolContract(wikipediaGetSections, {
      title: '台灣',
      language: 'zh',
      variant: 'zh-cn',
    });

    expect(converted.isError).toBeFalsy();
    expect(converted.structuredContent).toEqual({
      title: '臺灣',
      pageid: 690,
      redirected_from: '台灣',
      sections: sectionsOf(ZH_CN_LINES),
      total_sections: 5,
      categories: ['台灣', '太平洋島嶼'],
      variant: 'zh-cn',
      language: 'zh',
    });
    expect(text(converted)).toBe(taiwanText(ZH_CN_LINES, ['**Variant:** zh-cn']));
    const structure = (result: typeof stored) => {
      const { sections, categories } = result.structuredContent as {
        sections: Array<{ title: string }>;
        categories: string[];
      };
      return { sections: sections.map(({ title: _title, ...rest }) => rest), categories };
    };
    expect(structure(converted)).toEqual(structure(stored));
    expect(requestsOf(http)).toEqual([
      'tocdata|categories|properties|revid -',
      'flagged -',
      'siteinfo -',
      'tocdata|categories|properties|revid zh-cn',
      'flagged -',
    ]);
  });

  it('reads the stored titles with no lookup and no variant field when variant is omitted', async () => {
    const http = upstream();
    const result = await runToolContract(wikipediaGetSections, { title: '台灣', language: 'zh' });

    expect(result.structuredContent).toEqual({
      title: '臺灣',
      pageid: 690,
      redirected_from: '台灣',
      sections: sectionsOf(STORED_LINES),
      total_sections: 5,
      categories: ['台灣', '太平洋島嶼'],
      language: 'zh',
    });
    expect(text(result)).toBe(taiwanText(STORED_LINES, []));
    expect(requestsOf(http)).toEqual(['tocdata|categories|properties|revid -', 'flagged -']);
  });

  it("refuses a code zh does not list as invalid_variant, naming zh's codes, before any read", async () => {
    const http = upstream();
    const result = await runToolContract(wikipediaGetSections, {
      title: '台灣',
      language: 'zh',
      variant: 'zh-xx',
    });
    const message =
      'Variant "zh-xx" is not one the "zh" edition converts to. Its variants are "zh", "zh-hans", "zh-hant", "zh-cn", "zh-hk", "zh-mo", "zh-my", "zh-sg", "zh-tw".';
    const hint =
      'Pass one of the listed variants as variant, or omit variant to read the text as stored.';

    expect(result.structuredContent).toEqual({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message,
        data: {
          language: 'zh',
          variant: 'zh-xx',
          variants: ZH_VARIANTS,
          reason: 'invalid_variant',
          recovery: { hint },
        },
      },
    });
    expect(text(result)).toBe(`Error: ${message}\n\nRecovery: ${hint}\n\n(reason invalid_variant)`);
    expect(requestsOf(http)).toEqual(['siteinfo -']);
  });

  it('refuses a title that names no page before the variant lookup', async () => {
    const http = upstream();
    const result = await runToolContract(wikipediaGetSections, {
      title: 'Cat|Dog',
      language: 'zh',
      variant: 'zh-xx',
    });

    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_title' } },
    });
    expect(http.calls).toHaveLength(0);
  });

  it('names language: "zh" with variant: "zh-cn" when the variant code is passed as language', async () => {
    const http = upstream();
    const result = await runToolContract(wikipediaGetSections, {
      title: '台灣',
      language: 'zh-cn',
    });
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
});

describe('wikipediaGetSections — titles that name no page through the real service (issue #87)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService(
      {} as AppConfig,
      createInMemoryStorage(),
      'test',
      'https://de.wikipedia.org',
    );
  });

  it('refuses Spezial:Zufällige Seite as invalid_title with the declared recovery', async () => {
    const title = 'Spezial:Zufällige Seite';
    const message = `"${title}" is not a valid Wikipedia page name. Special: and Media: titles, in any edition's spelling, name no page; a file's description page is in the File: namespace.`;
    const recovery =
      'Use wikipedia_search_articles to find the exact article title and pass it verbatim.';
    // The live answer on every edition: `action=parse` refuses the namespace outright.
    const http = createFetchMock([
      {
        match: (request) => new URL(request.url).searchParams.get('prop') === 'flagged',
        respond: () =>
          Response.json({
            batchcomplete: true,
            query: { pages: [{ pageid: 690, title: '臺灣' }] },
          }),
      },
      {
        match: (request) => new URL(request.url).searchParams.get('action') === 'parse',
        respond: () =>
          Response.json({
            error: { code: 'pagecannotexist', info: "Namespace doesn't allow actual pages." },
          }),
      },
    ]);
    http.install();
    try {
      const result = await runToolContract(wikipediaGetSections, { title, language: 'de' });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toEqual({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          message,
          data: { title, reason: 'invalid_title', recovery: { hint: recovery } },
        },
      });
      expect(result.content.map((block) => ('text' in block ? block.text : '')).join('')).toBe(
        `Error: ${message}\n\nRecovery: ${recovery}\n\n(reason invalid_title)`,
      );
    } finally {
      http.restore();
    }
  });
});

describe('wikipediaGetSections — revision links', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, createInMemoryStorage(), 'test');
    vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
      hosts: { gsw: 'https://als.wikipedia.org' },
      fetchedAt: '2026-12-15T00:00:00.000Z',
    });
  });

  it.each([
    [1014288, '1014288'],
    [undefined, '1014289'],
  ] as const)(
    'retains the reported ID when deriving headings after parse revision %s',
    async (revid, id) => {
      const title = 'Westfälischer Friede';
      const http = createFetchMock([
        {
          match: (request) =>
            new URL(request.url).searchParams.get('action') === 'parse' &&
            !(new URL(request.url).searchParams.get('prop') ?? '').includes('text'),
          respond: Response.json({ parse: { title, revid } }),
        },
        {
          match: (request) => new URL(request.url).searchParams.get('prop') === 'flagged',
          respond: Response.json({ batchcomplete: true, query: { pages: [{ title }] } }),
        },
        {
          match: (request) =>
            new URL(request.url).searchParams.get('action') === 'parse' &&
            (new URL(request.url).searchParams.get('prop') ?? '').includes('text'),
          respond: Response.json({
            parse: { title, revid: 1014289, text: '<h2>History</h2>' },
          }),
        },
      ]);
      http.install();
      onTestFinished(() => http.restore());
      const result = await runToolContract(wikipediaGetSections, { title, language: 'gsw' });
      expect(result.structuredContent).toMatchObject({ revision_id: id, language: 'gsw' });
      expect(http.calls.map(({ request }) => new URL(request.url).host)).toEqual([
        'als.wikipedia.org',
        'als.wikipedia.org',
        'als.wikipedia.org',
      ]);
      const rendered = result.content.map((block) => ('text' in block ? block.text : '')).join('');
      expect(rendered).toContain(`**Revision ID:** ${id}`);
      expect(parseInlineText(rendered).join(' ')).toContain('History');
      const href = `https://als.wikipedia.org/w/index.php?oldid=${id}`;
      expect(result.structuredContent).toHaveProperty('revision_url', href);
      expect(parseTargets(rendered)).toEqual([{ kind: 'link', href, text: 'als.wikipedia.org' }]);
    },
  );
});

describe('wikipediaGetSections — revision_id input and output (issue #100)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockWikipediaService();
  });

  it('forwards revision_id to getSections and renders revision_id in structured output and format()', async () => {
    const getSectionsFn = vi.fn().mockResolvedValue({
      title: 'Great Seattle Fire',
      pageid: 787457,
      revisionId: '1361971405',
      sections: [{ index: 1, number: '1', title: 'Early Seattle', level: 2 }],
      unindexedHeadings: 0,
      categories: ['History of Seattle'],
      disambiguation: false,
    });
    mockWikipediaService({ getSections: getSectionsFn });

    const ctx = createMockContext({ errors: wikipediaGetSections.errors });
    const input = wikipediaGetSections.input.parse({
      title: 'Great Seattle Fire',
      revision_id: '1361971405',
    });
    const raw = await wikipediaGetSections.handler(input, ctx);
    expect(getSectionsFn).toHaveBeenCalledWith(
      'Great Seattle Fire',
      'en',
      ctx,
      undefined,
      1361971405,
    );

    const structured = wikipediaGetSections.output.parse(raw);
    expect(structured.revision_id).toBe('1361971405');
    const rendered = wikipediaGetSections.format!(structured)
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    expect(rendered).toContain('**Revision ID:** 1361971405');
    expect(parseInlineText(rendered)).toEqual(
      expect.arrayContaining([expect.stringContaining('Revision ID: 1361971405')]),
    );
  });

  it('omits the Revision ID line in format() when revision_id is absent', () => {
    const rendered = wikipediaGetSections.format!({
      title: 'Python',
      pageid: 23862,
      sections: [{ index: 0, number: '0', title: 'Introduction', level: 1 }],
      total_sections: 1,
      categories: [],
      language: 'en',
    })
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    expect(rendered).not.toContain('Revision ID');
  });
});

describe('wikipediaGetSections — article URL inputs (#131)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockWikipediaService();
  });

  it('wires URL edition, variant path, and ?oldid= to getSections', async () => {
    const getSectionsFn = vi.fn().mockResolvedValue({
      title: 'Seattle',
      pageid: 11388236,
      revisionId: '1392448055',
      sections: [{ index: 1, number: '1', title: 'History', level: 2 }],
      unindexedHeadings: 0,
      categories: [],
      disambiguation: false,
    });
    mockWikipediaService({ getSections: getSectionsFn });

    const res = await runToolContract(wikipediaGetSections, {
      title: 'https://fr.wikipedia.org/w/index.php?title=Seattle&oldid=1392448055',
    });
    expect(res.isError).toBeFalsy();
    expect(getSectionsFn).toHaveBeenCalledWith(
      'Seattle',
      'fr',
      expect.anything(),
      undefined,
      1392448055,
    );
    expect(res.structuredContent).toMatchObject({ language: 'fr', revision_id: '1392448055' });
  });

  it('rejects conflicting language and conflicting revision_id pre-fetch', async () => {
    const getSectionsFn = vi.fn();
    mockWikipediaService({ getSections: getSectionsFn });

    const langConflict = await runToolContract(wikipediaGetSections, {
      title: 'https://fr.wikipedia.org/wiki/Paris',
      language: 'en',
    });
    expect(langConflict.isError).toBe(true);
    expect(langConflict.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_language' } },
    });

    const revConflict = await runToolContract(wikipediaGetSections, {
      title: 'https://en.wikipedia.org/w/index.php?title=Seattle&oldid=1392448055',
      revision_id: 999,
    });
    expect(revConflict.isError).toBe(true);
    expect(revConflict.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_revision_id' } },
    });
    expect(getSectionsFn).not.toHaveBeenCalled();
  });
});

describe('wikipediaGetSections — FlaggedRevs pending_review (#137)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, createInMemoryStorage(), 'test');
    vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
      hosts: {
        ru: 'https://ru.wikipedia.org',
        gsw: 'https://als.wikipedia.org',
        fr: 'https://fr.wikipedia.org',
      },
      fetchedAt: '2026-12-29T00:00:00.000Z',
    });
  });

  const text = (res: Awaited<ReturnType<typeof runToolContract>>) =>
    res.content.map((b) => ('text' in b ? b.text : '')).join('\n');

  it('emits pending_review on current reads (with als.wikipedia.org URL for gsw) and omits on historical and non-FlaggedRevs reads', async () => {
    const http = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'parse',
        respond: (req) => {
          const oldid = new URL(req.url).searchParams.get('oldid');
          return Response.json({
            parse: {
              title: 'Züri',
              pageid: 10,
              revid: oldid ? Number(oldid) : 500,
              tocdata: { sections: [{ line: 'Gschicht', index: '1', number: '1', hLevel: 2 }] },
              categories: [],
              properties: {},
            },
          });
        },
      },
      {
        match: (req) => new URL(req.url).searchParams.get('prop') === 'flagged',
        respond: (req) => {
          if (new URL(req.url).hostname === 'fr.wikipedia.org') {
            return Response.json({
              batchcomplete: true,
              warnings: { query: { warnings: 'Unrecognized value for parameter "prop": flagged' } },
              query: { pages: [{ pageid: 10, title: 'Züri' }] },
            });
          }
          return Response.json({
            batchcomplete: true,
            query: {
              pages: [
                {
                  pageid: 10,
                  title: 'Züri',
                  flagged: { stable_revid: 400, pending_since: '2026-12-19T12:00:00Z' },
                },
              ],
            },
          });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const current = await runToolContract(wikipediaGetSections, { title: 'Züri', language: 'gsw' });
    expect(current.isError).toBeFalsy();
    expect(current.structuredContent).toMatchObject({
      pending_review: {
        since: '2026-12-19T12:00:00Z',
        reviewed_revision_id: '400',
        reviewed_revision_url: 'https://als.wikipedia.org/w/index.php?oldid=400',
      },
    });
    const rendered = text(current);
    expect(rendered).toContain('**Pending review since:** 2026-12-19T12:00:00Z');
    expect(rendered).toContain('**Reviewed revision ID:** 400');
    expect(parseTargets(rendered)).toEqual([
      {
        kind: 'link',
        href: 'https://als.wikipedia.org/w/index.php?oldid=500',
        text: 'als.wikipedia.org',
      },
      {
        kind: 'link',
        href: 'https://als.wikipedia.org/w/index.php?oldid=400',
        text: 'als.wikipedia.org',
      },
    ]);

    const historical = await runToolContract(wikipediaGetSections, {
      title: 'Züri',
      language: 'gsw',
      revision_id: '400',
    });
    expect(historical.structuredContent).not.toHaveProperty('pending_review');
    expect(text(historical)).not.toContain('Pending review since');

    const fr = await runToolContract(wikipediaGetSections, { title: 'Züri', language: 'fr' });
    expect(fr.structuredContent).not.toHaveProperty('pending_review');
  });

  it('omits reviewed_revision_url in format() when absent', () => {
    const rendered = wikipediaGetSections.format!({
      title: 'Sample',
      sections: [{ index: 0, number: '0', title: 'Introduction', level: 1 }],
      total_sections: 1,
      categories: [],
      language: 'ru',
      pending_review: { since: '2024-10-29T20:23:28Z', reviewed_revision_id: '137060194' },
    })
      .map((b) => ('text' in b ? b.text : ''))
      .join('\n');
    expect(rendered).toContain('**Pending review since:** 2024-10-29T20:23:28Z');
    expect(rendered).toContain('**Reviewed revision ID:** 137060194');
    expect(rendered).not.toContain('Reviewed revision URL');
    expect(parseInlineText(rendered).join('\n')).toContain(
      'Pending review since: 2024-10-29T20:23:28Z',
    );
  });
});
