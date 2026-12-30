/**
 * @fileoverview Wikitext comparison tool contracts.
 * @module tests/mcp-server/tools/definitions/wikipedia-compare-revisions.tool.test
 */
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  createFetchMock,
  createInMemoryStorage,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import MarkdownIt from 'markdown-it';
import { expect, it, onTestFinished } from 'vitest';
import { allToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { wikipediaCompareRevisions as compare } from '@/mcp-server/tools/definitions/wikipedia-compare-revisions.tool.js';
import { initWikipediaService } from '@/services/wikipedia/wikipedia-service.js';
import { parseInlineText, parseTargets } from '../../../helpers/commonmark.js';

it('registers a dedicated comparison tool', () => {
  expect(allToolDefinitions.map((tool) => tool.name)).toContain('wikipedia_compare_revisions');
});

const target = {
  toid: 12,
  torevid: 9,
  totitle: 'Page',
  tosize: 51,
  totimestamp: '2026-05-01T03:13:00Z',
};
const source = {
  fromid: 12,
  fromrevid: 8,
  fromtitle: 'Page',
  fromsize: 0,
  fromtimestamp: '2026-04-01T03:13:00Z',
};
const args = { title: 'Page', to_revision_id: '9' };
const wrap = (text: string) => `<tr><td colspan="4"><pre>${text}</pre></td></tr>`;
const hunk = '@@ -2,2 +6,2 @@\n ````\n-a\n+  &lt;ref&gt;&amp;lt; &amp;#39;  \n';
const pair = { ...source, ...target, body: wrap(hunk) };
const text = (res: { content: Array<{ type: string; text?: string }> }) =>
  res.content.map((block) => block.text).join('\n');
function upstream(value: unknown, lookup?: unknown) {
  initWikipediaService({} as AppConfig, createInMemoryStorage(), 'test', 'https://example.org');
  const http = createFetchMock([
    {
      match: /example\.org\/w\/api\.php/,
      respond: (req) => {
        const params = new URL(req.url).searchParams;
        if (params.get('action') === 'compare') return Response.json(value);
        return Response.json(lookup ?? { error: { code: 'unexpectedquery' } });
      },
    },
  ]);
  http.install();
  onTestFinished(() => http.restore());
  return http.calls;
}
function expectFailure(result: Awaited<ReturnType<typeof runToolContract>>, reason: string) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { data: { reason, recovery: { hint: expect.any(String) } } },
  });
  expect(text(result)).toContain(reason);
  expect(JSON.stringify(result)).not.toContain('SECRET');
}

it.each([
  [{ fromtexthidden: true }, false],
  [{ totexthidden: true }, false],
  [{ diffhidden: true }, false],
  [{ diffhidden: false }, true],
  [{}, true],
] as const)('classifies a missing comparison body with flags %j', async (flags, retryable) => {
  upstream({ compare: flags });
  const result = await runToolContract(compare, args);
  expectFailure(result, 'revision_unavailable');
  expect(result.structuredContent).toMatchObject({ error: { data: { retryable } } });
});

it('round-trips a hostile hunk, literal entities and both kinds of hidden metadata', async () => {
  const calls = upstream({
    compare: {
      ...pair,
      fromuserhidden: true,
      fromuser: 'SECRET',
      fromcomment: '',
      touser: '*A* &amp; [x](https://trap.test)',
      tocommenthidden: true,
      tocomment: 'SECRET',
    },
  });
  const result = await runToolContract(compare, {
    ...args,
    from_revision_id: '',
    cursor: '',
    limit: 555,
  });
  const diff = '@@ -2,2 +6,2 @@\n ````\n-a\n+  <ref>&lt; &#39;  \n';
  expect(result.structuredContent).toEqual({
    title: 'Page',
    language: 'en',
    total_changes: 1,
    changes: [{ from_line: 2, to_line: 6, diff }],
    from: {
      revision_id: '8',
      timestamp: source.fromtimestamp,
      size: 0,
      user_hidden: true,
      comment: '',
    },
    to: {
      revision_id: '9',
      timestamp: target.totimestamp,
      size: 51,
      user: '*A* &amp; [x](https://trap.test)',
      comment_hidden: true,
    },
    notice: expect.stringContaining('500'),
  });
  const markdown = text(result);
  expect(markdown).not.toContain('SECRET');
  expect(parseTargets(markdown)).toEqual([]);
  for (const value of [
    '*A* &amp; [x](https://trap.test)',
    'user_hidden: true',
    'comment_hidden: true',
    'Comment: (empty)',
    '500',
  ])
    expect(parseInlineText(markdown).join('\n')).toContain(value);
  const fences = new MarkdownIt('commonmark').parse(markdown, {}).filter((t) => t.type === 'fence');
  expect(fences).toMatchObject([{ info: 'diff', content: diff }]);
  expect(calls).toHaveLength(1);
  expect(Object.fromEntries(new URL(calls[0]!.request.url).searchParams)).toMatchObject({
    fromrev: '9',
    torelative: 'prev',
    difftype: 'unified',
  });
});

it('applies the default and hard ceiling without dropping part of the final hunk', async () => {
  const body = wrap(
    Array.from({ length: 501 }, (_, i) => `@@ -${i + 1} +${i + 1} @@\n-X\n+${i + 1}\n`).join(''),
  );
  upstream({ compare: { ...pair, body } });
  const first = await runToolContract(compare, args);
  expect(compare.output.parse(first.structuredContent).changes).toHaveLength(25);
  const capped = await runToolContract(compare, { ...args, limit: 501 });
  const page = compare.output.parse(capped.structuredContent);
  expect(page.total_changes).toBe(501);
  expect(page.changes).toHaveLength(500);
  expect(text(capped)).toContain('clamped');
  const final = await runToolContract(compare, { ...args, cursor: page.next_cursor });
  expect(final.structuredContent).toMatchObject({
    changes: [{ diff: '@@ -501 +501 @@\n-X\n+501\n' }],
  });
  expect(text(final)).toContain('+501');
});

it('verifies a first revision with parent 0 and omits from', async () => {
  const calls = upstream(
    { compare: { ...target, body: wrap('@@ -1,1 +1,2 @@\n+new\n \n') } },
    { query: { pages: [{ pageid: 12, revisions: [{ revid: 9, parentid: 0 }] }] } },
  );
  const res = await runToolContract(compare, args);
  expect(res.structuredContent).toMatchObject({
    total_changes: 1,
    notice: expect.stringContaining('first revision'),
  });
  expect(res.structuredContent).not.toHaveProperty('from');
  expect(text(res)).toContain('empty text');
  expect(new URL(calls[1]!.request.url).searchParams.get('revids')).toBe('9');
});

it('preserves explicit backwards order, and distinguishes identical content from a malformed comparison', async () => {
  const calls = upstream({ compare: { ...pair, fromrevid: 10, body: '' } });
  const res = await runToolContract(compare, { ...args, from_revision_id: 10 });
  expect(res.structuredContent).toMatchObject({
    changes: [],
    total_changes: 0,
    from: { revision_id: '10' },
    to: { revision_id: '9' },
    notice: expect.stringContaining('identical'),
  });
  expect(text(res)).toContain('identical');
  expect(Object.fromEntries(new URL(calls[0]!.request.url).searchParams)).toMatchObject({
    fromrev: '10',
    torev: '9',
  });
});

it('accepts a verified redirect, pins a relative source and walks first, second, last and past-end whole-hunk pages', async () => {
  const calls = upstream(
    {
      compare: {
        ...pair,
        body: wrap([1, 2, 3, 4, 5].map((n) => `@@ -${n} +${n + 1} @@\n-A\n+B\n`).join('')),
      },
    },
    {
      query: { redirects: [{ from: 'Alias', to: 'Page' }], pages: [{ pageid: 12, title: 'Page' }] },
    },
  );
  const first = await runToolContract(compare, { ...args, title: 'Alias', limit: 2 });
  expect(first.structuredContent).toMatchObject({
    title: 'Page',
    total_changes: 5,
    changes: [{ from_line: 1 }, { from_line: 2 }],
  });
  const firstPage = compare.output.parse(first.structuredContent);
  const cursor = firstPage.next_cursor!;
  expect(text(first)).toContain(cursor);
  const second = await runToolContract(compare, { ...args, limit: 2, cursor });
  expect(second.structuredContent).toMatchObject({ changes: [{ from_line: 3 }, { from_line: 4 }] });
  const last = await runToolContract(compare, {
    ...args,
    limit: 5,
    cursor: compare.output.parse(second.structuredContent).next_cursor,
    from_revision_id: 8,
  });
  expect(last.structuredContent).toMatchObject({ changes: [{ from_line: 5 }] });
  expect(last.structuredContent).not.toHaveProperty('next_cursor');
  expect(calls).toHaveLength(4);
  expect(Object.fromEntries(new URL(calls[2]!.request.url).searchParams)).toMatchObject({
    fromrev: '8',
    torev: '9',
  });
  for (const conflict of [
    { title: 'Other' },
    { language: 'de' },
    { to_revision_id: 10 },
    { from_revision_id: 7 },
    { cursor: 'bad' },
  ]) {
    expectFailure(
      await runToolContract(compare, { ...args, cursor, ...conflict }),
      'invalid_cursor',
    );
  }
  expect(calls).toHaveLength(4);
  const past = encodeCursor({
    kind: 'wikipedia_compare_v1',
    title: 'Page',
    resolvedTitle: 'Page',
    pageid: 12,
    language: 'en',
    from: 8,
    to: 9,
    offset: 5,
    limit: 1,
  });
  expectFailure(await runToolContract(compare, { ...args, cursor: past }), 'invalid_cursor');
});

it.each([
  { compare: { ...pair, body: undefined } },
  { compare: { ...pair, body: '<table>broken' } },
  { compare: { ...pair, body: wrap('') } },
  { compare: { ...pair, body: wrap('@@ -1 +1 @@\n') } },
  { compare: { ...pair, body: wrap(`${hunk}@@ junk\n`) } },
  { compare: { ...pair, fromsize: undefined } },
  { compare: { ...pair, torevid: 22 } },
  { compare: { ...pair, fromrevid: 9, body: '' } },
  { compare: { ...pair, fromtexthidden: true, body: '' } },
  { compare: { ...pair, totexthidden: true, body: '' } },
  { compare: { ...target, body: pair.body } },
  { error: { code: 'missingcontent', info: 'SECRET' } },
  { error: { code: 'nosuchrevid', info: 'SECRET' } },
])(
  'does not substitute or infer identical text on an unverifiable response %#',
  async (response) => {
    upstream(response, {
      query: { pages: [{ pageid: 12, revisions: [{ revid: 9, parentid: 8 }] }] },
    });
    expectFailure(await runToolContract(compare, args), 'revision_unavailable');
  },
);

it.each([true, false])(
  'withholds the diff on a cross-page or unrelated pair (cross-page %s)',
  async (cross) => {
    upstream(
      {
        compare: {
          ...pair,
          fromid: cross ? 77 : 12,
          body: wrap('@@ -1 +1 @@\n-old\n+SECRET\n'),
          touser: 'SECRET',
        },
      },
      { query: { pages: [{ title: 'Other', pageid: 34 }] } },
    );
    expectFailure(
      await runToolContract(compare, { ...args, title: 'Other', from_revision_id: 8 }),
      'revision_mismatch',
    );
  },
);

it('checks both ID inputs, URLs and blank titles before asking Wikipedia', async () => {
  const calls = upstream({ compare: pair });
  for (const field of ['to_revision_id', 'from_revision_id']) {
    for (const bad of ['09', '1e3', 0, -1, 1.5, '9007199254740992', Number.MAX_SAFE_INTEGER + 1]) {
      const result = await runToolContract(compare, { ...args, [field]: bad });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain(field);
    }
  }
  const title = 'https://example.org/wiki/Page?oldid=9';
  expect(compare.input.safeParse({ title }).success).toBe(false);
  expectFailure(
    await runToolContract(compare, { title, to_revision_id: 8 }),
    'invalid_revision_id',
  );
  expectFailure(await runToolContract(compare, { ...args, title: '  ' }), 'not_found');
  expectFailure(await runToolContract(compare, { ...args, title: 'Bad|X' }), 'invalid_title');
  expectFailure(await runToolContract(compare, { ...args, language: 'bad!' }), 'invalid_language');
  expect(calls).toHaveLength(0);
  expect((await runToolContract(compare, { ...args, title })).isError).toBeUndefined();
});
