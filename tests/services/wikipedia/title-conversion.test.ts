/**
 * @fileoverview MediaWiki title conversion before redirect resolution on current and pinned reads.
 * @module tests/services/wikipedia/title-conversion.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { wikipediaGetArticle } from '@/mcp-server/tools/definitions/wikipedia-get-article.tool.js';
import { wikipediaGetLanguages } from '@/mcp-server/tools/definitions/wikipedia-get-languages.tool.js';
import { wikipediaGetPageviews } from '@/mcp-server/tools/definitions/wikipedia-get-pageviews.tool.js';
import { wikipediaGetReferences } from '@/mcp-server/tools/definitions/wikipedia-get-references.tool.js';
import { wikipediaGetRevisions } from '@/mcp-server/tools/definitions/wikipedia-get-revisions.tool.js';
import { wikipediaGetSections } from '@/mcp-server/tools/definitions/wikipedia-get-sections.tool.js';
import { wikipediaGetSummary } from '@/mcp-server/tools/definitions/wikipedia-get-summary.tool.js';
import {
  getWikipediaService,
  initWikipediaService,
} from '@/services/wikipedia/wikipedia-service.js';
import { ZH_VARIANTS } from '../../helpers/zh-variants.js';

const input = { title: '電磁感應', language: 'zh' };
const alias = { title: '電磁感應現象', language: 'zh' };
const stored = { title: '电磁感应', pageid: 173918 };
const missing = { error: { code: 'missingtitle' } };
const text = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((block) => block.text).join('\n');

beforeEach(() => {
  initWikipediaService({} as AppConfig, createInMemoryStorage(), 'test');
  vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
    hosts: { zh: 'https://zh.wikipedia.org' },
    fetchedAt: '2026-12-05T00:00:00.000Z',
  });
});

function upstream(query?: (request: Request) => Promise<Response> | Response) {
  const calls: URLSearchParams[] = [];
  const http = createFetchMock([
    {
      match: () => true,
      respond: (request) => {
        const { pathname, searchParams: p } = new URL(request.url);
        calls.push(p);
        if (pathname.includes('/summary/'))
          return Response.json({ ...stored, extract: '电磁感应' });
        if (pathname.includes('/pageviews/')) return Response.json({ items: [] });
        if (p.get('meta') === 'siteinfo') {
          return Response.json({
            query: { general: { variants: ZH_VARIANTS.map((code) => ({ code })) } },
          });
        }
        const name = p.get('page') ?? p.get('titles');
        const redirects =
          name === '电磁感应现象' || name === alias.title
            ? [{ from: '电磁感应现象', to: stored.title }]
            : [];
        if (p.get('action') === 'parse') {
          if (!p.has('oldid') && name !== stored.title && name !== '电磁感应现象')
            return Response.json(missing);
          return Response.json({
            parse: {
              ...stored,
              redirects,
              revid: 92420869,
              tocdata: { sections: [{ line: '原理', index: '1' }] },
              text: '<p>原理</p><table class="wikitable"><tr><th>量</th></tr><tr><td>電流</td></tr></table>',
            },
          });
        }
        if (query) return query(request);
        if (
          name !== stored.title &&
          (!p.has('converttitles') || (name !== input.title && name !== alias.title))
        ) {
          return Response.json({ query: { pages: [{ title: name, missing: true }] } });
        }
        const to = name === alias.title ? '电磁感应现象' : stored.title;
        if (!p.has('redirects')) {
          return Response.json({
            query: { converted: [{ from: name, to }], pages: [{ title: to }] },
          });
        }
        return Response.json({
          query: {
            redirects,
            pages: [
              {
                ...stored,
                extract: '<p>電磁感應原理</p>',
                revisions: [{ revid: 92420869, timestamp: '2026-10-01T00:00:00Z' }],
                langlinks: [
                  {
                    lang: 'en',
                    title: 'Electromagnetic induction',
                    url: 'https://en.wikipedia.org/wiki/Electromagnetic_induction',
                  },
                ],
              },
            ],
          },
        });
      },
    },
  ]);
  http.install();
  onTestFinished(() => http.restore());
  return calls;
}

it('keeps stored names on the single-request path for current and historical reads', async () => {
  const calls = upstream();
  const svc = getWikipediaService();
  const ctx = createMockContext();
  await svc.getSections('电磁感应', 'zh', ctx);
  await svc.getSections('电磁感应', 'zh', ctx, undefined, 92420869);
  await svc.getSummary('电磁感应', 'zh', ctx);
  // Current getSections runs parse + concurrent prop=flagged; historical getSections and summary are 1 call each.
  expect(calls).toHaveLength(4);
  const nonFlagged = calls.filter((p) => p.get('prop') !== 'flagged');
  expect(nonFlagged).toHaveLength(3);
  expect(nonFlagged[0]?.get('page')).toBe('电磁感应');
  expect(nonFlagged[1]?.get('oldid')).toBe('92420869');
});

it('never retries a missing oldid by title', async () => {
  const http = createFetchMock([{ match: () => true, respond: () => Response.json(missing) }]);
  http.install();
  onTestFinished(() => http.restore());
  const result = await runToolContract(wikipediaGetSections, { ...input, revision_id: '123' });
  expect(result.isError).toBe(true);
  expect(http.calls).toHaveLength(1);
});

it.each([
  ['full text', () => runToolContract(wikipediaGetArticle, input)],
  ['languages', () => runToolContract(wikipediaGetLanguages, input)],
  [
    'pageviews',
    () =>
      runToolContract(wikipediaGetPageviews, { ...input, start: '2026-10-01', end: '2026-10-02' }),
  ],
  [
    'historical ownership',
    () => runToolContract(wikipediaGetSections, { ...input, revision_id: '92420869' }),
  ],
  ['references', () => runToolContract(wikipediaGetReferences, input)],
  ['section', () => runToolContract(wikipediaGetArticle, { ...input, section_index: 0 })],
] as const)('resolves the stored spelling for %s on both surfaces', async (label, read) => {
  const calls = upstream();
  const result = await read();
  expect(result.structuredContent).toMatchObject({
    [label === 'languages' ? 'source_title' : 'title']: '电磁感应',
  });
  expect(result.structuredContent).not.toHaveProperty('redirected_from');
  expect(text(result)).toContain('电磁感应');
  expect(text(result)).not.toContain('Redirected from');
  expect(calls.filter((p) => p.has('titles')).map((p) => p.get('converttitles'))).toEqual(
    label === 'section' || label === 'references' ? ['true', 'true'] : ['true'],
  );
});

it.each([undefined, 'zh-tw'])(
  'checks summary redirects after conversion (variant %s)',
  async (variant) => {
    upstream();
    const result = await runToolContract(wikipediaGetSummary, { ...input, variant });
    const extract = variant ? '電磁感應原理' : '电磁感应';
    expect(result.structuredContent).toMatchObject({ title: '电磁感应', extract });
    expect(result.structuredContent).not.toHaveProperty('redirected_from');
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(text(result)).toContain(extract);
    expect(text(result)).not.toContain('could not be checked');
  },
);

it('preserves the stored alias on parse and query reads and keeps table selection', async () => {
  const calls = upstream();
  const table = await runToolContract(wikipediaGetArticle, {
    ...alias,
    section_index: 0,
    table_index: 1,
    variant: 'zh-tw',
  });
  const sections = await runToolContract(wikipediaGetSections, alias);
  const revisions = await runToolContract(wikipediaGetRevisions, alias);
  for (const result of [table, sections, revisions]) {
    expect(result.structuredContent).toMatchObject({
      title: '电磁感应',
      redirected_from: '电磁感应现象',
    });
    expect(text(result)).toContain('电磁感应现象');
  }
  expect(text(table)).toContain('電流');
  expect(
    calls
      .filter((p) => p.has('section'))
      .map((p) => [p.get('page'), p.get('section'), p.get('variant')]),
  ).toEqual([
    ['電磁感應現象', '0', 'zh-tw'],
    ['电磁感应现象', '0', 'zh-tw'],
  ]);
});

it('checks a genuine miss only once and keeps the original recovery', async () => {
  const calls = upstream();
  const result = await runToolContract(wikipediaGetSections, {
    title: '無此頁Z6728',
    language: 'zh',
  });
  expect(result.structuredContent).toMatchObject({ error: { data: { reason: 'not_found' } } });
  expect(text(result)).toContain('wikipedia_search_articles');
  // parse miss + #102 conversion lookup + #118 nearmatch lookup (0 retries), plus 1 concurrent prop=flagged.
  expect(calls.filter((p) => p.get('prop') !== 'flagged').map((p) => p.get('action'))).toEqual([
    'parse',
    'query',
    'query',
  ]);
});

it.each(['lookup', 'retry', 'empty', 'incomplete', 'empty-pages', 'blank-page'] as const)(
  'does not infer an absent article from a failed conversion (%s)',
  async (failure) => {
    const http = createFetchMock([
      {
        match: () => true,
        respond: (request) => {
          const params = new URL(request.url).searchParams;
          if (params.get('page') === input.title) return Response.json(missing);
          if (failure === 'empty') return Response.json({});
          if (failure === 'incomplete') return Response.json({ query: { converted: [{}] } });
          if (failure === 'empty-pages') return Response.json({ query: { pages: [] } });
          if (failure === 'blank-page') return Response.json({ query: { pages: [{}] } });
          if (failure === 'retry' && params.has('titles')) {
            return Response.json({
              query: { converted: [{ from: input.title, to: stored.title }] },
            });
          }
          return new Response(null, { status: 404 });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());
    const result = await runToolContract(wikipediaGetSections, input);
    expect(
      http.calls.filter(
        ({ request }) => new URL(request.url).searchParams.get('prop') !== 'flagged',
      ),
    ).toHaveLength(failure === 'retry' ? 3 : 2);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: expect.stringContaining('Retry'),
      },
    });
    expect(text(result)).toContain('Retry');
    expect(text(result)).not.toContain('not_found');
  },
);

it.each([
  [
    'wikipedia_get_sections (uz Al-Nassr)',
    'uz',
    'https://uz.wikipedia.org',
    'Al-Nassr',
    324761,
    () => runToolContract(wikipediaGetSections, { title: 'Al-Nassr', language: 'uz' }),
  ],
  [
    'wikipedia_get_article section_index 0 (uz Al-Nassr)',
    'uz',
    'https://uz.wikipedia.org',
    'Al-Nassr',
    324761,
    () =>
      runToolContract(wikipediaGetArticle, {
        title: 'Al-Nassr',
        language: 'uz',
        section_index: 0,
      }),
  ],
  [
    'wikipedia_get_references (sr El Once, Pánuco)',
    'sr',
    'https://sr.wikipedia.org',
    'El Once, Pánuco',
    2530124,
    () => runToolContract(wikipediaGetReferences, { title: 'El Once, Pánuco', language: 'sr' }),
  ],
] as const)(
  'returns not_found with search hint when a redirect targets a missing page on %s',
  async (label, language, host, title, pageid, read) => {
    vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
      hosts: { [language]: host },
      fetchedAt: '2026-12-22T00:00:00.000Z',
    });
    const actions: string[] = [];
    const http = createFetchMock([
      {
        match: () => true,
        respond: (request) => {
          const p = new URL(request.url).searchParams;
          actions.push(p.get('action') ?? '');
          if (p.get('action') === 'parse') {
            return Response.json({
              error: { code: 'missingtitle', info: "The page you specified doesn't exist." },
            });
          }
          if (p.get('prop') === 'pageprops|flagged' || p.get('prop') === 'flagged') {
            return Response.json({
              batchcomplete: true,
              query: {
                redirects: [{ from: title, to: 'Missing target' }],
                pages: [{ ns: 0, title: 'Missing target', missing: true }],
              },
            });
          }
          return Response.json({
            batchcomplete: true,
            query: { pages: [{ pageid, ns: 0, title }] },
          });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await read();
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'not_found' },
      },
    });
    expect(text(result)).toContain('wikipedia_search_articles');
    expect(text(result)).not.toContain('could not resolve the title spelling');
    // Section reads also issue a parallel best-effort disambiguation query; sections and references also issue a parallel prop=flagged lookup alongside parse + #102 query + #118 nearmatch (0 retries).
    if (!label.includes('section_index')) {
      expect(
        http.calls
          .filter(({ request }) => new URL(request.url).searchParams.get('prop') !== 'flagged')
          .map(({ request }) => new URL(request.url).searchParams.get('action') ?? ''),
      ).toEqual(['parse', 'query', 'query']);
    }
  },
);

it('returns not_found for redirect-to-missing on language "en" under WIKIPEDIA_BASE_URL', async () => {
  initWikipediaService(
    {} as AppConfig,
    createInMemoryStorage(),
    'test',
    'https://wiki.internal.example',
  );
  const actions: string[] = [];
  const http = createFetchMock([
    {
      match: () => true,
      respond: (request) => {
        const p = new URL(request.url).searchParams;
        actions.push(p.get('action') ?? '');
        if (p.get('action') === 'parse') {
          return Response.json({
            error: { code: 'missingtitle', info: "The page you specified doesn't exist." },
          });
        }
        return Response.json({
          batchcomplete: true,
          query: { pages: [{ pageid: 42, ns: 0, title: 'BrokenRedirect' }] },
        });
      },
    },
  ]);
  http.install();
  onTestFinished(() => http.restore());

  const result = await runToolContract(wikipediaGetSections, {
    title: 'BrokenRedirect',
    language: 'en',
  });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: {
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'not_found' },
    },
  });
  expect(text(result)).toContain('wikipedia_search_articles');
  expect(
    http.calls
      .filter(({ request }) => new URL(request.url).searchParams.get('prop') !== 'flagged')
      .map(({ request }) => new URL(request.url).searchParams.get('action') ?? ''),
  ).toEqual(['parse', 'query', 'query']);
});

it.each([
  ['invalid', { pages: [{ title: 'BadTitle', invalid: true, invalidreason: 'Bad characters' }] }],
  ['special', { pages: [{ ns: -1, title: 'Special:BlankPage', special: true }] }],
  ['interwiki', { interwiki: [{ title: 'wikt:cat', iw: 'wikt' }] }],
] as const)(
  'keeps rejecting unnameable lookup entries as invalid_title (%s)',
  async (_kind, query) => {
    const http = createFetchMock([
      {
        match: () => true,
        respond: (request) => {
          const p = new URL(request.url).searchParams;
          if (p.get('action') === 'parse') return Response.json(missing);
          return Response.json({ batchcomplete: true, query });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await runToolContract(wikipediaGetSections, input);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_title' },
      },
    });
  },
);

it('does not start another lookup when the converted parse also misses', async () => {
  const calls = upstream(() =>
    Response.json({ query: { converted: [{ from: input.title, to: '已刪除' }] } }),
  );
  const result = await runToolContract(wikipediaGetSections, input);
  expect(result.structuredContent).toMatchObject({ error: { data: { reason: 'not_found' } } });
  // parse miss + #102 conversion + converted parse miss + #118 nearmatch (0 further parse retries), plus 1 concurrent prop=flagged.
  expect(calls.filter((p) => p.get('prop') !== 'flagged').map((p) => p.get('action'))).toEqual([
    'parse',
    'query',
    'parse',
    'query',
  ]);
  expect(text(result)).toContain('電磁感應');
});

it('shares the summary lookup budget across the miss, conversion, and second parse', async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const http = createFetchMock([
    {
      match: () => true,
      respond: async (request) => {
        const url = new URL(request.url);
        if (url.pathname.includes('/summary/'))
          return Response.json({ ...stored, extract: '电磁感应' });
        if (url.searchParams.get('page') === stored.title) {
          return new Promise<Response>((_, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason), {
              once: true,
            });
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
        return Response.json(
          url.searchParams.has('page')
            ? missing
            : { query: { converted: [{ from: input.title, to: stored.title }] } },
        );
      },
    },
  ]);
  http.install();
  onTestFinished(() => http.restore());
  const start = Date.now();
  const pending = runToolContract(wikipediaGetSummary, input);
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(http.calls).toHaveLength(4);
  expect(Date.now() - start).toBe(5000);
  expect(result.structuredContent).toMatchObject({
    title: '电磁感应',
    notice: expect.stringContaining('could not be checked'),
  });
  expect(text(result)).toContain('could not be checked');
});

it('propagates cancellation during the optional conversion without a second parse', async () => {
  const caller = new AbortController();
  const calls = upstream(() => {
    caller.abort();
    throw caller.signal.reason;
  });
  const result = await runToolContract(wikipediaGetSummary, input, {
    context: { signal: caller.signal },
  });
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.RequestCancelled },
  });
  expect(text(result)).toContain('was aborted');
  expect(calls.map((p) => p.get('action'))).toEqual([null, 'parse', 'query']);
});
