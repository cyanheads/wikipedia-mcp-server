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
});
