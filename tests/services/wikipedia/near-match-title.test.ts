/**
 * @fileoverview Tests for near-match title resolution (#118) across the original seven title-taking read
 * tools and historical revision ownership verification.
 * @module tests/services/wikipedia/near-match-title.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { validateDefinitions } from '@cyanheads/mcp-ts-core/linter';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { logger } from '@cyanheads/mcp-ts-core/utils';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { wikipediaGetArticle } from '@/mcp-server/tools/definitions/wikipedia-get-article.tool.js';
import { wikipediaGetLanguages } from '@/mcp-server/tools/definitions/wikipedia-get-languages.tool.js';
import { wikipediaGetPageviews } from '@/mcp-server/tools/definitions/wikipedia-get-pageviews.tool.js';
import { wikipediaGetReferences } from '@/mcp-server/tools/definitions/wikipedia-get-references.tool.js';
import { wikipediaGetRevisions } from '@/mcp-server/tools/definitions/wikipedia-get-revisions.tool.js';
import { wikipediaGetSections } from '@/mcp-server/tools/definitions/wikipedia-get-sections.tool.js';
import { wikipediaGetSummary } from '@/mcp-server/tools/definitions/wikipedia-get-summary.tool.js';
import { quotedNotice } from '@/mcp-server/tools/utils/escape-markdown.js';
import {
  getWikipediaService,
  initWikipediaService,
} from '@/services/wikipedia/wikipedia-service.js';
import { readBackText } from '../../helpers/commonmark.js';
import { ZH_VARIANTS } from '../../helpers/zh-variants.js';

const EDITIONS = {
  en: 'https://en.wikipedia.org',
  fr: 'https://fr.wikipedia.org',
  uz: 'https://uz.wikipedia.org',
  zh: 'https://zh.wikipedia.org',
};

const TITLE_TOOLS = [
  wikipediaGetSummary,
  wikipediaGetArticle,
  wikipediaGetSections,
  wikipediaGetLanguages,
  wikipediaGetReferences,
  wikipediaGetRevisions,
  wikipediaGetPageviews,
] as const;

/** Verbatim Wikimedia `list=search&srwhat=nearmatch` payloads captured against live APIs. */
const FIXTURES = {
  greatSeattleFire: {
    batchcomplete: true,
    query: {
      search: [
        {
          ns: 0,
          title: 'Great Seattle Fire',
          pageid: 787457,
          size: 17606,
          wordcount: 2354,
          snippet: '',
          timestamp: '2026-07-01T04:31:55Z',
        },
      ],
    },
  },
  theGreatGatsby: {
    batchcomplete: true,
    query: {
      search: [
        {
          ns: 0,
          title: 'The great gatsby',
          pageid: 12786943,
          size: 60,
          wordcount: 7,
          snippet: '',
          timestamp: '2025-01-22T01:15:56Z',
        },
      ],
    },
  },
  theGreatGatsbyRedir: {
    batchcomplete: true,
    query: {
      redirects: [{ from: 'The great gatsby', to: 'The Great Gatsby' }],
      pages: [{ pageid: 76033, ns: 0, title: 'The Great Gatsby' }],
    },
  },
  wimbledon: {
    batchcomplete: true,
    query: {
      search: [
        {
          ns: 0,
          title: "2024 Wimbledon Championships – Men's singles",
          pageid: 76706983,
          size: 72841,
          wordcount: 10931,
          snippet: '',
          timestamp: '2026-10-15T09:16:08Z',
        },
      ],
    },
  },
  frSeattle: {
    batchcomplete: true,
    query: {
      search: [
        {
          ns: 0,
          title: 'Grand incendie de Seattle',
          pageid: 13041813,
          size: 967,
          wordcount: 142,
          snippet: '',
          timestamp: '2025-03-15T21:16:25Z',
        },
      ],
    },
  },
  namespaceNpov: {
    batchcomplete: true,
    query: {
      search: [
        {
          ns: 4,
          title: 'Wikipedia:Neutral point of view',
          pageid: 39805,
          size: 42343,
          wordcount: 6224,
          snippet: '',
          timestamp: '2026-12-13T16:07:33Z',
        },
      ],
    },
  },
  colonArticle: {
    batchcomplete: true,
    query: {
      search: [
        {
          ns: 0,
          title: 'Star Wars: The Empire Strikes Back',
          pageid: 645309,
          size: 88,
          wordcount: 12,
          snippet: '',
          timestamp: '2022-01-22T15:11:46Z',
        },
      ],
    },
  },
  uzAlNassr: {
    batchcomplete: true,
    query: {
      search: [
        {
          ns: 0,
          title: 'Al-Nassr',
          pageid: 324761,
          size: 61,
          wordcount: 8,
          snippet: '',
          timestamp: '2024-11-13T14:54:05Z',
        },
      ],
    },
  },
  emptyMiss: {
    batchcomplete: true,
    query: { search: [] as Array<{ title: string }> },
  },
};

const contentText = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((block) => block.text ?? '').join('\n');

const isNearMatch = (request: Request) => {
  const p = new URL(request.url).searchParams;
  return p.get('list') === 'search' && p.get('srwhat') === 'nearmatch';
};

beforeEach(() => {
  vi.restoreAllMocks();
  initWikipediaService({} as AppConfig, createInMemoryStorage(), 'test');
  vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
    hosts: EDITIONS,
    fetchedAt: '2026-12-22T00:00:00.000Z',
  });
});

/**
 * Install a configurable Wikimedia mock serving REST summary, Action API query/parse/nearmatch,
 * and Analytics Pageviews for a set of canonical pages, optional redirects, and nearmatch table.
 */
function installWikiMock(options: {
  pages: Record<
    string,
    {
      pageid: number;
      extract?: string;
      html?: string;
      disambiguation?: boolean;
      revid?: number;
      toc?: Array<{ index: string; number: string; line: string; hLevel: number; anchor?: string }>;
      langlinks?: Array<{ lang: string; title: string; url: string }>;
      revisions?: Array<{ revid: number; timestamp: string; user: string; comment: string }>;
      rvcontinue?: string;
      views?: Array<{ timestamp: string; views: number }>;
    }
  >;
  redirects?: Record<string, { to: string; tofragment?: string }>;
  nearMatches?: Record<string, unknown>;
  moveLogs?: Record<
    string,
    Array<{ logid: number; title: string; timestamp: string; params: { target_title: string } }>
  >;
  converted?: Record<string, string>;
}) {
  const resolveExact = (rawTitle: string, followRedirects: boolean) => {
    const base = (rawTitle.split('#', 1)[0] ?? '').replaceAll('_', ' ').trim();
    const convertedTo = options.converted?.[base];
    const normalized = convertedTo ?? (base ? base[0]!.toUpperCase() + base.slice(1) : '');
    const redir = followRedirects ? options.redirects?.[normalized] : undefined;
    const target = redir?.to ?? normalized;
    const page = options.pages[target];
    return {
      normalized,
      convertedTo,
      redirects: redir
        ? [
            {
              from: normalized,
              to: target,
              ...(redir.tofragment && { tofragment: redir.tofragment }),
            },
          ]
        : [],
      target,
      page,
    };
  };

  const http = createFetchMock([
    {
      match: () => true,
      respond: (request) => {
        const url = new URL(request.url);
        const p = url.searchParams;

        if (url.hostname === 'wikimedia.org') {
          const match = /\/per-article\/[^/]+\/[^/]+\/[^/]+\/([^/]+)\//.exec(url.pathname);
          const article = match ? decodeURIComponent(match[1]!).replaceAll('_', ' ') : '';
          const page = options.pages[article];
          if (!page?.views)
            return Response.json({ status: 404, title: 'Not found.' }, { status: 404 });
          return Response.json({ items: page.views });
        }

        if (url.pathname.includes('/api/rest_v1/page/summary/')) {
          const rawTitle = decodeURIComponent(
            url.pathname.slice(url.pathname.indexOf('/page/summary/') + '/page/summary/'.length),
          ).replaceAll('_', ' ');
          const res = resolveExact(rawTitle, true);
          if (!res.page) {
            return Response.json({ title: 'Not found.', status: 404 }, { status: 404 });
          }
          return Response.json({
            type: res.page.disambiguation ? 'disambiguation' : 'standard',
            title: res.target,
            pageid: res.page.pageid,
            extract: res.page.extract ?? 'Summary text.',
            extract_html: `<p>${res.page.extract ?? 'Summary text.'}</p>`,
            content_urls: {
              desktop: {
                page: `${url.origin}/wiki/${encodeURIComponent(res.target.replaceAll(' ', '_'))}`,
              },
            },
            revision: String(res.page.revid ?? 1001),
            timestamp: '2026-10-01T00:00:00Z',
          });
        }

        if (p.get('meta') === 'siteinfo') {
          return Response.json({
            query: { general: { variants: ZH_VARIANTS.map((code) => ({ code })) } },
          });
        }

        if (p.get('list') === 'search' && p.get('srwhat') === 'nearmatch') {
          const srsearch = p.get('srsearch') ?? '';
          const hit = options.nearMatches?.[srsearch];
          return Response.json(hit ?? FIXTURES.emptyMiss);
        }

        if (p.get('list') === 'logevents' && p.get('letype') === 'move') {
          const letitle = p.get('letitle') ?? '';
          return Response.json({
            batchcomplete: true,
            query: { logevents: options.moveLogs?.[letitle] ?? [] },
          });
        }

        if (p.get('action') === 'parse') {
          const oldid = p.get('oldid');
          if (oldid) {
            const revNum = Number(oldid);
            const found = Object.entries(options.pages).find(([, entry]) => entry.revid === revNum);
            if (!found) {
              return Response.json({
                error: { code: 'nosuchrevid', info: `No revision ${oldid}` },
              });
            }
            const [target, page] = found;
            return Response.json({
              parse: {
                title: target,
                pageid: page.pageid,
                revid: revNum,
                text:
                  page.html ??
                  '<p>Historical body.</p><ol class="references"><li id="cite_note-1"><span class="reference-text">Source 1.</span></li></ol>',
                tocdata: {
                  sections: page.toc ?? [
                    { index: '1', number: '1', line: 'History', hLevel: 2, anchor: 'History' },
                  ],
                },
                categories: [],
                properties: page.disambiguation ? { disambiguation: '' } : {},
              },
            });
          }
          const pageParam = p.get('page') ?? '';
          const res = resolveExact(pageParam, p.get('redirects') === 'true');
          if (!res.page) {
            return Response.json({
              error: { code: 'missingtitle', info: "The page you specified doesn't exist." },
            });
          }
          return Response.json({
            parse: {
              title: res.target,
              pageid: res.page.pageid,
              revid: res.page.revid ?? 1001,
              redirects: res.redirects,
              text:
                res.page.html ??
                res.page.extract ??
                '<p>Lead text.<sup class="reference"><a href="#cite_note-1">[1]</a></sup></p><ol class="references"><li id="cite_note-1"><span class="reference-text">Source 1.</span></li></ol>',
              tocdata: {
                sections: res.page.toc ?? [
                  { index: '1', number: '1', line: 'History', hLevel: 2, anchor: 'History' },
                ],
              },
              categories: [],
              properties: res.page.disambiguation ? { disambiguation: '' } : {},
            },
          });
        }

        if (p.get('action') === 'query') {
          if (p.has('revids')) {
            const revNum = Number(p.get('revids'));
            const found = Object.entries(options.pages).find(
              ([, entry]) => (entry.revid ?? 1001) === revNum,
            );
            if (!found) {
              return Response.json({
                batchcomplete: true,
                query: { badrevids: { [String(revNum)]: { revid: revNum } } },
              });
            }
            const [target, page] = found;
            return Response.json({
              batchcomplete: true,
              query: {
                pages: [
                  {
                    pageid: page.pageid,
                    ns: 0,
                    title: target,
                    fullurl: `${url.origin}/wiki/${encodeURIComponent(target.replaceAll(' ', '_'))}`,
                    revisions: [{ revid: revNum, timestamp: '2026-10-01T00:00:00Z' }],
                  },
                ],
              },
            });
          }
          const titlesParam = p.get('titles') ?? '';
          const res = resolveExact(titlesParam, p.get('redirects') === 'true');
          const normalizedArr =
            res.normalized && res.normalized !== titlesParam
              ? [{ from: titlesParam, to: res.normalized }]
              : undefined;
          const convertedArr = res.convertedTo
            ? [{ from: titlesParam, to: res.convertedTo }]
            : undefined;
          if (!res.page) {
            return Response.json({
              batchcomplete: true,
              query: {
                ...(normalizedArr && { normalized: normalizedArr }),
                ...(convertedArr && { converted: convertedArr }),
                pages: [{ ns: 0, title: res.target, missing: true }],
              },
            });
          }
          return Response.json({
            batchcomplete: true,
            ...(res.page.rvcontinue && !p.has('rvcontinue')
              ? { continue: { rvcontinue: res.page.rvcontinue, continue: '||' } }
              : {}),
            query: {
              ...(normalizedArr && { normalized: normalizedArr }),
              ...(convertedArr && { converted: convertedArr }),
              ...(res.redirects.length && { redirects: res.redirects }),
              pages: [
                {
                  pageid: res.page.pageid,
                  ns: 0,
                  title: res.target,
                  extract:
                    res.page.extract !== undefined ? res.page.extract : '<p>Full article text.</p>',
                  fullurl: `${url.origin}/wiki/${encodeURIComponent(res.target.replaceAll(' ', '_'))}`,
                  revisions: res.page.revisions ?? [
                    {
                      revid: res.page.revid ?? 1001,
                      timestamp: '2026-10-01T00:00:00Z',
                      user: 'Editor',
                      comment: 'Init',
                    },
                  ],
                  ...(res.page.disambiguation ? { pageprops: { disambiguation: '' } } : {}),
                  langlinks: res.page.langlinks ?? [
                    {
                      lang: 'fr',
                      title: 'Grand incendie de Seattle',
                      url: 'https://fr.wikipedia.org/wiki/Grand_incendie_de_Seattle',
                    },
                  ],
                },
              ],
            },
          });
        }

        return Response.json({ error: { code: 'badrequest' } }, { status: 400 });
      },
    },
  ]);
  http.install();
  onTestFinished(() => http.restore());
  return http;
}

describe('characterization — existing exact, redirect, invalid, blank, empty-extract, and follow_redirects:false paths', () => {
  it('makes zero nearmatch requests for exact titles and existing redirects across all 7 tools', async () => {
    const http = installWikiMock({
      pages: {
        'Great Seattle Fire': {
          pageid: 787457,
          revid: 1361971405,
          views: [{ timestamp: '2026070100', views: 50 }],
        },
      },
      redirects: {
        'Seattle fire': { to: 'Great Seattle Fire' },
      },
    });

    for (const title of ['Great Seattle Fire', 'Seattle fire']) {
      await runToolContract(wikipediaGetSummary, { title });
      await runToolContract(wikipediaGetArticle, { title });
      await runToolContract(wikipediaGetArticle, { title, section_index: 0 });
      await runToolContract(wikipediaGetSections, { title });
      await runToolContract(wikipediaGetLanguages, { title });
      await runToolContract(wikipediaGetReferences, { title });
      await runToolContract(wikipediaGetRevisions, { title });
      await runToolContract(wikipediaGetPageviews, {
        title,
        start: '2026-07-01',
        end: '2026-07-01',
      });
    }

    expect(http.calls.filter(({ request }) => isNearMatch(request))).toHaveLength(0);
  });

  it('never invokes nearmatch for blank titles or invalid_title inputs across all 7 tools', async () => {
    const http = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'query',
        respond: (req) => {
          const title = new URL(req.url).searchParams.get('titles') ?? '';
          if (title.startsWith('Special:')) {
            return Response.json({ query: { pages: [{ ns: -1, title, special: true }] } });
          }
          if (title.startsWith('wikt:')) {
            return Response.json({ query: { interwiki: [{ title, iw: 'wikt' }] } });
          }
          return Response.json({
            query: { pages: [{ title, invalid: true, invalidreason: 'Empty title' }] },
          });
        },
      },
      {
        match: (req) => new URL(req.url).searchParams.get('action') === 'parse',
        respond: (req) => {
          const page = new URL(req.url).searchParams.get('page') ?? '';
          if (page.startsWith('Special:')) {
            return Response.json({ error: { code: 'pagecannotexist', info: 'Special page' } });
          }
          return Response.json({ error: { code: 'invalidtitle', info: 'Bad title' } });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    for (const bad of ['   ', 'A<B', 'Cat|Dog', 'Special:RecentChanges', 'wikt:cat', 'Talk:']) {
      for (const toolDef of TITLE_TOOLS) {
        const extra =
          toolDef === wikipediaGetPageviews ? { start: '2026-07-01', end: '2026-07-01' } : {};
        const res = await runToolContract(toolDef as never, { title: bad, ...extra } as never);
        expect(res.isError).toBe(true);
      }
    }
    expect(http.calls.filter(({ request }) => isNearMatch(request))).toHaveLength(0);
  });

  it('does not invoke nearmatch when an existing en full article has empty readable content', async () => {
    const http = installWikiMock({
      pages: { 'Empty Page': { pageid: 55, extract: '<p>   </p>' } },
      nearMatches: { 'Empty Page': FIXTURES.greatSeattleFire },
    });

    const res = await runToolContract(wikipediaGetArticle, { title: 'Empty Page' });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'not_found' } },
    });
    expect(http.calls).toHaveLength(1);
    expect(http.calls.filter(({ request }) => isNearMatch(request))).toHaveLength(0);
  });

  it('skips nearmatch on wikipedia_get_pageviews when follow_redirects is false', async () => {
    const http = installWikiMock({
      pages: {
        'Great Seattle Fire': {
          pageid: 787457,
          views: [{ timestamp: '2026070100', views: 99 }],
        },
      },
      nearMatches: { 'great seattle fire': FIXTURES.greatSeattleFire },
    });

    const res = await runToolContract(wikipediaGetPageviews, {
      title: 'great seattle fire',
      start: '2026-07-01',
      end: '2026-07-01',
      follow_redirects: false,
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      title: 'Great seattle fire',
      total: 0,
    });
    expect(http.calls).toHaveLength(2);
    expect(http.calls.filter(({ request }) => isNearMatch(request))).toHaveLength(0);
  });
});

describe('near-match title resolution (#118) — all 7 title-taking tools', () => {
  it('wires enrichmentTrailer.notice.render = quotedNotice and passes MCP linter on all 7 tools', () => {
    for (const toolDef of TITLE_TOOLS) {
      expect(toolDef.enrichmentTrailer?.notice?.render).toBe(quotedNotice);
    }
    const report = validateDefinitions({ tools: [...TITLE_TOOLS] });
    expect(report.passed).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });

  it.each([
    {
      name: 'wikipedia_get_summary',
      run: () => runToolContract(wikipediaGetSummary, { title: 'great seattle fire' }),
      titleKey: 'title',
      expectedCalls: 3, // REST 404 + nearmatch + REST 200 (0 summaryRedirect)
    },
    {
      name: 'wikipedia_get_article (full)',
      run: () => runToolContract(wikipediaGetArticle, { title: 'great seattle fire' }),
      titleKey: 'title',
      expectedCalls: 4, // parse miss + nearmatch + parse hit + revids metadata
    },
    {
      name: 'wikipedia_get_article (section_index: 0)',
      run: () =>
        runToolContract(wikipediaGetArticle, { title: 'great seattle fire', section_index: 0 }),
      titleKey: 'title',
      expectedCalls: 5, // parse miss + parallel disambig miss + nearmatch + parse hit + disambig re-lookup
    },
    {
      name: 'wikipedia_get_sections',
      run: () => runToolContract(wikipediaGetSections, { title: 'great seattle fire' }),
      titleKey: 'title',
      expectedCalls: 5, // parse miss + parallel flagged miss + nearmatch + parse hit + flagged re-lookup
    },
    {
      name: 'wikipedia_get_languages',
      run: () => runToolContract(wikipediaGetLanguages, { title: 'great seattle fire' }),
      titleKey: 'source_title',
      expectedCalls: 3, // query miss + nearmatch + query hit
    },
    {
      name: 'wikipedia_get_references',
      run: () => runToolContract(wikipediaGetReferences, { title: 'great seattle fire' }),
      titleKey: 'title',
      expectedCalls: 5, // parse miss + parallel flagged miss + nearmatch + parse hit + flagged re-lookup
    },
    {
      name: 'wikipedia_get_revisions',
      run: () => runToolContract(wikipediaGetRevisions, { title: 'great seattle fire' }),
      titleKey: 'title',
      expectedCalls: 3, // query miss + nearmatch + query hit
    },
    {
      name: 'wikipedia_get_pageviews',
      run: () =>
        runToolContract(wikipediaGetPageviews, {
          title: 'great seattle fire',
          start: '2026-07-01',
          end: '2026-07-01',
        }),
      titleKey: 'title',
      expectedCalls: 4, // query miss + nearmatch + query hit + Analytics
    },
  ])(
    'resolves "great seattle fire" → "Great Seattle Fire" with notice and no redirected_from on $name',
    async ({ run, titleKey, expectedCalls }) => {
      const http = installWikiMock({
        pages: {
          'Great Seattle Fire': {
            pageid: 787457,
            revid: 1361971405,
            extract: '<p>The Great Seattle Fire occurred on June 6, 1889.</p>',
            views: [{ timestamp: '2026070100', views: 120 }],
          },
        },
        nearMatches: { 'great seattle fire': FIXTURES.greatSeattleFire },
      });

      const res = await run();
      expect(res.isError).toBeFalsy();
      const out = res.structuredContent as Record<string, unknown>;
      expect(out[titleKey]).toBe('Great Seattle Fire');
      expect(out).not.toHaveProperty('redirected_from');
      expect(typeof out.notice).toBe('string');
      expect(out.notice).toContain('great seattle fire');
      expect(out.notice).toContain('Great Seattle Fire');
      // Section read must NOT emit a spurious disambiguation-unchecked notice.
      expect(out.notice).not.toContain('could not be checked');
      expect(contentText(res)).toContain(quotedNotice(out.notice));
      expect(http.calls).toHaveLength(expectedCalls);
      expect(http.calls.filter(({ request }) => isNearMatch(request))).toHaveLength(1);
    },
  );

  it.each([
    {
      name: 'wikipedia_get_summary',
      run: () => runToolContract(wikipediaGetSummary, { title: 'THE GREAT GATSBY' }),
      hasRedirectField: true,
      titleKey: 'title',
      expectedCalls: 4, // REST 404 + nearmatch + REST 200 + summaryRedirect("The great gatsby")
    },
    {
      name: 'wikipedia_get_article (full)',
      run: () => runToolContract(wikipediaGetArticle, { title: 'THE GREAT GATSBY' }),
      hasRedirectField: true,
      titleKey: 'title',
      expectedCalls: 4, // parse miss + nearmatch + parse hit + revids metadata
    },
    {
      name: 'wikipedia_get_sections',
      run: () => runToolContract(wikipediaGetSections, { title: 'THE GREAT GATSBY' }),
      hasRedirectField: true,
      titleKey: 'title',
      expectedCalls: 5, // parse miss + parallel flagged miss + nearmatch + parse hit + flagged re-lookup
    },
    {
      name: 'wikipedia_get_languages',
      run: () => runToolContract(wikipediaGetLanguages, { title: 'THE GREAT GATSBY' }),
      hasRedirectField: false,
      titleKey: 'source_title',
      expectedCalls: 3,
    },
    {
      name: 'wikipedia_get_references',
      run: () => runToolContract(wikipediaGetReferences, { title: 'THE GREAT GATSBY' }),
      hasRedirectField: true,
      titleKey: 'title',
      expectedCalls: 5, // parse miss + parallel flagged miss + nearmatch + parse hit + flagged re-lookup
    },
    {
      name: 'wikipedia_get_revisions',
      run: () => runToolContract(wikipediaGetRevisions, { title: 'THE GREAT GATSBY' }),
      hasRedirectField: true,
      titleKey: 'title',
      expectedCalls: 3,
    },
    {
      name: 'wikipedia_get_pageviews',
      run: () =>
        runToolContract(wikipediaGetPageviews, {
          title: 'THE GREAT GATSBY',
          start: '2026-07-01',
          end: '2026-07-01',
        }),
      hasRedirectField: true,
      titleKey: 'title',
      expectedCalls: 5, // query miss + nearmatch + query hit + Analytics + move-log
    },
  ])(
    'resolves redirect hit "THE GREAT GATSBY" → "The great gatsby" → "The Great Gatsby" on $name',
    async ({ run, hasRedirectField, titleKey, expectedCalls }) => {
      const http = installWikiMock({
        pages: {
          'The Great Gatsby': {
            pageid: 76033,
            revid: 2002,
            extract: '<p>A 1925 novel by F. Scott Fitzgerald.</p>',
            views: [{ timestamp: '2026070100', views: 500 }],
          },
        },
        redirects: {
          'The great gatsby': { to: 'The Great Gatsby' },
        },
        nearMatches: { 'THE GREAT GATSBY': FIXTURES.theGreatGatsby },
      });

      const res = await run();
      expect(res.isError).toBeFalsy();
      const out = res.structuredContent as Record<string, unknown>;
      expect(out[titleKey]).toBe('The Great Gatsby');
      if (hasRedirectField) {
        expect(out.redirected_from).toBe('The great gatsby');
      }
      expect(out.notice).toContain('THE GREAT GATSBY');
      expect(out.notice).toContain('The great gatsby');
      expect(out.notice).not.toContain('could not be checked');
      expect(contentText(res)).toContain(quotedNotice(out.notice));
      expect(http.calls).toHaveLength(expectedCalls);
    },
  );

  it.each([
    ['fr', 'grand incendie de seattle', 'Grand incendie de Seattle', FIXTURES.frSeattle],
    [
      'en',
      "2024 wimbledon championships – men's singles",
      "2024 Wimbledon Championships – Men's singles",
      FIXTURES.wimbledon,
    ],
    ['en', 'great-seattle fire', 'Great Seattle Fire', FIXTURES.greatSeattleFire],
    ['en', 'grèat seattle fire', 'Great Seattle Fire', FIXTURES.greatSeattleFire],
    ['en', 'great seattle fire#Aftermath', 'Great Seattle Fire', FIXTURES.greatSeattleFire],
    ['en', 'great_seattle_fire', 'Great Seattle Fire', FIXTURES.greatSeattleFire],
    [
      'en',
      'wikipedia:neutral point of view',
      'Wikipedia:Neutral point of view',
      FIXTURES.namespaceNpov,
    ],
    [
      'en',
      'star wars: the empire strikes back',
      'Star Wars: The Empire Strikes Back',
      FIXTURES.colonArticle,
    ],
  ] as const)(
    'resolves live-probed near-match form (%s "%s" → "%s") on summary and article',
    async (language, requested, expected, fixture) => {
      installWikiMock({
        pages: { [expected]: { pageid: 100, extract: '<p>Body.</p>' } },
        nearMatches: { [requested]: fixture },
      });

      const summary = await runToolContract(wikipediaGetSummary, { title: requested, language });
      expect(summary.isError).toBeFalsy();
      expect(summary.structuredContent).toMatchObject({
        title: expected,
        notice: expect.stringContaining(expected),
      });

      const article = await runToolContract(wikipediaGetArticle, { title: requested, language });
      expect(article.isError).toBeFalsy();
      expect(article.structuredContent).toMatchObject({
        title: expected,
        notice: expect.stringContaining(expected),
      });
    },
  );
});

describe('guards, degradation, cancellation, and edge compositions (#118)', () => {
  it('skips retry on self-match (uz "al-Nassr" and "Al-Nassr" → "Al-Nassr") with 0 retries after nearmatch', async () => {
    for (const inputTitle of ['Al-Nassr', 'al-Nassr']) {
      const http = installWikiMock({
        pages: {},
        nearMatches: { [inputTitle]: FIXTURES.uzAlNassr },
      });

      const sections = await runToolContract(wikipediaGetSections, {
        title: inputTitle,
        language: 'uz',
      });
      expect(sections.isError).toBe(true);
      expect(sections.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'not_found' } },
      });
      // parse miss + #102 query + nearmatch = 3 non-flagged calls (plus 1 parallel prop=flagged), 0 retry parse calls!
      expect(
        http.calls
          .filter((c) => new URL(c.request.url).searchParams.get('prop') !== 'flagged')
          .map((c) => new URL(c.request.url).searchParams.get('action')),
      ).toEqual(['parse', 'query', 'query']);
      expect(http.calls.filter(({ request }) => isNearMatch(request))).toHaveLength(1);
    }
  });

  it('caps retry at 1 when a different-cased nearmatch is a broken redirect (uz "al-nassr" → "Al-Nassr")', async () => {
    const http = installWikiMock({
      pages: {},
      nearMatches: { 'al-nassr': FIXTURES.uzAlNassr },
    });

    const sections = await runToolContract(wikipediaGetSections, {
      title: 'al-nassr',
      language: 'uz',
    });
    expect(sections.isError).toBe(true);
    expect(sections.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'not_found' } },
    });
    // parse miss + #102 query + nearmatch + 1 retry parse (plus 1 parallel prop=flagged; no second #102 lookup, no second nearmatch)
    expect(
      http.calls
        .filter((c) => new URL(c.request.url).searchParams.get('prop') !== 'flagged')
        .map((c) => new URL(c.request.url).searchParams.get('action')),
    ).toEqual(['parse', 'query', 'query', 'parse']);
    expect(http.calls.filter(({ request }) => isNearMatch(request))).toHaveLength(1);
  });

  it('skips retry when nearmatch returns a #102-converted spelling already tried', async () => {
    const http = createFetchMock([
      {
        match: () => true,
        respond: (req) => {
          const p = new URL(req.url).searchParams;
          if (p.get('action') === 'parse') {
            return Response.json({ error: { code: 'missingtitle' } });
          }
          if (p.get('list') === 'search' && p.get('srwhat') === 'nearmatch') {
            return Response.json({
              batchcomplete: true,
              query: { search: [{ ns: 0, title: '已刪除', pageid: 999 }] },
            });
          }
          return Response.json({
            query: { converted: [{ from: '電磁感應', to: '已刪除' }] },
          });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const res = await runToolContract(wikipediaGetSections, {
      title: '電磁感應',
      language: 'zh',
    });
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'not_found' } },
    });
    // parse(電磁感應) + query(#102 → 已刪除) + parse(已刪除) + nearmatch(→ 已刪除, skipped!), plus 1 parallel prop=flagged
    expect(
      http.calls
        .filter((c) => new URL(c.request.url).searchParams.get('prop') !== 'flagged')
        .map((c) => new URL(c.request.url).searchParams.get('action')),
    ).toEqual(['parse', 'query', 'parse', 'query']);
  });

  it.each(['zzqqxxyyvv', 'great seattle fires'])(
    'keeps genuine miss "%s" as not_found with +1 nearmatch call and 0 retries',
    async (missingTitle) => {
      const http = installWikiMock({
        pages: { 'Great Seattle Fire': { pageid: 787457 } },
        nearMatches: { [missingTitle]: FIXTURES.emptyMiss },
      });

      const res = await runToolContract(wikipediaGetSummary, { title: missingTitle });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'not_found' } },
      });
      expect(http.calls).toHaveLength(2);
      expect(http.calls.filter(({ request }) => isNearMatch(request))).toHaveLength(1);
    },
  );

  it.each([
    ['HTTP 500', () => Response.json({ error: 'boom' }, { status: 500 })],
    ['HTTP 429', () => Response.json({ error: 'rate' }, { status: 429 })],
    [
      'API error envelope',
      () => Response.json({ error: { code: 'search-disabled', info: 'Off' } }),
    ],
    ['malformed empty object', () => Response.json({})],
    ['malformed non-array search', () => Response.json({ query: { search: 'bad' } })],
  ] as const)(
    'degrades nearmatch failure (%s) cleanly to not_found with 0 retries',
    async (_label, respondNearMatch) => {
      const warnSpy = vi.spyOn(logger, 'warning').mockImplementation(() => undefined);
      onTestFinished(() => warnSpy.mockRestore());

      let nearMatchCalls = 0;
      const http = createFetchMock([
        {
          match: isNearMatch,
          respond: () => {
            nearMatchCalls += 1;
            return respondNearMatch();
          },
        },
        {
          match: () => true,
          respond: () => Response.json({ title: 'Not found.', status: 404 }, { status: 404 }),
        },
      ]);
      http.install();
      onTestFinished(() => http.restore());

      const res = await runToolContract(wikipediaGetSummary, { title: 'great seattle fire' });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'not_found' } },
      });
      expect(nearMatchCalls).toBe(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
    },
  );

  it('bounds nearmatch to 5 s with no retries and degrades cleanly to not_found on timeout', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const warnSpy = vi.spyOn(logger, 'warning').mockImplementation(() => undefined);
    onTestFinished(() => warnSpy.mockRestore());

    let nearMatchSignal: AbortSignal | undefined;
    const http = createFetchMock([
      {
        match: isNearMatch,
        respond: (req) => {
          nearMatchSignal = req.signal;
          return new Promise<Response>((_resolve, reject) => {
            req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true });
          });
        },
      },
      {
        match: () => true,
        respond: () => Response.json({ title: 'Not found.', status: 404 }, { status: 404 }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const startedAt = Date.now();
    const pending = runToolContract(wikipediaGetSummary, { title: 'great seattle fire' });
    await vi.runAllTimersAsync();
    const res = await pending;
    expect(Date.now() - startedAt).toBe(5_000);
    expect(nearMatchSignal?.aborted).toBe(true);
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'not_found' } },
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('propagates caller cancellation during nearmatch instead of degrading to not_found', async () => {
    const caller = new AbortController();
    const http = createFetchMock([
      {
        match: isNearMatch,
        respond: () => {
          caller.abort(new DOMException('Caller cancelled', 'AbortError'));
          throw caller.signal.reason;
        },
      },
      {
        match: () => true,
        respond: () => Response.json({ title: 'Not found.', status: 404 }, { status: 404 }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const res = await runToolContract(
      wikipediaGetSummary,
      { title: 'great seattle fire' },
      { context: { signal: caller.signal } },
    );
    expect(res.isError).toBe(true);
    expect(res.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
  });

  it('re-runs lookupDisambiguation on matchedTitle and flags a mis-cased disambiguation section read', async () => {
    installWikiMock({
      pages: {
        'Mercury (Disambiguation)': {
          pageid: 19007,
          revid: 9001,
          disambiguation: true,
          html: '<p>Mercury may refer to several topics.</p>',
        },
      },
      nearMatches: {
        'mercury (disambiguation)': {
          batchcomplete: true,
          query: { search: [{ ns: 0, title: 'Mercury (Disambiguation)', pageid: 19007 }] },
        },
      },
    });

    const res = await runToolContract(wikipediaGetArticle, {
      title: 'mercury (disambiguation)',
      section_index: 0,
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      title: 'Mercury (Disambiguation)',
      page_type: 'disambiguation',
      notice: expect.stringContaining('disambiguation page'),
    });
    const notice = (res.structuredContent as { notice: string }).notice;
    expect(notice).toContain('mercury (disambiguation)');
    expect(notice).toContain('Mercury (Disambiguation)');
    expect(notice).not.toContain('could not be checked');
  });

  it('retries both REST summary and parallel variant extract with matchedTitle on getSummary', async () => {
    const http = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('meta') === 'siteinfo',
        respond: () =>
          Response.json({
            query: { general: { variants: ZH_VARIANTS.map((code) => ({ code })) } },
          }),
      },
      {
        match: isNearMatch,
        respond: () =>
          Response.json({
            batchcomplete: true,
            query: { search: [{ ns: 0, title: 'Great Seattle Fire', pageid: 787457 }] },
          }),
      },
      {
        match: (req) => new URL(req.url).pathname.includes('/page/summary/'),
        respond: (req) => {
          if (req.url.includes('Great_Seattle_Fire')) {
            return Response.json({
              type: 'standard',
              title: 'Great Seattle Fire',
              pageid: 787457,
              extract: 'Stored summary.',
              extract_html: '<p>Stored summary.</p>',
            });
          }
          return Response.json({ title: 'Not found.', status: 404 }, { status: 404 });
        },
      },
      {
        match: (req) => new URL(req.url).searchParams.get('prop') === 'extracts',
        respond: (req) => {
          const t = new URL(req.url).searchParams.get('titles');
          if (t === 'Great Seattle Fire') {
            return Response.json({
              query: {
                pages: [
                  {
                    pageid: 787457,
                    title: 'Great Seattle Fire',
                    extract: '<p>Converted zh-tw lead.</p>',
                  },
                ],
              },
            });
          }
          return Response.json({ query: { pages: [{ title: t, missing: true }] } });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const res = await runToolContract(wikipediaGetSummary, {
      title: 'great seattle fire',
      language: 'zh',
      variant: 'zh-tw',
    });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      title: 'Great Seattle Fire',
      extract: 'Converted zh-tw lead.',
      variant: 'zh-tw',
      notice: expect.stringContaining('Great Seattle Fire'),
    });
    const extractCalls = http.calls.filter(
      ({ request }) => new URL(request.url).searchParams.get('prop') === 'extracts',
    );
    expect(
      extractCalls.some(
        ({ request }) => new URL(request.url).searchParams.get('titles') === 'Great Seattle Fire',
      ),
    ).toBe(true);
  });

  it('passes matchedTitle to zero-TOC getArticleFull fallback inside getSections without extra miss', async () => {
    const http = installWikiMock({
      pages: {
        'Great Seattle Fire': {
          pageid: 787457,
          revid: 1361971405,
          toc: [],
          extract: '<p>Lead.</p><h2>Early Seattle</h2><p>Details.</p>',
        },
      },
      nearMatches: { 'great seattle fire': FIXTURES.greatSeattleFire },
    });

    const res = await runToolContract(wikipediaGetSections, { title: 'great seattle fire' });
    expect(res.isError).toBeFalsy();
    expect(res.structuredContent).toMatchObject({
      title: 'Great Seattle Fire',
      notice: expect.stringContaining('Great Seattle Fire'),
    });
    // parse miss + parallel flagged miss + nearmatch + parse hit (empty toc) + flagged re-lookup + getArticleFull("Great Seattle Fire") = 6 calls, 1 nearmatch, 0 revids
    expect(http.calls).toHaveLength(6);
    expect(http.calls.filter(({ request }) => isNearMatch(request))).toHaveLength(1);
  });

  it('composes #118 spelling-match notice with #120 full_text: true on wikipedia_get_article without emitting #119 empty-section notice', async () => {
    const bigBody = 'Seattle burned through Pioneer Square. '.repeat(2_500);
    installWikiMock({
      pages: {
        'Great Seattle Fire': {
          pageid: 787457,
          revid: 1361971405,
          extract: `<p>Lead.</p><h2>History</h2><p>${bigBody}</p><h2>Statistics</h2><h2>References</h2>`,
        },
      },
      nearMatches: { 'great seattle fire': FIXTURES.greatSeattleFire },
    });

    const res = await runToolContract(wikipediaGetArticle, {
      title: 'great seattle fire',
      full_text: true,
    });
    expect(res.isError).toBeFalsy();
    const out = res.structuredContent as { title: string; truncated: boolean; notice: string };
    expect(out.title).toBe('Great Seattle Fire');
    expect(out.truncated).toBe(false);
    expect(out.notice).toContain('great seattle fire');
    expect(out.notice).toContain('Great Seattle Fire');
    expect(out.notice).not.toContain('no text in a full read');
    expect(contentText(res)).toContain(quotedNotice(out.notice));
  });

  it('composes #118 spelling-match notice with #117 move-log notice on wikipedia_get_pageviews', async () => {
    installWikiMock({
      pages: {
        'Tobacco tax': {
          pageid: 81878953,
          views: [{ timestamp: '2026110100', views: 144 }],
        },
      },
      redirects: {
        'Tobacco taxation': { to: 'Tobacco tax' },
      },
      nearMatches: {
        'TOBACCO TAXATION': {
          batchcomplete: true,
          query: { search: [{ ns: 0, title: 'Tobacco taxation', pageid: 18993449 }] },
        },
      },
      moveLogs: {
        'Tobacco taxation': [
          {
            logid: 187990796,
            title: 'Tobacco taxation',
            timestamp: '2026-11-19T21:05:21Z',
            params: { target_title: 'Tobacco tax' },
          },
        ],
      },
    });

    const res = await runToolContract(wikipediaGetPageviews, {
      title: 'TOBACCO TAXATION',
      start: '2026-11-01',
      end: '2026-11-30',
      granularity: 'monthly',
    });
    expect(res.isError).toBeFalsy();
    const out = res.structuredContent as {
      title: string;
      redirected_from: string;
      notice: string;
    };
    expect(out.title).toBe('Tobacco tax');
    expect(out.redirected_from).toBe('Tobacco taxation');
    expect(out.notice).toContain('TOBACCO TAXATION');
    expect(out.notice).toContain('Tobacco taxation');
    expect(out.notice).toContain('moved to "Tobacco tax" on 2026-11-19');
    expect(contentText(res)).toContain(quotedNotice(out.notice));
  });

  it('verifies historical revision_id ownership via nearmatch for canonical, redirect, and mismatch', async () => {
    const http = installWikiMock({
      pages: {
        'Great Seattle Fire': { pageid: 787457, revid: 1361971405 },
        'The Great Gatsby': { pageid: 76033, revid: 2002 },
        Seattle: { pageid: 26690, revid: 3003 },
      },
      redirects: {
        'The great gatsby': { to: 'The Great Gatsby' },
      },
      nearMatches: {
        'great seattle fire': FIXTURES.greatSeattleFire,
        'THE GREAT GATSBY': FIXTURES.theGreatGatsby,
      },
    });

    // 1. Mis-cased canonical + valid revision_id: 3 calls (oldid parse + query miss + nearmatch; 0 extra query)
    for (const [toolDef, args, expectedCalls] of [
      [wikipediaGetArticle, { title: 'great seattle fire', revision_id: 1361971405 }, 3],
      [
        wikipediaGetArticle,
        { title: 'great seattle fire', section_index: 0, revision_id: 1361971405 },
        4, // includes parallel oldid properties|revid lookup
      ],
      [wikipediaGetSections, { title: 'great seattle fire', revision_id: 1361971405 }, 3],
      [wikipediaGetReferences, { title: 'great seattle fire', revision_id: 1361971405 }, 3],
    ] as const) {
      const before = http.calls.length;
      const res = await runToolContract(toolDef as never, args as never);
      expect(res.isError).toBeFalsy();
      expect(res.structuredContent).toMatchObject({
        title: 'Great Seattle Fire',
        revision_id: '1361971405',
        notice: expect.stringContaining('Great Seattle Fire'),
      });
      expect(res.structuredContent).not.toHaveProperty('redirected_from');
      expect(http.calls.length - before).toBe(expectedCalls);
    }

    // 2. Mis-cased redirect + valid revision_id: 4 calls (oldid parse + query miss + nearmatch + query("The great gatsby"))
    const beforeGatsby = http.calls.length;
    const gatsby = await runToolContract(wikipediaGetArticle, {
      title: 'THE GREAT GATSBY',
      revision_id: 2002,
    });
    expect(gatsby.isError).toBeFalsy();
    expect(gatsby.structuredContent).toMatchObject({
      title: 'The Great Gatsby',
      redirected_from: 'The great gatsby',
      revision_id: '2002',
      notice: expect.stringContaining('The great gatsby'),
    });
    expect(http.calls.length - beforeGatsby).toBe(4);

    // 3. Mis-cased title + revision_id of a DIFFERENT article fails revision_mismatch without leaking
    const mismatch = await runToolContract(wikipediaGetArticle, {
      title: 'great seattle fire',
      revision_id: 3003,
    });
    expect(mismatch.isError).toBe(true);
    expect(mismatch.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'revision_mismatch' } },
    });
    expect(JSON.stringify(mismatch)).not.toContain('Seattle"');
  });

  it('preserves cursor pagination on table, references, and revisions reads opened with a mis-cased title', async () => {
    installWikiMock({
      pages: {
        'Great Seattle Fire': {
          pageid: 787457,
          revid: 1361971405,
          html:
            '<table class="wikitable"><tr><th>H</th></tr><tr><td>R1</td></tr><tr><td>R2</td></tr></table>' +
            '<ol class="references">' +
            '<li id="cite_note-1"><span class="reference-text">Ref 1.</span></li>' +
            '<li id="cite_note-2"><span class="reference-text">Ref 2.</span></li>' +
            '</ol>',
          revisions: [
            { revid: 1361971405, timestamp: '2026-10-02T00:00:00Z', user: 'A', comment: 'Two' },
          ],
          rvcontinue: '20261001000000|1361971400',
        },
      },
      nearMatches: { 'great seattle fire': FIXTURES.greatSeattleFire },
    });

    // Table cursor
    const t1 = await runToolContract(wikipediaGetArticle, {
      title: 'great seattle fire',
      section_index: 0,
      table_index: 1,
      limit: 1,
    });
    expect(t1.isError).toBeFalsy();
    const tCursor = (t1.structuredContent as { next_cursor: string }).next_cursor;
    const t2 = await runToolContract(wikipediaGetArticle, {
      title: 'great seattle fire',
      section_index: 0,
      table_index: 1,
      limit: 1,
      cursor: tCursor,
    });
    expect(t2.isError).toBeFalsy();
    expect(t2.structuredContent).toMatchObject({ title: 'Great Seattle Fire', row_offset: 1 });

    // References cursor
    const r1 = await runToolContract(wikipediaGetReferences, {
      title: 'great seattle fire',
      limit: 1,
    });
    expect(r1.isError).toBeFalsy();
    const rCursor = (r1.structuredContent as { next_cursor: string }).next_cursor;
    const r2 = await runToolContract(wikipediaGetReferences, {
      title: 'great seattle fire',
      limit: 1,
      cursor: rCursor,
    });
    expect(r2.isError).toBeFalsy();
    expect(r2.structuredContent).toMatchObject({ title: 'Great Seattle Fire' });

    // Revisions cursor works with BOTH caller title and canonical resolvedTitle
    const rev1 = await runToolContract(wikipediaGetRevisions, {
      title: 'great seattle fire',
      limit: 1,
    });
    expect(rev1.isError).toBeFalsy();
    const revCursor = (rev1.structuredContent as { next_cursor: string }).next_cursor;
    for (const nextTitle of ['great seattle fire', 'Great Seattle Fire']) {
      const rev2 = await runToolContract(wikipediaGetRevisions, {
        title: nextTitle,
        limit: 1,
        cursor: revCursor,
      });
      expect(rev2.isError).toBeFalsy();
      expect(rev2.structuredContent).toMatchObject({ title: 'Great Seattle Fire' });
    }
  });

  it('round-trips Markdown-active characters in near-match notices cleanly through CommonMark on all 7 tools', async () => {
    const requested = 'a*b `code` & ~tilde~';
    const matched = 'A*B `Code` & ~Tilde~';
    installWikiMock({
      pages: {
        [matched]: {
          pageid: 505,
          revid: 5005,
          views: [{ timestamp: '2026070100', views: 10 }],
        },
      },
      nearMatches: {
        [requested]: {
          batchcomplete: true,
          query: { search: [{ ns: 0, title: matched, pageid: 505 }] },
        },
      },
    });

    for (const toolDef of TITLE_TOOLS) {
      const extra =
        toolDef === wikipediaGetPageviews ? { start: '2026-07-01', end: '2026-07-01' } : {};
      const res = await runToolContract(toolDef as never, { title: requested, ...extra } as never);
      expect(res.isError).toBeFalsy();
      const notice = (res.structuredContent as { notice: string }).notice;
      expect(notice).toContain(requested);
      expect(notice).toContain(matched);
      expect(contentText(res)).toContain(quotedNotice(notice));
      expect(readBackText(contentText(res))).toContain(notice);
    }
  });

  it('skips nearmatch for fragment-only titles like "#OnlyFragment"', async () => {
    const http = createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.get('titles') === '#OnlyFragment',
        respond: Response.json({ query: { normalized: [{ from: '#OnlyFragment', to: '' }] } }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = getWikipediaService();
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
    expect(http.calls).toHaveLength(1);
    expect(http.calls.filter(({ request }) => isNearMatch(request))).toHaveLength(0);
  });
});
