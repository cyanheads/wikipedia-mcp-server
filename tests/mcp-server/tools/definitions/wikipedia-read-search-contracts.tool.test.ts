/** @fileoverview Contract regressions for summary, redirects, outlines, and search controls. */
import { z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { allToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { wikipediaGetArticle } from '@/mcp-server/tools/definitions/wikipedia-get-article.tool.js';
import { wikipediaGetLanguages } from '@/mcp-server/tools/definitions/wikipedia-get-languages.tool.js';
import { wikipediaGetPageviews } from '@/mcp-server/tools/definitions/wikipedia-get-pageviews.tool.js';
import { wikipediaGetReferences } from '@/mcp-server/tools/definitions/wikipedia-get-references.tool.js';
import { wikipediaGetRevisions } from '@/mcp-server/tools/definitions/wikipedia-get-revisions.tool.js';
import { wikipediaGetSections } from '@/mcp-server/tools/definitions/wikipedia-get-sections.tool.js';
import { wikipediaGetSummary } from '@/mcp-server/tools/definitions/wikipedia-get-summary.tool.js';
import { wikipediaSearchArticles } from '@/mcp-server/tools/definitions/wikipedia-search-articles.tool.js';
import { wikipediaSearchNearby } from '@/mcp-server/tools/definitions/wikipedia-search-nearby.tool.js';
import {
  getWikipediaService,
  initWikipediaService,
} from '@/services/wikipedia/wikipedia-service.js';
import { readBackText } from '../../../helpers/commonmark.js';
import { ZH_VARIANTS } from '../../../helpers/zh-variants.js';

beforeEach(() => {
  vi.restoreAllMocks();
  initWikipediaService({} as AppConfig, createInMemoryStorage(), 'test', 'https://example.org');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function text(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((block) => block.text ?? '').join('\n');
}

function expectActionRequests(calls: readonly { request: Request }[], action: string): void {
  for (const { request } of calls) {
    const url = new URL(request.url);
    expect(request.method).toBe('GET');
    expect(url.origin).toBe('https://example.org');
    expect(url.pathname).toBe('/w/api.php');
    expect(url.searchParams.get('action')).toBe(action);
    expect(request.headers.get('User-Agent')).toBe('test');
    expect(request.headers.get('accept')).toBe('application/json');
  }
}

/** The calls for one MediaWiki action, including any page-property lookups. */
function callsFor(calls: readonly { request: Request }[], action: string): { request: Request }[] {
  return calls.filter(({ request }) => new URL(request.url).searchParams.get('action') === action);
}

/** A section read's page-property lookup: one `action=query` for disambiguation + FlaggedRevs state. */
function expectPagePropLookup(calls: readonly { request: Request }[], title: string): void {
  const lookups = callsFor(calls, 'query');
  expect(lookups).toHaveLength(1);
  expectActionRequests(lookups, 'query');
  const params = new URL(lookups[0]!.request.url).searchParams;
  expect(params.get('titles')).toBe(title);
  expect(params.get('prop')).toBe('pageprops|flagged');
  expect(params.get('ppprop')).toBe('disambiguation');
}

it.each(allToolDefinitions)(
  '$name advertises default "en" in inputSchema and accepts omitted or empty language',
  (tool) => {
    const schema = z.toJSONSchema(tool.input, { io: 'input' }) as {
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(schema.properties.language).toMatchObject({ type: 'string', default: 'en' });
    expect(schema.required ?? []).not.toContain('language');

    const field = tool.input.shape.language;
    expect(field.parse('fr')).toBe('fr');
    // Non-title tools default in Zod; the seven title-taking read tools defer defaulting to the
    // handler so explicit language: "en" can be distinguished from omitted/"" when title is a
    // non-en URL.
    if ('title' in tool.input.shape) {
      expect(field.parse(undefined)).toBeUndefined();
      expect(field.parse('')).toBe('');
    } else {
      expect(field.parse(undefined)).toBe('en');
      expect(field.parse('')).toBe('en');
    }
  },
);

const tableRequest = { title: 'Tables', language: 'en', section_index: 1, table_index: 1 };

it.each(['fixed host', 'missing revision'])('omits permalinks for a %s', async (reason) => {
  const fixed = reason === 'fixed host';
  initWikipediaService(
    {} as AppConfig,
    createInMemoryStorage(),
    'test',
    fixed ? 'https://en.wikipedia.org' : undefined,
  );
  vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
    hosts: { en: 'https://en.wikipedia.org' },
    fetchedAt: '2026-12-15T00:00:00.000Z',
  });
  const title = 'Tables';
  const revid = fixed ? 42 : undefined;
  const http = createFetchMock([
    {
      match: /\/summary\//,
      respond: Response.json({ title, revision: fixed ? '42' : undefined, extract: 'Body.' }),
    },
    {
      match: /action=parse/,
      respond: Response.json({
        parse: {
          title,
          revid,
          text: '<p>Body.</p>',
          tocdata: { sections: [{ index: '1', line: 'History' }] },
        },
      }),
    },
    {
      match: /action=query/,
      respond: Response.json({
        query: { pages: [{ title, extract: '<p>Body.</p>', revisions: [{ revid }] }] },
      }),
    },
  ]);
  http.install();
  onTestFinished(() => http.restore());
  const reads = [
    await runToolContract(wikipediaGetSummary, { title }),
    await runToolContract(wikipediaGetArticle, { title }),
    await runToolContract(wikipediaGetArticle, { title, section_index: 0 }),
    await runToolContract(wikipediaGetSections, { title }),
  ];
  // A references response without revid is already an error.
  if (fixed) reads.push(await runToolContract(wikipediaGetReferences, { title }));
  for (const read of reads) {
    expect(read.isError).toBeFalsy();
    if (fixed) expect(read.structuredContent).toHaveProperty('revision_id', '42');
    expect(read.structuredContent).not.toHaveProperty('revision_url');
    expect(text(read)).not.toContain('oldid=');
  }
  expect(http.calls).toHaveLength(fixed ? 9 : 6);
});

const tableCursor = {
  kind: 'wikipedia_table_v1',
  title: 'Tables',
  language: 'en',
  sectionIndex: 1,
  tableIndex: 1,
  revisionId: 42,
  offset: 1,
  limit: 40000,
};

function expectPinnedTableRequests(calls: readonly { request: Request }[]) {
  expect(calls).toHaveLength(2);
  expectActionRequests(calls, 'parse');
  const requests = calls.map(({ request }) => new URL(request.url).searchParams);
  for (const params of requests) {
    expect(params.get('oldid')).toBe('42');
    expect(params.has('page')).toBe(false);
    expect(params.has('redirects')).toBe(false);
  }
  expect(requests.map((p) => [p.get('prop'), p.get('section')])).toEqual([
    ['text|revid', '1'],
    ['properties|revid', null],
  ]);
}

it.each([undefined, '42'])(
  'reports a failed pinned table lookup with revision_id %s',
  async (revision_id) => {
    const http = createFetchMock([
      {
        match: () => true,
        respond: () =>
          Response.json({
            parse: {
              title: 'Tables',
              revid: 42,
              text: '<table class="wikitable"><tr><th>A</th></tr><tr><td>B</td></tr></table>',
            },
          }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());
    const result = await runToolContract(wikipediaGetArticle, {
      ...tableRequest,
      cursor: encodeCursor(tableCursor),
      revision_id,
      limit: 501,
    });
    expect(result.structuredContent).toMatchObject({
      revision_id: '42',
      row_offset: 1,
      rows_returned: 1,
      notice: expect.stringContaining('wikipedia_get_sections with revision_id 42'),
    });
    expect(result.structuredContent).not.toHaveProperty('page_type');
    expect(text(result)).toContain('wikipedia_get_sections with revision_id 42');
    expect(text(result)).toContain('501 was clamped to 500');
    expect(text(result)).not.toContain('wikipedia_get_summary');
    expectPinnedTableRequests(http.calls);
  },
);

it('propagates caller cancellation through a pinned table fetch without restarting (#67)', async () => {
  const caller = new AbortController();
  const http = createFetchMock([
    {
      match: () => true,
      respond: () => {
        caller.abort();
        throw new DOMException('Stop table read', 'AbortError');
      },
    },
  ]);
  http.install();
  try {
    const result = await runToolContract(
      wikipediaGetArticle,
      { ...tableRequest, cursor: encodeCursor(tableCursor) },
      { context: { signal: caller.signal } },
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(text(result)).toContain('was aborted');
    expectPinnedTableRequests(http.calls);
  } finally {
    http.restore();
  }
});

it.each([
  { input: { title: 'Tables', table_index: 1 }, reason: 'invalid_table' },
  { input: { title: 'Tables', section_index: 1, cursor: 'bad' }, reason: 'invalid_table' },
  ...[
    'bad',
    // encodeCursor refuses a fractional offset, so a forged one is encoded by hand.
    Buffer.from(JSON.stringify({ ...tableCursor, offset: 1.5 })).toString('base64url'),
    encodeCursor({ ...tableCursor, revisionId: 0 }),
    encodeCursor({ ...tableCursor, title: 'Other' }),
    encodeCursor({ ...tableCursor, language: 'fr' }),
    encodeCursor({ ...tableCursor, sectionIndex: 2 }),
    encodeCursor({ ...tableCursor, tableIndex: 2 }),
    encodeCursor({ ...tableCursor, extra: true }),
    ...[
      true,
      [],
      {},
      { redirect_section: 'Section' },
      { redirected_from: 7 },
      { redirected_from: '  ' },
      { redirected_from: 'Alias', redirect_section: '' },
      { redirected_from: 'Alias', redirect_section: false },
      { redirected_from: 'Alias', extra: 1 },
    ].map((redirect) => encodeCursor({ ...tableCursor, redirect })),
    ...[
      null,
      {},
      { since: '', reviewedRevisionId: '10' },
      { since: '   ', reviewedRevisionId: '10' },
      { since: '2024-10-29T20:23:28Z', reviewedRevisionId: '0' },
      { since: '2024-10-29T20:23:28Z', reviewedRevisionId: '42' },
      { since: '2024-10-29T20:23:28Z', reviewedRevisionId: '99' },
      { since: '2024-10-29T20:23:28Z', reviewedRevisionId: 'abc' },
      { since: '2024-10-29T20:23:28Z', reviewedRevisionId: '10', extra: 1 },
    ].map((pendingReview) => encodeCursor({ ...tableCursor, pendingReview })),
  ].map((cursor) => ({ input: { ...tableRequest, cursor }, reason: 'invalid_cursor' })),
])('rejects $reason before any upstream call on both surfaces (#67)', async ({ input, reason }) => {
  const fetch = vi.spyOn(globalThis, 'fetch');
  const result = await runToolContract(wikipediaGetArticle, input);
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: {
      code: JsonRpcErrorCode.ValidationError,
      data: { reason, recovery: { hint: expect.stringContaining('table_index') } },
    },
  });
  expect(text(result)).toContain(reason);
  expect(text(result)).toContain('table_index');
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  {
    response: {
      parse: {
        title: 'Tables',
        revid: 42,
        text: '<table class="wikitable"><tr><th>H</th></tr></table>',
      },
    },
    input: { ...tableRequest, table_index: 2 },
    reason: 'invalid_table',
    code: JsonRpcErrorCode.ValidationError,
  },
  {
    response: {
      parse: {
        title: 'Tables',
        revid: 42,
        text: '<table class="wikitable"><tr><th>H</th></tr></table>',
      },
    },
    input: { ...tableRequest, cursor: encodeCursor({ ...tableCursor, offset: 999 }) },
    reason: 'invalid_cursor',
    code: JsonRpcErrorCode.ValidationError,
  },
  {
    response: { error: { code: 'nosuchrevid', info: 'missing' } },
    input: { ...tableRequest, cursor: encodeCursor(tableCursor) },
    reason: 'revision_unavailable',
    code: JsonRpcErrorCode.ServiceUnavailable,
  },
])(
  'renders service $reason with recovery on both surfaces (#67)',
  async ({ response, input, reason, code }) => {
    const http = createFetchMock([{ match: () => true, respond: () => Response.json(response) }]);
    http.install();
    try {
      const result = await runToolContract(wikipediaGetArticle, input);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code, data: { reason, recovery: { hint: expect.any(String) } } },
      });
      expect(text(result)).toContain(reason);
      expect(text(result)).toContain('Recovery:');
      if ('cursor' in input) expectPinnedTableRequests(http.calls);
      else {
        const parses = callsFor(http.calls, 'parse');
        expect(parses).toHaveLength(1);
        expectActionRequests(parses, 'parse');
        expect(new URL(parses[0]!.request.url).searchParams.get('section')).toBe('1');
        expectPagePropLookup(http.calls, 'Tables');
        expect(http.calls).toHaveLength(2);
      }
    } finally {
      http.restore();
    }
  },
);

/** Retrying a cursor pinned to a gone or hidden revision never succeeds; a transient miss may. */
const TABLE_RETRY_OR_RESTART =
  'Retry the same cursor if the failure was transient; if the pinned revision no longer exists or is hidden, omit cursor to start over at the current revision.';

it.each([
  { upstreamCode: 'nosuchrevid', info: 'There is no revision with ID 42.' },
  {
    upstreamCode: 'permissiondenied',
    info: "You don't have permission to view deleted text or changes between deleted revisions.",
  },
])(
  'tells the caller to start over, not retry, when the pinned table revision is gone ($upstreamCode)',
  async ({ upstreamCode, info }) => {
    const http = createFetchMock([
      {
        match: () => true,
        respond: (request) =>
          Response.json(
            new URL(request.url).searchParams.has('oldid')
              ? { error: { code: upstreamCode, info } }
              : {
                  parse: {
                    title: 'Tables',
                    revid: 43,
                    text: '<table class="wikitable"><tr><th>H</th></tr></table>',
                  },
                },
          ),
      },
    ]);
    http.install();
    try {
      const result = await runToolContract(wikipediaGetArticle, {
        ...tableRequest,
        cursor: encodeCursor(tableCursor),
      });
      const hint =
        'Omit cursor to start over at the current revision; retrying this cursor cannot succeed.';
      expect(result.structuredContent).toEqual({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: `The table cursor is pinned to revision 42, which no longer exists or is hidden (${upstreamCode}).`,
          data: {
            reason: 'revision_unavailable',
            revisionId: 42,
            upstreamCode,
            recovery: { hint },
          },
        },
      });
      expect(text(result)).toContain(`Recovery: ${hint}`);
      expect(text(result)).not.toContain('Retry');

      // Following the hint works: the same request without the cursor reads the current revision.
      const restarted = await runToolContract(wikipediaGetArticle, tableRequest);
      expect(restarted.structuredContent).toMatchObject({ revision_id: '43', table_index: 1 });
    } finally {
      http.restore();
    }
  },
);

it.each([
  {
    name: 'another error envelope',
    response: { error: { code: 'internal_api_error_DBQueryError', info: 'Database error' } },
    message: 'The pinned table revision 42 could not be read (internal_api_error_DBQueryError).',
    data: { revisionId: 42, upstreamCode: 'internal_api_error_DBQueryError' },
  },
  {
    name: 'no HTML',
    response: { parse: { title: 'Tables', revid: 42 } },
    message:
      'The table response did not contain the requested revision and HTML. Retry the same request.',
    data: {},
  },
])(
  'keeps retry first when the pinned table revision may still be readable ($name)',
  async ({ response, message, data }) => {
    const http = createFetchMock([{ match: () => true, respond: () => Response.json(response) }]);
    http.install();
    try {
      const result = await runToolContract(wikipediaGetArticle, {
        ...tableRequest,
        cursor: encodeCursor(tableCursor),
      });
      expect(result.structuredContent).toEqual({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message,
          data: {
            reason: 'revision_unavailable',
            ...data,
            recovery: { hint: TABLE_RETRY_OR_RESTART },
          },
        },
      });
      expect(text(result)).toContain(`Recovery: ${TABLE_RETRY_OR_RESTART}`);
    } finally {
      http.restore();
    }
  },
);

it('declares revision_unavailable covering both cursor and revision_id', () => {
  expect(
    wikipediaGetArticle.errors?.find((entry) => entry.reason === 'revision_unavailable'),
  ).toMatchObject({
    when: 'The requested revision_id or cursor-pinned table revision no longer exists, is hidden, or cannot be read or verified.',
    recovery:
      'Retry if the failure was transient; if the revision no longer exists or is hidden, omit cursor and revision_id to read the current revision, or omit cursor and pick another revision_id from wikipedia_get_revisions.',
  });
});

it('carries paged rows, revision, cursor and the repeated header on both surfaces (#67, #85)', async () => {
  const value = 'é_*'.repeat(7000);
  const html = `<table class="wikitable"><caption>Cap</caption><tr><th>H</th></tr><tr><td>${value}</td></tr><tr><td>tail</td></tr></table>`;
  const http = createFetchMock([
    {
      match: () => true,
      respond: (request) => {
        const prop = new URL(request.url).searchParams.get('prop');
        if (prop === 'pageprops|flagged')
          return Response.json({ query: { pages: [{ title: 'Tables' }] } });
        if (prop === 'properties|revid')
          return Response.json({ parse: { revid: 42, properties: { disambiguation: '' } } });
        return Response.json({ parse: { title: 'Tables', revid: 42, text: html } });
      },
    },
  ]);
  http.install();
  try {
    const first = await runToolContract(wikipediaGetArticle, {
      ...tableRequest,
      language: undefined,
      cursor: '',
      limit: 1,
    });
    const page1 = wikipediaGetArticle.output.parse(first.structuredContent);
    expect(page1.content).toBe('Cap\n\n| H |\n| --- |');
    expect(page1.next_cursor).toBeTruthy();
    expect(text(first)).toContain(page1.next_cursor);
    const second = await runToolContract(wikipediaGetArticle, {
      ...tableRequest,
      language: '',
      cursor: page1.next_cursor,
      limit: 1,
    });
    expect(second.structuredContent).toMatchObject({ language: 'en' });
    expect(text(second)).toContain('**Language:** en');
    const page2 = wikipediaGetArticle.output.parse(second.structuredContent);
    expect(page2.content).toBe(`| H |\n| --- |\n| ${value} |`);
    expect(page2).toMatchObject({
      revision_id: '42',
      rows_returned: 1,
      row_offset: 1,
      table_continued: true,
      truncated: false,
    });
    expect(page2).not.toHaveProperty('oversized_row');
    expect(text(second)).toContain('**Revision ID:** 42');
    // A continuation page reads as a GFM table: raw delimiters, escaped cells.
    expect(text(second)).toContain(`| H |\n| --- |\n| ${'é\\_\\*'.repeat(7000)} |`);
    expect(text(second)).toContain(page2.next_cursor);
    const last = await runToolContract(wikipediaGetArticle, {
      ...tableRequest,
      cursor: page2.next_cursor,
    });
    expect(last.structuredContent).toMatchObject({
      content: '| H |\n| --- |\n| tail |',
      row_offset: 2,
      rows_returned: 1,
    });
    expect(last.structuredContent).not.toHaveProperty('next_cursor');
    expect(text(last)).toContain('| H |\n| --- |\n| tail |');
    expect(first.structuredContent).not.toHaveProperty('page_type');
    for (const result of [second, last]) {
      expect(result.structuredContent).toMatchObject({
        page_type: 'disambiguation',
        notice: expect.stringContaining('disambiguation page'),
      });
      expect(text(result)).toContain('**Page type:** disambiguation');
      expect(text(result)).toContain('disambiguation page');
    }
    expect(http.calls).toHaveLength(6);
    expectPagePropLookup(http.calls, 'Tables');
    expectActionRequests(http.calls.slice(0, 1), 'parse');
    expect(new URL(http.calls[0]!.request.url).searchParams.get('page')).toBe('Tables');
    expectPinnedTableRequests(http.calls.slice(2, 4));
    expectPinnedTableRequests(http.calls.slice(4));
  } finally {
    http.restore();
  }
});

describe('table and reference pages by a caller limit (#85)', () => {
  /** A table read whose parse answers `html` at revision 42 and whose page-prop lookup flags nothing. */
  function tableUpstream(html: string) {
    const http = createFetchMock([
      {
        match: (request) => new URL(request.url).searchParams.get('action') === 'parse',
        respond: () =>
          Response.json({ parse: { title: 'Tables', revid: 42, text: html, properties: {} } }),
      },
      {
        match: () => true,
        respond: () => Response.json({ query: { pages: [{ pageid: 1, title: 'Tables' }] } }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());
    return http;
  }

  /** Every surface a caller reads before calling: description, input/output/enrichment schemas, errors. */
  const declared = (definition: typeof wikipediaGetArticle | typeof wikipediaGetReferences) =>
    JSON.stringify([
      definition.description,
      z.toJSONSchema(definition.input, { io: 'input' }),
      z.toJSONSchema(definition.output),
      z.toJSONSchema(z.object(definition.enrichment ?? {})),
      definition.errors,
    ]);
  const BYTE_BUDGET = /40,000|40000|UTF-8 bytes|byte budget|table-text budget/;
  /** A row or footnote over 40,000 bytes: what a byte cut flagged as oversized or split off alone. */
  const HUGE = 'x'.repeat(40_001);

  it.each([40000, 100])(
    "continues a table cursor recording limit %i at its offset, sized by the call's limit",
    async (recorded) => {
      const rows = Array.from({ length: 30 }, (_, i) => `<tr><td>r${i + 1}</td></tr>`).join('');
      const http = tableUpstream(`<table class="wikitable"><tr><th>H</th></tr>${rows}</table>`);
      const cursor = encodeCursor({ ...tableCursor, limit: recorded });
      const firstRows = (count: number) =>
        ['| H |', '| --- |', ...Array.from({ length: count }, (_, i) => `| r${i + 1} |`)].join(
          '\n',
        );

      const byDefault = await runToolContract(wikipediaGetArticle, { ...tableRequest, cursor });
      expect(byDefault.structuredContent).toMatchObject({
        revision_id: '42',
        table_rows: 31,
        row_offset: 1,
        rows_returned: 25,
        table_continued: true,
        content: firstRows(25),
      });
      expect(text(byDefault)).toContain(firstRows(25));
      const sized = await runToolContract(wikipediaGetArticle, {
        ...tableRequest,
        cursor,
        limit: 3,
      });
      expect(sized.structuredContent).toMatchObject({
        row_offset: 1,
        rows_returned: 3,
        content: firstRows(3),
      });
      expect(text(sized)).toContain('**Rows returned:** 3');
      expectPinnedTableRequests(http.calls.slice(0, 2));
      expectPinnedTableRequests(http.calls.slice(2));
    },
  );

  it('counts rendered infobox rows and resumes old cursors by source position', async () => {
    tableUpstream(
      '<table class="infobox"><tr><th>Fire</th></tr><tr><td><img src="a"></td></tr><tr><th>Date</th><td>1889</td></tr><tr><th>Location</th><td>Seattle</td></tr><tr><td><span class="wikidata-link">Edit</span></td></tr></table>',
    );
    const read = (offset: number) =>
      runToolContract(wikipediaGetArticle, {
        ...tableRequest,
        limit: 1,
        cursor: encodeCursor({ ...tableCursor, offset }),
      });
    const date = await read(1);
    const next = encodeCursor({ ...tableCursor, offset: 3, limit: 1 });
    expect(date.structuredContent).toMatchObject({
      table_rows: 3,
      row_offset: 1,
      rows_returned: 1,
      content: 'Date: 1889',
      next_cursor: next,
    });
    expect(text(date)).toContain(next);
    expect(text(date)).toContain('Date: 1889');
    const location = await read(3);
    expect(location.structuredContent).toMatchObject({
      table_rows: 3,
      row_offset: 2,
      rows_returned: 1,
      content: 'Location: Seattle',
    });
    expect(location.structuredContent).not.toHaveProperty('next_cursor');
    expect(text(location)).toContain('**Table rows:** 3\n**Row offset:** 2\n**Rows returned:** 1');
    expect(text(location)).toContain('Location: Seattle');
    const end = await read(4);
    expect(end.structuredContent).toMatchObject({
      table_rows: 3,
      row_offset: 3,
      rows_returned: 0,
      content: '',
    });
    expect(end.structuredContent).not.toHaveProperty('next_cursor');
    expect(text(end)).toContain('**Rows returned:** 0');
    expect(text(end)).not.toContain('Next cursor');
    const past = await read(5);
    expect(past.structuredContent).toMatchObject({ error: { data: { reason: 'invalid_cursor' } } });
    expect(text(past)).toContain('omit cursor to restart');
  });

  it('repeats the first visible grid header and keeps a chart-only cell on both surfaces', async () => {
    tableUpstream(
      '<table class="wikitable"><caption>Cap</caption><tr><td><img src="a"></td></tr><tr></tr><tr><th>H</th></tr><tr><td></td></tr><tr><td><div class="chart"><div>Legend</div></div></td></tr><tr></tr></table>',
    );
    const inline = await runToolContract(wikipediaGetArticle, {
      title: 'Tables',
      section_index: 1,
    });
    const header = '| H |\n| --- |';
    const grid = `${header}\n| [chart omitted] |`;
    expect(inline.structuredContent).toMatchObject({ content: `Cap\n\n${grid}` });
    expect(readBackText(text(inline))).toContain(grid);
    const first = await runToolContract(wikipediaGetArticle, { ...tableRequest, limit: 1 });
    const next = encodeCursor({ ...tableCursor, offset: 4, limit: 1, redirect: null });
    expect(first.structuredContent).toMatchObject({
      table_rows: 2,
      row_offset: 0,
      rows_returned: 1,
      content: `Cap\n\n${header}`,
      next_cursor: next,
    });
    const leading = await runToolContract(wikipediaGetArticle, {
      ...tableRequest,
      cursor: encodeCursor(tableCursor),
    });
    expect(leading.structuredContent).toMatchObject({
      row_offset: 0,
      rows_returned: 2,
      content: grid,
      table_continued: true,
    });
    const second = await runToolContract(wikipediaGetArticle, { ...tableRequest, cursor: next });
    expect(second.structuredContent).toMatchObject({
      row_offset: 1,
      rows_returned: 1,
      content: grid,
    });
    expect(second.structuredContent).not.toHaveProperty('next_cursor');
    expect(readBackText(text(second))).toContain(grid);
    const tail = await runToolContract(wikipediaGetArticle, {
      ...tableRequest,
      cursor: encodeCursor({ ...tableCursor, offset: 5 }),
    });
    expect(tail.structuredContent).toMatchObject({ row_offset: 2, rows_returned: 0, content: '' });
    expect(text(tail)).not.toContain(header);
  });

  it('reads the last row alone and rejects a cursor at the source row count', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => `<tr><td>r${i + 1}</td></tr>`).join('');
    tableUpstream(`<table class="wikitable"><tr><th>H</th></tr>${rows}</table>`);
    const read = (offset: number) =>
      runToolContract(wikipediaGetArticle, {
        ...tableRequest,
        cursor: encodeCursor({ ...tableCursor, offset }),
      });

    const last = await read(6);
    expect(last.structuredContent).toMatchObject({
      table_rows: 7,
      row_offset: 6,
      rows_returned: 1,
      content: '| H |\n| --- |\n| r6 |',
    });
    expect(last.structuredContent).not.toHaveProperty('next_cursor');

    const past = await read(7);
    expect(past.isError).toBe(true);
    expect(past.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message: 'The table cursor row offset is past the end of the pinned table.',
        data: {
          reason: 'invalid_cursor',
          recovery: { hint: expect.stringContaining('omit cursor') },
        },
      },
    });
    expect(text(past)).toContain('invalid_cursor');
    expect(text(past)).toContain('past the end of the pinned table');
    expect(text(past)).toContain('omit cursor to restart');
  });

  it('declares no byte budget for table or reference pages, and a references page renders none', () => {
    expect(declared(wikipediaGetArticle)).not.toMatch(BYTE_BUDGET);
    expect(declared(wikipediaGetReferences)).not.toMatch(BYTE_BUDGET);
    const rendered = wikipediaGetReferences.format!({
      title: 'Big',
      pageid: 1,
      url: 'https://example.org/wiki/Big',
      revision_id: '7',
      total_references: 2,
      references: [
        { id: 'cite_note-1', label: '1', text: HUGE },
        { id: 'cite_note-2', label: '2', text: 'Small.' },
      ],
      works: [],
      next_cursor: 'next',
    })
      .map((block) => ('text' in block ? block.text : ''))
      .join('\n');
    expect(rendered).toContain(HUGE);
    expect(rendered.replaceAll(HUGE, '')).not.toMatch(BYTE_BUDGET);
  });

  it('returns a row over 40,000 bytes beside the rows after it, with no byte-budget line', async () => {
    tableUpstream(
      `<table class="wikitable"><tr><th>H</th></tr><tr><td>${HUGE}</td></tr><tr><td>tail</td></tr></table>`,
    );
    const result = await runToolContract(wikipediaGetArticle, {
      ...tableRequest,
      cursor: encodeCursor(tableCursor),
    });
    expect(result.structuredContent).toMatchObject({
      row_offset: 1,
      rows_returned: 2,
      content: `| H |\n| --- |\n| ${HUGE} |\n| tail |`,
    });
    expect(result.structuredContent).not.toHaveProperty('oversized_row');
    expect(text(result)).toContain(`| ${HUGE} |\n| tail |`);
    expect(text(result).replaceAll(HUGE, '')).not.toMatch(BYTE_BUDGET);
  });
});

describe('script variants checked before any read request (#88)', () => {
  /** The configured host's `meta=siteinfo&siprop=general`: zh lists its converter's codes, en has no `variants`. */
  const SITEINFO = {
    zh: { query: { general: { lang: 'zh', variants: ZH_VARIANTS.map((code) => ({ code })) } } },
    en: { query: { general: { lang: 'en' } } },
  };
  const LIST_UNREADABLE =
    'Could not read the script variants the configured Wikipedia host accepts, so variant cannot be checked. Retry the call, or omit variant to read the text as stored.';

  type Result = Awaited<ReturnType<typeof runToolContract>>;
  /** Every read a `variant` gates, each on both sides of the branch its handler takes. */
  const READS: Array<{
    read: string;
    call: (language: string, variant: string) => Promise<Result>;
  }> = [
    {
      read: 'wikipedia_get_summary',
      call: (language, variant) =>
        runToolContract(wikipediaGetSummary, { title: '臺灣', language, variant }),
    },
    {
      read: 'wikipedia_get_sections',
      call: (language, variant) =>
        runToolContract(wikipediaGetSections, { title: '臺灣', language, variant }),
    },
    {
      read: 'a wikipedia_get_article full read',
      call: (language, variant) =>
        runToolContract(wikipediaGetArticle, { title: '臺灣', language, variant }),
    },
    {
      read: 'a wikipedia_get_article section read',
      call: (language, variant) =>
        runToolContract(wikipediaGetArticle, {
          title: '臺灣',
          language,
          section_index: 0,
          variant,
        }),
    },
    {
      read: 'a wikipedia_get_article table continuation',
      call: (language, variant) =>
        runToolContract(wikipediaGetArticle, {
          ...tableRequest,
          language,
          cursor: encodeCursor({ ...tableCursor, language }),
          variant,
        }),
    },
    {
      read: 'a wikipedia_get_references first page',
      call: (language, variant) =>
        runToolContract(wikipediaGetReferences, { title: '臺灣', language, variant }),
    },
  ];

  /** The host answers siteinfo with `siteinfo`; any other request is a read the check should have preceded. */
  function variantUpstream(siteinfo: () => Response) {
    const http = createFetchMock([
      {
        match: (request) => new URL(request.url).searchParams.get('meta') === 'siteinfo',
        respond: siteinfo,
      },
      { match: () => true, respond: () => new Response('read request', { status: 500 }) },
    ]);
    http.install();
    onTestFinished(() => http.restore());
    return http;
  }
  const requested = (http: ReturnType<typeof createFetchMock>) =>
    http.calls.map(({ request }) => new URL(request.url).searchParams.get('meta') ?? 'read');

  it.each(
    READS.flatMap((read) => [
      { ...read, edition: 'zh' as const, variant: 'zh-xx', variants: ZH_VARIANTS },
      { ...read, edition: 'en' as const, variant: 'zh-cn', variants: [] },
    ]),
  )(
    'rejects $variant on $edition as invalid_variant on $read before any read request, on both surfaces',
    async ({ call, edition, variant, variants }) => {
      const http = variantUpstream(() => Response.json(SITEINFO[edition]));
      const result = await call(edition, variant);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'invalid_variant',
            language: edition,
            variant,
            variants,
            recovery: { hint: expect.any(String) },
          },
        },
      });
      const { message } = (result.structuredContent as { error: { message: string } }).error;
      // This file runs the service under a single-instance override, whose host's list governs.
      expect(message).toContain('the configured Wikipedia host');
      for (const code of variants) expect(message).toContain(`"${code}"`);
      expect(text(result)).toContain(message);
      expect(text(result)).toContain('invalid_variant');
      expect(requested(http)).toEqual(['siteinfo']);
    },
  );

  it.each(READS)(
    'fails $read as ServiceUnavailable when the variant list cannot be read, before any read request',
    async ({ call }) => {
      vi.useFakeTimers();
      const http = variantUpstream(() => new Response('Unavailable', { status: 503 }));
      const pending = call('zh', 'zh-cn');
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.ServiceUnavailable, message: LIST_UNREADABLE },
      });
      expect(text(result)).toContain(LIST_UNREADABLE);
      // Two attempts at the list, then the failure, and never a read.
      expect(requested(http)).toEqual(['siteinfo', 'siteinfo']);
    },
  );
});

it('characterizes an empty valid regex search through the HTTP seam', async () => {
  const http = createFetchMock([
    {
      match: () => true,
      respond: () => Response.json({ query: { search: [], searchinfo: { totalhits: 0 } } }),
    },
  ]);
  http.install();
  try {
    const result = await runToolContract(wikipediaSearchArticles, {
      query: 'river intitle:/river/',
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ results: [], totalCount: 0 });
    expect(text(result)).toContain('No Wikipedia articles found');
    expect(http.calls).toHaveLength(1);
    expectActionRequests(http.calls, 'query');
    expect(new URL(http.calls[0]!.request.url).searchParams.get('srsearch')).toBe(
      'river intitle:/river/',
    );
  } finally {
    http.restore();
  }
});

it.each(['cirrussearch-regex-syntax-error', 'cirrussearch-regex-too-complex-error'])(
  'renders %s as invalid_query with upstream code and recovery on both surfaces',
  async (upstreamCode) => {
    const http = createFetchMock([
      {
        match: () => true,
        respond: () => Response.json({ error: { code: upstreamCode, info: 'Regex refused.' } }),
      },
    ]);
    http.install();
    try {
      const result = await runToolContract(wikipediaSearchArticles, {
        query: 'river insource:/[/',
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'invalid_query',
            upstreamCode,
            recovery: { hint: expect.stringContaining('regex') },
          },
        },
      });
      expect(text(result)).toContain('invalid_query');
      expect(text(result)).toContain(upstreamCode);
      expect(text(result)).toContain('regex');
      expect(text(result)).toContain('remove');
      expect(http.calls).toHaveLength(1);
      expectActionRequests(http.calls, 'query');
      expect(new URL(http.calls[0]!.request.url).searchParams.get('srsearch')).toBe(
        'river insource:/[/',
      );
    } finally {
      http.restore();
    }
  },
);

it.each([
  {
    upstreamCode: 'cirrussearch-query-too-long',
    query: 'a'.repeat(340),
    info: 'Search request is longer than the maximum allowed length. (Actual: 340; allowed: 300)',
    hint: 'Shorten the query to 300 characters or fewer.',
  },
  {
    upstreamCode: 'cirrussearch-query-too-long-with-exemptions',
    query: `incategory:"History of Seattle" ${'a'.repeat(320)}`,
    info: 'Search request is longer than the maximum allowed length. (Actual: 352, allowed: 300, not counting incategory)',
    hint: 'Shorten the query to 300 characters or fewer.',
  },
  {
    upstreamCode: 'cirrussearch-query-too-complex-error',
    query: 'a* b* c* d* e* f* g* h*',
    info: 'Your search query is too complex. It may contain too many wildcard characters, which can generate more conditions than the server is able to process. Try simplifying your query and search again.',
    hint: 'Simplify the query or reduce wildcard characters and try again.',
  },
])(
  'renders $upstreamCode as invalid_query with upstream code, message, and hint on both surfaces',
  async ({ upstreamCode, query, info, hint }) => {
    const http = createFetchMock([
      {
        match: () => true,
        respond: () => Response.json({ error: { code: upstreamCode, info } }),
      },
    ]);
    http.install();
    try {
      const result = await runToolContract(wikipediaSearchArticles, { query });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          message: `Wikipedia API error (${upstreamCode}): ${info}`,
          data: {
            reason: 'invalid_query',
            upstreamCode,
            recovery: { hint },
          },
        },
      });
      const rendered = text(result);
      expect(rendered).toContain('invalid_query');
      expect(rendered).toContain(upstreamCode);
      expect(rendered).toContain(info);
      expect(rendered).toContain(hint);
      expect(http.calls).toHaveLength(1);
      expectActionRequests(http.calls, 'query');
      expect(new URL(http.calls[0]!.request.url).searchParams.get('srsearch')).toBe(query);
    } finally {
      http.restore();
    }
  },
);

it('keeps no client-side maxLength on search query and declares length and complexity in invalid_query (#140)', async () => {
  const schema = z.toJSONSchema(wikipediaSearchArticles.input, { io: 'input' }) as {
    properties: Record<string, Record<string, unknown>>;
  };
  expect(schema.properties.query).not.toHaveProperty('maxLength');

  const invalidQueryContract = wikipediaSearchArticles.errors?.find(
    (entry) => entry.reason === 'invalid_query',
  );
  expect(invalidQueryContract).toMatchObject({
    code: JsonRpcErrorCode.ValidationError,
    thrownBy: 'service',
  });
  expect(invalidQueryContract?.when).toContain('regex');
  expect(invalidQueryContract?.when).toContain('300');
  expect(invalidQueryContract?.when).toContain('wildcard');
  expect(invalidQueryContract?.recovery).toContain('300');
  expect(invalidQueryContract?.recovery).toContain('wildcard');
  expect(invalidQueryContract?.recovery).toContain('insource:/…/');

  // Queries past 300 UTF-16 code units (e.g. exempted operators or surrogate-pair emoji) reach
  // upstream without a client-side cap.
  const longValidQueries = [`incategory:"History of Seattle" ${'a'.repeat(290)}`, '🌊'.repeat(151)];
  const http = createFetchMock([
    {
      match: () => true,
      respond: () => Response.json({ query: { search: [], searchinfo: { totalhits: 0 } } }),
    },
  ]);
  http.install();
  try {
    for (const query of longValidQueries) {
      const result = await runToolContract(wikipediaSearchArticles, { query });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ results: [], totalCount: 0 });
    }
    expect(http.calls.map((c) => new URL(c.request.url).searchParams.get('srsearch'))).toEqual(
      longValidQueries,
    );
  } finally {
    http.restore();
  }
});

it.each([
  {
    code: 'invalidtitle',
    title: `Seine${String.fromCharCode(1)}`,
    section_index: 0,
    reason: 'invalid_title',
    recovery: 'wikipedia_search_articles',
  },
  {
    code: 'nosuchsection',
    title: 'Seine',
    section_index: 99999,
    reason: 'invalid_section',
    recovery: 'wikipedia_get_sections',
  },
  {
    code: 'missingtitle',
    title: 'Missing article',
    section_index: 0,
    reason: 'not_found',
    recovery: 'wikipedia_search_articles',
  },
])(
  'preserves $reason from the section service on both surfaces',
  async ({ code, title, section_index, reason, recovery }) => {
    const http = createFetchMock([
      {
        match: () => true,
        respond: () => Response.json({ error: { code, info: 'Upstream refusal.' } }),
      },
    ]);
    http.install();
    try {
      const result = await runToolContract(wikipediaGetArticle, { title, section_index });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { data: { reason, recovery: { hint: expect.stringContaining(recovery) } } },
      });
      expect(text(result)).toContain(reason);
      expect(text(result)).toContain(recovery);
      if (reason === 'invalid_title') expect(text(result)).not.toContain('wikipedia_get_sections');
      const parses = callsFor(http.calls, 'parse');
      expect(parses).toHaveLength(1);
      expectActionRequests(parses, 'parse');
      const params = new URL(parses[0]!.request.url).searchParams;
      expect(params.get('page')).toBe(title);
      expect(params.get('section')).toBe(String(section_index));
      const queries = callsFor(http.calls, 'query');
      const hasProp = ({ request }: { request: Request }) =>
        new URL(request.url).searchParams.has('prop');
      expectPagePropLookup(queries.filter(hasProp), title);
      const conversions = queries.filter((call) => !hasProp(call));
      expect(conversions).toHaveLength(code === 'missingtitle' ? 1 : 0);
      if (code === 'missingtitle') {
        const lookup = new URL(conversions[0]!.request.url).searchParams;
        expect(lookup.get('converttitles')).toBe('true');
        expect(lookup.get('titles')).toBe(title);
        expect(lookup.has('redirects')).toBe(false);
      }
      expect(http.calls).toHaveLength(2 + conversions.length);
    } finally {
      http.restore();
    }
  },
);

it('passes an unrelated section ValidationError through without inventing a reason', async () => {
  const error = new McpError(JsonRpcErrorCode.ValidationError, 'Unrelated caller refusal.', {
    reason: 'another_input',
    recovery: { hint: 'Correct the unrelated input and try again.' },
  });
  vi.spyOn(getWikipediaService(), 'getArticleSection').mockRejectedValue(error);
  await expect(
    wikipediaGetArticle.handler(
      wikipediaGetArticle.input.parse({ title: 'Seine', section_index: 0 }),
      createMockContext({ errors: wikipediaGetArticle.errors }),
    ),
  ).rejects.toBe(error);
});

it('characterizes full reads and lead/child structure without an extra TOC lookup', async () => {
  const request = vi.spyOn(getWikipediaService(), 'actionGet').mockResolvedValue({
    parse: {
      title: 'Target',
      pageid: 1,
      text: '<p>Lead.</p><h2>Parent</h2><p>Body.</p><h3>Child</h3><p>Nested.</p>',
      tocdata: { sections: [] },
      properties: {},
    },
  });
  const result = await runToolContract(wikipediaGetArticle, { title: 'Target' });
  expect(result.structuredContent).toMatchObject({
    content: 'Lead.\n\n== Parent ==\n\nBody.\n\n=== Child ===\n\nNested.',
    truncated: false,
  });
  expect(text(result)).toContain('Nested.');
  expect(request).toHaveBeenCalledTimes(1);
});

it.each(['standard', 'no-extract'])(
  'returns empty %s summaries with metadata and guidance',
  async (type) => {
    // A colon title costs one action=query check before REST; it names a real page here.
    const titleCheck = vi.spyOn(getWikipediaService(), 'actionGet').mockResolvedValue({
      query: { pages: [{ ns: 14, title: 'Category:Physics', pageid: 44 }] },
    });
    vi.spyOn(getWikipediaService(), 'restGet').mockResolvedValue({
      type,
      title: 'Category:Physics',
      pageid: 44,
      description: '',
      extract: '',
      content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Category:Physics' } },
    });
    const result = await runToolContract(wikipediaGetSummary, { title: 'Category:Physics' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      title: 'Category:Physics',
      page_type: type,
      extract: '',
      pageid: 44,
    });
    expect(result.structuredContent).toHaveProperty('description', undefined);
    expect(result.structuredContent).toHaveProperty(
      'notice',
      expect.stringContaining('section_index: 0'),
    );
    expect(text(result)).toContain('section_index: 0');
    expect(titleCheck).toHaveBeenCalledTimes(1);
    expect(titleCheck.mock.calls[0]?.[1]).toEqual({ action: 'query', titles: 'Category:Physics' });
  },
);

it('preserves a multihop section redirect and resolves its anchor to a real index', async () => {
  vi.spyOn(getWikipediaService(), 'actionGet').mockResolvedValue({
    parse: {
      title: 'Target',
      pageid: 1,
      redirects: [
        { from: 'Alias', to: 'Middle' },
        { from: 'Middle', to: 'Target', tofragment: 'Design_philosophy' },
      ],
      tocdata: {
        sections: [
          {
            line: 'Design philosophy',
            index: '7',
            anchor: 'Design_philosophy',
            number: '1',
            hLevel: 2,
          },
        ],
      },
    },
  });
  const result = await runToolContract(wikipediaGetSections, { title: 'Alias' });
  expect(result.structuredContent).toMatchObject({
    redirected_from: 'Alias',
    redirect_section: 'Design philosophy',
    redirect_section_index: 7,
  });
  expect(text(result)).toContain('Design philosophy');
  expect(text(result)).toContain('**Redirect section index:** 7');
});

it('adds verified indices to overflow outlines directly from parse.tocdata without an extra TOC request', async () => {
  const request = vi.spyOn(getWikipediaService(), 'actionGet');
  request.mockResolvedValueOnce({
    parse: {
      title: 'Target',
      text: `<p>${'Lead '.repeat(20000)}</p><h2>Parent</h2><p>Body.</p>`,
      tocdata: { sections: [{ line: 'Parent', index: '7', anchor: 'Parent' }] },
      properties: {},
    },
  });
  const result = await runToolContract(wikipediaGetArticle, { title: 'Target' });
  expect(result.structuredContent).toMatchObject({
    truncated: true,
    content: expect.stringContaining('section_index: 0'),
  });
  expect(result.structuredContent).toHaveProperty(
    'content',
    expect.stringContaining('section_index: 7'),
  );
  expect(text(result)).toContain('section\\_index: 7');
  expect(request).toHaveBeenCalledTimes(1);
  vi.unstubAllEnvs();
});

it.each([
  'relevance',
  'last_edit_desc',
  'create_timestamp_desc',
  'incoming_links_desc',
  'title_natural_asc',
] as const)('forwards and echoes sort %s', async (sort) => {
  const request = vi
    .spyOn(getWikipediaService(), 'actionGet')
    .mockResolvedValue({ query: { search: [], searchinfo: { totalhits: 0 } } });
  const result = await runToolContract(wikipediaSearchArticles, {
    query: 'incategory:Physics',
    sort,
  });
  expect(request.mock.calls[0]?.[1]).toMatchObject({ srsort: sort });
  expect(result.structuredContent).toHaveProperty('sort', sort);
  expect(text(result)).toContain(sort);
});

it.each([499, 500, 501])(
  'applies the search limit %s with disclosed clamping only above 500',
  async (limit) => {
    const request = vi
      .spyOn(getWikipediaService(), 'actionGet')
      .mockResolvedValue({ query: { search: [] } });
    const result = await runToolContract(wikipediaSearchArticles, { query: 'Physics', limit });
    expect(result.isError).toBeFalsy();
    expect(request.mock.calls[0]?.[1]).toMatchObject({ srlimit: String(Math.min(limit, 500)) });
    if (limit > 500)
      expect(result.structuredContent).toMatchObject({ requestedLimit: limit, appliedLimit: 500 });
    else {
      expect(result.structuredContent).not.toHaveProperty('requestedLimit');
      expect(result.structuredContent).not.toHaveProperty('appliedLimit');
    }
    if (limit > 500)
      expect(text(result)).toContain('Requested limit 501 was clamped to 500 results per page.');
  },
);

it.each([
  {
    fragment: 'Missing',
    rows: [{ line: 'Parent', anchor: 'Parent', index: '7' }],
    expected: 'Missing',
  },
  {
    fragment: 'Parent',
    rows: [
      { line: 'Parent', anchor: 'Parent', index: '7' },
      { line: 'Parent', anchor: 'Parent', index: '8' },
    ],
    expected: 'Parent',
  },
  {
    fragment: 'Template_heading',
    rows: [
      { line: 'Template heading', anchor: 'Template_heading' },
      { line: 'Other', index: '4', anchor: 'Other' },
    ],
    expected: 'Template heading',
  },
])(
  'keeps unmatched or ambiguous redirect fragments without a guessed index: $fragment',
  async ({ fragment, rows, expected }) => {
    vi.spyOn(getWikipediaService(), 'actionGet').mockResolvedValue({
      parse: {
        title: 'Target',
        redirects: [{ from: 'Alias', to: 'Target', tofragment: fragment }],
        tocdata: { sections: rows },
      },
    });
    const result = await runToolContract(wikipediaGetSections, { title: 'Alias' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      redirected_from: 'Alias',
      redirect_section: expected,
    });
    expect(result.structuredContent).not.toHaveProperty('redirect_section_index');
    expect(text(result)).toContain(expected);
  },
);

it.each([undefined, 'Alias'])(
  'keeps ordinary reads and aliases free of section metadata (%s)',
  async (alias) => {
    const request = vi.spyOn(getWikipediaService(), 'actionGet').mockResolvedValue({
      parse: {
        title: 'Target',
        redirects: alias ? [{ from: alias, to: 'Target' }] : [],
        text: '<p>Full content.</p>',
        tocdata: { sections: [] },
        properties: {},
      },
    });
    const result = await runToolContract(wikipediaGetArticle, { title: alias ?? 'Target' });
    expect(result.structuredContent).toMatchObject({ content: 'Full content.', truncated: false });
    expect(
      wikipediaGetArticle.output.parse(result.structuredContent).redirect_section,
    ).toBeUndefined();
    if (alias) {
      expect(result.structuredContent).toHaveProperty('redirected_from', alias);
      expect(text(result)).toContain('Redirected from:** Alias');
    } else expect(result.structuredContent).not.toHaveProperty('redirected_from');
    expect(request).toHaveBeenCalledTimes(1);
  },
);

it.each([0, 3])(
  'honors explicit section_index %s over redirect targets without a TOC lookup',
  async (sectionIndex) => {
    const request = vi.spyOn(getWikipediaService(), 'actionGet').mockResolvedValue({
      parse: {
        title: 'Target',
        redirects: [{ from: 'Alias', to: 'Target', tofragment: 'Other_heading' }],
        text: '<h2>Chosen</h2><p>Body.</p><h3>Child</h3><p>Nested.</p>',
      },
    });
    const result = await runToolContract(wikipediaGetArticle, {
      title: 'Alias',
      section_index: sectionIndex,
    });
    expect(result.structuredContent).toMatchObject({
      content_type: 'section',
      truncated: false,
      section_title: sectionIndex === 0 ? 'Introduction' : 'Chosen',
      redirected_from: 'Alias',
      redirect_section: 'Other_heading',
      content: '== Chosen ==\n\nBody.\n\n=== Child ===\n\nNested.',
    });
    expect(request.mock.calls[0]?.[1]).toMatchObject({ section: String(sectionIndex) });
    expect(text(result)).toContain('Other\\_heading');
    // The parse and its page-property + flagged lookup; no tocdata request follows.
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[1]).toMatchObject({
      action: 'query',
      prop: 'pageprops|flagged',
    });
  },
);

it('shares parse.tocdata between overflowing content and redirect guidance without an extra TOC request', async () => {
  const request = vi.spyOn(getWikipediaService(), 'actionGet');
  request.mockResolvedValueOnce({
    parse: {
      title: 'Target',
      revid: 42,
      redirects: [{ from: 'Alias', to: 'Target', tofragment: 'A_&_B' }],
      text: `<p>${'Lead '.repeat(20000)}</p><h2>A &amp; B</h2><p>Body.</p>`,
      tocdata: { sections: [{ line: '<i>A</i> &amp; B', anchor: 'A_&_B', index: '9' }] },
      properties: {},
    },
  });
  request.mockResolvedValueOnce({
    batchcomplete: true,
    query: {
      pages: [
        {
          title: 'Target',
          fullurl: 'https://en.wikipedia.org/wiki/Target',
          revisions: [{ revid: 42, timestamp: '2026-12-20T00:00:00Z' }],
        },
      ],
    },
  });
  const result = await runToolContract(wikipediaGetArticle, { title: 'Alias' });
  expect(result.structuredContent).toMatchObject({
    redirected_from: 'Alias',
    redirect_section: 'A & B',
    notice: expect.stringContaining('section_index: 9'),
    url: 'https://en.wikipedia.org/wiki/Target',
    last_modified: '2026-12-20T00:00:00Z',
    content: expect.stringContaining('section_index: 9'),
  });
  expect(text(result)).toContain('Redirect section:** A \\& B');
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[0]?.[1]).toMatchObject({
    action: 'parse',
    prop: 'text|revid|tocdata|properties',
  });
  expect(request.mock.calls[1]?.[1]).toMatchObject({ action: 'query', revids: '42' });
});

it('bypasses outlining without extra TOC lookup when full_text is true (#120)', async () => {
  const request = vi.spyOn(getWikipediaService(), 'actionGet');
  request.mockResolvedValueOnce({
    parse: {
      title: 'Target',
      text: `<p>${'Lead '.repeat(20000)}</p><h2>Parent</h2><p>Body.</p>`,
      tocdata: { sections: [{ line: 'Parent', anchor: 'Parent', index: '1' }] },
      properties: {},
    },
  });
  const result = await runToolContract(wikipediaGetArticle, { title: 'Target', full_text: true });
  expect(result.isError).toBeFalsy();
  const parsed = wikipediaGetArticle.output.parse(result.structuredContent);
  expect(parsed.truncated).toBe(false);
  expect(parsed.original_length).toBeUndefined();
  expect(parsed.sections_suggested).toBeUndefined();
  expect(parsed.content).toContain('== Parent ==\n\nBody.');
  expect(text(result)).toContain('== Parent ==');
  expect(request).toHaveBeenCalledTimes(1);
});

it('resolves redirect fragment guidance from parse.tocdata when full_text is true (#120)', async () => {
  const request = vi.spyOn(getWikipediaService(), 'actionGet');
  request.mockResolvedValueOnce({
    parse: {
      title: 'Target',
      redirects: [{ from: 'Alias', to: 'Target', tofragment: 'A_&_B' }],
      text: `<p>${'Lead '.repeat(20000)}</p><h2>A &amp; B</h2><p>Body.</p>`,
      tocdata: { sections: [{ line: '<i>A</i> &amp; B', anchor: 'A_&_B', index: '9' }] },
      properties: {},
    },
  });
  const result = await runToolContract(wikipediaGetArticle, { title: 'Alias', full_text: true });
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toMatchObject({
    truncated: false,
    redirected_from: 'Alias',
    redirect_section: 'A & B',
    notice: expect.stringContaining('section_index: 9'),
  });
  expect(result.structuredContent).not.toHaveProperty('original_length');
  expect(result.structuredContent).not.toHaveProperty('sections_suggested');
  expect(request).toHaveBeenCalledTimes(1);
});

it('leaves duplicate and template headings unindexed while preserving outline sizes and ordering', async () => {
  const request = vi.spyOn(getWikipediaService(), 'actionGet');
  request.mockResolvedValueOnce({
    parse: {
      title: 'Target',
      text: `<p>${'Lead '.repeat(20000)}</p><h2>Repeated</h2><p>First.</p><h2>Repeated</h2><p>Second.</p><h2>Template</h2><p>Third.</p><h2>Missing</h2><p>Fourth.</p>`,
      tocdata: {
        sections: [
          { line: 'Repeated', index: '3' },
          { line: 'Repeated', index: '4' },
          { line: 'Template' },
        ],
      },
      properties: {},
    },
  });
  const result = await runToolContract(wikipediaGetArticle, { title: 'Target' });
  const content = wikipediaGetArticle.output.parse(result.structuredContent).content;
  expect(content).toContain('- Introduction — 100001 bytes (section_index: 0)');
  expect(content).toContain('- Repeated — 8 bytes\n');
  expect(content).toContain('- Repeated (2) — 9 bytes\n');
  expect(content).toContain('- Template — 8 bytes\n');
  expect(content).toContain('- Missing — 9 bytes\n');
  expect(content.indexOf('Repeated (2)')).toBeLessThan(content.indexOf('- Repeated —'));
});

it('discloses TOC unavailability when parse omits tocdata without making an extra TOC request', async () => {
  vi.useFakeTimers();
  const http = createFetchMock([
    {
      match: () => true,
      respond: () =>
        Response.json({
          parse: {
            title: 'Target',
            text: `<p>${'Lead '.repeat(20000)}</p><h2>Parent</h2><p>Body.</p>`,
            properties: {},
          },
        }),
    },
  ]);
  http.install();
  try {
    const pending = runToolContract(wikipediaGetArticle, { title: 'Target' });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      truncated: true,
      notice: expect.stringContaining('unavailable'),
    });
    expect(text(result)).toContain('unavailable');
    expect(http.calls).toHaveLength(1);
  } finally {
    http.restore();
  }
});

it('propagates cancellation during optional TOC acquisition', async () => {
  const controller = new AbortController();
  const error = new McpError(JsonRpcErrorCode.RequestCancelled, 'Stop optional TOC acquisition');
  const request = vi.spyOn(getWikipediaService(), 'actionGet').mockImplementation(async () => {
    controller.abort();
    throw error;
  });
  await expect(
    getWikipediaService().getArticleToc(
      'Target',
      'en',
      createMockContext({ signal: controller.signal }),
    ),
  ).rejects.toBe(error);
  expect(request).toHaveBeenCalledTimes(1);
});

it('returns cancellation on both surfaces without degraded content after a revids metadata body abort', async () => {
  vi.useFakeTimers();
  const caller = new AbortController();
  const http = createFetchMock([
    {
      match: () => true,
      respond: (request) => {
        if (new URL(request.url).searchParams.get('action') === 'parse')
          return Response.json({
            parse: {
              title: 'Target',
              revid: 42,
              text: `<p>${'Lead '.repeat(20000)}</p><h2>Parent</h2><p>Body.</p>`,
              tocdata: { sections: [{ line: 'Parent', index: '1', anchor: 'Parent' }] },
              properties: {},
            },
          });
        return new Response(
          new ReadableStream({
            start(controller) {
              request.signal.addEventListener(
                'abort',
                () => controller.error(request.signal.reason),
                {
                  once: true,
                },
              );
              setTimeout(() => caller.abort(new Error('Caller stopped the read')), 1);
            },
          }),
        );
      },
    },
  ]);
  http.install();
  try {
    const pending = runToolContract(
      wikipediaGetArticle,
      { title: 'Target' },
      {
        context: { signal: caller.signal },
      },
    );
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.RequestCancelled,
        message: expect.stringContaining('was aborted'),
      },
    });
    expect(text(result)).toContain('was aborted');
    expect(text(result)).not.toContain('optional table of contents lookup was unavailable');
    expect(result.structuredContent).not.toHaveProperty('content');
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(http.calls).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    http.restore();
  }
});

it('preserves internal failures before the optional TOC request is constructed', async () => {
  vi.useFakeTimers();
  const error = new Error('Internal edition resolver defect');
  vi.spyOn(getWikipediaService(), 'resolveBaseUrl').mockRejectedValue(error);
  const http = createFetchMock([{ match: () => true, respond: Response.json({}) }]);
  http.install();
  try {
    await expect(
      getWikipediaService().getArticleToc('Target', 'en', createMockContext()),
    ).rejects.toBe(error);
    expect(http.calls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    http.restore();
  }
});

it('keeps an upstream input refusal of the optional TOC request best-effort', async () => {
  vi.useFakeTimers();
  const http = createFetchMock([
    { match: () => true, respond: new Response('Bad request', { status: 400 }) },
  ]);
  http.install();
  try {
    await expect(
      getWikipediaService().getArticleToc('Target', 'en', createMockContext()),
    ).resolves.toBeUndefined();
    expect(http.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    http.restore();
  }
});

it.each(['network', 'json', 'http'])(
  'keeps optional TOC %s unavailability best-effort without retrying',
  async (failure) => {
    vi.useFakeTimers();
    const http = createFetchMock([
      {
        match: () => true,
        respond: () => {
          if (failure === 'network') throw new TypeError('Network connection failed');
          return new Response(failure === 'json' ? 'broken JSON' : 'Unavailable', {
            status: failure === 'http' ? 503 : 200,
          });
        },
      },
    ]);
    http.install();
    try {
      await expect(
        getWikipediaService().getArticleToc('Target', 'en', createMockContext()),
      ).resolves.toBeUndefined();
      expect(http.calls).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      http.restore();
    }
  },
);

it('bounds a delayed main parse body and stalled optional revids metadata body within the combined deadline', async () => {
  vi.useFakeTimers();
  const startedAt = Date.now();
  let mainAttempts = 0;
  const http = createFetchMock([
    {
      match: () => true,
      respond: (request) => {
        const main = new URL(request.url).searchParams.get('action') === 'parse';
        if (main && ++mainAttempts === 1)
          return new Response('Unavailable', { status: 503, headers: { 'Retry-After': '14' } });
        return new Response(
          new ReadableStream({
            start(controller) {
              request.signal.addEventListener(
                'abort',
                () => controller.error(request.signal.reason),
                {
                  once: true,
                },
              );
              if (main)
                setTimeout(() => {
                  controller.enqueue(
                    new TextEncoder().encode(
                      JSON.stringify({
                        parse: {
                          title: 'Target',
                          revid: 42,
                          text: `<p>${'Lead '.repeat(20000)}</p><h2>Parent</h2><p>Body.</p>`,
                          tocdata: { sections: [{ line: 'Parent', index: '1', anchor: 'Parent' }] },
                          properties: {},
                        },
                      }),
                    ),
                  );
                  controller.close();
                }, 14_000);
            },
          }),
        );
      },
    },
  ]);
  http.install();
  try {
    const pending = runToolContract(wikipediaGetArticle, { title: 'Target' });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      title: 'Target',
      truncated: true,
      revision_id: '42',
    });
    expect(result.structuredContent).not.toHaveProperty('last_modified');
    expect(http.calls).toHaveLength(3);
    expect(mainAttempts).toBe(2);
    expect(Date.now() - startedAt).toBe(33_000);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    http.restore();
  }
});

it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
  'rejects invalid limits %s before HTTP',
  async (limit) => {
    vi.useFakeTimers();
    const http = createFetchMock([{ match: () => true, respond: Response.json({}) }]);
    http.install();
    try {
      for (const result of [
        await runToolContract(wikipediaSearchArticles, { query: 'Physics', limit }),
        await runToolContract(wikipediaSearchNearby, { latitude: 0, longitude: 0, limit }),
        await runToolContract(wikipediaGetArticle, { ...tableRequest, limit }),
        await runToolContract(wikipediaGetReferences, { title: 'Seine', limit }),
      ]) {
        // The issue names the limit value, not an unrecognized key.
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            data: { issues: [expect.objectContaining({ path: ['limit'] })] },
          },
        });
      }
      expect(http.calls).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      http.restore();
    }
  },
);

it('rejects an invalid sort and out-of-range coordinates before HTTP', async () => {
  vi.useFakeTimers();
  const http = createFetchMock([{ match: () => true, respond: Response.json({}) }]);
  http.install();
  try {
    expect(
      wikipediaSearchArticles.input.safeParse({ query: 'Physics', sort: 'random' }).success,
    ).toBe(false);
    for (const point of [
      { latitude: 91, longitude: 0 },
      { latitude: -91, longitude: 0 },
      { latitude: 0, longitude: 181 },
      { latitude: 0, longitude: -181 },
    ]) {
      const result = await runToolContract(wikipediaSearchNearby, point);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
    }
    expect(http.calls).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    http.restore();
  }
});

it('keeps upstream ranking and query/sort across successive pages and a past-end read', async () => {
  const request = vi
    .spyOn(getWikipediaService(), 'actionGet')
    .mockImplementation(async (_language, params) => {
      if (params.pageids)
        return {
          query: {
            pages: [
              { pageid: 1, description: 'First ID' },
              { pageid: 3, description: 'Third ID' },
            ],
          },
        };
      if (params.sroffset === '0')
        return {
          query: {
            searchinfo: { totalhits: 3 },
            search: [
              { title: 'Third', pageid: 3, snippet: '3', wordcount: 3 },
              { title: 'First', pageid: 1, snippet: '1', wordcount: 1 },
            ],
          },
          continue: { sroffset: 2 },
        };
      if (params.sroffset === '2')
        return {
          query: {
            searchinfo: { totalhits: 3 },
            search: [{ title: 'Last', pageid: 4, snippet: '4', wordcount: 4 }],
          },
        };
      return { query: { searchinfo: { totalhits: 3 }, search: [] } };
    });
  const first = await runToolContract(wikipediaSearchArticles, {
    query: 'incategory:Physics',
    sort: 'last_edit_desc',
    limit: 2,
  });
  expect(first.structuredContent).toMatchObject({
    results: [
      { title: 'Third', description: 'Third ID' },
      { title: 'First', description: 'First ID' },
    ],
    nextOffset: 2,
  });
  expect(text(first).indexOf('### Third')).toBeLessThan(text(first).indexOf('### First'));
  const second = await runToolContract(wikipediaSearchArticles, {
    query: 'incategory:Physics',
    sort: 'last_edit_desc',
    offset: 2,
    limit: 2,
  });
  expect(second.structuredContent).toMatchObject({ results: [{ title: 'Last' }], shown: 1 });
  expect(second.structuredContent).not.toHaveProperty('nextOffset');
  const end = await runToolContract(wikipediaSearchArticles, {
    query: 'incategory:Physics',
    sort: 'last_edit_desc',
    offset: 999,
    limit: 2,
  });
  expect(end.structuredContent).toMatchObject({
    results: [],
    notice: expect.stringContaining('end of the result set'),
  });
  expect(text(end)).toContain('end of the result set');
  expect(
    request.mock.calls.filter((call) => call[1].list === 'search').map((call) => call[1]),
  ).toEqual([
    expect.objectContaining({
      srsearch: 'incategory:Physics',
      srsort: 'last_edit_desc',
      sroffset: '0',
      srlimit: '2',
    }),
    expect.objectContaining({
      srsearch: 'incategory:Physics',
      srsort: 'last_edit_desc',
      sroffset: '2',
      srlimit: '2',
    }),
    expect.objectContaining({
      srsearch: 'incategory:Physics',
      srsort: 'last_edit_desc',
      sroffset: '999',
      srlimit: '2',
    }),
  ]);
});

it('composes search clamp, unavailable metadata, and window disclosure on both surfaces', async () => {
  vi.spyOn(getWikipediaService(), 'actionGet').mockImplementation(async (_language, params) => {
    if (params.pageids) throw new McpError(JsonRpcErrorCode.ServiceUnavailable, 'Unavailable');
    return {
      query: {
        searchinfo: { totalhits: 11000 },
        search: [{ title: 'Last reachable', pageid: 1, snippet: '', wordcount: 4 }],
      },
    };
  });
  const result = await runToolContract(wikipediaSearchArticles, {
    query: 'Physics',
    limit: 501,
    offset: 9999,
  });
  expect(result.structuredContent).toMatchObject({
    requestedLimit: 501,
    appliedLimit: 500,
    truncated: true,
    cap: 10000,
  });
  for (const segment of ['501', 'clamped', 'Descriptions and Wikidata', '10,000']) {
    expect(result.structuredContent).toHaveProperty('notice', expect.stringContaining(segment));
    expect(text(result)).toContain(segment);
  }
});

it('uses the applied nearby ceiling for probing, cap, and composed guidance', async () => {
  const rows = Array.from({ length: 500 }, (_, pageid) => ({
    pageid,
    ns: 0,
    title: `Place ${pageid}`,
    lat: 0,
    lon: 0,
    dist: pageid,
  }));
  const request = vi
    .spyOn(getWikipediaService(), 'actionGet')
    .mockResolvedValue({ query: { geosearch: rows } });
  const result = await runToolContract(wikipediaSearchNearby, {
    latitude: -90,
    longitude: 180,
    limit: 501,
  });
  expect(request.mock.calls[0]?.[1]).toMatchObject({ gslimit: '500', ggslimit: '500' });
  expect(result.structuredContent).toMatchObject({
    requestedLimit: 501,
    appliedLimit: 500,
    cap: 500,
    truncated: true,
    shown: 500,
  });
  expect(result.structuredContent).toHaveProperty('notice', expect.stringContaining('clamped'));
  expect(text(result)).toContain('Reduce radius_meters');
  expect(text(result)).not.toContain('Raise limit');
});

it('retains real suffixed headings beside duplicate headings in an overflow outline', async () => {
  const request = vi.spyOn(getWikipediaService(), 'actionGet');
  request.mockResolvedValueOnce({
    parse: {
      title: 'Target',
      text: `<p>${'Lead '.repeat(20000)}</p><h2>Foo</h2><p>One.</p><h2>Foo</h2><p>Two.</p><h2>Foo (2)</h2><p>Three.</p>`,
      tocdata: {
        sections: [
          { line: 'Foo', index: '1' },
          { line: 'Foo', index: '2' },
          { line: 'Foo (2)', index: '3' },
        ],
      },
      properties: {},
    },
  });
  const result = await runToolContract(wikipediaGetArticle, { title: 'Target' });
  const content = wikipediaGetArticle.output.parse(result.structuredContent).content;
  expect(content).toContain('across 4 sections');
  expect(content).toContain('- Foo — 6 bytes');
  expect(content).toContain('- Foo (3) — 6 bytes');
  expect(content).toContain('- Foo (2) — 8 bytes (section_index: 3)');
});

it('matches whitespace-normalized rendered headings without changing their visible text', async () => {
  const request = vi.spyOn(getWikipediaService(), 'actionGet');
  request.mockResolvedValueOnce({
    parse: {
      title: 'Target',
      text: `<p>${'Lead '.repeat(20000)}</p><h2>A\t &amp;\u00a0 B</h2><p>Body.</p><h2>Literal &lt;element&gt;</h2><p>Other.</p>`,
      tocdata: {
        sections: [
          { line: '<i>A</i> &amp;\u00a0 B', index: '7' },
          { line: 'Literal &lt;element&gt;', index: '8' },
        ],
      },
      properties: {},
    },
  });
  const result = await runToolContract(wikipediaGetArticle, { title: 'Target' });
  const content = wikipediaGetArticle.output.parse(result.structuredContent).content;
  expect(content).toContain('- A & B — 7 bytes (section_index: 7)');
  expect(content).toContain('- Literal <element> — 8 bytes (section_index: 8)');
});

it.each([499, 500, 501])(
  'applies nearby limit %s with disclosed clamping only above 500',
  async (limit) => {
    const request = vi
      .spyOn(getWikipediaService(), 'actionGet')
      .mockResolvedValue({ query: { geosearch: [] } });
    const result = await runToolContract(wikipediaSearchNearby, {
      latitude: 90,
      longitude: -180,
      limit,
    });
    expect(result.isError).toBeFalsy();
    expect(request.mock.calls[0]?.[1]).toMatchObject({ gslimit: '500' });
    if (limit > 500)
      expect(result.structuredContent).toMatchObject({ requestedLimit: limit, appliedLimit: 500 });
    else {
      expect(result.structuredContent).not.toHaveProperty('requestedLimit');
      expect(result.structuredContent).not.toHaveProperty('appliedLimit');
    }
    if (limit > 500) {
      expect(text(result)).toContain('Requested limit 501 was clamped to 500.');
      expect(text(result)).toContain('No geotagged');
    }
  },
);

describe('blank optional enum and revision_id fields (issue #112)', () => {
  const EN_ORIGIN = 'https://en.wikipedia.org';
  const ANALYTICS_HOST = 'wikimedia.org';
  const OLDID = 1352725985;
  const OLDID_URL = `https://en.wikipedia.org/w/index.php?title=Great_Seattle_Fire&oldid=${OLDID}`;

  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, createInMemoryStorage(), 'test');
    vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
      hosts: { en: EN_ORIGIN, fr: 'https://fr.wikipedia.org' },
      fetchedAt: '2026-12-29T00:00:00.000Z',
    });
  });

  function installUpstreamMock() {
    const http = createFetchMock([
      {
        match: (request) => new URL(request.url).hostname === ANALYTICS_HOST,
        respond: () =>
          Response.json({
            items: [
              {
                project: 'en.wikipedia',
                article: 'Great_Seattle_Fire',
                granularity: 'daily',
                timestamp: '2026010100',
                access: 'all-access',
                agent: 'user',
                views: 120,
              },
              {
                project: 'en.wikipedia',
                article: 'Great_Seattle_Fire',
                granularity: 'daily',
                timestamp: '2026010200',
                access: 'all-access',
                agent: 'user',
                views: 140,
              },
            ],
          }),
      },
      {
        match: (request) => {
          const url = new URL(request.url);
          return (
            url.origin === EN_ORIGIN &&
            url.pathname === '/w/api.php' &&
            url.searchParams.get('action') === 'parse'
          );
        },
        respond: (request) => {
          const url = new URL(request.url);
          const prop = url.searchParams.get('prop') ?? '';
          const revid = Number(url.searchParams.get('oldid') ?? OLDID);
          if (prop.includes('tocdata') && !prop.includes('text')) {
            return Response.json({
              parse: {
                title: 'Great Seattle Fire',
                pageid: 787457,
                revid,
                categories: [{ category: '1889_in_Washington_(state)' }],
                properties: {},
                tocdata: {
                  sections: [
                    { index: '1', number: '1', line: 'History', hLevel: 2, anchor: 'History' },
                  ],
                },
              },
            });
          }
          return Response.json({
            parse: {
              title: 'Great Seattle Fire',
              pageid: 787457,
              revid,
              properties: {},
              tocdata: { sections: [] },
              text: '<p>The Great Seattle Fire burned in 1889.<sup id="cite_ref-1"><a href="#cite_note-1">[1]</a></sup></p><ol class="references"><li id="cite_note-1"><span class="reference-text">Seattle History Archive.</span></li></ol>',
            },
          });
        },
      },
      {
        match: (request) => {
          const url = new URL(request.url);
          return (
            url.origin === EN_ORIGIN &&
            url.pathname === '/w/api.php' &&
            url.searchParams.get('action') === 'query'
          );
        },
        respond: (request) => {
          const params = new URL(request.url).searchParams;
          if (params.get('list') === 'search') {
            return Response.json({
              query: {
                searchinfo: { totalhits: 1 },
                search: [
                  {
                    title: 'Great Seattle Fire',
                    pageid: 787457,
                    snippet: 'Destroyed the central business district.',
                    wordcount: 2500,
                    timestamp: '2026-07-01T04:31:55Z',
                  },
                ],
              },
            });
          }
          if (params.has('pageids')) {
            return Response.json({
              query: {
                pages: [
                  {
                    pageid: 787457,
                    title: 'Great Seattle Fire',
                    description: '1889 fire in Seattle, Washington',
                    pageprops: { wikibase_item: 'Q2586655' },
                  },
                ],
              },
            });
          }
          if (params.has('revids')) {
            return Response.json({
              query: {
                pages: [
                  {
                    pageid: 787457,
                    title: 'Great Seattle Fire',
                    fullurl: 'https://en.wikipedia.org/wiki/Great_Seattle_Fire',
                    revisions: [{ revid: OLDID, timestamp: '2026-07-01T04:31:55Z' }],
                  },
                ],
              },
            });
          }
          if (params.get('prop')?.includes('revisions')) {
            return Response.json({
              query: {
                pages: [
                  {
                    pageid: 787457,
                    title: 'Great Seattle Fire',
                    fullurl: 'https://en.wikipedia.org/wiki/Great_Seattle_Fire',
                    revisions: [
                      {
                        revid: OLDID,
                        parentid: 1350000000,
                        timestamp: '2026-07-01T04:31:55Z',
                        user: 'Editor',
                        comment: 'Copyedit',
                        size: 17000,
                        minor: false,
                      },
                    ],
                  },
                ],
              },
            });
          }
          return Response.json({
            query: {
              pages: [{ pageid: 787457, title: 'Great Seattle Fire' }],
            },
          });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());
    return http;
  }

  it.each([
    {
      label: 'wikipedia_get_article revision_id=""',
      tool: wikipediaGetArticle,
      omitted: { title: 'Great Seattle Fire' },
      blank: { title: 'Great Seattle Fire', revision_id: '' },
    },
    {
      label: 'wikipedia_get_sections revision_id=""',
      tool: wikipediaGetSections,
      omitted: { title: 'Great Seattle Fire' },
      blank: { title: 'Great Seattle Fire', revision_id: '' },
    },
    {
      label: 'wikipedia_get_references revision_id=""',
      tool: wikipediaGetReferences,
      omitted: { title: 'Great Seattle Fire' },
      blank: { title: 'Great Seattle Fire', revision_id: '' },
    },
    {
      label: 'wikipedia_search_articles sort=""',
      tool: wikipediaSearchArticles,
      omitted: { query: 'Great Seattle Fire' },
      blank: { query: 'Great Seattle Fire', sort: '' },
    },
    {
      label: 'wikipedia_get_revisions direction=""',
      tool: wikipediaGetRevisions,
      omitted: { title: 'Great Seattle Fire' },
      blank: { title: 'Great Seattle Fire', direction: '' },
    },
    {
      label: 'wikipedia_get_pageviews granularity=""',
      tool: wikipediaGetPageviews,
      omitted: { title: 'Great Seattle Fire', start: '2026-01-01', end: '2026-01-02' },
      blank: {
        title: 'Great Seattle Fire',
        start: '2026-01-01',
        end: '2026-01-02',
        granularity: '',
      },
    },
    {
      label: 'wikipedia_get_pageviews access=""',
      tool: wikipediaGetPageviews,
      omitted: { title: 'Great Seattle Fire', start: '2026-01-01', end: '2026-01-02' },
      blank: {
        title: 'Great Seattle Fire',
        start: '2026-01-01',
        end: '2026-01-02',
        access: '',
      },
    },
    {
      label: 'wikipedia_get_pageviews agent=""',
      tool: wikipediaGetPageviews,
      omitted: { title: 'Great Seattle Fire', start: '2026-01-01', end: '2026-01-02' },
      blank: {
        title: 'Great Seattle Fire',
        start: '2026-01-01',
        end: '2026-01-02',
        agent: '',
      },
    },
    {
      label: 'wikipedia_get_pageviews granularity="" + access="" + agent="" together',
      tool: wikipediaGetPageviews,
      omitted: { title: 'Great Seattle Fire', start: '2026-01-01', end: '2026-01-02' },
      blank: {
        title: 'Great Seattle Fire',
        start: '2026-01-01',
        end: '2026-01-02',
        granularity: '',
        access: '',
        agent: '',
      },
    },
    {
      label: 'wikipedia_search_articles sort="" combined with language=""',
      tool: wikipediaSearchArticles,
      omitted: { query: 'Great Seattle Fire' },
      blank: { query: 'Great Seattle Fire', sort: '', language: '' },
    },
    {
      label: 'wikipedia_get_revisions direction="" combined with blank optional strings',
      tool: wikipediaGetRevisions,
      omitted: { title: 'Great Seattle Fire' },
      blank: {
        title: 'Great Seattle Fire',
        direction: '',
        start: '',
        end: '',
        cursor: '',
        language: '',
      },
    },
  ])(
    'reads $label as unset with identical output and upstream requests to omitting it',
    async ({ tool, omitted, blank }) => {
      const http = installUpstreamMock();

      const baseline = await runToolContract(tool as never, omitted as never);
      const baselineUrls = http.calls.map((c) => c.request.url);
      expect(baseline.isError).toBeFalsy();
      expect(baselineUrls.length).toBeGreaterThan(0);

      const blankRes = await runToolContract(tool as never, blank as never);
      const blankUrls = http.calls.slice(baselineUrls.length).map((c) => c.request.url);
      expect(blankRes.isError).toBeFalsy();
      expect(blankRes.structuredContent).toEqual(baseline.structuredContent);
      expect(blankRes.content).toEqual(baseline.content);
      expect(blankUrls).toEqual(baselineUrls);
    },
  );

  it.each([
    { name: 'wikipedia_get_article', tool: wikipediaGetArticle },
    { name: 'wikipedia_get_sections', tool: wikipediaGetSections },
    { name: 'wikipedia_get_references', tool: wikipediaGetReferences },
  ])(
    '$name honors a ?oldid= URL when revision_id is "" (including alongside blank language and variant)',
    async ({ tool }) => {
      const http = installUpstreamMock();

      const omitted = await runToolContract(tool as never, { title: OLDID_URL } as never);
      const omittedUrls = http.calls.map((c) => c.request.url);
      expect(omitted.isError).toBeFalsy();

      const blank = await runToolContract(
        tool as never,
        { title: OLDID_URL, revision_id: '', language: '', variant: '' } as never,
      );
      const blankUrls = http.calls.slice(omittedUrls.length).map((c) => c.request.url);

      expect(blank.isError).toBeFalsy();
      expect(blank.structuredContent).toEqual(omitted.structuredContent);
      expect(blank.content).toEqual(omitted.content);
      expect(blankUrls).toEqual(omittedUrls);
      expect(blankUrls).toHaveLength(1);
      const params = new URL(blankUrls[0]!).searchParams;
      expect(params.get('action')).toBe('parse');
      expect(params.get('oldid')).toBe(String(OLDID));
      expect(params.has('page')).toBe(false);
    },
  );

  it.each([
    {
      label: 'sort="newest"',
      tool: wikipediaSearchArticles,
      input: { query: 'Great Seattle Fire', sort: 'newest' },
      expectedMessage: 'sort: Invalid option',
    },
    {
      label: 'sort=" "',
      tool: wikipediaSearchArticles,
      input: { query: 'Great Seattle Fire', sort: ' ' },
      expectedMessage: 'sort: Invalid option',
    },
    {
      label: 'direction="up"',
      tool: wikipediaGetRevisions,
      input: { title: 'Great Seattle Fire', direction: 'up' },
      expectedMessage: 'direction: Invalid option',
    },
    {
      label: 'direction=" "',
      tool: wikipediaGetRevisions,
      input: { title: 'Great Seattle Fire', direction: ' ' },
      expectedMessage: 'direction: Invalid option',
    },
    {
      label: 'article revision_id="abc"',
      tool: wikipediaGetArticle,
      input: { title: 'Great Seattle Fire', revision_id: 'abc' },
      expectedMessage: 'revision_id: Invalid string: must match pattern',
    },
    {
      label: 'article revision_id=" "',
      tool: wikipediaGetArticle,
      input: { title: 'Great Seattle Fire', revision_id: ' ' },
      expectedMessage: 'revision_id: Invalid string: must match pattern',
    },
    {
      label: 'sections revision_id="abc"',
      tool: wikipediaGetSections,
      input: { title: 'Great Seattle Fire', revision_id: 'abc' },
      expectedMessage: 'revision_id: Invalid string: must match pattern',
    },
    {
      label: 'sections revision_id=" "',
      tool: wikipediaGetSections,
      input: { title: 'Great Seattle Fire', revision_id: ' ' },
      expectedMessage: 'revision_id: Invalid string: must match pattern',
    },
    {
      label: 'references revision_id="abc"',
      tool: wikipediaGetReferences,
      input: { title: 'Great Seattle Fire', revision_id: 'abc' },
      expectedMessage: 'revision_id: Invalid string: must match pattern',
    },
    {
      label: 'references revision_id=" "',
      tool: wikipediaGetReferences,
      input: { title: 'Great Seattle Fire', revision_id: ' ' },
      expectedMessage: 'revision_id: Invalid string: must match pattern',
    },
    {
      label: 'pageviews granularity="weekly"',
      tool: wikipediaGetPageviews,
      input: {
        title: 'Great Seattle Fire',
        start: '2026-01-01',
        end: '2026-01-02',
        granularity: 'weekly',
      },
      expectedMessage: 'granularity: Invalid option',
    },
    {
      label: 'pageviews granularity=" "',
      tool: wikipediaGetPageviews,
      input: {
        title: 'Great Seattle Fire',
        start: '2026-01-01',
        end: '2026-01-02',
        granularity: ' ',
      },
      expectedMessage: 'granularity: Invalid option',
    },
    {
      label: 'pageviews access="tv"',
      tool: wikipediaGetPageviews,
      input: {
        title: 'Great Seattle Fire',
        start: '2026-01-01',
        end: '2026-01-02',
        access: 'tv',
      },
      expectedMessage: 'access: Invalid option',
    },
    {
      label: 'pageviews access=" "',
      tool: wikipediaGetPageviews,
      input: {
        title: 'Great Seattle Fire',
        start: '2026-01-01',
        end: '2026-01-02',
        access: ' ',
      },
      expectedMessage: 'access: Invalid option',
    },
    {
      label: 'pageviews agent="bot"',
      tool: wikipediaGetPageviews,
      input: {
        title: 'Great Seattle Fire',
        start: '2026-01-01',
        end: '2026-01-02',
        agent: 'bot',
      },
      expectedMessage: 'agent: Invalid option',
    },
    {
      label: 'pageviews agent=" "',
      tool: wikipediaGetPageviews,
      input: {
        title: 'Great Seattle Fire',
        start: '2026-01-01',
        end: '2026-01-02',
        agent: ' ',
      },
      expectedMessage: 'agent: Invalid option',
    },
  ])(
    'rejects invalid or whitespace-only $label as invalid_arguments with its field message',
    async ({ tool, input, expectedMessage }) => {
      const http = installUpstreamMock();
      const result = await runToolContract(tool as never, input as never);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          message: expect.stringContaining(expectedMessage),
          data: { reason: 'invalid_arguments' },
        },
      });
      expect(text(result)).toContain(expectedMessage);
      expect(http.calls).toHaveLength(0);
    },
  );

  it.each([
    {
      label: 'wikipedia_search_articles query=""',
      tool: wikipediaSearchArticles,
      input: { query: '' },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'empty_query',
    },
    {
      label: 'wikipedia_get_summary title=""',
      tool: wikipediaGetSummary,
      input: { title: '' },
      code: JsonRpcErrorCode.NotFound,
      reason: 'not_found',
    },
    {
      label: 'wikipedia_get_article title=""',
      tool: wikipediaGetArticle,
      input: { title: '' },
      code: JsonRpcErrorCode.NotFound,
      reason: 'not_found',
    },
    {
      label: 'wikipedia_get_sections title=""',
      tool: wikipediaGetSections,
      input: { title: '' },
      code: JsonRpcErrorCode.NotFound,
      reason: 'not_found',
    },
    {
      label: 'wikipedia_get_languages title=""',
      tool: wikipediaGetLanguages,
      input: { title: '' },
      code: JsonRpcErrorCode.NotFound,
      reason: 'not_found',
    },
    {
      label: 'wikipedia_get_references title=""',
      tool: wikipediaGetReferences,
      input: { title: '' },
      code: JsonRpcErrorCode.NotFound,
      reason: 'not_found',
    },
    {
      label: 'wikipedia_get_revisions title=""',
      tool: wikipediaGetRevisions,
      input: { title: '' },
      code: JsonRpcErrorCode.NotFound,
      reason: 'not_found',
    },
    {
      label: 'wikipedia_get_pageviews title=""',
      tool: wikipediaGetPageviews,
      input: { title: '', start: '2026-01-01', end: '2026-01-02' },
      code: JsonRpcErrorCode.NotFound,
      reason: 'not_found',
    },
    {
      label: 'wikipedia_get_pageviews start=""',
      tool: wikipediaGetPageviews,
      input: { title: 'Great Seattle Fire', start: '', end: '2026-01-02' },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'invalid_date_range',
    },
    {
      label: 'wikipedia_get_pageviews end=""',
      tool: wikipediaGetPageviews,
      input: { title: 'Great Seattle Fire', start: '2026-01-01', end: '' },
      code: JsonRpcErrorCode.ValidationError,
      reason: 'invalid_date_range',
    },
    {
      label: 'wikipedia_search_nearby latitude=""',
      tool: wikipediaSearchNearby,
      input: { latitude: '', longitude: -122.3321 },
      code: JsonRpcErrorCode.InvalidParams,
      reason: 'invalid_arguments',
    },
    {
      label: 'wikipedia_search_nearby longitude=""',
      tool: wikipediaSearchNearby,
      input: { latitude: 47.6062, longitude: '' },
      code: JsonRpcErrorCode.InvalidParams,
      reason: 'invalid_arguments',
    },
  ])('still rejects blank required $label before HTTP', async ({ tool, input, code, reason }) => {
    const http = installUpstreamMock();
    const result = await runToolContract(tool as never, input as never);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code,
        data: { reason },
      },
    });
    expect(http.calls).toHaveLength(0);
  });

  it('keeps tools/list input schemas as plain enum and revision_id union schemas without "" wrappers', () => {
    const enumChecks = [
      {
        tool: wikipediaSearchArticles,
        field: 'sort',
        values: [
          'relevance',
          'last_edit_desc',
          'create_timestamp_desc',
          'incoming_links_desc',
          'title_natural_asc',
        ],
        defaultValue: 'relevance',
      },
      {
        tool: wikipediaGetRevisions,
        field: 'direction',
        values: ['older', 'newer'],
        defaultValue: 'older',
      },
      {
        tool: wikipediaGetPageviews,
        field: 'granularity',
        values: ['daily', 'monthly'],
        defaultValue: 'daily',
      },
      {
        tool: wikipediaGetPageviews,
        field: 'access',
        values: ['all-access', 'desktop', 'mobile-app', 'mobile-web'],
        defaultValue: 'all-access',
      },
      {
        tool: wikipediaGetPageviews,
        field: 'agent',
        values: ['user', 'all-agents', 'automated', 'spider'],
        defaultValue: 'user',
      },
    ];

    for (const { tool, field, values, defaultValue } of enumChecks) {
      const schema = z.toJSONSchema(tool.input, { io: 'input' }) as {
        properties: Record<string, Record<string, unknown>>;
      };
      expect(schema.properties[field]).toMatchObject({
        type: 'string',
        enum: values,
        default: defaultValue,
      });
      expect(schema.properties[field]).not.toHaveProperty('anyOf');
      expect(schema.properties[field]?.enum).not.toContain('');
    }

    for (const tool of [wikipediaGetArticle, wikipediaGetSections, wikipediaGetReferences]) {
      const schema = z.toJSONSchema(tool.input, { io: 'input' }) as {
        properties: Record<string, { anyOf?: Array<Record<string, unknown>> }>;
      };
      const revSchema = schema.properties.revision_id;
      expect(revSchema?.anyOf).toHaveLength(2);
      expect(revSchema?.anyOf).toEqual([
        expect.objectContaining({ type: 'integer', exclusiveMinimum: 0 }),
        expect.objectContaining({ type: 'string', pattern: '^[1-9]\\d*$' }),
      ]);
    }
  });
});
