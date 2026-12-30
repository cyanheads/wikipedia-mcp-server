/**
 * @fileoverview Tests for Wikipedia revisions domain helpers and WikipediaService.getRevisions().
 * @module tests/services/wikipedia/revisions.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
} from '@cyanheads/mcp-ts-core/testing';
import { encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  accumulateRevisionCounts,
  decodeRevisionsCountCursor,
  decodeRevisionsCursor,
  encodeRevisionsCountCursor,
  encodeRevisionsCursor,
  mapCountRevisionBounds,
  mapRevisionBounds,
  normalizeRevisionEntries,
  parseRevisionDateRange,
  periodResumeBoundary,
  REVISION_COUNT_MAX_REQUESTS,
  revisionPeriodKey,
} from '@/services/wikipedia/revisions.js';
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
    fr: 'https://fr.wikipedia.org',
    de: 'https://de.wikipedia.org',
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

describe('parseRevisionDateRange', () => {
  it('keeps exact seconds with zero fractions and floors the inclusive upper bound', () => {
    expect(parseRevisionDateRange('2026-07-01T04:31:55.000Z', '2026-07-01T04:31:55.987Z')).toEqual({
      ok: true,
      start: '2026-07-01T04:31:55Z',
      end: '2026-07-01T04:31:55Z',
    });
  });

  it.each([
    ['2026-07-01', '2026-07-01T00:00:00Z'],
    ['2024-02-29', '2024-02-29T00:00:00Z'],
    ['2026-07-01T04:31:55Z', '2026-07-01T04:31:55Z'],
    ['2026-07-01T04:31:55.987Z', '2026-07-01T04:31:56Z'],
    ['2026-07-01T01:30:00+02:00', '2026-06-30T23:30:00Z'],
    ['2026-07-01T12:00:00+0000', '2026-07-01T12:00:00Z'],
    ['0050-01-01T00:00:00Z', '0050-01-01T00:00:00Z'],
    ['0000-02-29', '0000-02-29T00:00:00Z'],
    ['2024-02-29T23:59:59.1Z', '2024-03-01T00:00:00Z'],
  ])('normalizes the inclusive start %s to %s', (value, start) => {
    expect(parseRevisionDateRange(value, undefined)).toEqual({ ok: true, start });
  });

  it('includes the last fractional instant of a bare end date before rounding', () => {
    const start = '2019-06-17T01:59:59.999999999+0200';
    expect(parseRevisionDateRange(start, '2019-06-16')).toEqual({
      ok: true,
      empty: true,
      start: '2019-06-17T00:00:00Z',
      end: '2019-06-16T23:59:59Z',
    });
    expect(parseRevisionDateRange(start, '2019-06-16T23:59:59Z').ok).toBe(false);
    expect(parseRevisionDateRange('2019-06-17T00:00:00Z', '2019-06-16').ok).toBe(false);
  });

  it.each([
    ['2026-07-01', '2026-07-01T23:59:59Z'],
    ['2026-07-01t04:31:55z', '2026-07-01T04:31:55Z'],
    ['2026-07-01T22:00:00-05:00', '2026-07-02T03:00:00Z'],
  ])('normalizes the inclusive end %s to %s', (value, end) => {
    expect(parseRevisionDateRange(undefined, value)).toEqual({ ok: true, end });
  });

  it.each([
    '2026-02-30',
    '2026-02-29',
    '2026-04-31',
    '2026-13-01',
    '2026-00-10',
    '2026-7-1',
    '2026/07/01',
    '2026-07-01T24:00:00Z',
    '2026-07-01T12:60:00Z',
    '2026-07-01T12:00:60Z',
    '2026-07-01T12:00:00',
    '2026-07-01 12:00:00Z',
    '2026-07-01T12:00:00+25:00',
    '2026-07-01T12:00:00+01:60',
    'not-a-date',
    '   ',
    '2026-07-01'.repeat(20),
  ])('rejects malformed or impossible date/timestamp "%s"', (bad) => {
    expect(parseRevisionDateRange(bad, undefined).ok).toBe(false);
    expect(parseRevisionDateRange(undefined, bad).ok).toBe(false);
  });

  it('compares all nine fractional digits across offsets before rounding inward', () => {
    expect(
      parseRevisionDateRange(
        '2027-01-01T00:59:59.000000002+0100',
        '2026-12-31T23:59:59.000000001Z',
      ),
    ).toMatchObject({ ok: false });
    expect(
      parseRevisionDateRange('2027-01-01T00:59:59.0001+01:00', '2026-12-31T23:59:59.000100000Z'),
    ).toEqual({
      ok: true,
      start: '2027-01-01T00:00:00Z',
      end: '2026-12-31T23:59:59Z',
      empty: true,
    });
    expect(parseRevisionDateRange('9999-12-31T23:59:59.1Z', undefined).ok).toBe(false);
  });

  it('validates single-day, open-ended, omitted, and inverted date ranges', () => {
    expect(parseRevisionDateRange(undefined, undefined)).toEqual({ ok: true });
    expect(parseRevisionDateRange('', '')).toEqual({ ok: true });
    expect(parseRevisionDateRange('2026-07-01', '2026-07-01')).toEqual({
      ok: true,
      start: '2026-07-01T00:00:00Z',
      end: '2026-07-01T23:59:59Z',
    });
    expect(parseRevisionDateRange('2026-07-01T04:31:55Z', '2026-07-01T04:31:55Z')).toEqual({
      ok: true,
      start: '2026-07-01T04:31:55Z',
      end: '2026-07-01T04:31:55Z',
    });
    expect(parseRevisionDateRange('2026-07-01', undefined)).toEqual({
      ok: true,
      start: '2026-07-01T00:00:00Z',
    });
    expect(parseRevisionDateRange(undefined, '2026-08-31')).toEqual({
      ok: true,
      end: '2026-08-31T23:59:59Z',
    });

    const invertedDate = parseRevisionDateRange('2026-08-01', '2026-07-31');
    expect(invertedDate.ok).toBe(false);

    const invertedOffset = parseRevisionDateRange(
      '2026-07-01T12:00:00Z',
      '2026-07-01T13:00:00+02:00',
    );
    expect(invertedOffset.ok).toBe(false);
  });
});

describe('mapRevisionBounds', () => {
  it('maps older to rvstart=end, rvend=start and newer to rvstart=start, rvend=end', () => {
    expect(mapRevisionBounds('older', '2026-07-01T00:00:00Z', '2026-08-31T23:59:59Z')).toEqual({
      rvstart: '2026-08-31T23:59:59Z',
      rvend: '2026-07-01T00:00:00Z',
    });
    expect(mapRevisionBounds('newer', '2026-07-01T00:00:00Z', '2026-08-31T23:59:59Z')).toEqual({
      rvstart: '2026-07-01T00:00:00Z',
      rvend: '2026-08-31T23:59:59Z',
    });
    expect(mapRevisionBounds('older', '2026-07-01T00:00:00Z', undefined)).toEqual({
      rvend: '2026-07-01T00:00:00Z',
    });
    expect(mapRevisionBounds('newer', undefined, '2026-08-31T23:59:59Z')).toEqual({
      rvend: '2026-08-31T23:59:59Z',
    });
    expect(mapRevisionBounds('older', undefined, undefined)).toEqual({});
  });
});

describe('revisions cursor encode/decode', () => {
  const ctx = createMockContext();

  it('round-trips a bound cursor and accepts both input title and resolved canonical title', () => {
    const token = encodeRevisionsCursor({
      title: 'USA',
      resolvedTitle: 'United States',
      language: 'en',
      direction: 'newer',
      start: '2026-07-01T00:00:00Z',
      end: '2026-08-31T23:59:59Z',
      rvcontinue: '20260704014424|1362457779',
    });

    expect(
      decodeRevisionsCursor(
        token,
        {
          title: 'USA',
          language: 'en',
          direction: 'newer',
          start: '2026-07-01T00:00:00Z',
          end: '2026-08-31T23:59:59Z',
        },
        ctx,
      ),
    ).toBe('20260704014424|1362457779');

    expect(
      decodeRevisionsCursor(
        token,
        {
          title: 'United States',
          language: 'EN',
          direction: 'newer',
          start: '2026-07-01T00:00:00Z',
          end: '2026-08-31T23:59:59Z',
        },
        ctx,
      ),
    ).toBe('20260704014424|1362457779');
  });

  it('rejects malformed tokens, wrong cursor kind, and any bound parameter mismatch', () => {
    const token = encodeRevisionsCursor({
      title: 'Great Seattle Fire',
      language: 'en',
      direction: 'older',
      start: '2026-07-01T00:00:00Z',
      end: '2026-07-01T23:59:59Z',
      rvcontinue: '20260701043155|1361971405',
    });

    const baseBinding = {
      title: 'Great Seattle Fire',
      language: 'en',
      direction: 'older' as const,
      start: '2026-07-01T00:00:00Z',
      end: '2026-07-01T23:59:59Z',
    };

    const foreignToken = encodeCursor({ kind: 'wikipedia_references_v1', offset: 25, limit: 25 });
    for (const bad of ['not-valid-base64!!!', foreignToken]) {
      expect(() => decodeRevisionsCursor(bad, baseBinding, ctx)).toThrowError(
        expect.objectContaining({
          code: JsonRpcErrorCode.ValidationError,
          data: expect.objectContaining({ reason: 'invalid_cursor' }),
        }),
      );
    }

    const mismatches = [
      { ...baseBinding, title: 'Seattle' },
      { ...baseBinding, language: 'fr' },
      { ...baseBinding, direction: 'newer' as const },
      { ...baseBinding, start: '2026-07-02T00:00:00Z' },
      { ...baseBinding, start: undefined },
      { ...baseBinding, end: '2026-07-02T23:59:59Z' },
      { ...baseBinding, end: undefined },
    ];
    for (const binding of mismatches) {
      expect(() => decodeRevisionsCursor(token, binding, ctx)).toThrowError(
        expect.objectContaining({
          code: JsonRpcErrorCode.ValidationError,
          data: expect.objectContaining({ reason: 'invalid_cursor' }),
        }),
      );
    }
  });
});

describe('normalizeRevisionEntries', () => {
  it('maps normal, initial (parentid: 0), empty-comment, hidden, and sparse revisions honestly', () => {
    const entries = normalizeRevisionEntries([
      {
        revid: 1361971405,
        parentid: 1360151578,
        timestamp: '2026-07-01T04:31:55Z',
        user: 'Zackmann08',
        comment: 'fixing infobox',
        size: 17606,
        minor: true,
      },
      {
        revid: 4467345,
        parentid: 0,
        timestamp: '2004-07-06T05:37:38Z',
        user: 'Lukobe',
        comment: '',
        size: 0,
        minor: false,
      },
      {
        revid: 999,
        parentid: 998,
        timestamp: '2020-01-01T00:00:00Z',
        userhidden: true,
        commenthidden: true,
        size: 512,
        minor: false,
      },
      {
        // Sparse upstream revision omitting optional fields
        revid: 500,
        timestamp: '2019-05-05T10:00:00Z',
      },
    ]);

    expect(entries).toEqual([
      {
        revision_id: '1361971405',
        parent_id: '1360151578',
        timestamp: '2026-07-01T04:31:55Z',
        user: 'Zackmann08',
        comment: 'fixing infobox',
        size: 17606,
        minor: true,
      },
      {
        revision_id: '4467345',
        timestamp: '2004-07-06T05:37:38Z',
        user: 'Lukobe',
        comment: '',
        size: 0,
        minor: false,
      },
      {
        revision_id: '999',
        parent_id: '998',
        timestamp: '2020-01-01T00:00:00Z',
        user_hidden: true,
        comment_hidden: true,
        size: 512,
        minor: false,
      },
      {
        revision_id: '500',
        timestamp: '2019-05-05T10:00:00Z',
        minor: false,
      },
    ]);
    expect('parent_id' in entries[1]!).toBe(false);
    expect('user' in entries[2]!).toBe(false);
    expect('comment' in entries[2]!).toBe(false);
    expect('size' in entries[3]!).toBe(false);
    expect('tags' in entries[0]!).toBe(false);
    expect('tags' in entries[3]!).toBe(false);
  });

  it('preserves non-empty string tags in upstream order, keeps tags on revdel rows, and omits empty or sparse tags', () => {
    const rawTags = ['mw-reverted', 'wikieditor', 'mobile edit'];
    const entries = normalizeRevisionEntries([
      {
        revid: 1392448055,
        parentid: 1392447866,
        timestamp: '2026-12-19T23:16:52Z',
        user: 'Jamester30',
        comment: '',
        size: 284891,
        minor: true,
        tags: rawTags,
      },
      {
        // Revision-deleted editor with tags intact (Texas State Highway 99 rev 1393048625 shape)
        revid: 1393048625,
        parentid: 1381443175,
        timestamp: '2026-12-23T23:02:07Z',
        userhidden: true,
        comment: '',
        size: 43945,
        minor: false,
        tags: ['mw-reverted', 'wikieditor'],
      },
      {
        // Revision-deleted comment with tags intact (Texas State Highway 99 rev 1393048744 shape)
        revid: 1393048744,
        parentid: 1393048625,
        timestamp: '2026-12-23T23:03:15Z',
        user: 'KingofPigeons',
        commenthidden: true,
        size: 43946,
        minor: false,
        tags: ['mw-undo', 'wikieditor'],
      },
      {
        // Untagged historical revision returning empty array upstream (2001 Seattle shape)
        revid: 280061,
        parentid: 0,
        timestamp: '2001-10-20T15:51:24Z',
        user: '198.144.192.xxx',
        comment: 'Removed word',
        size: 656,
        minor: false,
        tags: [],
      },
      {
        // Sparse upstream payload omitting tags entirely
        revid: 501,
        timestamp: '2019-05-05T10:00:00Z',
      },
      {
        // Empty-string / malformed tag entries filtered out; remaining non-empty entries kept in order
        revid: 502,
        timestamp: '2024-01-01T00:00:00Z',
        tags: ['', 'mw-manual-revert', null as unknown as string, '', 'twinkle'],
      },
      {
        // Only empty/non-string tag entries -> tags omitted rather than emitting tags: []
        revid: 503,
        timestamp: '2024-01-02T00:00:00Z',
        tags: ['', undefined as unknown as string],
      },
    ]);

    expect(entries[0]!.tags).toEqual(['mw-reverted', 'wikieditor', 'mobile edit']);
    expect(entries[0]!.tags).not.toBe(rawTags);

    expect(entries[1]).toEqual({
      revision_id: '1393048625',
      parent_id: '1381443175',
      timestamp: '2026-12-23T23:02:07Z',
      user_hidden: true,
      comment: '',
      size: 43945,
      minor: false,
      tags: ['mw-reverted', 'wikieditor'],
    });
    expect(entries[2]).toEqual({
      revision_id: '1393048744',
      parent_id: '1393048625',
      timestamp: '2026-12-23T23:03:15Z',
      user: 'KingofPigeons',
      comment_hidden: true,
      size: 43946,
      minor: false,
      tags: ['mw-undo', 'wikieditor'],
    });

    expect('tags' in entries[3]!).toBe(false);
    expect('tags' in entries[4]!).toBe(false);
    expect(entries[5]!.tags).toEqual(['mw-manual-revert', 'twinkle']);
    expect('tags' in entries[6]!).toBe(false);
  });

  it('throws ServiceUnavailable when an upstream revision lacks revid or timestamp', () => {
    expect(() => normalizeRevisionEntries([{ timestamp: '2026-07-01T00:00:00Z' }])).toThrowError(
      expect.objectContaining({ code: JsonRpcErrorCode.ServiceUnavailable }),
    );
    expect(() => normalizeRevisionEntries([{ revid: 123 }])).toThrowError(
      expect.objectContaining({ code: JsonRpcErrorCode.ServiceUnavailable }),
    );
  });
});

describe('WikipediaService.getRevisions', () => {
  it.each(['older', 'newer'] as const)(
    'resolves only title metadata for subsecond windows going %s',
    async (direction) => {
      const http = createFetchMock([
        {
          match: /en\.wikipedia\.org/,
          respond: (req) => {
            const params = new URL(req.url).searchParams;
            expect(params.get('prop')).toBe('info');
            expect(params.get('converttitles')).toBe('true');
            expect(params.get('redirects')).toBe('true');
            expect([...params.keys()].some((key) => key.startsWith('rv'))).toBe(false);
            return Response.json({
              query: {
                redirects: [{ from: 'USA', to: 'United States' }],
                pages: [{ pageid: 42, title: 'United States' }],
              },
            });
          },
        },
      ]);
      http.install();
      onTestFinished(() => http.restore());
      const instant = '2019-06-16T03:07:13.5Z';
      const res = await initService().getRevisions(
        { title: 'USA', language: 'en', direction, start: instant, end: instant, limit: 25 },
        createMockContext(),
      );
      expect(res).toMatchObject({
        title: 'United States',
        redirectedFrom: 'USA',
        pageid: 42,
        start: '2019-06-16T03:07:14Z',
        end: '2019-06-16T03:07:13Z',
        revisions: [],
      });
      expect(res.nextCursor).toBeUndefined();
      expect(http.calls).toHaveLength(1);
    },
  );

  it('binds continuation to the first included whole second', async () => {
    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org/,
        respond: (req) => {
          const params = new URL(req.url).searchParams;
          expect(params.get('rvstart')).toBe('2019-06-16T03:07:14Z');
          return Response.json({
            ...(!params.has('rvcontinue') && { continue: { rvcontinue: '20190616030715|2' } }),
            query: {
              pages: [
                { title: 'Seattle', revisions: [{ revid: 2, timestamp: '2019-06-16T03:07:15Z' }] },
              ],
            },
          });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());
    const svc = initService();
    const ctx = createMockContext();
    const query = {
      title: 'Seattle',
      language: 'en',
      direction: 'newer',
      start: '2019-06-16T03:07:13.000000001Z',
      limit: 1,
    } as const;
    const { nextCursor: cursor } = await svc.getRevisions(query, ctx);
    expect(cursor).toBeDefined();
    for (const start of [query.start, '2019-06-16T03:07:14Z']) {
      expect((await svc.getRevisions({ ...query, start, cursor }, ctx)).nextCursor).toBeUndefined();
    }
    await expect(
      svc.getRevisions({ ...query, start: '2019-06-16T03:07:13Z', cursor }, ctx),
    ).rejects.toMatchObject({ data: { reason: 'invalid_cursor' } });
    expect(http.calls).toHaveLength(3);
  });

  it('walks 3 pages across cursor continuation while allowing limit changes between pages', async () => {
    const http = createFetchMock([
      {
        match: (req) => {
          const url = new URL(req.url);
          return url.hostname === 'en.wikipedia.org' && url.searchParams.get('rvcontinue') === null;
        },
        respond: (req) => {
          const params = new URL(req.url).searchParams;
          expect(params.get('action')).toBe('query');
          expect(params.get('prop')).toBe('revisions|info');
          expect(params.get('inprop')).toBe('url');
          expect(params.get('rvprop')).toBe('ids|timestamp|user|comment|size|flags|tags');
          expect(params.get('rvdir')).toBe('newer');
          expect(params.get('rvstart')).toBe('2026-07-01T00:00:00Z');
          expect(params.get('rvend')).toBe('2026-08-31T23:59:59Z');
          expect(params.get('rvlimit')).toBe('2');
          expect(params.get('redirects')).toBe('true');
          return Response.json({
            continue: { rvcontinue: '20260704014424|1362457779', continue: '||info' },
            query: {
              pages: [
                {
                  pageid: 75845879,
                  title: '2026 FIFA World Cup final',
                  fullurl: 'https://en.wikipedia.org/wiki/2026_FIFA_World_Cup_final',
                  revisions: [
                    {
                      revid: 1361999569,
                      parentid: 1361596436,
                      minor: false,
                      user: 'UserA',
                      timestamp: '2026-07-01T09:45:15Z',
                      size: 22195,
                      comment: '/* Venue */',
                    },
                    {
                      revid: 1362241286,
                      parentid: 1361999569,
                      minor: true,
                      user: 'UserB',
                      timestamp: '2026-07-02T18:35:22Z',
                      size: 22227,
                      comment: '',
                    },
                  ],
                },
              ],
            },
          });
        },
      },
      {
        match: (req) =>
          new URL(req.url).searchParams.get('rvcontinue') === '20260704014424|1362457779',
        respond: (req) => {
          const params = new URL(req.url).searchParams;
          expect(params.get('rvlimit')).toBe('1');
          return Response.json({
            continue: { rvcontinue: '20260706045223|1362786174', continue: '||info' },
            query: {
              pages: [
                {
                  pageid: 75845879,
                  title: '2026 FIFA World Cup final',
                  fullurl: 'https://en.wikipedia.org/wiki/2026_FIFA_World_Cup_final',
                  revisions: [
                    {
                      revid: 1362457779,
                      parentid: 1362241286,
                      minor: false,
                      user: 'UserC',
                      timestamp: '2026-07-04T01:44:24Z',
                      size: 22195,
                      comment: 'page 2',
                    },
                  ],
                },
              ],
            },
          });
        },
      },
      {
        match: (req) =>
          new URL(req.url).searchParams.get('rvcontinue') === '20260706045223|1362786174',
        respond: (req) => {
          const params = new URL(req.url).searchParams;
          expect(params.get('rvlimit')).toBe('5');
          return Response.json({
            batchcomplete: true,
            query: {
              pages: [
                {
                  pageid: 75845879,
                  title: '2026 FIFA World Cup final',
                  fullurl: 'https://en.wikipedia.org/wiki/2026_FIFA_World_Cup_final',
                  revisions: [
                    {
                      revid: 1362786174,
                      parentid: 1362457779,
                      minor: false,
                      user: 'UserD',
                      timestamp: '2026-07-06T04:52:23Z',
                      size: 22692,
                      comment: 'page 3 final',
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

    const svc = initService();
    const ctx = createMockContext();

    const p1 = await svc.getRevisions(
      {
        title: '2026 FIFA World Cup final',
        language: 'en',
        start: '2026-07-01',
        end: '2026-08-31',
        direction: 'newer',
        limit: 2,
      },
      ctx,
    );
    expect(p1.revisions.map((r) => r.revision_id)).toEqual(['1361999569', '1362241286']);
    expect(p1.start).toBe('2026-07-01T00:00:00Z');
    expect(p1.end).toBe('2026-08-31T23:59:59Z');
    expect(p1.nextCursor).toBeDefined();

    // Change limit from 2 → 1 on page 2
    const p2 = await svc.getRevisions(
      {
        title: '2026 FIFA World Cup final',
        language: 'en',
        start: '2026-07-01',
        end: '2026-08-31',
        direction: 'newer',
        limit: 1,
        cursor: p1.nextCursor,
      },
      ctx,
    );
    expect(p2.revisions.map((r) => r.revision_id)).toEqual(['1362457779']);
    expect(p2.nextCursor).toBeDefined();

    // Change limit from 1 → 5 on page 3 and pass echoed normalized ISO timestamps
    const p3 = await svc.getRevisions(
      {
        title: '2026 FIFA World Cup final',
        language: 'en',
        start: p2.start,
        end: p2.end,
        direction: 'newer',
        limit: 5,
        cursor: p2.nextCursor,
      },
      ctx,
    );
    expect(p3.revisions.map((r) => r.revision_id)).toEqual(['1362786174']);
    expect(p3.nextCursor).toBeUndefined();
    expect(http.calls).toHaveLength(3);
  });

  it('follows redirects with fragment and allows page 2 with either the redirect alias or canonical title', async () => {
    const http = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('rvcontinue') === null,
        respond: () =>
          Response.json({
            continue: { rvcontinue: '20261201000000|200', continue: '||info' },
            query: {
              redirects: [{ from: 'US History', to: 'United States', tofragment: 'History' }],
              pages: [
                {
                  pageid: 3434750,
                  title: 'United States',
                  fullurl: 'https://en.wikipedia.org/wiki/United_States',
                  revisions: [
                    {
                      revid: 201,
                      parentid: 200,
                      timestamp: '2026-12-02T00:00:00Z',
                      user: 'Editor1',
                      comment: 'edit 1',
                      size: 1000,
                      minor: false,
                    },
                  ],
                },
              ],
            },
          }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('rvcontinue') === '20261201000000|200',
        respond: () =>
          Response.json({
            batchcomplete: true,
            query: {
              pages: [
                {
                  pageid: 3434750,
                  title: 'United States',
                  fullurl: 'https://en.wikipedia.org/wiki/United_States',
                  revisions: [
                    {
                      revid: 200,
                      parentid: 199,
                      timestamp: '2026-12-01T00:00:00Z',
                      user: 'Editor2',
                      comment: 'edit 2',
                      size: 990,
                      minor: true,
                    },
                  ],
                },
              ],
            },
          }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const ctx = createMockContext();

    const p1 = await svc.getRevisions(
      { title: 'US History', language: 'en', direction: 'older', limit: 1 },
      ctx,
    );
    expect(p1.title).toBe('United States');
    expect(p1.redirectedFrom).toBe('US History');
    expect(p1.redirectSection).toBe('History');
    expect(p1.nextCursor).toBeDefined();

    // Continue using the original redirect title
    const p2ViaAlias = await svc.getRevisions(
      { title: 'US History', language: 'en', direction: 'older', limit: 1, cursor: p1.nextCursor },
      ctx,
    );
    expect(p2ViaAlias.revisions[0]?.revision_id).toBe('200');

    // Continue using the resolved canonical title
    const p2ViaCanonical = await svc.getRevisions(
      {
        title: 'United States',
        language: 'en',
        direction: 'older',
        limit: 1,
        cursor: p1.nextCursor,
      },
      ctx,
    );
    expect(p2ViaCanonical.revisions[0]?.revision_id).toBe('200');

    // Unrelated title still rejected pre-fetch
    await expect(
      svc.getRevisions(
        { title: 'Canada', language: 'en', direction: 'older', limit: 1, cursor: p1.nextCursor },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_cursor' },
    });
  });

  it('clamps limit above 500 and reports requestedLimit and appliedLimit', async () => {
    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php/,
        respond: (req) => {
          expect(new URL(req.url).searchParams.get('rvlimit')).toBe('500');
          return Response.json({
            batchcomplete: true,
            query: {
              pages: [
                {
                  pageid: 1,
                  title: 'Cat',
                  fullurl: 'https://en.wikipedia.org/wiki/Cat',
                  revisions: [
                    {
                      revid: 10,
                      parentid: 0,
                      timestamp: '2026-07-01T00:00:00Z',
                      user: 'A',
                      comment: 'init',
                      size: 50,
                      minor: false,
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

    const svc = initService();
    const res = await svc.getRevisions(
      { title: 'Cat', language: 'en', direction: 'older', limit: 900 },
      createMockContext(),
    );
    expect(res.requestedLimit).toBe(900);
    expect(res.appliedLimit).toBe(500);
  });

  it('returns empty revisions array cleanly when page has no revisions in the window', async () => {
    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php/,
        respond: Response.json({
          batchcomplete: true,
          query: {
            pages: [
              {
                pageid: 75845879,
                title: '2026 FIFA World Cup final',
                fullurl: 'https://en.wikipedia.org/wiki/2026_FIFA_World_Cup_final',
              },
            ],
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const res = await svc.getRevisions(
      {
        title: '2026 FIFA World Cup final',
        language: 'en',
        start: '2001-01-01',
        end: '2001-01-02',
        direction: 'older',
        limit: 25,
      },
      createMockContext(),
    );
    expect(res.revisions).toEqual([]);
    expect(res.nextCursor).toBeUndefined();
    expect(res.url).toBe('https://en.wikipedia.org/wiki/2026_FIFA_World_Cup_final');
  });

  it('maps baduser to invalid_user without exposing upstream text', async () => {
    const svc = initService();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({ error: { code: 'baduser', info: 'bad#x' } });
    await expect(
      svc.getRevisions(
        { title: 'Cat', language: 'en', direction: 'older', limit: 1, user: 'bad#x' },
        createMockContext(),
      ),
    ).rejects.toMatchObject({ data: { reason: 'invalid_user' } });
  });

  it('maps upstream badcontinue to invalid_cursor and badtimestamp to invalid_date_range', async () => {
    const ctx = createMockContext();
    const validCursor = encodeRevisionsCursor({
      title: 'Cat',
      language: 'en',
      direction: 'older',
      rvcontinue: 'bad|upstream',
    });

    const http = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('rvcontinue') === 'bad|upstream',
        respond: Response.json({
          error: { code: 'badcontinue', info: 'Invalid continue param.' },
        }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('titles') === 'TimestampErr',
        respond: Response.json({
          error: { code: 'badtimestamp', info: 'Invalid value for timestamp parameter.' },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    await expect(
      svc.getRevisions(
        { title: 'Cat', language: 'en', direction: 'older', limit: 25, cursor: validCursor },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_cursor', upstreamCode: 'badcontinue' },
    });

    await expect(
      svc.getRevisions(
        {
          title: 'TimestampErr',
          language: 'en',
          start: '2026-07-01',
          direction: 'older',
          limit: 25,
        },
        ctx,
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_date_range', upstreamCode: 'badtimestamp' },
    });
  });

  it('handles missing, invalid, Special:, and interwiki titles with matching error contracts', async () => {
    const http = createFetchMock([
      {
        match: /titles=MissingPage/,
        respond: Response.json({
          query: { pages: [{ ns: 0, title: 'MissingPage', missing: true }] },
        }),
      },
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
    const ctx = createMockContext();

    await expect(
      svc.getRevisions(
        { title: 'MissingPage', language: 'en', direction: 'older', limit: 25 },
        ctx,
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.NotFound });

    for (const title of ['Special:RecentChanges', 'wikt:cat']) {
      await expect(
        svc.getRevisions({ title, language: 'en', direction: 'older', limit: 25 }, ctx),
      ).rejects.toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_title' },
      });
    }

    // Pre-fetch illegal characters make zero network calls
    const beforeCalls = http.calls.length;
    await expect(
      svc.getRevisions({ title: 'Cat|Dog', language: 'en', direction: 'older', limit: 25 }, ctx),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_title' },
    });
    expect(http.calls).toHaveLength(beforeCalls);
  });

  it('preserves fullurl from WIKIPEDIA_BASE_URL self-hosted MediaWiki instances', async () => {
    const http = createFetchMock([
      {
        match: /wiki\.internal\.example\/w\/api\.php/,
        respond: Response.json({
          batchcomplete: true,
          query: {
            pages: [
              {
                pageid: 42,
                title: 'Runbook',
                fullurl: 'https://wiki.internal.example/wiki/Runbook',
                revisions: [
                  {
                    revid: 7,
                    parentid: 0,
                    timestamp: '2026-07-01T12:00:00Z',
                    user: 'Ops',
                    comment: 'created',
                    size: 120,
                    minor: false,
                  },
                ],
              },
            ],
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService('https://wiki.internal.example');
    const res = await svc.getRevisions(
      { title: 'Runbook', language: 'en', direction: 'older', limit: 25 },
      createMockContext(),
    );
    expect(res.url).toBe('https://wiki.internal.example/wiki/Runbook');
    expect(res.revisions).toHaveLength(1);
  });

  it('requests tags in rvprop in a single call and maps tagged, revdel, empty-tag, and sparse rows', async () => {
    const http = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php/,
        respond: (req) => {
          const params = new URL(req.url).searchParams;
          expect(params.get('rvprop')).toBe('ids|timestamp|user|comment|size|flags|tags');
          return Response.json({
            batchcomplete: true,
            query: {
              pages: [
                {
                  pageid: 11388236,
                  title: 'Seattle',
                  fullurl: 'https://en.wikipedia.org/wiki/Seattle',
                  revisions: [
                    {
                      revid: 1392450322,
                      parentid: 1392448055,
                      minor: false,
                      user: 'Schazjmd',
                      timestamp: '2026-12-19T23:31:59Z',
                      size: 284909,
                      comment: 'Reverted edits',
                      tags: ['mw-undo', 'twinkle'],
                    },
                    {
                      revid: 1392448055,
                      parentid: 1392447866,
                      minor: true,
                      user: 'Jamester30',
                      timestamp: '2026-12-19T23:16:52Z',
                      size: 284891,
                      comment: '',
                      tags: ['mw-reverted', 'wikieditor'],
                    },
                    {
                      revid: 1393048625,
                      parentid: 1381443175,
                      minor: false,
                      userhidden: true,
                      commenthidden: true,
                      timestamp: '2026-12-23T23:02:07Z',
                      size: 43945,
                      tags: ['mw-reverted', 'wikieditor'],
                    },
                    {
                      revid: 280061,
                      parentid: 0,
                      minor: false,
                      user: '198.144.192.xxx',
                      timestamp: '2001-10-20T15:51:24Z',
                      size: 656,
                      comment: 'initial',
                      tags: [],
                    },
                    {
                      revid: 500,
                      timestamp: '2019-05-05T10:00:00Z',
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

    const svc = initService();
    const res = await svc.getRevisions(
      {
        title: 'Seattle',
        language: 'en',
        start: '2026-12-19',
        end: '2026-12-19',
        direction: 'older',
        limit: 25,
      },
      createMockContext(),
    );

    expect(http.calls).toHaveLength(1);
    expect(res.revisions[0]?.tags).toEqual(['mw-undo', 'twinkle']);
    expect(res.revisions[1]?.tags).toEqual(['mw-reverted', 'wikieditor']);
    expect(res.revisions[2]).toMatchObject({
      revision_id: '1393048625',
      user_hidden: true,
      comment_hidden: true,
      tags: ['mw-reverted', 'wikieditor'],
    });
    expect('tags' in res.revisions[3]!).toBe(false);
    expect('tags' in res.revisions[4]!).toBe(false);
  });
});

describe('count_by domain helpers (#138)', () => {
  const ctx = createMockContext();

  it('extracts UTC day/month period keys, preserves arrival order, and rejects invalid timestamps', () => {
    const dayBuckets = new Map<string, number>();
    accumulateRevisionCounts(
      [
        { timestamp: '2026-08-27T17:47:49Z' },
        { timestamp: '2026-08-26T21:16:05.250z' },
        { timestamp: '2026-08-26t00:00:00Z' },
        { timestamp: '2026-07-20T23:59:59Z' },
      ],
      'day',
      dayBuckets,
    );
    expect([...dayBuckets.entries()]).toEqual([
      ['2026-08-27', 1],
      ['2026-08-26', 2],
      ['2026-07-20', 1],
    ]);

    const monthBuckets = new Map<string, number>();
    accumulateRevisionCounts(
      [
        { timestamp: '2026-07-01T00:00:00Z' },
        { timestamp: '2026-07-20T12:00:00Z' },
        { timestamp: '2026-08-01T00:00:00Z' },
      ],
      'month',
      monthBuckets,
    );
    expect([...monthBuckets.entries()]).toEqual([
      ['2026-07', 2],
      ['2026-08', 1],
    ]);

    for (const bad of [
      {},
      { timestamp: '' },
      { timestamp: 'not-a-timestamp' },
      { timestamp: '2026-07-01T12:00:00+02:00' },
      { timestamp: '2026-02-30T00:00:00Z' },
      { timestamp: '2026-07-01T24:00:00Z' },
    ]) {
      expect(() => revisionPeriodKey(bad, 'day')).toThrowError(
        expect.objectContaining({ code: JsonRpcErrorCode.ServiceUnavailable }),
      );
    }
  });

  it('computes exact UTC resume boundaries for day and month periods including leap years', () => {
    expect(periodResumeBoundary('2026-07-20', 'day', 'older')).toBe('2026-07-20T23:59:59Z');
    expect(periodResumeBoundary('2026-07-20', 'day', 'newer')).toBe('2026-07-20T00:00:00Z');
    expect(periodResumeBoundary('2026-07', 'month', 'older')).toBe('2026-07-31T23:59:59Z');
    expect(periodResumeBoundary('2026-04', 'month', 'older')).toBe('2026-04-30T23:59:59Z');
    expect(periodResumeBoundary('2024-02', 'month', 'older')).toBe('2024-02-29T23:59:59Z');
    expect(periodResumeBoundary('2026-02', 'month', 'older')).toBe('2026-02-28T23:59:59Z');
    expect(periodResumeBoundary('1900-02', 'month', 'older')).toBe('1900-02-28T23:59:59Z');
    expect(periodResumeBoundary('2000-02', 'month', 'older')).toBe('2000-02-29T23:59:59Z');
    expect(periodResumeBoundary('2024-02', 'month', 'newer')).toBe('2024-02-01T00:00:00Z');
  });

  it('clamps resumeAt into caller [start, end] bounds for both directions', () => {
    expect(
      mapCountRevisionBounds(
        'older',
        '2026-07-01T08:00:00Z',
        '2026-07-31T16:00:00Z',
        '2026-07-15T23:59:59Z',
      ),
    ).toEqual({
      rvstart: '2026-07-15T23:59:59Z',
      rvend: '2026-07-01T08:00:00Z',
    });

    // Clamped to end when resumeAt exceeds sub-day upper bound
    expect(
      mapCountRevisionBounds(
        'older',
        '2026-07-01T08:00:00Z',
        '2026-07-15T12:00:00Z',
        '2026-07-15T23:59:59Z',
      ),
    ).toEqual({
      rvstart: '2026-07-15T12:00:00Z',
      rvend: '2026-07-01T08:00:00Z',
    });

    // Clamped to start when resumeAt precedes sub-day lower bound
    expect(
      mapCountRevisionBounds(
        'newer',
        '2026-07-15T12:00:00Z',
        '2026-07-31T16:00:00Z',
        '2026-07-15T00:00:00Z',
      ),
    ).toEqual({
      rvstart: '2026-07-15T12:00:00Z',
      rvend: '2026-07-31T16:00:00Z',
    });

    // Open-ended bounds preserve resumeAt directly
    expect(mapCountRevisionBounds('older', undefined, undefined, '2026-07-15T23:59:59Z')).toEqual({
      rvstart: '2026-07-15T23:59:59Z',
    });
    expect(mapCountRevisionBounds('newer', undefined, undefined, '2026-07-15T00:00:00Z')).toEqual({
      rvstart: '2026-07-15T00:00:00Z',
    });
  });

  it('round-trips boundary and continue count cursors and rejects row/count and day/month mismatches', () => {
    const boundaryToken = encodeRevisionsCountCursor({
      title: 'NYC',
      resolvedTitle: 'New York City',
      language: 'en',
      direction: 'older',
      start: '2026-07-01T00:00:00Z',
      end: '2026-08-31T23:59:59Z',
      countBy: 'day',
      resumeAt: '2026-07-15T23:59:59Z',
      limit: 500,
    });
    const continueToken = encodeRevisionsCountCursor({
      title: 'NYC',
      resolvedTitle: 'New York City',
      language: 'en',
      direction: 'older',
      start: '2026-07-01T00:00:00Z',
      end: '2026-08-31T23:59:59Z',
      countBy: 'month',
      rvcontinue: '20260720194341|1365177835',
      limit: 500,
    });
    const rowToken = encodeRevisionsCursor({
      title: 'NYC',
      resolvedTitle: 'New York City',
      language: 'en',
      direction: 'older',
      start: '2026-07-01T00:00:00Z',
      end: '2026-08-31T23:59:59Z',
      rvcontinue: '20260720194341|1365177835',
    });

    const baseBinding = {
      title: 'NYC',
      language: 'en',
      direction: 'older' as const,
      start: '2026-07-01T00:00:00Z',
      end: '2026-08-31T23:59:59Z',
    };

    expect(
      decodeRevisionsCountCursor(boundaryToken, { ...baseBinding, countBy: 'day' }, ctx),
    ).toEqual({ mode: 'boundary', resumeAt: '2026-07-15T23:59:59Z' });
    expect(
      decodeRevisionsCountCursor(
        boundaryToken,
        { ...baseBinding, title: 'New York City', language: 'EN', countBy: 'day' },
        ctx,
      ),
    ).toEqual({ mode: 'boundary', resumeAt: '2026-07-15T23:59:59Z' });
    expect(
      decodeRevisionsCountCursor(continueToken, { ...baseBinding, countBy: 'month' }, ctx),
    ).toEqual({ mode: 'continue', rvcontinue: '20260720194341|1365177835' });

    // Cross-mode: row cursor in count mode, count cursors in row mode, day <-> month
    expect(() =>
      decodeRevisionsCountCursor(rowToken, { ...baseBinding, countBy: 'day' }, ctx),
    ).toThrowError(
      expect.objectContaining({
        code: JsonRpcErrorCode.ValidationError,
        data: expect.objectContaining({ reason: 'invalid_cursor' }),
      }),
    );
    for (const countToken of [boundaryToken, continueToken]) {
      expect(() => decodeRevisionsCursor(countToken, baseBinding, ctx)).toThrowError(
        expect.objectContaining({
          code: JsonRpcErrorCode.ValidationError,
          data: expect.objectContaining({ reason: 'invalid_cursor' }),
        }),
      );
    }
    expect(() =>
      decodeRevisionsCountCursor(boundaryToken, { ...baseBinding, countBy: 'month' }, ctx),
    ).toThrowError(
      expect.objectContaining({
        code: JsonRpcErrorCode.ValidationError,
        data: expect.objectContaining({ reason: 'invalid_cursor' }),
      }),
    );
    expect(() =>
      decodeRevisionsCountCursor(continueToken, { ...baseBinding, countBy: 'day' }, ctx),
    ).toThrowError(
      expect.objectContaining({
        code: JsonRpcErrorCode.ValidationError,
        data: expect.objectContaining({ reason: 'invalid_cursor' }),
      }),
    );

    // Malformed payloads: both resumeAt & rvcontinue, neither, impossible date, foreign kind
    const malformedPayloads = [
      encodeCursor({
        kind: 'wikipedia_revisions_count_v1',
        offset: 0,
        limit: 500,
        title: 'NYC',
        language: 'en',
        direction: 'older',
        countBy: 'day',
        resumeAt: '2026-07-15T23:59:59Z',
        rvcontinue: '20260715|1',
      }),
      encodeCursor({
        kind: 'wikipedia_revisions_count_v1',
        offset: 0,
        limit: 500,
        title: 'NYC',
        language: 'en',
        direction: 'older',
        countBy: 'day',
      }),
      encodeCursor({
        kind: 'wikipedia_revisions_count_v1',
        offset: 0,
        limit: 500,
        title: 'NYC',
        language: 'en',
        direction: 'older',
        countBy: 'day',
        resumeAt: '2026-02-30T23:59:59Z',
      }),
      encodeCursor({ kind: 'wikipedia_references_v1', offset: 25, limit: 25 }),
      'not-valid-base64!!!',
    ];
    for (const bad of malformedPayloads) {
      expect(() =>
        decodeRevisionsCountCursor(bad, { ...baseBinding, countBy: 'day' }, ctx),
      ).toThrowError(
        expect.objectContaining({
          code: JsonRpcErrorCode.ValidationError,
          data: expect.objectContaining({ reason: 'invalid_cursor' }),
        }),
      );
    }
  });
});

describe('WikipediaService.getRevisions count_by mode (#138)', () => {
  /**
   * Build an in-memory MediaWiki `prop=revisions` responder over a descending or ascending list
   * of revision timestamps (page size 500), honoring `rvdir`, `rvstart`, `rvend`, and `rvcontinue`.
   */
  function buildTimestampResponder(
    allTimestampsAscending: readonly string[],
    meta: { pageid: number; title: string; fullurl: string; redirectFrom?: string },
  ) {
    // Store revisions with synthetic monotonic revids (1..N) matching ascending timestamp order.
    const rowsAsc = allTimestampsAscending.map((timestamp, index) => ({
      revid: index + 1,
      timestamp,
      token: `${timestamp.replaceAll('-', '').replaceAll(':', '').replaceAll('T', '').replaceAll('Z', '')}|${index + 1}`,
    }));

    return (req: Request) => {
      const params = new URL(req.url).searchParams;
      expect(params.get('rvprop')).toBe('timestamp');
      expect(params.get('rvlimit')).toBe('500');
      const dir = params.get('rvdir') === 'newer' ? 'newer' : 'older';
      const rvstart = params.get('rvstart');
      const rvend = params.get('rvend');
      const rvcontinue = params.get('rvcontinue');

      const ordered = dir === 'newer' ? rowsAsc : [...rowsAsc].reverse();
      let filtered = ordered.filter((row) => {
        if (dir === 'older') {
          if (rvstart && row.timestamp > rvstart) return false;
          if (rvend && row.timestamp < rvend) return false;
        } else {
          if (rvstart && row.timestamp < rvstart) return false;
          if (rvend && row.timestamp > rvend) return false;
        }
        return true;
      });

      if (rvcontinue) {
        const idx = filtered.findIndex((row) => row.token === rvcontinue);
        filtered = idx >= 0 ? filtered.slice(idx) : [];
      }

      const slice = filtered.slice(0, 500);
      const next = filtered[500];
      const includeInfo = params.get('prop') === 'revisions|info';
      const redirect =
        meta.redirectFrom && params.get('titles') === meta.redirectFrom
          ? [{ from: meta.redirectFrom, to: meta.title }]
          : undefined;

      return Response.json({
        ...(next
          ? { continue: { rvcontinue: next.token, continue: '||' } }
          : { batchcomplete: true }),
        query: {
          ...(redirect && { redirects: redirect }),
          pages: [
            {
              pageid: meta.pageid,
              title: meta.title,
              ...(includeInfo && { fullurl: meta.fullurl }),
              ...(slice.length > 0 && {
                revisions: slice.map((r) => ({ timestamp: r.timestamp })),
              }),
            },
          ],
        },
      });
    };
  }

  /** Generate `count` ascending timestamps inside a given `YYYY-MM-DD` UTC day starting at `startSec`. */
  function generateDayTimestamps(day: string, count: number, startSec = 0): string[] {
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      const totalSec = startSec + i;
      const hh = String(Math.floor(totalSec / 3600) % 24).padStart(2, '0');
      const mm = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
      const ss = String(totalSec % 60).padStart(2, '0');
      out.push(`${day}T${hh}:${mm}:${ss}Z`);
    }
    return out;
  }

  it('aggregates across multiple pages using prop=revisions|info on page 1 and prop=revisions on follow-ups, ignoring limit', async () => {
    const timestamps = [
      ...generateDayTimestamps('2026-07-01', 43, 3600),
      ...generateDayTimestamps('2026-07-15', 300, 3600),
      ...generateDayTimestamps('2026-07-20', 556, 3600),
      ...generateDayTimestamps('2026-08-26', 100, 3600),
      ...generateDayTimestamps('2026-08-27', 44, 3600),
    ];
    const responder = buildTimestampResponder(timestamps, {
      pageid: 75845879,
      title: '2026 FIFA World Cup final',
      fullurl: 'https://en.wikipedia.org/wiki/2026_FIFA_World_Cup_final',
    });

    const http = createFetchMock([
      { match: /en\.wikipedia\.org\/w\/api\.php/, respond: responder },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const ctx = createMockContext();

    // Pass limit: 5 (must be ignored in favor of 500)
    const olderDay = await svc.getRevisions(
      {
        title: '2026 FIFA World Cup final',
        language: 'en',
        start: '2026-07-01',
        end: '2026-08-31',
        direction: 'older',
        limit: 5,
        countBy: 'day',
      },
      ctx,
    );

    expect(http.calls).toHaveLength(3);
    const p1Params = new URL(http.calls[0]!.request.url).searchParams;
    const p2Params = new URL(http.calls[1]!.request.url).searchParams;
    const p3Params = new URL(http.calls[2]!.request.url).searchParams;
    expect(p1Params.get('prop')).toBe('revisions|info');
    expect(p1Params.get('inprop')).toBe('url');
    expect(p2Params.get('prop')).toBe('revisions');
    expect(p2Params.get('inprop')).toBeNull();
    expect(p3Params.get('prop')).toBe('revisions');

    expect(olderDay).toMatchObject({
      title: '2026 FIFA World Cup final',
      pageid: 75845879,
      url: 'https://en.wikipedia.org/wiki/2026_FIFA_World_Cup_final',
      direction: 'older',
      countBy: 'day',
      totalEdits: 1043,
      revisions: [],
      counts: [
        { date: '2026-08-27', edits: 44 },
        { date: '2026-08-26', edits: 100 },
        { date: '2026-07-20', edits: 556 },
        { date: '2026-07-15', edits: 300 },
        { date: '2026-07-01', edits: 43 },
      ],
    });
    expect(olderDay.nextCursor).toBeUndefined();
    expect(olderDay.countPeriodPartial).toBeUndefined();

    // Newer direction monthly rollup
    const newerMonth = await svc.getRevisions(
      {
        title: '2026 FIFA World Cup final',
        language: 'en',
        start: '2026-07-01',
        end: '2026-08-31',
        direction: 'newer',
        limit: 9999,
        countBy: 'month',
      },
      ctx,
    );
    expect(newerMonth.countBy).toBe('month');
    expect(newerMonth.totalEdits).toBe(1043);
    expect(newerMonth.counts).toEqual([
      { date: '2026-07', edits: 899 },
      { date: '2026-08', edits: 144 },
    ]);
    expect(newerMonth.revisions).toEqual([]);
    expect(newerMonth.nextCursor).toBeUndefined();
  });

  it('caps multi-period walks at 20 requests, drops the partial trailing period, and resumes via UTC boundary without splitting, skipping, or double-counting (older + newer + sub-day bounds + leap month)', async () => {
    // 11,300 edits across 3 days: 2024-02-28 (3,500), 2024-02-29 (4,200), 2024-03-01 (3,600)
    // Plus 2 edits outside the sub-day window to verify bounds clamping on resume.
    const timestamps = [
      '2024-02-28T01:00:00Z', // before sub-day start 2024-02-28T06:00:00Z
      ...generateDayTimestamps('2024-02-28', 3500, 6 * 3600),
      ...generateDayTimestamps('2024-02-29', 4200, 0),
      ...generateDayTimestamps('2024-03-01', 3600, 0),
      '2024-03-01T23:00:00Z', // after sub-day end 2024-03-01T18:00:00Z
    ];
    const responder = buildTimestampResponder(timestamps, {
      pageid: 100,
      title: 'Busy Article',
      fullurl: 'https://en.wikipedia.org/wiki/Busy_Article',
    });

    const http = createFetchMock([
      { match: /en\.wikipedia\.org\/w\/api\.php/, respond: responder },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const ctx = createMockContext();

    // 1. direction: older, count_by: day with sub-day ISO start/end
    const olderP1 = await svc.getRevisions(
      {
        title: 'Busy Article',
        language: 'en',
        start: '2024-02-28T06:00:00Z',
        end: '2024-03-01T18:00:00Z',
        direction: 'older',
        limit: 25,
        countBy: 'day',
      },
      ctx,
    );
    expect(http.calls).toHaveLength(REVISION_COUNT_MAX_REQUESTS);
    // Page 1 saw 3,600 (03-01) + 4,200 (02-29) + 2,200 (partial 02-28) -> drops 02-28
    expect(olderP1.counts).toEqual([
      { date: '2024-03-01', edits: 3600 },
      { date: '2024-02-29', edits: 4200 },
    ]);
    expect(olderP1.totalEdits).toBe(7800);
    expect(olderP1.countPeriodPartial).toBeUndefined();
    expect(olderP1.nextCursor).toBeDefined();

    const callsBeforeP2 = http.calls.length;
    const olderP2 = await svc.getRevisions(
      {
        title: 'Busy Article',
        language: 'en',
        start: '2024-02-28T06:00:00Z',
        end: '2024-03-01T18:00:00Z',
        direction: 'older',
        limit: 25,
        countBy: 'day',
        cursor: olderP1.nextCursor,
      },
      ctx,
    );
    const p2FirstParams = new URL(http.calls[callsBeforeP2]!.request.url).searchParams;
    expect(p2FirstParams.get('rvcontinue')).toBeNull();
    expect(p2FirstParams.get('rvstart')).toBe('2024-02-28T23:59:59Z');
    expect(p2FirstParams.get('rvend')).toBe('2024-02-28T06:00:00Z');
    expect(olderP2.counts).toEqual([{ date: '2024-02-28', edits: 3500 }]);
    expect(olderP2.totalEdits).toBe(3500);
    expect(olderP2.nextCursor).toBeUndefined();

    // 2. direction: newer, count_by: day with sub-day ISO start/end
    const callsBeforeNewer = http.calls.length;
    const newerP1 = await svc.getRevisions(
      {
        title: 'Busy Article',
        language: 'en',
        start: '2024-02-28T06:00:00Z',
        end: '2024-03-01T18:00:00Z',
        direction: 'newer',
        limit: 25,
        countBy: 'day',
      },
      ctx,
    );
    expect(http.calls.length - callsBeforeNewer).toBe(REVISION_COUNT_MAX_REQUESTS);
    expect(newerP1.counts).toEqual([
      { date: '2024-02-28', edits: 3500 },
      { date: '2024-02-29', edits: 4200 },
    ]);
    expect(newerP1.totalEdits).toBe(7700);
    expect(newerP1.nextCursor).toBeDefined();

    const callsBeforeNewerP2 = http.calls.length;
    const newerP2 = await svc.getRevisions(
      {
        title: 'Busy Article',
        language: 'en',
        start: '2024-02-28T06:00:00Z',
        end: '2024-03-01T18:00:00Z',
        direction: 'newer',
        limit: 25,
        countBy: 'day',
        cursor: newerP1.nextCursor,
      },
      ctx,
    );
    const newerP2Params = new URL(http.calls[callsBeforeNewerP2]!.request.url).searchParams;
    expect(newerP2Params.get('rvstart')).toBe('2024-03-01T00:00:00Z');
    expect(newerP2Params.get('rvend')).toBe('2024-03-01T18:00:00Z');
    expect(newerP2.counts).toEqual([{ date: '2024-03-01', edits: 3600 }]);
    expect(newerP2.totalEdits).toBe(3600);
    expect(newerP2.nextCursor).toBeUndefined();

    // 3. direction: older, count_by: month across leap-year February 2024
    const callsBeforeMonth = http.calls.length;
    const monthP1 = await svc.getRevisions(
      {
        title: 'Busy Article',
        language: 'en',
        start: '2024-02-28T06:00:00Z',
        end: '2024-03-01T18:00:00Z',
        direction: 'older',
        limit: 25,
        countBy: 'month',
      },
      ctx,
    );
    expect(http.calls.length - callsBeforeMonth).toBe(REVISION_COUNT_MAX_REQUESTS);
    expect(monthP1.counts).toEqual([{ date: '2024-03', edits: 3600 }]);
    expect(monthP1.nextCursor).toBeDefined();

    const callsBeforeMonthP2 = http.calls.length;
    const monthP2 = await svc.getRevisions(
      {
        title: 'Busy Article',
        language: 'en',
        start: '2024-02-28T06:00:00Z',
        end: '2024-03-01T18:00:00Z',
        direction: 'older',
        limit: 25,
        countBy: 'month',
        cursor: monthP1.nextCursor,
      },
      ctx,
    );
    const monthP2Params = new URL(http.calls[callsBeforeMonthP2]!.request.url).searchParams;
    // Leap-year February resumes at 2024-02-29T23:59:59Z so Feb 29 edits are never skipped
    expect(monthP2Params.get('rvstart')).toBe('2024-02-29T23:59:59Z');
    expect(monthP2.counts).toEqual([{ date: '2024-02', edits: 7700 }]);
    expect(monthP2.totalEdits).toBe(7700);
    expect(monthP2.nextCursor).toBeUndefined();
  });

  it('completes cleanly without dropping a period when exactly 10,000 edits finish on request 20', async () => {
    const timestamps = [
      ...generateDayTimestamps('2026-07-19', 4000, 0),
      ...generateDayTimestamps('2026-07-20', 6000, 0),
    ];
    const responder = buildTimestampResponder(timestamps, {
      pageid: 101,
      title: 'Exact Ten Thousand',
      fullurl: 'https://en.wikipedia.org/wiki/Exact_Ten_Thousand',
    });

    const http = createFetchMock([
      { match: /en\.wikipedia\.org\/w\/api\.php/, respond: responder },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const res = await initService().getRevisions(
      {
        title: 'Exact Ten Thousand',
        language: 'en',
        direction: 'older',
        limit: 25,
        countBy: 'day',
      },
      createMockContext(),
    );
    expect(http.calls).toHaveLength(REVISION_COUNT_MAX_REQUESTS);
    expect(res.totalEdits).toBe(10000);
    expect(res.counts).toEqual([
      { date: '2026-07-20', edits: 6000 },
      { date: '2026-07-19', edits: 4000 },
    ]);
    expect(res.nextCursor).toBeUndefined();
    expect(res.countPeriodPartial).toBeUndefined();
  });

  it('stops at 20 requests with countPeriodPartial and rvcontinue cursor when a single period exceeds 10,000 edits', async () => {
    const timestamps = [
      ...generateDayTimestamps('2026-07-19', 200, 0),
      ...generateDayTimestamps('2026-07-20', 11200, 0),
    ];
    const responder = buildTimestampResponder(timestamps, {
      pageid: 102,
      title: 'High Churn Sandbox',
      fullurl: 'https://en.wikipedia.org/wiki/High_Churn_Sandbox',
    });

    const http = createFetchMock([
      { match: /en\.wikipedia\.org\/w\/api\.php/, respond: responder },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const ctx = createMockContext();

    const p1 = await svc.getRevisions(
      {
        title: 'High Churn Sandbox',
        language: 'en',
        direction: 'older',
        limit: 25,
        countBy: 'day',
      },
      ctx,
    );
    expect(http.calls).toHaveLength(REVISION_COUNT_MAX_REQUESTS);
    expect(p1.counts).toEqual([{ date: '2026-07-20', edits: 10000 }]);
    expect(p1.totalEdits).toBe(10000);
    expect(p1.countPeriodPartial).toBe(true);
    expect(p1.nextCursor).toBeDefined();

    const callsBeforeP2 = http.calls.length;
    const p2 = await svc.getRevisions(
      {
        title: 'High Churn Sandbox',
        language: 'en',
        direction: 'older',
        limit: 25,
        countBy: 'day',
        cursor: p1.nextCursor,
      },
      ctx,
    );
    const p2FirstParams = new URL(http.calls[callsBeforeP2]!.request.url).searchParams;
    expect(p2FirstParams.get('rvcontinue')).toBeTruthy();
    expect(p2.counts).toEqual([
      { date: '2026-07-20', edits: 1200 },
      { date: '2026-07-19', edits: 200 },
    ]);
    expect(p2.totalEdits).toBe(1400);
    expect(p2.countPeriodPartial).toBeUndefined();
    expect(p2.nextCursor).toBeUndefined();
  });

  it.each([{}, { user: 'Ada', tag: 'mw-undo' }])(
    'chains a single-period rvcontinue cursor into a boundary cursor and then finishes without losing or double-counting edits %o',
    async (filters) => {
      // 2026-07-20: 11,500 edits (>10,000), 2026-07-19: 9,000 edits, 2026-07-18: 500 edits
      const timestamps = [
        ...generateDayTimestamps('2026-07-18', 500, 0),
        ...generateDayTimestamps('2026-07-19', 9000, 0),
        ...generateDayTimestamps('2026-07-20', 11500, 0),
      ];
      const responder = buildTimestampResponder(timestamps, {
        pageid: 103,
        title: 'Chained Churn',
        fullurl: 'https://en.wikipedia.org/wiki/Chained_Churn',
      });

      const http = createFetchMock([
        { match: /en\.wikipedia\.org\/w\/api\.php/, respond: responder },
      ]);
      http.install();
      onTestFinished(() => http.restore());

      const svc = initService();
      const ctx = createMockContext();

      // Call 1: 20 reqs all inside 2026-07-20 -> partial rvcontinue cursor
      const c1 = await svc.getRevisions(
        {
          title: 'Chained Churn',
          language: 'en',
          direction: 'older',
          limit: 25,
          countBy: 'day',
          ...filters,
        },
        ctx,
      );
      expect(c1.counts).toEqual([{ date: '2026-07-20', edits: 10000 }]);
      expect(c1.countPeriodPartial).toBe(true);
      expect(c1.nextCursor).toBeDefined();

      // Call 2: 20 reqs = 1,500 remaining in 07-20 + 8,500 partial in 07-19 -> holds back 07-19 with boundary cursor
      const c2 = await svc.getRevisions(
        {
          title: 'Chained Churn',
          language: 'en',
          direction: 'older',
          limit: 25,
          countBy: 'day',
          cursor: c1.nextCursor,
          ...filters,
        },
        ctx,
      );
      expect(c2.counts).toEqual([{ date: '2026-07-20', edits: 1500 }]);
      expect(c2.countPeriodPartial).toBeUndefined();
      expect(c2.nextCursor).toBeDefined();

      // Call 3: boundary resume counts full 9,000 of 07-19 + 500 of 07-18 (19 requests) and finishes
      const c3 = await svc.getRevisions(
        {
          title: 'Chained Churn',
          language: 'en',
          direction: 'older',
          limit: 25,
          countBy: 'day',
          cursor: c2.nextCursor,
          ...filters,
        },
        ctx,
      );
      expect(c3.counts).toEqual([
        { date: '2026-07-19', edits: 9000 },
        { date: '2026-07-18', edits: 500 },
      ]);
      expect(c3.nextCursor).toBeUndefined();
      for (const page of [c1, c2, c3]) expect(page).toMatchObject(filters);
      for (const { request } of http.calls) {
        const params = new URL(request.url).searchParams;
        expect(params.get('rvuser')).toBe(filters.user ?? null);
        expect(params.get('rvtag')).toBe(filters.tag ?? null);
      }

      // Reconcile totals across all 3 pages
      const merged = new Map<string, number>();
      for (const page of [c1, c2, c3]) {
        for (const bucket of page.counts ?? []) {
          merged.set(bucket.date, (merged.get(bucket.date) ?? 0) + bucket.edits);
        }
      }
      expect([...merged.entries()]).toEqual([
        ['2026-07-20', 11500],
        ['2026-07-19', 9000],
        ['2026-07-18', 500],
      ]);
    },
  );

  it('handles empty window and 1-request prop=info subsecond-empty range in count_by mode', async () => {
    const http = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('prop') === 'info',
        respond: (req) => {
          const params = new URL(req.url).searchParams;
          expect([...params.keys()].some((k) => k.startsWith('rv'))).toBe(false);
          return Response.json({
            query: {
              pages: [
                {
                  pageid: 75845879,
                  title: '2026 FIFA World Cup final',
                  fullurl: 'https://en.wikipedia.org/wiki/2026_FIFA_World_Cup_final',
                },
              ],
            },
          });
        },
      },
      {
        match: (req) => new URL(req.url).searchParams.get('prop') === 'revisions|info',
        respond: Response.json({
          batchcomplete: true,
          query: {
            pages: [
              {
                pageid: 75845879,
                title: '2026 FIFA World Cup final',
                fullurl: 'https://en.wikipedia.org/wiki/2026_FIFA_World_Cup_final',
              },
            ],
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const ctx = createMockContext();

    const emptyWindow = await svc.getRevisions(
      {
        title: '2026 FIFA World Cup final',
        language: 'en',
        start: '2010-01-01',
        end: '2010-01-31',
        direction: 'older',
        limit: 25,
        countBy: 'day',
      },
      ctx,
    );
    expect(emptyWindow).toMatchObject({
      title: '2026 FIFA World Cup final',
      countBy: 'day',
      totalEdits: 0,
      counts: [],
      revisions: [],
    });
    expect(emptyWindow.nextCursor).toBeUndefined();

    const instant = '2019-06-16T03:07:13.5Z';
    const subsecondEmpty = await svc.getRevisions(
      {
        title: '2026 FIFA World Cup final',
        language: 'en',
        start: instant,
        end: instant,
        direction: 'older',
        limit: 501,
        user: 'Ada',
        tag: 'mw-undo',
        countBy: 'month',
      },
      ctx,
    );
    expect(subsecondEmpty).toMatchObject({
      title: '2026 FIFA World Cup final',
      user: 'Ada',
      tag: 'mw-undo',
      countBy: 'month',
      totalEdits: 0,
      counts: [],
      revisions: [],
    });
    expect(http.calls).toHaveLength(2);
  });

  it('handles redirects and near-match fallback cleanly on request 1 in count_by mode', async () => {
    const http = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('titles') === 'NYC',
        respond: Response.json({
          continue: { rvcontinue: '20261202000000|2', continue: '||info' },
          query: {
            redirects: [{ from: 'NYC', to: 'New York City', tofragment: 'History' }],
            pages: [
              {
                pageid: 645042,
                title: 'New York City',
                fullurl: 'https://en.wikipedia.org/wiki/New_York_City',
                revisions: [{ timestamp: '2026-12-08T00:29:38Z' }],
              },
            ],
          },
        }),
      },
      {
        match: (req) =>
          new URL(req.url).searchParams.get('titles') === 'New York City' &&
          new URL(req.url).searchParams.get('rvcontinue') === '20261202000000|2',
        respond: (req) => {
          expect(new URL(req.url).searchParams.get('prop')).toBe('revisions');
          return Response.json({
            batchcomplete: true,
            query: {
              pages: [
                {
                  pageid: 645042,
                  title: 'New York City',
                  revisions: [
                    { timestamp: '2026-12-02T07:24:09Z' },
                    { timestamp: '2026-12-02T07:23:33Z' },
                  ],
                },
              ],
            },
          });
        },
      },
      {
        match: (req) => new URL(req.url).searchParams.get('titles') === 'great seattle fire',
        respond: Response.json({
          query: { pages: [{ ns: 0, title: 'Great seattle fire', missing: true }] },
        }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('srwhat') === 'nearmatch',
        respond: Response.json({
          query: { search: [{ title: 'Great Seattle Fire' }] },
        }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('titles') === 'Great Seattle Fire',
        respond: Response.json({
          batchcomplete: true,
          query: {
            pages: [
              {
                pageid: 787457,
                title: 'Great Seattle Fire',
                fullurl: 'https://en.wikipedia.org/wiki/Great_Seattle_Fire',
                revisions: [{ timestamp: '2026-07-01T04:31:55Z' }],
              },
            ],
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = initService();
    const ctx = createMockContext();

    const redirected = await svc.getRevisions(
      {
        title: 'NYC',
        language: 'en',
        direction: 'older',
        limit: 25,
        countBy: 'day',
        tag: 'mw-reverted',
      },
      ctx,
    );
    expect(redirected).toMatchObject({
      title: 'New York City',
      redirectedFrom: 'NYC',
      redirectSection: 'History',
      url: 'https://en.wikipedia.org/wiki/New_York_City',
      totalEdits: 3,
      counts: [
        { date: '2026-12-08', edits: 1 },
        { date: '2026-12-02', edits: 2 },
      ],
      revisions: [],
    });

    const nearMatched = await svc.getRevisions(
      {
        title: 'great seattle fire',
        user: 'Ada',
        language: 'en',
        direction: 'older',
        limit: 25,
        countBy: 'day',
      },
      ctx,
    );
    expect(nearMatched).toMatchObject({
      title: 'Great Seattle Fire',
      matchedTitle: 'Great Seattle Fire',
      totalEdits: 1,
      counts: [{ date: '2026-07-01', edits: 1 }],
      revisions: [],
    });
    expect(
      http.calls.map(({ request }) => {
        const params = new URL(request.url).searchParams;
        return [params.get('rvuser'), params.get('rvtag')];
      }),
    ).toEqual([
      [null, 'mw-reverted'],
      [null, 'mw-reverted'],
      ['Ada', null],
      [null, null],
      ['Ada', null],
    ]);
  });

  it('propagates ctx.signal cancellation, enforces the shared loop deadline, and rejects duplicate rvcontinue or badcontinue mid-loop', async () => {
    const controller = new AbortController();
    let callCount = 0;
    const httpAbort = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php/,
        respond: () => {
          callCount += 1;
          controller.abort();
          return Response.json({
            continue: { rvcontinue: '20260719000000|10' },
            query: {
              pages: [
                {
                  pageid: 1,
                  title: 'Cat',
                  revisions: [{ timestamp: '2026-07-20T00:00:00Z' }],
                },
              ],
            },
          });
        },
      },
    ]);
    httpAbort.install();
    onTestFinished(() => httpAbort.restore());

    const svc = initService();
    await expect(
      svc.getRevisions(
        { title: 'Cat', language: 'en', direction: 'older', limit: 25, countBy: 'day' },
        { ...createMockContext(), signal: controller.signal },
      ),
    ).rejects.toThrow();
    expect(callCount).toBe(1);
    httpAbort.restore();

    // Shared loop deadline expiry between page 1 and page 2 (fake timers — no wall-clock sleep)
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const httpDeadline = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php/,
        respond: () => {
          vi.advanceTimersByTime(31_000);
          return Response.json({
            continue: { rvcontinue: '20260719000000|10' },
            query: {
              pages: [
                {
                  pageid: 1,
                  title: 'Cat',
                  revisions: [{ timestamp: '2026-07-20T00:00:00Z' }],
                },
              ],
            },
          });
        },
      },
    ]);
    httpDeadline.install();
    onTestFinished(() => httpDeadline.restore());

    await expect(
      svc.getRevisions(
        { title: 'Cat', language: 'en', direction: 'older', limit: 25, countBy: 'day' },
        createMockContext(),
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.Timeout });
    expect(httpDeadline.calls).toHaveLength(1);
    httpDeadline.restore();
    vi.useRealTimers();

    // Duplicate rvcontinue fails ServiceUnavailable without looping
    const httpDup = createFetchMock([
      {
        match: /en\.wikipedia\.org\/w\/api\.php/,
        respond: () =>
          Response.json({
            continue: { rvcontinue: '20260719000000|10' },
            query: {
              pages: [
                {
                  pageid: 1,
                  title: 'Cat',
                  revisions: [{ timestamp: '2026-07-20T00:00:00Z' }],
                },
              ],
            },
          }),
      },
    ]);
    httpDup.install();
    onTestFinished(() => httpDup.restore());

    await expect(
      svc.getRevisions(
        { title: 'Cat', language: 'en', direction: 'older', limit: 25, countBy: 'day' },
        createMockContext(),
      ),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    expect(httpDup.calls).toHaveLength(2);
    httpDup.restore();

    // Upstream badcontinue on page 2 fails invalid_cursor
    const httpBad = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('rvcontinue') === null,
        respond: Response.json({
          continue: { rvcontinue: 'bad|token' },
          query: {
            pages: [
              { pageid: 1, title: 'Cat', revisions: [{ timestamp: '2026-07-20T00:00:00Z' }] },
            ],
          },
        }),
      },
      {
        match: (req) => new URL(req.url).searchParams.get('rvcontinue') === 'bad|token',
        respond: Response.json({
          error: { code: 'badcontinue', info: 'Invalid continue param.' },
        }),
      },
    ]);
    httpBad.install();
    onTestFinished(() => httpBad.restore());

    await expect(
      svc.getRevisions(
        { title: 'Cat', language: 'en', direction: 'older', limit: 25, countBy: 'day' },
        createMockContext(),
      ),
    ).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_cursor', upstreamCode: 'badcontinue' },
    });
  });
});
