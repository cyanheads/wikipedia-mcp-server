/**
 * @fileoverview Tests for wikipedia_get_revisions tool definition, contract, formatting, and errors.
 * @module tests/mcp-server/tools/definitions/wikipedia-get-revisions.tool.test
 */

import { validateDefinitions } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, notFound, validationError } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { allToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { wikipediaGetRevisions } from '@/mcp-server/tools/definitions/wikipedia-get-revisions.tool.js';
import { encodeRevisionsCursor } from '@/services/wikipedia/revisions.js';
import type { RevisionsResult } from '@/services/wikipedia/types.js';
import { parseInlineText, parseTargets } from '../../../helpers/commonmark.js';
import { mockWikipediaService } from '../../../helpers/wikipedia-service-mock.js';

const baseResult: RevisionsResult = {
  title: 'Great Seattle Fire',
  pageid: 787457,
  url: 'https://en.wikipedia.org/wiki/Great_Seattle_Fire',
  language: 'en',
  direction: 'older',
  start: '2026-07-01T00:00:00Z',
  end: '2026-07-01T23:59:59Z',
  requestedLimit: 25,
  appliedLimit: 25,
  revisions: [
    {
      revision_id: '1361971405',
      parent_id: '1360151578',
      timestamp: '2026-07-01T04:31:55Z',
      user: 'Zackmann08',
      comment: 'fixing infobox',
      size: 17606,
      minor: true,
    },
  ],
};

function joinedText(content: Array<{ type: string; text?: string }>): string {
  return content.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');
}

describe('wikipediaGetRevisions', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockWikipediaService();
  });

  it('is registered in allToolDefinitions and passes MCP definition linter with zero errors and warnings', () => {
    expect(allToolDefinitions.map((d) => d.name)).toContain('wikipedia_get_revisions');
    const report = validateDefinitions({ tools: [wikipediaGetRevisions] });
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(report.passed).toBe(true);
  });

  it('returns structuredContent and formatted markdown with raw integers and CommonMark urlLink', async () => {
    const getRevisionsFn = vi.fn().mockResolvedValue({
      ...baseResult,
      nextCursor: 'opaque-next-cursor-token',
    });
    mockWikipediaService({ getRevisions: getRevisionsFn });

    const res = await runToolContract(wikipediaGetRevisions, {
      title: 'Great Seattle Fire',
      start: '2026-07-01',
      end: '2026-07-01',
    });

    expect(res.isError).toBeUndefined();
    expect(getRevisionsFn).toHaveBeenCalledWith(
      {
        title: 'Great Seattle Fire',
        language: 'en',
        start: '2026-07-01',
        end: '2026-07-01',
        direction: 'older',
        limit: 25,
        cursor: undefined,
      },
      expect.anything(),
    );

    expect(res.structuredContent).toEqual({
      title: 'Great Seattle Fire',
      pageid: 787457,
      url: 'https://en.wikipedia.org/wiki/Great_Seattle_Fire',
      direction: 'older',
      start: '2026-07-01T00:00:00Z',
      end: '2026-07-01T23:59:59Z',
      revisions: baseResult.revisions,
      next_cursor: 'opaque-next-cursor-token',
      language: 'en',
    });

    const markdown = joinedText(res.content);
    expect(markdown).toContain('787457');
    expect(markdown).toContain('1361971405');
    expect(markdown).toContain('1360151578');
    expect(markdown).toContain('17606');
    expect(markdown).toContain('Zackmann08');
    expect(markdown).toContain('fixing infobox');
    expect(markdown).toContain('opaque-next-cursor-token');
    expect(markdown).not.toContain('17,606');
    expect(markdown).not.toContain('Tags:');

    const targets = parseTargets(markdown);
    expect(targets).toEqual([
      {
        kind: 'link',
        href: 'https://en.wikipedia.org/wiki/Great_Seattle_Fire',
        text: 'en.wikipedia.org',
      },
    ]);
  });

  it('escapes markdown-hostile title, redirected_from, redirect_section, user, and comment for CommonMark round-trip', async () => {
    const hostileTitle = 'A*B_C [link](x) <tag> &amp; #1 | ~tilde `code`';
    const hostileAlias = '*alias* _old_';
    const hostileSection = 'Section *1* [ref]';
    const hostileUser = 'User_*[bot]*_<x>';
    const hostileComment = '/* Venue */ Fixed **bold** [a](b) <script> &amp; `code`';

    mockWikipediaService({
      getRevisions: vi.fn().mockResolvedValue({
        ...baseResult,
        title: hostileTitle,
        redirectedFrom: hostileAlias,
        redirectSection: hostileSection,
        revisions: [
          {
            revision_id: '100',
            timestamp: '2026-07-01T00:00:00Z',
            user: hostileUser,
            comment: hostileComment,
            size: 42,
            minor: false,
          },
          {
            revision_id: '99',
            timestamp: '2026-06-30T00:00:00Z',
            user_hidden: true,
            comment_hidden: true,
            minor: false,
          },
          {
            revision_id: '98',
            timestamp: '2026-06-29T00:00:00Z',
            user: 'PlainUser',
            comment: '',
            size: 0,
            minor: true,
          },
        ],
      }),
    });

    const res = await runToolContract(wikipediaGetRevisions, { title: hostileAlias });
    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toMatchObject({
      title: hostileTitle,
      redirected_from: hostileAlias,
      redirect_section: hostileSection,
    });

    const markdown = joinedText(res.content);
    const parsedLines = parseInlineText(markdown).flatMap((block) => block.split('\n'));
    expect(parsedLines[0]).toBe(`Revisions for "${hostileTitle}"`);
    expect(parsedLines).toContain(`Redirected from: ${hostileAlias}`);
    expect(parsedLines).toContain(`Redirect section: ${hostileSection}`);
    expect(parsedLines.some((l) => l.includes(`User: ${hostileUser}`))).toBe(true);
    expect(parsedLines.some((l) => l.includes(`Comment: ${hostileComment}`))).toBe(true);
    expect(markdown).toContain('user_hidden');
    expect(markdown).toContain('comment_hidden');
  });

  it('returns tags on tagged and revdel rows, omits tags when absent, and CommonMark-escapes markdown-hostile tags', async () => {
    const hostileTag1 = 'tag_*[1](x)_<y> &amp; `code` | ~tilde';
    const hostileTag2 = '-leading-dash';
    const hostileTag3 = '1. ordered #hash';

    mockWikipediaService({
      getRevisions: vi.fn().mockResolvedValue({
        ...baseResult,
        title: 'Seattle',
        revisions: [
          {
            revision_id: '1392448055',
            parent_id: '1392447866',
            timestamp: '2026-12-19T23:16:52Z',
            user: 'Jamester30',
            comment: '',
            size: 284891,
            minor: true,
            tags: ['mw-reverted', 'wikieditor'],
          },
          {
            revision_id: '1393048625',
            parent_id: '1381443175',
            timestamp: '2026-12-23T23:02:07Z',
            user_hidden: true,
            comment_hidden: true,
            size: 43945,
            minor: false,
            tags: [hostileTag1, hostileTag2, hostileTag3],
          },
          {
            // Sparse/untagged row without tags
            revision_id: '280061',
            timestamp: '2001-10-20T15:51:24Z',
            minor: false,
          },
        ],
      }),
    });

    const res = await runToolContract(wikipediaGetRevisions, { title: 'Seattle' });
    expect(res.isError).toBeUndefined();

    const sc = res.structuredContent as { revisions: Array<Record<string, unknown>> };
    expect(sc.revisions[0]?.tags).toEqual(['mw-reverted', 'wikieditor']);
    expect(sc.revisions[1]).toMatchObject({
      revision_id: '1393048625',
      user_hidden: true,
      comment_hidden: true,
      tags: [hostileTag1, hostileTag2, hostileTag3],
    });
    expect('tags' in sc.revisions[2]!).toBe(false);

    const markdown = joinedText(res.content);
    expect(markdown).toContain('  Tags: mw-reverted, wikieditor');
    const tagLines = markdown.split('\n').filter((line) => line.startsWith('  Tags: '));
    expect(tagLines).toHaveLength(2);

    const parsedLines = parseInlineText(markdown).flatMap((block) => block.split('\n'));
    expect(parsedLines).toContain('Tags: mw-reverted, wikieditor');
    expect(parsedLines).toContain(`Tags: ${hostileTag1}, ${hostileTag2}, ${hostileTag3}`);
  });

  it('explains when rounding a valid start would exceed the last supported UTC second', async () => {
    const result = await runToolContract(wikipediaGetRevisions, {
      title: baseResult.title,
      start: '9999-12-31T22:59:59.1-0100',
    });
    expect(result.structuredContent).toMatchObject({
      error: {
        message: expect.stringContaining('9999-12-31T23:59:59Z'),
        data: {
          reason: 'invalid_date_range',
          recovery: { hint: expect.stringContaining('four-digit UTC year') },
        },
      },
    });
    expect(joinedText(result.content)).toContain('9999-12-31T23:59:59Z');
    expect(joinedText(result.content)).toContain('four-digit UTC year');
  });

  it('combines the precision and clamp notices on both surfaces', async () => {
    const start = '2019-06-16T03:07:14Z';
    const end = '2019-06-16T03:07:13Z';
    const instant = '2019-06-16T03:07:13.500Z';
    mockWikipediaService({
      getRevisions: vi.fn().mockResolvedValue({
        ...baseResult,
        start,
        end,
        requestedLimit: 501,
        appliedLimit: 500,
        revisions: [],
      }),
    });
    const res = await runToolContract(wikipediaGetRevisions, {
      title: baseResult.title,
      start: instant,
      end: instant,
      limit: 501,
    });
    expect(res.structuredContent).toMatchObject({
      start,
      end,
      revisions: [],
      notice: expect.stringMatching(/501.*500.*one-second precision/),
    });
    expect(res.structuredContent).not.toHaveProperty('next_cursor');
    const text = joinedText(res.content);
    expect(text).toMatch(/501.*500.*one-second precision/);
    expect(text).toContain(start);
    expect(text).toContain(end);
  });

  it('emits clamp and empty-window notices on both surfaces', async () => {
    mockWikipediaService({
      getRevisions: vi.fn().mockResolvedValue({
        ...baseResult,
        requestedLimit: 1000,
        appliedLimit: 500,
        revisions: [],
      }),
    });

    const res = await runToolContract(wikipediaGetRevisions, {
      title: 'Great Seattle Fire',
      start: '2001-01-01',
      end: '2001-01-02',
      limit: 1000,
    });

    expect(res.isError).toBeUndefined();
    const sc = res.structuredContent as Record<string, unknown>;
    expect(sc.revisions).toEqual([]);
    expect(sc.notice).toMatch(/1000.*500/);
    expect(sc.notice).toMatch(/no revisions/i);
    expect(joinedText(res.content)).toMatch(/1000.*500/);
    expect(joinedText(res.content)).toMatch(/no revisions/i);
  });

  it('fails invalid_language for malformed or unknown editions on both surfaces', async () => {
    for (const language of [' ', 'INVALID!!', 'zz']) {
      const res = await runToolContract(wikipediaGetRevisions, {
        title: 'Python',
        language,
      });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_language' },
        },
      });
      expect(joinedText(res.content)).toContain('invalid_language');
    }
  });

  it('fails not_found for blank titles and missing articles on both surfaces', async () => {
    for (const title of ['', '   ']) {
      const res = await runToolContract(wikipediaGetRevisions, { title });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          data: { reason: 'not_found' },
        },
      });
      expect(joinedText(res.content)).toContain('wikipedia_search_articles');
    }

    mockWikipediaService({
      getRevisions: vi.fn().mockRejectedValue(notFound('No Wikipedia article found.')),
    });
    const res = await runToolContract(wikipediaGetRevisions, { title: 'NoSuchArticleXYZ' });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'not_found' },
      },
    });
    expect(joinedText(res.content)).toContain('wikipedia_search_articles');
  });

  it('fails invalid_title for pre-fetch illegal titles and service-rejected unnameable titles', async () => {
    const preFetch = await runToolContract(wikipediaGetRevisions, { title: 'Cat|Dog' });
    expect(preFetch.isError).toBe(true);
    expect(preFetch.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_title' },
      },
    });
    expect(joinedText(preFetch.content)).toContain('wikipedia_search_articles');

    mockWikipediaService({
      getRevisions: vi.fn().mockRejectedValue(
        validationError('"Special:RecentChanges" is not a valid Wikipedia page name.', {
          title: 'Special:RecentChanges',
          reason: 'invalid_title',
        }),
      ),
    });
    const serviceRejected = await runToolContract(wikipediaGetRevisions, {
      title: 'Special:RecentChanges',
    });
    expect(serviceRejected.isError).toBe(true);
    expect(serviceRejected.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_title' },
      },
    });
  });

  it.each([
    ['impossible date', { start: '2026-02-30' }],
    ['missing timezone', { end: '2026-07-01T12:00:00' }],
    ['inverted range', { start: '2026-08-01', end: '2026-07-01' }],
    ['inverted fraction', { start: '2019-06-16T03:07:13.5Z', end: '2019-06-16T03:07:13Z' }],
  ])('fails invalid_date_range for %s without calling service', async (_label, range) => {
    const getRevisionsFn = vi.fn().mockResolvedValue(baseResult);
    mockWikipediaService({ getRevisions: getRevisionsFn });

    const res = await runToolContract(wikipediaGetRevisions, {
      title: 'Great Seattle Fire',
      ...range,
    });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'invalid_date_range',
          recovery: { hint: expect.stringMatching(/YYYY-MM-DD|ISO 8601/i) },
        },
      },
    });
    expect(joinedText(res.content)).toContain('invalid_date_range');
    expect(getRevisionsFn).not.toHaveBeenCalled();
  });

  it('fails invalid_cursor pre-fetch for malformed cursors and propagates upstream badcontinue', async () => {
    const getRevisionsFn = vi.fn().mockResolvedValue(baseResult);
    mockWikipediaService({ getRevisions: getRevisionsFn });

    const preFetch = await runToolContract(wikipediaGetRevisions, {
      title: 'Great Seattle Fire',
      cursor: 'not-a-valid-cursor',
    });
    expect(preFetch.isError).toBe(true);
    expect(preFetch.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'invalid_cursor',
          recovery: { hint: expect.stringMatching(/next_cursor|omit cursor/i) },
        },
      },
    });
    expect(joinedText(preFetch.content)).toContain('invalid_cursor');
    expect(getRevisionsFn).not.toHaveBeenCalled();

    mockWikipediaService({
      getRevisions: vi.fn().mockRejectedValue(
        validationError('Wikipedia rejected the revisions cursor.', {
          reason: 'invalid_cursor',
          upstreamCode: 'badcontinue',
        }),
      ),
    });
    const upstreamBad = await runToolContract(wikipediaGetRevisions, {
      title: 'Great Seattle Fire',
    });
    expect(upstreamBad.isError).toBe(true);
    expect(upstreamBad.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_cursor', upstreamCode: 'badcontinue' },
      },
    });
  });

  it('settles as RequestCancelled when context signal is aborted', async () => {
    const controller = new AbortController();
    mockWikipediaService({
      getRevisions: vi.fn().mockImplementation(async (_opts, ctx: { signal?: AbortSignal }) => {
        controller.abort();
        ctx.signal?.throwIfAborted();
        return baseResult;
      }),
    });

    const res = await runToolContract(
      wikipediaGetRevisions,
      { title: 'Great Seattle Fire' },
      { context: { signal: controller.signal } },
    );
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
  });

  it('resolves article URLs, emits the revisions oldid notice, and redeems cursors interchangeably (#131)', async () => {
    const cursorFromPlain = encodeRevisionsCursor({
      title: 'Great Seattle Fire',
      language: 'en',
      direction: 'older',
      rvcontinue: '20260601000000|100',
      limit: 2,
    });

    const getRevisionsFn = vi.fn().mockResolvedValue({
      ...baseResult,
      title: 'Great Seattle Fire',
      language: 'en',
      nextCursor: cursorFromPlain,
    });
    mockWikipediaService({ getRevisions: getRevisionsFn });

    // Page 1 URL with ?oldid= emits revisions-specific oldid notice and passes plain title to service.
    const p1 = await runToolContract(wikipediaGetRevisions, {
      title: 'https://en.wikipedia.org/w/index.php?title=Great_Seattle_Fire&oldid=1392448055',
      limit: 2,
    });
    expect(p1.isError).toBeFalsy();
    expect(getRevisionsFn).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Great Seattle Fire', language: 'en' }),
      expect.anything(),
    );
    expect(p1.structuredContent).toMatchObject({
      notice: expect.stringMatching(/oldid[\s\S]*revision history/i),
    });
    expect(joinedText(p1.content)).toContain('oldid');

    // Page 2 plain title redeems cursor minted from URL, and URL redeems cursor minted from plain title.
    const p2Plain = await runToolContract(wikipediaGetRevisions, {
      title: 'Great Seattle Fire',
      cursor: cursorFromPlain,
    });
    expect(p2Plain.isError).toBeFalsy();

    const p2Url = await runToolContract(wikipediaGetRevisions, {
      title: 'https://en.m.wikipedia.org/wiki/Great_Seattle_Fire#Aftermath',
      cursor: cursorFromPlain,
    });
    expect(p2Url.isError).toBeFalsy();

    // Conflicting explicit language fails invalid_language pre-fetch.
    const conflict = await runToolContract(wikipediaGetRevisions, {
      title: 'https://fr.wikipedia.org/wiki/Paris',
      language: 'en',
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_language' } },
    });
  });
});
