/**
 * @fileoverview Unified diff parser and comparison pagination boundaries.
 * @module tests/services/wikipedia/revision-comparison.test
 */
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { expect, it, vi } from 'vitest';
import {
  fetchRevisionComparison,
  parseUnifiedDiff,
} from '@/services/wikipedia/revision-comparison.js';
import { expectLinearGrowth } from '../../helpers/cpu-growth.js';

function wrap(text: string) {
  return `<tr><td colspan="4"><pre>${text}</pre></td></tr>`;
}

it('keeps signed header-like lines, context spaces, escaped HTML and literal entities across hunks', () => {
  const text =
    '@@ -1 +2,1 @@\n-@@ -4 +4 @@\n+&lt;/pre&gt;&amp;lt;&#x27;\n@@ -3,1 +4,2 @@\n \n+ x  \n';
  expect(parseUnifiedDiff(wrap(text))).toEqual([
    { from_line: 1, to_line: 2, diff: "@@ -1 +2,1 @@\n-@@ -4 +4 @@\n+</pre>&lt;'\n" },
    { from_line: 3, to_line: 4, diff: '@@ -3,1 +4,2 @@\n \n+ x  \n' },
  ]);
});

it('keeps zero-length ranges and final lines without a newline', () => {
  const diff = '@@ -0,0 +1 @@\n+added\n@@ -7 +8,0 @@\n-removed';
  expect(parseUnifiedDiff(wrap(diff)).map((change) => change.diff)).toEqual([
    '@@ -0,0 +1 @@\n+added\n',
    '@@ -7 +8,0 @@\n-removed',
  ]);
});

it('rejects malformed, unsigned, context-only and unsafe-offset hunks', () => {
  for (const text of [
    '@@ -1 +2 @@',
    '@@ -1 +2 @@\ncontext\n',
    '@@ -1 +2 @@\n context\n',
    '@@ -1,21 +1,42 @@\n-X\n+Y\n',
    '@@ -1 +2 @@\n-X\n+Y\n+Z\n',
    '@@ -1 +2 @@\n+Y\n@@ -4 +4 @@\n-X\n+Y\n',
    '@@ -9007199254740992 +1 @@\n+x\n',
  ]) {
    expect(() => parseUnifiedDiff(wrap(text))).toThrow(
      expect.objectContaining({
        data: expect.objectContaining({ reason: 'revision_unavailable' }),
      }),
    );
  }
});

it('checks the exact pair and common page ID again on subsequent reads', async () => {
  const target = {
    toid: 11,
    torevid: 4,
    totitle: 'Page',
    tosize: 53,
    totimestamp: '2026-05-01T03:13:00Z',
  };
  const source = {
    fromid: 11,
    fromrevid: 3,
    fromtitle: 'Page',
    fromsize: 22,
    fromtimestamp: '2026-05-01T02:00:00Z',
  };
  const pair = { ...target, ...source, body: wrap('@@ -1 +1 @@\n-a\n+b\n@@ -8 +8 @@\n-x\n+y\n') };
  const get = vi.fn().mockResolvedValue({ compare: pair });
  const ctx = createMockContext(),
    query = { title: 'Page', language: 'en', limit: 1, toRevisionId: 4 };
  const first = await fetchRevisionComparison(query, ctx, get);
  const next = { ...query, cursor: first.nextCursor };
  get.mockResolvedValueOnce({ compare: { ...pair, fromrevid: 2 } });
  await expect(fetchRevisionComparison(next, ctx, get)).rejects.toMatchObject({
    data: { reason: 'revision_unavailable' },
  });
  get.mockResolvedValueOnce({ compare: { ...pair, toid: 12, fromid: 12 } });
  await expect(fetchRevisionComparison(next, ctx, get)).rejects.toMatchObject({
    data: { reason: 'invalid_cursor' },
  });
});

it('scans long lines, repeated prefixes, unclosed entities and line breaks in linear time', () => {
  for (const shape of [
    (n: number) => '9'.repeat(n),
    (n: number) => `&${'a'.repeat(n)}`,
    (n: number) => '&amp'.repeat(n / 4),
    (n: number) => '  \r\n+'.repeat(n / 5),
    (n: number) => '@@ -'.repeat(n / 4),
  ]) {
    expectLinearGrowth(
      parseUnifiedDiff,
      (n) => {
        const lines = `+${shape(n)}\n+y\n`;
        return wrap(`@@ -0,0 +1,${lines.split('\n').length - 1} @@\n${lines}`);
      },
      5000,
    );
  }
}, 0);
