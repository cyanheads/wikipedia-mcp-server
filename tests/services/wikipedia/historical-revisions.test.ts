/**
 * @fileoverview Tests for historical revision_id reads across article, sections, and references
 * paths, including ownership verification, error mapping, cursor interaction, and schema linting.
 * @module tests/services/wikipedia/historical-revisions.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { validateDefinitions } from '@cyanheads/mcp-ts-core/linter';
import {
  createFetchMock,
  createInMemoryStorage,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { wikipediaGetArticle } from '@/mcp-server/tools/definitions/wikipedia-get-article.tool.js';
import { wikipediaGetReferences } from '@/mcp-server/tools/definitions/wikipedia-get-references.tool.js';
import { wikipediaGetSections } from '@/mcp-server/tools/definitions/wikipedia-get-sections.tool.js';
import { parseRevisionId, revisionIdInputField } from '@/mcp-server/tools/utils/revision-id.js';
import {
  getWikipediaService,
  initWikipediaService,
} from '@/services/wikipedia/wikipedia-service.js';
import { parseInlineText, parseTargets } from '../../helpers/commonmark.js';
import { expectLinearGrowth } from '../../helpers/cpu-growth.js';
import { ZH_VARIANTS } from '../../helpers/zh-variants.js';

const EDITIONS = {
  en: 'https://en.wikipedia.org',
  zh: 'https://zh.wikipedia.org',
};

const contentText = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((block) => block.text ?? '').join('\n');

function expectPermalink(result: Awaited<ReturnType<typeof runToolContract>>, revision: number) {
  const href = `https://en.wikipedia.org/w/index.php?oldid=${revision}`;
  expect(result.structuredContent).toHaveProperty('revision_url', href);
  expect(parseTargets(contentText(result))).toContainEqual({
    kind: 'link',
    text: 'en.wikipedia.org',
    href,
  });
}

const actionIs = (action: string) => (request: Request) =>
  new URL(request.url).searchParams.get('action') === action;

const GSF_REV = 1361971405;
const GSF_OLD_REV = 4467345;
const GSF_PAGEID = 787457;

const GSF_TOC = {
  sections: [
    {
      tocLevel: 1,
      hLevel: 2,
      line: 'Early Seattle',
      number: '1',
      index: '1',
      anchor: 'Early_Seattle',
    },
    {
      tocLevel: 1,
      hLevel: 2,
      line: 'Events of the fire',
      number: '2',
      index: '2',
      anchor: 'Events_of_the_fire',
    },
    {
      tocLevel: 2,
      hLevel: 3,
      line: 'Transcluded note',
      number: '2.1',
      index: 'T-1',
      anchor: 'Transcluded_note',
    },
  ],
};

beforeEach(() => {
  vi.restoreAllMocks();
  initWikipediaService({} as AppConfig, createInMemoryStorage(), 'test');
  vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
    hosts: EDITIONS,
    fetchedAt: '2026-12-05T00:00:00.000Z',
  });
});

describe('definition linter validation for all three tools with revision_id', () => {
  it('passes validateDefinitions with 0 errors and 0 warnings', () => {
    const report = validateDefinitions({
      tools: [wikipediaGetArticle, wikipediaGetSections, wikipediaGetReferences],
    });
    expect(report.passed).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([]);
  });
});

describe('characterization — current reads without revision_id remain intact', () => {
  it('current full article read uses action=parse and fetches revision metadata via revids', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Great Seattle Fire',
            pageid: GSF_PAGEID,
            revid: 1390000000,
            text: '<div class="mw-parser-output"><p>Current article body.</p></div>',
            tocdata: { sections: [] },
            properties: {},
          },
        }),
      },
      {
        match: actionIs('query'),
        respond: Response.json({
          query: {
            pages: [
              {
                pageid: GSF_PAGEID,
                title: 'Great Seattle Fire',
                fullurl: 'https://en.wikipedia.org/wiki/Great_Seattle_Fire',
                revisions: [{ revid: 1390000000, timestamp: '2026-11-01T00:00:00Z' }],
              },
            ],
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await runToolContract(wikipediaGetArticle, { title: 'Great Seattle Fire' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      title: 'Great Seattle Fire',
      revision_id: '1390000000',
      last_modified: '2026-11-01T00:00:00Z',
      content: 'Current article body.',
    });
    expectPermalink(result, 1390000000);
    expect(http.calls).toHaveLength(2);
    expect(new URL(http.calls[0]!.request.url).searchParams.get('action')).toBe('parse');
    expect(new URL(http.calls[1]!.request.url).searchParams.get('revids')).toBe('1390000000');
  });
});

describe('wikipedia_get_article — historical full-article reads with revision_id', () => {
  it('routes full-article revision_id through action=parse&oldid, renders HTML, composes url, omits last_modified', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Great Seattle Fire',
            pageid: GSF_PAGEID,
            revid: GSF_OLD_REV,
            text: '<div class="mw-parser-output"><p>The fire began with a <b>glue pot</b> in 1889.</p><h2>Early Seattle</h2><p>Wooden buildings.</p></div>',
            tocdata: GSF_TOC,
            properties: {},
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    // String revision_id accepted and echoed as string; fast-path ownership costs 0 extra requests.
    const result = await runToolContract(wikipediaGetArticle, {
      title: 'Great Seattle Fire',
      revision_id: String(GSF_OLD_REV),
    });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent as Record<string, unknown>;
    expect(out).toMatchObject({
      title: 'Great Seattle Fire',
      pageid: GSF_PAGEID,
      content_type: 'full_article',
      truncated: false,
      revision_id: String(GSF_OLD_REV),
      url: 'https://en.wikipedia.org/wiki/Great_Seattle_Fire',
      language: 'en',
    });
    expect(out).not.toHaveProperty('last_modified');
    expect(out).not.toHaveProperty('page_type');
    expect(String(out.content)).toContain('glue pot');
    expect(String(out.content)).toContain('== Early Seattle ==');

    const rendered = contentText(result);
    expect(rendered).toContain(`**Revision ID:** ${GSF_OLD_REV}`);
    expectPermalink(result, GSF_OLD_REV);
    expect(rendered).not.toContain('**Last modified:**');
    expect(rendered).toContain('glue pot');

    expect(http.calls).toHaveLength(1);
    const params = new URL(http.calls[0]!.request.url).searchParams;
    expect(params.get('action')).toBe('parse');
    expect(params.get('oldid')).toBe(String(GSF_OLD_REV));
    expect(params.has('page')).toBe(false);
    expect(params.get('prop')).toBe('text|revid|tocdata|properties');
    expect(params.get('disableeditsection')).toBe('true');
    expect(params.get('disabletoc')).toBe('true');
    expect(params.get('disablelimitreport')).toBe('true');
  });

  it('omits url on historical full-article read when WIKIPEDIA_BASE_URL override is set', async () => {
    initWikipediaService(
      {} as AppConfig,
      createInMemoryStorage(),
      'test',
      'https://wiki.internal.example',
    );
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Great Seattle Fire',
            pageid: GSF_PAGEID,
            revid: GSF_OLD_REV,
            text: '<p>Historical body.</p>',
            tocdata: { sections: [] },
            properties: {},
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await runToolContract(wikipediaGetArticle, {
      title: 'Great Seattle Fire',
      revision_id: GSF_OLD_REV,
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).not.toHaveProperty('url');
  });

  it('detects page_type: disambiguation from parse.properties on historical full-article read', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Mercury',
            pageid: 19007,
            revid: 9001,
            text: '<p>Mercury may refer to:</p><ul><li>Mercury (planet)</li></ul>',
            tocdata: { sections: [] },
            properties: { disambiguation: '' },
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await runToolContract(wikipediaGetArticle, {
      title: 'Mercury',
      revision_id: 9001,
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      title: 'Mercury',
      page_type: 'disambiguation',
      revision_id: '9001',
      notice: expect.stringContaining('disambiguation page'),
    });
    expect(contentText(result)).toContain('**Page type:** disambiguation');
  });

  it('outlines an overflowing historical full-article read using parse.tocdata without extra TOC requests and advises keeping revision_id', async () => {
    const bigBody = 'Seattle burned through Pioneer Square. '.repeat(2_500);
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Great Seattle Fire',
            pageid: GSF_PAGEID,
            revid: GSF_REV,
            text: `<p>Lead paragraph.</p><h2>Early Seattle</h2><p>${bigBody}</p><h2>Events of the fire</h2><p>Details.</p><h3>Transcluded note</h3><p>Borrowed.</p>`,
            tocdata: GSF_TOC,
            properties: {},
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await runToolContract(wikipediaGetArticle, {
      title: 'Great Seattle Fire',
      revision_id: GSF_REV,
    });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent as {
      truncated: boolean;
      sections_suggested: boolean;
      content: string;
      revision_id: string;
      notice?: string;
    };
    expect(out.truncated).toBe(true);
    expectPermalink(result, GSF_REV);
    expect(out.sections_suggested).toBe(true);
    expect(out.revision_id).toBe(String(GSF_REV));
    // Valid indices from parse.tocdata appear; transcluded T-1 stays unindexed.
    expect(out.content).toContain('(section_index: 0)');
    expect(out.content).toContain('(section_index: 1)');
    expect(out.content).toContain('(section_index: 2)');
    expect(out.content).not.toContain('T-1');
    // Outline guidance tells caller to pass revision_id alongside section_index or full_text: true.
    expect(out.content).toContain(`revision_id ${GSF_REV}`);
    expect(out.content).toContain(`full_text: true together with revision_id ${GSF_REV}`);
    expect(out.notice).toBeUndefined();
    // Only ONE upstream call — no current-page getArticleToc call!
    expect(http.calls).toHaveLength(1);
    expect(parseInlineText(contentText(result))).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`full_text: true together with revision_id ${GSF_REV}`),
      ]),
    );
  });

  it('returns full historical text on full_text: true without outlining, without TOC-unavailable or empty-section notices, while keeping the inline table cap (#119, #120)', async () => {
    const bigBody = 'Seattle burned through Pioneer Square. '.repeat(2_500);
    const bigRows = Array.from(
      { length: 500 },
      (_, i) => `<tr><td>Row ${i}</td><td>${'x'.repeat(90)}</td></tr>`,
    ).join('');
    const bigTable = `<table class="wikitable"><tr><th>Name</th><th>Value</th></tr>${bigRows}</table>`;
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Great Seattle Fire',
            pageid: GSF_PAGEID,
            revid: GSF_REV,
            // Omit tocdata intentionally and include an empty heading + oversized table.
            text: `<div class="mw-parser-output"><p>Lead paragraph.</p><h2>Early Seattle</h2><p>${bigBody}</p><h2>Data</h2>${bigTable}<h2>References</h2></div>`,
            properties: {},
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await runToolContract(wikipediaGetArticle, {
      title: 'Great Seattle Fire',
      revision_id: GSF_REV,
      full_text: true,
    });
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent as {
      truncated: boolean;
      original_length?: number;
      sections_suggested?: boolean;
      content: string;
      revision_id: string;
      last_modified?: string;
      notice?: string;
    };
    expect(out.truncated).toBe(false);
    expect(out.original_length).toBeUndefined();
    expect(out.sections_suggested).toBeUndefined();
    expect(out.last_modified).toBeUndefined();
    expect(out.revision_id).toBe(String(GSF_REV));
    // No spurious TOC-unavailable notice (tocdata omitted, no redirect_section) and no #119 notice (historical).
    expect(out.notice).toBeUndefined();
    expect(out.content).toContain('== Early Seattle ==');
    expect(out.content).toContain('Seattle burned through Pioneer Square.');
    expect(out.content).toContain('[table omitted: 501 rows — call with section_index to read]');
    expectPermalink(result, GSF_REV);
    expect(contentText(result)).toContain('== Early Seattle ==');
    expect(contentText(result)).toContain(
      '\\[table omitted: 501 rows — call with section\\_index to read\\]',
    );
    expect(http.calls).toHaveLength(1);
  });

  it('forwards variant on historical full-article read', async () => {
    const http = createFetchMock([
      {
        match: (request) => new URL(request.url).searchParams.get('meta') === 'siteinfo',
        respond: Response.json({
          query: { general: { variants: ZH_VARIANTS.map((code) => ({ code })) } },
        }),
      },
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: '臺灣',
            pageid: 690,
            revid: 95743377,
            text: '<p>台湾历史。</p>',
            tocdata: { sections: [] },
            properties: {},
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await runToolContract(wikipediaGetArticle, {
      title: '臺灣',
      language: 'zh',
      variant: 'zh-cn',
      revision_id: 95743377,
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      title: '臺灣',
      revision_id: '95743377',
      variant: 'zh-cn',
      content: '台湾历史。',
    });
    const parseCall = http.calls.find(
      (call) => new URL(call.request.url).searchParams.get('action') === 'parse',
    );
    expect(new URL(parseCall!.request.url).searchParams.get('variant')).toBe('zh-cn');
    expect(new URL(parseCall!.request.url).searchParams.get('oldid')).toBe('95743377');
  });

  it.each([{}, { section_index: 2 }])(
    'marks chart-only subsections on both historical surfaces %j',
    async (selection) => {
      const http = createFetchMock([
        {
          match: actionIs('parse'),
          respond: Response.json({
            parse: {
              title: 'New Glenn',
              pageid: 1,
              revid: 1389444271,
              text: '<h3>Launches</h3><h4>Configurations</h4><div class="chart noresize"><div>2026</div>Success</div><h4>Landings</h4><div class="chart">1</div>',
              properties: {},
            },
          }),
        },
      ]);
      http.install();
      onTestFinished(() => http.restore());
      const result = await runToolContract(wikipediaGetArticle, {
        title: 'New Glenn',
        revision_id: '1389444271',
        ...selection,
      });
      const expected = [
        '=== Launches ===',
        '==== Configurations ====',
        '[chart omitted]',
        '==== Landings ====',
        '[chart omitted]',
      ];
      expect(result.structuredContent).toMatchObject({
        content: expected.join('\n\n'),
        revision_id: '1389444271',
      });
      expect(parseInlineText(contentText(result)).slice(-5)).toEqual(expected);
    },
  );

  it('omits bogus article-wide (table T) ordinal on oversized tables in historical full reads while keeping section-local ordinals in section reads', async () => {
    const bigRows = Array.from(
      { length: 500 },
      (_, i) => `<tr><td>Row ${i}</td><td>${'x'.repeat(90)}</td></tr>`,
    ).join('');
    const bigTable = `<table class="wikitable"><tr><th>Name</th><th>Value</th></tr><tr><td><img src="a"></td></tr>${bigRows}</table>`;
    const fullHtml =
      `<div class="mw-parser-output">` +
      `<table class="infobox"><tr><th>City</th><td>Seattle</td></tr></table>` +
      `<p>Lead text.</p>` +
      `<h2>History</h2><p>Short history.</p>` +
      `<h2>Data</h2>${bigTable}` +
      `</div>`;
    const section2Html = `<div class="mw-parser-output"><h2>Data</h2>${bigTable}</div>`;

    const http = createFetchMock([
      {
        match: (request) =>
          new URL(request.url).searchParams.get('action') === 'parse' &&
          !new URL(request.url).searchParams.has('section'),
        respond: Response.json({
          parse: {
            title: 'Great Seattle Fire',
            pageid: GSF_PAGEID,
            revid: GSF_OLD_REV,
            text: fullHtml,
            tocdata: GSF_TOC,
            properties: {},
          },
        }),
      },
      {
        match: (request) =>
          new URL(request.url).searchParams.get('action') === 'parse' &&
          new URL(request.url).searchParams.get('section') === '2',
        respond: Response.json({
          parse: {
            title: 'Great Seattle Fire',
            pageid: GSF_PAGEID,
            revid: GSF_OLD_REV,
            text: section2Html,
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const fullResult = await runToolContract(wikipediaGetArticle, {
      title: 'Great Seattle Fire',
      revision_id: GSF_OLD_REV,
    });
    expect(fullResult.isError).toBeFalsy();
    const fullContent = (fullResult.structuredContent as { content: string }).content;
    expect(fullContent).toContain('[table omitted: 501 rows — call with section_index to read]');
    expect(parseInlineText(contentText(fullResult))).toContain(
      '[table omitted: 501 rows — call with section_index to read]',
    );
    expect(fullContent).not.toContain('(table 2)');
    expect(fullContent).not.toContain('(table 1)');

    const sectionResult = await runToolContract(wikipediaGetArticle, {
      title: 'Great Seattle Fire',
      section_index: 2,
      revision_id: GSF_OLD_REV,
    });
    expect(sectionResult.isError).toBeFalsy();
    const sectionContent = (sectionResult.structuredContent as { content: string }).content;
    expect(sectionContent).toContain('[table omitted: 501 rows (table 1)]');
    expect(parseInlineText(contentText(sectionResult))).toContain(
      '[table omitted: 501 rows (table 1)]',
    );
  });
});

describe('wikipedia_get_article — historical section and table reads with revision_id', () => {
  it('flags a pinned section from whole-page properties even when the section has none', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: (request) =>
          Response.json({
            parse: {
              title: 'Mercury',
              revid: 1387325808,
              ...(new URL(request.url).searchParams.has('section')
                ? { text: '<h2>Companies</h2>' }
                : { properties: { disambiguation: '' } }),
            },
          }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());
    const result = await runToolContract(wikipediaGetArticle, {
      title: 'Mercury',
      section_index: 1,
      revision_id: '1387325808',
    });
    expect(result.structuredContent).toMatchObject({
      section_title: 'Companies',
      page_type: 'disambiguation',
      notice: expect.stringContaining('disambiguation page'),
    });
    expect(contentText(result)).toContain('**Page type:** disambiguation');
    expectPermalink(result, 1387325808);
    expect(contentText(result)).toContain('disambiguation page');
  });

  it('uses oldid for both requests and emits no false lookup-unavailable notice', async () => {
    const http = createFetchMock([
      {
        match: (request) => new URL(request.url).searchParams.get('prop') === 'properties|revid',
        respond: Response.json({ parse: { revid: GSF_REV, properties: {} } }),
      },
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Great Seattle Fire',
            pageid: GSF_PAGEID,
            revid: GSF_REV,
            text: '<p>The fire started in a glue pot.</p>',
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await runToolContract(wikipediaGetArticle, {
      title: 'Great Seattle Fire',
      section_index: 0,
      revision_id: GSF_REV,
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      title: 'Great Seattle Fire',
      pageid: GSF_PAGEID,
      section_title: 'Introduction',
      content_type: 'section',
      content: 'The fire started in a glue pot.',
      revision_id: String(GSF_REV),
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(result.structuredContent).not.toHaveProperty('page_type');
    expect(http.calls).toHaveLength(2);
    const lookup = new URL(http.calls[1]!.request.url).searchParams;
    expect(Object.fromEntries(lookup)).toEqual({
      format: 'json',
      formatversion: '2',
      action: 'parse',
      oldid: String(GSF_REV),
      prop: 'properties|revid',
    });
    const params = new URL(http.calls[0]!.request.url).searchParams;
    expect(params.get('oldid')).toBe(String(GSF_REV));
    expect(params.has('page')).toBe(false);
    expect(params.get('section')).toBe('0');
  });

  it('advises wikipedia_get_sections with the same revision_id on nosuchsection', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          error: { code: 'nosuchsection', info: 'There is no section 99.' },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await runToolContract(wikipediaGetArticle, {
      title: 'Great Seattle Fire',
      section_index: 99,
      revision_id: GSF_REV,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message: expect.stringContaining(String(GSF_REV)),
        data: {
          reason: 'invalid_section',
          recovery: {
            hint: expect.stringContaining(`revision_id ${GSF_REV}`),
          },
        },
      },
    });
    expect(contentText(result)).toContain('wikipedia_get_sections');
    expect(contentText(result)).toContain(String(GSF_REV));
  });

  it('table reads accept matching cursor + revision_id and reject conflicting revision_id pre-fetch', async () => {
    const tableHtml =
      '<table class="wikitable"><tr><th>Col</th></tr><tr><td>R1</td></tr><tr><td>R2</td></tr><tr><td>R3</td></tr></table>';
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: { title: 'Tables', pageid: 7, revid: 42, text: tableHtml },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const first = await runToolContract(wikipediaGetArticle, {
      title: 'Tables',
      section_index: 1,
      table_index: 1,
      limit: 2,
      revision_id: 42,
    });
    expect(first.isError).toBeFalsy();
    const cursor = (first.structuredContent as { next_cursor: string }).next_cursor;
    expect(cursor).toBeTruthy();

    // Matching revision_id alongside cursor succeeds.
    const second = await runToolContract(wikipediaGetArticle, {
      title: 'Tables',
      section_index: 1,
      table_index: 1,
      limit: 2,
      cursor,
      revision_id: '42',
    });
    expect(second.isError).toBeFalsy();
    expectPermalink(first, 42);
    expectPermalink(second, 42);
    expect(second.structuredContent).toMatchObject({
      revision_id: '42',
      row_offset: 2,
      rows_returned: 2,
      table_continued: true,
    });

    // Conflicting revision_id alongside cursor rejects pre-fetch with invalid_cursor (0 new HTTP calls).
    const callsBefore = http.calls.length;
    const conflict = await runToolContract(wikipediaGetArticle, {
      title: 'Tables',
      section_index: 1,
      table_index: 1,
      cursor,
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

describe('wikipedia_get_sections — revision_id output and historical reads', () => {
  it('requests revid and outputs revision_id on both surfaces for current and historical reads', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Great Seattle Fire',
            pageid: GSF_PAGEID,
            revid: GSF_REV,
            tocdata: GSF_TOC,
            categories: [{ category: 'History_of_Seattle' }],
            properties: {},
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const current = await runToolContract(wikipediaGetSections, { title: 'Great Seattle Fire' });
    expect(current.isError).toBeFalsy();
    expect(current.structuredContent).toMatchObject({
      title: 'Great Seattle Fire',
      revision_id: String(GSF_REV),
    });
    expect(contentText(current)).toContain(String(GSF_REV));
    expect(new URL(http.calls[0]!.request.url).searchParams.get('prop')).toBe(
      'tocdata|categories|properties|revid',
    );

    const historical = await runToolContract(wikipediaGetSections, {
      title: 'Great Seattle Fire',
      revision_id: GSF_REV,
    });
    expect(historical.isError).toBeFalsy();
    expectPermalink(current, GSF_REV);
    expectPermalink(historical, GSF_REV);
    expect(historical.structuredContent).toMatchObject({
      title: 'Great Seattle Fire',
      revision_id: String(GSF_REV),
    });
    expect(parseInlineText(contentText(historical))).toEqual(
      expect.arrayContaining([expect.stringContaining(String(GSF_REV))]),
    );
    const parses = http.calls.filter(({ request }) => actionIs('parse')(request));
    expect(parses).toHaveLength(2);
    const histParams = new URL(parses[1]!.request.url).searchParams;
    expect(histParams.get('oldid')).toBe(String(GSF_REV));
    expect(histParams.has('page')).toBe(false);
    expect(histParams.get('prop')).toBe('tocdata|categories|properties|revid');
    // Current sections read runs one concurrent prop=flagged lookup; historical read runs none.
    const queries = http.calls.filter(({ request }) => actionIs('query')(request));
    expect(queries).toHaveLength(1);
    expect(new URL(queries[0]!.request.url).searchParams.get('prop')).toBe('flagged');
  });

  it('never falls back to current getArticleFull when revision_id has empty tocdata (fails no_sections)', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Great Seattle Fire',
            pageid: GSF_PAGEID,
            revid: GSF_OLD_REV,
            tocdata: { sections: [] },
            categories: [],
            properties: {},
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await runToolContract(wikipediaGetSections, {
      title: 'Great Seattle Fire',
      revision_id: GSF_OLD_REV,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: {
          reason: 'no_sections',
          recovery: { hint: expect.stringContaining(String(GSF_OLD_REV)) },
        },
      },
    });
    // Strictly 1 call — NO fallback query to current getArticleFull!
    expect(http.calls).toHaveLength(1);
  });
});

describe('wikipedia_get_references — historical reads and cursor interaction', () => {
  const REFS_HTML =
    '<p>Claim<sup class="reference"><a href="#cite_note-1">[1]</a></sup><sup class="reference"><a href="#cite_note-2">[2]</a></sup></p>' +
    '<ol class="references">' +
    '<li id="cite_note-1"><span class="reference-text">Source one.</span></li>' +
    '<li id="cite_note-2"><span class="reference-text">Source two.</span></li>' +
    '</ol>';

  it('passes oldid on page 1, pins revid in next_cursor, accepts matching cursor+revision_id, rejects conflict pre-fetch', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Great Seattle Fire',
            pageid: GSF_PAGEID,
            revid: GSF_REV,
            text: REFS_HTML,
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const page1 = await runToolContract(wikipediaGetReferences, {
      title: 'Great Seattle Fire',
      revision_id: GSF_REV,
      limit: 1,
    });
    expect(page1.isError).toBeFalsy();
    const out1 = page1.structuredContent as {
      revision_id: string;
      next_cursor: string;
      references: Array<{ text: string }>;
    };
    expect(out1.revision_id).toBe(String(GSF_REV));
    expect(out1.references).toEqual([expect.objectContaining({ text: 'Source one.' })]);
    expect(out1.next_cursor).toBeTruthy();

    const p1Params = new URL(http.calls[0]!.request.url).searchParams;
    expect(p1Params.get('oldid')).toBe(String(GSF_REV));
    expect(p1Params.has('page')).toBe(false);

    // Matching cursor + revision_id succeeds.
    const page2 = await runToolContract(wikipediaGetReferences, {
      title: 'Great Seattle Fire',
      cursor: out1.next_cursor,
      revision_id: String(GSF_REV),
      limit: 1,
    });
    expect(page2.isError).toBeFalsy();
    expectPermalink(page1, GSF_REV);
    expectPermalink(page2, GSF_REV);
    expect(page2.structuredContent).toMatchObject({
      revision_id: String(GSF_REV),
      references: [expect.objectContaining({ text: 'Source two.' })],
    });

    // Conflicting cursor + revision_id rejects pre-fetch with invalid_cursor.
    const callsBefore = http.calls.length;
    const conflict = await runToolContract(wikipediaGetReferences, {
      title: 'Great Seattle Fire',
      cursor: out1.next_cursor,
      revision_id: GSF_OLD_REV,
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

describe('historical ownership verification and revision_id error mapping', () => {
  it('redeems legacy alias cursors without inferring a redirect from different titles', async () => {
    const http = createFetchMock([
      {
        match: () => true,
        respond: () =>
          Response.json({
            parse: {
              title: 'Seine',
              revid: 42,
              properties: {},
              text: '<table class="wikitable"><tr><td>A</td></tr><tr><td>B</td></tr></table><ol class="references"><li id="cite_note-1">One</li><li id="cite_note-2">Two</li></ol>',
            },
          }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());
    const legacy = {
      title: 'River Seine',
      revisionId: 42,
      language: 'en',
      limit: 40000,
      offset: 1,
    };
    for (const [tool, selectors, fields] of [
      [wikipediaGetReferences, {}, { kind: 'wikipedia_references_v1' }],
      [
        wikipediaGetArticle,
        { section_index: 0, table_index: 1 },
        { kind: 'wikipedia_table_v1', sectionIndex: 0, tableIndex: 1 },
      ],
    ] as const) {
      const result = await runToolContract(tool, {
        title: legacy.title,
        ...selectors,
        cursor: encodeCursor({ ...legacy, ...fields }),
      });
      expect(result.structuredContent).toMatchObject({ title: 'Seine', revision_id: '42' });
      expect(result.structuredContent).not.toHaveProperty('redirected_from');
      expect(result.structuredContent).not.toHaveProperty('redirect_section');
      expect(contentText(result)).not.toContain('Redirect');
    }
  });

  it.each([
    { title: '2018 Paris flood', fragment: '2018 *Paris* flood', historical: false },
    { title: '2018 Paris flood', fragment: '2018 *Paris* flood', historical: true },
    { title: 'River Seine', fragment: undefined, historical: false },
    { title: 'Seine', fragment: undefined, historical: false },
  ])(
    'keeps the original redirect for $title on every table and footnote page (historical=$historical)',
    async ({ title, fragment, historical }) => {
      const rows = ['One', 'Two', 'Three'];
      const table = `<table class="wikitable">${rows.map((row) => `<tr><td>${row}</td></tr>`).join('')}</table>`;
      const refs = `<ol class="references">${rows.map((row, i) => `<li id="cite_note-${i + 1}"><span class="reference-text">${row}</span></li>`).join('')}</ol>`;
      let moved = false;
      const origin = [{ from: title, to: 'Seine', tofragment: fragment }];
      const http = createFetchMock([
        {
          match: actionIs('parse'),
          respond: (request) => {
            const p = new URL(request.url).searchParams;
            const redirects = p.has('page') && title !== 'Seine' ? origin : [];
            return Response.json({
              parse: {
                title: 'Seine',
                pageid: 54006,
                revid: 42,
                redirects,
                text: p.has('section') ? table : refs,
                properties: {},
              },
            });
          },
        },
        {
          match: actionIs('query'),
          respond: () =>
            Response.json({
              query: { pages: [{ pageid: moved ? 99 : 54006 }], redirects: origin },
            }),
        },
      ]);
      http.install();
      onTestFinished(() => http.restore());
      for (const [tool, selectors] of [
        [wikipediaGetReferences, {}],
        [wikipediaGetArticle, { section_index: 0, table_index: 1 }],
      ] as const) {
        let cursor: string | undefined;
        for (const [i, row] of rows.entries()) {
          moved = i > 0;
          const result = await runToolContract(tool, {
            ...selectors,
            title,
            limit: 1,
            cursor,
            ...((i === 2 || (historical && !i)) && { revision_id: '42' }),
          });
          expect(result.structuredContent).toMatchObject({ title: 'Seine', revision_id: '42' });
          const markdown = contentText(result);
          expect(markdown).toContain(row);
          if (title === 'Seine') {
            expect(result.structuredContent).not.toHaveProperty('redirected_from');
            expect(markdown).not.toContain('Redirected from');
          } else {
            expect(result.structuredContent).toHaveProperty('redirected_from', title);
            expect(markdown).toContain(`**Redirected from:** ${title}`);
          }
          if (fragment) {
            expect(result.structuredContent).toHaveProperty('redirect_section', fragment);
            expect(markdown).toContain('**Redirect section:** 2018 \\*Paris\\* flood');
          } else {
            expect(result.structuredContent).not.toHaveProperty('redirect_section');
            expect(markdown).not.toContain('Redirect section');
          }
          cursor = tool.output.parse(result.structuredContent).next_cursor;
          expect(Boolean(cursor)).toBe(i < 2);
        }
      }
      // Historical reads verify ownership once per walk (2 queries, no prop=flagged); current walks
      // run page-1 flagged/pageprops lookups once per walk (2 queries, 0 on continuations).
      expect(http.calls.filter(({ request }) => actionIs('query')(request))).toHaveLength(2);
    },
  );

  it('resolves redirect alias via action=query pageid match and returns redirect metadata on all three tools', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Great Seattle Fire',
            pageid: GSF_PAGEID,
            revid: GSF_REV,
            text: '<p>Fire lead.<sup class="reference"><a href="#cite_note-1">[1]</a></sup></p><ol class="references"><li id="cite_note-1"><span class="reference-text">Ref 1.</span></li></ol>',
            tocdata: GSF_TOC,
            categories: [],
            properties: {},
          },
        }),
      },
      {
        match: actionIs('query'),
        respond: Response.json({
          query: {
            redirects: [
              {
                from: 'Seattle fire of 1889',
                to: 'Great Seattle Fire',
                tofragment: 'Early_Seattle',
              },
            ],
            pages: [{ pageid: GSF_PAGEID, title: 'Great Seattle Fire' }],
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const article = await runToolContract(wikipediaGetArticle, {
      title: 'Seattle fire of 1889',
      revision_id: GSF_REV,
    });
    expect(article.isError).toBeFalsy();
    expect(article.structuredContent).toMatchObject({
      title: 'Great Seattle Fire',
      redirected_from: 'Seattle fire of 1889',
      redirect_section: 'Early Seattle',
      revision_id: String(GSF_REV),
    });

    const sections = await runToolContract(wikipediaGetSections, {
      title: 'Seattle fire of 1889',
      revision_id: GSF_REV,
    });
    expect(sections.isError).toBeFalsy();
    expect(sections.structuredContent).toMatchObject({
      title: 'Great Seattle Fire',
      redirected_from: 'Seattle fire of 1889',
      redirect_section: 'Early Seattle',
      redirect_section_index: 1,
      revision_id: String(GSF_REV),
    });

    const refs = await runToolContract(wikipediaGetReferences, {
      title: 'Seattle fire of 1889',
      revision_id: GSF_REV,
    });
    expect(refs.isError).toBeFalsy();
    expect(refs.structuredContent).toMatchObject({
      title: 'Great Seattle Fire',
      redirected_from: 'Seattle fire of 1889',
      redirect_section: 'Early_Seattle',
      revision_id: String(GSF_REV),
    });
  });

  it('rejects cross-article revision_id with revision_mismatch without leaking the other article content or title', async () => {
    const secretContent = 'UNIQUE_GREAT_SEATTLE_FIRE_GLUE_POT_SECRET';
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Great Seattle Fire',
            pageid: GSF_PAGEID,
            revid: GSF_REV,
            text: `<p>${secretContent}</p>`,
            tocdata: GSF_TOC,
            categories: [],
            properties: {},
          },
        }),
      },
      {
        match: actionIs('query'),
        respond: Response.json({
          query: {
            pages: [{ pageid: 26690, title: 'Seattle' }],
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    for (const [toolDef, args] of [
      [wikipediaGetArticle, { title: 'Seattle', revision_id: GSF_REV }],
      [wikipediaGetArticle, { title: 'Seattle', section_index: 0, revision_id: GSF_REV }],
      [wikipediaGetSections, { title: 'Seattle', revision_id: GSF_REV }],
      [wikipediaGetReferences, { title: 'Seattle', revision_id: GSF_REV }],
    ] as const) {
      const result = await runToolContract(toolDef, args);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'revision_mismatch',
            recovery: { hint: expect.stringContaining('wikipedia_get_revisions') },
          },
        },
      });
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(secretContent);
      expect(serialized).not.toContain('Great Seattle Fire');
      expect(contentText(result)).toContain('wikipedia_get_revisions');
    }
  });

  it.each([
    { upstreamCode: 'nosuchrevid', info: 'There is no revision with ID 9999999999.' },
    {
      upstreamCode: 'permissiondenied',
      info: "You don't have permission to view deleted text.",
    },
  ])(
    'maps $upstreamCode on explicit revision_id to non-retryable revision_unavailable naming revision_id (never cursor)',
    async ({ upstreamCode, info }) => {
      const http = createFetchMock([
        {
          match: actionIs('parse'),
          respond: Response.json({ error: { code: upstreamCode, info } }),
        },
      ]);
      http.install();
      onTestFinished(() => http.restore());

      for (const [toolDef, args] of [
        [wikipediaGetArticle, { title: 'Great Seattle Fire', revision_id: 9999999999 }],
        [
          wikipediaGetArticle,
          { title: 'Great Seattle Fire', section_index: 0, revision_id: 9999999999 },
        ],
        [wikipediaGetSections, { title: 'Great Seattle Fire', revision_id: 9999999999 }],
        [wikipediaGetReferences, { title: 'Great Seattle Fire', revision_id: 9999999999 }],
      ] as const) {
        const result = await runToolContract(toolDef, args);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ServiceUnavailable,
            data: {
              reason: 'revision_unavailable',
              retryable: false,
              upstreamCode,
              recovery: { hint: expect.stringContaining('revision_id') },
            },
          },
        });
        const rendered = contentText(result);
        expect(rendered).toContain('revision_id');
        expect(rendered).toContain('not retryable');
        expect(rendered).not.toContain('Omit cursor');
      }
    },
  );

  it('keeps retry guidance on transient upstream errors for explicit revision_id (without cursor wording)', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          error: { code: 'internal_api_error_DBQueryError', info: 'Database error' },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await runToolContract(wikipediaGetArticle, {
      title: 'Great Seattle Fire',
      revision_id: GSF_REV,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ServiceUnavailable,
        data: {
          reason: 'revision_unavailable',
          retryable: true,
          recovery: { hint: expect.stringContaining('Retry') },
        },
      },
    });
    expect(contentText(result)).toContain('revision_id');
    expect(contentText(result)).not.toContain('Omit cursor');
  });

  it('rejects unsafe huge digit strings as invalid_revision_id pre-fetch without making network calls', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const huge = '99999999999999999999999';

    for (const toolDef of [wikipediaGetArticle, wikipediaGetSections, wikipediaGetReferences]) {
      const result = await runToolContract(toolDef, {
        title: 'Great Seattle Fire',
        revision_id: huge,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'invalid_revision_id' },
        },
      });
      expect(contentText(result)).toContain('invalid_revision_id');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects malformed revision_id values at schema validation', () => {
    for (const bad of [0, -5, 1.5, '', '0', '0123', '-1', 'abc', '123abc']) {
      expect(
        wikipediaGetArticle.input.safeParse({ title: 'Seattle', revision_id: bad }).success,
      ).toBe(false);
      expect(
        wikipediaGetSections.input.safeParse({ title: 'Seattle', revision_id: bad }).success,
      ).toBe(false);
      expect(
        wikipediaGetReferences.input.safeParse({ title: 'Seattle', revision_id: bad }).success,
      ).toBe(false);
    }
  });

  it('keeps cursor-only revision_unavailable wording unchanged when cursor fails without revision_id', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          error: { code: 'nosuchrevid', info: 'There is no revision with ID 42.' },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const cursor = encodeCursor({
      kind: 'wikipedia_references_v1',
      title: 'Great Seattle Fire',
      language: 'en',
      revisionId: 42,
      offset: 5,
      limit: 25,
    });
    const result = await runToolContract(wikipediaGetReferences, {
      title: 'Great Seattle Fire',
      cursor,
    });
    expect(result.isError).toBe(true);
    expect(contentText(result)).toContain(
      'Omit cursor to start over at the current revision; retrying this cursor cannot succeed.',
    );
  });

  it('omits redirects query parameter whenever oldid is sent across all four historical read paths', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Great Seattle Fire',
            pageid: GSF_PAGEID,
            revid: GSF_REV,
            text: '<p>Lead.<sup class="reference"><a href="#cite_note-1">[1]</a></sup></p><ol class="references"><li id="cite_note-1"><span class="reference-text">Ref 1.</span></li></ol>',
            tocdata: GSF_TOC,
            categories: [],
            properties: {},
          },
        }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    await runToolContract(wikipediaGetArticle, {
      title: 'Great Seattle Fire',
      revision_id: GSF_REV,
    });
    await runToolContract(wikipediaGetSections, {
      title: 'Great Seattle Fire',
      revision_id: GSF_REV,
    });
    await runToolContract(wikipediaGetArticle, {
      title: 'Great Seattle Fire',
      section_index: 0,
      revision_id: GSF_REV,
    });
    await runToolContract(wikipediaGetReferences, {
      title: 'Great Seattle Fire',
      revision_id: GSF_REV,
    });

    expect(http.calls).toHaveLength(5);
    for (const call of http.calls) {
      const params = new URL(call.request.url).searchParams;
      expect(params.get('oldid')).toBe(String(GSF_REV));
      expect(params.has('redirects')).toBe(false);
    }
  });

  it('classifies malformed action=query and missing parse.pageid in verifyRevisionOwnership as retryable revision_unavailable, and Special:/invalid titles as invalid_title', async () => {
    const malformedHttp = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Great Seattle Fire',
            pageid: GSF_PAGEID,
            revid: GSF_REV,
            text: '<p>Lead.</p>',
            tocdata: GSF_TOC,
            properties: {},
          },
        }),
      },
      {
        match: actionIs('query'),
        respond: Response.json({}),
      },
    ]);
    malformedHttp.install();
    try {
      const result = await runToolContract(wikipediaGetArticle, {
        title: 'Seattle fire of 1889',
        revision_id: GSF_REV,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'revision_unavailable', retryable: true },
        },
      });
    } finally {
      malformedHttp.restore();
    }

    const missingPageIdHttp = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Great Seattle Fire',
            revid: GSF_REV,
            text: '<p>Lead.</p>',
            tocdata: GSF_TOC,
            properties: {},
          },
        }),
      },
    ]);
    missingPageIdHttp.install();
    try {
      const result = await runToolContract(wikipediaGetArticle, {
        title: 'Seattle fire of 1889',
        revision_id: GSF_REV,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          data: { reason: 'revision_unavailable', retryable: true },
        },
      });
      expect(missingPageIdHttp.calls).toHaveLength(1);
    } finally {
      missingPageIdHttp.restore();
    }

    for (const badQuery of [
      {
        title: 'Spezial:Leerseite',
        query: { pages: [{ ns: -1, title: 'Spezial:Leerseite', special: true }] },
      },
      {
        title: 'Some invalid title',
        query: {
          pages: [
            {
              title: 'Some invalid title',
              invalid: true,
              invalidreason: 'The requested page title is invalid.',
            },
          ],
        },
      },
    ]) {
      const badTitleHttp = createFetchMock([
        {
          match: actionIs('parse'),
          respond: Response.json({
            parse: {
              title: 'Great Seattle Fire',
              pageid: GSF_PAGEID,
              revid: GSF_REV,
              text: '<p>Lead.</p>',
              tocdata: GSF_TOC,
              properties: {},
            },
          }),
        },
        {
          match: actionIs('query'),
          respond: Response.json({ query: badQuery.query }),
        },
      ]);
      badTitleHttp.install();
      try {
        const result = await runToolContract(wikipediaGetArticle, {
          title: badQuery.title,
          revision_id: GSF_REV,
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: { reason: 'invalid_title' },
          },
        });
      } finally {
        badTitleHttp.restore();
      }
    }
  });

  it.each([
    { upstreamCode: 'nosuchrevid', info: 'There is no revision with ID 123.' },
    {
      upstreamCode: 'permissiondenied',
      info: "You don't have permission to view deleted text.",
    },
  ])(
    'advises omitting both cursor and revision_id when both are passed and revision is gone ($upstreamCode)',
    async ({ upstreamCode, info }) => {
      const http = createFetchMock([
        {
          match: actionIs('parse'),
          respond: Response.json({ error: { code: upstreamCode, info } }),
        },
      ]);
      http.install();
      onTestFinished(() => http.restore());

      const refCursor = encodeCursor({
        kind: 'wikipedia_references_v1',
        title: 'Great Seattle Fire',
        language: 'en',
        revisionId: 123,
        offset: 5,
        limit: 25,
      });
      const tableCursor = encodeCursor({
        kind: 'wikipedia_table_v1',
        title: 'Great Seattle Fire',
        language: 'en',
        sectionIndex: 1,
        tableIndex: 1,
        revisionId: 123,
        offset: 2,
        limit: 25,
      });

      for (const [toolDef, args] of [
        [
          wikipediaGetReferences,
          { title: 'Great Seattle Fire', cursor: refCursor, revision_id: 123 },
        ],
        [
          wikipediaGetArticle,
          {
            title: 'Great Seattle Fire',
            section_index: 1,
            table_index: 1,
            cursor: tableCursor,
            revision_id: 123,
          },
        ],
      ] as const) {
        const result = await runToolContract(toolDef, args);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ServiceUnavailable,
            data: {
              reason: 'revision_unavailable',
              retryable: false,
              upstreamCode,
              recovery: {
                hint: 'Omit both cursor and revision_id to read the current revision, or omit cursor and pick an available revision_id from wikipedia_get_revisions.',
              },
            },
          },
        });
        expect(contentText(result)).toContain('Omit both cursor and revision_id');
      }
    },
  );

  it('parseRevisionId accepts positive safe integers and decimal strings and rejects unsafe or malformed inputs', () => {
    expect(parseRevisionId(undefined)).toBeUndefined();
    expect(parseRevisionId(1)).toBe(1);
    expect(parseRevisionId('1')).toBe(1);
    expect(parseRevisionId(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    expect(parseRevisionId(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);

    for (const bad of [
      0,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
      String(Number.MAX_SAFE_INTEGER + 1),
      '99999999999999999999999',
      '0123',
      '',
      '123a',
    ]) {
      expect(() => parseRevisionId(bad)).toThrow();
    }
  });

  it('revisionIdInputField regex grows linearly over caller-sized strings (5k→320k)', () => {
    for (const shape of [
      (n: number) => '1'.repeat(n),
      (n: number) => `${'9'.repeat(n)}x`,
      (n: number) => `${'§1 x'.repeat(Math.ceil(n / 4)).slice(0, n)}\ny`,
      (n: number) => '  \r\n'.repeat(Math.ceil(n / 4)).slice(0, n),
    ]) {
      expectLinearGrowth((s) => revisionIdInputField.safeParse(s), shape, 5_000);
    }
  }, 0);
});
