/**
 * @fileoverview Tests for wikipedia_get_pageviews tool definition, contract, formatting, and host gating.
 * @module tests/mcp-server/tools/definitions/wikipedia-get-pageviews.tool.test
 */

import { validateDefinitions, z } from '@cyanheads/mcp-ts-core';
import {
  invalidRequest,
  JsonRpcErrorCode,
  notFound,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wikipediaGetPageviews } from '@/mcp-server/tools/definitions/wikipedia-get-pageviews.tool.js';
import { quotedNotice } from '@/mcp-server/tools/utils/escape-markdown.js';
import type { PageviewsResult } from '@/services/wikipedia/types.js';
import { parseInlineText } from '../../../helpers/commonmark.js';
import { mockWikipediaService } from '../../../helpers/wikipedia-service-mock.js';

const withNotice = z.object({ notice: z.string() });

const baseResult: PageviewsResult = {
  title: '2026 FIFA World Cup final',
  language: 'en',
  project: 'en.wikipedia',
  access: 'all-access',
  agent: 'user',
  granularity: 'daily',
  start: '2026-07-01',
  end: '2026-07-02',
  total: 406554,
  peak: { date: '2026-07-02', views: 383141 },
  items: [
    { date: '2026-07-01', views: 23413 },
    { date: '2026-07-02', views: 383141 },
  ],
  noViews: false,
  partialMonthlyEdges: false,
};

function joinedText(content: Array<{ type: string; text?: string }>): string {
  return content.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');
}

describe('wikipediaGetPageviews', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-15T03:30:00Z'));
    mockWikipediaService();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['2026-12-13', '2026-12-14'])(
    'keeps sparse daily rows through %s without a cutoff warning',
    async (end) => {
      const items = [{ date: end, views: 0 }];
      const input = { title: 'Seattle', start: '2026-12-01', end };
      mockWikipediaService({
        getPageviews: vi
          .fn()
          .mockResolvedValue({ ...baseResult, ...input, items, total: 0, peak: items[0] }),
      });
      const res = await runToolContract(wikipediaGetPageviews, input);
      expect(res.structuredContent).toMatchObject({ items, total: 0, end });
      expect(res.structuredContent).not.toHaveProperty('notice');
      expect(joinedText(res.content)).toContain(`${end}: 0`);
    },
  );

  it.each([
    ['daily', '2026-12-01', '2026-12-14', '2026-12-13', false],
    ['daily', '2026-12-01', '2026-12-31', '2026-12-13', false],
    ['monthly', '2026-12-01', '2026-12-31', '2026-12-01', false],
    ['monthly', '2026-11-01', '2026-12-15', '2026-12-01', true],
  ] as const)(
    'warns about publication for %s %s through %s on both surfaces',
    async (granularity, start, end, date, partialMonthlyEdges) => {
      const input = { title: 'Seattle', granularity, start, end };
      const items = [{ date, views: 44641 }];
      const getPageviews = vi.fn().mockResolvedValue({
        ...baseResult,
        ...input,
        partialMonthlyEdges,
        total: 44641,
        items,
        peak: items[0],
      });
      mockWikipediaService({ getPageviews });
      const res = await runToolContract(wikipediaGetPageviews, input);
      expect(getPageviews).toHaveBeenCalledTimes(1);
      expect(res.structuredContent).toMatchObject({ items, total: 44641, start, end });
      const { notice } = withNotice.parse(res.structuredContent);
      expect(notice).toMatch(/2026-12-14.*may/);
      if (end >= '2026-12-15') expect(notice).toContain('2026-12-15 UTC is unfinished');
      else expect(notice).not.toContain('2026-12-15');
      if (granularity === 'monthly') expect(notice).toContain('2026-12-01 bucket is partial');
      if (partialMonthlyEdges) expect(notice).toMatch(/mid-month.*ended/);
      expect(joinedText(res.content)).toContain(notice);
    },
  );

  it.each([
    ['daily', '2026-12-15', '2026-12-15', 'unfinished'],
    ['monthly', '2027-01-01', '2027-01-31', 'future'],
  ] as const)(
    'reports unpublished %s counts from %s without suggesting zero views',
    async (granularity, start, end, reason) => {
      const input = { title: 'Seattle', granularity, start, end };
      mockWikipediaService({
        getPageviews: vi.fn().mockResolvedValue({
          ...baseResult,
          ...input,
          noViews: true,
          total: 0,
          items: [],
          peak: undefined,
        }),
      });
      const res = await runToolContract(wikipediaGetPageviews, input);
      const { notice } = withNotice.parse(res.structuredContent);
      expect(notice).toContain(reason);
      expect(notice).toContain(start);
      expect(notice).not.toMatch(/zero views|may not have existed/);
      expect(joinedText(res.content)).toContain(notice);
    },
  );

  it('switches the possibly delayed bucket at UTC midnight across years', async () => {
    const input = {
      title: 'Seattle',
      granularity: 'monthly',
      start: '2026-12-01',
      end: '2027-01-31',
    } as const;
    const peak = { date: '2026-12-01', views: 123 };
    mockWikipediaService({
      getPageviews: vi
        .fn()
        .mockResolvedValue({ ...baseResult, ...input, items: [peak], peak, total: 123 }),
    });
    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
    const res = await runToolContract(wikipediaGetPageviews, input);
    const { notice } = withNotice.parse(res.structuredContent);
    expect(notice).toContain('2026-12-31');
    expect(notice).toContain('2026-12-01 bucket may be partial');
    expect(notice).toContain('2027-01-01 bucket is partial');
    expect(joinedText(res.content)).toContain(notice);
  });

  it('passes MCP definition linter with zero errors and zero warnings', () => {
    const report = validateDefinitions({ tools: [wikipediaGetPageviews] });
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(report.passed).toBe(true);
  });

  it('returns structuredContent and raw-integer format() output with defaults applied', async () => {
    const getPageviewsFn = vi.fn().mockResolvedValue(baseResult);
    mockWikipediaService({ getPageviews: getPageviewsFn });

    const res = await runToolContract(wikipediaGetPageviews, {
      title: '2026 FIFA World Cup final',
      start: '2026-07-01',
      end: '2026-07-02',
    });

    expect(res.isError).toBeUndefined();
    expect(getPageviewsFn).toHaveBeenCalledWith(
      {
        title: '2026 FIFA World Cup final',
        language: 'en',
        start: '2026-07-01',
        end: '2026-07-02',
        granularity: 'daily',
        access: 'all-access',
        agent: 'user',
        followRedirects: true,
      },
      expect.anything(),
    );

    expect(res.structuredContent).toEqual({
      title: '2026 FIFA World Cup final',
      language: 'en',
      project: 'en.wikipedia',
      access: 'all-access',
      agent: 'user',
      granularity: 'daily',
      start: '2026-07-01',
      end: '2026-07-02',
      total: 406554,
      peak: { date: '2026-07-02', views: 383141 },
      items: [
        { date: '2026-07-01', views: 23413 },
        { date: '2026-07-02', views: 383141 },
      ],
    });

    const text = joinedText(res.content);
    expect(text).toContain('2026 FIFA World Cup final');
    expect(text).toContain('en.wikipedia');
    expect(text).toContain('all-access');
    expect(text).toContain('user');
    expect(text).toContain('daily');
    expect(text).toContain('406554');
    expect(text).toContain('383141');
    expect(text).toContain('23413');
    // Raw integers (no locale commas) for format-parity consistency.
    expect(text).not.toContain('406,554');
  });

  it('round-trips markdown-active title and redirected_from cleanly through CommonMark', async () => {
    const trickyTitle = 'A*B_C [link](x) <tag> &amp; #1 | ~tilde `code`';
    const trickyAlias = '*alias* _old_ `ref` &amp; ~x';
    mockWikipediaService({
      getPageviews: vi.fn().mockResolvedValue({
        ...baseResult,
        title: trickyTitle,
        redirectedFrom: trickyAlias,
      }),
    });

    const res = await runToolContract(wikipediaGetPageviews, {
      title: trickyAlias,
      start: '2026-07-01',
      end: '2026-07-02',
    });

    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toMatchObject({
      title: trickyTitle,
      redirected_from: trickyAlias,
    });

    const parsedLines = parseInlineText(joinedText(res.content)).flatMap((block) =>
      block.split('\n'),
    );
    expect(parsedLines[0]).toBe(`Pageviews for "${trickyTitle}"`);
    expect(parsedLines).toContain(`Redirected from: ${trickyAlias}`);
  });

  it('emits an enrichment notice on both surfaces when an existing article has zero recorded views (404)', async () => {
    mockWikipediaService({
      getPageviews: vi.fn().mockResolvedValue({
        ...baseResult,
        total: 0,
        peak: undefined,
        items: [],
        noViews: true,
      }),
    });

    const res = await runToolContract(wikipediaGetPageviews, {
      title: '2026 FIFA World Cup final',
      start: '2015-07-01',
      end: '2015-07-03',
    });

    expect(res.isError).toBeUndefined();
    const sc = res.structuredContent as Record<string, unknown>;
    expect(sc.items).toEqual([]);
    expect(sc.total).toBe(0);
    expect(sc.peak).toBeUndefined();
    expect(typeof sc.notice).toBe('string');
    expect(sc.notice).toMatch(/no pageview/i);
    expect(joinedText(res.content)).toMatch(/no pageview/i);
  });

  it('emits a partial-month notice on both surfaces for mid-month monthly boundaries', async () => {
    mockWikipediaService({
      getPageviews: vi.fn().mockResolvedValue({
        ...baseResult,
        granularity: 'monthly',
        start: '2026-07-15',
        end: '2026-08-31',
        total: 1732044,
        peak: { date: '2026-08-01', views: 1081649 },
        items: [
          { date: '2026-07-01', views: 650395 },
          { date: '2026-08-01', views: 1081649 },
        ],
        noViews: false,
        partialMonthlyEdges: true,
      }),
    });

    const res = await runToolContract(wikipediaGetPageviews, {
      title: 'United States',
      start: '2026-07-15',
      end: '2026-08-31',
      granularity: 'monthly',
    });

    expect(res.isError).toBeUndefined();
    const sc = res.structuredContent as Record<string, unknown>;
    expect(typeof sc.notice).toBe('string');
    expect(sc.notice).toMatch(/partial-month|mid-month/i);
    expect(joinedText(res.content)).toMatch(/partial-month|mid-month/i);
  });

  it('combines empty-views and partial-month notices when both apply', async () => {
    mockWikipediaService({
      getPageviews: vi.fn().mockResolvedValue({
        ...baseResult,
        granularity: 'monthly',
        start: '2015-07-15',
        end: '2015-08-31',
        total: 0,
        peak: undefined,
        items: [],
        noViews: true,
        partialMonthlyEdges: true,
      }),
    });

    const res = await runToolContract(wikipediaGetPageviews, {
      title: '2026 FIFA World Cup final',
      start: '2015-07-15',
      end: '2015-08-31',
      granularity: 'monthly',
    });

    expect(res.isError).toBeUndefined();
    const sc = res.structuredContent as Record<string, unknown>;
    expect(sc.notice).toMatch(/no pageview/i);
    expect(sc.notice).toMatch(/partial-month|mid-month/i);
    expect(joinedText(res.content)).toMatch(/no pageview/i);
    expect(joinedText(res.content)).toMatch(/partial-month|mid-month/i);
  });

  it('fails invalid_language for malformed or unknown edition on both surfaces', async () => {
    for (const language of ['INVALID!!', 'zz']) {
      const res = await runToolContract(wikipediaGetPageviews, {
        title: 'Python',
        language,
        start: '2026-07-01',
        end: '2026-07-02',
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
      const res = await runToolContract(wikipediaGetPageviews, {
        title,
        start: '2026-07-01',
        end: '2026-07-02',
      });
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
      getPageviews: vi.fn().mockRejectedValue(notFound('No Wikipedia article found.')),
    });
    const res = await runToolContract(wikipediaGetPageviews, {
      title: 'MissingArticleXYZ',
      start: '2026-07-01',
      end: '2026-07-02',
    });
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
    const preFetch = await runToolContract(wikipediaGetPageviews, {
      title: 'Cat|Dog',
      start: '2026-07-01',
      end: '2026-07-02',
    });
    expect(preFetch.isError).toBe(true);
    expect(preFetch.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_title' },
      },
    });
    expect(joinedText(preFetch.content)).toContain('wikipedia_search_articles');

    mockWikipediaService({
      getPageviews: vi.fn().mockRejectedValue(
        validationError('"Special:RecentChanges" is not a valid Wikipedia page name.', {
          title: 'Special:RecentChanges',
          reason: 'invalid_title',
        }),
      ),
    });
    const serviceRejected = await runToolContract(wikipediaGetPageviews, {
      title: 'Special:RecentChanges',
      start: '2026-07-01',
      end: '2026-07-02',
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
    [
      'bad calendar date',
      { start: '2026-02-30', end: '2026-03-01', granularity: 'daily' as const },
    ],
    ['inverted range', { start: '2026-08-01', end: '2026-07-01', granularity: 'daily' as const }],
    ['pre-2015-07-01', { start: '2015-06-30', end: '2015-07-05', granularity: 'daily' as const }],
    [
      'sub-month monthly',
      { start: '2026-07-15', end: '2026-08-15', granularity: 'monthly' as const },
    ],
  ])('fails invalid_date_range for %s without calling service', async (_label, range) => {
    const getPageviewsFn = vi.fn().mockResolvedValue(baseResult);
    mockWikipediaService({ getPageviews: getPageviewsFn });

    const res = await runToolContract(wikipediaGetPageviews, {
      title: 'United States',
      ...range,
    });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'invalid_date_range',
          recovery: { hint: expect.stringMatching(/2015-07-01/) },
        },
      },
    });
    expect(joinedText(res.content)).toContain('invalid_date_range');
    expect(getPageviewsFn).not.toHaveBeenCalled();
  });

  it('propagates pageviews_unavailable with contract recovery on both surfaces', async () => {
    mockWikipediaService({
      getPageviews: vi.fn().mockRejectedValue(
        invalidRequest('Pageview counts are unavailable for the configured WIKIPEDIA_BASE_URL.', {
          reason: 'pageviews_unavailable',
        }),
      ),
    });

    const res = await runToolContract(wikipediaGetPageviews, {
      title: 'United States',
      start: '2026-07-01',
      end: '2026-07-02',
    });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidRequest,
        data: {
          reason: 'pageviews_unavailable',
          recovery: { hint: expect.stringMatching(/WIKIPEDIA_BASE_URL/) },
        },
      },
    });
    expect(joinedText(res.content)).toContain('WIKIPEDIA_BASE_URL');
  });

  it('settles as RequestCancelled when context signal is aborted', async () => {
    const controller = new AbortController();
    mockWikipediaService({
      getPageviews: vi.fn().mockImplementation(async (_opts, ctx: { signal?: AbortSignal }) => {
        controller.abort();
        ctx.signal?.throwIfAborted();
        return baseResult;
      }),
    });

    const res = await runToolContract(
      wikipediaGetPageviews,
      { title: 'United States', start: '2026-07-01', end: '2026-07-02' },
      { context: { signal: controller.signal } },
    );
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
  });

  it('wires quotedNotice on enrichmentTrailer and documents per-title counts and revision edit comments', () => {
    expect(wikipediaGetPageviews.enrichmentTrailer?.notice?.render).toBe(quotedNotice);
    expect(wikipediaGetPageviews.description).toMatch(/per title/i);
    expect(wikipediaGetPageviews.description).toMatch(/wikipedia_get_revisions/);
    expect(wikipediaGetPageviews.description).toMatch(/follow_redirects/);
    expect(wikipediaGetPageviews.input.shape.title.description).toMatch(/per title/i);
    expect(wikipediaGetPageviews.input.shape.title.description).toMatch(/wikipedia_get_revisions/);
    expect(wikipediaGetPageviews.output.shape.title.description).toMatch(
      /redirects and former titles/i,
    );
  });

  it('forwards follow_redirects: false and emits a missing-page notice (joined with empty-views/partial-month notices) when titleMissing is true', async () => {
    const trickyMissing = 'Old *Title* [link](x) &amp; `code`';
    const getPageviewsFn = vi.fn().mockResolvedValue({
      ...baseResult,
      title: trickyMissing,
      granularity: 'monthly',
      start: '2026-07-15',
      end: '2026-08-31',
      total: 0,
      peak: undefined,
      items: [],
      noViews: true,
      partialMonthlyEdges: true,
      titleMissing: true,
    });
    mockWikipediaService({ getPageviews: getPageviewsFn });

    const res = await runToolContract(wikipediaGetPageviews, {
      title: 'Old *Title* _2025_',
      start: '2026-07-15',
      end: '2026-08-31',
      granularity: 'monthly',
      follow_redirects: false,
    });

    expect(res.isError).toBeUndefined();
    expect(getPageviewsFn).toHaveBeenCalledWith(
      expect.objectContaining({ followRedirects: false }),
      expect.anything(),
    );
    expect(res.structuredContent).not.toHaveProperty('redirected_from');
    const { notice } = withNotice.parse(res.structuredContent);
    expect(notice).toMatch(/no .*page currently exists/i);
    expect(notice).toContain(trickyMissing);
    expect(notice).toMatch(/no pageview/i);
    expect(notice).toMatch(/mid-month/i);
    expect(joinedText(res.content)).toContain(quotedNotice(notice));
    const parsedLines = parseInlineText(joinedText(res.content)).flatMap((block) =>
      block.split('\n'),
    );
    expect(parsedLines.some((line) => line.includes(trickyMissing))).toBe(true);
  });

  it('emits only the missing-page notice (no empty-views notice) when a missing title has recorded historical counts', async () => {
    mockWikipediaService({
      getPageviews: vi.fn().mockResolvedValue({
        ...baseResult,
        title: 'Deleted article',
        total: 42,
        items: [{ date: '2026-07-01', views: 42 }],
        peak: { date: '2026-07-01', views: 42 },
        noViews: false,
        titleMissing: true,
      }),
    });

    const res = await runToolContract(wikipediaGetPageviews, {
      title: 'Deleted article',
      start: '2026-07-01',
      end: '2026-07-02',
      follow_redirects: false,
    });

    expect(res.isError).toBeUndefined();
    const { notice } = withNotice.parse(res.structuredContent);
    expect(notice).toMatch(/no .*page currently exists/i);
    expect(notice).not.toMatch(/no pageview/i);
    expect(joinedText(res.content)).toContain(quotedNotice(notice));
  });

  it('emits a move notice citing the move date and follow_redirects: false, combined with other notices and CommonMark-escaped on content[]', async () => {
    const trickyOld = 'Tobacco *taxation* [old]';
    const trickyNew = 'Tobacco _tax_ <new>';
    mockWikipediaService({
      getPageviews: vi.fn().mockResolvedValue({
        ...baseResult,
        title: trickyNew,
        redirectedFrom: trickyOld,
        start: '2026-09-01',
        end: '2026-10-31',
        granularity: 'monthly',
        total: 0,
        peak: undefined,
        items: [],
        noViews: true,
        movedOn: '2026-11-19',
      }),
    });

    const res = await runToolContract(wikipediaGetPageviews, {
      title: 'Tobacco *taxation* _old_',
      start: '2026-09-01',
      end: '2026-10-31',
      granularity: 'monthly',
    });

    expect(res.isError).toBeUndefined();
    const { notice } = withNotice.parse(res.structuredContent);
    expect(notice).toContain('2026-11-19');
    expect(notice).toContain('follow_redirects: false');
    expect(notice).toContain(trickyOld);
    expect(notice).toContain(trickyNew);
    expect(notice).toMatch(/no pageview/i);
    expect(joinedText(res.content)).toContain(quotedNotice(notice));
    const parsedLines = parseInlineText(joinedText(res.content)).flatMap((block) =>
      block.split('\n'),
    );
    expect(
      parsedLines.some(
        (line) =>
          line.includes(trickyOld) &&
          line.includes(trickyNew) &&
          line.includes('2026-11-19') &&
          line.includes('follow_redirects: false'),
      ),
    ).toBe(true);
  });

  it('still rejects blank and invalid titles when follow_redirects is false', async () => {
    const blank = await runToolContract(wikipediaGetPageviews, {
      title: '   ',
      start: '2026-07-01',
      end: '2026-07-02',
      follow_redirects: false,
    });
    expect(blank.isError).toBe(true);
    expect(blank.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'not_found' } },
    });

    const invalid = await runToolContract(wikipediaGetPageviews, {
      title: 'Cat|Dog',
      start: '2026-07-01',
      end: '2026-07-02',
      follow_redirects: false,
    });
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_title' } },
    });
  });

  it('resolves mobile .m. URLs with follow_redirects: false without altering access, emits oldid notice, and rejects conflicts (#131)', async () => {
    const getPageviewsFn = vi.fn().mockResolvedValue({
      title: 'Seattle',
      language: 'fr',
      project: 'fr.wikipedia',
      access: 'all-access',
      agent: 'user',
      granularity: 'daily',
      start: '2026-07-01',
      end: '2026-07-02',
      total: 100,
      peak: { date: '2026-07-01', views: 60 },
      items: [
        { date: '2026-07-01', views: 60 },
        { date: '2026-07-02', views: 40 },
      ],
      noViews: false,
      partialMonthlyEdges: false,
    });
    mockWikipediaService({ getPageviews: getPageviewsFn });

    const res = await runToolContract(wikipediaGetPageviews, {
      title: 'https://fr.m.wikipedia.org/w/index.php?title=Seattle&oldid=1392448055',
      start: '2026-07-01',
      end: '2026-07-02',
      follow_redirects: false,
    });
    expect(res.isError).toBeFalsy();
    expect(getPageviewsFn).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Seattle',
        language: 'fr',
        access: 'all-access',
        followRedirects: false,
      }),
      expect.anything(),
    );
    expect(res.structuredContent).toMatchObject({
      access: 'all-access',
      notice: expect.stringMatching(/oldid[\s\S]*date range/i),
    });
    expect(joinedText(res.content)).toContain('oldid');

    const conflict = await runToolContract(wikipediaGetPageviews, {
      title: 'https://fr.wikipedia.org/wiki/Paris',
      language: 'en',
      start: '2026-07-01',
      end: '2026-07-02',
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_language' } },
    });
  });
});

describe('wikipedia_get_pageviews host gating', () => {
  const disabledMeta = (entry: object | undefined): unknown =>
    entry ? Reflect.get(entry, '__mcpDisabled') : undefined;

  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('registers wikipedia_get_pageviews enabled when WIKIPEDIA_BASE_URL is unset or a Wikimedia host', async () => {
    vi.stubEnv('WIKIPEDIA_BASE_URL', '');
    const defaultDefs = await import('@/mcp-server/tools/definitions/index.js');
    const entry = defaultDefs.allToolDefinitions.find((t) => t.name === 'wikipedia_get_pageviews');
    expect(entry).toBeDefined();
    expect(disabledMeta(entry)).toBeUndefined();

    vi.resetModules();
    vi.stubEnv('WIKIPEDIA_BASE_URL', 'https://de.wikipedia.org');
    const wikiOverrideDefs = await import('@/mcp-server/tools/definitions/index.js');
    const overrideEntry = wikiOverrideDefs.allToolDefinitions.find(
      (t) => t.name === 'wikipedia_get_pageviews',
    );
    expect(overrideEntry).toBeDefined();
    expect(disabledMeta(overrideEntry)).toBeUndefined();
  });

  it('wraps wikipedia_get_pageviews with disabledTool() on non-Wikimedia WIKIPEDIA_BASE_URL and ignores unrelated invalid env vars at import', async () => {
    vi.stubEnv('WIKIPEDIA_BASE_URL', 'https://wiki.internal.example');
    vi.stubEnv('WIKIPEDIA_ARTICLE_OVERFLOW_BYTES', 'notanumber');

    // Module import must NOT throw ConfigurationError on unrelated env vars so createApp()'s
    // startup banner in setup() can report them cleanly.
    const defs = await import('@/mcp-server/tools/definitions/index.js');
    const entry = defs.allToolDefinitions.find((t) => t.name === 'wikipedia_get_pageviews');
    expect(entry).toBeDefined();
    expect(disabledMeta(entry)).toMatchObject({
      reason: expect.stringMatching(/wikipedia\.org/i),
      hint: expect.stringMatching(/WIKIPEDIA_BASE_URL/),
    });
  });

  it('does not crash module import when WIKIPEDIA_BASE_URL is unset and an unrelated env var is invalid', async () => {
    vi.stubEnv('WIKIPEDIA_BASE_URL', '');
    vi.stubEnv('WIKIPEDIA_ARTICLE_OVERFLOW_BYTES', 'notanumber');

    const defs = await import('@/mcp-server/tools/definitions/index.js');
    const entry = defs.allToolDefinitions.find((t) => t.name === 'wikipedia_get_pageviews');
    expect(entry).toBeDefined();
    expect(disabledMeta(entry)).toBeUndefined();
  });
});
