/**
 * @fileoverview Tests for wikipedia_search_articles tool.
 * @module tests/mcp-server/tools/definitions/wikipedia-search-articles.tool.test
 */

import { validateDefinitions, z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  getEnrichment,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { allToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { wikipediaSearchArticles } from '@/mcp-server/tools/definitions/wikipedia-search-articles.tool.js';
import { quotedNotice } from '@/mcp-server/tools/utils/escape-markdown.js';
import {
  getWikipediaService,
  initWikipediaService,
} from '@/services/wikipedia/wikipedia-service.js';
import { parseInlineText } from '../../../helpers/commonmark.js';
import { mockWikipediaService } from '../../../helpers/wikipedia-service-mock.js';

describe('wikipediaSearchArticles', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    // Baseline stub so the pre-fetch edition guard resolves offline; tests that need
    // domain methods call mockWikipediaService again with their own.
    mockWikipediaService();
  });

  it('registers under the articles-search name, with the bare name retired (issue #37)', () => {
    expect(wikipediaSearchArticles.name).toBe('wikipedia_search_articles');
    const registered = allToolDefinitions.map((definition) => definition.name);
    expect(registered).toContain('wikipedia_search_articles');
    // The old name is gone from tools/list rather than kept as a second, identical entry.
    expect(registered).not.toContain('wikipedia_search');
    // The sibling coordinate search keeps its own name.
    expect(registered).toContain('wikipedia_search_nearby');
  });

  it('returns ranked results for a valid query', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({
        results: [
          {
            title: 'Python (programming language)',
            pageid: 23862,
            snippet: 'A high-level programming language.',
            wordcount: 5000,
          },
          { title: 'Python', pageid: 24, snippet: 'A genus of snakes.', wordcount: 1200 },
        ],
        totalResults: 2,
      }),
    });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({
      query: 'Python',
      limit: 10,
      language: 'en',
    });
    const result = await wikipediaSearchArticles.handler(input, ctx);

    expect(result.results).toHaveLength(2);
    expect(result.results[0]?.title).toBe('Python (programming language)');
    expect(result.language).toBe('en');

    // Enrichment carries query echo and total
    const enrichment = getEnrichment(ctx);
    expect(enrichment.effectiveQuery).toBe('Python');
    expect(enrichment.totalCount).toBe(2);
    expect(enrichment.notice).toBeUndefined();
  });

  it('returns empty results with a notice when search returns nothing', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({ results: [], totalResults: 0 }),
    });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: 'xyzzy_no_match_ever_12345' });
    const result = await wikipediaSearchArticles.handler(input, ctx);

    expect(result.results).toHaveLength(0);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(0);
    expect(enrichment.notice).toContain('xyzzy_no_match_ever_12345');
  });

  it('defaults limit to 10 and language to en', async () => {
    const searchFn = vi.fn().mockResolvedValue({
      results: [{ title: 'Test', pageid: 1, snippet: 'A test.', wordcount: 100 }],
      totalResults: 1,
    });
    mockWikipediaService({
      search: searchFn,
    });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: 'Test' });
    await wikipediaSearchArticles.handler(input, ctx);

    expect(searchFn).toHaveBeenCalledWith('Test', 10, 'en', ctx, 0, 'relevance');
  });

  it('discloses a limit above the page-size cap (issue #65)', async () => {
    const searchFn = vi.fn().mockResolvedValue({ results: [], totalResults: 0 });
    mockWikipediaService({ search: searchFn });

    const input = wikipediaSearchArticles.input.parse({ query: 'Python', limit: 800 });
    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    await wikipediaSearchArticles.handler(input, ctx);
    expect(searchFn).toHaveBeenCalledWith('Python', 500, 'en', ctx, 0, 'relevance');
    expect(getEnrichment(ctx)).toMatchObject({ requestedLimit: 800, appliedLimit: 500 });
  });

  it('still accepts a limit at the cap (issue #41)', async () => {
    const searchFn = vi.fn().mockResolvedValue({
      results: [{ title: 'T', pageid: 1, snippet: 'S', wordcount: 10 }],
      totalResults: 1,
    });
    mockWikipediaService({ search: searchFn });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: 'Test', limit: 50 });
    await wikipediaSearchArticles.handler(input, ctx);

    expect(searchFn).toHaveBeenCalledWith('Test', 50, 'en', ctx, 0, 'relevance');
  });

  it('rejects an empty query before any fetch, with a typed reason (issue #41)', async () => {
    const searchFn = vi.fn();
    mockWikipediaService({ search: searchFn });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: '' });
    // Upstream answers `srsearch=` with an error envelope on HTTP 200, which used to render as a
    // successful empty result.
    await expect(wikipediaSearchArticles.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'empty_query' },
    });
    expect(searchFn).not.toHaveBeenCalled();
  });

  it('keeps a whitespace-only query as a normal empty search (issue #41)', async () => {
    const searchFn = vi.fn().mockResolvedValue({ results: [], totalResults: 0 });
    mockWikipediaService({ search: searchFn });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: '   ' });
    const result = await wikipediaSearchArticles.handler(input, ctx);

    // `srsearch=%20` is a legitimate search upstream: HTTP 200, `totalhits: 0`, no error.
    expect(searchFn).toHaveBeenCalledWith('   ', 10, 'en', ctx, 0, 'relevance');
    expect(result.results).toHaveLength(0);
    expect(getEnrichment(ctx).notice).toContain('No Wikipedia articles found');
  });

  it('rejects an offset at the search window before any fetch (issue #41)', async () => {
    const searchFn = vi.fn();
    mockWikipediaService({ search: searchFn });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: 'Python', offset: 10000 });
    const rejection = await Promise.resolve(wikipediaSearchArticles.handler(input, ctx)).then(
      () => undefined,
      (err: unknown) => err as { message: string; data: { reason: string } },
    );

    expect(rejection?.data.reason).toBe('offset_too_large');
    expect(rejection?.message).toContain('10,000');
    expect(searchFn).not.toHaveBeenCalled();
  });

  it('discloses a page cut by the search window, distinguishably from the last page (issue #41)', async () => {
    // `sroffset=9990&srlimit=20` comes back with 10 results and no continue — identical in shape to
    // a genuine end of results, while 3,441 matches remain unreachable.
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({
        results: Array.from({ length: 10 }, (_, i) => ({
          title: `R${i}`,
          pageid: i,
          snippet: 'S',
          wordcount: 10,
        })),
        totalResults: 13441,
        nextOffset: undefined,
      }),
    });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: 'Python', offset: 9990 });
    const result = await wikipediaSearchArticles.handler(input, ctx);

    expect(result.results).toHaveLength(10);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.truncated).toBe(true);
    expect(enrichment.totalCount).toBe(13441);
    expect(enrichment.notice).toContain('10,000');
    // Paging back is what the old notice advised; narrowing the query is the only way past it.
    expect(enrichment.notice).toContain('narrow');
  });

  it('leaves a page short of the window undisclosed and still paging (issue #41)', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({
        results: Array.from({ length: 10 }, (_, i) => ({
          title: `R${i}`,
          pageid: i,
          snippet: 'S',
          wordcount: 10,
        })),
        totalResults: 13441,
        nextOffset: 9990,
      }),
    });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: 'Python', offset: 9980 });
    await wikipediaSearchArticles.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.nextOffset).toBe(9990);
    expect(enrichment.truncated).toBeUndefined();
    expect(enrichment.notice).toBeUndefined();
  });

  it('leaves a normal first page unchanged (issue #41)', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({
        results: [{ title: 'T', pageid: 1, snippet: 'S', wordcount: 10 }],
        totalResults: 13441,
        nextOffset: 10,
      }),
    });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: 'Python' });
    const result = await wikipediaSearchArticles.handler(input, ctx);

    expect(result.results).toHaveLength(1);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(13441);
    expect(enrichment.nextOffset).toBe(10);
    expect(enrichment.truncated).toBeUndefined();
    expect(enrichment.notice).toBeUndefined();
  });

  it('format renders title, pageid, wordcount, and snippet', () => {
    const output = {
      results: [{ title: 'Python', pageid: 23862, snippet: 'A language.', wordcount: 4000 }],
      language: 'en',
    };
    const blocks = wikipediaSearchArticles.format!(output);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('Python');
    expect(text).toContain('23862');
    expect(text).toContain('4000');
    expect(text).toContain('A language.');
  });

  it('throws invalid_language with data.reason when language code is malformed (issue #5)', async () => {
    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: 'Python', language: 'INVALID!!' });
    await expect(wikipediaSearchArticles.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_language' },
    });
  });

  it('throws invalid_language with data.reason for a nonexistent edition (issue #18)', async () => {
    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: 'Python', language: 'zz' });
    await expect(wikipediaSearchArticles.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_language' },
    });
  });

  it('rejects float limit at schema parse time (issue #14)', () => {
    expect(() => wikipediaSearchArticles.input.parse({ query: 'Python', limit: 5.7 })).toThrow();
  });

  it('rejects negative limit at schema parse time (issue #10)', () => {
    expect(() => wikipediaSearchArticles.input.parse({ query: 'Python', limit: -1 })).toThrow();
  });

  it('rejects zero limit at schema parse time (issue #10)', () => {
    expect(() => wikipediaSearchArticles.input.parse({ query: 'Python', limit: 0 })).toThrow();
  });

  it('passes non-default language to service', async () => {
    const searchFn = vi.fn().mockResolvedValue({
      results: [
        { title: 'Python (langage)', pageid: 999, snippet: 'Langage de prog.', wordcount: 3000 },
      ],
      totalResults: 1,
    });
    mockWikipediaService({
      search: searchFn,
    });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: 'Python', language: 'fr' });
    const result = await wikipediaSearchArticles.handler(input, ctx);

    expect(searchFn).toHaveBeenCalledWith('Python', 10, 'fr', ctx, 0, 'relevance');
    expect(result.language).toBe('fr');
  });

  it('format renders zero results correctly', () => {
    const output = { results: [], language: 'en' };
    const blocks = wikipediaSearchArticles.format!(output);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('0 results');
    expect(text).toContain('en');
  });

  it('enrichment totalCount reflects upstream total, not result array length', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({
        results: [{ title: 'T', pageid: 1, snippet: 'S', wordcount: 10 }],
        totalResults: 500,
      }),
    });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: 'test', limit: 1 });
    await wikipediaSearchArticles.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.totalCount).toBe(500);
  });

  it('handles unicode query without error', async () => {
    const searchFn = vi.fn().mockResolvedValue({ results: [], totalResults: 0 });
    mockWikipediaService({
      search: searchFn,
    });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: '東京タワー' });
    const result = await wikipediaSearchArticles.handler(input, ctx);
    expect(result.results).toHaveLength(0);
    expect(searchFn).toHaveBeenCalledWith('東京タワー', 10, 'en', ctx, 0, 'relevance');
  });

  it('format output does not contain env var names or secret patterns', () => {
    const output = {
      results: [
        {
          title: 'Test',
          pageid: 1,
          snippet: 'A snippet.',
          wordcount: 100,
        },
      ],
      language: 'en',
    };
    const blocks = wikipediaSearchArticles.format!(output);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).not.toMatch(/WIKIPEDIA_USER_AGENT|WIKIPEDIA_BASE_URL|process\.env/i);
    expect(text).not.toMatch(/Bearer\s+\S+|Authorization:/i);
  });

  it('service error propagates without swallowing', async () => {
    mockWikipediaService({
      search: vi.fn().mockRejectedValue(new Error('Network error')),
    });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: 'Python' });
    await expect(wikipediaSearchArticles.handler(input, ctx)).rejects.toThrow('Network error');
  });

  it('forwards offset to the service and echoes pagination enrichment (issue #22)', async () => {
    const searchFn = vi.fn().mockResolvedValue({
      results: [{ title: 'Result 6', pageid: 6, snippet: 'S', wordcount: 10 }],
      totalResults: 42,
      nextOffset: 10,
    });
    mockWikipediaService({
      search: searchFn,
    });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: 'Python', limit: 5, offset: 5 });
    await wikipediaSearchArticles.handler(input, ctx);

    expect(searchFn).toHaveBeenCalledWith('Python', 5, 'en', ctx, 5, 'relevance');
    const enrichment = getEnrichment(ctx);
    expect(enrichment.offset).toBe(5);
    expect(enrichment.shown).toBe(1);
    expect(enrichment.nextOffset).toBe(10);
  });

  it('pages through disjoint result sets via offset (issue #22)', async () => {
    const page1 = [
      { title: 'A', pageid: 1, snippet: 'S', wordcount: 10 },
      { title: 'B', pageid: 2, snippet: 'S', wordcount: 10 },
    ];
    const page2 = [
      { title: 'C', pageid: 3, snippet: 'S', wordcount: 10 },
      { title: 'D', pageid: 4, snippet: 'S', wordcount: 10 },
    ];
    const searchFn = vi
      .fn()
      .mockImplementation((_q: string, _l: number, _lang: string, _ctx: unknown, offset: number) =>
        offset === 0
          ? Promise.resolve({ results: page1, totalResults: 4, nextOffset: 2 })
          : Promise.resolve({ results: page2, totalResults: 4, nextOffset: undefined }),
      );
    mockWikipediaService({
      search: searchFn,
    });

    const ctx1 = createMockContext({ errors: wikipediaSearchArticles.errors });
    const r1 = await wikipediaSearchArticles.handler(
      wikipediaSearchArticles.input.parse({ query: 'Q', limit: 2, offset: 0 }),
      ctx1,
    );
    expect(getEnrichment(ctx1).nextOffset).toBe(2);

    const ctx2 = createMockContext({ errors: wikipediaSearchArticles.errors });
    const r2 = await wikipediaSearchArticles.handler(
      wikipediaSearchArticles.input.parse({ query: 'Q', limit: 2, offset: 2 }),
      ctx2,
    );
    expect(getEnrichment(ctx2).nextOffset).toBeUndefined();

    const ids2 = r2.results.map((x) => x.pageid);
    expect(r1.results.some((x) => ids2.includes(x.pageid))).toBe(false); // disjoint pages
  });

  it('omits nextOffset at the end of the result set (issue #22)', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({
        results: [{ title: 'Last', pageid: 9, snippet: 'S', wordcount: 10 }],
        totalResults: 6,
        nextOffset: undefined,
      }),
    });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: 'Python', offset: 5 });
    await wikipediaSearchArticles.handler(input, ctx);

    const enrichment = getEnrichment(ctx);
    expect(enrichment.offset).toBe(5);
    expect(enrichment.nextOffset).toBeUndefined();
  });

  it('returns an empty array with an end-of-results notice when offset is past the end (issue #22)', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({ results: [], totalResults: 12, nextOffset: undefined }),
    });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: 'Python', offset: 9999 });
    const result = await wikipediaSearchArticles.handler(input, ctx);

    expect(result.results).toHaveLength(0);
    const enrichment = getEnrichment(ctx);
    expect(enrichment.offset).toBe(9999);
    expect(enrichment.notice).toContain('end of the result set');
  });

  it('defaults offset to 0 when omitted (issue #22 backward-compat)', async () => {
    const searchFn = vi.fn().mockResolvedValue({
      results: [{ title: 'T', pageid: 1, snippet: 'S', wordcount: 10 }],
      totalResults: 1,
      nextOffset: undefined,
    });
    mockWikipediaService({
      search: searchFn,
    });

    const ctx = createMockContext({ errors: wikipediaSearchArticles.errors });
    const input = wikipediaSearchArticles.input.parse({ query: 'Test' });
    await wikipediaSearchArticles.handler(input, ctx);

    expect(searchFn).toHaveBeenCalledWith('Test', 10, 'en', ctx, 0, 'relevance');
    expect(getEnrichment(ctx).offset).toBe(0);
  });

  it('rejects negative offset at schema parse time (issue #22)', () => {
    expect(() => wikipediaSearchArticles.input.parse({ query: 'Python', offset: -1 })).toThrow();
  });

  it('rejects float offset at schema parse time (issue #22)', () => {
    expect(() => wikipediaSearchArticles.input.parse({ query: 'Python', offset: 2.5 })).toThrow();
  });

  it('escapes markdown-active upstream text in format() and leaves the structured value raw (issue #43)', () => {
    const snippet =
      'deployments of JSONP are subject to CSRF attacks. Because the HTML <script> element does not respect the same-origin _policy_';
    const output = {
      results: [{ title: 'JSONP <script>', pageid: 123, snippet, wordcount: 4200 }],
      language: 'en',
    };
    const text = wikipediaSearchArticles.format!(output)
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');

    expect(text).toContain('\\<script\\>');
    expect(text).toContain('\\_policy\\_');
    expect(text).toContain('JSONP \\<script\\>');
    expect(text).not.toContain('<script>');
    expect(output.results[0]?.snippet).toBe(snippet);
    expect(output.results[0]?.title).toBe('JSONP <script>');
  });
});

/** Every text block of a tool result, joined — the domain render plus the enrichment trailer. */
function contentText(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content
    .map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
    .join('\n');
}

/** The notice as a CommonMark reader takes it from content[]: the trailer's last paragraph. */
function renderedNotice(result: { content: Array<{ type: string; text?: string }> }) {
  return parseInlineText(result.content.at(-1)?.text ?? '').at(-1);
}

describe('wikipediaSearchArticles — contract path', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockWikipediaService();
  });

  it('renders a result on both surfaces (characterization)', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({
        results: [{ title: 'Python', pageid: 24, snippet: 'A genus of snakes.', wordcount: 1200 }],
        totalResults: 40,
        nextOffset: 1,
      }),
    });

    const result = await runToolContract(wikipediaSearchArticles, { query: 'Python', limit: 1 });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      results: [{ title: 'Python', pageid: 24, snippet: 'A genus of snakes.', wordcount: 1200 }],
      language: 'en',
      effectiveQuery: 'Python',
      totalCount: 40,
      offset: 0,
      shown: 1,
      nextOffset: 1,
    });
    const text = contentText(result);
    expect(text).toContain('### Python');
    expect(text).toContain('**Page ID:** 24 | **Words:** 1200');
    expect(text).toContain('A genus of snakes.');
  });
});

describe('wikipediaSearchArticles — spelling suggestion (issue #51)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockWikipediaService();
  });

  it('names the suggestion in the zero-hit notice and carries it as enrichment', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({
        results: [],
        totalResults: 0,
        suggestion: 'albert einstein relativity',
      }),
    });

    const result = await runToolContract(wikipediaSearchArticles, {
      query: 'albert einstien relativty',
    });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.suggestion).toBe('albert einstein relativity');
    expect(structured.notice).toBe(
      'No Wikipedia articles found for "albert einstien relativty" in language "en". Try different keywords or a broader query. Did you mean "albert einstein relativity"? Re-run with that query.',
    );
    const text = contentText(result);
    // The framework renders a generic trailer value as a code span, so the copied query carries no escapes.
    expect(text).toContain('\n**Did you mean:** `albert einstein relativity`\n');
    expect(text).toContain('Did you mean "albert einstein relativity"?');
  });

  it('carries the suggestion on a non-empty page without adding a notice', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({
        results: [
          { title: 'Albert Einstein', pageid: 736, snippet: 'Physicist.', wordcount: 20000 },
        ],
        totalResults: 8,
        suggestion: 'einstein',
      }),
    });

    const result = await runToolContract(wikipediaSearchArticles, { query: 'einstien' });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.suggestion).toBe('einstein');
    expect(structured.notice).toBeUndefined();
    expect(contentText(result)).toMatch(/\n\*\*Did you mean:\*\* `einstein`$/);
  });

  it('leaves the end-of-results notice alone past offset 0 even when a suggestion arrives', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({
        results: [],
        totalResults: 8,
        suggestion: 'einstein',
      }),
    });

    const result = await runToolContract(wikipediaSearchArticles, {
      query: 'einstien',
      offset: 20,
    });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.notice).toContain('end of the result set');
    expect(structured.notice).not.toContain('Did you mean');
    // The field itself still rides along — only the notice ignores it past offset 0.
    expect(structured.suggestion).toBe('einstein');
  });

  it('adds no suggestion field and keeps the zero-hit notice unchanged when upstream sends none', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({ results: [], totalResults: 0 }),
    });

    const result = await runToolContract(wikipediaSearchArticles, { query: 'xyzzy' });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured).not.toHaveProperty('suggestion');
    expect(structured.notice).toBe(
      'No Wikipedia articles found for "xyzzy" in language "en". Try different keywords or a broader query.',
    );
  });
});

describe('wikipediaSearchArticles — caller and upstream text inside the notice', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockWikipediaService();
  });

  /** Every Markdown-significant character, and a line-leading `#` after a break. */
  const QUERY = '*a* _b_ [c](d) `e` <f>\n# g';
  const SUGGESTION = '*s* _t_ [u] `v` <w>';

  it.each([
    {
      page: 'an empty first page',
      offset: 0,
      reply: { results: [], totalResults: 0, suggestion: SUGGESTION },
      notice: `No Wikipedia articles found for "${QUERY}" in language "en". Try different keywords or a broader query. Did you mean "${SUGGESTION}"? Re-run with that query.`,
    },
    {
      page: 'a page past the end',
      offset: 20,
      reply: { results: [], totalResults: 8 },
      notice: `No results at offset 20 for "${QUERY}" in language "en" (total matches: 8). The end of the result set was reached — lower the offset to page back.`,
    },
  ])(
    'reads the notice back from content[] as structuredContent carries it on $page',
    async ({ offset, reply, notice }) => {
      mockWikipediaService({ search: vi.fn().mockResolvedValue(reply) });

      const result = await runToolContract(wikipediaSearchArticles, { query: QUERY, offset });

      expect((result.structuredContent as Record<string, unknown>).notice).toBe(notice);
      expect(renderedNotice(result)).toBe(notice);
    },
  );

  it('renders the notice through the shared quoted-notice renderer', () => {
    expect(wikipediaSearchArticles.enrichmentTrailer?.notice?.render).toBe(quotedNotice);
  });
});

describe('wikipediaSearchArticles — description and Wikidata QID (issue #52)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockWikipediaService();
  });

  it('declares and renders description and wikibase_item per result, omitting them when absent', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({
        results: [
          {
            title: 'Python (programming language)',
            pageid: 23862,
            snippet: 'A high-level language.',
            wordcount: 5000,
            description: 'General-purpose programming language',
            wikibase_item: 'Q28865',
          },
          // Sparse: a QID but no short description (the service maps upstream's empty one to absent).
          {
            title: 'List of Python software',
            pageid: 3673376,
            snippet: 'Software written in Python.',
            wordcount: 900,
            wikibase_item: 'Q6595251',
          },
          // Sparsest: neither field.
          { title: 'Pythonidae', pageid: 99, snippet: 'Snakes.', wordcount: 800 },
        ],
        totalResults: 3,
      }),
    });

    const result = await runToolContract(wikipediaSearchArticles, { query: 'Python' });

    expect(result.isError).toBeFalsy();
    const results = (result.structuredContent as { results: Array<Record<string, unknown>> })
      .results;
    expect(results[0]).toMatchObject({
      description: 'General-purpose programming language',
      wikibase_item: 'Q28865',
    });
    expect(results[1]).not.toHaveProperty('description');
    expect(results[1]?.wikibase_item).toBe('Q6595251');
    expect(results[2]).not.toHaveProperty('description');
    expect(results[2]).not.toHaveProperty('wikibase_item');

    const text = contentText(result);
    expect(text).toContain('*General-purpose programming language*');
    expect(text).toContain('**Wikidata QID:** Q28865');
    expect(text).toContain('**Wikidata QID:** Q6595251');
    expect(text).not.toContain('undefined');
    // No notice: the lookup succeeded, and a missing description is upstream's own absence.
    expect((result.structuredContent as Record<string, unknown>).notice).toBeUndefined();
  });

  it('keeps the results and says descriptions could not be loaded when the lookup failed', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({
        results: [{ title: 'Python', pageid: 24, snippet: 'Snakes.', wordcount: 1200 }],
        totalResults: 40,
        nextOffset: 1,
        metaUnavailableCount: 1,
      }),
    });

    const result = await runToolContract(wikipediaSearchArticles, { query: 'Python', limit: 1 });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as Record<string, unknown>;
    expect((structured.results as unknown[]).length).toBe(1);
    expect(structured.notice).toContain('Descriptions and Wikidata QIDs could not be loaded');
    expect(contentText(result)).toContain('Descriptions and Wikidata QIDs could not be loaded');
  });

  it('emits one notice carrying both the window cut and the failed lookup', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({
        results: Array.from({ length: 10 }, (_, i) => ({
          title: `R${i}`,
          pageid: i,
          snippet: 'S',
          wordcount: 10,
        })),
        totalResults: 13441,
        nextOffset: undefined,
        metaUnavailableCount: 10,
      }),
    });

    const result = await runToolContract(wikipediaSearchArticles, {
      query: 'Python',
      offset: 9990,
    });

    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.truncated).toBe(true);
    expect(structured.notice).toContain('10,000');
    expect(structured.notice).toContain('Descriptions and Wikidata QIDs could not be loaded');
  });
});

describe('wikipediaSearchArticles — the 500-result page (issue #84)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockWikipediaService();
  });

  /** `n` service results whose pageids run up from `first`. */
  const rows = (n: number, first = 1) =>
    Array.from({ length: n }, (_, i) => ({
      title: `Page ${first + i}`,
      pageid: first + i,
      snippet: 'S',
      wordcount: 10,
    }));

  const RETRY_ADVICE =
    'wikipedia_get_summary returns both for any one title, or re-run the search to retry.';

  it('advertises limit with only the safe-integer bound, naming 500 as the clamp point', () => {
    const { properties } = z.toJSONSchema(wikipediaSearchArticles.input, { io: 'input' }) as {
      properties: Record<string, unknown>;
    };
    expect(properties.limit).toEqual({
      type: 'integer',
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
      default: 10,
      description:
        'Maximum number of results to return per page (default 10). Positive integers above 500 are clamped with a notice.',
    });
  });

  it('passes a limit of 500 through unclamped', async () => {
    const searchFn = vi.fn().mockResolvedValue({
      results: rows(500),
      totalResults: 782,
      nextOffset: 500,
      metaUnavailableCount: 0,
    });
    mockWikipediaService({ search: searchFn });

    const result = await runToolContract(wikipediaSearchArticles, {
      query: 'incategory:"Rivers of France"',
      limit: 500,
    });

    expect(searchFn).toHaveBeenCalledWith(
      'incategory:"Rivers of France"',
      500,
      'en',
      expect.anything(),
      0,
      'relevance',
    );
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.shown).toBe(500);
    expect(structured).not.toHaveProperty('requestedLimit');
    expect(structured).not.toHaveProperty('appliedLimit');
    expect(structured).not.toHaveProperty('notice');
    expect(contentText(result)).toContain('**500 results** (en)');
  });

  it('clamps a limit of 501 to 500 through the real input parse, disclosed on both surfaces', async () => {
    const searchFn = vi.fn().mockResolvedValue({
      results: rows(500),
      totalResults: 782,
      nextOffset: 500,
      metaUnavailableCount: 0,
    });
    mockWikipediaService({ search: searchFn });

    const result = await runToolContract(wikipediaSearchArticles, { query: 'q', limit: 501 });

    expect(searchFn).toHaveBeenCalledWith('q', 500, 'en', expect.anything(), 0, 'relevance');
    expect(result.structuredContent).toMatchObject({
      requestedLimit: 501,
      appliedLimit: 500,
      shown: 500,
      notice:
        'Requested limit 501 was clamped to 500 results per page. Continue with nextOffset, keeping the same query and sort.',
    });
    const text = contentText(result);
    expect(text).toContain('Requested limit 501 was clamped to 500 results per page.');
    expect(text).toContain('**requestedLimit:** 501\n**appliedLimit:** 500\n');
  });

  it('counts the results a failed lookup chunk left without metadata, on both surfaces', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({
        results: rows(500),
        totalResults: 782,
        nextOffset: 500,
        metaUnavailableCount: 50,
      }),
    });

    const result = await runToolContract(wikipediaSearchArticles, { query: 'q', limit: 500 });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as Record<string, unknown>).notice).toBe(
      `Descriptions and Wikidata QIDs could not be loaded for 50 of 500 results on this page, so those results carry neither. ${RETRY_ADVICE}`,
    );
    expect(contentText(result)).toContain(
      'Descriptions and Wikidata QIDs could not be loaded for 50 of 500 results on this page, so those results carry neither.',
    );
  });

  it('keeps the whole-page wording when every result lacks metadata', async () => {
    mockWikipediaService({
      search: vi.fn().mockResolvedValue({
        results: rows(500),
        totalResults: 782,
        nextOffset: 500,
        metaUnavailableCount: 500,
      }),
    });

    const result = await runToolContract(wikipediaSearchArticles, { query: 'q', limit: 500 });

    expect((result.structuredContent as Record<string, unknown>).notice).toBe(
      `Descriptions and Wikidata QIDs could not be loaded for this page, so results carry neither. ${RETRY_ADVICE}`,
    );
  });

  it.each([undefined, 'Filter ignored.'])(
    'composes the window cut, clamp and partial failure with warning %s',
    async (searchWarning) => {
      mockWikipediaService({
        search: vi.fn().mockResolvedValue({
          results: rows(400, 9601),
          totalResults: 737_926,
          nextOffset: undefined,
          metaUnavailableCount: 50,
          searchWarning,
        }),
      });

      const result = await runToolContract(wikipediaSearchArticles, {
        query: 'river',
        limit: 501,
        offset: 9600,
      });

      expect(result.structuredContent).toMatchObject({
        requestedLimit: 501,
        appliedLimit: 500,
        truncated: true,
        cap: 10_000,
        shown: 400,
        notice: `Wikipedia serves at most 10,000 results per query, and this page ends there. 727926 further matches exist but no offset reaches them — narrow the query with more specific terms to bring them into the first 10,000. Requested limit 501 was clamped to 500 results per page. Continue with nextOffset, keeping the same query and sort. Descriptions and Wikidata QIDs could not be loaded for 50 of 400 results on this page, so those results carry neither. ${RETRY_ADVICE}${searchWarning ? ' Filter ignored.' : ''}`,
      });
      const text = contentText(result);
      if (searchWarning) expect(text).toContain('Filter ignored.');
      for (const segment of ['727926 further matches', 'clamped to 500', '50 of 400 results']) {
        expect(text).toContain(segment);
      }
    },
  );
});

describe('wikipediaSearchArticles — upstream envelopes', () => {
  const TOO_BUSY = 'Search is currently too busy. Please try again later.';
  const tooBusy = () =>
    Response.json({ error: { code: 'cirrussearch-too-busy-error', info: TOO_BUSY } });
  const isSearch = (request: Request) => new URL(request.url).searchParams.get('list') === 'search';

  /**
   * Run the real service against a strict fetch fake, so the handler, the service's retry, and the
   * envelope classification all run. `replies` answer the search request in order, the last one
   * repeating; the description lookup gets an empty page.
   */
  function stubSearch(...replies: Array<() => Response>) {
    let next = 0;
    const http = createFetchMock([
      {
        match: isSearch,
        respond: () => (replies[Math.min(next++, replies.length - 1)] as () => Response)(),
      },
      {
        match: (request) => new URL(request.url).searchParams.has('pageids'),
        respond: () => Response.json({ query: { pages: [] } }),
      },
    ]);
    http.install();
    onTestFinished(() => {
      http.restore();
    });
    return {
      requests: () => http.calls.length,
      searches: () => http.calls.filter((c) => isSearch(c.request)).length,
    };
  }

  /** Run the tool on a fake clock, so the retry ladder completes without sleeping through it. */
  async function run(input: Parameters<typeof runToolContract<typeof wikipediaSearchArticles>>[1]) {
    const pending = runToolContract(wikipediaSearchArticles, input);
    await vi.runAllTimersAsync();
    return await pending;
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    initWikipediaService({} as AppConfig, createInMemoryStorage(), 'wikipedia-mcp-server/test');
    vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
      hosts: { en: 'https://en.wikipedia.org' },
      fetchedAt: '2026-09-22T00:00:00.000Z',
    });
  });

  it('keeps the search index spelling and order when the snippet covers a different topic', async () => {
    stubSearch(() =>
      Response.json({
        query: {
          searchinfo: { totalhits: 10 },
          search: [
            {
              title: 'Swedish Empire',
              pageid: 7,
              snippet: 'Other <span class="searchmatch">provisions</span>',
              wordcount: 12,
              sectiontitle: 'Peace of Westphalia',
              redirecttitle: 'Realm of Sweden',
            },
            {
              title: 'Carbon capture',
              pageid: 8,
              snippet: 'Elsewhere',
              wordcount: 3,
              sectiontitle: 'Captage du CO2',
              redirecttitle: '',
            },
            {
              title: 'Music',
              pageid: 9,
              snippet: 'Albums',
              wordcount: 0,
              redirecttitle: 'Rock & Roll * [live](x) <b>',
            },
            { title: 'Treaty', pageid: 10, snippet: '', wordcount: 4, sectiontitle: '  ' },
          ],
        },
        continue: { sroffset: 8 },
      }),
    );
    const result = await run({ query: 'provisions', limit: 4, offset: 4 });
    expect(result.structuredContent).toMatchObject({
      nextOffset: 8,
      results: [
        {
          title: 'Swedish Empire',
          snippet: 'Other provisions',
          matched_section: 'Peace of Westphalia',
          matched_redirect: 'Realm of Sweden',
        },
        { title: 'Carbon capture', matched_section: 'Captage du CO2' },
        { title: 'Music', matched_redirect: 'Rock & Roll * [live](x) <b>' },
        { title: 'Treaty', snippet: '' },
      ],
    });
    const { results } = wikipediaSearchArticles.output.parse(result.structuredContent);
    expect(results[1]).not.toHaveProperty('matched_redirect');
    expect(results[2]).not.toHaveProperty('matched_section');
    expect(results[3]).not.toHaveProperty('matched_section');
    expect(results[3]).not.toHaveProperty('matched_redirect');
    const parsed = parseInlineText(contentText(result)).join('\n');
    expect(parsed).toContain(
      'Matched section: Peace of Westphalia\nMatched redirect: Realm of Sweden\nOther provisions',
    );
    expect(parsed).toContain('Matched section: Captage du CO2');
    expect(parsed).toContain('Matched redirect: Rock & Roll * [live](x) <b>');
    expect(parsed.match(/Matched (?:section|redirect):/g)).toHaveLength(4);
  });

  it('keeps a paged result free of warnings from other modules', async () => {
    stubSearch(() =>
      Response.json({
        warnings: { extracts: { warnings: 'Unrelated module warning' } },
        query: {
          searchinfo: { totalhits: 2 },
          search: [{ title: 'Bridge', pageid: 24, snippet: 'Crossing', wordcount: 12 }],
        },
        continue: { sroffset: 1 },
      }),
    );
    const result = await run({ query: 'bridge', limit: 1 });
    expect(result.structuredContent).toMatchObject({ shown: 1, totalCount: 2, nextOffset: 1 });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(contentText(result)).toContain('### Bridge');
    expect(contentText(result)).not.toContain('Unrelated module warning');
  });

  it('preserves the entire search warning on a successful page, including line breaks', async () => {
    const warning =
      'Only a subset of categories has been applied.\n# Invalid [value](url) for *filter*.';
    stubSearch(() =>
      Response.json({
        warnings: { search: { warnings: warning }, main: { warnings: 'Other warning' } },
        query: {
          searchinfo: { totalhits: 9 },
          search: [{ title: 'Biology', pageid: 17, snippet: 'Life', wordcount: 50 }],
        },
        continue: { sroffset: 1 },
      }),
    );
    const result = await run({ query: 'deepcat:"Biology" nearcoord:bogus', limit: 1 });
    expect(result.structuredContent).toMatchObject({
      results: [{ title: 'Biology', pageid: 17, snippet: 'Life', wordcount: 50 }],
      notice: warning,
      shown: 1,
      totalCount: 9,
      nextOffset: 1,
    });
    expect(renderedNotice(result)).toBe(warning);
    expect(contentText(result)).not.toContain('Other warning');
  });

  it.each([0, 50])('adds a search warning to an empty page at offset %i', async (offset) => {
    stubSearch(() =>
      Response.json({
        warnings: { search: { warnings: 'Invalid coordinate.' } },
        query: { searchinfo: { totalhits: 0 }, search: [] },
      }),
    );
    const result = await run({ query: 'nearcoord:bogus', limit: 501, offset });
    const notice = z.object({ notice: z.string() }).parse(result.structuredContent).notice;
    expect(notice).toContain('clamped to 500');
    expect(notice).toContain(offset ? 'No results at offset 50' : 'No Wikipedia articles found');
    expect(notice).toMatch(/Invalid coordinate\.$/);
    expect(renderedNotice(result)).toBe(notice);
  });

  it('retries a too-busy search and renders the results on both surfaces', async () => {
    const { searches } = stubSearch(tooBusy, () =>
      Response.json({
        query: {
          searchinfo: { totalhits: 1 },
          search: [{ title: 'Python', pageid: 24, snippet: 'A genus of snakes.', wordcount: 1200 }],
        },
      }),
    );

    const result = await run({ query: 'Python' });

    expect(searches()).toBe(2);
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      results: [{ title: 'Python', pageid: 24, snippet: 'A genus of snakes.', wordcount: 1200 }],
      totalCount: 1,
      shown: 1,
    });
    const text = contentText(result);
    expect(text).toContain('### Python');
    expect(text).not.toContain('too busy');
  });

  it('retries into an empty page and keeps the no-results notice', async () => {
    const { searches } = stubSearch(tooBusy, () =>
      Response.json({ query: { searchinfo: { totalhits: 0 }, search: [] } }),
    );

    const result = await run({ query: 'xyzzy' });

    expect(searches()).toBe(2);
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.results).toEqual([]);
    expect(structured.notice).toContain('No Wikipedia articles found for "xyzzy"');
    expect(contentText(result)).toContain('No Wikipedia articles found for "xyzzy"');
  });

  it('reports the exhausted ladder on both surfaces after four requests', async () => {
    const { searches } = stubSearch(tooBusy);

    const result = await run({ query: 'the', offset: 9990 });

    const message = `Wikipedia API error: ${TOO_BUSY} (failed after 4 attempts)`;
    expect(searches()).toBe(4);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        message,
        data: { retryAttempts: 4 },
      },
    });
    expect(contentText(result)).toContain(message);
  });

  it('never reaches upstream for an offset past the window or an invalid limit', async () => {
    const { requests } = stubSearch(tooBusy);

    const pastWindow = await run({ query: 'Python', offset: 10_000 });
    expect(pastWindow.structuredContent).toMatchObject({
      error: { data: { reason: 'offset_too_large' } },
    });

    const overCap = await run({ query: 'Python', limit: 0 });
    expect(overCap.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });

    expect(requests()).toBe(0);
  });
});

describe('wikipediaSearchArticles — 500-result pages through the service (issue #84)', () => {
  const EN = 'https://en.wikipedia.org';

  /** The Action API query parameters of a request to the English edition, or undefined otherwise. */
  const params = (request: Request) => {
    const url = new URL(request.url);
    return url.origin === EN && url.pathname === '/w/api.php' ? url.searchParams : undefined;
  };
  const isSearch = (request: Request) => params(request)?.get('list') === 'search';
  const isLookup = (request: Request) => params(request)?.has('pageids') === true;

  /**
   * A search reply serving `srlimit` hits from `sroffset`, cut at `totalhits` and at the 10,000
   * window the way CirrusSearch cuts a page.
   */
  const searchReply = (totalhits: number) => (request: Request) => {
    const offset = Number(params(request)?.get('sroffset'));
    const reachable = Math.min(totalhits, 10_000);
    const end = Math.min(offset + Number(params(request)?.get('srlimit')), reachable);
    return Response.json({
      query: {
        searchinfo: { totalhits },
        search: Array.from({ length: Math.max(0, end - offset) }, (_, i) => ({
          title: `Page ${offset + i + 1}`,
          pageid: offset + i + 1,
          snippet: 'S',
          wordcount: 10,
        })),
      },
      ...(end < reachable && { continue: { sroffset: end } }),
    });
  };

  /** A lookup reply with a description and QID for every pageid the request names. */
  const lookupReply = (request: Request) =>
    Response.json({
      query: {
        pages: (params(request)?.get('pageids') ?? '').split('|').map((id) => ({
          pageid: Number(id),
          description: `About ${id}`,
          pageprops: { wikibase_item: `Q${id}` },
        })),
      },
    });

  function stubUpstream(
    lookup: (request: Request) => Response | Promise<Response>,
    totalhits = 782,
  ) {
    const http = createFetchMock([
      { match: isSearch, respond: searchReply(totalhits) },
      { match: isLookup, respond: lookup },
    ]);
    http.install();
    onTestFinished(() => {
      http.restore();
    });
    return {
      searches: () =>
        http.calls
          .filter((call) => isSearch(call.request))
          .map((call) => [
            params(call.request)?.get('sroffset'),
            params(call.request)?.get('srlimit'),
          ]),
      lookups: () => http.calls.filter((call) => isLookup(call.request)).length,
    };
  }

  /** Run the tool on the fake clock, so a stalled lookup ends on the budget without sleeping. */
  async function run(
    input: Parameters<typeof runToolContract<typeof wikipediaSearchArticles>>[1],
    signal?: AbortSignal,
  ) {
    const pending = runToolContract(
      wikipediaSearchArticles,
      input,
      signal ? { context: { signal } } : undefined,
    );
    await vi.runAllTimersAsync();
    return await pending;
  }

  /** The rendered result headings, one per result in `content[]`. */
  const headings = (text: string) => text.match(/^### Page \d+$/gm) ?? [];

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    initWikipediaService({} as AppConfig, createInMemoryStorage(), 'wikipedia-mcp-server/test');
    vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
      hosts: { en: EN },
      fetchedAt: '2026-11-11T00:00:00.000Z',
    });
  });

  it('returns 500 results with description and QID on both surfaces from one search and ten lookups', async () => {
    const upstream = stubUpstream(lookupReply);

    const result = await run({ query: 'incategory:"Rivers of France"', limit: 500 });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      results: Array<{ pageid: number; description?: string; wikibase_item?: string }>;
    };
    expect(structured.results.map((r) => r.pageid)).toEqual(
      Array.from({ length: 500 }, (_, i) => i + 1),
    );
    expect(
      structured.results.filter(
        (r) => r.description === `About ${r.pageid}` && r.wikibase_item === `Q${r.pageid}`,
      ),
    ).toHaveLength(500);
    expect(result.structuredContent).toMatchObject({
      shown: 500,
      nextOffset: 500,
      totalCount: 782,
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
    const text = contentText(result);
    expect(text).toContain('**500 results** (en)');
    expect(headings(text)).toHaveLength(500);
    for (const pageid of [1, 250, 500]) {
      expect(text).toContain(
        `### Page ${pageid}\n*About ${pageid}*\n**Page ID:** ${pageid} | **Words:** 10 | **Wikidata QID:** Q${pageid}`,
      );
    }
    expect(upstream.searches()).toEqual([['0', '500']]);
    expect(upstream.lookups()).toBe(10);
  });

  it('answers offset 9600 with the 400 results up to the window, cut and disclosed', async () => {
    const upstream = stubUpstream(lookupReply, 737_926);

    const result = await run({ query: 'river', offset: 9600, limit: 500 });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      shown: 400,
      truncated: true,
      cap: 10_000,
      totalCount: 737_926,
    });
    expect(result.structuredContent).not.toHaveProperty('nextOffset');
    expect(headings(contentText(result))).toHaveLength(400);
    expect(contentText(result)).toContain('727926 further matches exist');
    expect(upstream.searches()).toEqual([['9600', '500']]);
    expect(upstream.lookups()).toBe(8);
  });

  it('answers offset 9990 with the last 10 results, cut and disclosed (characterization)', async () => {
    stubUpstream(lookupReply, 737_926);

    const result = await run({ query: 'river', offset: 9990, limit: 500 });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ shown: 10, truncated: true, cap: 10_000 });
    expect(headings(contentText(result))).toHaveLength(10);
  });

  it('propagates a caller cancellation during the lookups as RequestCancelled, not a degraded page', async () => {
    const caller = new AbortController();
    let lookups = 0;
    // The lookups never answer; the caller leaves once four are in flight.
    stubUpstream(
      (request) =>
        new Promise<Response>((_, reject) => {
          request.signal.addEventListener('abort', () => reject(request.signal.reason), {
            once: true,
          });
          if (++lookups === 4) caller.abort(new DOMException('caller left', 'AbortError'));
        }),
    );

    const result = await run({ query: 'q', limit: 500 }, caller.signal);

    // A page degraded after the abort would carry the signal's own reason as its message.
    const message = 'fetch GET https://en.wikipedia.org/…?… was aborted.';
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled, message },
    });
    expect(contentText(result)).toContain(message);
    expect(contentText(result)).not.toContain('caller left');
    expect(lookups).toBe(4);
  });
});

describe('wikipediaSearchArticles — typographic quote normalization and operator guidance (#125, #130)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockWikipediaService();
  });

  it('straightens paired curly quotes before calling the service and echoes effectiveQuery on both surfaces', async () => {
    const searchFn = vi.fn().mockResolvedValue({
      results: [
        {
          title: 'Peace of Westphalia',
          pageid: 23781,
          snippet: 'Series of peace treaties.',
          wordcount: 6000,
        },
      ],
      totalResults: 6,
    });
    mockWikipediaService({ search: searchFn });

    const result = await runToolContract(wikipediaSearchArticles, {
      query: 'incategory:“1648 treaties”',
    });

    expect(result.isError).toBeFalsy();
    expect(searchFn).toHaveBeenCalledWith(
      'incategory:"1648 treaties"',
      10,
      'en',
      expect.anything(),
      0,
      'relevance',
    );
    expect(result.structuredContent).toMatchObject({
      effectiveQuery: 'incategory:"1648 treaties"',
      totalCount: 6,
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(contentText(result)).toContain('incategory:"1648 treaties"');
  });

  it.each([
    {
      label: 'zero-hit first page',
      offset: 0,
      totalResults: 0,
      expectedNotice:
        'No Wikipedia articles found for "incategory:"1648 treaties"" in language "en". Try different keywords or a broader query.',
    },
    {
      label: 'past-end page',
      offset: 20,
      totalResults: 6,
      expectedNotice:
        'No results at offset 20 for "incategory:"1648 treaties"" in language "en" (total matches: 6). The end of the result set was reached — lower the offset to page back.',
    },
  ])(
    'reports the normalized query in the $label notice on both surfaces',
    async ({ offset, totalResults, expectedNotice }) => {
      mockWikipediaService({
        search: vi.fn().mockResolvedValue({ results: [], totalResults }),
      });

      const result = await runToolContract(wikipediaSearchArticles, {
        query: 'incategory:“1648 treaties”',
        offset,
      });

      expect(result.structuredContent).toMatchObject({
        effectiveQuery: 'incategory:"1648 treaties"',
        notice: expectedNotice,
      });
      expect(renderedNotice(result)).toBe(expectedNotice);
    },
  );

  it.each(['27” monitor', 'insource:/“test”/'])(
    'forwards exempted query %s verbatim to the service and effectiveQuery',
    async (query) => {
      const searchFn = vi.fn().mockResolvedValue({ results: [], totalResults: 0 });
      mockWikipediaService({ search: searchFn });

      const result = await runToolContract(wikipediaSearchArticles, { query });

      expect(searchFn).toHaveBeenCalledWith(query, 10, 'en', expect.anything(), 0, 'relevance');
      expect(result.structuredContent).toMatchObject({ effectiveQuery: query });
    },
  );

  it('advertises nearcoord: and linksto: in query description and quote normalization in effectiveQuery', () => {
    expect(wikipediaSearchArticles.input.shape.query.description).toContain(
      'nearcoord:500m,47.6017,-122.3319',
    );
    expect(wikipediaSearchArticles.input.shape.query.description).toContain('linksto:"Title"');
    expect(wikipediaSearchArticles.enrichment?.effectiveQuery.description).toContain('typographic');
  });
});

describe('wikipediaSearchArticles — last_edited timestamp (issue #141)', () => {
  const EN = 'https://en.wikipedia.org';

  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, createInMemoryStorage(), 'wikipedia-mcp-server/test');
    vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
      hosts: { en: EN },
      fetchedAt: '2026-12-29T00:00:00.000Z',
    });
  });

  it('returns last_edited on both surfaces across search requests with zero extra calls and sparse omission', async () => {
    const http = createFetchMock([
      {
        match: (request) => {
          const url = new URL(request.url);
          return url.origin === EN && url.searchParams.get('list') === 'search';
        },
        respond: () =>
          Response.json({
            query: {
              searchinfo: { totalhits: 3 },
              search: [
                {
                  title: 'Inter Milan',
                  pageid: 15116,
                  wordcount: 15505,
                  snippet: 'Lumen Field in <span class="searchmatch">Seattle</span>',
                  timestamp: '2026-12-29T14:11:40Z',
                },
                {
                  title: 'Sparse No Timestamp',
                  pageid: 4997,
                  wordcount: 17440,
                  snippet: 'Missing timestamp upstream.',
                },
                {
                  title: 'Sparse Empty Timestamp',
                  pageid: 81858235,
                  wordcount: 16620,
                  snippet: 'Blank timestamp upstream.',
                  timestamp: '',
                },
              ],
            },
          }),
      },
      {
        match: (request) => {
          const url = new URL(request.url);
          return url.origin === EN && url.searchParams.has('pageids');
        },
        respond: () =>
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
                  title: 'Sparse No Timestamp',
                },
              ],
            },
          }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await runToolContract(wikipediaSearchArticles, {
      query: 'seattle fire',
      sort: 'last_edit_desc',
      limit: 3,
    });

    expect(result.isError).toBeFalsy();
    // 1 search request + 1 page-meta lookup, zero extra requests for timestamps.
    expect(http.calls).toHaveLength(2);
    const searchUrl = new URL(http.calls[0]!.request.url);
    expect(searchUrl.searchParams.get('srprop')).toBe(
      'snippet|wordcount|timestamp|sectiontitle|redirecttitle',
    );
    expect(searchUrl.searchParams.get('srsort')).toBe('last_edit_desc');

    const structured = result.structuredContent as { results: Array<Record<string, unknown>> };
    expect(structured.results[0]).toMatchObject({
      title: 'Inter Milan',
      pageid: 15116,
      wordcount: 15505,
      last_edited: '2026-12-29T14:11:40Z',
      description: 'Italian football club',
      wikibase_item: 'Q631',
    });
    expect(structured.results[1]).not.toHaveProperty('last_edited');
    expect(structured.results[2]).not.toHaveProperty('last_edited');

    const text = contentText(result);
    expect(text).toContain(
      '**Page ID:** 15116 | **Words:** 15505 | **Wikidata QID:** Q631 | **Last edited:** 2026-12-29T14:11:40Z',
    );
    expect(text).toContain('**Page ID:** 4997 | **Words:** 17440\nMissing timestamp upstream.');
    expect(text).toContain('**Page ID:** 81858235 | **Words:** 16620\nBlank timestamp upstream.');
    // Only the one populated item renders the Last edited label.
    expect(text.match(/\*\*Last edited:\*\*/g)).toHaveLength(1);
  });

  it('renders last_edited without wikibase_item and escapes markdown-active values for CommonMark parity', () => {
    const hostileTimestamp = '2026-12-29 *est* | [rev](x) <tag>';
    const output = {
      results: [
        {
          title: 'Standard',
          pageid: 1,
          snippet: 'ISO date.',
          wordcount: 100,
          last_edited: '2026-12-29T14:11:40Z',
        },
        {
          title: 'Mirror',
          pageid: 2,
          snippet: 'Unusual timestamp.',
          wordcount: 200,
          last_edited: hostileTimestamp,
        },
      ],
      language: 'en',
    };

    const rendered = wikipediaSearchArticles.format!(output)
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('\n');

    expect(rendered).toContain(
      '**Page ID:** 1 | **Words:** 100 | **Last edited:** 2026-12-29T14:11:40Z',
    );
    expect(rendered).not.toContain('<tag>');
    const parsed = parseInlineText(rendered);
    expect(parsed).toContain(
      'Page ID: 1 | Words: 100 | Last edited: 2026-12-29T14:11:40Z\nISO date.',
    );
    expect(parsed).toContain(
      `Page ID: 2 | Words: 200 | Last edited: ${hostileTimestamp}\nUnusual timestamp.`,
    );
    expect(output.results[1]?.last_edited).toBe(hostileTimestamp);
  });

  it('documents last_edited in tool description and sort behavior for last_edit_desc vs create_timestamp_desc', () => {
    expect(wikipediaSearchArticles.description).toContain('last_edited');
    const sortDesc = wikipediaSearchArticles.input.shape.sort.description;
    expect(sortDesc).toContain('last_edit_desc');
    expect(sortDesc).toContain('last_edited');
    expect(sortDesc).toContain('create_timestamp_desc');
    const report = validateDefinitions({ tools: [wikipediaSearchArticles] });
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(report.passed).toBe(true);
  });
});
