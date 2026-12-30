/**
 * @fileoverview Tests for wikipedia_get_references, run through the real service and renderer with
 * the network faked at the fetch seam.
 * @module tests/mcp-server/tools/definitions/wikipedia-get-references.tool.test
 */

import { readFileSync } from 'node:fs';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createInMemoryStorage,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { decodeCursor, encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { allToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { wikipediaGetArticle } from '@/mcp-server/tools/definitions/wikipedia-get-article.tool.js';
import { wikipediaGetReferences } from '@/mcp-server/tools/definitions/wikipedia-get-references.tool.js';
import {
  extractReferences,
  getWikipediaService,
  initWikipediaService,
  type ReferenceParent,
} from '@/services/wikipedia/wikipedia-service.js';
import { parseInlineText, parseTargets, readBackText } from '../../../helpers/commonmark.js';
import { expectLinearGrowth } from '../../../helpers/cpu-growth.js';
import { ZH_VARIANTS } from '../../../helpers/zh-variants.js';

/** A trimmed `action=parse` capture: `{ source, parse }` (see each file's `source` for URL and date). */
type Capture = {
  parse: { title: string; pageid: number; revid: number; text: string; redirects?: unknown[] };
};

function fixture(name: string): Capture {
  return JSON.parse(
    readFileSync(new URL(`../../../fixtures/references/${name}.json`, import.meta.url), 'utf8'),
  ) as Capture;
}

const SEINE = fixture('seine');
const OBAMA = fixture('barack-obama');
const AUGUSTUS = fixture('augustus');
const HATHAWAY = fixture('anne-hathaway');
const FR_SEINE = fixture('fr-seine');
const SIMPLE_SEINE = fixture('simple-seine');
const ALGERIA = fixture('districts-of-algeria');

const EDITIONS = {
  en: 'https://en.wikipedia.org',
  fr: 'https://fr.wikipedia.org',
  simple: 'https://simple.wikipedia.org',
};

beforeEach(() => {
  vi.restoreAllMocks();
  initWikipediaService({} as AppConfig, createInMemoryStorage(), 'test');
  vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
    hosts: EDITIONS,
    fetchedAt: '2026-10-29T00:00:00.000Z',
  });
});

/**
 * Answer `action=parse` on `hostname` with `reply(params)`, routed by the request's own hostname and
 * path. Any other request fails the test.
 */
function stubParse(
  hostname: string,
  reply: (params: URLSearchParams) => unknown,
  flaggedReply?: (params: URLSearchParams) => unknown,
) {
  const http = createFetchMock([
    {
      match: (request) => {
        const url = new URL(request.url);
        return (
          url.hostname === hostname &&
          url.pathname === '/w/api.php' &&
          url.searchParams.get('action') === 'parse'
        );
      },
      respond: (request) => Response.json(reply(new URL(request.url).searchParams)),
    },
    {
      match: (request) => {
        const url = new URL(request.url);
        return (
          url.hostname === hostname &&
          url.pathname === '/w/api.php' &&
          url.searchParams.get('action') === 'query' &&
          url.searchParams.get('prop') === 'flagged'
        );
      },
      respond: (request) =>
        Response.json(
          flaggedReply
            ? flaggedReply(new URL(request.url).searchParams)
            : { batchcomplete: true, query: { pages: [{ title: '' }] } },
        ),
    },
  ]);
  http.install();
  onTestFinished(() => {
    http.restore();
  });
  return http;
}

type Result = Awaited<ReturnType<typeof runToolContract>>;

function text(result: Result): string {
  return result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
}

type Page = {
  title: string;
  pageid?: number;
  url?: string;
  revision_id: string;
  revision_url?: string;
  redirected_from?: string;
  redirect_section?: string;
  total_references: number;
  references: Array<{
    id: string;
    group?: string;
    label?: string;
    text: string;
    urls?: string[];
    dois?: string[];
    work_ids?: string[];
    parent?: ReferenceParent;
  }>;
  works: Array<{ id: string; text: string; urls?: string[]; dois?: string[] }>;
  next_cursor?: string;
  variant?: string;
  notice?: string;
};

function page(result: Result): Page {
  expect(result.isError).toBeFalsy();
  return result.structuredContent as Page;
}

const bytes = (value: string) => Buffer.byteLength(value);

/** Follow next_cursor from the first page to the end, returning every page's result. */
async function walk(title: string, language = 'en', limit?: number): Promise<Result[]> {
  const pages: Result[] = [];
  let cursor: string | undefined;
  do {
    const result = await runToolContract(wikipediaGetReferences, {
      title,
      language,
      ...(cursor && { cursor }),
      ...(limit !== undefined && { limit }),
    });
    pages.push(result);
    cursor = page(result).next_cursor;
  } while (cursor);
  return pages;
}

/** Every parse request is for the expected page or pinned revision, and page 1 runs at most one concurrent `prop=flagged` query. */
function expectParseRequests(
  http: ReturnType<typeof createFetchMock>,
  title: string,
  revid: number,
) {
  const parses = http.calls.filter(
    ({ request }) => new URL(request.url).searchParams.get('action') === 'parse',
  );
  const flagged = http.calls.filter(
    ({ request }) => new URL(request.url).searchParams.get('prop') === 'flagged',
  );
  expect(flagged).toHaveLength(1);
  expect(new URL(flagged[0]!.request.url).searchParams.get('titles')).toBe(title);
  expect(new URL(flagged[0]!.request.url).searchParams.get('redirects')).toBe('true');
  expect(parses.length + flagged.length).toBe(http.calls.length);
  parses.forEach(({ request }, index) => {
    const params = new URL(request.url).searchParams;
    expect(params.get('prop')).toBe('text|revid');
    expect(params.get('disableeditsection')).toBe('true');
    expect(params.get('disabletoc')).toBe('true');
    expect(params.get('disablelimitreport')).toBe('true');
    expect(params.has('section')).toBe(false);
    if (index === 0) {
      expect(params.get('page')).toBe(title);
      expect(params.get('redirects')).toBe('true');
      expect(params.has('oldid')).toBe(false);
    } else {
      expect(params.get('oldid')).toBe(String(revid));
      expect(params.has('page')).toBe(false);
      expect(params.has('redirects')).toBe(false);
    }
  });
}

it('is registered with the server’s tools', () => {
  expect(allToolDefinitions.map((definition) => definition.name)).toContain(
    'wikipedia_get_references',
  );
});

describe('wikipedia_get_references — single-page articles', () => {
  it('returns Seine’s 57 ungrouped footnotes on one page at a limit covering them, on both surfaces', async () => {
    const http = stubParse('en.wikipedia.org', () => SEINE);
    const result = await runToolContract(wikipediaGetReferences, { title: 'Seine', limit: 100 });
    const out = page(result);

    expect(out).toMatchObject({
      title: 'Seine',
      pageid: 54006,
      url: 'https://en.wikipedia.org/wiki/Seine',
      revision_id: '1381786474',
      total_references: 57,
      works: [],
    });
    expect(out.next_cursor).toBeUndefined();
    expect(out.references).toHaveLength(57);
    expect(out.references.every((entry) => entry.group === undefined)).toBe(true);
    const sandre = out.references.find((entry) => entry.id === 'cite_note-sandre-2');
    expect(sandre).toEqual({
      id: 'cite_note-sandre-2',
      label: '2',
      text: '"Fiche cours d\'eau - La Seine (----0010)". Sandre. Sandre----0010.',
      urls: ['https://id.eaufrance.fr/CoursEau_Carthage2017/----0010'],
    });

    const markdown = text(result);
    expect(markdown).toContain('# Seine');
    expect(markdown).toContain('**Revision ID:** 1381786474 | **Page ID:** 54006');
    expect(markdown).toContain(
      '**URL:** [en.wikipedia.org](<https://en.wikipedia.org/wiki/Seine>)',
    );
    expect(markdown).toContain('**Total references:** 57 (57 on this page)');
    // Ids and text escape; a URL is a link to itself, labelled with its host.
    expect(markdown).toContain(
      '- \\[2\\] cite\\_note-sandre-2\n  "Fiche cours d\'eau - La Seine (----0010)". Sandre. Sandre----0010.\n  URL: [id.eaufrance.fr](<https://id.eaufrance.fr/CoursEau_Carthage2017/----0010>)\n',
    );
    expect(markdown).not.toContain('Next cursor');
    expect(http.calls).toHaveLength(2);
    expectParseRequests(http, 'Seine', 1381786474);
  });

  it('reads the fr and simple editions from their own hosts', async () => {
    stubParse('fr.wikipedia.org', () => FR_SEINE);
    const fr = page(
      await runToolContract(wikipediaGetReferences, { title: 'Seine', language: 'fr' }),
    );
    expect(fr.total_references).toBe(98);
    expect(fr.url).toBe('https://fr.wikipedia.org/wiki/Seine');
    expect(fr.references.slice(0, 5).map((entry) => [entry.group, entry.label])).toEqual([
      ['N', 'N 1'],
      ['N', 'N 2'],
      ['N', 'N 3'],
      ['N', 'N 4'],
      ['N', 'N 5'],
    ]);
    expect(fr.references[5]).toMatchObject({ id: 'cite_note-sandre-1', label: '1' });
    expect(fr.references[5]?.group).toBeUndefined();

    stubParse('simple.wikipedia.org', () => SIMPLE_SEINE);
    const simple = page(
      await runToolContract(wikipediaGetReferences, { title: 'Seine', language: 'simple' }),
    );
    expect(simple.total_references).toBe(1);
    expect(simple.references[0]?.urls).toEqual([
      'https://web.archive.org/web/20141112043913/http://services.sandre.eaufrance.fr/Courdo/Fiche/client/fiche_courdo.php?CdSandre=----0010',
      'http://services.sandre.eaufrance.fr/Courdo/Fiche/client/fiche_courdo.php?CdSandre=----0010',
    ]);
  });

  it('keeps the inner labels of a note that cites other footnotes (Anne Hathaway)', async () => {
    stubParse('en.wikipedia.org', () => HATHAWAY);
    const out = page(await runToolContract(wikipediaGetReferences, { title: 'Anne Hathaway' }));
    expect(out.references[0]).toEqual({
      id: 'cite_note-4',
      group: 'lower-alpha',
      label: 'a',
      text: 'Attributed to multiple references:[1][2][3]',
    });
    expect(out.total_references).toBe(292);
  });

  it('leaves the hidden CS1 maintenance message out of the footnote that carries it (#75)', async () => {
    stubParse('en.wikipedia.org', () => HATHAWAY);
    // The capture's one `span.cs1-maint` ("CS1 maint: url-status") sits inside a cite web footnote.
    expect(HATHAWAY.parse.text).toContain('CS1 maint: url-status');
    const entries = (await walk('Anne Hathaway')).flatMap((result) => page(result).references);
    expect(entries).toHaveLength(292);
    expect(entries.filter((entry) => entry.text.includes('CS1 maint'))).toEqual([]);
    expect(entries.filter((entry) => entry.text.includes('{{cite web}}'))).toEqual([]);
  });

  it('follows a redirect and a #fragment to the article', async () => {
    const http = stubParse('en.wikipedia.org', (params) =>
      params.get('page') === 'Obama'
        ? { parse: { ...OBAMA.parse, redirects: [{ from: 'Obama', to: 'Barack Obama' }] } }
        : SEINE,
    );
    const redirected = page(await runToolContract(wikipediaGetReferences, { title: 'Obama' }));
    expect(redirected).toMatchObject({
      title: 'Barack Obama',
      redirected_from: 'Obama',
      url: 'https://en.wikipedia.org/wiki/Barack_Obama',
      revision_id: '1382497142',
      total_references: 458,
    });

    const fragment = page(
      await runToolContract(wikipediaGetReferences, { title: 'Seine#History' }),
    );
    expect(fragment).toMatchObject({ title: 'Seine', total_references: 57 });
    const parses = http.calls.filter(
      ({ request }) => new URL(request.url).searchParams.get('action') === 'parse',
    );
    expect(new URL(parses[1]!.request.url).searchParams.get('page')).toBe('Seine#History');
  });

  it('names the section a redirect points into on both surfaces, and only for such a redirect', async () => {
    stubParse('en.wikipedia.org', (params) => ({
      parse: {
        ...SEINE.parse,
        redirects:
          params.get('page') === '2018 Paris flood'
            ? [{ from: '2018 Paris flood', to: 'Seine', tofragment: '2018 *Paris* flood' }]
            : [{ from: 'River Seine', to: 'Seine' }],
      },
    }));
    const sectioned = await runToolContract(wikipediaGetReferences, { title: '2018 Paris flood' });
    expect(page(sectioned)).toMatchObject({
      title: 'Seine',
      redirected_from: '2018 Paris flood',
      redirect_section: '2018 *Paris* flood',
      total_references: 57,
    });
    expect(text(sectioned)).toContain(
      '**Redirected from:** 2018 Paris flood\n**Redirect section:** 2018 \\*Paris\\* flood\n',
    );

    const plain = await runToolContract(wikipediaGetReferences, { title: 'River Seine' });
    expect(page(plain).redirected_from).toBe('River Seine');
    expect(page(plain)).not.toHaveProperty('redirect_section');
    expect(text(plain)).not.toContain('Redirect section');
  });

  it('returns an empty list and a notice, not an error, for an article without footnotes', async () => {
    stubParse('en.wikipedia.org', () => ALGERIA);
    const result = await runToolContract(wikipediaGetReferences, { title: 'Districts of Algeria' });
    const out = page(result);
    expect(out).toMatchObject({
      title: 'Districts of Algeria',
      revision_id: '1339511627',
      total_references: 0,
      references: [],
      works: [],
    });
    expect(out.next_cursor).toBeUndefined();
    expect(out.notice).toBe(
      'This article has no footnotes. For a bibliography, further-reading, or external-links section, find it with wikipedia_get_sections and read it with wikipedia_get_article. Its external_links field lists visible link destinations.',
    );
    expect(text(result)).toContain('**Total references:** 0 (0 on this page)');
    // The notice is the server's own Markdown, so it renders as a block quote unescaped.
    expect(text(result)).toContain(`> ${out.notice}`);
  });
});

describe('wikipedia_get_references — paging (Barack Obama, 458 footnotes)', () => {
  it('walks every footnote exactly once, 25 to a page by default', async () => {
    const http = stubParse('en.wikipedia.org', (params) => {
      if (params.has('oldid')) expect(params.get('oldid')).toBe('1382497142');
      return OBAMA;
    });
    const pages = await walk('Barack Obama');

    expect(pages.map((result) => page(result).references.length)).toEqual([
      ...Array.from({ length: 18 }, () => 25),
      8,
    ]);
    const ids = pages.flatMap((result) => page(result).references.map((entry) => entry.id));
    expect(ids).toHaveLength(458);
    expect(new Set(ids).size).toBe(458);
    expect(ids[0]).toBe('cite_note-2');
    expect(page(pages[0]!).references[0]).toMatchObject({ group: 'lower-alpha', label: 'a' });

    for (const result of pages) {
      const out = page(result);
      expect(out.total_references).toBe(458);
      expect(out.revision_id).toBe('1382497142');
      expect(out.revision_url).toBe('https://en.wikipedia.org/w/index.php?oldid=1382497142');
      expect(text(result)).toContain(
        '**Revision URL:** [en.wikipedia.org](<https://en.wikipedia.org/w/index.php?oldid=1382497142>)',
      );
      expect(text(result)).toContain(
        `**Total references:** 458 (${out.references.length} on this page)`,
      );
    }
    expect(page(pages.at(-1)!).next_cursor).toBeUndefined();

    // One parse per page plus one concurrent page-1 prop=flagged lookup; continuations add 0 extra queries.
    expect(http.calls).toHaveLength(pages.length + 1);
    expectParseRequests(http, 'Barack Obama', 1382497142);

    const doiPage = pages.find((result) =>
      page(result).references.some((entry) => entry.dois?.includes('10.1017/CBO9781316412299')),
    )!;
    const doi = page(doiPage).references.find((entry) =>
      entry.dois?.includes('10.1017/CBO9781316412299'),
    );
    expect(doi?.id).toBe('cite_note-232');
    expect(doi?.urls).toContain('https://doi.org/10.1017%2FCBO9781316412299');
    // A DOI opens its line, but its "10." is not escaped as an ordered-list marker.
    expect(text(doiPage)).toContain(
      '\n  URL: [doi.org](<https://doi.org/10.1017%2FCBO9781316412299>)\n',
    );
    expect(text(doiPage)).toContain('\n  DOI: 10.1017/CBO9781316412299\n');
    expect(text(doiPage)).not.toContain('10\\.1017');
  });

  it("reports totalCount as the article's 458 footnotes on a page of 25, on both surfaces (#85)", async () => {
    stubParse('en.wikipedia.org', () => OBAMA);
    const result = await runToolContract(wikipediaGetReferences, { title: 'Barack Obama' });
    expect(page(result).references).toHaveLength(25);
    expect(result.structuredContent).toMatchObject({ total_references: 458, totalCount: 458 });
    expect(text(result)).toContain('458 total');
  });

  it("sizes each page from the call's limit, whatever limit the cursor recorded (#85)", async () => {
    stubParse('en.wikipedia.org', () => OBAMA);
    const first = page(
      await runToolContract(wikipediaGetReferences, { title: 'Barack Obama', limit: 3 }),
    );
    expect(first.references.map((entry) => entry.id)).toHaveLength(3);
    const second = page(
      await runToolContract(wikipediaGetReferences, {
        title: 'Barack Obama',
        cursor: first.next_cursor,
        limit: 7,
      }),
    );
    expect(second.references).toHaveLength(7);
    const third = page(
      await runToolContract(wikipediaGetReferences, {
        title: 'Barack Obama',
        cursor: second.next_cursor,
      }),
    );
    expect(third.references).toHaveLength(25);
    const all = page(
      await runToolContract(wikipediaGetReferences, { title: 'Barack Obama', limit: 35 }),
    );
    expect([...first.references, ...second.references, ...third.references]).toEqual(
      all.references,
    );
  });

  it('pages 458 footnotes at the 500 ceiling in one page, and clamps 504 to it with a notice (#85)', async () => {
    stubParse('en.wikipedia.org', () => OBAMA);
    const ceiling = await runToolContract(wikipediaGetReferences, {
      title: 'Barack Obama',
      limit: 500,
    });
    expect(page(ceiling).references).toHaveLength(458);
    expect(page(ceiling).next_cursor).toBeUndefined();
    expect(page(ceiling)).not.toHaveProperty('notice');

    const clamped = await runToolContract(wikipediaGetReferences, {
      title: 'Barack Obama',
      limit: 504,
    });
    expect(page(clamped).references).toHaveLength(458);
    expect(page(clamped).notice).toBe('Requested limit 504 was clamped to 500 footnotes per page.');
    expect(text(clamped)).toContain('Requested limit 504 was clamped to 500 footnotes per page.');
  });

  it('reads the last footnote alone from a cursor issued before #85, and rejects an offset past the end', async () => {
    stubParse('en.wikipedia.org', () => OBAMA);
    // 40000 is the limit every cursor recorded while pages were cut at 40,000 bytes.
    const cursor = (offset: number) =>
      encodeCursor({
        kind: 'wikipedia_references_v1',
        title: 'Barack Obama',
        language: 'en',
        revisionId: 1382497142,
        offset,
        limit: 40000,
      });

    const last = page(
      await runToolContract(wikipediaGetReferences, { title: 'Barack Obama', cursor: cursor(457) }),
    );
    expect(last.references).toHaveLength(1);
    expect(last.next_cursor).toBeUndefined();

    const past = await runToolContract(wikipediaGetReferences, {
      title: 'Barack Obama',
      cursor: cursor(458),
    });
    expect(past.isError).toBe(true);
    expect(past.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_cursor' } },
    });
    expect(text(past)).toContain('omit cursor to start again');
  });

  it('holds a footnote over 40,000 bytes on a page of limit footnotes, beside the others (#85)', async () => {
    const big = 'Long note. '.repeat(5000);
    const html = `<p><sup class="reference"><a href="#cite_note-1">[1]</a></sup><sup class="reference"><a href="#cite_note-2">[2]</a></sup><sup class="reference"><a href="#cite_note-3">[3]</a></sup></p><ol class="references"><li id="cite_note-1"><span class="reference-text">Small one.</span></li><li id="cite_note-2"><span class="reference-text">${big}</span></li><li id="cite_note-3"><span class="reference-text">Small three.</span></li></ol>`;
    stubParse('en.wikipedia.org', () => ({
      parse: { title: 'Big', pageid: 1, revid: 7, text: html },
    }));
    const pages = await walk('Big');
    expect(pages.map((result) => page(result).references.map((entry) => entry.label))).toEqual([
      ['1', '2', '3'],
    ]);
    expect(bytes(JSON.stringify(pages[0]!.structuredContent))).toBeGreaterThan(40000);
    expect(text(pages[0]!)).toContain(big.trim());
  });
});

describe('wikipedia_get_references — short citations and works (Augustus, 711 footnotes)', () => {
  it('links each short citation to its full citation on the same page', async () => {
    stubParse('en.wikipedia.org', () => AUGUSTUS);
    const results = await walk('Augustus');
    const pages = results.map(page);
    const entries = pages.flatMap((out) => out.references);
    expect(entries).toHaveLength(711);
    expect(entries.filter((entry) => entry.group === 'lower-alpha')).toHaveLength(46);
    expect(entries.filter((entry) => entry.group === undefined)).toHaveLength(665);

    const galinskyPage = pages.find((out) =>
      out.references.some((entry) => entry.id === 'cite_note-FOOTNOTEGalinsky201275–76-1'),
    )!;
    expect(
      galinskyPage.references.find((entry) => entry.id === 'cite_note-FOOTNOTEGalinsky201275–76-1'),
    ).toEqual({
      id: 'cite_note-FOOTNOTEGalinsky201275–76-1',
      label: '1',
      text: 'Galinsky 2012, pp. 75–76.',
      work_ids: ['CITEREFGalinsky2012'],
    });
    expect(galinskyPage.works.filter((work) => work.id === 'CITEREFGalinsky2012')).toEqual([
      {
        id: 'CITEREFGalinsky2012',
        text: 'Galinsky, Karl (2012). Augustus: Introduction to the Life of an Emperor. New York: Cambridge University Press. ISBN 978-0-521-74442-3.',
      },
    ]);
    // The 46 lower-alpha notes come first, so footnote 1 is entry 46: the second page of 25.
    expect(pages.indexOf(galinskyPage)).toBe(1);
    const markdown = text(results[pages.indexOf(galinskyPage)]!);
    expect(markdown).toContain(
      '- \\[1\\] cite\\_note-FOOTNOTEGalinsky201275–76-1\n  Galinsky 2012, pp. 75–76.\n  Work: CITEREFGalinsky2012',
    );
    expect(markdown).toContain('\n\n## Works\n- CITEREF');
    expect(markdown.indexOf('## Works')).toBeLessThan(
      markdown.indexOf(
        '\n- CITEREFGalinsky2012\n  Galinsky, Karl (2012). Augustus: Introduction to the Life of an Emperor.',
      ),
    );

    // Every page's works are exactly the works its own footnotes name, each once.
    for (const out of pages) {
      const named = new Set(out.references.flatMap((entry) => entry.work_ids ?? []));
      const listed = out.works.map((work) => work.id);
      expect(new Set(listed).size).toBe(listed.length);
      expect(new Set(listed)).toEqual(named);
    }
  });

  it.each([50, 500])(
    'walks all 711 footnotes at limit %i, each page naming exactly the works its footnotes cite (#85)',
    async (limit) => {
      stubParse('en.wikipedia.org', () => AUGUSTUS);
      const pages = (await walk('Augustus', 'en', limit)).map(page);
      const sizes = pages.map((out) => out.references.length);
      expect(sizes.slice(0, -1).every((size) => size === limit)).toBe(true);
      expect(sizes.at(-1)).toBe(711 - limit * (pages.length - 1));
      if (limit === 500) expect(sizes).toEqual([500, 211]);
      const ids = pages.flatMap((out) => out.references.map((entry) => entry.id));
      expect(new Set(ids).size).toBe(711);
      for (const out of pages) {
        const named = new Set(out.references.flatMap((entry) => entry.work_ids ?? []));
        expect(new Set(out.works.map((work) => work.id))).toEqual(named);
        expect(out.works).toHaveLength(named.size);
      }
    },
  );

  it('records the applied limit 500 in next_cursor, not the 504 asked for, on both surfaces (#85)', async () => {
    stubParse('en.wikipedia.org', () => AUGUSTUS);
    const first = await runToolContract(wikipediaGetReferences, { title: 'Augustus', limit: 504 });
    expect(page(first).references).toHaveLength(500);
    const cursor = page(first).next_cursor as string;
    expect(decodeCursor(cursor, createMockContext())).toMatchObject({
      kind: 'wikipedia_references_v1',
      offset: 500,
      limit: 500,
    });
    expect(text(first)).toContain(cursor);

    const last = page(
      await runToolContract(wikipediaGetReferences, { title: 'Augustus', cursor, limit: 504 }),
    );
    expect(last.references).toHaveLength(211);
    expect(last.next_cursor).toBeUndefined();
  });
});

describe('wikipedia_get_references — URLs read back exactly under CommonMark (#78)', () => {
  /** The Asterisk footnote `cite_note-:0-26`, whose `_-_` a bare URL line rendered as emphasis. */
  const ASTERISK_PDF =
    'http://d-scholarship.pitt.edu/20621/1/Star-Repair_in_Online_Discourse_-_Author_Accepted_Version.pdf';
  /** Each footnote link's `href` as the parser HTML-escapes it, beside the URL it decodes to. */
  const LINKS: Array<[href: string, url: string]> = [
    [ASTERISK_PDF, ASTERISK_PDF],
    [
      `https://web.archive.org/web/20170922010832/${ASTERISK_PDF}`,
      `https://web.archive.org/web/20170922010832/${ASTERISK_PDF}`,
    ],
    [
      'https://example.org/wiki/M*A*S*H_(TV_series)',
      'https://example.org/wiki/M*A*S*H_(TV_series)',
    ],
    ['https://example.org/a)b(c', 'https://example.org/a)b(c'],
    ['https://example.org/q?x=&lt;1&gt;', 'https://example.org/q?x=<1>'],
    ['https://example.org/q?x=%3C1%3E%28%29', 'https://example.org/q?x=%3C1%3E%28%29'],
    ['https://example.org/a?x=1&amp;y=2', 'https://example.org/a?x=1&y=2'],
    ['https://example.org/a?x=1&amp;copy;=2&amp;#65;', 'https://example.org/a?x=1&copy;=2&#65;'],
    ['https://example.org/a b', 'https://example.org/a b'],
    ['https://example.org/a\\_b\\\\c\\', 'https://example.org/a\\_b\\\\c\\'],
  ];
  const external = (href: string) => `<a rel="nofollow" class="external text" href="${href}">x</a>`;
  const html = [
    '<p><sup class="reference"><a href="#cite_note-:0-26">[26]</a></sup>',
    '<sup class="reference"><a href="#cite_note-2">[2]</a></sup>',
    '<sup class="reference"><a href="#cite_note-3">[3]</a></sup></p>',
    '<ol class="references">',
    `<li id="cite_note-:0-26"><span class="reference-text">${LINKS.map(([href]) => external(href)).join(' ')}</span></li>`,
    '<li id="cite_note-2"><span class="reference-text"><a href="#CITEREFStar2017">Star 2017</a>.</span></li>',
    `<li id="cite_note-3"><span class="reference-text">${external('//example.org/x_-_y')}</span></li>`,
    '</ol>',
    `<ul><li><cite id="CITEREFStar2017" class="citation">Star (2017). ${external(ASTERISK_PDF)}.</cite></li></ul>`,
  ].join('');

  it('links each URL to its structuredContent value byte for byte, labelled with its host', async () => {
    stubParse('en.wikipedia.org', () => ({
      parse: { title: 'M*A*S*H (TV series)', pageid: 1, revid: 7, text: html },
    }));
    const result = await runToolContract(wikipediaGetReferences, { title: 'M*A*S*H (TV series)' });
    const out = page(result);

    // structuredContent carries each URL as the page links it.
    expect(out.url).toBe('https://en.wikipedia.org/wiki/M*A*S*H_(TV_series)');
    expect(out.references.map((entry) => entry.urls)).toEqual([
      LINKS.map(([, url]) => url),
      undefined,
      ['//example.org/x_-_y'],
    ]);
    expect(out.works).toEqual([
      { id: 'CITEREFStar2017', text: 'Star (2017). x.', urls: [ASTERISK_PDF] },
    ]);

    // content[] links every absolute http(s) URL, in order, to exactly that URL.
    const markdown = text(result);
    const targets = parseTargets(markdown);
    expect(targets.map((target) => target.href)).toEqual([
      out.url,
      'https://en.wikipedia.org/w/index.php?oldid=7',
      ...LINKS.map(([, url]) => url),
      ASTERISK_PDF,
    ]);
    expect(targets.every((target) => target.kind === 'link')).toBe(true);
    expect(targets.map((target) => target.text)).toEqual(
      targets.map((target) => new URL(target.href).hostname),
    );
    expect(markdown).toContain(
      '**URL:** [en.wikipedia.org](<https://en.wikipedia.org/wiki/M*A*S*H_(TV_series)>)',
    );
    expect(markdown).toContain(`\n  URL: [d-scholarship.pitt.edu](<${ASTERISK_PDF}>)\n`);
    // A protocol-relative URL cannot be a link destination; it stays text that reads back unchanged.
    expect(parseInlineText(markdown)).toContain('[3] cite_note-3\nx\nURL: //example.org/x_-_y');
  });
});

describe('wikipedia_get_references — lists inside footnote text (#81)', () => {
  const footnote = (id: string, body: string) =>
    `<li id="${id}"><span class="reference-text">${body}</span></li>`;
  const html = [
    '<p><sup class="reference"><a href="#cite_note-1">[1]</a></sup>',
    '<sup class="reference"><a href="#cite_note-2">[2]</a></sup></p>',
    '<ol class="references">',
    footnote(
      'cite_note-1',
      'Two sources:<ul><li>One, <i>p. 2</i>.<ol><li>Reprint.</li></ol></li><li>Two.</li></ul>',
    ),
    footnote('cite_note-2', 'Steps:<ol start="9"><li>Nine.</li><li>Ten.</li></ol>'),
    '</ol>',
  ].join('');

  it('fences a nested list inside its entry and escapes a flat one, both reading back exactly', async () => {
    stubParse('en.wikipedia.org', () => ({
      parse: { title: 'Sample', pageid: 1, revid: 7, text: html },
    }));
    const result = await runToolContract(wikipediaGetReferences, { title: 'Sample' });
    const [nested, flat] = page(result).references.map((entry) => entry.text);

    expect(nested).toBe('Two sources:\n\n- One, p. 2.\n  1. Reprint.\n- Two.');
    expect(flat).toBe('Steps:\n\n9. Nine.\n10. Ten.');
    const markdown = text(result);
    expect(markdown).toContain(
      '\n- \\[1\\] cite\\_note-1\n  Two sources:\n\n  ```\n  - One, p. 2.\n    1. Reprint.\n  - Two.\n  ```\n',
    );
    expect(markdown).toContain('\n- \\[2\\] cite\\_note-2\n  Steps:\n\n  9\\. Nine.\n  10\\. Ten.');
    const readBack = readBackText(markdown);
    expect(readBack).toContain(`[1] cite_note-1\n${nested}\n\n`);
    expect(readBack).toContain(`[2] cite_note-2\n${flat}`);
  });
});

describe('wikipedia_get_references — errors', () => {
  const baseCursor = {
    kind: 'wikipedia_references_v1',
    title: 'Seine',
    language: 'en',
    revisionId: 1381786474,
    offset: 10,
    limit: 40000,
  };

  it.each([
    { input: { title: '   ' }, reason: 'not_found', code: JsonRpcErrorCode.NotFound },
    { input: { title: 'A<B' }, reason: 'invalid_title', code: JsonRpcErrorCode.ValidationError },
    {
      input: { title: 'Seine', language: 'zz' },
      reason: 'invalid_language',
      code: JsonRpcErrorCode.ValidationError,
    },
    {
      input: { title: 'Seine', language: 'en us' },
      reason: 'invalid_language',
      code: JsonRpcErrorCode.ValidationError,
    },
    ...[
      'bad',
      encodeCursor({ ...baseCursor, title: 'Loire' }),
      encodeCursor({ ...baseCursor, language: 'fr' }),
      encodeCursor({ ...baseCursor, offset: 0 }),
      // encodeCursor refuses a fractional offset, so a forged one is encoded by hand.
      Buffer.from(JSON.stringify({ ...baseCursor, offset: 1.5 })).toString('base64url'),
      encodeCursor({ ...baseCursor, revisionId: 0 }),
      encodeCursor({ ...baseCursor, kind: 'wikipedia_table_v1' }),
      encodeCursor({ ...baseCursor, extra: true }),
      encodeCursor({ ...baseCursor, redirect: { redirect_section: 'Orphan' } }),
      encodeCursor({ ...baseCursor, pendingReview: null }),
      encodeCursor({
        ...baseCursor,
        pendingReview: { since: '', reviewedRevisionId: '100' },
      }),
      encodeCursor({
        ...baseCursor,
        pendingReview: { since: '2024-10-29T20:23:28Z', reviewedRevisionId: '1381786474' },
      }),
      encodeCursor({
        ...baseCursor,
        pendingReview: { since: '2024-10-29T20:23:28Z', reviewedRevisionId: '1381786475' },
      }),
    ].map((cursor) => ({
      input: { title: 'Seine', cursor },
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
    })),
  ])('fails $reason before any article fetch', async ({ input, reason, code }) => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    const result = await runToolContract(wikipediaGetReferences, input);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { code, data: { reason } } });
    expect(text(result)).toContain(reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('redeems a cursor whose recorded limit differs from the call, sized by the call (#85)', async () => {
    const http = stubParse('en.wikipedia.org', () => SEINE);
    const out = page(
      await runToolContract(wikipediaGetReferences, {
        title: 'Seine',
        cursor: encodeCursor({ ...baseCursor, limit: 100 }),
        limit: 4,
      }),
    );
    expect(new URL(http.calls[0]!.request.url).searchParams.get('oldid')).toBe('1381786474');
    const head = page(await runToolContract(wikipediaGetReferences, { title: 'Seine', limit: 14 }));
    expect(out.references).toEqual(head.references.slice(10, 14));
  });

  it('joins the clamp notice with the no-footnotes notice on both surfaces (#85)', async () => {
    stubParse('en.wikipedia.org', () => ALGERIA);
    const result = await runToolContract(wikipediaGetReferences, {
      title: 'Districts of Algeria',
      limit: 600,
    });
    const notice = `Requested limit 600 was clamped to 500 footnotes per page. ${'This article has no footnotes.'}`;
    expect(page(result).notice?.startsWith(notice)).toBe(true);
    expect(page(result).notice).toContain('find it with wikipedia_get_sections');
    expect(text(result)).toContain(notice);
  });

  it('maps upstream missingtitle and invalidtitle envelopes to the declared reasons', async () => {
    stubParse('en.wikipedia.org', (params) =>
      params.get('page') === 'Zzxqv no such article 72'
        ? {
            error: {
              code: 'missingtitle',
              info: "The page you specified doesn't exist.",
            },
          }
        : { error: { code: 'invalidtitle', info: 'Bad title "Seine:". ' } },
    );
    const missing = await runToolContract(wikipediaGetReferences, {
      title: 'Zzxqv no such article 72',
    });
    expect(missing.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'not_found' } },
    });
    expect(text(missing)).toContain('wikipedia_search_articles');

    const invalid = await runToolContract(wikipediaGetReferences, { title: 'Seine:' });
    expect(invalid.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_title' } },
    });
  });

  it('refuses Media:Example.jpg from the pagecannotexist envelope with the declared recovery (issue #87)', async () => {
    stubParse('en.wikipedia.org', () => ({
      error: { code: 'pagecannotexist', info: "Namespace doesn't allow actual pages." },
    }));
    const result = await runToolContract(wikipediaGetReferences, { title: 'Media:Example.jpg' });
    const message =
      '"Media:Example.jpg" is not a valid Wikipedia page name. Special: and Media: titles, in any edition\'s spelling, name no page; a file\'s description page is in the File: namespace.';
    const recovery =
      'Use wikipedia_search_articles to find the exact article title and pass it verbatim.';

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message,
        data: { title: 'Media:Example.jpg', reason: 'invalid_title', recovery: { hint: recovery } },
      },
    });
    expect(text(result)).toBe(
      `Error: ${message}\n\nRecovery: ${recovery}\n\n(reason invalid_title)`,
    );
  });

  it.each([
    {
      name: 'an error envelope',
      reply: { error: { code: 'nosuchrevid', info: 'There is no revision with ID 1381786474.' } },
    },
    { name: 'a different revision', reply: { parse: { ...SEINE.parse, revid: 1381786475 } } },
    { name: 'no HTML', reply: { parse: { title: 'Seine', revid: 1381786474 } } },
  ])('fails revision_unavailable when the pinned revision returns $name', async ({ reply }) => {
    const http = stubParse('en.wikipedia.org', () => reply);
    const result = await runToolContract(wikipediaGetReferences, {
      title: 'Seine',
      cursor: encodeCursor(baseCursor),
    });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: { reason: 'revision_unavailable' },
      },
    });
    expect(http.calls).toHaveLength(1);
    expect(new URL(http.calls[0]!.request.url).searchParams.get('oldid')).toBe('1381786474');
  });

  /** Retrying a cursor pinned to a gone or hidden revision never succeeds; a transient miss may. */
  const RETRY_OR_RESTART =
    'Retry the same cursor if the failure was transient; if the pinned revision no longer exists or is hidden, omit cursor to start over at the current revision.';

  it.each([
    // What the parse API answers for a nonexistent oldid and for a revision-deleted one.
    { upstreamCode: 'nosuchrevid', info: 'There is no revision with ID 1381786474.' },
    {
      upstreamCode: 'permissiondenied',
      info: "You don't have permission to view deleted text or changes between deleted revisions.",
    },
  ])(
    'tells the caller to start over, not retry, when the pinned revision is gone ($upstreamCode)',
    async ({ upstreamCode, info }) => {
      stubParse('en.wikipedia.org', (params) =>
        params.has('oldid') ? { error: { code: upstreamCode, info } } : SEINE,
      );
      const result = await runToolContract(wikipediaGetReferences, {
        title: 'Seine',
        cursor: encodeCursor(baseCursor),
      });
      const hint =
        'Omit cursor to start over at the current revision; retrying this cursor cannot succeed.';
      expect(result.structuredContent).toEqual({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: `The references cursor is pinned to revision 1381786474, which no longer exists or is hidden (${upstreamCode}).`,
          data: {
            reason: 'revision_unavailable',
            revisionId: 1381786474,
            upstreamCode,
            recovery: { hint },
          },
        },
      });
      expect(text(result)).toContain(`Recovery: ${hint}`);
      expect(text(result)).not.toContain('Retry');

      // Following the hint works: the same title without the cursor reads the current revision.
      const restarted = page(await runToolContract(wikipediaGetReferences, { title: 'Seine' }));
      expect(restarted).toMatchObject({ revision_id: '1381786474', total_references: 57 });
    },
  );

  it.each([
    {
      name: 'another error envelope',
      reply: { error: { code: 'internal_api_error_DBQueryError', info: 'Database error' } },
      message:
        'The pinned references revision 1381786474 could not be read (internal_api_error_DBQueryError).',
      data: { revisionId: 1381786474, upstreamCode: 'internal_api_error_DBQueryError' },
    },
    {
      name: 'no HTML',
      reply: { parse: { title: 'Seine', revid: 1381786474 } },
      message:
        'The references response did not contain the requested revision and HTML. Retry the same request.',
      data: {},
    },
  ])(
    'keeps retry first when the pinned revision may still be readable ($name)',
    async ({ reply, message, data }) => {
      stubParse('en.wikipedia.org', () => reply);
      const result = await runToolContract(wikipediaGetReferences, {
        title: 'Seine',
        cursor: encodeCursor(baseCursor),
      });
      expect(result.structuredContent).toEqual({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message,
          data: {
            reason: 'revision_unavailable',
            ...data,
            recovery: { hint: RETRY_OR_RESTART },
          },
        },
      });
      expect(text(result)).toContain(`Recovery: ${RETRY_OR_RESTART}`);
    },
  );

  it('declares revision_unavailable and invalid_cursor covering both cursor and revision_id', () => {
    expect(
      wikipediaGetReferences.errors?.find((entry) => entry.reason === 'revision_unavailable'),
    ).toMatchObject({
      when: 'The requested revision_id or cursor-pinned revision no longer exists, is hidden, or cannot be read or verified.',
      recovery:
        'Retry if the failure was transient; if the revision no longer exists or is hidden, omit cursor and revision_id to read the current revision, or omit cursor and pick another revision_id from wikipedia_get_revisions.',
    });
    expect(
      wikipediaGetReferences.errors?.find((entry) => entry.reason === 'invalid_cursor'),
    ).toMatchObject({
      when: 'The cursor is malformed, was issued for another title, language, or revision_id, or points past the last footnote.',
      recovery:
        'Pass the previous next_cursor unchanged with the same title, language, and matching revision_id (if passed), or omit cursor to start again.',
    });
  });

  it('rethrows caller cancellation instead of returning a page', async () => {
    const caller = new AbortController();
    const http = createFetchMock([
      {
        match: (request) => new URL(request.url).hostname === 'en.wikipedia.org',
        respond: () => {
          caller.abort();
          throw new DOMException('Stop references read', 'AbortError');
        },
      },
    ]);
    http.install();
    onTestFinished(() => {
      http.restore();
    });
    const result = await runToolContract(
      wikipediaGetReferences,
      { title: 'Seine' },
      { context: { signal: caller.signal } },
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(text(result)).toContain('was aborted');
    expect(
      http.calls.filter(
        ({ request }) => new URL(request.url).searchParams.get('action') === 'parse',
      ),
    ).toHaveLength(1);
    expect(http.calls).toHaveLength(2);
  });
});

describe('wikipedia_get_references — script variants (#88)', () => {
  beforeEach(() => {
    vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
      hosts: { ...EDITIONS, zh: 'https://zh.wikipedia.org' },
      fetchedAt: '2026-10-29T00:00:00.000Z',
    });
  });

  /** Two footnotes of `珍珠奶茶` (rev 95384724), stored and under zh-cn, trimmed from a full-parse capture. */
  const REVISION = 95384724;
  const refs = (texts: readonly [string, string]) =>
    `<div class="mw-parser-output"><p>珍珠奶茶<sup id="cite_ref-1" class="reference"><a href="#cite_note-1">[1]</a></sup><sup id="cite_ref-2" class="reference"><a href="#cite_note-2">[2]</a></sup></p><ol class="references"><li id="cite_note-1"><span class="mw-cite-backlink"><a href="#cite_ref-1">^</a></span> <span class="reference-text">${texts[0]}</span></li><li id="cite_note-2"><span class="mw-cite-backlink"><a href="#cite_ref-2">^</a></span> <span class="reference-text">${texts[1]}</span></li></ol></div>`;
  const STORED = [
    '吳德亮. 珍奶效應另一章　兩大龍頭爭奪發明權. 新台灣新聞週刊. 2004-09-30.',
    '賴俊廷. 十花堂 茶飲連鎖業新悍將. 經濟日報. 2011-12-17.',
  ] as const;
  // Upstream converts the prose and leaves quoted work titles as written.
  const ZH_CN = [
    '吴德亮. 珍奶效應另一章　兩大龍頭爭奪發明權. 新台湾新闻周刊. 2004-09-30.',
    '赖俊廷. 十花堂 茶飲連鎖業新悍將. 经济日报. 2011-12-17.',
  ] as const;
  /** A footnote's text as the renderer returns it: the ideographic space folds to a plain one. */
  const rendered = (footnote: string) => footnote.replace('　', ' ');
  /** zh's siteinfo and its full parse of `珍珠奶茶`, converted under `variant=zh-cn` as live. */
  function upstream() {
    const http = createFetchMock([
      {
        match: (request) => {
          const url = new URL(request.url);
          return url.hostname === 'zh.wikipedia.org' && url.searchParams.get('meta') === 'siteinfo';
        },
        respond: () =>
          Response.json({
            query: { general: { lang: 'zh', variants: ZH_VARIANTS.map((code) => ({ code })) } },
          }),
      },
      {
        match: (request) => {
          const url = new URL(request.url);
          return url.hostname === 'zh.wikipedia.org' && url.searchParams.get('prop') === 'flagged';
        },
        respond: () =>
          Response.json({
            batchcomplete: true,
            query: { pages: [{ pageid: 51434, title: '珍珠奶茶' }] },
          }),
      },
      {
        match: (request) => {
          const url = new URL(request.url);
          return url.hostname === 'zh.wikipedia.org' && url.searchParams.get('action') === 'parse';
        },
        respond: (request) =>
          Response.json({
            parse: {
              title: '珍珠奶茶',
              pageid: 51434,
              revid: REVISION,
              text: refs(
                new URL(request.url).searchParams.get('variant') === 'zh-cn' ? ZH_CN : STORED,
              ),
            },
          }),
      },
    ]);
    http.install();
    onTestFinished(() => {
      http.restore();
    });
    return http;
  }

  /** Each request as what it asks for, its pinned revision, and its variant. */
  const sent = (http: ReturnType<typeof createFetchMock>) =>
    http.calls.map(({ request }) => {
      const params = new URL(request.url).searchParams;
      return [
        params.get('meta') ?? params.get('action'),
        params.get('oldid'),
        params.get('variant'),
      ];
    });
  const REQUEST = { title: '珍珠奶茶', language: 'zh', limit: 1 };

  it('reads without variant as before: no variant parameter, no siteinfo request, no variant field (characterization)', async () => {
    const http = upstream();
    const first = await runToolContract(wikipediaGetReferences, REQUEST);
    const firstPage = page(first);
    const last = page(
      await runToolContract(wikipediaGetReferences, { ...REQUEST, cursor: firstPage.next_cursor }),
    );
    expect(firstPage.references.map((entry) => entry.text)).toEqual([rendered(STORED[0])]);
    expect(last.references.map((entry) => entry.text)).toEqual([STORED[1]]);
    expect(firstPage).not.toHaveProperty('variant');
    expect(last).not.toHaveProperty('variant');
    expect(text(first)).not.toContain('Variant');
    expect(sent(http)).toEqual([
      ['parse', null, null],
      ['query', null, null],
      ['parse', String(REVISION), null],
    ]);
  });

  it('converts footnote text under zh-cn on both surfaces, the continuation parse included', async () => {
    const http = upstream();
    const first = await runToolContract(wikipediaGetReferences, { ...REQUEST, variant: 'zh-cn' });
    const firstPage = page(first);
    expect(firstPage).toMatchObject({
      title: '珍珠奶茶',
      revision_id: String(REVISION),
      total_references: 2,
      references: [{ id: 'cite_note-1', label: '1', text: rendered(ZH_CN[0]) }],
      variant: 'zh-cn',
    });
    expect(text(first)).toContain(rendered(ZH_CN[0]));
    expect(text(first)).toMatch(/^\*\*Variant:\*\* zh-cn$/m);

    const last = await runToolContract(wikipediaGetReferences, {
      ...REQUEST,
      cursor: firstPage.next_cursor,
      variant: 'zh-cn',
    });
    expect(page(last)).toMatchObject({
      references: [{ id: 'cite_note-2', label: '2', text: ZH_CN[1] }],
      variant: 'zh-cn',
    });
    expect(page(last)).not.toHaveProperty('next_cursor');
    expect(text(last)).toContain(ZH_CN[1]);
    expect(sent(http)).toEqual([
      ['siteinfo', null, null],
      ['parse', null, 'zh-cn'],
      ['query', null, null],
      ['parse', String(REVISION), 'zh-cn'],
    ]);
  });

  it('redeems a cursor minted with or without a variant, each page converting by its own call', async () => {
    const http = upstream();
    const plain = page(await runToolContract(wikipediaGetReferences, REQUEST));
    const converted = page(
      await runToolContract(wikipediaGetReferences, { ...REQUEST, variant: 'ZH-CN' }),
    );
    // Conversion leaves footnote ids and the count alone, so both reads mint the same cursor.
    expect(converted.next_cursor).toBe(plain.next_cursor);
    expect(converted.variant).toBe('zh-cn');

    const intoVariant = page(
      await runToolContract(wikipediaGetReferences, {
        ...REQUEST,
        cursor: plain.next_cursor,
        variant: 'zh-cn',
      }),
    );
    expect(intoVariant.references.map((entry) => entry.text)).toEqual([ZH_CN[1]]);
    const outOfVariant = page(
      await runToolContract(wikipediaGetReferences, { ...REQUEST, cursor: converted.next_cursor }),
    );
    expect(outOfVariant.references.map((entry) => entry.text)).toEqual([STORED[1]]);
    expect(outOfVariant).not.toHaveProperty('variant');
    expect(sent(http)).toEqual([
      ['parse', null, null],
      ['query', null, null],
      ['siteinfo', null, null],
      ['parse', null, 'zh-cn'],
      ['query', null, null],
      ['parse', String(REVISION), 'zh-cn'],
      ['parse', String(REVISION), null],
    ]);
  });

  it('reads an empty variant as omitted, with the output and requests of a read without one', async () => {
    const http = upstream();
    const plain = await runToolContract(wikipediaGetReferences, REQUEST);
    const empty = await runToolContract(wikipediaGetReferences, { ...REQUEST, variant: '' });
    expect(empty.structuredContent).toEqual(plain.structuredContent);
    expect(empty.content).toEqual(plain.content);
    expect(sent(http)).toEqual([
      ['parse', null, null],
      ['query', null, null],
      ['parse', null, null],
      ['query', null, null],
    ]);
  });

  it.each([
    {
      language: 'zh-cn',
      message:
        'Language edition "zh-cn" does not exist on Wikipedia: "zh-cn" is a script variant of the "zh" edition. Pass language: "zh" with variant: "zh-cn".',
      hint: 'Pass language: "zh" with variant: "zh-cn".',
      requests: [['siteinfo', null, null]],
    },
    {
      // Not a variant of anything: no edition answers to "xx", so no variant list is read.
      language: 'xx-yy',
      message:
        'Language edition "xx-yy" does not exist on Wikipedia. Use a valid Wikipedia language code such as "fr", "de", or "ja".',
      hint: 'Use a valid BCP 47 language code such as "fr", "de", or "ja".',
      requests: [],
    },
  ])(
    'rejects language $language as invalid_language before any read, on both surfaces',
    async ({ language, message, hint, requests }) => {
      const http = upstream();
      const result = await runToolContract(wikipediaGetReferences, { title: '珍珠奶茶', language });
      expect(result.structuredContent).toEqual({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          message,
          data: { language, reason: 'invalid_language', recovery: { hint } },
        },
      });
      expect(text(result)).toContain(message);
      expect(text(result)).toContain('invalid_language');
      expect(sent(http)).toEqual(requests);
    },
  );
});

describe('wikipedia_get_article — section reads still drop footnotes (#72 regression)', () => {
  it('drops markers and reference lists from the same parser HTML the references read uses', async () => {
    stubParse('en.wikipedia.org', () => SEINE);
    const result = await runToolContract(wikipediaGetArticle, {
      title: 'Seine',
      section_index: 18,
    });
    const content = (result.structuredContent as { content: string }).content;
    expect(content).not.toMatch(/\[\d+\]/);
    expect(content).not.toContain('Fiche cours d');
    expect(content).not.toContain('eaufrance');
  });
});

describe('wikipedia_get_references — revision_id wiring and cursor interaction (issue #100)', () => {
  it('reads a historical revision via oldid, accepts matching cursor+revision_id, and rejects conflict pre-fetch', async () => {
    const http = stubParse('en.wikipedia.org', () => SEINE);
    const first = await runToolContract(wikipediaGetReferences, {
      title: 'Seine',
      revision_id: '1381786474',
      limit: 10,
    });
    const out1 = page(first);
    expect(out1.revision_id).toBe('1381786474');
    expect(out1.references).toHaveLength(10);
    expect(new URL(http.calls[0]!.request.url).searchParams.get('oldid')).toBe('1381786474');
    expect(new URL(http.calls[0]!.request.url).searchParams.has('page')).toBe(false);

    const second = await runToolContract(wikipediaGetReferences, {
      title: 'Seine',
      cursor: out1.next_cursor,
      revision_id: 1381786474,
      limit: 10,
    });
    expect(page(second).revision_id).toBe('1381786474');
    expect(page(second).references).toHaveLength(10);

    const callsBefore = http.calls.length;
    const conflict = await runToolContract(wikipediaGetReferences, {
      title: 'Seine',
      cursor: out1.next_cursor,
      revision_id: 999,
    });
    expect(conflict.isError).toBe(true);
    expect(conflict.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_cursor' },
      },
    });
    expect(http.calls.length).toBe(callsBefore);
  });
});

describe('wikipedia_get_references — Cite sub-references (#124)', () => {
  /**
   * Real Extension:Cite HTML shapes captured from `en.wikipedia.org` `Moon` (rev 1392864377) and
   * grouped `data-mw-group="lower-alpha"` sub-references from live MediaWiki Cite parse:
   * - grouped un-ID'd parent (`lower-alpha` -> `[a.1]`, `[a.2]`)
   * - ID'd parent (`cite_note-k502-35`, `[31]`) with two sub-references (`[31.1]`, `[31.2]`)
   * - un-ID'd parent (Connors 2023) with two sub-references (`[35.1]`, `[35.2]`)
   * - bare `<li>` with neither `id` nor sub-references (must be skipped)
   * - ordinary footnote (`cite_note-plain-43`, `[36]`) without sub-references
   */
  const SUBREF_HTML = [
    '<div class="mw-content-ltr mw-parser-output" lang="en" dir="ltr">',
    '<p>Notes<sup id="cite&#95;ref-2" class="reference"><a href="#cite_note-2"><span class="cite-bracket">&#91;</span>a.1<span class="cite-bracket">&#93;</span></a></sup>',
    '<sup id="cite&#95;ref-3" class="reference"><a href="#cite_note-3"><span class="cite-bracket">&#91;</span>a.2<span class="cite-bracket">&#93;</span></a></sup>',
    '<sup id="cite&#95;ref-k502&#95;35-0" class="reference"><a href="#cite_note-k502-35"><span class="cite-bracket">&#91;</span>31<span class="cite-bracket">&#93;</span></a></sup>',
    '<sup id="cite&#95;ref-36" class="reference"><a href="#cite_note-36"><span class="cite-bracket">&#91;</span>31.1<span class="cite-bracket">&#93;</span></a></sup>',
    '<sup id="cite&#95;ref-37" class="reference"><a href="#cite_note-37"><span class="cite-bracket">&#91;</span>31.2<span class="cite-bracket">&#93;</span></a></sup>',
    '<sup id="cite&#95;ref-42" class="reference"><a href="#cite_note-42"><span class="cite-bracket">&#91;</span>35.1<span class="cite-bracket">&#93;</span></a></sup>',
    '<sup id="cite&#95;ref-190" class="reference"><a href="#cite_note-190"><span class="cite-bracket">&#91;</span>35.2<span class="cite-bracket">&#93;</span></a></sup>',
    '<sup id="cite&#95;ref-plain&#95;43-0" class="reference"><a href="#cite_note-plain-43"><span class="cite-bracket">&#91;</span>36<span class="cite-bracket">&#93;</span></a></sup>.</p>',
    '<div class="mw-references-wrap"><ol class="references" data-mw-group="lower-alpha">',
    '<li><span class="mw-cite-backlink">^</span> <span class="reference-text">Group parent text.</span>',
    '<ol class="mw-subreference-list"><li id="cite&#95;note-2"><span class="mw-cite-backlink"><b><a href="#cite_ref-2">^</a></b></span> <span class="reference-text">p. 1</span></li>',
    '<li id="cite&#95;note-3"><span class="mw-cite-backlink"><b><a href="#cite_ref-3">^</a></b></span> <span class="reference-text">p. 2 <a rel="nofollow" class="external text" href="https://example.org/sub">Sub</a></span></li>',
    '</ol></li>',
    '</ol></div>',
    '<div class="mw-references-wrap"><ol class="references">',
    '<li id="cite&#95;note-k502-35"><span class="mw-cite-backlink"><b><a href="#cite_ref-k502_35-0">^</a></b></span> <span class="reference-text"><cite id="CITEREFMetzgerGrundySykesStern2022" class="citation journal cs1">Metzger, Philip T. (2022). <a rel="nofollow" class="external text" href="https://linkinghub.elsevier.com/retrieve/pii/S0019103521004206">"Moons are planets"</a>. <i>Icarus</i>. <a href="/wiki/Doi_(identifier)">doi</a>:<a rel="nofollow" class="external text" href="https://doi.org/10.1016%2Fj.icarus.2021.114768">10.1016/j.icarus.2021.114768</a>.</cite></span>',
    '<ol class="mw-subreference-list"><li id="cite&#95;note-36"><span class="mw-cite-backlink"><b><a href="#cite_ref-36">^</a></b></span> <span class="reference-text">p. 7</span></li>',
    '<li id="cite&#95;note-37"><span class="mw-cite-backlink"><b><a href="#cite_ref-37">^</a></b></span> <span class="reference-text">p. 25</span></li>',
    '</ol></li>',
    '<li><span class="mw-cite-backlink">^</span> <span class="reference-text"><cite id="CITEREFConnors2023" class="citation cs1">Connors, Nicholas (2023). "Barycenter of the Earth-Moon System". <a href="/wiki/Bibcode_(identifier)">Bibcode</a>:<a rel="nofollow" class="external text" href="https://scixplorer.org/abs/2023els..book...69C">2023els..book...69C</a>. <a href="/wiki/Doi_(identifier)">doi</a>:<a rel="nofollow" class="external text" href="https://doi.org/10.1007%2F978-3-319-14541-9_151">10.1007/978-3-319-14541-9_151</a>.</cite></span>',
    '<ol class="mw-subreference-list"><li id="cite&#95;note-42"><span class="mw-cite-backlink"><b><a href="#cite_ref-42">^</a></b></span> <span class="reference-text">p. 70</span></li>',
    '<li id="cite&#95;note-190"><span class="mw-cite-backlink"><b><a href="#cite_ref-190">^</a></b></span> <span class="reference-text">p. 69</span></li>',
    '</ol></li>',
    '<li><span class="mw-cite-backlink">^</span> <span class="reference-text">Bare orphan item without id or sub-references.</span></li>',
    '<li id="cite&#95;note-plain-43"><span class="mw-cite-backlink"><b><a href="#cite_ref-plain_43-0">^</a></b></span> <span class="reference-text">Ordinary footnote.</span></li>',
    '</ol></div></div>',
  ].join('\n');

  it('emits IDd parents, nested sub-references, grouped sub-references, and un-IDd parents in document order while skipping bare items', async () => {
    stubParse('en.wikipedia.org', () => ({
      parse: { title: 'Moon', pageid: 19331, revid: 1392864377, text: SUBREF_HTML },
    }));
    const result = await runToolContract(wikipediaGetReferences, { title: 'Moon', limit: 50 });
    const out = page(result);

    expect(out.total_references).toBe(8);
    expect(out.references.map((entry) => [entry.id, entry.group, entry.label])).toEqual([
      ['cite_note-2', 'lower-alpha', 'a.1'],
      ['cite_note-3', 'lower-alpha', 'a.2'],
      ['cite_note-k502-35', undefined, '31'],
      ['cite_note-36', undefined, '31.1'],
      ['cite_note-37', undefined, '31.2'],
      ['cite_note-42', undefined, '35.1'],
      ['cite_note-190', undefined, '35.2'],
      ['cite_note-plain-43', undefined, '36'],
    ]);

    // Grouped un-ID'd parent: sub-ref inherits group, omits parent.id and parent.label.
    expect(out.references[0]).toEqual({
      id: 'cite_note-2',
      group: 'lower-alpha',
      label: 'a.1',
      text: 'p. 1',
      parent: { text: 'Group parent text.' },
    });
    expect(out.references[1]).toEqual({
      id: 'cite_note-3',
      group: 'lower-alpha',
      label: 'a.2',
      text: 'p. 2 Sub',
      urls: ['https://example.org/sub'],
      parent: { text: 'Group parent text.' },
    });

    // ID'd parent: emitted once without `parent`, followed by sub-refs carrying parent.id & parent.label.
    const metzgerText =
      'Metzger, Philip T. (2022). "Moons are planets". Icarus. doi:10.1016/j.icarus.2021.114768.';
    const metzgerUrls = [
      'https://linkinghub.elsevier.com/retrieve/pii/S0019103521004206',
      'https://doi.org/10.1016%2Fj.icarus.2021.114768',
    ];
    const metzgerDois = ['10.1016/j.icarus.2021.114768'];
    expect(out.references[2]).toEqual({
      id: 'cite_note-k502-35',
      label: '31',
      text: metzgerText,
      urls: metzgerUrls,
      dois: metzgerDois,
    });
    expect(out.references[3]).toEqual({
      id: 'cite_note-36',
      label: '31.1',
      text: 'p. 7',
      parent: {
        id: 'cite_note-k502-35',
        label: '31',
        text: metzgerText,
        urls: metzgerUrls,
        dois: metzgerDois,
      },
    });
    expect(out.references[4]).toEqual({
      id: 'cite_note-37',
      label: '31.2',
      text: 'p. 25',
      parent: {
        id: 'cite_note-k502-35',
        label: '31',
        text: metzgerText,
        urls: metzgerUrls,
        dois: metzgerDois,
      },
    });

    // Un-ID'd parent (Connors 2023): not emitted standalone; sub-refs carry parent without id/label.
    const connorsParent = {
      text: 'Connors, Nicholas (2023). "Barycenter of the Earth-Moon System". Bibcode:2023els..book...69C. doi:10.1007/978-3-319-14541-9_151.',
      urls: [
        'https://scixplorer.org/abs/2023els..book...69C',
        'https://doi.org/10.1007%2F978-3-319-14541-9_151',
      ],
      dois: ['10.1007/978-3-319-14541-9_151'],
    };
    expect(out.references[5]).toEqual({
      id: 'cite_note-42',
      label: '35.1',
      text: 'p. 70',
      parent: connorsParent,
    });
    expect(out.references[6]).toEqual({
      id: 'cite_note-190',
      label: '35.2',
      text: 'p. 69',
      parent: connorsParent,
    });

    // Ordinary footnote omits `parent` on both surfaces.
    expect(out.references[7]).toEqual({
      id: 'cite_note-plain-43',
      label: '36',
      text: 'Ordinary footnote.',
    });
    const markdown = text(result);
    expect(markdown).toContain('- \\[36\\] cite\\_note-plain-43\n  Ordinary footnote.');
    expect(markdown.split('- \\[36\\] cite\\_note-plain-43')[1]).not.toContain('Parent');
  });

  it('strips ol.mw-subreference-list before parent fallback extraction when span.reference-text is absent', async () => {
    const html = [
      '<p><sup class="reference"><a href="#cite_note-p1">[1]</a></sup>',
      '<sup class="reference"><a href="#cite_note-sub1">[1.1]</a></sup>',
      '<sup class="reference"><a href="#cite_note-sub2">[2.1]</a></sup></p>',
      '<ol class="references">',
      '<li id="cite_note-p1">Parent only <a rel="nofollow" class="external text" href="https://example.org/p1">P1</a> <a rel="nofollow" class="external text" href="https://doi.org/10.1000/p1">doi</a> <a href="#CITEREFP1">P1</a>',
      '<ol class="mw-subreference-list"><li id="cite_note-sub1">Sub only <a rel="nofollow" class="external text" href="https://example.org/s1">S1</a> <a rel="nofollow" class="external text" href="https://doi.org/10.1000/s1">doi</a> <a href="#CITEREFS1">S1</a></li></ol></li>',
      '<li>Un-IDd parent <a rel="nofollow" class="external text" href="https://example.org/p2">P2</a>',
      '<ol class="mw-subreference-list"><li id="cite_note-sub2">Sub two <a rel="nofollow" class="external text" href="https://example.org/s2">S2</a></li></ol></li>',
      '</ol>',
      '<ul><li><cite id="CITEREFP1">Work P1.</cite></li><li><cite id="CITEREFS1">Work S1.</cite></li></ul>',
    ].join('');
    stubParse('en.wikipedia.org', () => ({
      parse: { title: 'Fallback', pageid: 1, revid: 9, text: html },
    }));
    const out = page(await runToolContract(wikipediaGetReferences, { title: 'Fallback' }));

    expect(out.total_references).toBe(3);
    expect(out.references[0]).toEqual({
      id: 'cite_note-p1',
      label: '1',
      text: 'Parent only P1 doi P1',
      urls: ['https://example.org/p1', 'https://doi.org/10.1000/p1'],
      dois: ['10.1000/p1'],
      work_ids: ['CITEREFP1'],
    });
    expect(out.references[1]).toEqual({
      id: 'cite_note-sub1',
      label: '1.1',
      text: 'Sub only S1 doi S1',
      urls: ['https://example.org/s1', 'https://doi.org/10.1000/s1'],
      dois: ['10.1000/s1'],
      work_ids: ['CITEREFS1'],
      parent: {
        id: 'cite_note-p1',
        label: '1',
        text: 'Parent only P1 doi P1',
        urls: ['https://example.org/p1', 'https://doi.org/10.1000/p1'],
        dois: ['10.1000/p1'],
        work_ids: ['CITEREFP1'],
      },
    });
    expect(out.references[2]).toEqual({
      id: 'cite_note-sub2',
      label: '2.1',
      text: 'Sub two S2',
      urls: ['https://example.org/s2'],
      parent: {
        text: 'Un-IDd parent P2',
        urls: ['https://example.org/p2'],
      },
    });
  });

  it('resolves parent.work_ids into page.works across page boundaries and for un-IDd parents without duplicates', async () => {
    const html = [
      '<p><sup class="reference"><a href="#cite_note-1">[1]</a></sup>',
      '<sup class="reference"><a href="#cite_note-2">[1.1]</a></sup>',
      '<sup class="reference"><a href="#cite_note-3">[2.1]</a></sup></p>',
      '<ol class="references">',
      '<li id="cite_note-1"><span class="reference-text"><a href="#CITEREFAlpha2020">Alpha 2020</a>.</span>',
      '<ol class="mw-subreference-list"><li id="cite_note-2"><span class="reference-text">p. 12</span></li></ol></li>',
      '<li><span class="reference-text"><a href="#CITEREFBeta2021">Beta 2021</a>.</span>',
      '<ol class="mw-subreference-list"><li id="cite_note-3"><span class="reference-text">cf. <a href="#CITEREFBeta2021">Beta 2021</a>; <a href="#CITEREFGamma2022">Gamma 2022</a>.</span></li></ol></li>',
      '<li><span class="reference-text"><a href="#CITEREFOrphan2023">Orphan 2023</a>.</span><ol class="mw-subreference-list"></ol></li>',
      '</ol>',
      '<ul>',
      '<li><cite id="CITEREFAlpha2020">Alpha, A. (2020). First Book.</cite></li>',
      '<li><cite id="CITEREFBeta2021">Beta, B. (2021). Second Book.</cite></li>',
      '<li><cite id="CITEREFGamma2022">Gamma, G. (2022). Third Book.</cite></li>',
      '<li><cite id="CITEREFOrphan2023">Orphan, O. (2023). Unused.</cite></li>',
      '</ul>',
    ].join('');
    stubParse('en.wikipedia.org', () => ({
      parse: { title: 'WorksPaging', pageid: 2, revid: 11, text: html },
    }));

    const pages = (await walk('WorksPaging', 'en', 1)).map(page);
    expect(pages).toHaveLength(3);

    // Page 1: ID'd parent.
    expect(pages[0]!.references.map((entry) => entry.id)).toEqual(['cite_note-1']);
    expect(pages[0]!.works.map((work) => work.id)).toEqual(['CITEREFAlpha2020']);

    // Page 2: sub-reference alone on a later page still resolves parent's work_id.
    expect(pages[1]!.references).toEqual([
      {
        id: 'cite_note-2',
        label: '1.1',
        text: 'p. 12',
        parent: {
          id: 'cite_note-1',
          label: '1',
          text: 'Alpha 2020.',
          work_ids: ['CITEREFAlpha2020'],
        },
      },
    ]);
    expect(pages[1]!.works).toEqual([
      { id: 'CITEREFAlpha2020', text: 'Alpha, A. (2020). First Book.' },
    ]);

    // Page 3: sub-reference of an un-ID'd parent resolves both own and parent work_ids, deduplicated.
    expect(pages[2]!.references).toEqual([
      {
        id: 'cite_note-3',
        label: '2.1',
        text: 'cf. Beta 2021; Gamma 2022.',
        work_ids: ['CITEREFBeta2021', 'CITEREFGamma2022'],
        parent: {
          text: 'Beta 2021.',
          work_ids: ['CITEREFBeta2021'],
        },
      },
    ]);
    expect(pages[2]!.works.map((work) => work.id)).toEqual(['CITEREFBeta2021', 'CITEREFGamma2022']);

    // Empty ol.mw-subreference-list on an un-ID'd parent does not resolve orphan work into extractReferences.
    expect(extractReferences(html).works.has('CITEREFOrphan2023')).toBe(false);
  });

  it('keeps ordinary nested lists inside span.reference-text alongside a sibling ol.mw-subreference-list', async () => {
    const html = [
      '<p><sup class="reference"><a href="#cite_note-1">[1]</a></sup>',
      '<sup class="reference"><a href="#cite_note-2">[1.1]</a></sup></p>',
      '<ol class="references">',
      '<li id="cite_note-1"><span class="reference-text">Sources:<ol start="2"><li>Edition A.</li><li>Edition B.</li></ol></span>',
      '<ol class="mw-subreference-list"><li id="cite_note-2"><span class="reference-text">Pages:<ul><li>p. 3</li><li>p. 4</li></ul></span></li></ol></li>',
      '</ol>',
    ].join('');
    stubParse('en.wikipedia.org', () => ({
      parse: { title: 'NestedWithSub', pageid: 3, revid: 13, text: html },
    }));
    const out = page(await runToolContract(wikipediaGetReferences, { title: 'NestedWithSub' }));

    expect(out.total_references).toBe(2);
    expect(out.references[0]).toEqual({
      id: 'cite_note-1',
      label: '1',
      text: 'Sources:\n\n2. Edition A.\n3. Edition B.',
    });
    expect(out.references[1]).toEqual({
      id: 'cite_note-2',
      label: '1.1',
      text: 'Pages:\n\n- p. 3\n- p. 4',
      parent: {
        id: 'cite_note-1',
        label: '1',
        text: 'Sources:\n\n2. Edition A.\n3. Edition B.',
      },
    });
  });

  it('renders all parent fields in content[] with exact CommonMark text and link round-trip parity', async () => {
    const parentUrl = 'https://example.org/wiki/M*A*S*H_(TV_series)?a=1&b=2';
    const parentDoiUrl = 'https://doi.org/10.1007%2F978-3-319-14541-9_151';
    const subUrl = 'https://example.org/Star-Repair_-_Sub.pdf';
    const subDoiUrl = 'https://doi.org/10.1016%2Fj.icarus.2021.114768';
    const html = [
      '<p><sup class="reference"><a href="#cite_note-k_1">[1]</a></sup>',
      '<sup class="reference"><a href="#cite_note-s_1">[1.1]</a></sup>',
      '<sup class="reference"><a href="#cite_note-s_2">[2.1]</a></sup></p>',
      '<ol class="references">',
      `<li id="cite_note-k_1"><span class="reference-text">Parent *text* &amp; [note]:<ul><li>One<ol><li>Sub-item</li></ol></li><li>Two</li></ul> <a rel="nofollow" class="external text" href="https://example.org/wiki/M*A*S*H_(TV_series)?a=1&amp;b=2">Link</a> <a rel="nofollow" class="external text" href="${parentDoiUrl}">doi</a> <a rel="nofollow" class="external text" href="//example.org/p_-_rel">rel</a> <a href="#CITEREFParent2020">Parent 2020</a></span>`,
      `<ol class="mw-subreference-list"><li id="cite_note-s_1"><span class="reference-text">p. 7 *quoted* <a rel="nofollow" class="external text" href="${subUrl}">PDF</a> <a rel="nofollow" class="external text" href="${subDoiUrl}">doi</a> <a href="#CITEREFSub2021">Sub 2021</a></span></li></ol></li>`,
      '<li><span class="reference-text">Bare *parent* text.</span>',
      '<ol class="mw-subreference-list"><li id="cite_note-s_2"><span class="reference-text">p. 9</span></li></ol></li>',
      '</ol>',
      '<ul><li><cite id="CITEREFParent2020">Parent Work.</cite></li><li><cite id="CITEREFSub2021">Sub Work.</cite></li></ul>',
    ].join('');
    stubParse('en.wikipedia.org', () => ({
      parse: { title: 'RoundTrip', pageid: 4, revid: 17, text: html },
    }));

    const result = await runToolContract(wikipediaGetReferences, { title: 'RoundTrip' });
    const out = page(result);
    const markdown = text(result);

    // Every absolute http(s) URL (article, revision, parent entry, sub-ref, sub-ref parent) links verbatim.
    const targets = parseTargets(markdown);
    expect(targets.map((target) => target.href)).toEqual([
      out.url,
      'https://en.wikipedia.org/w/index.php?oldid=17',
      parentUrl,
      parentDoiUrl,
      subUrl,
      subDoiUrl,
      parentUrl,
      parentDoiUrl,
    ]);
    expect(targets.every((target) => target.kind === 'link')).toBe(true);

    // CommonMark text round-trip preserves parent id, label, nested list, protocol-relative URL, DOIs, and Work IDs.
    const readBack = readBackText(markdown);
    expect(readBack).toContain('[1.1] cite_note-s_1');
    expect(readBack).toContain('p. 7 *quoted* PDF doi Sub 2021');
    expect(readBack).toContain('DOI: 10.1016/j.icarus.2021.114768');
    expect(readBack).toContain('Work: CITEREFSub2021');
    expect(readBack).toContain('Parent: [1] cite_note-k_1');
    expect(readBack).toContain('Parent *text* & [note]:');
    expect(readBack).toContain('- One\n  1. Sub-item\n- Two');
    expect(readBack).toContain('Parent URL: //example.org/p_-_rel');
    expect(readBack).toContain('Parent DOI: 10.1007/978-3-319-14541-9_151');
    expect(readBack).toContain('Parent Work: CITEREFParent2020');
    expect(readBack).toContain('[2.1] cite_note-s_2\np. 9\nParent:\nBare *parent* text.');
  });

  describe('sub-reference scanner stays linear in payload size', () => {
    const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));

    it.each([
      [
        'repeated unclosed mw-subreference-list openers',
        (n: number) =>
          `<ol class="references"><li><span class="reference-text">P</span>${fill('<ol class="mw-subreference-list">', n)}</li></ol>`,
      ],
      [
        'unclosed sub-list with unclosed li openers',
        (n: number) =>
          `<ol class="references"><li><span class="reference-text">P</span><ol class="mw-subreference-list">${fill('<li id="cite_note-x">', n)}</ol></li></ol>`,
      ],
      [
        'many valid sub-references under one parent',
        (n: number) =>
          `<ol class="references"><li><span class="reference-text">P</span><ol class="mw-subreference-list">${fill('<li id="cite_note-x"><span class="reference-text">p</span></li>', n)}</ol></li></ol>`,
      ],
    ])(
      'scales linearly on %s',
      (_name, shape) => {
        expectLinearGrowth(extractReferences, shape, 1_250);
      },
      0,
    );
  });
});

describe('wikipedia_get_references — article URL inputs & cursor equivalence (#131)', () => {
  const twoRefHtml =
    '<p><sup class="reference"><a href="#cite_note-1">[1]</a></sup><sup class="reference"><a href="#cite_note-2">[2]</a></sup></p>' +
    '<ol class="references">' +
    '<li id="cite_note-1"><span class="reference-text">Ref one.</span></li>' +
    '<li id="cite_note-2"><span class="reference-text">Ref two.</span></li>' +
    '</ol>';

  it('redeems references cursors interchangeably between URL and plain title in both directions and enforces ?oldid= conflicts', async () => {
    stubParse('en.wikipedia.org', () => ({
      parse: { title: 'Great Seattle Fire', pageid: 787457, revid: 1392448055, text: twoRefHtml },
    }));

    // Page 1 URL → Page 2 plain title
    const p1Url = await runToolContract(wikipediaGetReferences, {
      title: 'https://en.wikipedia.org/wiki/Great_Seattle_Fire#References',
      limit: 1,
    });
    expect(p1Url.isError).toBeFalsy();
    const out1 = page(p1Url);
    expect(out1.next_cursor).toBeTruthy();

    const p2Plain = await runToolContract(wikipediaGetReferences, {
      title: 'Great Seattle Fire',
      cursor: out1.next_cursor,
      limit: 1,
    });
    expect(p2Plain.isError).toBeFalsy();
    expect(page(p2Plain).references.map((r) => r.id)).toEqual(['cite_note-2']);

    // Page 1 plain title → Page 2 URL
    const p1Plain = await runToolContract(wikipediaGetReferences, {
      title: 'Great Seattle Fire',
      limit: 1,
    });
    const cursorFromPlain = page(p1Plain).next_cursor;
    expect(cursorFromPlain).toBeTruthy();

    const p2Url = await runToolContract(wikipediaGetReferences, {
      title: 'https://en.m.wikipedia.org/w/index.php?title=Great+Seattle+Fire',
      cursor: cursorFromPlain,
      limit: 1,
    });
    expect(p2Url.isError).toBeFalsy();
    expect(page(p2Url).references.map((r) => r.id)).toEqual(['cite_note-2']);

    // Conflicting revision_id + ?oldid= fails invalid_revision_id pre-fetch.
    const revConflict = await runToolContract(wikipediaGetReferences, {
      title: 'https://en.wikipedia.org/w/index.php?title=Great_Seattle_Fire&oldid=1392448055',
      revision_id: 999,
    });
    expect(revConflict.isError).toBe(true);
    expect(revConflict.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_revision_id' } },
    });
  });
});

describe('wikipedia_get_references — FlaggedRevs pending_review (#137)', () => {
  const twoRefHtml =
    '<p><sup class="reference"><a href="#cite_note-1">[1]</a></sup><sup class="reference"><a href="#cite_note-2">[2]</a></sup></p>' +
    '<ol class="references">' +
    '<li id="cite_note-1"><span class="reference-text">Ref one.</span></li>' +
    '<li id="cite_note-2"><span class="reference-text">Ref two.</span></li>' +
    '</ol>';

  it('carries pending_review across page 1 and page 2 via cursor snapshot with 1 flagged query total and CommonMark parity', async () => {
    vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
      hosts: { ...EDITIONS, ru: 'https://ru.wikipedia.org' },
      fetchedAt: '2026-12-29T00:00:00.000Z',
    });
    const http = stubParse(
      'ru.wikipedia.org',
      (params) => ({
        parse: {
          title: 'Бронетранспортёр',
          pageid: 260543,
          revid: params.has('oldid') ? Number(params.get('oldid')) : 156250599,
          text: twoRefHtml,
        },
      }),
      () => ({
        batchcomplete: true,
        query: {
          pages: [
            {
              pageid: 260543,
              title: 'Бронетранспортёр',
              flagged: {
                stable_revid: 137060194,
                level: 0,
                level_text: 'stable',
                pending_since: '2024-10-29T20:23:28Z',
              },
            },
          ],
        },
      }),
    );

    const expectedPr = {
      since: '2024-10-29T20:23:28Z',
      reviewed_revision_id: '137060194',
      reviewed_revision_url: 'https://ru.wikipedia.org/w/index.php?oldid=137060194',
    };

    const p1 = await runToolContract(wikipediaGetReferences, {
      title: 'Бронетранспортёр',
      language: 'ru',
      limit: 1,
    });
    const out1 = wikipediaGetReferences.output.parse(p1.structuredContent);
    expect(out1.pending_review).toEqual(expectedPr);
    const md1 = text(p1);
    expect(readBackText(md1)).toContain('Pending review since: 2024-10-29T20:23:28Z');
    expect(readBackText(md1)).toContain('Reviewed revision ID: 137060194');
    expect(parseTargets(md1).map((t) => t.href)).toContain(
      'https://ru.wikipedia.org/w/index.php?oldid=137060194',
    );

    const p2 = await runToolContract(wikipediaGetReferences, {
      title: 'Бронетранспортёр',
      language: 'ru',
      cursor: out1.next_cursor,
      limit: 1,
    });
    const out2 = wikipediaGetReferences.output.parse(p2.structuredContent);
    expect(out2.pending_review).toEqual(expectedPr);
    expect(text(p2)).toContain('**Reviewed revision ID:** 137060194');

    // Exactly 1 flagged query for the entire 2-page walk (0 on page 2).
    expect(
      http.calls.filter((c) => new URL(c.request.url).searchParams.get('prop') === 'flagged'),
    ).toHaveLength(1);

    // Explicit revision_id skips flagged lookup and omits pending_review even with cursor.
    const hist = await runToolContract(wikipediaGetReferences, {
      title: 'Бронетранспортёр',
      language: 'ru',
      cursor: out1.next_cursor,
      revision_id: '156250599',
      limit: 1,
    });
    expect(
      wikipediaGetReferences.output.parse(hist.structuredContent).pending_review,
    ).toBeUndefined();
    expect(text(hist)).not.toContain('Pending review since');
    expect(
      http.calls.filter((c) => new URL(c.request.url).searchParams.get('prop') === 'flagged'),
    ).toHaveLength(1);
  });
});
