/**
 * @fileoverview Tests for wikipedia_get_article tool.
 * @module tests/mcp-server/tools/definitions/wikipedia-get-article.tool.test
 */

import { readFileSync } from 'node:fs';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  createFetchMock,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { decodeCursor, encodeCursor } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { wikipediaGetArticle } from '@/mcp-server/tools/definitions/wikipedia-get-article.tool.js';
import { wikipediaGetSections } from '@/mcp-server/tools/definitions/wikipedia-get-sections.tool.js';
import { quotedNotice } from '@/mcp-server/tools/utils/escape-markdown.js';
import {
  getWikipediaService,
  initWikipediaService,
  redirectInfo,
} from '@/services/wikipedia/wikipedia-service.js';
import { parseTargets, readBackText } from '../../../helpers/commonmark.js';
import { listFixture } from '../../../helpers/list-fixtures.js';
import { mockWikipediaService } from '../../../helpers/wikipedia-service-mock.js';
import { ZH_VARIANTS } from '../../../helpers/zh-variants.js';

describe('wikipediaGetArticle', () => {
  it('selects only the requested outer table and exposes paging metadata (#67)', async () => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, fakeStorage(), 'test', 'https://en.wikipedia.org');
    vi.spyOn(getWikipediaService(), 'actionGet').mockResolvedValue({
      parse: {
        title: 'Sample',
        revid: 42,
        text: '<p>Outside</p><table class="wikitable"><tr><th>H</th></tr><tr><td>same</td></tr><tr><td></td></tr><tr><td>same</td></tr></table>',
      },
    });
    const result = await wikipediaGetArticle.handler(
      wikipediaGetArticle.input.parse({ title: 'Sample', section_index: 1, table_index: 1 }),
      createMockContext({ errors: wikipediaGetArticle.errors }),
    );
    expect(result.content).toBe('| H |\n| --- |\n| same |\n| same |');
    expect(result).toMatchObject({
      table_index: 1,
      table_count: 1,
      table_rows: 3,
      row_offset: 0,
      rows_returned: 3,
      revision_id: '42',
      truncated: false,
    });
    expect(renderText(result)).toContain('**Table index:** 1');
    expect(renderText(result)).toContain('| H |\n| --- |\n| same |\n| same |');
  });
  beforeEach(() => {
    vi.restoreAllMocks();
    // Baseline stub so the pre-fetch edition guard resolves offline; tests that need
    // domain methods call mockWikipediaService again with their own.
    mockWikipediaService();
  });

  it('returns full article content when section_index is omitted', async () => {
    mockWikipediaService({
      getArticleFull: vi.fn().mockResolvedValue({
        title: 'Python (programming language)',
        pageid: 23862,
        content: '== History ==\n\nPython was created in 1991.',
      }),
    });

    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({ title: 'Python (programming language)' });
    const result = await wikipediaGetArticle.handler(input, ctx);

    expect(result.title).toBe('Python (programming language)');
    expect(result.content_type).toBe('full_article');
    expect(result.content).toContain('== History ==');
    expect(result.section_title).toBeUndefined();
  });

  it('returns section content when section_index is provided', async () => {
    mockWikipediaService({
      getArticleSection: vi.fn().mockResolvedValue({
        title: 'Python (programming language)',
        pageid: 23862,
        sectionTitle: 'History',
        content: 'Python was created by Guido van Rossum in 1991.',
      }),
    });

    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({
      title: 'Python (programming language)',
      section_index: 1,
    });
    const result = await wikipediaGetArticle.handler(input, ctx);

    expect(result.content_type).toBe('section');
    expect(result.section_title).toBe('History');
    expect(result.content).toContain('Guido van Rossum');
  });

  it('re-throws service not_found as typed contract error with data.reason', async () => {
    const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
    mockWikipediaService({
      getArticleFull: vi
        .fn()
        .mockRejectedValue(notFound('No Wikipedia article found for "Missing" in language "en".')),
    });

    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({ title: 'Missing' });
    await expect(wikipediaGetArticle.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('format renders content, title, and content_type', () => {
    const output = {
      title: 'Python',
      pageid: 23862,
      content: '== History ==\nCreated in 1991.',
      section_title: undefined,
      content_type: 'full_article',
      truncated: false,
      language: 'en',
    };
    const blocks = wikipediaGetArticle.format!(output);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('Python');
    expect(text).toContain('full_article');
    expect(text).toContain('23862');
    expect(text).toContain('== History ==');
  });

  it('format renders section_title when present', () => {
    const output = {
      title: 'Python',
      pageid: 23862,
      content: 'Python was created by Guido.',
      section_title: 'History',
      content_type: 'section',
      truncated: false,
      language: 'en',
    };
    const blocks = wikipediaGetArticle.format!(output);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('History');
    expect(text).toContain('section');
  });

  it('throws invalid_language with data.reason when language code is malformed (issue #5)', async () => {
    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({ title: 'Python', language: 'INVALID!!' });
    await expect(wikipediaGetArticle.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_language' },
    });
  });

  it('throws invalid_language with data.reason for a nonexistent edition (issue #18)', async () => {
    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({ title: 'Python', language: 'zz' });
    await expect(wikipediaGetArticle.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_language' },
    });
  });

  it('reads the lead through section_index 0, which #7 used to reject (issues #7, #40)', async () => {
    const getArticleSectionFn = vi.fn().mockResolvedValue({
      title: 'United States',
      pageid: 3434750,
      sectionTitle: 'Introduction',
      content: 'The United States of America is a country primarily located in North America.',
    });
    mockWikipediaService({ getArticleSection: getArticleSectionFn });

    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({ title: 'United States', section_index: 0 });
    const result = await wikipediaGetArticle.handler(input, ctx);

    // No table read, no variant, and no revision_id.
    expect(getArticleSectionFn).toHaveBeenCalledWith(
      'United States',
      0,
      'en',
      ctx,
      undefined,
      undefined,
      undefined,
    );
    expect(result.content_type).toBe('section');
    // The label the overflow outline prints for the lead, never "Section 0".
    expect(result.section_title).toBe('Introduction');
    expect(result.section_title).not.toBe('Section 0');
    expect(result.content).toContain('United States of America');
  });

  it('rejects a negative section_index at schema parse time, before any call (issues #9, #40)', () => {
    const getArticleSectionFn = vi.fn();
    mockWikipediaService({ getArticleSection: getArticleSectionFn });

    const parsed = wikipediaGetArticle.input.safeParse({ title: 'Python', section_index: -1 });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.path).toContain('section_index');
    expect(getArticleSectionFn).not.toHaveBeenCalled();
  });

  it('rejects a non-integer section_index at schema parse time, before any call (issue #40)', () => {
    const getArticleSectionFn = vi.fn();
    mockWikipediaService({ getArticleSection: getArticleSectionFn });

    const parsed = wikipediaGetArticle.input.safeParse({ title: 'Python', section_index: 1.5 });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.path).toContain('section_index');
    expect(getArticleSectionFn).not.toHaveBeenCalled();
  });

  it('refuses a title MediaWiki cannot name a page with, before any call (issue #42)', async () => {
    const getArticleFullFn = vi.fn();
    const getArticleSectionFn = vi.fn();
    mockWikipediaService({
      getArticleFull: getArticleFullFn,
      getArticleSection: getArticleSectionFn,
    });

    for (const title of ['Cat|Dog', 'Foo[bar]', 'A{b}', 'A<B']) {
      const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
      const rejection = await Promise.resolve(
        wikipediaGetArticle.handler(wikipediaGetArticle.input.parse({ title }), ctx),
      ).then(
        () => undefined,
        (err: unknown) => err as { message: string; data: { reason: string } },
      );

      expect(rejection?.data.reason).toBe('invalid_title');
      // No upstream call means no "exists but has no readable content" claim and no fetch URL.
      expect(rejection?.message).not.toMatch(/https?:\/\//);
    }
    expect(getArticleFullFn).not.toHaveBeenCalled();
    expect(getArticleSectionFn).not.toHaveBeenCalled();
  });

  it('accepts a fragment title on both read paths (issue #42)', async () => {
    const getArticleFullFn = vi.fn().mockResolvedValue({
      title: 'Python (programming language)',
      pageid: 23862,
      content: 'Python is a language.',
    });
    const getArticleSectionFn = vi.fn().mockResolvedValue({
      title: 'Python (programming language)',
      pageid: 23862,
      sectionTitle: 'History',
      content: 'Python was created in 1991.',
    });
    mockWikipediaService({
      getArticleFull: getArticleFullFn,
      getArticleSection: getArticleSectionFn,
    });

    const fragment = 'Python (programming language)#History';
    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    await wikipediaGetArticle.handler(wikipediaGetArticle.input.parse({ title: fragment }), ctx);
    await wikipediaGetArticle.handler(
      wikipediaGetArticle.input.parse({ title: fragment, section_index: 1 }),
      ctx,
    );

    expect(getArticleFullFn).toHaveBeenCalledWith(fragment, 'en', ctx, undefined, undefined);
    expect(getArticleSectionFn).toHaveBeenCalledWith(
      fragment,
      1,
      'en',
      ctx,
      undefined,
      undefined,
      undefined,
    );
  });

  it('accepts titles that only look illegal (issue #42)', async () => {
    const getArticleFullFn = vi.fn().mockResolvedValue({ title: 'T', pageid: 1, content: 'Body.' });
    mockWikipediaService({ getArticleFull: getArticleFullFn });

    for (const title of ['100% Cat', 'A_B', 'A+B', ':Cat', 'AC/DC']) {
      const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
      await wikipediaGetArticle.handler(wikipediaGetArticle.input.parse({ title }), ctx);
      expect(getArticleFullFn).toHaveBeenCalledWith(title, 'en', ctx, undefined, undefined);
    }
  });

  it('throws not_found with data.reason when article is missing (issue #12)', async () => {
    const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
    mockWikipediaService({
      getArticleFull: vi
        .fn()
        .mockRejectedValue(
          notFound('No Wikipedia article found for "ZZZMissing" in language "en".'),
        ),
    });

    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({ title: 'ZZZMissing' });
    await expect(wikipediaGetArticle.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('throws invalid_section with data.reason when section_index is out of range (issue #15)', async () => {
    const { validationError } = await import('@cyanheads/mcp-ts-core/errors');
    mockWikipediaService({
      getArticleSection: vi.fn().mockRejectedValue(
        validationError(
          'Section index 999 does not exist in "Python (programming language)". Call wikipedia_get_sections to get valid index values.',
          {
            reason: 'invalid_section',
            title: 'Python (programming language)',
            sectionIndex: 999,
          },
        ),
      ),
    });

    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({
      title: 'Python (programming language)',
      section_index: 999,
    });
    await expect(wikipediaGetArticle.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'invalid_section' },
    });
  });

  it('re-throws service not_found for section path as typed contract error', async () => {
    const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
    mockWikipediaService({
      getArticleSection: vi
        .fn()
        .mockRejectedValue(notFound('No Wikipedia article found for "Ghost" in language "en".')),
    });

    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({ title: 'Ghost', section_index: 2 });
    await expect(wikipediaGetArticle.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('non-McpError from service propagates without wrapping (full path)', async () => {
    mockWikipediaService({
      getArticleFull: vi.fn().mockRejectedValue(new Error('Upstream timeout')),
    });

    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({ title: 'Anything' });
    await expect(wikipediaGetArticle.handler(input, ctx)).rejects.toThrow('Upstream timeout');
  });

  it('non-McpError from service propagates without wrapping (section path)', async () => {
    mockWikipediaService({
      getArticleSection: vi.fn().mockRejectedValue(new Error('Upstream timeout')),
    });

    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({ title: 'Anything', section_index: 3 });
    await expect(wikipediaGetArticle.handler(input, ctx)).rejects.toThrow('Upstream timeout');
  });

  it('throws not_found with data.reason for a blank title (issue #20)', async () => {
    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({ title: '' });
    await expect(wikipediaGetArticle.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('throws not_found for a whitespace-only title with a section_index (issue #20)', async () => {
    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({ title: '   ', section_index: 1 });
    await expect(wikipediaGetArticle.handler(input, ctx)).rejects.toMatchObject({
      data: { reason: 'not_found' },
    });
  });

  it('surfaces the redirect-resolved title in output (issue #19)', async () => {
    mockWikipediaService({
      getArticleFull: vi.fn().mockResolvedValue({
        title: 'New York City',
        pageid: 645042,
        content: '== Etymology ==\n\nNew York City content.',
      }),
    });

    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    // Caller passes the alias "NYC"; output should carry the resolved article title.
    const input = wikipediaGetArticle.input.parse({ title: 'NYC' });
    const result = await wikipediaGetArticle.handler(input, ctx);
    expect(result.title).toBe('New York City');
    expect(result.content).toContain('Etymology');
  });

  it('passes language to service for full article', async () => {
    const getArticleFullFn = vi.fn().mockResolvedValue({
      title: 'Python (langage)',
      pageid: 9999,
      content: 'Contenu en français.',
    });
    mockWikipediaService({
      getArticleFull: getArticleFullFn,
    });

    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({ title: 'Python (langage)', language: 'fr' });
    const result = await wikipediaGetArticle.handler(input, ctx);

    expect(getArticleFullFn).toHaveBeenCalledWith(
      'Python (langage)',
      'fr',
      ctx,
      undefined,
      undefined,
    );
    expect(result.language).toBe('fr');
  });

  it('format output does not expose secrets or env var names', () => {
    const output = {
      title: 'Python',
      pageid: 1,
      content: 'Some article content.',
      section_title: undefined,
      content_type: 'full_article',
      truncated: false,
      language: 'en',
    };
    const blocks = wikipediaGetArticle.format!(output);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).not.toMatch(/WIKIPEDIA_USER_AGENT|WIKIPEDIA_BASE_URL|process\.env/i);
    expect(text).not.toMatch(/Bearer\s+\S+|Authorization:/i);
  });

  it('full article result has no section_title field', async () => {
    mockWikipediaService({
      getArticleFull: vi.fn().mockResolvedValue({
        title: 'Albert Einstein',
        pageid: 736,
        content: 'Physics content.',
      }),
    });

    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({ title: 'Albert Einstein' });
    const result = await wikipediaGetArticle.handler(input, ctx);
    expect(result.section_title).toBeUndefined();
    expect(result.content_type).toBe('full_article');
  });

  it('returns full content with truncated:false for an article within the byte budget (issue #23)', async () => {
    mockWikipediaService({
      getArticleFull: vi.fn().mockResolvedValue({
        title: 'Small Article',
        pageid: 1,
        content: '== Intro ==\n\nShort body.\n\n== More ==\n\nAlso short.',
      }),
    });

    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({ title: 'Small Article' });
    const result = await wikipediaGetArticle.handler(input, ctx);

    expect(result.truncated).toBe(false);
    expect(result.content).toContain('Short body.');
    expect(result.original_length).toBeUndefined();
    expect(result.sections_suggested).toBeUndefined();
    expect(result.content_type).toBe('full_article');
  });

  it('returns a section outline with truncated:true for an over-threshold article (issue #23)', async () => {
    const big = `Lead paragraph.\n\n${Array.from(
      { length: 6 },
      (_, i) => `== Section ${i + 1} ==\n\n${'lorem ipsum dolor sit amet. '.repeat(1000)}`,
    ).join('\n\n')}`;
    mockWikipediaService({
      getArticleFull: vi.fn().mockResolvedValue({
        title: 'Big Article',
        pageid: 42,
        content: big,
      }),
    });

    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({ title: 'Big Article' });
    const result = await wikipediaGetArticle.handler(input, ctx);

    expect(result.truncated).toBe(true);
    expect(result.sections_suggested).toBe(true);
    expect(result.original_length).toBe(big.length);
    expect(result.content_type).toBe('full_article');
    // Outline points at this server's targeted-read path, not the framework default wording.
    expect(result.content).toContain('wikipedia_get_sections');
    expect(result.content).toContain('section_index');
    // The outline names Introduction among its sections, so it also names the input that reads it.
    expect(result.content).toContain('Introduction');
    expect(result.content).toContain('section_index 0');
    // The outline lists section names and sizes, not the raw section bodies.
    expect(result.content).not.toContain('lorem ipsum');
  });

  it('passes the citation fields through on the section, full, and outline paths (issue #53)', async () => {
    const citation = {
      url: 'https://en.wikipedia.org/wiki/New_York_City',
      revisionId: '1376082128',
    };
    const big = `Lead.\n\n${Array.from(
      { length: 6 },
      (_, i) => `== Section ${i + 1} ==\n\n${'lorem ipsum dolor sit amet. '.repeat(1000)}`,
    ).join('\n\n')}`;
    const getArticleFull = vi
      .fn()
      .mockResolvedValueOnce({
        title: 'New York City',
        pageid: 645042,
        content: 'Short.',
        ...citation,
        lastModified: '2026-09-21T23:42:01Z',
      })
      .mockResolvedValueOnce({
        title: 'New York City',
        pageid: 645042,
        content: big,
        ...citation,
        lastModified: '2026-09-21T23:42:01Z',
      });
    const getArticleSection = vi.fn().mockResolvedValue({
      title: 'New York City',
      pageid: 645042,
      sectionTitle: 'Etymology',
      content: 'Named after the Duke of York.',
      ...citation,
    });
    mockWikipediaService({ getArticleFull, getArticleSection });

    const run = async (input: Record<string, unknown>) => {
      const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
      return wikipediaGetArticle.output.parse(
        await wikipediaGetArticle.handler(wikipediaGetArticle.input.parse(input), ctx),
      );
    };
    const full = await run({ title: 'NYC' });
    const outline = await run({ title: 'NYC' });
    const section = await run({ title: 'NYC', section_index: 1 });

    expect(full.truncated).toBe(false);
    expect(outline.truncated).toBe(true);
    for (const result of [full, outline]) {
      expect(result).toMatchObject({
        url: citation.url,
        revision_id: '1376082128',
        last_modified: '2026-09-21T23:42:01Z',
      });
    }
    expect(section).toMatchObject({ url: citation.url, revision_id: '1376082128' });
    expect(section).not.toHaveProperty('last_modified');
  });

  it('links the URL so CommonMark reads it back byte for byte (#78)', async () => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, fakeStorage(), 'wikipedia-mcp-server/test');
    const svc = getWikipediaService();
    vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue({
      hosts: { en: 'https://en.wikipedia.org' },
      fetchedAt: '2026-09-22T00:00:00.000Z',
    });
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: { title: 'M*A*S*H (TV series)', pageid: 7, revid: 42, text: '<p>Lead.</p>' },
    });
    const result = wikipediaGetArticle.output.parse(
      await wikipediaGetArticle.handler(
        wikipediaGetArticle.input.parse({ title: 'M*A*S*H (TV series)', section_index: 0 }),
        createMockContext({ errors: wikipediaGetArticle.errors }),
      ),
    );

    const url = 'https://en.wikipedia.org/wiki/M*A*S*H_(TV_series)';
    expect(result.url).toBe(url);
    const text = renderText(result);
    const permalink = 'https://en.wikipedia.org/w/index.php?oldid=42';
    expect(result.revision_url).toBe(permalink);
    expect(parseTargets(text)).toEqual([
      { kind: 'link', href: url, text: 'en.wikipedia.org' },
      { kind: 'link', href: permalink, text: 'en.wikipedia.org' },
    ]);
    expect(text).toContain(`\n**URL:** [en.wikipedia.org](<${url}>)\n`);
  });

  it('omits the citation lines from format() when the fields are absent (issue #53)', () => {
    const text = renderText({
      title: 'Python',
      content: 'Body.',
      content_type: 'full_article',
      truncated: false,
      language: 'en',
    });
    expect(text).not.toContain('**URL:**');
    expect(text).not.toContain('**Revision ID:**');
    expect(text).not.toContain('**Last modified:**');
  });

  it('names its citation fields and describes them the way wikipedia_get_summary does (issue #53)', async () => {
    const { wikipediaGetSummary } = await import(
      '@/mcp-server/tools/definitions/wikipedia-get-summary.tool.js'
    );
    const article = wikipediaGetArticle.output.shape;
    const summary = wikipediaGetSummary.output.shape;
    expect(article.url.description).toBe(summary.url.description);
    for (const field of ['url', 'revision_id', 'revision_url', 'last_modified'] as const) {
      expect(article[field].safeParse(undefined).success).toBe(true);
      expect(article[field].description).toBeTruthy();
    }
    expect(article.revision_url.description).toBe(summary.revision_url.description);
    expect(article.revision_url.description).toContain('revision_id');
    expect(article.revision_id.description).toContain('revision_url');
    expect(summary.revision_id.description).toContain('revision_url');
    expect(article.last_modified.description).toContain('ISO 8601 timestamp of that revision');
  });

  it('format renders overflow disclosure fields when truncated (issue #23)', () => {
    const output = {
      title: 'World War II',
      pageid: 32927,
      content: 'Full article outlined — 90000 characters across 39 sections ...',
      content_type: 'full_article',
      truncated: true,
      original_length: 90000,
      sections_suggested: true,
      language: 'en',
    };
    const blocks = wikipediaGetArticle.format!(output);
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('90000');
    expect(text).toContain('Truncated');
    expect(text).toContain('wikipedia_get_sections');
  });

  it('escapes markdown-active upstream text in format() and leaves the structured value raw (issue #43)', () => {
    const content =
      'The markup text <title>This is a title</title> defines the browser page title.\nItalic text may be implemented by _underscores_ or *single-asterisks*.\n# Not a heading';
    const output = {
      title: 'HTML <element>',
      pageid: 13782,
      content,
      section_title: 'Markup *basics*',
      content_type: 'section',
      truncated: false,
      language: 'en',
    };
    const text = wikipediaGetArticle.format!(output)
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');

    expect(text).toContain('\\<title\\>');
    expect(text).toContain('\\_underscores\\_');
    expect(text).toContain('\\*single-asterisks\\*');
    expect(text).toContain('\\# Not a heading');
    expect(text).toContain('HTML \\<element\\>');
    expect(text).toContain('Markup \\*basics\\*');
    expect(text).not.toContain('<title>');
    // The structured value the handler returned is untouched — only the render path escapes.
    expect(output.content).toBe(content);
    expect(output.title).toBe('HTML <element>');
  });

  it('renders a fenced code block into content[] raw while escaping the prose around it (issue #49)', () => {
    const content =
      '== Code examples ==\n\nProgram <main>:\n\n```\nif n < 0:\n    factorial *= i\n```\n\nSee A[hi].';
    const text = renderText({
      title: 'Python',
      content,
      section_title: 'Code examples',
      content_type: 'section',
      truncated: false,
      language: 'en',
    });

    expect(text).toContain('```\nif n < 0:\n    factorial *= i\n```');
    expect(text).not.toContain('n \\< 0');
    expect(text).not.toContain('\\*=');
    expect(text).toContain('Program \\<main\\>:');
    expect(text).toContain('See A\\[hi\\].');
  });

  it('renders table rows into content[] with raw delimiters and escaped cells (issue #50)', () => {
    const content = '| Candidate | Note |\n| --- | --- |\n| <b>Trump</b> | a \\| b |';
    const text = renderText({
      title: 'Election',
      content,
      section_title: 'Results',
      content_type: 'section',
      truncated: false,
      language: 'en',
    });

    expect(text).toContain(
      '| Candidate | Note |\n| --- | --- |\n| \\<b\\>Trump\\</b\\> | a \\| b |',
    );
  });

  describe('section read end to end through the real renderer (issues #48, #49, #50)', () => {
    beforeEach(() => {
      vi.restoreAllMocks();
      initWikipediaService({} as AppConfig, fakeStorage(), 'wikipedia-mcp-server/test');
      const svc = getWikipediaService();
      vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue({
        hosts: { en: 'https://en.wikipedia.org' },
        fetchedAt: '2026-09-22T00:00:00.000Z',
      });
      vi.spyOn(svc, 'actionGet').mockResolvedValue({
        parse: { title: 'Sample', pageid: 7, revid: 1376082128, text: SAMPLE_SECTION_HTML },
      });
    });

    it('carries the revision and the composed URL, with no last_modified, on both surfaces (issue #53)', async () => {
      const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
      const input = wikipediaGetArticle.input.parse({ title: 'Sample', section_index: 3 });
      const result = wikipediaGetArticle.output.parse(
        await wikipediaGetArticle.handler(input, ctx),
      );

      expect(result.revision_id).toBe('1376082128');
      expect(result.url).toBe('https://en.wikipedia.org/wiki/Sample');
      expect(result).not.toHaveProperty('last_modified');
      const text = renderText(result);
      expect(text).toContain('**URL:** [en.wikipedia.org](<https://en.wikipedia.org/wiki/Sample>)');
      expect(text).toContain('**Revision ID:** 1376082128');
      expect(text).not.toContain('Last modified');
    });

    it('carries superscripts, a fenced code block, and table rows in structuredContent', async () => {
      const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
      const input = wikipediaGetArticle.input.parse({ title: 'Sample', section_index: 3 });
      const result = wikipediaGetArticle.output.parse(
        await wikipediaGetArticle.handler(input, ctx),
      );

      expect(result.content).toBe(
        [
          '== Sample ==',
          '',
          'Value 6.02214076×10²³ mol⁻¹ for <N_A>.',
          '',
          '```',
          'if n < 0:',
          '    x *= 2',
          '```',
          '',
          '| Name | Value |',
          '| --- | --- |',
          '| a | b \\| c |',
          '| <script> | 10⁸ |',
        ].join('\n'),
      );
    });

    it('renders the same content into content[], escaped only outside the code and the delimiters', async () => {
      const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
      const input = wikipediaGetArticle.input.parse({ title: 'Sample', section_index: 3 });
      const result = wikipediaGetArticle.output.parse(
        await wikipediaGetArticle.handler(input, ctx),
      );

      expect(renderText(result)).toContain(
        [
          '== Sample ==',
          '',
          'Value 6.02214076×10²³ mol⁻¹ for \\<N\\_A\\>.',
          '',
          '```',
          'if n < 0:',
          '    x *= 2',
          '```',
          '',
          '| Name | Value |',
          '| --- | --- |',
          '| a | b \\| c |',
          '| \\<script\\> | 10⁸ |',
        ].join('\n'),
      );
    });
  });
});

describe('wikipediaGetArticle — lists through the real renderer (#81)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, fakeStorage(), 'test', 'https://en.wikipedia.org');
  });

  const contentText = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content.map((block) => block.text ?? '').join('\n');
  const actionIs = (action: string) => (request: Request) =>
    new URL(request.url).searchParams.get('action') === action;

  /** A section read whose parse answers `text`, with an ordinary page behind the page-props lookup. */
  async function readSection(text: string) {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: { title: 'Tree traversal', pageid: 597584, revid: 1379688139, text },
        }),
      },
      {
        match: actionIs('query'),
        respond: Response.json({ query: { pages: [{ pageid: 597584, title: 'Tree traversal' }] } }),
      },
    ]);
    http.install();
    try {
      const result = await runToolContract(wikipediaGetArticle, {
        title: 'Tree traversal',
        section_index: 10,
      });
      return {
        content: (result.structuredContent as { content: string }).content,
        text: contentText(result),
      };
    } finally {
      http.restore();
    }
  }

  it('fences a nested list in content[], so it reads back as the structuredContent text', async () => {
    const { content, text } = await readSection(listFixture('tree-traversal-s10'));
    const list = [
      '1. If the current node is empty then return.',
      '2. Visit the current node for pre-order traversal.',
      "3. For each i from 1 to the current node's number of subtrees − 1, or from the latter to the former for reverse traversal, do:",
      "  1. Recursively traverse the current node's i-th subtree.",
      '  2. Visit the current node for in-order traversal.',
      "4. Recursively traverse the current node's last subtree.",
      '5. Visit the current node for post-order traversal.',
    ].join('\n');
    expect(content).toContain(`\n\n${list}\n\n`);
    expect(text).toContain(`\n\n\`\`\`\n${list}\n\`\`\`\n\n`);
    expect(readBackText(text.slice(text.indexOf('==== Arbitrary trees ====')))).toBe(content);
  });

  it('escapes a flat list in content[] like other line-leading text', async () => {
    const { content, text } = await readSection(
      '<p>Steps:</p><ol start="9"><li>Nine <i>a</i>_b</li><li>Ten</li></ol>',
    );
    expect(content).toBe('Steps:\n\n9. Nine a_b\n10. Ten');
    expect(text).toContain('\nSteps:\n\n9\\. Nine a\\_b\n10\\. Ten');
    expect(readBackText(text.slice(text.indexOf('Steps:')))).toBe(content);
  });
});

describe('wikipediaGetArticle — formulas served as MathML alone, through the real renderer (#89)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, fakeStorage(), 'test', 'https://en.wikipedia.org');
  });

  const actionIs = (action: string) => (request: Request) =>
    new URL(request.url).searchParams.get('action') === action;

  /**
   * `Euler's identity` at revision 1388094100 as served, from `tests/fixtures/formulas/`: section 0
   * from `action=parse`, and the full-read extract's lead. Every formula is a visible `<math>` with
   * no `alttext`, no TeX `<annotation>`, and no fallback image.
   */
  const fixture = (name: 'euler-identity-s0' | 'euler-identity-extract') =>
    (
      JSON.parse(
        readFileSync(new URL(`../../../fixtures/formulas/${name}.json`, import.meta.url), 'utf8'),
      ) as { html: string }
    ).html;

  /** The display formula alone on its line, the inline formulas in their sentences. */
  const LEAD = [
    "In mathematics, Euler's identity (also known as Euler's equation) is the equality",
    'e^(iπ) + 1 = 0',
    'where',
    '',
    "- e is Euler's number, the base of natural logarithms,",
    '- i is the imaginary unit, which by definition satisfies i² = −1, and',
    '- π is pi, the ratio of the circumference of a circle to its diameter.',
    '',
    "Euler's identity is named after the Swiss mathematician Leonhard Euler. It is a special case of Euler's formula e^(ix) = cos x + i sin x when evaluated for x = π.",
  ].join('\n');

  /** Both surfaces of a read whose one upstream answer is `query` or `parse`. */
  async function read(input: { title: string; section_index?: number }) {
    const title = "Euler's identity";
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: { title, pageid: 46740, revid: 1388094100, text: fixture('euler-identity-s0') },
        }),
      },
      {
        match: actionIs('query'),
        respond: Response.json({
          query: {
            pages: [
              {
                pageid: 46740,
                title,
                extract: fixture('euler-identity-extract'),
                revisions: [{ revid: 1388094100, timestamp: '2026-11-26T15:30:03Z' }],
              },
            ],
          },
        }),
      },
    ]);
    http.install();
    try {
      const result = await runToolContract(wikipediaGetArticle, input);
      const content = (result.structuredContent as { content: string }).content;
      const text = result.content
        .map((block) => (block.type === 'text' ? block.text : ''))
        .join('');
      return { content, text };
    } finally {
      http.restore();
    }
  }

  it.each([
    { path: 'a section 0 read', input: { title: "Euler's identity", section_index: 0 } },
    { path: 'a full read', input: { title: "Euler's identity" } },
  ])('reads every formula as linear text on both surfaces of $path', async ({ input }) => {
    const { content, text } = await read(input);
    expect(content).toContain(LEAD);
    // content[] escapes only line-leading list markers here; the formulas pass through as written.
    expect(text).toContain('is the equality\ne^(iπ) + 1 = 0\nwhere\n');
    expect(text).toContain('satisfies i² = −1, and');
    expect(text).toContain('e^(ix) = cos x + i sin x when evaluated for x = π.');
    const from = (body: string) => body.slice(body.indexOf('In mathematics'));
    expect(readBackText(from(text))).toBe(from(content));
  });
});

describe('wikipediaGetArticle — abbreviations, nested scripts, group rows, and infobox chrome (issues #48, #50)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, fakeStorage(), 'wikipedia-mcp-server/test');
    const svc = getWikipediaService();
    vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue({
      hosts: { fr: 'https://fr.wikipedia.org' },
      fetchedAt: '2026-09-22T00:00:00.000Z',
    });
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: { title: 'Échantillon', pageid: 9, revid: 42, text: FRENCH_SECTION_HTML },
    });
  });

  async function read(): Promise<ReturnType<typeof wikipediaGetArticle.output.parse>> {
    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({
      title: 'Échantillon',
      section_index: 0,
      language: 'fr',
    });
    return wikipediaGetArticle.output.parse(await wikipediaGetArticle.handler(input, ctx));
  }

  const expected = [
    'Tour Eiffel',
    'Hauteur: 330 m',
    '',
    'Au XIXe siècle, M^(me) n’est pas Mme, et e^(−t²) reste un exposant.',
    '',
    '| Saison | Classement | Classement |',
    '| --- | --- | --- |',
    '| Groupe A |  |  |',
    '| 1923-24 | 12e/14 | Relégué |',
  ];

  it('carries them in structuredContent', async () => {
    expect((await read()).content).toBe(expected.join('\n'));
  });

  it('renders the same content into content[]', async () => {
    const text = renderText(await read());
    expect(text).toContain(expected.join('\n'));
    expect(text).not.toContain('Seen from');
    expect(text).not.toContain('modifier');
  });
});

/**
 * Parser HTML carrying an infobox with an image caption, a colon-ended label, and an edit link;
 * French abbreviations beside a bare superscript; and a table with a group row.
 */
const FRENCH_SECTION_HTML = `<div class="mw-parser-output"><table class="infobox"><tbody><tr><th colspan="2" class="infobox-above">Tour Eiffel</th></tr><tr><td colspan="2" class="infobox-image"><img src="t.jpg" alt=""><div class="infobox-caption">Seen from the Champ de Mars, 2009</div></td></tr><tr><th class="infobox-label">Hauteur :</th><td class="infobox-data">330&#160;m</td></tr><tr><td colspan="2"><p class="navbar bordered noprint"><a href="/w/index.php?action=edit">modifier</a></p></td></tr></tbody></table>
<p>Au <abbr class="abbr" title="Dix-neuvième"><span class="romain">XIX</span><sup>e</sup></abbr> siècle, M<sup>me</sup> n’est pas <abbr class="abbr" title="Madame">M<sup>me</sup></abbr>, et e<sup>−t<sup>2</sup></sup> reste un exposant.</p>
<table class="wikitable"><tbody><tr><th>Saison</th><th colspan="2">Classement</th></tr><tr><th colspan="3">Groupe A</th></tr><tr><td>1923-24</td><td><abbr class="abbr" title="Douzième">12<sup>e</sup></abbr>/14</td><td>Relégué</td></tr></tbody></table></div>`;

describe('wikipediaGetArticle — full read end to end through the real renderer (issues #48, #53)', () => {
  /** Stub the full-read request with a TextExtracts HTML-mode extract for the alias `NYC`. */
  function stubFullRead(extract: string) {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, fakeStorage(), 'wikipedia-mcp-server/test');
    const svc = getWikipediaService();
    vi.spyOn(svc, 'fetchEditionIndex').mockResolvedValue({
      hosts: { en: 'https://en.wikipedia.org' },
      fetchedAt: '2026-09-22T00:00:00.000Z',
    });
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      query: {
        redirects: [{ from: 'NYC', to: 'New York City' }],
        pages: [
          {
            pageid: 645042,
            title: 'New York City',
            extract,
            lastrevid: 1376082128,
            fullurl: 'https://en.wikipedia.org/wiki/New_York_City',
            revisions: [{ revid: 1376082128, timestamp: '2026-09-21T23:42:01Z' }],
          },
        ],
      },
    });
  }

  async function read(): Promise<ReturnType<typeof wikipediaGetArticle.output.parse>> {
    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    const input = wikipediaGetArticle.input.parse({ title: 'NYC' });
    return wikipediaGetArticle.output.parse(await wikipediaGetArticle.handler(input, ctx));
  }

  it('carries sections, superscripts, and a fenced code block in structuredContent', async () => {
    stubFullRead(FULL_EXTRACT_HTML);
    const result = await read();

    expect(result.content).toBe(
      [
        'The <city> holds 8.3×10⁶ people and N_A mol⁻¹ nothing.',
        '',
        '== History ==',
        '',
        'Founded in 1624.',
        '',
        '=== Code ===',
        '',
        '```',
        'if n < 0:',
        '    x *= 2',
        '```',
      ].join('\n'),
    );
    expect(result.truncated).toBe(false);
  });

  it('renders the same content into content[], escaped only outside the code block', async () => {
    stubFullRead(FULL_EXTRACT_HTML);
    expect(renderText(await read())).toContain(
      [
        'The \\<city\\> holds 8.3×10⁶ people and N\\_A mol⁻¹ nothing.',
        '',
        '== History ==',
        '',
        'Founded in 1624.',
        '',
        '=== Code ===',
        '',
        '```',
        'if n < 0:',
        '    x *= 2',
        '```',
      ].join('\n'),
    );
  });

  it("reports the redirect target's URL, revision, and revision timestamp on both surfaces (issue #53)", async () => {
    stubFullRead(FULL_EXTRACT_HTML);
    const result = await read();

    expect(result.title).toBe('New York City');
    expect(result.url).toBe('https://en.wikipedia.org/wiki/New_York_City');
    expect(result.revision_id).toBe('1376082128');
    expect(result.last_modified).toBe('2026-09-21T23:42:01Z');
    const text = renderText(result);
    expect(text).toContain(
      '**URL:** [en.wikipedia.org](<https://en.wikipedia.org/wiki/New_York_City>)',
    );
    expect(text).toContain('**Revision ID:** 1376082128');
    expect(text).toContain('**Last modified:** 2026-09-21T23:42:01Z');
  });

  it('outlines an over-budget article from its rendered headings and keeps the citation fields', async () => {
    // Four sections of ~30 KB rendered: over the 80 KB default budget together, under it apart.
    const body = '<p>lorem ipsum dolor sit amet 10<sup>2</sup>. </p>'.repeat(900);
    stubFullRead(
      `<p>Lead.</p>${['Geography', 'Economy', 'Culture', 'Transport'].map((h) => `<h2><span id="${h}">${h}</span></h2>${body}`).join('')}`,
    );
    const result = await read();

    expect(result.truncated).toBe(true);
    expect(result.sections_suggested).toBe(true);
    for (const heading of ['Introduction', 'Geography', 'Economy', 'Culture', 'Transport']) {
      const suffix = heading === 'Introduction' ? ' \\(section_index: 0\\)' : '';
      expect(result.content).toMatch(new RegExp(`^- ${heading} — \\d+ bytes${suffix}$`, 'm'));
    }
    expect(result.content).not.toContain('lorem ipsum');
    expect(result.content).not.toContain('<h2>');
    expect(result.url).toBe('https://en.wikipedia.org/wiki/New_York_City');
    expect(result.revision_id).toBe('1376082128');
    expect(result.last_modified).toBe('2026-09-21T23:42:01Z');
    const text = renderText(result);
    expect(text).toContain('**Revision ID:** 1376082128');
    expect(text).toContain('**Last modified:** 2026-09-21T23:42:01Z');
  });
});

describe('wikipediaGetArticle — the optional TOC lookup on a full read', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, fakeStorage(), 'test', 'https://en.wikipedia.org');
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  type Result = { content: Array<{ type: string; text?: string }> };
  const contentText = (result: Result) =>
    result.content.map((block) => block.text ?? '').join('\n');
  /** The enrichment trailer: the last content block, which carries the notice. */
  const trailer = (result: Result) => result.content.at(-1)?.text ?? '';
  const actionIs = (action: string) => (request: Request) =>
    new URL(request.url).searchParams.get('action') === action;
  const actions = (calls: readonly { request: Request }[]) =>
    calls.map((call) => new URL(call.request.url).searchParams.get('action'));

  const TOC_UNAVAILABLE =
    'Section indices could not be verified because the optional table of contents lookup was unavailable. Call wikipedia_get_sections to retry.';
  const unverifiedTarget = (section: string) =>
    `The alias targets "${section}". This remains a full-article read. Open the canonical URL or call wikipedia_get_sections to locate the target.`;
  const NOT_JSON =
    'Wikipedia Action API returned a response that is not a JSON object — likely rate-limited or under maintenance.';

  /** A full read whose `action=query` answers `query` and whose TOC lookup answers `toc`. */
  function fullReadUpstream(
    query: unknown,
    toc: (request: Request) => Response | Promise<Response>,
  ) {
    return createFetchMock([
      { match: actionIs('query'), respond: () => Response.json(query) },
      { match: actionIs('parse'), respond: toc },
    ]);
  }

  /** The two full reads that consult the TOC: an article over the size budget, and an alias into a section. */
  const READS = [
    {
      read: 'an outlined article',
      input: { title: 'Target' },
      query: {
        query: {
          pages: [
            {
              pageid: 7,
              title: 'Target',
              extract: `<p>${'Lead '.repeat(20000)}</p><h2>Parent</h2><p>Body.</p>`,
            },
          ],
        },
      },
      expected: {
        title: 'Target',
        truncated: true,
        sections_suggested: true,
        notice: TOC_UNAVAILABLE,
      },
      // Unverified: only the lead keeps an index.
      content: /^- Parent — \d+ bytes$/m,
    },
    {
      read: 'an alias into a section',
      input: { title: 'Alias' },
      query: {
        query: {
          redirects: [{ from: 'Alias', to: 'Target', tofragment: 'Parent' }],
          pages: [
            { pageid: 7, title: 'Target', extract: '<p>Lead.</p><h2>Parent</h2><p>Body.</p>' },
          ],
        },
      },
      expected: {
        title: 'Target',
        truncated: false,
        redirected_from: 'Alias',
        redirect_section: 'Parent',
        notice: `${TOC_UNAVAILABLE} ${unverifiedTarget('Parent')}`,
      },
      content: /^Lead\.\n\n== Parent ==\n\nBody\.$/,
    },
  ];

  /** Every way the lookup can fail upstream. Each leaves the read as an unavailable lookup does. */
  const TOC_FAILURES: Array<{ failure: string; respond: () => Response | Promise<Response> }> = [
    { failure: 'HTTP 400', respond: () => new Response('Bad Request', { status: 400 }) },
    { failure: 'HTTP 403', respond: () => new Response('Forbidden', { status: 403 }) },
    { failure: 'HTTP 404', respond: () => new Response('Not Found', { status: 404 }) },
    { failure: 'HTTP 410', respond: () => new Response('Gone', { status: 410 }) },
    {
      failure: 'HTTP 422',
      respond: () => new Response('Unprocessable Content', { status: 422 }),
    },
    {
      failure: 'HTTP 429 with a long Retry-After',
      respond: () =>
        new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '120' } }),
    },
    { failure: 'HTTP 500', respond: () => new Response('Server Error', { status: 500 }) },
    { failure: 'HTTP 503', respond: () => new Response('Unavailable', { status: 503 }) },
    { failure: 'a network failure', respond: () => Promise.reject(new TypeError('fetch failed')) },
    {
      failure: 'an HTML error page',
      respond: () =>
        new Response('<!DOCTYPE html><html><body>Wikimedia Error</body></html>', {
          headers: { 'Content-Type': 'text/html' },
        }),
    },
    {
      failure: 'an XML body',
      respond: () =>
        new Response('<?xml version="1.0"?><api><error code="maxlag"/></api>', {
          headers: { 'Content-Type': 'text/xml' },
        }),
    },
    { failure: 'a body that is not JSON', respond: () => new Response('upstream hiccup') },
    { failure: 'a JSON null body', respond: () => Response.json(null) },
    { failure: 'a JSON array body', respond: () => Response.json([]) },
    { failure: 'a body with no parse', respond: () => Response.json({ batchcomplete: true }) },
    { failure: 'a parse that is a string', respond: () => Response.json({ parse: 'Target' }) },
    {
      failure: 'TOC sections that are a string',
      respond: () => Response.json({ parse: { title: 'Target', tocdata: { sections: 'none' } } }),
    },
    {
      failure: 'a numeric section index',
      respond: () =>
        Response.json({
          parse: {
            title: 'Target',
            tocdata: { sections: [{ line: 'Parent', anchor: 'Parent', index: 7 }] },
          },
        }),
    },
    {
      failure: 'a numeric anchor',
      respond: () =>
        Response.json({
          parse: {
            title: 'Target',
            tocdata: { sections: [{ line: 'Parent', anchor: 7, index: '7' }] },
          },
        }),
    },
    {
      failure: 'an invalidtitle envelope',
      respond: () =>
        Response.json({ error: { code: 'invalidtitle', info: 'Bad title "Target".' } }),
    },
    {
      failure: 'a missingtitle envelope',
      respond: () =>
        Response.json({
          error: { code: 'missingtitle', info: "The page you specified doesn't exist." },
        }),
    },
    {
      failure: 'a ratelimited envelope',
      respond: () => Response.json({ error: { code: 'ratelimited', info: 'Slow down.' } }),
    },
    {
      failure: 'an unrecognized envelope',
      respond: () =>
        Response.json({
          error: { code: 'internal_api_error_DBQueryError', info: 'Database error' },
        }),
    },
  ];

  describe.each(READS)('on $read', ({ input, query, expected, content }) => {
    it.each(TOC_FAILURES)(
      'answers as an unavailable lookup on $failure, after one attempt',
      async ({ respond }) => {
        vi.useFakeTimers();
        const startedAt = Date.now();
        const http = fullReadUpstream(query, respond);
        http.install();
        try {
          const pending = runToolContract(wikipediaGetArticle, input);
          await vi.runAllTimersAsync();
          const result = await pending;
          expect(result.isError).toBeFalsy();
          expect(result.structuredContent).toMatchObject(expected);
          expect(wikipediaGetArticle.output.parse(result.structuredContent).content).toMatch(
            content,
          );
          expect(trailer(result)).toBe(`\n\n> ${expected.notice}`);
          // One attempt, no retry, and no wait: the read settles when the lookup does.
          expect(actions(http.calls)).toEqual(['query', 'parse']);
          expect(Date.now() - startedAt).toBe(0);
        } finally {
          http.restore();
        }
      },
    );
  });

  it('propagates a caller cancellation from inside the lookup as RequestCancelled', async () => {
    const caller = new AbortController();
    const http = fullReadUpstream(READS[0]!.query, () => {
      caller.abort();
      return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
    });
    http.install();
    try {
      const result = await runToolContract(
        wikipediaGetArticle,
        { title: 'Target' },
        { context: { signal: caller.signal } },
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.RequestCancelled,
          message: expect.stringContaining('was aborted'),
        },
      });
      expect(contentText(result)).toContain('was aborted');
      expect(contentText(result)).not.toContain(TOC_UNAVAILABLE);
      expect(actions(http.calls)).toEqual(['query', 'parse']);
    } finally {
      http.restore();
    }
  });

  it('emits TOC-unavailable notice without calling current-page getArticleToc when an overflowing historical full read omits parse.tocdata', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Target',
            pageid: 7,
            revid: 12345,
            text: `<p>${'Lead '.repeat(20000)}</p><h2>Parent</h2><p>Body.</p>`,
            properties: {},
          },
        }),
      },
    ]);
    http.install();
    try {
      const result = await runToolContract(wikipediaGetArticle, {
        title: 'Target',
        revision_id: 12345,
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        title: 'Target',
        truncated: true,
        sections_suggested: true,
        revision_id: '12345',
        notice:
          'Section indices could not be verified because the optional table of contents lookup was unavailable. Call wikipedia_get_sections with revision_id 12345 to retry.',
      });
      expect(contentText(result)).toContain(
        'Section indices could not be verified because the optional table of contents lookup was unavailable. Call wikipedia_get_sections with revision_id 12345 to retry.',
      );
      expect(http.calls).toHaveLength(1);
    } finally {
      http.restore();
    }
  });

  it('reports a read answered with a non-JSON 200 body as a fixed ServiceUnavailable carrying none of it', async () => {
    vi.useFakeTimers();
    const body =
      '<?xml version="1.0" encoding="utf-8"?><api servedby="mw-api-ext"><error code="maxlag" info="Waiting for db1234"/></api>';
    const http = createFetchMock([
      {
        match: actionIs('query'),
        respond: () => new Response(body, { headers: { 'Content-Type': 'text/xml' } }),
      },
    ]);
    http.install();
    try {
      const pending = runToolContract(wikipediaGetArticle, { title: 'Target' });
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ServiceUnavailable,
          message: `${NOT_JSON} (failed after 4 attempts)`,
        },
      });
      expect(contentText(result)).toContain(NOT_JSON);
      const surfaces = JSON.stringify(result);
      for (const fragment of ['<?xml', 'version=', 'servedby', 'maxlag', 'db1234'])
        expect(surfaces).not.toContain(fragment);
      expect(http.calls).toHaveLength(4);
    } finally {
      http.restore();
    }
  });

  it('reads the section an alias targets back from content[] as structuredContent carries it', async () => {
    const section = '*Seine* _flood_ [1](x) `code` <b>\n# Aftermath';
    const http = fullReadUpstream(
      {
        query: {
          redirects: [{ from: 'Alias', to: 'Target', tofragment: section }],
          pages: [
            { pageid: 7, title: 'Target', extract: '<p>Lead.</p><h2>Parent</h2><p>Body.</p>' },
          ],
        },
      },
      () =>
        Response.json({
          parse: {
            title: 'Target',
            tocdata: { sections: [{ line: 'Parent', anchor: 'Parent', index: '1' }] },
          },
        }),
    );
    http.install();
    try {
      const result = await runToolContract(wikipediaGetArticle, { title: 'Alias' });
      const notice = unverifiedTarget(section);
      expect(result.structuredContent).toMatchObject({ redirect_section: section, notice });
      expect(readBackText(trailer(result))).toBe(notice);
    } finally {
      http.restore();
    }
  });

  it('renders the notice through the shared quoted-notice renderer', () => {
    expect(wikipediaGetArticle.enrichmentTrailer?.notice?.render).toBe(quotedNotice);
  });
});

/** A TextExtracts HTML-mode extract with a heading tree, scripts, an escaped tag, and a code sample. */
const FULL_EXTRACT_HTML = `<p class="mw-empty-elt">
</p>
<p>The &lt;city&gt; holds 8.3×10<sup>6</sup> people and <i>N</i><sub>A</sub> mol<sup>−1</sup> nothing.
</p>
<h2><span id="History">History</span></h2>
<p>Founded in 1624.
</p>
<h3><span id="Code">Code</span></h3>
<pre>if n &lt; 0:
    x *= 2
</pre>`;

/** Parser HTML for a section carrying a superscript, a code sample, and a data table. */
const SAMPLE_SECTION_HTML = `<div class="mw-parser-output"><div class="mw-heading mw-heading2"><h2 id="Sample">Sample</h2></div>
<p>Value 6.02214076×10<sup>23</sup>&#160;mol<sup>−1</sup> for &lt;<i>N</i><sub>A</sub>&gt;.<sup class="reference"><a href="#cite_note-1">[1]</a></sup></p>
<pre>if n &lt; 0:
    x *= 2
</pre>
<table class="wikitable"><tbody><tr><th>Name</th><th>Value</th></tr><tr><td>a</td><td>b | c</td></tr><tr><td>&lt;script&gt;</td><td>10<sup>8</sup></td></tr></tbody></table></div>`;

/** The joined text of every text block format() returns. */
function renderText(output: Parameters<NonNullable<typeof wikipediaGetArticle.format>>[0]): string {
  return wikipediaGetArticle.format!(output)
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('');
}

/** A StorageService stand-in for the edition index, which the stubbed fetch never needs. */
function fakeStorage(): StorageService {
  return { get: async () => null, set: async () => undefined } as unknown as StorageService;
}

function service() {
  initWikipediaService({} as AppConfig, fakeStorage(), 'test', 'https://en.wikipedia.org');
  return getWikipediaService();
}

/** The same-table sibling labels must pair only with the leaf in their own row. */
const TREE =
  '<table class="clade"><tr><td class="clade-label">Family</td><td class="clade-leaf"><table class="clade"><tr><td class="clade-label">Rosoideae</td><td class="clade-leaf"><table class="clade"><tr><td class="clade-label"></td><td class="clade-leaf">Roseae</td></tr><tr><td class="clade-label"></td><td class="clade-leaf">Rubeae</td></tr></table></td></tr><tr><td class="clade-slabel"></td></tr><tr><td class="clade-label">Dryadoideae</td><td class="clade-leaf">Dryadeae</td></tr></table></td></tr><tr><td class="clade-label"></td><td class="clade-leaf">outgroup</td></tr></table>';
const RENDERED_TREE =
  '```\n- Family\n  - Rosoideae\n    - Roseae\n    - Rubeae\n  - Dryadoideae\n    - Dryadeae\n- outgroup\n```';

describe('scientific rendering through real tool handlers (#68, #71)', () => {
  beforeEach(() => vi.restoreAllMocks());
  it('keeps an unparseable tree visible on both article surfaces', async () => {
    const svc = service();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: { title: 'Tree', revid: 42, text: '<h2>Tree</h2><table class="clade"></table>' },
    });
    const result = await wikipediaGetArticle.handler(
      wikipediaGetArticle.input.parse({ title: 'Tree', section_index: 1 }),
      createMockContext({ errors: wikipediaGetArticle.errors }),
    );
    expect(result.content).toBe('== Tree ==\n\n[table omitted: unparseable clade]');
    expect(renderText(result)).toContain('\\[table omitted: unparseable clade\\]');
    expect(result.truncated).toBe(false);
  });
  it('preserves tree indentation on both article surfaces without adding table ordinals', async () => {
    const svc = service();
    vi.spyOn(svc, 'actionGet').mockResolvedValue({
      parse: {
        title: 'Tree',
        revid: 42,
        text: `<h2>Tree</h2>${TREE}<table class="wikitable"><tr><th>H</th></tr><tr><td>X</td></tr></table>`,
      },
    });
    const read = (table_index?: number) =>
      wikipediaGetArticle.handler(
        wikipediaGetArticle.input.parse({ title: 'Tree', section_index: 1, table_index }),
        createMockContext({ errors: wikipediaGetArticle.errors }),
      );
    const result = await read();
    expect(result.content).toContain(RENDERED_TREE);
    expect(wikipediaGetArticle.format!(result)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'text', text: expect.stringContaining(RENDERED_TREE) }),
      ]),
    );
    expect(await read(1)).toMatchObject({ content: '| H |\n| --- |\n| X |', table_count: 1 });
    await expect(read(2)).rejects.toMatchObject({
      data: { reason: 'invalid_table', availableCount: 1 },
    });
  });
  it('normalizes index 19 through the service, both tools and verified redirects', async () => {
    const svc = service();
    const toc = {
      title: 'Carbon',
      pageid: 42,
      tocdata: {
        sections: [
          {
            index: '19',
            number: '4',
            hLevel: 2,
            line: 'CO<sub>2</sub> fertilization effect',
            anchor: 'CO2_fertilization_effect',
          },
        ],
      },
    };
    vi.spyOn(svc, 'actionGet').mockImplementation(async (_language, params) =>
      params.prop?.startsWith('tocdata')
        ? { parse: toc }
        : {
            parse: {
              title: 'Carbon',
              revid: 1375796469,
              text: '<h2>CO<sub>2</sub> fertilization effect</h2><p>Body.</p>',
            },
          },
    );
    const sections = await wikipediaGetSections.handler(
      wikipediaGetSections.input.parse({ title: 'Carbon' }),
      createMockContext({ errors: wikipediaGetSections.errors }),
    );
    expect(sections.sections[1]).toMatchObject({ index: 19, title: 'CO₂ fertilization effect' });
    expect(wikipediaGetSections.format!(sections)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining('CO₂ fertilization effect'),
        }),
      ]),
    );
    const article = await wikipediaGetArticle.handler(
      wikipediaGetArticle.input.parse({ title: 'Carbon', section_index: 19 }),
      createMockContext({ errors: wikipediaGetArticle.errors }),
    );
    expect(article).toMatchObject({
      section_title: 'CO₂ fertilization effect',
      revision_id: '1375796469',
    });
    expect(wikipediaGetArticle.format!(article)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'text',
          text: expect.stringContaining('CO₂ fertilization effect'),
        }),
      ]),
    );
    expect(redirectInfo([{ from: 'Alias', tofragment: 'CO2_fertilization_effect' }], toc)).toEqual({
      redirected_from: 'Alias',
      redirect_section: 'CO₂ fertilization effect',
      redirect_section_index: 19,
    });
  });

  it('indexes scientific overflow headings uniquely and retains citations on both surfaces', async () => {
    const svc = service();
    const toc = {
      title: 'Carbon',
      tocdata: {
        sections: [
          { index: '19', line: 'CO<sub>2</sub> fertilization effect' },
          { index: '20', line: 'N<sub>A</sub>' },
          { index: '21', line: 'N<sub>A</sub>' },
          { index: 'not numeric', line: 'x<sup>n</sup>' },
        ],
      },
    };
    const extract = `<h2>CO<sub>2</sub> fertilization effect</h2><p>${'body '.repeat(17000)}</p><h2>N<sub>A</sub></h2><p>A.</p><h2>x<sup>n</sup></h2><p>B.</p><h2>Absent<sub>2</sub></h2><p>C.</p>`;
    vi.spyOn(svc, 'actionGet').mockImplementation(async (_language, params) =>
      params.prop === 'tocdata'
        ? { parse: toc }
        : {
            query: {
              pages: [
                {
                  title: 'Carbon',
                  pageid: 42,
                  extract,
                  fullurl: 'https://en.wikipedia.org/wiki/Carbon',
                  revisions: [{ revid: 1375796469, timestamp: '2026-10-01T00:00:00Z' }],
                },
              ],
            },
          },
    );
    const result = await wikipediaGetArticle.handler(
      wikipediaGetArticle.input.parse({ title: 'Carbon' }),
      createMockContext({ errors: wikipediaGetArticle.errors }),
    );
    expect(result.truncated).toBe(true);
    expect(result.content).toContain('(section_index: 19)');
    expect(result.content).toMatch(
      /^- CO₂ fertilization effect — \d+ bytes \(section_index: 19\)$/m,
    );
    for (const name of ['N_A', 'xⁿ', 'Absent₂'])
      expect(result.content).toContain(`- ${name} — 4 bytes\n`);
    expect(result).toMatchObject({
      revision_id: '1375796469',
      last_modified: '2026-10-01T00:00:00Z',
      url: 'https://en.wikipedia.org/wiki/Carbon',
    });
    const text = wikipediaGetArticle.format!(result)
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');
    expect(text).toContain('CO₂ fertilization effect');
    expect(text).toContain('section\\_index: 19');
    expect(text).toContain('1375796469');
  });
});

describe('wikipediaGetArticle — transcluded headings in an overflow outline (issue #91)', () => {
  beforeEach(() => vi.restoreAllMocks());

  it('characterizes a transcluded heading as an unindexed entry beside its indexed parent', async () => {
    const svc = service();
    // New Glenn's shape: a numbered heading, then one transcluded from the launch list as `T-1`.
    const toc = {
      title: 'New Glenn',
      tocdata: {
        sections: [
          { index: '15', line: 'Statistics' },
          { index: 'T-1', line: 'Rocket configurations' },
        ],
      },
    };
    const extract = `<h3>Statistics</h3><p>${'body '.repeat(17000)}</p><h4>Rocket configurations</h4><p>A.</p>`;
    vi.spyOn(svc, 'actionGet').mockImplementation(async (_language, params) =>
      params.prop === 'tocdata'
        ? { parse: toc }
        : { query: { pages: [{ title: 'New Glenn', pageid: 51585988, extract }] } },
    );
    const result = await wikipediaGetArticle.handler(
      wikipediaGetArticle.input.parse({ title: 'New Glenn' }),
      createMockContext({ errors: wikipediaGetArticle.errors }),
    );
    expect(result.truncated).toBe(true);
    expect(result.content).toMatch(/^- Statistics — \d+ bytes \(section_index: 15\)$/m);
    expect(result.content).toContain('- Rocket configurations — 4 bytes\n');
  });

  it.each(['05', ' 15', '1e1', ''])(
    'outlines a heading whose tocdata index is %j without a section_index, on both surfaces',
    async (index) => {
      const svc = service();
      const toc = {
        title: 'New Glenn',
        tocdata: {
          sections: [
            { index, line: 'Statistics' },
            { index: '18', line: 'See also' },
          ],
        },
      };
      const extract = `<h3>Statistics</h3><p>${'body '.repeat(17000)}</p><h2>See also</h2><p>A.</p>`;
      vi.spyOn(svc, 'actionGet').mockImplementation(async (_language, params) =>
        params.prop === 'tocdata'
          ? { parse: toc }
          : { query: { pages: [{ title: 'New Glenn', pageid: 51585988, extract }] } },
      );
      const result = await runToolContract(wikipediaGetArticle, { title: 'New Glenn' });
      const out = wikipediaGetArticle.output.parse(result.structuredContent);
      expect(out.truncated).toBe(true);
      expect(out.content).toMatch(/^- Statistics — \d+ bytes$/m);
      expect(out.content).toContain('- See also — 4 bytes (section_index: 18)\n');
      const text = result.content.map((block) => ('text' in block ? block.text : '')).join('\n');
      expect(text).toMatch(/^\\- Statistics — \d+ bytes$/m);
      expect(text).toContain('\\- See also — 4 bytes (section\\_index: 18)\n');
    },
  );
});

describe('wikipediaGetArticle — disambiguation flag (issue #77)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, fakeStorage(), 'test', 'https://en.wikipedia.org');
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  const contentText = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content.map((block) => block.text ?? '').join('\n');
  const actionIs = (action: string) => (request: Request) =>
    new URL(request.url).searchParams.get('action') === action;
  const actions = (calls: readonly { request: Request }[]) =>
    calls.map((call) => new URL(call.request.url).searchParams.get('action'));

  const SECTION_PARSE = {
    parse: { title: 'Mercury', pageid: 19007, revid: 1376000001, text: '<p>Lead text.</p>' },
  };
  /** The section read HEAD returns for {@link SECTION_PARSE}: what every lookup outcome keeps. */
  const SECTION_READ = {
    title: 'Mercury',
    pageid: 19007,
    content: 'Lead text.',
    section_title: 'Introduction',
    content_type: 'section',
    truncated: false,
    revision_id: '1376000001',
    language: 'en',
  };
  const LOOKUP_UNAVAILABLE =
    'Whether this page is a disambiguation page could not be checked because the optional page-property lookup was unavailable. Call wikipedia_get_summary to check its page_type.';
  const FLAGGED = {
    query: { pages: [{ pageid: 19007, title: 'Mercury', pageprops: { disambiguation: '' } }] },
  };
  const UNFLAGGED = { query: { pages: [{ pageid: 19007, title: 'Mercury' }] } };

  /** A section read whose parse answers {@link SECTION_PARSE} and whose lookup answers `lookup`. */
  function sectionUpstream(
    lookup: Response | ((request: Request) => Response | Promise<Response>),
  ) {
    return createFetchMock([
      {
        match: (req) => new URL(req.url).searchParams.has('section'),
        respond: Response.json(SECTION_PARSE),
      },
      { match: actionIs('parse'), respond: lookup },
      { match: actionIs('query'), respond: lookup },
    ]);
  }

  it('characterizes the section read that a lookup outcome other than a flag leaves unchanged', async () => {
    const http = sectionUpstream(Response.json(UNFLAGGED));
    http.install();
    try {
      const result = await runToolContract(wikipediaGetArticle, {
        title: 'Mercury',
        section_index: 0,
      });
      expect(result.structuredContent).toEqual(SECTION_READ);
      expect(contentText(result)).not.toContain('disambiguation');
      expect(contentText(result)).not.toContain('Page type');
    } finally {
      http.restore();
    }
  });

  it('flags a section_index 0 read of a disambiguation page on both surfaces with one added request', async () => {
    const http = sectionUpstream(Response.json(FLAGGED));
    http.install();
    try {
      const result = await runToolContract(wikipediaGetArticle, {
        title: 'Mercury',
        section_index: 0,
      });
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({ ...SECTION_READ, page_type: 'disambiguation' });
      const notice = String(structured.notice);
      expect(notice).toContain('disambiguation page');
      expect(notice).toContain('wikipedia_search_articles');
      const rendered = contentText(result);
      expect(rendered).toContain('**Page type:** disambiguation');
      expect(rendered).toContain(`> ${notice}`);
      expect(actions(http.calls)).toEqual(['parse', 'query']);
      expect(Object.fromEntries(new URL(http.calls[1]!.request.url).searchParams)).toMatchObject({
        titles: 'Mercury',
        prop: 'pageprops',
        ppprop: 'disambiguation',
      });
    } finally {
      http.restore();
    }
  });

  it('flags a table read through the same lookup', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: {
            title: 'Mercury',
            revid: 42,
            text: '<table class="wikitable"><tr><th>Name</th></tr><tr><td>Planet</td></tr></table>',
          },
        }),
      },
      { match: actionIs('query'), respond: Response.json(FLAGGED) },
    ]);
    http.install();
    try {
      const result = await runToolContract(wikipediaGetArticle, {
        title: 'Mercury',
        section_index: 1,
        table_index: 1,
      });
      expect(result.structuredContent).toMatchObject({
        table_index: 1,
        content: '| Name |\n| --- |\n| Planet |',
        page_type: 'disambiguation',
      });
      expect(actions(http.calls)).toEqual(['parse', 'query']);
    } finally {
      http.restore();
    }
  });

  it('flags a full read from page props on its one request, and leaves an ordinary one unflagged', async () => {
    for (const [pageprops, flagged] of [
      [{ disambiguation: '' }, true],
      [undefined, false],
    ] as const) {
      const http = createFetchMock([
        {
          match: actionIs('query'),
          respond: Response.json({
            query: {
              pages: [
                {
                  pageid: 19007,
                  title: 'Mercury',
                  extract: '<p>Mercury most commonly refers to:</p>',
                  ...(pageprops && { pageprops }),
                },
              ],
            },
          }),
        },
      ]);
      http.install();
      try {
        const result = await runToolContract(wikipediaGetArticle, { title: 'Mercury' });
        expect(http.calls).toHaveLength(1);
        const params = new URL(http.calls[0]!.request.url).searchParams;
        expect(params.get('prop')).toBe('extracts|info|revisions|pageprops');
        expect(params.get('ppprop')).toBe('disambiguation');
        const rendered = contentText(result);
        if (flagged) {
          expect(result.structuredContent).toMatchObject({
            content_type: 'full_article',
            page_type: 'disambiguation',
            notice: expect.stringContaining('disambiguation page'),
          });
          expect(rendered).toContain('**Page type:** disambiguation');
          expect(rendered).toContain('wikipedia_search_articles');
        } else {
          expect(result.structuredContent).not.toHaveProperty('page_type');
          expect(result.structuredContent).not.toHaveProperty('notice');
          expect(rendered).not.toContain('disambiguation');
        }
      } finally {
        http.restore();
      }
    }
  });

  it('joins the disambiguation notice with the TOC-unavailable notice on an outlined read', async () => {
    vi.useFakeTimers();
    const http = createFetchMock([
      {
        match: actionIs('query'),
        respond: Response.json({
          query: {
            pages: [
              {
                title: 'Mercury',
                pageprops: { disambiguation: '' },
                extract: `<p>${'Lead '.repeat(20000)}</p><h2>Places</h2><p>Body.</p>`,
              },
            ],
          },
        }),
      },
      {
        match: actionIs('parse'),
        respond: Response.json({ error: { code: 'ratelimited', info: 'Temporarily unavailable' } }),
      },
    ]);
    http.install();
    try {
      const pending = runToolContract(wikipediaGetArticle, { title: 'Mercury' });
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.structuredContent).toMatchObject({
        truncated: true,
        page_type: 'disambiguation',
      });
      const notice = String((result.structuredContent as Record<string, unknown>).notice);
      expect(notice).toContain('disambiguation page');
      expect(notice).toContain('optional table of contents lookup was unavailable');
      expect(contentText(result)).toContain(`> ${notice}`);
    } finally {
      http.restore();
    }
  });

  it.each([
    { failure: 'a 404', respond: () => new Response('Not Found', { status: 404 }) },
    { failure: 'a 403', respond: () => new Response('Forbidden', { status: 403 }) },
    {
      failure: 'a 429 with Retry-After',
      respond: () =>
        new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '60' } }),
    },
    { failure: 'a 400', respond: () => new Response('Bad Request', { status: 400 }) },
    { failure: 'a 500', respond: () => new Response('Server Error', { status: 500 }) },
    { failure: 'a 503', respond: () => new Response('Unavailable', { status: 503 }) },
    {
      failure: 'an HTML body',
      respond: () =>
        new Response('<!DOCTYPE html><html><body>Wikimedia Error</body></html>', {
          headers: { 'Content-Type': 'text/html' },
        }),
    },
    { failure: 'a non-JSON body', respond: () => new Response('not json') },
    { failure: 'a JSON null', respond: () => Response.json(null) },
    { failure: 'a body with no pages', respond: () => Response.json({ batchcomplete: true }) },
    {
      failure: 'pages of the wrong type',
      respond: () => Response.json({ query: { pages: 'Mercury' } }),
    },
    {
      failure: 'page props of the wrong type',
      respond: () =>
        Response.json({ query: { pages: [{ title: 'Mercury', pageprops: 'disambiguation' }] } }),
    },
    {
      failure: 'an error envelope',
      respond: () =>
        Response.json({
          error: { code: 'internal_api_error_DBQueryError', info: 'Database error' },
        }),
    },
    {
      failure: 'a transient envelope',
      respond: () => Response.json({ error: { code: 'ratelimited', info: 'Slow down' } }),
    },
    {
      failure: 'a missing page',
      respond: () => Response.json({ query: { pages: [{ title: 'Mercury', missing: true }] } }),
    },
    {
      failure: 'a network failure',
      respond: (): Response => {
        throw new TypeError('fetch failed');
      },
    },
  ])(
    'returns the section read unflagged with the unavailability notice on $failure',
    async ({ respond }) => {
      vi.useFakeTimers();
      const startedAt = Date.now();
      const http = sectionUpstream(respond);
      http.install();
      try {
        const pending = runToolContract(wikipediaGetArticle, {
          title: 'Mercury',
          section_index: 0,
        });
        await vi.runAllTimersAsync();
        const result = await pending;
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual({ ...SECTION_READ, notice: LOOKUP_UNAVAILABLE });
        const rendered = contentText(result);
        expect(rendered).toContain(`> ${LOOKUP_UNAVAILABLE}`);
        expect(rendered).not.toContain('Page type');
        // One attempt, no retry, and no wait: the read settles when the parse does.
        expect(actions(http.calls)).toEqual(['parse', 'query']);
        expect(Date.now() - startedAt).toBe(0);
      } finally {
        http.restore();
      }
    },
  );

  it.each([
    { parse: { revid: 1376000001 } },
    { parse: { revid: 1376000001, properties: [] } },
    { parse: { revid: 1376000001, properties: { disambiguation: null } } },
    { parse: { revid: 42, properties: { disambiguation: '' } } },
    { parse: { properties: {} } },
    { error: { code: 'ratelimited' } },
  ])('keeps the section when its revision lookup is unavailable (%j)', async (body) => {
    const http = sectionUpstream(Response.json(body));
    http.install();
    onTestFinished(() => http.restore());
    const result = await runToolContract(wikipediaGetArticle, {
      title: 'Mercury',
      section_index: 0,
      revision_id: 1376000001,
    });
    expect(result.structuredContent).toEqual({
      ...SECTION_READ,
      notice: expect.stringContaining('wikipedia_get_sections with revision_id 1376000001'),
    });
    expect(contentText(result)).toContain('wikipedia_get_sections with revision_id 1376000001');
    expect(contentText(result)).not.toContain('Page type');
    expect(actions(http.calls)).toEqual(['parse', 'parse']);
  });

  it('propagates cancellation during a revision lookup', async () => {
    const controller = new AbortController();
    const http = sectionUpstream(() => {
      controller.abort();
      throw controller.signal.reason;
    });
    http.install();
    onTestFinished(() => http.restore());
    const result = await runToolContract(
      wikipediaGetArticle,
      {
        title: 'Mercury',
        section_index: 0,
        revision_id: 1376000001,
      },
      { context: { signal: controller.signal } },
    );
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(contentText(result)).toContain('was aborted');
    expect(actions(http.calls)).toEqual(['parse', 'parse']);
  });

  it.each([undefined, 1376000001])(
    'gives up on a stalled lookup at its own 5 s budget (revision %s)',
    async (revision_id) => {
      vi.useFakeTimers();
      const startedAt = Date.now();
      let lookupSignal: AbortSignal | undefined;
      const http = sectionUpstream(
        (request) =>
          new Promise<Response>((_, reject) => {
            lookupSignal = request.signal;
            request.signal.addEventListener('abort', () => reject(request.signal.reason), {
              once: true,
            });
          }),
      );
      http.install();
      try {
        const pending = runToolContract(wikipediaGetArticle, {
          title: 'Mercury',
          section_index: 0,
          revision_id,
        });
        await vi.runAllTimersAsync();
        const result = await pending;
        const notice = revision_id
          ? 'Whether this page is a disambiguation page could not be checked because the optional page-property lookup was unavailable. Call wikipedia_get_sections with revision_id 1376000001 to check its page_type.'
          : LOOKUP_UNAVAILABLE;
        expect(result.structuredContent).toEqual({ ...SECTION_READ, notice });
        expect(contentText(result)).toContain(quotedNotice(notice));
        // The parse answered at once; the read waited exactly the lookup's budget, well inside the
        // 15 s per-request timeout and the 30 s request deadline the parse runs under.
        expect(Date.now() - startedAt).toBe(5_000);
        expect(lookupSignal?.aborted).toBe(true);
        expect(actions(http.calls)).toEqual(['parse', revision_id ? 'parse' : 'query']);
      } finally {
        http.restore();
      }
    },
  );

  it('propagates a caller cancellation that lands while the lookup is in flight', async () => {
    const caller = new AbortController();
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: (request) =>
          new Promise<Response>((_, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason), {
              once: true,
            });
          }),
      },
      {
        match: actionIs('query'),
        respond: () => {
          caller.abort();
          throw new DOMException('Stop the lookup', 'AbortError');
        },
      },
    ]);
    http.install();
    try {
      const result = await runToolContract(
        wikipediaGetArticle,
        { title: 'Mercury', section_index: 0 },
        { context: { signal: caller.signal } },
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.RequestCancelled,
          message: expect.stringContaining('was aborted'),
        },
      });
      expect(contentText(result)).toContain('was aborted');
      expect(contentText(result)).not.toContain(LOOKUP_UNAVAILABLE);
      expect(actions(http.calls).sort()).toEqual(['parse', 'query']);
    } finally {
      http.restore();
    }
  });

  it('propagates a caller cancellation that lands in the parse while the lookup stalls', async () => {
    const caller = new AbortController();
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: () => {
          caller.abort();
          throw new DOMException('Stop the parse', 'AbortError');
        },
      },
      {
        match: actionIs('query'),
        respond: (request) =>
          new Promise<Response>((_, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason), {
              once: true,
            });
          }),
      },
    ]);
    http.install();
    try {
      const result = await runToolContract(
        wikipediaGetArticle,
        { title: 'Mercury', section_index: 0 },
        { context: { signal: caller.signal } },
      );
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.RequestCancelled,
          message: expect.stringContaining('was aborted'),
        },
      });
      expect(contentText(result)).toContain('was aborted');
      expect(actions(http.calls).filter((action) => action === 'parse')).toHaveLength(1);
    } finally {
      http.restore();
    }
  });
});

describe('wikipediaGetArticle — table pages by a caller limit (#85)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, fakeStorage(), 'test', 'https://en.wikipedia.org');
  });

  /** The S&P 500 list's shape: a header row above 503 data rows, rendered `| r1 |` … `| r503 |`. */
  const TABLE = `<table class="wikitable"><tr><th>H</th></tr>${Array.from({ length: 503 }, (_, i) => `<tr><td>r${i + 1}</td></tr>`).join('')}</table>`;
  /** A page's table text: the header row and delimiter, then data rows `from` through `to`. */
  const page = (from: number, to: number) =>
    [
      '| H |',
      '| --- |',
      ...Array.from({ length: to - from + 1 }, (_, i) => `| r${from + i} |`),
    ].join('\n');
  const CLAMPED = 'Requested limit 504 was clamped to 500 rows per page.';
  const request = { title: 'Tables', section_index: 1, table_index: 1 };
  const PLAIN = { query: { pages: [{ pageid: 7, title: 'Tables' }] } };
  const FLAGGED = {
    query: { pages: [{ pageid: 7, title: 'Tables', pageprops: { disambiguation: '' } }] },
  };

  const contentText = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content.map((block) => block.text ?? '').join('\n');
  const notice = (result: { structuredContent?: unknown }) =>
    (result.structuredContent as { notice?: string }).notice;

  /** A section read whose parse answers {@link TABLE} and whose page-prop lookup answers `lookup`. */
  function upstream(lookup: unknown = PLAIN) {
    const actionIs = (action: string) => (req: Request) =>
      new URL(req.url).searchParams.get('action') === action;
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: Response.json({
          parse: { title: 'Tables', pageid: 7, revid: 42, text: TABLE, properties: {} },
        }),
      },
      { match: actionIs('query'), respond: Response.json(lookup) },
    ]);
    http.install();
    onTestFinished(() => http.restore());
    return http;
  }

  it.each([
    { limit: undefined, rows: 25 },
    { limit: 3, rows: 3 },
    { limit: 500, rows: 500 },
  ])(
    'reads $rows rows at limit $limit with no notice, on both surfaces',
    async ({ limit, rows }) => {
      upstream();
      const result = await runToolContract(wikipediaGetArticle, {
        ...request,
        ...(limit !== undefined && { limit }),
      });
      const out = wikipediaGetArticle.output.parse(result.structuredContent);
      expect(out).toMatchObject({
        table_rows: 504,
        row_offset: 0,
        rows_returned: rows,
        table_continued: false,
        content: page(1, rows - 1),
      });
      expect(out.next_cursor).toBeTruthy();
      expect(notice(result)).toBeUndefined();
      const rendered = contentText(result);
      expect(rendered).toContain(`**Rows returned:** ${rows}`);
      expect(rendered).toContain(`**Next cursor:** ${out.next_cursor}`);
      expect(rendered).toContain(`\n\n${page(1, rows - 1)}`);
      expect(rendered).not.toContain('clamped');
    },
  );

  it('clamps limit 504 to 500 with a notice naming both values on every page, on both surfaces', async () => {
    upstream();
    const first = await runToolContract(wikipediaGetArticle, { ...request, limit: 504 });
    const page1 = wikipediaGetArticle.output.parse(first.structuredContent);
    expect(page1).toMatchObject({ row_offset: 0, rows_returned: 500, content: page(1, 499) });
    expect(notice(first)).toBe(CLAMPED);
    expect(contentText(first)).toContain(quotedNotice(CLAMPED));

    const last = await runToolContract(wikipediaGetArticle, {
      ...request,
      cursor: page1.next_cursor,
      limit: 504,
    });
    expect(last.structuredContent).toMatchObject({
      row_offset: 500,
      rows_returned: 4,
      table_continued: true,
      content: page(500, 503),
    });
    expect(last.structuredContent).not.toHaveProperty('next_cursor');
    expect(notice(last)).toBe(CLAMPED);
    expect(contentText(last)).toContain(quotedNotice(CLAMPED));
    expect(contentText(last)).toContain(`\n\n${page(500, 503)}`);
  });

  it('records the applied limit 500 in next_cursor, not the 504 asked for, on both surfaces', async () => {
    upstream();
    const result = await runToolContract(wikipediaGetArticle, { ...request, limit: 504 });
    const { next_cursor } = wikipediaGetArticle.output.parse(result.structuredContent);
    expect(decodeCursor(next_cursor as string, createMockContext())).toMatchObject({
      kind: 'wikipedia_table_v1',
      offset: 500,
      limit: 500,
    });
    expect(contentText(result)).toContain(`**Next cursor:** ${next_cursor}`);
  });

  it('joins the clamp notice to the disambiguation notice in one notice, on both surfaces', async () => {
    upstream(FLAGGED);
    const alone = notice(await runToolContract(wikipediaGetArticle, request));
    expect(alone).toContain('disambiguation page');
    const result = await runToolContract(wikipediaGetArticle, { ...request, limit: 504 });
    expect(result.structuredContent).toMatchObject({
      page_type: 'disambiguation',
      rows_returned: 500,
      notice: `${alone} ${CLAMPED}`,
    });
    expect(contentText(result)).toContain(quotedNotice(`${alone} ${CLAMPED}`));
  });

  it.each([
    { read: 'a section read', input: { title: 'Tables', section_index: 1, limit: 5 } },
    { read: 'a full read', input: { title: 'Tables', limit: 5 } },
  ])(
    'rejects limit without table_index on $read as invalid_table before any fetch, on both surfaces',
    async ({ input }) => {
      const http = upstream();
      const result = await runToolContract(wikipediaGetArticle, input);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          message: expect.stringContaining('cursor and limit apply only to a table read'),
          data: {
            reason: 'invalid_table',
            recovery: { hint: expect.stringContaining('table_index') },
          },
        },
      });
      expect(contentText(result)).toContain('invalid_table');
      expect(contentText(result)).toContain('cursor and limit apply only to a table read');
      expect(http.calls).toHaveLength(0);
    },
  );
});

describe('wikipediaGetArticle — script variants through the real service (#88)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, fakeStorage(), 'test', 'https://zh.wikipedia.org');
  });

  const REVISION = 95743377;
  const TAIWAN_URL = 'https://zh.wikipedia.org/wiki/%E8%87%BA%E7%81%A3';

  /** zh's `meta=siteinfo&siprop=general` variant list, the nine codes its converter accepts. */
  const ZH_SITEINFO = {
    query: {
      general: {
        lang: 'zh',
        variants: ZH_VARIANTS.map((code) => ({ code })),
      },
    },
  };

  /** The `section=0` parse of `臺灣` (rev 95743377), its hatnote and first sentence, trimmed from captures. */
  const lead = (hatnote: string, sentence: string) =>
    `<div class="mw-content-ltr mw-parser-output" lang="zh" dir="ltr"><div role="note" class="hatnote navigation-not-searchable">${hatnote}</div><p>${sentence}</p></div>`;
  const LEAD = {
    stored: lead(
      '关于國際社會以「臺灣」代稱的國家政權，请见「<b><a href="/wiki/%E4%B8%AD%E8%8F%AF%E6%B0%91%E5%9C%8B" title="中華民國">中華民國</a></b>」。',
      '<b>臺灣</b>，西隔<a href="/wiki/%E8%87%BA%E7%81%A3%E6%B5%B7%E5%B3%BD" title="臺灣海峽">臺灣海峽</a>與亚洲大陆相望。',
    ),
    zhCn: lead(
      '关于国际社会以“台湾”代称的国家政权，请见“<b><a href="/wiki/%E4%B8%AD%E8%8F%AF%E6%B0%91%E5%9C%8B" title="中华民国">中华民国</a></b>”。',
      '<b>台湾</b>，西隔<a href="/wiki/%E8%87%BA%E7%81%A3%E6%B5%B7%E5%B3%BD" title="台湾海峡">台湾海峡</a>与亚洲大陆相望。',
    ),
  };

  /** A section-1 parse holding one wikitable of three data rows. */
  const table = (heading: string, cells: readonly string[]) =>
    `<div class="mw-parser-output"><h2 id="${heading}">${heading}</h2><table class="wikitable"><tr><th>${cells[0]}</th></tr>${cells
      .slice(1)
      .map((cell) => `<tr><td>${cell}</td></tr>`)
      .join('')}</table></div>`;
  const TABLE = {
    stored: table('行政區劃', ['名稱', '臺北市', '新北市', '臺中市']),
    zhCn: table('行政区划', ['名称', '台北市', '新北市', '台中市']),
  };

  /**
   * A full-read extract over the outline budget. TextExtracts converts the text and headings under
   * a variant, never `data-mw-anchor`.
   */
  const extract = (body: string, headings: readonly [string, string]) =>
    `<p>${body.repeat(20000)}</p><h2 data-mw-anchor="名稱由來" data-mw-wikitext="">${headings[0]}</h2><p>${body}</p><h3 data-mw-anchor="別稱" data-mw-wikitext="">${headings[1]}</h3><p>${body}</p>`;
  const EXTRACT = {
    stored: extract('福爾摩沙。', ['名稱由來', '別稱']),
    zhCn: extract('福尔摩沙。', ['名称由来', '别称']),
  };

  /** `prop=tocdata` rows of `臺灣`: under zh-cn only the `line`s convert, never index or anchor. */
  const toc = (lines: readonly [string, string, string]) => ({
    title: '臺灣',
    pageid: 690,
    revid: REVISION,
    tocdata: {
      sections: [
        { tocLevel: 1, hLevel: 2, line: lines[0], number: '1', index: '1', anchor: '名稱由來' },
        { tocLevel: 2, hLevel: 3, line: lines[1], number: '1.1', index: '2', anchor: '別稱' },
        { tocLevel: 2, hLevel: 3, line: lines[2], number: '2.2', index: '6', anchor: '地質水文' },
      ],
    },
  });
  const TOC = {
    stored: toc(['名稱由來', '別稱', '地質水文']),
    zhCn: toc(['名称由来', '别称', '地质水文']),
  };

  /** An alias into the 地質水文 section of `臺灣`, read as a full article that needs no outline. */
  const ALIAS = '台灣地質';
  const ALIAS_EXTRACT = {
    stored:
      '<p>臺灣。</p><h2 data-mw-anchor="地質水文" data-mw-wikitext="">地質水文</h2><p>島嶼。</p>',
    zhCn: '<p>台湾。</p><h2 data-mw-anchor="地質水文" data-mw-wikitext="">地质水文</h2><p>岛屿。</p>',
  };

  const params = (request: Request) => new URL(request.url).searchParams;
  const pick = <T>(choice: { stored: T; zhCn: T }, request: Request) =>
    params(request).get('variant') === 'zh-cn' ? choice.zhCn : choice.stored;

  /** zh upstream: every text-bearing response converts under `variant=zh-cn`, as the live API does. */
  function upstream() {
    const http = createFetchMock([
      {
        match: (request) => params(request).get('meta') === 'siteinfo',
        respond: () => Response.json(ZH_SITEINFO),
      },
      {
        match: (request) => params(request).get('prop') === 'pageprops',
        respond: () => Response.json({ query: { pages: [{ pageid: 690, title: '臺灣' }] } }),
      },
      {
        match: (request) => params(request).get('prop') === 'tocdata',
        respond: (request) => Response.json({ parse: pick(TOC, request) }),
      },
      {
        match: (request) => params(request).get('action') === 'parse',
        respond: (request) =>
          Response.json({
            parse: {
              title: '臺灣',
              pageid: 690,
              revid: REVISION,
              text: pick(params(request).get('section') === '0' ? LEAD : TABLE, request),
            },
          }),
      },
      {
        match: (request) => params(request).get('action') === 'query',
        respond: (request) => {
          const alias = params(request).get('titles') === ALIAS;
          return Response.json({
            query: {
              ...(alias && { redirects: [{ from: ALIAS, to: '臺灣', tofragment: '地質水文' }] }),
              pages: [
                {
                  pageid: 690,
                  ns: 0,
                  title: '臺灣',
                  extract: pick(alias ? ALIAS_EXTRACT : EXTRACT, request),
                  fullurl: TAIWAN_URL,
                  revisions: [{ revid: REVISION, timestamp: '2026-11-21T16:39:28Z' }],
                },
              ],
            },
          });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());
    return http;
  }

  /**
   * Each request by what it asks for, with the `variant` it sent, sorted: a section read sends its
   * parse and its page-property lookup at once.
   */
  const sent = (calls: readonly { request: Request }[]) =>
    calls
      .map(({ request }) => {
        const p = params(request);
        const prop = p.get('prop') ?? '';
        const kind =
          p.get('meta') ??
          (prop === 'text|revid' ? 'parse' : prop.startsWith('extracts') ? 'extracts' : prop);
        return p.has('variant') ? `${kind} variant=${p.get('variant')}` : kind;
      })
      .sort();
  const contentText = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content.map((block) => block.text ?? '').join('\n');
  const out = (result: { structuredContent?: unknown }) =>
    wikipediaGetArticle.output.parse(result.structuredContent);

  const LEAD_REQUEST = { title: '臺灣', language: 'zh', section_index: 0 };
  const TABLE_REQUEST = {
    title: '臺灣',
    language: 'zh',
    section_index: 1,
    table_index: 1,
    limit: 2,
  };
  const HATNOTE_ZH_CN = '关于国际社会以“台湾”代称的国家政权，请见“中华民国”。';

  describe('without variant (characterization)', () => {
    it('reads §0 as before: no variant parameter, no siteinfo request, no variant field', async () => {
      const http = upstream();
      const result = await runToolContract(wikipediaGetArticle, LEAD_REQUEST);
      expect(result.structuredContent).toEqual({
        title: '臺灣',
        pageid: 690,
        content:
          '关于國際社會以「臺灣」代稱的國家政權，请见「中華民國」。\n\n臺灣，西隔臺灣海峽與亚洲大陆相望。',
        section_title: 'Introduction',
        content_type: 'section',
        truncated: false,
        revision_id: String(REVISION),
        language: 'zh',
      });
      expect(sent(http.calls)).toEqual(['pageprops', 'parse']);
      expect(contentText(result)).not.toContain('Variant');
    });

    it('pages a table as before, its continuation included, with no variant anywhere', async () => {
      const http = upstream();
      const first = out(await runToolContract(wikipediaGetArticle, TABLE_REQUEST));
      const last = out(
        await runToolContract(wikipediaGetArticle, { ...TABLE_REQUEST, cursor: first.next_cursor }),
      );
      expect(first).toMatchObject({
        content: '| 名稱 |\n| --- |\n| 臺北市 |',
        row_offset: 0,
        rows_returned: 2,
        table_rows: 4,
      });
      expect(last).toMatchObject({
        content: '| 名稱 |\n| --- |\n| 新北市 |\n| 臺中市 |',
        row_offset: 2,
        rows_returned: 2,
        table_continued: true,
      });
      expect(first).not.toHaveProperty('variant');
      expect(last).not.toHaveProperty('variant');
      expect(sent(http.calls)).toEqual(['pageprops', 'parse', 'parse', 'properties|revid']);
    });

    it('outlines a full read as before, its TOC lookup sending no variant', async () => {
      const http = upstream();
      const result = await runToolContract(wikipediaGetArticle, { title: '臺灣', language: 'zh' });
      const read = out(result);
      expect(read).toMatchObject({ title: '臺灣', truncated: true, revision_id: String(REVISION) });
      expect(read).not.toHaveProperty('variant');
      expect(read.content).toMatch(/^- 名稱由來 — \d+ bytes \(section_index: 1\)$/m);
      expect(read.content).toMatch(/^- 別稱 — \d+ bytes \(section_index: 2\)$/m);
      expect(sent(http.calls)).toEqual(['extracts', 'tocdata']);
      expect(contentText(result)).not.toContain('Variant');
    });
  });

  describe('with variant', () => {
    it('converts §0 under zh-cn on both surfaces, echoing the variant and keeping the stored title', async () => {
      const http = upstream();
      const result = await runToolContract(wikipediaGetArticle, {
        ...LEAD_REQUEST,
        variant: 'zh-cn',
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        title: '臺灣',
        pageid: 690,
        content: `${HATNOTE_ZH_CN}\n\n台湾，西隔台湾海峡与亚洲大陆相望。`,
        section_title: 'Introduction',
        revision_id: String(REVISION),
        language: 'zh',
        variant: 'zh-cn',
      });
      const rendered = contentText(result);
      expect(rendered).toContain(HATNOTE_ZH_CN);
      expect(rendered).toMatch(/^\*\*Variant:\*\* zh-cn$/m);
      // The page-property lookup is text-free, so it carries no variant.
      expect(sent(http.calls)).toEqual(['pageprops', 'parse variant=zh-cn', 'siteinfo']);
    });

    it('sends and echoes a code in the edition list spelling, matched case-insensitively', async () => {
      const http = upstream();
      const result = await runToolContract(wikipediaGetArticle, {
        ...LEAD_REQUEST,
        variant: 'ZH-CN',
      });
      expect(out(result)).toMatchObject({ variant: 'zh-cn' });
      expect(sent(http.calls)).toContain('parse variant=zh-cn');
    });

    it('reads an empty variant as omitted, with the output and requests of a read without one', async () => {
      const http = upstream();
      const plain = await runToolContract(wikipediaGetArticle, LEAD_REQUEST);
      const empty = await runToolContract(wikipediaGetArticle, { ...LEAD_REQUEST, variant: '' });
      expect(empty.structuredContent).toEqual(plain.structuredContent);
      expect(empty.content).toEqual(plain.content);
      expect(sent(http.calls)).toEqual(['pageprops', 'pageprops', 'parse', 'parse']);
    });

    it('converts each table page by its own call, and redeems a cursor minted with or without a variant', async () => {
      const http = upstream();
      const stored = out(await runToolContract(wikipediaGetArticle, TABLE_REQUEST));
      const first = out(
        await runToolContract(wikipediaGetArticle, { ...TABLE_REQUEST, variant: 'zh-cn' }),
      );
      expect(first).toMatchObject({
        content: '| 名称 |\n| --- |\n| 台北市 |',
        row_offset: 0,
        rows_returned: 2,
        table_rows: 4,
        variant: 'zh-cn',
      });
      // Conversion leaves the row count and offsets alone, so the two cursors are the same one.
      expect(first.next_cursor).toBe(stored.next_cursor);

      const converted = out(
        await runToolContract(wikipediaGetArticle, {
          ...TABLE_REQUEST,
          cursor: stored.next_cursor,
          variant: 'zh-cn',
        }),
      );
      expect(converted).toMatchObject({
        content: '| 名称 |\n| --- |\n| 新北市 |\n| 台中市 |',
        row_offset: 2,
        rows_returned: 2,
        table_continued: true,
        variant: 'zh-cn',
      });
      const plain = out(
        await runToolContract(wikipediaGetArticle, { ...TABLE_REQUEST, cursor: first.next_cursor }),
      );
      expect(plain).toMatchObject({ content: '| 名稱 |\n| --- |\n| 新北市 |\n| 臺中市 |' });
      expect(plain).not.toHaveProperty('variant');

      const parses = http.calls.filter(
        ({ request }) => params(request).get('prop') === 'text|revid',
      );
      expect(
        parses.map(({ request }) => [params(request).get('oldid'), params(request).get('variant')]),
      ).toEqual([
        [null, null],
        [null, 'zh-cn'],
        [String(REVISION), 'zh-cn'],
        [String(REVISION), null],
      ]);
    });

    it('outlines a zh-cn full read with converted headings matched to verified section_index values', async () => {
      const http = upstream();
      const result = await runToolContract(wikipediaGetArticle, {
        title: '臺灣',
        language: 'zh',
        variant: 'zh-cn',
      });
      const read = out(result);
      expect(read).toMatchObject({
        title: '臺灣',
        truncated: true,
        sections_suggested: true,
        url: TAIWAN_URL,
        revision_id: String(REVISION),
        variant: 'zh-cn',
      });
      // A TOC read without the variant keeps stored lines, which match no converted heading.
      expect(read.content).toMatch(/^- 名称由来 — \d+ bytes \(section_index: 1\)$/m);
      expect(read.content).toMatch(/^- 别称 — \d+ bytes \(section_index: 2\)$/m);
      expect(read.content).toMatch(/^- Introduction — \d+ bytes \(section_index: 0\)$/m);
      expect(result.structuredContent).not.toHaveProperty('notice');
      const rendered = contentText(result);
      expect(rendered).toContain('(section\\_index: 1)');
      expect(rendered).toMatch(/^\*\*Variant:\*\* zh-cn$/m);
      expect(sent(http.calls)).toEqual([
        'extracts variant=zh-cn',
        'siteinfo',
        'tocdata variant=zh-cn',
      ]);
    });

    it('names the converted section an alias targets, from a TOC lookup in the same variant', async () => {
      const http = upstream();
      const result = await runToolContract(wikipediaGetArticle, {
        title: ALIAS,
        language: 'zh',
        variant: 'zh-cn',
      });
      expect(result.structuredContent).toMatchObject({
        title: '臺灣',
        truncated: false,
        redirected_from: ALIAS,
        redirect_section: '地质水文',
        content: '台湾。\n\n== 地质水文 ==\n\n岛屿。',
        variant: 'zh-cn',
        notice:
          'The alias targets "地质水文". This remains a full-article read; use wikipedia_get_article with section_index: 6 to read that section.',
      });
      expect(contentText(result)).toContain('**Redirect section:** 地质水文');
      expect(sent(http.calls)).toEqual([
        'extracts variant=zh-cn',
        'siteinfo',
        'tocdata variant=zh-cn',
      ]);
    });
  });

  describe('a variant code passed as language', () => {
    beforeEach(() => {
      // The edition registry decides which codes are editions, so no base-URL override here.
      initWikipediaService({} as AppConfig, fakeStorage(), 'test');
      vi.spyOn(getWikipediaService(), 'fetchEditionIndex').mockResolvedValue({
        hosts: { en: 'https://en.wikipedia.org', zh: 'https://zh.wikipedia.org' },
        fetchedAt: '2026-11-27T00:00:00.000Z',
      });
    });

    it.each([
      {
        language: 'zh-cn',
        message:
          'Language edition "zh-cn" does not exist on Wikipedia: "zh-cn" is a script variant of the "zh" edition. Pass language: "zh" with variant: "zh-cn".',
        hint: 'Pass language: "zh" with variant: "zh-cn".',
        lookups: ['zh.wikipedia.org siteinfo'],
      },
      {
        // Not a variant of anything: no edition answers to "xx", so no variant list is read.
        language: 'xx-yy',
        message:
          'Language edition "xx-yy" does not exist on Wikipedia. Use a valid Wikipedia language code such as "fr", "de", or "ja".',
        hint: 'Use a valid BCP 47 language code such as "fr", "de", or "ja".',
        lookups: [],
      },
    ])(
      'rejects language $language as invalid_language before any read, on both surfaces',
      async ({ language, message, hint, lookups }) => {
        const http = createFetchMock([
          {
            match: (request) => params(request).get('meta') === 'siteinfo',
            respond: () => Response.json(ZH_SITEINFO),
          },
          { match: () => true, respond: () => new Response('read request', { status: 500 }) },
        ]);
        http.install();
        onTestFinished(() => http.restore());
        const result = await runToolContract(wikipediaGetArticle, { title: '臺灣', language });
        expect(result.structuredContent).toEqual({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            message,
            data: { language, reason: 'invalid_language', recovery: { hint } },
          },
        });
        expect(contentText(result)).toContain(message);
        expect(contentText(result)).toContain('invalid_language');
        expect(
          http.calls.map(
            ({ request }) => `${new URL(request.url).hostname} ${params(request).get('meta')}`,
          ),
        ).toEqual(lookups);
      },
    );
  });
});

describe('wikipediaGetArticle — titles that name no page through the real service (issue #87)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, fakeStorage(), 'test', 'https://en.wikipedia.org');
  });

  const MESSAGE =
    '"Special:Random" is not a valid Wikipedia page name. Special: and Media: titles, in any edition\'s spelling, name no page; a file\'s description page is in the File: namespace.';
  const RECOVERY =
    'Use wikipedia_search_articles to find the exact article title and pass it verbatim.';
  const text = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content.map((block) => block.text ?? '').join('');

  it.each([
    { read: 'a full read', input: { title: 'Special:Random' } },
    { read: 'a section read', input: { title: 'Special:Random', section_index: 1 } },
  ])(
    'refuses Special:Random on $read as invalid_title with the declared recovery',
    async ({ input }) => {
      // The live answers: `action=parse` refuses the namespace, `action=query` marks the entry special.
      const http = createFetchMock([
        {
          match: (request) => new URL(request.url).searchParams.get('action') === 'parse',
          respond: () =>
            Response.json({
              error: { code: 'pagecannotexist', info: "Namespace doesn't allow actual pages." },
            }),
        },
        {
          match: (request) => new URL(request.url).searchParams.get('action') === 'query',
          respond: () =>
            Response.json({
              query: { pages: [{ ns: -1, title: 'Special:Random', special: true }] },
            }),
        },
      ]);
      http.install();
      try {
        const result = await runToolContract(wikipediaGetArticle, input);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toEqual({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            message: MESSAGE,
            data: {
              title: 'Special:Random',
              reason: 'invalid_title',
              recovery: { hint: RECOVERY },
            },
          },
        });
        expect(text(result)).toBe(
          `Error: ${MESSAGE}\n\nRecovery: ${RECOVERY}\n\n(reason invalid_title)`,
        );
      } finally {
        http.restore();
      }
    },
  );
});

describe('wikipediaGetArticle — revision_id wiring (issue #100)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockWikipediaService();
  });

  it('forwards integer and string revision_id to getArticleFull and getArticleSection', async () => {
    const getArticleFullFn = vi.fn().mockResolvedValue({
      title: 'Great Seattle Fire',
      pageid: 787457,
      content: 'Historical 2004 text.',
      revisionId: '4467345',
      lastModified: undefined,
      url: 'https://en.wikipedia.org/wiki/Great_Seattle_Fire',
      disambiguation: false,
    });
    const getArticleSectionFn = vi.fn().mockResolvedValue({
      title: 'Great Seattle Fire',
      pageid: 787457,
      sectionTitle: 'Introduction',
      content: 'Historical lead with glue pot.',
      revisionId: '1361971405',
      url: 'https://en.wikipedia.org/wiki/Great_Seattle_Fire',
      disambiguation: undefined,
    });
    mockWikipediaService({
      getArticleFull: getArticleFullFn,
      getArticleSection: getArticleSectionFn,
    });

    const fullCtx = createMockContext({ errors: wikipediaGetArticle.errors });
    const full = await wikipediaGetArticle.handler(
      wikipediaGetArticle.input.parse({ title: 'Great Seattle Fire', revision_id: '4467345' }),
      fullCtx,
    );
    expect(getArticleFullFn).toHaveBeenCalledWith(
      'Great Seattle Fire',
      'en',
      fullCtx,
      undefined,
      4467345,
    );
    expect(full.revision_id).toBe('4467345');
    expect(full).not.toHaveProperty('last_modified');

    const sectionCtx = createMockContext({ errors: wikipediaGetArticle.errors });
    const section = await wikipediaGetArticle.handler(
      wikipediaGetArticle.input.parse({
        title: 'Great Seattle Fire',
        section_index: 0,
        revision_id: 1361971405,
      }),
      sectionCtx,
    );
    expect(getArticleSectionFn).toHaveBeenCalledWith(
      'Great Seattle Fire',
      0,
      'en',
      sectionCtx,
      undefined,
      undefined,
      1361971405,
    );
    expect(section.revision_id).toBe('1361971405');
  });

  it('rejects conflicting cursor + revision_id as invalid_cursor pre-fetch', async () => {
    const getArticleSectionFn = vi.fn();
    mockWikipediaService({ getArticleSection: getArticleSectionFn });
    const cursor = encodeCursor({
      kind: 'wikipedia_table_v1',
      title: 'Tables',
      language: 'en',
      sectionIndex: 1,
      tableIndex: 1,
      revisionId: 42,
      offset: 25,
      limit: 25,
    });
    const ctx = createMockContext({ errors: wikipediaGetArticle.errors });
    await expect(
      wikipediaGetArticle.handler(
        wikipediaGetArticle.input.parse({
          title: 'Tables',
          section_index: 1,
          table_index: 1,
          cursor,
          revision_id: 99,
        }),
        ctx,
      ),
    ).rejects.toMatchObject({ data: { reason: 'invalid_cursor' } });
    expect(getArticleSectionFn).not.toHaveBeenCalled();
  });
});

/** Live-captured TextExtracts HTML of `2024 Wimbledon Championships – Men's singles` (rev 1380368735). */
const WIMBLEDON_2024_EXTRACT = `<p class="mw-empty-elt">

</p>

<p>Defending champion Carlos Alcaraz defeated Novak Djokovic in a rematch of the previous year's final, 6–2, 6–2, 7–6<sup>(7–4)</sup> to win the gentlemen's singles tennis title at the 2024 Wimbledon Championships.
</p>

<h2 data-mw-anchor="Seeds" data-mw-wikitext="">Seeds</h2>
<p><i>Click on the seed number of a player to go to their draw section.</i></p>
<h2 data-mw-anchor="Draw" data-mw-wikitext="">Draw</h2>
<p><b>Key</b></p>
<h3 data-mw-anchor="Finals" data-mw-wikitext="">Finals</h3>
<h3 data-mw-anchor="Top_half" data-mw-wikitext="">Top half</h3>
<h4 data-mw-anchor="Section_1" data-mw-wikitext="">Section 1</h4>
<h4 data-mw-anchor="Section_2" data-mw-wikitext="">Section 2</h4>
<h4 data-mw-anchor="Section_3" data-mw-wikitext="">Section 3</h4>
<h4 data-mw-anchor="Section_4" data-mw-wikitext="">Section 4</h4>
<h3 data-mw-anchor="Bottom_half" data-mw-wikitext="">Bottom half</h3>
<h4 data-mw-anchor="Section_5" data-mw-wikitext="">Section 5</h4>
<h4 data-mw-anchor="Section_6" data-mw-wikitext="">Section 6</h4>
<h4 data-mw-anchor="Section_7" data-mw-wikitext="">Section 7</h4>
<h4 data-mw-anchor="Section_8" data-mw-wikitext="">Section 8</h4>
<h2 data-mw-anchor="Final_match_statistics" data-mw-wikitext="">Final match statistics</h2>
<p>Source:</p>
<h2 data-mw-anchor="Seeded_players" data-mw-wikitext="">Seeded players</h2>
<p>The following are the seeded players.</p>
<h3 data-mw-anchor="Withdrawn_players" data-mw-wikitext="">Withdrawn players</h3>
<p>The following players would have been seeded, but withdrew before the tournament began.</p>
<h2 data-mw-anchor="Other_entry_information" data-mw-wikitext="">Other entry information</h2>
<h3 data-mw-anchor="Wildcards" data-mw-wikitext="">Wildcards</h3>
<h3 data-mw-anchor="Protected_ranking" data-mw-wikitext="">Protected ranking</h3>
<h3 data-mw-anchor="Qualifiers" data-mw-wikitext="">Qualifiers</h3>
<h3 data-mw-anchor="Lucky_losers" data-mw-wikitext="">Lucky losers</h3>
<h3 data-mw-anchor="Withdrawals" data-mw-wikitext="">Withdrawals</h3>
<p>The entry list was released based on the ATP rankings.</p>
<h2 data-mw-anchor="References" data-mw-wikitext="">References</h2>
<h2 data-mw-anchor="External_links" data-mw-wikitext="">External links</h2>
<ul><li>Entry list</li><li>Draw</li></ul>`;

describe('wikipediaGetArticle — empty-section notice on current full reads (issue #119)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, fakeStorage(), 'test', 'https://en.wikipedia.org');
  });

  const actionIs = (action: string) => (request: Request) =>
    new URL(request.url).searchParams.get('action') === action;
  const trailer = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content.at(-1)?.text ?? '';

  function mockExtract(
    extract: string,
    opts: {
      title?: string;
      redirects?: Array<{ from: string; to: string; tofragment?: string }>;
      pageprops?: Record<string, string>;
      toc?: Response;
    } = {},
  ) {
    const http = createFetchMock([
      {
        match: actionIs('query'),
        respond: () =>
          Response.json({
            query: {
              ...(opts.redirects && { redirects: opts.redirects }),
              pages: [
                {
                  pageid: 76706983,
                  title: opts.title ?? 'Sample',
                  extract,
                  ...(opts.pageprops && { pageprops: opts.pageprops }),
                  revisions: [{ revid: 1380368735, timestamp: '2026-10-15T09:16:08Z' }],
                },
              ],
            },
          }),
      },
      {
        match: actionIs('parse'),
        respond: () => opts.toc ?? Response.json({ parse: { tocdata: { sections: [] } } }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());
    return http;
  }

  it('names all 14 empty leaf headings on 2024 Wimbledon Championships – Men’s singles and excludes the 3 empty parents', async () => {
    const http = mockExtract(WIMBLEDON_2024_EXTRACT, {
      title: "2024 Wimbledon Championships – Men's singles",
    });
    const result = await runToolContract(wikipediaGetArticle, {
      title: "2024 Wimbledon Championships – Men's singles",
    });
    const expectedNotice =
      '14 sections have no text in a full read, which omits tables, charts and reference lists (Finals, Section 1, Section 2, Section 3, Section 4, Section 5, Section 6, Section 7, Section 8, Wildcards, Protected ranking, Qualifiers, Lucky losers, References); read one by its section_index from wikipedia_get_sections, or list sources with wikipedia_get_references.';
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      truncated: false,
      notice: expectedNotice,
    });
    expect(readBackText(trailer(result))).toBe(expectedNotice);
    expect(http.calls).toHaveLength(1);
  });

  it('uses singular grammar when exactly 1 empty leaf heading exists (Great Seattle Fire shape)', async () => {
    mockExtract(
      '<p>The fire burned downtown Seattle in 1889.</p><h2>Aftermath</h2><p>Rebuilt in brick.</p><h2>References</h2><h2>External links</h2><ul><li>Archive</li></ul>',
      { title: 'Great Seattle Fire' },
    );
    const result = await runToolContract(wikipediaGetArticle, { title: 'Great Seattle Fire' });
    const expectedNotice =
      '1 section has no text in a full read, which omits tables, charts and reference lists (References); read it by its section_index from wikipedia_get_sections, or list sources with wikipedia_get_references.';
    expect(result.structuredContent).toMatchObject({
      truncated: false,
      notice: expectedNotice,
    });
    expect(readBackText(trailer(result))).toBe(expectedNotice);
  });

  it('preserves document order and duplicate empty-leaf names without synthetic suffixes (Doctor Who shape)', async () => {
    mockExtract(
      [
        '<p>Doctor Who is a British television programme.</p>',
        '<h2>Series overview</h2><p>Revived in 2005.</p>',
        '<h3>Regular seasons</h3>',
        '<h3>Specials</h3>',
        '<h3>Notes</h3>',
        '<h2>References</h2>',
        '<h3>Notes</h3>',
        '<h3>Citations</h3>',
      ].join(''),
      { title: 'List of Doctor Who episodes (2005–2025)' },
    );
    const result = await runToolContract(wikipediaGetArticle, {
      title: 'List of Doctor Who episodes (2005–2025)',
    });
    const expectedNotice =
      '5 sections have no text in a full read, which omits tables, charts and reference lists (Regular seasons, Specials, Notes, Notes, Citations); read one by its section_index from wikipedia_get_sections, or list sources with wikipedia_get_references.';
    expect(result.structuredContent).toMatchObject({ notice: expectedNotice });
    expect(readBackText(trailer(result))).toBe(expectedNotice);
  });

  it.each([
    {
      label: 'zero empty leaves (populated sections only)',
      extract: '<p>Lead.</p><h2>Alpha</h2><p>Body A.</p><h2>Beta</h2><p>Body B.</p>',
      expected: undefined,
    },
    {
      label: 'lead-only article with no headings',
      extract: '<p>Just a lead paragraph.</p>',
      expected: undefined,
    },
    {
      label: 'empty parent with populated child names neither',
      extract: '<p>Lead.</p><h2>Route to the final</h2><h3>Spain</h3><p>Won all matches.</p>',
      expected: undefined,
    },
    {
      label: 'parent with prose and empty child names only the child',
      extract: '<p>Lead.</p><h2>Series overview</h2><p>Prose.</p><h3>Regular seasons</h3>',
      expected:
        '1 section has no text in a full read, which omits tables, charts and reference lists (Regular seasons); read it by its section_index from wikipedia_get_sections, or list sources with wikipedia_get_references.',
    },
    {
      label: 'skipped heading levels (h2 -> h4) exclude the empty h2 parent when h4 is empty',
      extract: '<p>Lead.</p><h2>Empty L2</h2><h4>Empty L4</h4><h2>Next</h2><p>Body.</p>',
      expected:
        '1 section has no text in a full read, which omits tables, charts and reference lists (Empty L4); read it by its section_index from wikipedia_get_sections, or list sources with wikipedia_get_references.',
    },
    {
      label: 'skipped heading levels (h2 -> h4) exclude both when h4 is populated',
      extract: '<p>Lead.</p><h2>Empty L2</h2><h4>Populated L4</h4><p>Text.</p>',
      expected: undefined,
    },
    {
      label: 'deep empty chain (h2 -> h3 -> h4 -> h5 -> h6) names only the h6 leaf',
      extract: '<h2>L2</h2><h3>L3</h3><h4>L4</h4><h5>L5</h5><h6>L6 Leaf</h6>',
      expected:
        '1 section has no text in a full read, which omits tables, charts and reference lists (L6 Leaf); read it by its section_index from wikipedia_get_sections, or list sources with wikipedia_get_references.',
    },
    {
      label: 'empty final heading is named',
      extract: '<p>Lead.</p><h2>Body</h2><p>Text.</p><h2>Trailing</h2>',
      expected:
        '1 section has no text in a full read, which omits tables, charts and reference lists (Trailing); read it by its section_index from wikipedia_get_sections, or list sources with wikipedia_get_references.',
    },
    {
      label: 'real empty h2 Introduction is named, while synthetic lead is never named',
      extract: '<p>Lead text.</p><h2>Introduction</h2><h2>Next</h2><p>Body.</p>',
      expected:
        '1 section has no text in a full read, which omits tables, charts and reference lists (Introduction); read it by its section_index from wikipedia_get_sections, or list sources with wikipedia_get_references.',
    },
  ])('leaf detection boundary — $label', async ({ extract, expected }) => {
    mockExtract(extract);
    const result = await runToolContract(wikipediaGetArticle, { title: 'Sample' });
    expect(result.isError).toBeFalsy();
    if (expected === undefined) {
      expect(result.structuredContent).not.toHaveProperty('notice');
    } else {
      expect(result.structuredContent).toMatchObject({ notice: expected });
      expect(readBackText(trailer(result))).toBe(expected);
    }
  });

  it('omits empty-section notice on outlined reads, section reads, and historical reads', async () => {
    // 1. Outlined read with empty leaf headings
    mockExtract(`<p>${'Lead '.repeat(20000)}</p><h2>Notes</h2><h2>Sources</h2>`);
    const outlined = await runToolContract(wikipediaGetArticle, { title: 'Sample' });
    expect(outlined.structuredContent).toMatchObject({ truncated: true });
    expect(outlined.structuredContent).not.toHaveProperty('notice');

    // 2. Section read returning a bare empty heading
    const sectionHttp = createFetchMock([
      {
        match: (request) => new URL(request.url).searchParams.get('action') === 'parse',
        respond: () =>
          Response.json({
            parse: { title: 'Sample', pageid: 1, revid: 42, text: '<h3>Finals</h3>' },
          }),
      },
      {
        match: (request) => new URL(request.url).searchParams.get('action') === 'query',
        respond: () => Response.json({ query: { pages: [{ pageid: 1, title: 'Sample' }] } }),
      },
    ]);
    sectionHttp.install();
    onTestFinished(() => sectionHttp.restore());
    const section = await runToolContract(wikipediaGetArticle, {
      title: 'Sample',
      section_index: 3,
    });
    expect(section.isError).toBeFalsy();
    expect(section.structuredContent).not.toHaveProperty('notice');

    // 3. Historical full read (within budget) with empty leaf headings
    const histHttp = createFetchMock([
      {
        match: actionIs('parse'),
        respond: () =>
          Response.json({
            parse: {
              title: 'Sample',
              pageid: 1,
              revid: 42,
              text: '<p>Historical.</p><h2>Notes</h2><h2>References</h2>',
              tocdata: { sections: [] },
              properties: {},
            },
          }),
      },
    ]);
    histHttp.install();
    onTestFinished(() => histHttp.restore());
    const hist = await runToolContract(wikipediaGetArticle, { title: 'Sample', revision_id: 42 });
    expect(hist.isError).toBeFalsy();
    expect(hist.structuredContent).not.toHaveProperty('notice');
  });

  it('joins empty-section notice with disambiguation, TOC-unavailable, and redirect notices, and round-trips markdown-active headings through quotedNotice', async () => {
    mockExtract(
      '<p>Lead.</p><h2>*Stats* &amp; _Notes_</h2><h2>[1](x) &lt;b&gt;Refs&lt;/b&gt;</h2><h2>`Code`</h2>',
      {
        title: 'Target',
        pageprops: { disambiguation: '' },
        redirects: [{ from: 'Alias', to: 'Target', tofragment: 'Missing' }],
        toc: new Response('Service Unavailable', { status: 503 }),
      },
    );
    const result = await runToolContract(wikipediaGetArticle, { title: 'Alias' });
    expect(result.isError).toBeFalsy();
    const expectedEmpty =
      '3 sections have no text in a full read, which omits tables, charts and reference lists (*Stats* & _Notes_, [1](x) <b>Refs</b>, `Code`); read one by its section_index from wikipedia_get_sections, or list sources with wikipedia_get_references.';
    const out = result.structuredContent as { notice?: string };
    expect(out.notice).toContain('This is a disambiguation page:');
    expect(out.notice).toContain('optional table of contents lookup was unavailable');
    expect(out.notice).toContain('The alias targets "Missing".');
    expect(out.notice).toContain(expectedEmpty);
    // Raw in structuredContent, escaped and CommonMark round-trip identical in content[].
    expect(trailer(result)).toContain('\\*Stats\\*');
    expect(trailer(result)).toContain('\\_Notes\\_');
    expect(trailer(result)).toContain('\\[1\\](x)');
    expect(trailer(result)).toContain('\\<b>Refs\\</b>');
    expect(trailer(result)).toContain('\\`Code\\`');
    expect(readBackText(trailer(result))).toBe(out.notice);
  });
});

describe('wikipediaGetArticle — full_text budget bypass (issue #120)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    initWikipediaService({} as AppConfig, fakeStorage(), 'test', 'https://en.wikipedia.org');
  });

  const actionIs = (action: string) => (request: Request) =>
    new URL(request.url).searchParams.get('action') === action;
  const contentText = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content.map((block) => block.text ?? '').join('\n');
  const trailer = (result: { content: Array<{ type: string; text?: string }> }) =>
    result.content.at(-1)?.text ?? '';

  const BIG_EXTRACT = `<p>${'World War II was a global conflict. '.repeat(2_500)}</p><h2>Course of the war</h2><p>Major theaters.</p><h2>Notes</h2><h2>Sources</h2>`;

  it('still outlines over-budget reads when full_text is omitted or false, and names full_text: true in the outline notice', async () => {
    for (const extra of [{}, { full_text: false }]) {
      const http = createFetchMock([
        {
          match: actionIs('query'),
          respond: () =>
            Response.json({
              query: {
                pages: [
                  {
                    pageid: 32927,
                    title: 'World War II',
                    extract: BIG_EXTRACT,
                    revisions: [{ revid: 1392914230, timestamp: '2026-12-21T00:00:00Z' }],
                  },
                ],
              },
            }),
        },
        {
          match: actionIs('parse'),
          respond: () =>
            Response.json({
              parse: {
                title: 'World War II',
                tocdata: { sections: [{ line: 'Course of the war', index: '1' }] },
              },
            }),
        },
      ]);
      http.install();
      onTestFinished(() => http.restore());

      const result = await runToolContract(wikipediaGetArticle, {
        title: 'World War II',
        ...extra,
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        truncated: true,
        sections_suggested: true,
        content: expect.stringContaining('full_text: true'),
      });
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(contentText(result)).toContain('full\\_text: true');
      expect(http.calls).toHaveLength(2);
    }
  });

  it('returns full rendered text on both surfaces in 1 upstream request and emits #119 empty-section notice when full_text is true', async () => {
    const http = createFetchMock([
      {
        match: actionIs('query'),
        respond: () =>
          Response.json({
            query: {
              pages: [
                {
                  pageid: 32927,
                  title: 'World War II',
                  fullurl: 'https://en.wikipedia.org/wiki/World_War_II',
                  extract: BIG_EXTRACT,
                  revisions: [{ revid: 1392914230, timestamp: '2026-12-21T00:00:00Z' }],
                },
              ],
            },
          }),
      },
      {
        match: actionIs('parse'),
        respond: () => new Response('unexpected TOC request', { status: 500 }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await runToolContract(wikipediaGetArticle, {
      title: 'World War II',
      full_text: true,
    });
    const expectedNotice =
      '2 sections have no text in a full read, which omits tables, charts and reference lists (Notes, Sources); read one by its section_index from wikipedia_get_sections, or list sources with wikipedia_get_references.';
    expect(result.isError).toBeFalsy();
    const out = result.structuredContent as {
      truncated: boolean;
      original_length?: number;
      sections_suggested?: boolean;
      content: string;
      notice?: string;
    };
    expect(out.truncated).toBe(false);
    expect(out.original_length).toBeUndefined();
    expect(out.sections_suggested).toBeUndefined();
    expect(out.content).toContain('== Course of the war ==\n\nMajor theaters.');
    expect(out.notice).toBe(expectedNotice);
    expect(contentText(result)).toContain('== Course of the war ==');
    expect(readBackText(trailer(result))).toBe(expectedNotice);
    // 1 upstream request only — no getArticleToc call.
    expect(http.calls).toHaveLength(1);
    expect(new URL(http.calls[0]!.request.url).searchParams.get('action')).toBe('query');
  });

  it('treats full_text: true as a no-op on section reads and table reads, while keeping invalid_table pre-fetch rejection without section_index', async () => {
    const http = createFetchMock([
      {
        match: actionIs('parse'),
        respond: () =>
          Response.json({
            parse: {
              title: 'Sample',
              pageid: 1,
              revid: 42,
              text: '<h2>Data</h2><table class="wikitable"><tr><th>Col</th></tr><tr><td>Val</td></tr></table>',
            },
          }),
      },
      {
        match: actionIs('query'),
        respond: () => Response.json({ query: { pages: [{ pageid: 1, title: 'Sample' }] } }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    // table_index / cursor / limit without section_index still fail invalid_table with 0 upstream requests
    for (const invalid of [
      { title: 'Sample', full_text: true, table_index: 1 },
      { title: 'Sample', full_text: true, limit: 10 },
      { title: 'Sample', full_text: true, cursor: 'abc' },
    ]) {
      const err = await runToolContract(wikipediaGetArticle, invalid);
      expect(err.isError).toBe(true);
      expect(err.structuredContent).toMatchObject({
        error: { data: { reason: 'invalid_table' } },
      });
    }
    expect(http.calls).toHaveLength(0);

    // section_index + full_text: true succeeds as a normal section read
    const section = await runToolContract(wikipediaGetArticle, {
      title: 'Sample',
      section_index: 1,
      full_text: true,
    });
    expect(section.isError).toBeFalsy();
    expect(section.structuredContent).toMatchObject({
      content_type: 'section',
      truncated: false,
      section_title: 'Data',
    });

    // section_index + table_index + full_text: true succeeds as a normal table read
    const table = await runToolContract(wikipediaGetArticle, {
      title: 'Sample',
      section_index: 1,
      table_index: 1,
      limit: 5,
      full_text: true,
    });
    expect(table.isError).toBeFalsy();
    expect(table.structuredContent).toMatchObject({
      content_type: 'section',
      truncated: false,
      table_index: 1,
      table_rows: 2,
    });
  });

  it('preserves language and variant on an over-budget full_text: true read without fetching tocdata', async () => {
    const http = createFetchMock([
      {
        match: (request) => new URL(request.url).searchParams.get('meta') === 'siteinfo',
        respond: () =>
          Response.json({
            query: { general: { variants: ZH_VARIANTS.map((code) => ({ code })) } },
          }),
      },
      {
        match: actionIs('query'),
        respond: () =>
          Response.json({
            query: {
              pages: [
                {
                  pageid: 690,
                  title: '臺灣',
                  extract: `<p>${'福尔摩沙。'.repeat(20_000)}</p><h2>名称由来</h2><p>台湾。</p>`,
                  revisions: [{ revid: 95743377, timestamp: '2026-11-27T00:00:00Z' }],
                },
              ],
            },
          }),
      },
      {
        match: actionIs('parse'),
        respond: () => new Response('unexpected tocdata request', { status: 500 }),
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const result = await runToolContract(wikipediaGetArticle, {
      title: '臺灣',
      language: 'zh',
      variant: 'zh-cn',
      full_text: true,
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      title: '臺灣',
      language: 'zh',
      variant: 'zh-cn',
      truncated: false,
      content: expect.stringContaining('== 名称由来 ==\n\n台湾。'),
    });
    expect(result.structuredContent).not.toHaveProperty('original_length');
    expect(result.structuredContent).not.toHaveProperty('sections_suggested');
    expect(contentText(result)).toContain('**Variant:** zh-cn');
    expect(http.calls).toHaveLength(2);
    expect(
      http.calls.map((c) => new URL(c.request.url).searchParams.get('variant') ?? 'siteinfo'),
    ).toEqual(['siteinfo', 'zh-cn']);
  });

  it('rejects non-boolean full_text at schema parse time and documents full_text in tool description', () => {
    expect(
      wikipediaGetArticle.input.safeParse({ title: 'World War II', full_text: 'yes' }).success,
    ).toBe(false);
    expect(wikipediaGetArticle.input.shape.full_text.description).toContain('section_index');
  });
});
