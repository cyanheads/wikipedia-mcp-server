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
  decodeRevisionsCursor,
  encodeRevisionsCursor,
  mapRevisionBounds,
  normalizeRevisionEntries,
  parseRevisionDateRange,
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
