/**
 * @fileoverview Tests for wikipedia_get_most_viewed tool definition, contract, formatting, and host gating.
 * @module tests/mcp-server/tools/definitions/wikipedia-get-most-viewed.tool.test
 */

import { validateDefinitions, z } from '@cyanheads/mcp-ts-core';
import {
  invalidRequest,
  JsonRpcErrorCode,
  serviceUnavailable,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { wikipediaGetMostViewed } from '@/mcp-server/tools/definitions/wikipedia-get-most-viewed.tool.js';
import {
  MOST_VIEWED_DEFAULT_LIMIT,
  MOST_VIEWED_MAX_LIMIT,
  PAGEVIEW_ACCESS,
} from '@/services/wikipedia/pageviews.js';
import type { MostViewedResult } from '@/services/wikipedia/types.js';
import { parseInlineText } from '../../../helpers/commonmark.js';
import { mockWikipediaService } from '../../../helpers/wikipedia-service-mock.js';

const withNotice = z.object({ notice: z.string() });

const baseResult: MostViewedResult = {
  project: 'en.wikipedia',
  language: 'en',
  date: '2026-12-26',
  access: 'all-access',
  articles: [
    { rank: 1, title: 'Main Page', views: 4057753 },
    { rank: 2, title: 'Special:Search', views: 631185 },
    { rank: 3, title: 'King (2026 film)', views: 539928 },
  ],
  total: 1000,
  nextOffset: 3,
  requestedLimit: 25,
  appliedLimit: 25,
};

function joinedText(content: Array<{ type: string; text?: string }>): string {
  return content.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join('\n');
}

describe('wikipediaGetMostViewed', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-29T14:19:00Z'));
    mockWikipediaService();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('passes MCP definition linter (including format-parity) with zero errors and zero warnings', () => {
    const report = validateDefinitions({ tools: [wikipediaGetMostViewed] });
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
    expect(report.passed).toBe(true);
  });

  it('documents unfiltered upstream entries including Main Page, Special: invalid_title, and bot-inflated entries', () => {
    expect(wikipediaGetMostViewed.description).toMatch(/1,000/);
    expect(wikipediaGetMostViewed.description).toMatch(/unfiltered/i);
    expect(wikipediaGetMostViewed.description).toMatch(/Main Page/);
    expect(wikipediaGetMostViewed.description).toMatch(/Special:/);
    expect(wikipediaGetMostViewed.description).toMatch(/invalid_title/);
    expect(wikipediaGetMostViewed.description).toMatch(/bot/i);
  });

  it('applies defaults, renders raw integers, and matches structuredContent on default omitted-date call', async () => {
    const getMostViewedFn = vi.fn().mockResolvedValue(baseResult);
    mockWikipediaService({ getMostViewed: getMostViewedFn });

    const res = await runToolContract(wikipediaGetMostViewed, {});

    expect(res.isError).toBeUndefined();
    expect(getMostViewedFn).toHaveBeenCalledWith(
      {
        date: undefined,
        language: 'en',
        access: 'all-access',
        limit: MOST_VIEWED_DEFAULT_LIMIT,
        offset: 0,
      },
      expect.anything(),
    );
    expect(res.structuredContent).toEqual({
      project: 'en.wikipedia',
      language: 'en',
      date: '2026-12-26',
      access: 'all-access',
      articles: [
        { rank: 1, title: 'Main Page', views: 4057753 },
        { rank: 2, title: 'Special:Search', views: 631185 },
        { rank: 3, title: 'King (2026 film)', views: 539928 },
      ],
      total: 1000,
      nextOffset: 3,
    });
    expect(res.structuredContent).not.toHaveProperty('notice');

    const text = joinedText(res.content);
    expect(text).toContain('2026-12-26');
    expect(text).toContain('en.wikipedia');
    expect(text).toContain('all-access');
    expect(text).toContain('1000');
    expect(text).toContain('4057753');
    expect(text).toContain('Next offset:** 3');
    // Raw integers only (no locale commas).
    expect(text).not.toContain('4,057,753');
    expect(text).not.toContain('1,000');
  });

  it('treats blank date "", blank language "", and blank access "" as omitted/defaulted under 0.13.29', async () => {
    const getMostViewedFn = vi.fn().mockResolvedValue(baseResult);
    mockWikipediaService({ getMostViewed: getMostViewedFn });

    const res = await runToolContract(wikipediaGetMostViewed, {
      date: '',
      language: '',
      access: '' as unknown as 'all-access',
    });

    expect(res.isError).toBeUndefined();
    expect(getMostViewedFn).toHaveBeenCalledWith(
      {
        date: undefined,
        language: 'en',
        access: 'all-access',
        limit: 25,
        offset: 0,
      },
      expect.anything(),
    );
  });

  it('supports explicit daily, monthly, edition aliases, all access values, tied ranks, and final page without nextOffset', async () => {
    for (const access of PAGEVIEW_ACCESS) {
      const getMostViewedFn = vi.fn().mockResolvedValue({
        project: 'als.wikipedia',
        language: 'gsw',
        date: '2026-11',
        access,
        articles: [
          { rank: 1, title: 'Houptsyte', views: 500 },
          { rank: 2, title: 'Schwyz', views: 50 },
          { rank: 2, title: 'Züri', views: 50 },
        ],
        total: 554,
        nextOffset: undefined,
        requestedLimit: 10,
        appliedLimit: 10,
      });
      mockWikipediaService({ getMostViewed: getMostViewedFn });

      const res = await runToolContract(wikipediaGetMostViewed, {
        date: '2026-11',
        language: 'gsw',
        access,
        limit: 10,
        offset: 551,
      });

      expect(res.isError).toBeUndefined();
      expect(res.structuredContent).toEqual({
        project: 'als.wikipedia',
        language: 'gsw',
        date: '2026-11',
        access,
        articles: [
          { rank: 1, title: 'Houptsyte', views: 500 },
          { rank: 2, title: 'Schwyz', views: 50 },
          { rank: 2, title: 'Züri', views: 50 },
        ],
        total: 554,
      });
      expect(res.structuredContent).not.toHaveProperty('nextOffset');
      const text = joinedText(res.content);
      expect(text).toContain('als.wikipedia');
      expect(text).toContain('gsw');
      expect(text).toContain('554');
      expect(text).not.toContain('Next offset');
    }
  });

  it('emits step-back notice naming the fallback day used (1 day and 2 days skipped)', async () => {
    mockWikipediaService({
      getMostViewed: vi.fn().mockResolvedValue({
        ...baseResult,
        date: '2026-12-27',
        skippedDates: ['2026-12-28'],
      }),
    });
    const oneStep = await runToolContract(wikipediaGetMostViewed, {});
    expect(oneStep.isError).toBeUndefined();
    const { notice: notice1 } = withNotice.parse(oneStep.structuredContent);
    expect(notice1).toContain('2026-12-28');
    expect(notice1).toContain('2026-12-27');
    expect(joinedText(oneStep.content)).toContain(notice1);

    mockWikipediaService({
      getMostViewed: vi.fn().mockResolvedValue({
        ...baseResult,
        date: '2026-12-26',
        skippedDates: ['2026-12-28', '2026-12-27'],
      }),
    });
    const twoSteps = await runToolContract(wikipediaGetMostViewed, {});
    const { notice: notice2 } = withNotice.parse(twoSteps.structuredContent);
    expect(notice2).toContain('2026-12-28');
    expect(notice2).toContain('2026-12-27');
    expect(notice2).toContain('2026-12-26');
    expect(joinedText(twoSteps.content)).toContain(notice2);
  });

  it('emits clamping notice only when limit > 1000 and not at exact cap 1000', async () => {
    mockWikipediaService({
      getMostViewed: vi.fn().mockResolvedValue({
        ...baseResult,
        requestedLimit: MOST_VIEWED_MAX_LIMIT,
        appliedLimit: MOST_VIEWED_MAX_LIMIT,
      }),
    });
    const exactCap = await runToolContract(wikipediaGetMostViewed, {
      date: '2026-12-26',
      limit: MOST_VIEWED_MAX_LIMIT,
    });
    expect(exactCap.structuredContent).not.toHaveProperty('notice');

    mockWikipediaService({
      getMostViewed: vi.fn().mockResolvedValue({
        ...baseResult,
        requestedLimit: 1500,
        appliedLimit: MOST_VIEWED_MAX_LIMIT,
      }),
    });
    const overCap = await runToolContract(wikipediaGetMostViewed, {
      date: '2026-12-26',
      limit: 1500,
    });
    const { notice } = withNotice.parse(overCap.structuredContent);
    expect(notice).toContain('1500');
    expect(notice).toContain('1000');
    expect(joinedText(overCap.content)).toContain(notice);
  });

  it('returns articles: [] with no nextOffset and an informative notice when offset >= total (and combines notices)', async () => {
    mockWikipediaService({
      getMostViewed: vi.fn().mockResolvedValue({
        ...baseResult,
        date: '2026-12-27',
        articles: [],
        total: 554,
        nextOffset: undefined,
        requestedLimit: 1200,
        appliedLimit: 1000,
        skippedDates: ['2026-12-28'],
      }),
    });

    const res = await runToolContract(wikipediaGetMostViewed, {
      limit: 1200,
      offset: 554,
    });

    expect(res.isError).toBeUndefined();
    expect(res.structuredContent).toMatchObject({
      articles: [],
      total: 554,
    });
    expect(res.structuredContent).not.toHaveProperty('nextOffset');
    const { notice } = withNotice.parse(res.structuredContent);
    expect(notice).toContain('2026-12-27');
    expect(notice).toContain('1200');
    expect(notice).toContain('554');
    expect(joinedText(res.content)).toContain(notice);

    // Also handle total: 0 cleanly without suggesting lowering offset below 0.
    mockWikipediaService({
      getMostViewed: vi.fn().mockResolvedValue({
        ...baseResult,
        articles: [],
        total: 0,
        nextOffset: undefined,
        requestedLimit: 25,
        appliedLimit: 25,
      }),
    });
    const empty = await runToolContract(wikipediaGetMostViewed, { date: '2026-12-26' });
    const { notice: emptyNotice } = withNotice.parse(empty.structuredContent);
    expect(emptyNotice).toMatch(/no ranked entries/i);
    expect(joinedText(empty.content)).toContain(emptyNotice);
  });

  it('round-trips markdown-active and UTF-8 titles byte-identically through CommonMark', async () => {
    const titles = [
      'A*B_C [link](x) <tag> &amp; #1 | ~tilde `code`',
      '- Leading dash',
      '1. Ordered marker',
      '.xxx',
      'Special:Search',
      'Liste der größten Auslegerbrücken',
      'メインページ',
    ];
    mockWikipediaService({
      getMostViewed: vi.fn().mockResolvedValue({
        ...baseResult,
        articles: titles.map((title, i) => ({ rank: i + 1, title, views: 1000 - i })),
        total: titles.length,
        nextOffset: undefined,
      }),
    });

    const res = await runToolContract(wikipediaGetMostViewed, { date: '2026-12-26' });
    expect(res.isError).toBeUndefined();

    const parsedLines = parseInlineText(joinedText(res.content)).flatMap((block) =>
      block.split('\n'),
    );
    expect(parsedLines[0]).toBe('Most-viewed articles for 2026-12-26');
    for (let i = 0; i < titles.length; i++) {
      expect(parsedLines).toContain(`#${i + 1} ${titles[i]} (${1000 - i} views)`);
    }
  });

  it('fails invalid_language for malformed or unknown edition without calling getMostViewed', async () => {
    const getMostViewedFn = vi.fn().mockResolvedValue(baseResult);
    mockWikipediaService({ getMostViewed: getMostViewedFn });

    for (const language of ['INVALID!!', 'zz']) {
      const res = await runToolContract(wikipediaGetMostViewed, { language });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'invalid_language',
            recovery: { hint: expect.stringMatching(/language/i) },
          },
        },
      });
      expect(joinedText(res.content)).toContain('invalid_language');
    }
    expect(getMostViewedFn).not.toHaveBeenCalled();
  });

  it('trims leading and trailing whitespace from explicit dates before calling getMostViewed', async () => {
    const getMostViewedFn = vi.fn().mockResolvedValue(baseResult);
    mockWikipediaService({ getMostViewed: getMostViewedFn });

    const res = await runToolContract(wikipediaGetMostViewed, { date: ' 2026-12-26 ' });
    expect(res.isError).toBeUndefined();
    expect(getMostViewedFn).toHaveBeenCalledWith(
      { date: '2026-12-26', language: 'en', access: 'all-access', limit: 25, offset: 0 },
      expect.anything(),
    );
  });

  it.each(['2026-02-30', '2015-06-30', '2015-06', '2026-12-30', '2027-01', '   '])(
    'fails invalid_date_range pre-fetch for %j without calling getMostViewed',
    async (date) => {
      const getMostViewedFn = vi.fn().mockResolvedValue(baseResult);
      mockWikipediaService({ getMostViewed: getMostViewedFn });

      const res = await runToolContract(wikipediaGetMostViewed, { date });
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
      expect(getMostViewedFn).not.toHaveBeenCalled();
    },
  );

  it('propagates service invalid_date_range (upstream 404 on incomplete month), pageviews_unavailable, and retryable ServiceUnavailable', async () => {
    mockWikipediaService({
      getMostViewed: vi.fn().mockRejectedValue(
        validationError('No most-viewed ranking is available for month "2026-12".', {
          reason: 'invalid_date_range',
          date: '2026-12',
        }),
      ),
    });
    const incomplete = await runToolContract(wikipediaGetMostViewed, { date: '2026-12' });
    expect(incomplete.isError).toBe(true);
    expect(incomplete.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'invalid_date_range',
          recovery: { hint: expect.stringMatching(/YYYY-MM-DD/) },
        },
      },
    });

    mockWikipediaService({
      getMostViewed: vi.fn().mockRejectedValue(
        invalidRequest('Most-viewed rankings are unavailable for WIKIPEDIA_BASE_URL.', {
          reason: 'pageviews_unavailable',
        }),
      ),
    });
    const unavailable = await runToolContract(wikipediaGetMostViewed, {});
    expect(unavailable.isError).toBe(true);
    expect(unavailable.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.InvalidRequest,
        data: {
          reason: 'pageviews_unavailable',
          recovery: { hint: expect.stringMatching(/WIKIPEDIA_BASE_URL/) },
        },
      },
    });
    expect(joinedText(unavailable.content)).toContain('WIKIPEDIA_BASE_URL');

    mockWikipediaService({
      getMostViewed: vi.fn().mockRejectedValue(
        serviceUnavailable('No rankings published for the last three UTC days.', {
          retryable: true,
          recovery: {
            hint: 'Retry later once daily Analytics data is published, or pass an explicit historical date (YYYY-MM-DD) or completed month (YYYY-MM).',
          },
        }),
      ),
    });
    const exhausted = await runToolContract(wikipediaGetMostViewed, {});
    expect(exhausted.isError).toBe(true);
    expect(exhausted.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { retryable: true },
      },
    });
    expect(joinedText(exhausted.content)).toContain('retryable');
  });

  it('settles as RequestCancelled when context signal is aborted', async () => {
    const controller = new AbortController();
    mockWikipediaService({
      getMostViewed: vi.fn().mockImplementation(async (_opts, ctx: { signal?: AbortSignal }) => {
        controller.abort();
        ctx.signal?.throwIfAborted();
        return baseResult;
      }),
    });

    const res = await runToolContract(
      wikipediaGetMostViewed,
      {},
      { context: { signal: controller.signal } },
    );
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
  });
});

describe('wikipedia_get_most_viewed host gating', () => {
  const disabledMeta = (entry: object | undefined): unknown =>
    entry ? Reflect.get(entry, '__mcpDisabled') : undefined;

  beforeEach(() => {
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('registers wikipedia_get_most_viewed enabled when WIKIPEDIA_BASE_URL is unset or a Wikimedia host', async () => {
    vi.stubEnv('WIKIPEDIA_BASE_URL', '');
    const defaultDefs = await import('@/mcp-server/tools/definitions/index.js');
    const entry = defaultDefs.allToolDefinitions.find(
      (t) => t.name === 'wikipedia_get_most_viewed',
    );
    expect(entry).toBeDefined();
    expect(disabledMeta(entry)).toBeUndefined();

    vi.resetModules();
    vi.stubEnv('WIKIPEDIA_BASE_URL', 'https://de.wikipedia.org');
    const wikiOverrideDefs = await import('@/mcp-server/tools/definitions/index.js');
    const overrideEntry = wikiOverrideDefs.allToolDefinitions.find(
      (t) => t.name === 'wikipedia_get_most_viewed',
    );
    expect(overrideEntry).toBeDefined();
    expect(disabledMeta(overrideEntry)).toBeUndefined();
  });

  it('wraps wikipedia_get_most_viewed with disabledTool() on non-Wikimedia WIKIPEDIA_BASE_URL without breaking startup on unrelated invalid env vars', async () => {
    vi.stubEnv('WIKIPEDIA_BASE_URL', 'https://wiki.internal.example');
    vi.stubEnv('WIKIPEDIA_ARTICLE_OVERFLOW_BYTES', 'notanumber');

    const defs = await import('@/mcp-server/tools/definitions/index.js');
    const entry = defs.allToolDefinitions.find((t) => t.name === 'wikipedia_get_most_viewed');
    expect(entry).toBeDefined();
    expect(disabledMeta(entry)).toMatchObject({
      reason: expect.stringMatching(/wikipedia\.org/i),
      hint: expect.stringMatching(/WIKIPEDIA_BASE_URL/),
    });
  });
});
