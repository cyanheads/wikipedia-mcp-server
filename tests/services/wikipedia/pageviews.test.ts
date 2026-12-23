/**
 * @fileoverview Tests for Wikipedia pageviews domain helpers and WikipediaService.getPageviews().
 * @module tests/services/wikipedia/pageviews.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
} from '@cyanheads/mcp-ts-core/testing';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  encodePageviewsArticle,
  findRecentMoveDate,
  isWikimediaWikipediaHost,
  normalizePageviewsItems,
  PAGEVIEW_ACCESS,
  PAGEVIEW_AGENTS,
  PAGEVIEW_EARLIEST_DATE,
  projectFromBaseUrl,
  validatePageviewDateRange,
} from '@/services/wikipedia/pageviews.js';
import {
  type EditionIndex,
  getWikipediaService,
  initWikipediaService,
  type WikipediaService,
} from '@/services/wikipedia/wikipedia-service.js';

const mockConfig = {} as AppConfig;
const TEST_USER_AGENT =
  'wikipedia-mcp-server/test (https://github.com/cyanheads/wikipedia-mcp-server)';

const TEST_EDITION_INDEX: EditionIndex = {
  hosts: {
    en: 'https://en.wikipedia.org',
    de: 'https://de.wikipedia.org',
    sr: 'https://sr.wikipedia.org',
    als: 'https://als.wikipedia.org',
    gsw: 'https://als.wikipedia.org',
    no: 'https://no.wikipedia.org',
    nb: 'https://no.wikipedia.org',
    'be-tarask': 'https://be-tarask.wikipedia.org',
    'be-x-old': 'https://be-tarask.wikipedia.org',
    simple: 'https://simple.wikipedia.org',
  },
  fetchedAt: '2026-07-29T00:00:00.000Z',
};

function initService(baseUrl?: string): WikipediaService {
  initWikipediaService(mockConfig, createInMemoryStorage(), TEST_USER_AGENT, baseUrl);
  const svc = getWikipediaService();
  vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue(TEST_EDITION_INDEX);
  return svc;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('isWikimediaWikipediaHost and projectFromBaseUrl', () => {
  it('treats unset or empty baseUrl as Wikimedia compose mode', () => {
    expect(isWikimediaWikipediaHost(undefined)).toBe(true);
    expect(isWikimediaWikipediaHost('')).toBe(true);
  });

  it.each([
    ['https://en.wikipedia.org', 'en.wikipedia'],
    ['https://simple.wikipedia.org', 'simple.wikipedia'],
    ['https://als.wikipedia.org', 'als.wikipedia'],
    ['https://no.wikipedia.org', 'no.wikipedia'],
    ['https://be-tarask.wikipedia.org', 'be-tarask.wikipedia'],
    ['https://de.wikipedia.org/', 'de.wikipedia'],
    ['https://EN.WIKIPEDIA.ORG', 'en.wikipedia'],
    ['https://en.m.wikipedia.org', 'en.wikipedia'],
    ['https://be-tarask.m.wikipedia.org', 'be-tarask.wikipedia'],
  ])('derives project from Wikimedia host %s → %s', (url, expected) => {
    expect(isWikimediaWikipediaHost(url)).toBe(true);
    expect(projectFromBaseUrl(url)).toBe(expected);
  });

  it.each([
    'https://www.wikipedia.org',
    'https://m.wikipedia.org',
    'https://wikipedia.org',
    'https://en.wiktionary.org',
    'https://wiki.internal.example',
    'https://en.wikipedia.org.evil.com',
    'https://foo.bar.wikipedia.org',
    'ftp://en.wikipedia.org',
    'not-a-url',
    '   ',
  ])('rejects non-Wikimedia or non-edition host %s', (url) => {
    expect(isWikimediaWikipediaHost(url)).toBe(false);
    expect(projectFromBaseUrl(url)).toBeUndefined();
  });
});

describe('validatePageviewDateRange', () => {
  it('accepts valid daily ranges including same-day, earliest date, and leap day', () => {
    expect(validatePageviewDateRange('2026-07-01', '2026-07-01', 'daily')).toEqual({
      ok: true,
      startCompact: '20260701',
      endCompact: '20260701',
      partialMonthlyEdges: false,
    });
    expect(validatePageviewDateRange(PAGEVIEW_EARLIEST_DATE, '2015-07-01', 'daily')).toEqual({
      ok: true,
      startCompact: '20150701',
      endCompact: '20150701',
      partialMonthlyEdges: false,
    });
    expect(validatePageviewDateRange('2024-02-29', '2024-03-01', 'daily')).toEqual({
      ok: true,
      startCompact: '20240229',
      endCompact: '20240301',
      partialMonthlyEdges: false,
    });
  });

  it.each([
    ['2026-02-30', '2026-03-01'],
    ['2026-02-29', '2026-03-01'],
    ['2026-04-31', '2026-05-01'],
    ['2026-13-01', '2026-12-31'],
    ['2026-00-10', '2026-01-10'],
    ['2026-7-1', '2026-07-31'],
    ['2026/07/01', '2026-07-31'],
    ['2026-07-01', 'not-a-date'],
    ['', '2026-07-31'],
  ])('rejects invalid calendar date (%s, %s)', (start, end) => {
    const res = validatePageviewDateRange(start, end, 'daily');
    expect(res.ok).toBe(false);
  });

  it('rejects start earlier than 2015-07-01', () => {
    const res = validatePageviewDateRange('2015-06-30', '2015-07-05', 'daily');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toContain('2015-07-01');
  });

  it('rejects inverted ranges where start > end', () => {
    const res = validatePageviewDateRange('2026-08-01', '2026-07-31', 'daily');
    expect(res.ok).toBe(false);
  });

  it('accepts exact full-month ranges with partialMonthlyEdges: false', () => {
    expect(validatePageviewDateRange('2026-07-01', '2026-07-31', 'monthly')).toEqual({
      ok: true,
      startCompact: '20260701',
      endCompact: '20260731',
      partialMonthlyEdges: false,
    });
    expect(validatePageviewDateRange('2024-02-01', '2024-02-29', 'monthly')).toEqual({
      ok: true,
      startCompact: '20240201',
      endCompact: '20240229',
      partialMonthlyEdges: false,
    });
    expect(validatePageviewDateRange('2026-02-01', '2026-02-28', 'monthly')).toEqual({
      ok: true,
      startCompact: '20260201',
      endCompact: '20260228',
      partialMonthlyEdges: false,
    });
    expect(validatePageviewDateRange('2026-07-01', '2026-08-31', 'monthly')).toEqual({
      ok: true,
      startCompact: '20260701',
      endCompact: '20260831',
      partialMonthlyEdges: false,
    });
  });

  it('accepts monthly ranges covering at least one full month and flags partialMonthlyEdges', () => {
    expect(validatePageviewDateRange('2026-07-15', '2026-08-31', 'monthly')).toEqual({
      ok: true,
      startCompact: '20260715',
      endCompact: '20260831',
      partialMonthlyEdges: true,
    });
    expect(validatePageviewDateRange('2026-07-01', '2026-08-15', 'monthly')).toEqual({
      ok: true,
      startCompact: '20260701',
      endCompact: '20260815',
      partialMonthlyEdges: true,
    });
    expect(validatePageviewDateRange('2026-07-15', '2026-09-15', 'monthly')).toEqual({
      ok: true,
      startCompact: '20260715',
      endCompact: '20260915',
      partialMonthlyEdges: true,
    });
  });

  it.each([
    ['2026-07-01', '2026-07-15'],
    ['2026-07-15', '2026-08-15'],
    ['2026-07-02', '2026-08-30'],
    ['2024-02-01', '2024-02-28'],
  ])('rejects monthly range (%s..%s) without a complete calendar month', (start, end) => {
    const res = validatePageviewDateRange(start, end, 'monthly');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.message).toMatch(/full calendar month|complete calendar month/i);
  });
});

describe('encodePageviewsArticle', () => {
  it.each([
    ['2026 FIFA World Cup final', '2026_FIFA_World_Cup_final'],
    ['AC/DC', 'AC%2FDC'],
    ['C++', 'C%2B%2B'],
    ['Café', 'Caf%C3%A9'],
    ['What?', 'What%3F'],
    ['Београд', '%D0%91%D0%B5%D0%BE%D0%B3%D1%80%D0%B0%D0%B4'],
  ])('encodes %s → %s', (title, expected) => {
    expect(encodePageviewsArticle(title)).toBe(expected);
  });
});

describe('normalizePageviewsItems', () => {
  it('maps timestamps, computes total, and selects earliest date on peak ties', () => {
    const normalized = normalizePageviewsItems([
      { timestamp: '2026070100', views: 100 },
      { timestamp: '2026070200', views: 250 },
      { timestamp: '2026070300', views: 250 },
      { timestamp: '2026070400', views: 50 },
    ]);
    expect(normalized).toEqual({
      items: [
        { date: '2026-07-01', views: 100 },
        { date: '2026-07-02', views: 250 },
        { date: '2026-07-03', views: 250 },
        { date: '2026-07-04', views: 50 },
      ],
      total: 650,
      peak: { date: '2026-07-02', views: 250 },
    });
  });

  it('preserves explicit zero-view rows verbatim', () => {
    const normalized = normalizePageviewsItems([
      { timestamp: '2026070100', views: 0 },
      { timestamp: '2026070200', views: 0 },
    ]);
    expect(normalized).toEqual({
      items: [
        { date: '2026-07-01', views: 0 },
        { date: '2026-07-02', views: 0 },
      ],
      total: 0,
      peak: { date: '2026-07-01', views: 0 },
    });
  });

  it('returns empty items, zero total, and omitted peak for []', () => {
    const normalized = normalizePageviewsItems([]);
    expect(normalized).toEqual({ items: [], total: 0, peak: undefined });
  });

  it('throws ServiceUnavailable on malformed timestamp or missing views rather than fabricating 0', () => {
    expect(() => normalizePageviewsItems([{ timestamp: 'bad', views: 10 }])).toThrowError(
      expect.objectContaining({ code: JsonRpcErrorCode.ServiceUnavailable }),
    );
    expect(() => normalizePageviewsItems([{ timestamp: '2026070100' }])).toThrowError(
      expect.objectContaining({ code: JsonRpcErrorCode.ServiceUnavailable }),
    );
    expect(() => normalizePageviewsItems([{ timestamp: '2026070100', views: 12.5 }])).toThrowError(
      expect.objectContaining({ code: JsonRpcErrorCode.ServiceUnavailable }),
    );
  });
});

describe('findRecentMoveDate', () => {
  it('returns the newest matching move date on or after start and ignores other targets or older moves', () => {
    expect(
      findRecentMoveDate(
        [
          // Suppressed or malformed entries without params or with impossible dates
          { logid: 1, timestamp: '2026-12-01T00:00:00Z' },
          {
            logid: 2,
            params: { target_title: 'Tobacco tax' },
            timestamp: '2026-02-30T00:00:00Z',
          },
          // Move to a different target
          {
            logid: 3,
            params: { target_title: 'Other title' },
            timestamp: '2026-11-25T10:00:00Z',
          },
          // Newest matching move
          {
            logid: 4,
            params: { target_title: 'Tobacco tax' },
            timestamp: '2026-11-19T21:05:21Z',
          },
          // Older matching move (should not win over newest-first match)
          {
            logid: 5,
            params: { target_title: 'Tobacco tax' },
            timestamp: '2026-09-10T01:00:00Z',
          },
        ],
        'Tobacco tax',
        '2026-09-01',
      ),
    ).toBe('2026-11-19');
  });

  it('includes moves on the exact start date and excludes moves strictly before start', () => {
    expect(
      findRecentMoveDate(
        [{ params: { target_title: 'Target' }, timestamp: '2026-09-01T00:00:00Z' }],
        'Target',
        '2026-09-01',
      ),
    ).toBe('2026-09-01');
    expect(
      findRecentMoveDate(
        [{ params: { target_title: 'Target' }, timestamp: '2026-08-31T23:59:59Z' }],
        'Target',
        '2026-09-01',
      ),
    ).toBeUndefined();
    expect(findRecentMoveDate([], 'Target', '2026-09-01')).toBeUndefined();
  });
});

describe('WikipediaService.getPageviews', () => {
  it('resolves redirects, sends User-Agent, and normalizes Analytics items', async () => {
    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php.*titles=USA/,
        respond: Response.json({
          query: {
            redirects: [{ from: 'USA', to: 'United States' }],
            pages: [{ pageid: 3434750, ns: 0, title: 'United States' }],
          },
        }),
      },
      {
        match: /en\.wikipedia\.org\/w\/api\.php.*list=logevents/,
        respond: Response.json({ batchcomplete: true, query: { logevents: [] } }),
      },
      {
        match:
          'https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/United_States/monthly/20260701/20260831',
        respond: Response.json({
          items: [
            { timestamp: '2026070100', views: 1275435 },
            { timestamp: '2026080100', views: 1081649 },
          ],
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const ctx = createMockContext();
    const result = await svc.getPageviews(
      {
        title: 'USA',
        language: 'en',
        start: '2026-07-01',
        end: '2026-08-31',
        granularity: 'monthly',
        access: 'all-access',
        agent: 'user',
      },
      ctx,
    );

    expect(result).toEqual({
      title: 'United States',
      redirectedFrom: 'USA',
      language: 'en',
      project: 'en.wikipedia',
      access: 'all-access',
      agent: 'user',
      granularity: 'monthly',
      start: '2026-07-01',
      end: '2026-08-31',
      total: 2357084,
      peak: { date: '2026-07-01', views: 1275435 },
      items: [
        { date: '2026-07-01', views: 1275435 },
        { date: '2026-08-01', views: 1081649 },
      ],
      noViews: false,
      partialMonthlyEdges: false,
    });
    expect(http.calls).toHaveLength(3);
    const analyticsCall = http.calls.find(
      (c) => new URL(c.request.url).hostname === 'wikimedia.org',
    );
    expect(analyticsCall?.request.headers.get('User-Agent')).toBe(TEST_USER_AGENT);
  });

  it.each([
    ['gsw', 'als.wikipedia', 'Schweiz'],
    ['nb', 'no.wikipedia', 'Norge'],
    ['be-x-old', 'be-tarask.wikipedia', 'Беларусь'],
    ['simple', 'simple.wikipedia', 'Python'],
  ])('maps edition alias %s to project %s', async (language, expectedProject, title) => {
    const http = createFetchMock([
      {
        match: /wikipedia\.org\/w\/api\.php/,
        respond: Response.json({
          query: { pages: [{ pageid: 1, ns: 0, title }] },
        }),
      },
      {
        match: new RegExp(
          `wikimedia\\.org/api/rest_v1/metrics/pageviews/per-article/${expectedProject.replace('.', '\\.')}/`,
        ),
        respond: Response.json({
          items: [{ timestamp: '2026070100', views: 42 }],
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const result = await svc.getPageviews(
      {
        title,
        language,
        start: '2026-07-01',
        end: '2026-07-01',
        granularity: 'daily',
        access: 'all-access',
        agent: 'user',
      },
      createMockContext(),
    );

    expect(result.project).toBe(expectedProject);
    expect(result.total).toBe(42);
  });

  it.each(['https://de.wikipedia.org', 'https://de.m.wikipedia.org'])(
    'derives project from Wikimedia WIKIPEDIA_BASE_URL override (%s)',
    async (baseUrl) => {
      const http = createFetchMock([
        {
          match: /de\.(?:m\.)?wikipedia\.org\/w\/api\.php/,
          respond: Response.json({ query: { pages: [{ pageid: 1, ns: 0, title: 'Berlin' }] } }),
        },
        {
          match:
            'https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/de.wikipedia/desktop/spider/Berlin/daily/20260701/20260701',
          respond: Response.json({ items: [{ timestamp: '2026070100', views: 9 }] }),
        },
      ]);
      http.install();
      onTestFinished(() => http.restore());

      const svc = initService(baseUrl);
      const result = await svc.getPageviews(
        {
          title: 'Berlin',
          language: 'en',
          start: '2026-07-01',
          end: '2026-07-01',
          granularity: 'daily',
          access: 'desktop',
          agent: 'spider',
        },
        createMockContext(),
      );
      expect(result.project).toBe('de.wikipedia');
      expect(result.total).toBe(9);
    },
  );

  it('accepts formatversion=2 explicit missing: false on Action query page entry', async () => {
    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php/,
        respond: Response.json({
          query: { pages: [{ pageid: 1, ns: 0, title: 'Cat', missing: false }] },
        }),
      },
      {
        match:
          'https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/Cat/daily/20260701/20260701',
        respond: Response.json({ items: [{ timestamp: '2026070100', views: 55 }] }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const result = await svc.getPageviews(
      {
        title: 'Cat',
        language: 'en',
        start: '2026-07-01',
        end: '2026-07-01',
        granularity: 'daily',
        access: 'all-access',
        agent: 'user',
      },
      createMockContext(),
    );
    expect(result.total).toBe(55);
  });

  it('encodes special characters in resolved title (AC/DC) and strips #fragment', async () => {
    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php/,
        respond: Response.json({
          query: {
            normalized: [{ from: 'AC/DC#History', to: 'AC/DC' }],
            pages: [{ pageid: 123, ns: 0, title: 'AC/DC' }],
          },
        }),
      },
      {
        match:
          'https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/mobile-web/automated/AC%2FDC/daily/20260701/20260701',
        respond: Response.json({ items: [{ timestamp: '2026070100', views: 100 }] }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const result = await svc.getPageviews(
      {
        title: 'AC/DC#History',
        language: 'en',
        start: '2026-07-01',
        end: '2026-07-01',
        granularity: 'daily',
        access: 'mobile-web',
        agent: 'automated',
      },
      createMockContext(),
    );
    expect(result.title).toBe('AC/DC');
    expect(result.redirectedFrom).toBeUndefined();
    expect(result.total).toBe(100);
  });

  it('routes every supported access and agent combination into the Analytics URL', async () => {
    for (const access of PAGEVIEW_ACCESS) {
      for (const agent of PAGEVIEW_AGENTS) {
        const http = createFetchMock([
          {
            match: /en\.wikipedia\.org\/w\/api\.php/,
            respond: Response.json({ query: { pages: [{ pageid: 1, ns: 0, title: 'Cat' }] } }),
          },
          {
            match: `https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/${access}/${agent}/Cat/daily/20260701/20260701`,
            respond: Response.json({ items: [{ timestamp: '2026070100', views: 5 }] }),
          },
        ]);
        http.install();
        try {
          const svc = initService();
          const res = await svc.getPageviews(
            {
              title: 'Cat',
              language: 'en',
              start: '2026-07-01',
              end: '2026-07-01',
              granularity: 'daily',
              access,
              agent,
            },
            createMockContext(),
          );
          expect(res.access).toBe(access);
          expect(res.agent).toBe(agent);
        } finally {
          http.restore();
        }
      }
    }
  });

  it('maps Analytics 404 on an existing article to empty items with noViews: true and no error log', async () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    onTestFinished(() => errorSpy.mockRestore());

    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php/,
        respond: Response.json({
          query: { pages: [{ pageid: 75845879, ns: 0, title: '2026 FIFA World Cup final' }] },
        }),
      },
      {
        match: /wikimedia\.org\/api\/rest_v1\/metrics\/pageviews\/per-article\//,
        respond: Response.json(
          {
            type: 'about:blank',
            title: 'Not Found',
            status: 404,
            detail: 'The date(s) you used are valid, but we either do not have data...',
          },
          { status: 404 },
        ),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const result = await svc.getPageviews(
      {
        title: '2026 FIFA World Cup final',
        language: 'en',
        start: '2015-07-01',
        end: '2015-07-03',
        granularity: 'daily',
        access: 'all-access',
        agent: 'user',
      },
      createMockContext(),
    );

    expect(result.items).toEqual([]);
    expect(result.total).toBe(0);
    expect(result.peak).toBeUndefined();
    expect(result.noViews).toBe(true);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('fails not_found for missing pages and fragment-only titles without hitting Analytics', async () => {
    const http = createFetchMock([
      {
        match: /titles=MissingPage/,
        respond: Response.json({
          query: { pages: [{ ns: 0, title: 'MissingPage', missing: true }] },
        }),
      },
      {
        match: /srwhat=nearmatch/,
        respond: Response.json({ batchcomplete: true, query: { search: [] } }),
      },
      {
        match: /titles=%23OnlyFragment/,
        respond: Response.json({
          query: { normalized: [{ from: '#OnlyFragment', to: '' }] },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    await expect(
      svc.getPageviews(
        {
          title: 'MissingPage',
          language: 'en',
          start: '2026-07-01',
          end: '2026-07-01',
          granularity: 'daily',
          access: 'all-access',
          agent: 'user',
        },
        createMockContext(),
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.NotFound });

    await expect(
      svc.getPageviews(
        {
          title: '#OnlyFragment',
          language: 'en',
          start: '2026-07-01',
          end: '2026-07-01',
          granularity: 'daily',
          access: 'all-access',
          agent: 'user',
        },
        createMockContext(),
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.NotFound });

    // MissingPage makes query + nearmatch (2); #OnlyFragment makes query only (1); 0 Analytics calls.
    expect(http.calls).toHaveLength(3);
    expect(http.calls.some((c) => new URL(c.request.url).hostname === 'wikimedia.org')).toBe(false);
  });

  it('fails invalid_title for Special: and interwiki titles without hitting Analytics', async () => {
    const http = createFetchMock([
      {
        match: /titles=Special%3ARecentChanges/,
        respond: Response.json({
          query: { pages: [{ ns: -1, title: 'Special:RecentChanges', special: true }] },
        }),
      },
      {
        match: /titles=wikt%3Acat/,
        respond: Response.json({
          query: { interwiki: [{ title: 'wikt:cat', iw: 'wikt' }] },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    for (const title of ['Special:RecentChanges', 'wikt:cat']) {
      await expect(
        svc.getPageviews(
          {
            title,
            language: 'en',
            start: '2026-07-01',
            end: '2026-07-01',
            granularity: 'daily',
            access: 'all-access',
            agent: 'user',
          },
          createMockContext(),
        ),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_title' },
      });
    }
    expect(http.calls).toHaveLength(2);
  });

  it('guards against non-Wikimedia WIKIPEDIA_BASE_URL without making any network request', async () => {
    const http = createFetchMock();
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService('https://wiki.internal.example');
    await expect(
      svc.getPageviews(
        {
          title: 'United States',
          language: 'en',
          start: '2026-07-01',
          end: '2026-07-01',
          granularity: 'daily',
          access: 'all-access',
          agent: 'user',
        },
        createMockContext(),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.InvalidRequest,
      data: { reason: 'pageviews_unavailable' },
    });
    expect(http.calls).toHaveLength(0);
  });

  it('rejects malformed Analytics 200 payload missing items array with ServiceUnavailable', async () => {
    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php/,
        respond: Response.json({ query: { pages: [{ pageid: 1, ns: 0, title: 'Cat' }] } }),
      },
      {
        match: /wikimedia\.org\/api\/rest_v1\/metrics\/pageviews\/per-article\//,
        respond: Response.json({ unexpected: true }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    await expect(
      svc.getPageviews(
        {
          title: 'Cat',
          language: 'en',
          start: '2026-07-01',
          end: '2026-07-01',
          granularity: 'daily',
          access: 'all-access',
          agent: 'user',
        },
        createMockContext(),
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
  });

  it('surfaces upstream 400 without retrying and retries transient 503', async () => {
    let analyticsCalls = 0;
    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php/,
        respond: Response.json({ query: { pages: [{ pageid: 1, ns: 0, title: 'Cat' }] } }),
      },
      {
        match: /Cat\/daily\/20260701\/20260701/,
        respond: () => {
          analyticsCalls += 1;
          return Response.json({ detail: 'bad request' }, { status: 400 });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    await expect(
      svc.getPageviews(
        {
          title: 'Cat',
          language: 'en',
          start: '2026-07-01',
          end: '2026-07-01',
          granularity: 'daily',
          access: 'all-access',
          agent: 'user',
        },
        createMockContext(),
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
    expect(analyticsCalls).toBe(1);

    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    let attempts = 0;
    const http503 = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php/,
        respond: Response.json({ query: { pages: [{ pageid: 1, ns: 0, title: 'Dog' }] } }),
      },
      {
        match: /Dog\/daily\/20260701\/20260701/,
        respond: () => {
          attempts += 1;
          if (attempts === 1) return Response.json({ title: 'Unavailable' }, { status: 503 });
          return Response.json({ items: [{ timestamp: '2026070100', views: 12 }] });
        },
      },
    ]);
    http.restore();
    http503.install();
    onTestFinished(() => http503.restore());

    const pending = svc.getPageviews(
      {
        title: 'Dog',
        language: 'en',
        start: '2026-07-01',
        end: '2026-07-01',
        granularity: 'daily',
        access: 'all-access',
        agent: 'user',
      },
      createMockContext(),
    );
    await vi.runAllTimersAsync();
    const recovered = await pending;
    expect(attempts).toBe(2);
    expect(recovered.total).toBe(12);
  });

  it('aborts promptly when ctx.signal fires during pre-flight and does not call Analytics', async () => {
    const controller = new AbortController();
    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php/,
        respond: (req) =>
          new Promise<Response>((_resolve, reject) => {
            req.signal.addEventListener('abort', () => {
              reject(req.signal.reason ?? new DOMException('Aborted', 'AbortError'));
            });
            controller.abort();
          }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    await expect(
      svc.getPageviews(
        {
          title: 'Cat',
          language: 'en',
          start: '2026-07-01',
          end: '2026-07-01',
          granularity: 'daily',
          access: 'all-access',
          agent: 'user',
        },
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toThrow();
    expect(http.calls).toHaveLength(1);
  });

  it('aborts promptly when ctx.signal fires during the Analytics fetch stage', async () => {
    const controller = new AbortController();
    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php/,
        respond: Response.json({ query: { pages: [{ pageid: 1, ns: 0, title: 'Cat' }] } }),
      },
      {
        match: /Cat\/daily\/20260701\/20260701/,
        respond: (req) =>
          new Promise<Response>((_resolve, reject) => {
            req.signal.addEventListener('abort', () => {
              reject(req.signal.reason ?? new DOMException('Aborted', 'AbortError'));
            });
            controller.abort(new DOMException('Caller cancelled analytics', 'AbortError'));
          }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    await expect(
      svc.getPageviews(
        {
          title: 'Cat',
          language: 'en',
          start: '2026-07-01',
          end: '2026-07-01',
          granularity: 'daily',
          access: 'all-access',
          agent: 'user',
        },
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toThrow(/Caller cancelled analytics|Aborted/i);
    expect(http.calls).toHaveLength(2);
  });

  it('makes no move-log request for a direct canonical title with no redirect', async () => {
    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php/,
        respond: Response.json({
          batchcomplete: true,
          query: { pages: [{ pageid: 81878953, ns: 0, title: 'Tobacco tax' }] },
        }),
      },
      {
        match:
          'https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/Tobacco_tax/monthly/20260901/20261130',
        respond: Response.json({
          items: [
            { timestamp: '2026090100', views: 28 },
            { timestamp: '2026100100', views: 30 },
            { timestamp: '2026110100', views: 144 },
          ],
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const result = await svc.getPageviews(
      {
        title: 'Tobacco tax',
        language: 'en',
        start: '2026-09-01',
        end: '2026-11-30',
        granularity: 'monthly',
        access: 'all-access',
        agent: 'user',
      },
      createMockContext(),
    );

    expect(result.title).toBe('Tobacco tax');
    expect(result.redirectedFrom).toBeUndefined();
    expect(result.total).toBe(202);
    expect(http.calls).toHaveLength(2);
    expect(http.calls.some((c) => c.request.url.includes('list=logevents'))).toBe(false);
  });

  it('detects a recent page move on a followed redirect and runs the move-log lookup concurrently with Analytics', async () => {
    let releaseAnalytics!: (res: Response) => void;
    let moveLogStartedWhileAnalyticsPending = false;
    let analyticsPending = false;

    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php.*titles=Tobacco/,
        respond: Response.json({
          batchcomplete: true,
          query: {
            redirects: [{ from: 'Tobacco taxation', to: 'Tobacco tax' }],
            pages: [{ pageid: 81878953, ns: 0, title: 'Tobacco tax' }],
          },
        }),
      },
      {
        match:
          'https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/Tobacco_tax/monthly/20260901/20261130',
        respond: () => {
          analyticsPending = true;
          return new Promise<Response>((resolve) => {
            releaseAnalytics = (res) => {
              analyticsPending = false;
              resolve(res);
            };
          });
        },
      },
      {
        match: /en\.wikipedia\.org\/w\/api\.php.*list=logevents/,
        respond: (req) => {
          moveLogStartedWhileAnalyticsPending = analyticsPending;
          const p = new URL(req.url).searchParams;
          expect(p.get('letype')).toBe('move');
          expect(p.get('letitle')).toBe('Tobacco taxation');
          expect(p.get('leend')).toBe('2026-09-01T00:00:00Z');
          expect(p.get('lelimit')).toBe('50');
          // Release Analytics only after move-log starts so concurrency is proven.
          releaseAnalytics(
            Response.json({
              items: [
                { timestamp: '2026090100', views: 28 },
                { timestamp: '2026100100', views: 30 },
                { timestamp: '2026110100', views: 144 },
              ],
            }),
          );
          return Response.json({
            batchcomplete: true,
            query: {
              logevents: [
                {
                  logid: 187990796,
                  ns: 0,
                  title: 'Tobacco taxation',
                  pageid: 18993449,
                  logpage: 81878953,
                  revid: 1386666849,
                  params: {
                    target_ns: 0,
                    target_title: 'Tobacco tax',
                    suppressredirect: true,
                  },
                  type: 'move',
                  action: 'move',
                  user: 'Squawk7700',
                  timestamp: '2026-11-19T21:05:21Z',
                },
              ],
            },
          });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const result = await svc.getPageviews(
      {
        title: 'Tobacco taxation',
        language: 'en',
        start: '2026-09-01',
        end: '2026-11-30',
        granularity: 'monthly',
        access: 'all-access',
        agent: 'user',
      },
      createMockContext(),
    );

    expect(moveLogStartedWhileAnalyticsPending).toBe(true);
    expect(result.title).toBe('Tobacco tax');
    expect(result.redirectedFrom).toBe('Tobacco taxation');
    expect(result.total).toBe(202);
    expect((result as { movedOn?: string }).movedOn).toBe('2026-11-19');
    expect(http.calls).toHaveLength(3);
  });

  it('queries Analytics under the literal normalized title when followRedirects is false without calling logevents', async () => {
    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php/,
        respond: (req) => {
          const p = new URL(req.url).searchParams;
          expect(p.has('redirects')).toBe(false);
          expect(p.get('converttitles')).toBe('true');
          return Response.json({
            batchcomplete: true,
            query: {
              normalized: [{ from: 'tobacco_taxation#History', to: 'Tobacco taxation' }],
              pages: [{ pageid: 18993449, ns: 0, title: 'Tobacco taxation' }],
            },
          });
        },
      },
      {
        match:
          'https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/Tobacco_taxation/monthly/20260901/20261130',
        respond: Response.json({
          items: [
            { timestamp: '2026090100', views: 447 },
            { timestamp: '2026100100', views: 416 },
            { timestamp: '2026110100', views: 350 },
          ],
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const result = await svc.getPageviews(
      {
        title: 'tobacco_taxation#History',
        language: 'en',
        start: '2026-09-01',
        end: '2026-11-30',
        granularity: 'monthly',
        access: 'all-access',
        agent: 'user',
        ...({ followRedirects: false } as object),
      },
      createMockContext(),
    );

    expect(result.title).toBe('Tobacco taxation');
    expect(result.redirectedFrom).toBeUndefined();
    expect(result.total).toBe(1213);
    expect(result.items).toEqual([
      { date: '2026-09-01', views: 447 },
      { date: '2026-10-01', views: 416 },
      { date: '2026-11-01', views: 350 },
    ]);
    expect(result.titleMissing).toBeUndefined();
    expect(http.calls).toHaveLength(2);
  });

  it('applies script conversion under followRedirects: false without following redirects', async () => {
    const http = createFetchMock([
      {
        match: /zh\.wikipedia\.org\/w\/api\.php/,
        respond: (req) => {
          const p = new URL(req.url).searchParams;
          expect(p.has('redirects')).toBe(false);
          expect(p.get('converttitles')).toBe('true');
          return Response.json({
            batchcomplete: true,
            query: {
              converted: [{ from: '電磁感應', to: '电磁感应' }],
              pages: [{ pageid: 173918, ns: 0, title: '电磁感应' }],
            },
          });
        },
      },
      {
        match:
          'https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/zh.wikipedia/all-access/user/%E7%94%B5%E7%A3%81%E6%84%9F%E5%BA%94/daily/20261001/20261002',
        respond: Response.json({
          items: [{ timestamp: '2026100100', views: 120 }],
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue({
      hosts: { ...TEST_EDITION_INDEX.hosts, zh: 'https://zh.wikipedia.org' },
      fetchedAt: '2026-12-22T00:00:00.000Z',
    });

    const result = await svc.getPageviews(
      {
        title: '電磁感應',
        language: 'zh',
        start: '2026-10-01',
        end: '2026-10-02',
        granularity: 'daily',
        access: 'all-access',
        agent: 'user',
        followRedirects: false,
      },
      createMockContext(),
    );

    expect(result.title).toBe('电磁感应');
    expect(result.redirectedFrom).toBeUndefined();
    expect(result.total).toBe(120);
    expect(result.titleMissing).toBeUndefined();
    expect(http.calls).toHaveLength(2);
  });

  it('queries Analytics and flags titleMissing when followRedirects is false and page.missing is true (with counts or 404)', async () => {
    const http = createFetchMock([
      {
        match: /titles=Template%3ASandbox/,
        respond: Response.json({
          batchcomplete: true,
          query: {
            pages: [
              {
                ns: 10,
                title: 'Template:Sandbox/Cmonzonc/Census maps/interaction.css',
                missing: true,
              },
            ],
          },
        }),
      },
      {
        match:
          'https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article/en.wikipedia/all-access/user/Template%3ASandbox%2FCmonzonc%2FCensus_maps%2Finteraction.css/daily/20261101/20261102',
        respond: Response.json({
          items: [{ timestamp: '2026110100', views: 7 }],
        }),
      },
      {
        match: /titles=NeverExistedXYZ/,
        respond: Response.json({
          batchcomplete: true,
          query: { pages: [{ ns: 0, title: 'NeverExistedXYZ', missing: true }] },
        }),
      },
      {
        match: /NeverExistedXYZ\/daily\/20261101\/20261102/,
        respond: Response.json(
          {
            type: 'https://mediawiki.org/wiki/HyperSwitch/errors/not_found',
            title: 'Not found.',
            status: 404,
            detail: 'The date(s) you used are valid, but we either do not have data...',
          },
          { status: 404 },
        ),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const withViews = await svc.getPageviews(
      {
        title: 'Template:Sandbox/Cmonzonc/Census maps/interaction.css',
        language: 'en',
        start: '2026-11-01',
        end: '2026-11-02',
        granularity: 'daily',
        access: 'all-access',
        agent: 'user',
        followRedirects: false,
      },
      createMockContext(),
    );
    expect(withViews.title).toBe('Template:Sandbox/Cmonzonc/Census maps/interaction.css');
    expect(withViews.total).toBe(7);
    expect(withViews.noViews).toBe(false);
    expect(withViews.titleMissing).toBe(true);

    const noViews = await svc.getPageviews(
      {
        title: 'NeverExistedXYZ',
        language: 'en',
        start: '2026-11-01',
        end: '2026-11-02',
        granularity: 'daily',
        access: 'all-access',
        agent: 'user',
        followRedirects: false,
      },
      createMockContext(),
    );
    expect(noViews.title).toBe('NeverExistedXYZ');
    expect(noViews.total).toBe(0);
    expect(noViews.items).toEqual([]);
    expect(noViews.noViews).toBe(true);
    expect(noViews.titleMissing).toBe(true);
    expect(http.calls).toHaveLength(4);
  });

  it('rejects blank, unnameable, fragment-only, and missing-page-entry responses under followRedirects: false without hitting Analytics', async () => {
    const http = createFetchMock([
      {
        match: /titles=%23OnlyFragment/,
        respond: Response.json({ query: { normalized: [{ from: '#OnlyFragment', to: '' }] } }),
      },
      {
        match: /titles=EmptyPages/,
        respond: Response.json({ query: { pages: [] } }),
      },
      {
        match: /titles=Special%3ARecentChanges/,
        respond: Response.json({
          query: { pages: [{ ns: -1, title: 'Special:RecentChanges', special: true }] },
        }),
      },
      {
        match: /titles=wikt%3Acat/,
        respond: Response.json({ query: { interwiki: [{ title: 'wikt:cat', iw: 'wikt' }] } }),
      },
      {
        match: /titles=Talk%3A/,
        respond: Response.json({
          query: { pages: [{ title: 'Talk:', invalid: true, invalidreason: 'Empty title' }] },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const base = {
      language: 'en',
      start: '2026-07-01',
      end: '2026-07-01',
      granularity: 'daily' as const,
      access: 'all-access' as const,
      agent: 'user' as const,
      followRedirects: false,
    };

    await expect(
      svc.getPageviews({ ...base, title: '   ' }, createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
    });
    await expect(
      svc.getPageviews({ ...base, title: 'A<B' }, createMockContext()),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_title' },
    });

    for (const title of ['#OnlyFragment', 'EmptyPages']) {
      await expect(svc.getPageviews({ ...base, title }, createMockContext())).rejects.toMatchObject(
        { code: JsonRpcErrorCode.NotFound },
      );
    }
    for (const title of ['Special:RecentChanges', 'wikt:cat', 'Talk:']) {
      await expect(svc.getPageviews({ ...base, title }, createMockContext())).rejects.toMatchObject(
        {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_title' },
        },
      );
    }
    // Only the 5 network-checked titles made Action API calls; Analytics was never called.
    expect(http.calls).toHaveLength(5);
    expect(http.calls.some((c) => new URL(c.request.url).hostname === 'wikimedia.org')).toBe(false);
  });

  it('reports movedOn even when end precedes the move date and Analytics returns 404 for the target title', async () => {
    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php.*titles=Tobacco/,
        respond: Response.json({
          batchcomplete: true,
          query: {
            redirects: [{ from: 'Tobacco taxation', to: 'Tobacco tax' }],
            pages: [{ pageid: 81878953, ns: 0, title: 'Tobacco tax' }],
          },
        }),
      },
      {
        match: /Tobacco_tax\/monthly\/20260901\/20261031/,
        respond: Response.json({ title: 'Not Found', status: 404 }, { status: 404 }),
      },
      {
        match: /en\.wikipedia\.org\/w\/api\.php.*list=logevents/,
        respond: Response.json({
          batchcomplete: true,
          query: {
            logevents: [
              {
                logid: 187990796,
                title: 'Tobacco taxation',
                params: { target_title: 'Tobacco tax' },
                timestamp: '2026-11-19T21:05:21Z',
              },
            ],
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const result = await svc.getPageviews(
      {
        title: 'Tobacco taxation',
        language: 'en',
        start: '2026-09-01',
        end: '2026-10-31',
        granularity: 'monthly',
        access: 'all-access',
        agent: 'user',
      },
      createMockContext(),
    );

    expect(result.noViews).toBe(true);
    expect(result.total).toBe(0);
    expect(result.items).toEqual([]);
    expect(result.redirectedFrom).toBe('Tobacco taxation');
    expect(result.movedOn).toBe('2026-11-19');
  });

  it('omits movedOn when moves are before start or target a different page', async () => {
    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php.*titles=Tobacco/,
        respond: Response.json({
          batchcomplete: true,
          query: {
            redirects: [{ from: 'Tobacco taxation', to: 'Tobacco tax' }],
            pages: [{ pageid: 81878953, ns: 0, title: 'Tobacco tax' }],
          },
        }),
      },
      {
        match: /Tobacco_tax\/daily\/20261201\/20261205/,
        respond: Response.json({ items: [{ timestamp: '2026120100', views: 50 }] }),
      },
      {
        match: /en\.wikipedia\.org\/w\/api\.php.*list=logevents/,
        respond: Response.json({
          batchcomplete: true,
          query: {
            logevents: [
              {
                params: { target_title: 'Unrelated page' },
                timestamp: '2026-12-02T00:00:00Z',
              },
              {
                params: { target_title: 'Tobacco tax' },
                timestamp: '2026-11-19T21:05:21Z',
              },
            ],
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const result = await svc.getPageviews(
      {
        title: 'Tobacco taxation',
        language: 'en',
        start: '2026-12-01',
        end: '2026-12-05',
        granularity: 'daily',
        access: 'all-access',
        agent: 'user',
      },
      createMockContext(),
    );

    expect(result.total).toBe(50);
    expect(result.redirectedFrom).toBe('Tobacco taxation');
    expect(result.movedOn).toBeUndefined();
  });

  it.each([
    ['HTTP 500', () => Response.json({ error: 'server' }, { status: 500 })],
    ['HTTP 429', () => Response.json({ error: 'rate' }, { status: 429 })],
    ['API error envelope', () => Response.json({ error: { code: 'badtitle', info: 'Bad title' } })],
    ['malformed empty object', () => Response.json({})],
    ['malformed non-array logevents', () => Response.json({ query: { logevents: 'bad' } })],
  ] as const)(
    'degrades move-log lookup cleanly without retrying on %s',
    async (_label, respondLog) => {
      const warnSpy = vi.spyOn(logger, 'warning').mockImplementation(() => undefined);
      onTestFinished(() => warnSpy.mockRestore());

      let moveCalls = 0;
      const http = createFetchMock([
        {
          match: /en\.wikipedia\.org\/w\/api\.php.*titles=Tobacco/,
          respond: Response.json({
            query: {
              redirects: [{ from: 'Tobacco taxation', to: 'Tobacco tax' }],
              pages: [{ pageid: 81878953, ns: 0, title: 'Tobacco tax' }],
            },
          }),
        },
        {
          match: /Tobacco_tax\/daily\/20261101\/20261102/,
          respond: Response.json({ items: [{ timestamp: '2026110100', views: 19 }] }),
        },
        {
          match: /en\.wikipedia\.org\/w\/api\.php.*list=logevents/,
          respond: () => {
            moveCalls += 1;
            return respondLog();
          },
        },
      ]);
      http.install();
      onTestFinished(() => http.restore());

      const svc = initService();
      const result = await svc.getPageviews(
        {
          title: 'Tobacco taxation',
          language: 'en',
          start: '2026-11-01',
          end: '2026-11-02',
          granularity: 'daily',
          access: 'all-access',
          agent: 'user',
        },
        createMockContext(),
      );

      expect(moveCalls).toBe(1);
      expect(result.total).toBe(19);
      expect(result.movedOn).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    },
  );

  it('bounds the move-log lookup to 5 s (no retries) and degrades cleanly on timeout', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const warnSpy = vi.spyOn(logger, 'warning').mockImplementation(() => undefined);
    onTestFinished(() => warnSpy.mockRestore());

    let moveSignal: AbortSignal | undefined;
    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php.*titles=Tobacco/,
        respond: Response.json({
          query: {
            redirects: [{ from: 'Tobacco taxation', to: 'Tobacco tax' }],
            pages: [{ pageid: 81878953, ns: 0, title: 'Tobacco tax' }],
          },
        }),
      },
      {
        match: /Tobacco_tax\/daily\/20261101\/20261102/,
        respond: Response.json({ items: [{ timestamp: '2026110100', views: 19 }] }),
      },
      {
        match: /en\.wikipedia\.org\/w\/api\.php.*list=logevents/,
        respond: (req) => {
          moveSignal = req.signal;
          return new Promise<Response>((_resolve, reject) => {
            req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
          });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const startedAt = Date.now();
    const pending = svc.getPageviews(
      {
        title: 'Tobacco taxation',
        language: 'en',
        start: '2026-11-01',
        end: '2026-11-02',
        granularity: 'daily',
        access: 'all-access',
        agent: 'user',
      },
      createMockContext(),
    );
    await vi.runAllTimersAsync();
    const result = await pending;

    expect(Date.now() - startedAt).toBe(5_000);
    expect(moveSignal?.aborted).toBe(true);
    expect(result.total).toBe(19);
    expect(result.movedOn).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('aborts an in-flight move-log lookup when Analytics fails and propagates caller cancellation during move-log', async () => {
    let moveSignal: AbortSignal | undefined;
    const httpFail = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php.*titles=Tobacco/,
        respond: Response.json({
          query: {
            redirects: [{ from: 'Tobacco taxation', to: 'Tobacco tax' }],
            pages: [{ pageid: 81878953, ns: 0, title: 'Tobacco tax' }],
          },
        }),
      },
      {
        match: /Tobacco_tax\/daily\/20261101\/20261102/,
        respond: Response.json({ detail: 'bad request' }, { status: 400 }),
      },
      {
        match: /en\.wikipedia\.org\/w\/api\.php.*list=logevents/,
        respond: (req) => {
          moveSignal = req.signal;
          return new Promise<Response>((_resolve, reject) => {
            req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
          });
        },
      },
    ]);
    httpFail.install();
    onTestFinished(() => httpFail.restore());

    const svc = initService();
    await expect(
      svc.getPageviews(
        {
          title: 'Tobacco taxation',
          language: 'en',
          start: '2026-11-01',
          end: '2026-11-02',
          granularity: 'daily',
          access: 'all-access',
          agent: 'user',
        },
        createMockContext(),
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.InvalidParams });
    expect(moveSignal?.aborted).toBe(true);
    httpFail.restore();

    const controller = new AbortController();
    const httpAbort = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php.*titles=Tobacco/,
        respond: Response.json({
          query: {
            redirects: [{ from: 'Tobacco taxation', to: 'Tobacco tax' }],
            pages: [{ pageid: 81878953, ns: 0, title: 'Tobacco tax' }],
          },
        }),
      },
      {
        match: /Tobacco_tax\/daily\/20261101\/20261102/,
        respond: Response.json({ items: [{ timestamp: '2026110100', views: 19 }] }),
      },
      {
        match: /en\.wikipedia\.org\/w\/api\.php.*list=logevents/,
        respond: (req) =>
          new Promise<Response>((_resolve, reject) => {
            req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
            controller.abort(new DOMException('Caller cancelled move log', 'AbortError'));
          }),
      },
    ]);
    httpAbort.install();
    onTestFinished(() => httpAbort.restore());

    await expect(
      svc.getPageviews(
        {
          title: 'Tobacco taxation',
          language: 'en',
          start: '2026-11-01',
          end: '2026-11-02',
          granularity: 'daily',
          access: 'all-access',
          agent: 'user',
        },
        createMockContext({ signal: controller.signal }),
      ),
    ).rejects.toThrow(/Caller cancelled move log|Aborted/i);
  });
});
