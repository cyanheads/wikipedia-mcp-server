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
import {
  encodeRevisionsCountCursor,
  encodeRevisionsCursor,
} from '@/services/wikipedia/revisions.js';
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

  it('redeems pre-filter history cursors with omitted or empty filters', async () => {
    const cursor = Buffer.from(
      JSON.stringify({
        kind: 'wikipedia_revisions_v1',
        offset: 0,
        limit: 1,
        title: 'Cat',
        language: 'en',
        direction: 'older',
        rvcontinue: '20260101000000|2',
      }),
    ).toString('base64url');
    const getRevisions = vi.fn().mockResolvedValue(baseResult);
    mockWikipediaService({ getRevisions });
    const res = await runToolContract(wikipediaGetRevisions, { title: 'Cat', cursor });
    expect(res.isError).toBeUndefined();
    expect(getRevisions).toHaveBeenCalledWith(
      expect.objectContaining({ cursor }),
      expect.anything(),
    );
    expect(
      (await runToolContract(wikipediaGetRevisions, { title: 'Cat', cursor, user: '', tag: '' }))
        .isError,
    ).toBeUndefined();
  });

  it.each([{}, { count_by: 'day' as const }])(
    'names escaped filters on empty pages and keeps other notices %o',
    async (mode) => {
      const user = 'Editor_*&amp;',
        tag = '[tag](https://trap.test)';
      const getRevisions = vi.fn().mockResolvedValue({
        ...baseResult,
        user,
        tag,
        matchedTitle: 'Great Seattle Fire',
        revisions: [],
        ...('count_by' in mode && { counts: [], countBy: 'day', totalEdits: 0 }),
      });
      mockWikipediaService({ getRevisions });
      const res = await runToolContract(wikipediaGetRevisions, {
        title: 'great seattle fire',
        user,
        tag,
        ...mode,
      });
      expect(getRevisions).toHaveBeenCalledWith(
        expect.objectContaining({ user, tag }),
        expect.anything(),
      );
      expect(res.structuredContent).toMatchObject({
        user,
        tag,
        notice: expect.stringContaining('great seattle fire'),
      });
      const text = joinedText(res.content);
      for (const value of [user, tag, 'case-sensitive'])
        expect(res.structuredContent).toMatchObject({ notice: expect.stringContaining(value) });
      expect(parseInlineText(text).join('\n')).toContain(user);
      expect(parseInlineText(text).join('\n')).toContain(tag);
      expect(parseTargets(text)).toHaveLength(1);
    },
  );

  it('rejects a filter change before edition lookup on all cursor types', async () => {
    const isUnknownEdition = vi.fn().mockResolvedValue(false);
    mockWikipediaService({ isUnknownEdition });
    const base = { title: 'Cat', direction: 'older' as const, language: 'en' };
    for (const filters of [{ user: 'Joe' }, { tag: 'mw-reverted' }, {}]) {
      const bound = { ...base, ...filters };
      for (const page of [
        { cursor: encodeRevisionsCursor({ ...bound, rvcontinue: 'x' }) },
        {
          count_by: 'day' as const,
          cursor: encodeRevisionsCountCursor({ ...bound, countBy: 'day', rvcontinue: 'x' }),
        },
        {
          count_by: 'day' as const,
          cursor: encodeRevisionsCountCursor({
            ...bound,
            countBy: 'day',
            resumeAt: '2026-01-01T00:00:00Z',
          }),
        },
      ]) {
        for (const change of [
          { user: 'joe' },
          { tag: 'mw-undo' },
          ...(Object.keys(filters).length ? [{}] : []),
        ]) {
          const res = await runToolContract(wikipediaGetRevisions, { ...base, ...page, ...change });
          expect(res.structuredContent).toMatchObject({
            error: { data: { reason: 'invalid_cursor' } },
          });
          expect(joinedText(res.content)).toContain('invalid_cursor');
        }
      }
    }
    expect(isUnknownEdition).not.toHaveBeenCalled();
  });

  it('reports invalid_user with the editor recovery on both surfaces', async () => {
    mockWikipediaService({
      getRevisions: vi
        .fn()
        .mockRejectedValue(validationError('Invalid editor.', { reason: 'invalid_user' })),
    });
    const res = await runToolContract(wikipediaGetRevisions, { title: 'Cat', user: 'bad#x' });
    expect(res.structuredContent).toMatchObject({
      error: {
        data: { reason: 'invalid_user', recovery: { hint: expect.stringContaining('omit user') } },
      },
    });
    expect(joinedText(res.content)).toContain('omit user');
  });

  it('rejects changed filters even before a URL variant lookup', async () => {
    const resolveVariant = vi.fn().mockResolvedValue({ ok: true, variant: 'zh-cn' });
    mockWikipediaService({ resolveVariant, isUnknownEdition: async () => false });
    const cursor = encodeRevisionsCursor({
      title: '北京',
      language: 'zh',
      direction: 'older',
      rvcontinue: 'x',
      tag: 'mw-undo',
    });
    const result = await runToolContract(wikipediaGetRevisions, {
      title: 'https://zh.wikipedia.org/zh-cn/北京',
      cursor,
      tag: 'mw-reverted',
    });
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_cursor' } },
    });
    expect(resolveVariant).not.toHaveBeenCalled();
  });

  it.each([{ user: '  ' }, { tag: '\t' }])('rejects blank filters %o', async (filter) => {
    const getRevisions = vi.fn().mockResolvedValue(baseResult);
    mockWikipediaService({ getRevisions });
    expect(
      (await runToolContract(wikipediaGetRevisions, { title: 'Cat', ...filter })).isError,
    ).toBe(true);
    expect(getRevisions).not.toHaveBeenCalled();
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

  it('returns count_by, total_edits, counts, and revisions: [] on both surfaces when count_by is set (#138)', async () => {
    const getRevisionsFn = vi.fn().mockResolvedValue({
      ...baseResult,
      title: '2026 FIFA World Cup final',
      pageid: 75845879,
      url: 'https://en.wikipedia.org/wiki/2026_FIFA_World_Cup_final',
      start: '2026-07-01T00:00:00Z',
      end: '2026-08-31T23:59:59Z',
      countBy: 'day',
      totalEdits: 1043,
      counts: [
        { date: '2026-08-27', edits: 1 },
        { date: '2026-07-20', edits: 255 },
      ],
      revisions: [],
      requestedLimit: 1000,
      appliedLimit: 500,
    });
    mockWikipediaService({ getRevisions: getRevisionsFn });

    const res = await runToolContract(wikipediaGetRevisions, {
      title: '2026 FIFA World Cup final',
      start: '2026-07-01',
      end: '2026-08-31',
      count_by: 'day',
      limit: 1000,
    });

    expect(res.isError).toBeUndefined();
    expect(getRevisionsFn).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '2026 FIFA World Cup final',
        countBy: 'day',
      }),
      expect.anything(),
    );
    expect(res.structuredContent).toEqual({
      title: '2026 FIFA World Cup final',
      pageid: 75845879,
      url: 'https://en.wikipedia.org/wiki/2026_FIFA_World_Cup_final',
      direction: 'older',
      start: '2026-07-01T00:00:00Z',
      end: '2026-08-31T23:59:59Z',
      count_by: 'day',
      total_edits: 1043,
      counts: [
        { date: '2026-08-27', edits: 1 },
        { date: '2026-07-20', edits: 255 },
      ],
      revisions: [],
      language: 'en',
    });

    const markdown = joinedText(res.content);
    expect(markdown).toContain('**Count by:** day');
    expect(markdown).toContain('**Total edits:** 1043');
    expect(markdown).not.toContain('1,043');
    expect(markdown).not.toContain('Revisions returned:');
    expect(markdown).toContain('- 2026-08-27: 1');
    expect(markdown).toContain('- 2026-07-20: 255');
    // Limit clamp notice and empty-window notice must NOT fire in count_by mode
    expect(markdown).not.toContain('clamped');
    expect(markdown).not.toMatch(/no revisions/i);

    const parsedLines = parseInlineText(markdown).flatMap((block) => block.split('\n'));
    expect(parsedLines).toContain('Count by: day');
    expect(parsedLines).toContain('Total edits: 1043');
    expect(parsedLines).toContain('2026-08-27: 1');
    expect(parsedLines).toContain('2026-07-20: 255');
  });

  it('treats blank count_by "" as unset (row mode), case-repairs uppercase enum values, and rejects invalid count_by (#138)', async () => {
    const getRevisionsFn = vi.fn().mockResolvedValue(baseResult);
    mockWikipediaService({ getRevisions: getRevisionsFn });

    const blankRes = await runToolContract(wikipediaGetRevisions, {
      title: 'Great Seattle Fire',
      count_by: '' as unknown as 'day',
    });
    expect(blankRes.isError).toBeUndefined();
    expect(getRevisionsFn).toHaveBeenCalledWith(
      expect.not.objectContaining({ countBy: expect.anything() }),
      expect.anything(),
    );
    const blankSc = blankRes.structuredContent as Record<string, unknown>;
    expect('count_by' in blankSc).toBe(false);
    expect('total_edits' in blankSc).toBe(false);
    expect('counts' in blankSc).toBe(false);

    const monthFn = vi.fn().mockResolvedValue({
      ...baseResult,
      countBy: 'month',
      totalEdits: 7,
      counts: [{ date: '2026-07', edits: 7 }],
      revisions: [],
    });
    mockWikipediaService({ getRevisions: monthFn });
    const upperRes = await runToolContract(wikipediaGetRevisions, {
      title: 'Great Seattle Fire',
      count_by: 'MONTH' as unknown as 'month',
      start: '',
      end: '',
      cursor: '',
      language: '',
    });
    expect(upperRes.isError).toBeUndefined();
    expect(monthFn).toHaveBeenCalledWith(
      expect.objectContaining({ countBy: 'month', language: 'en' }),
      expect.anything(),
    );

    const invalidRes = await runToolContract(wikipediaGetRevisions, {
      title: 'Great Seattle Fire',
      count_by: 'year' as unknown as 'day',
    });
    expect(invalidRes.isError).toBe(true);
    expect(invalidRes.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
  });

  it('renders both counts and revisions independently when both are present and emits empty-history notice when unbounded count_by is empty (#138)', async () => {
    // 1. Unbounded empty history in count_by mode
    mockWikipediaService({
      getRevisions: vi.fn().mockResolvedValue({
        ...baseResult,
        start: undefined,
        end: undefined,
        countBy: 'day',
        totalEdits: 0,
        counts: [],
        revisions: [],
      }),
    });
    const emptyHistory = await runToolContract(wikipediaGetRevisions, {
      title: 'Great Seattle Fire',
      count_by: 'day',
    });
    expect(emptyHistory.isError).toBeUndefined();
    expect(emptyHistory.structuredContent).toMatchObject({
      count_by: 'day',
      total_edits: 0,
      counts: [],
      revisions: [],
      notice: 'No revisions were returned for this article.',
    });

    // 2. Both counts and revisions populated (mirrors format-parity synthetic shape)
    const combinedBlocks = wikipediaGetRevisions.format!({
      title: 'Great Seattle Fire',
      pageid: 787457,
      url: 'https://en.wikipedia.org/wiki/Great_Seattle_Fire',
      direction: 'older',
      count_by: 'day',
      total_edits: 1,
      counts: [{ date: '2026-07-01', edits: 1 }],
      revisions: baseResult.revisions,
      language: 'en',
    });
    const combinedMd = joinedText(combinedBlocks);
    expect(combinedMd).toContain('**Count by:** day');
    expect(combinedMd).toContain('**Total edits:** 1');
    expect(combinedMd).toContain('**Revisions returned:** 1');
    expect(combinedMd).toContain('- 2026-07-01: 1');
    expect(combinedMd).toContain('**1361971405**');
    const parsedLines = parseInlineText(combinedMd).flatMap((block) => block.split('\n'));
    expect(parsedLines).toContain('2026-07-01: 1');
    expect(parsedLines.some((l) => l.includes('1361971405'))).toBe(true);
  });

  it('emits empty-window, precision (without clamp), and single-period continuation notices properly in count_by mode (#138)', async () => {
    // 1. Empty window in count_by mode
    mockWikipediaService({
      getRevisions: vi.fn().mockResolvedValue({
        ...baseResult,
        start: '2010-01-01T00:00:00Z',
        end: '2010-01-31T23:59:59Z',
        countBy: 'month',
        totalEdits: 0,
        counts: [],
        revisions: [],
        requestedLimit: 900,
        appliedLimit: 500,
      }),
    });
    const emptyRes = await runToolContract(wikipediaGetRevisions, {
      title: 'Great Seattle Fire',
      start: '2010-01-01',
      end: '2010-01-31',
      count_by: 'month',
      limit: 900,
    });
    expect(emptyRes.isError).toBeUndefined();
    expect(emptyRes.structuredContent).toMatchObject({
      count_by: 'month',
      total_edits: 0,
      counts: [],
      revisions: [],
      notice: expect.stringMatching(/no revisions/i),
    });
    expect((emptyRes.structuredContent as { notice?: string }).notice).not.toContain('clamped');
    expect(joinedText(emptyRes.content)).toContain('**Total edits:** 0');

    // 2. Subsecond empty range in count_by mode: precision notice only, clamp notice suppressed
    const instant = '2019-06-16T03:07:13.500Z';
    mockWikipediaService({
      getRevisions: vi.fn().mockResolvedValue({
        ...baseResult,
        start: '2019-06-16T03:07:14Z',
        end: '2019-06-16T03:07:13Z',
        countBy: 'day',
        totalEdits: 0,
        counts: [],
        revisions: [],
        requestedLimit: 501,
        appliedLimit: 500,
      }),
    });
    const subsecondRes = await runToolContract(wikipediaGetRevisions, {
      title: 'Great Seattle Fire',
      start: instant,
      end: instant,
      count_by: 'day',
      limit: 501,
    });
    expect(subsecondRes.isError).toBeUndefined();
    expect(subsecondRes.structuredContent).toMatchObject({
      count_by: 'day',
      total_edits: 0,
      counts: [],
      revisions: [],
      notice: expect.stringContaining('one-second precision'),
    });
    expect((subsecondRes.structuredContent as { notice?: string }).notice).not.toContain('clamped');

    // 3. Single-period >10,000-edit partial cap notice
    const partialCursor = encodeRevisionsCountCursor({
      title: 'High Churn Sandbox',
      language: 'en',
      direction: 'older',
      countBy: 'day',
      rvcontinue: '20260720040000|12345',
      limit: 500,
    });
    mockWikipediaService({
      getRevisions: vi.fn().mockResolvedValue({
        ...baseResult,
        title: 'High Churn Sandbox',
        start: undefined,
        end: undefined,
        countBy: 'day',
        totalEdits: 10000,
        counts: [{ date: '2026-07-20', edits: 10000 }],
        countPeriodPartial: true,
        revisions: [],
        nextCursor: partialCursor,
        requestedLimit: 25,
        appliedLimit: 500,
      }),
    });
    const partialRes = await runToolContract(wikipediaGetRevisions, {
      title: 'High Churn Sandbox',
      count_by: 'day',
    });
    expect(partialRes.isError).toBeUndefined();
    expect(partialRes.structuredContent).toMatchObject({
      count_by: 'day',
      total_edits: 10000,
      counts: [{ date: '2026-07-20', edits: 10000 }],
      revisions: [],
      next_cursor: partialCursor,
      notice: expect.stringMatching(/20-request.*2026-07-20.*partial.*next_cursor/i),
    });
    const partialMd = joinedText(partialRes.content);
    expect(partialMd).toContain('10000');
    expect(partialMd).not.toContain('10,000');
    expect(partialMd).toContain(partialCursor);
    expect(partialMd).toMatch(/20-request.*2026-07-20/i);
  });

  it('rejects cross-mode and granularity-mismatched cursors pre-fetch and accepts URL/plain title interchangeability in count_by mode (#138)', async () => {
    const getRevisionsFn = vi.fn().mockResolvedValue({
      ...baseResult,
      start: undefined,
      end: undefined,
      countBy: 'day',
      totalEdits: 5,
      counts: [{ date: '2026-07-01', edits: 5 }],
      revisions: [],
    });
    mockWikipediaService({ getRevisions: getRevisionsFn });

    const rowCursor = encodeRevisionsCursor({
      title: 'Great Seattle Fire',
      language: 'en',
      direction: 'older',
      rvcontinue: '20260601000000|100',
    });
    const dayCountCursor = encodeRevisionsCountCursor({
      title: 'Great Seattle Fire',
      language: 'en',
      direction: 'older',
      countBy: 'day',
      resumeAt: '2026-06-30T23:59:59Z',
    });

    // Row cursor in count mode -> invalid_cursor pre-fetch
    const rowInCount = await runToolContract(wikipediaGetRevisions, {
      title: 'Great Seattle Fire',
      count_by: 'day',
      cursor: rowCursor,
    });
    expect(rowInCount.isError).toBe(true);
    expect(rowInCount.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_cursor' } },
    });

    // Count cursor in row mode -> invalid_cursor pre-fetch
    const countInRow = await runToolContract(wikipediaGetRevisions, {
      title: 'Great Seattle Fire',
      cursor: dayCountCursor,
    });
    expect(countInRow.isError).toBe(true);
    expect(countInRow.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_cursor' } },
    });

    // Day count cursor with month -> invalid_cursor pre-fetch
    const dayInMonth = await runToolContract(wikipediaGetRevisions, {
      title: 'Great Seattle Fire',
      count_by: 'month',
      cursor: dayCountCursor,
    });
    expect(dayInMonth.isError).toBe(true);
    expect(dayInMonth.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_cursor' } },
    });
    expect(getRevisionsFn).not.toHaveBeenCalled();

    // URL + ?oldid= redeems plain-title count cursor cleanly and emits oldid notice
    const viaUrl = await runToolContract(wikipediaGetRevisions, {
      title: 'https://en.wikipedia.org/w/index.php?title=Great_Seattle_Fire&oldid=1392448055',
      count_by: 'day',
      cursor: dayCountCursor,
    });
    expect(viaUrl.isError).toBeUndefined();
    expect(viaUrl.structuredContent).toMatchObject({
      count_by: 'day',
      notice: expect.stringMatching(/oldid[\s\S]*revision history/i),
    });
    expect(getRevisionsFn).toHaveBeenCalledTimes(1);
  });
});
