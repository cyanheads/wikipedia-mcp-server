/**
 * @fileoverview wikipedia_get_article tool — fetch article content as clean plain text.
 * @module mcp-server/tools/definitions/wikipedia-get-article.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { markdownLink, outlineOnOverflow } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import {
  escapeMarkdown,
  escapeMarkdownOutsideBlocks,
  quotedNotice,
  urlLink,
} from '@/mcp-server/tools/utils/escape-markdown.js';
import { readLanguageInput } from '@/mcp-server/tools/utils/language-input.js';
import {
  formatPendingReviewLines,
  pendingReviewOutput,
  revisionIdInputField,
  revisionUrlOutput,
  toPendingReviewOutput,
} from '@/mcp-server/tools/utils/revision-id.js';
import {
  checkVariant,
  unknownEditionFailure,
  variantInput,
  variantOutput,
} from '@/mcp-server/tools/utils/script-variant.js';
import { resolveTitleUrl } from '@/mcp-server/tools/utils/title-url.js';
import { CONTENT_WARNING_TYPES } from '@/services/wikipedia/content-warnings.js';
import {
  articleTableRead,
  getWikipediaService,
  isBlankTitle,
  isInvalidTitle,
  isMalformedLanguage,
  LEAD_SECTION_TITLE,
  matchedTitleNotice,
  PAGE_DEFAULT_LIMIT,
  PAGE_MAX_LIMIT,
  redirectInfo,
  splitArticleIntoSections,
  tocLineToPlainText,
  tocSectionIndex,
} from '@/services/wikipedia/wikipedia-service.js';

/** The notice every read of a disambiguation page carries, full or section. */
const DISAMBIGUATION_NOTICE =
  'This is a disambiguation page: it lists the articles the title can refer to rather than covering one topic. Use wikipedia_search_articles to find the intended article, or pass a candidate title the page lists to wikipedia_get_article.';

/** JSON string quoting escapes literal quotes and backslashes inside the CirrusSearch phrase. */
function categoryNotice(name: string): string {
  const query = `incategory:${JSON.stringify(name)}`;
  return `This read covers the category description and omits member lists. Use wikipedia_search_articles in the same edition with ${query} for direct articles or Category: ${query} for direct subcategories. These searches use the current index and may require paging with nextOffset.`;
}

export const wikipediaGetArticle = tool('wikipedia_get_article', {
  title: 'Get Wikipedia Article',
  description:
    'Fetch article content as clean plain text. Without section_index: returns the full article with == Section == markers preserved for structure — or, when the article exceeds the size budget and full_text is false, a compact section outline (truncated: true) that points to wikipedia_get_sections plus a section_index read or full_text: true instead of the full text. Pass full_text: true on a full read (current or historical) to lift the outline budget and return the full rendered text in one call. With section_index (from wikipedia_get_sections): returns that section and every subsection nested under it, each heading above its own body. section_index 0 is the lead section, the text above the first heading, which is the full prose wikipedia_get_summary returns only a truncated fragment of. Pass optional revision_id (from wikipedia_get_revisions or a prior read) to read a historical revision instead of the current one — supported for full articles, sections, and tables; historical reads omit last_modified. Section-targeted reads are faster and smaller when only part of the article is needed. Both full and section reads share the same HTML renderer: they keep superscripts and subscripts apart from the text beside them (10²³, H₂O), render each formula as linear text (e^(iπ) + 1 = 0), or as TeX on a wiki that still serves it, with a display formula on a line of its own, render code samples as fenced blocks with their indentation intact, render list items as "- " or numbered "N." lines indented two spaces per nesting level (capped at 16 levels), render wikitables as pipe-delimited rows (header row first), and render infoboxes as "label: value" lines. An outer wikitable or infobox too large to include leaves "[table omitted: N rows (table T)]" on a section read or "[table omitted: N rows — call with section_index to read]" on a full read. Pass table_index: T with section_index to read only that table, limit whole rows per page; each page repeats the section parse, so read a whole table in as few pages as it allows by passing a limit up to table_rows (at most 500 per page). Follow next_cursor as cursor with the same inputs to continue at the pinned revision; the caption opens the first page, and every later page of a wikitable repeats its header row and delimiter. Non-furniture unclassed tables (such as match boxes, tournament draws, and census tables) also render inline as pipe rows, and outer unclassed tables holding nested tables are read through as layout; neither receives a table_index or omission marker, leaving outer wikitable/infobox table_index values unchanged. Small inline icons (<= 30px with alt text) render as bare alt when alone in a cell or line (e.g. Yes/No, chess pieces) and as (alt) beside other text (e.g. winner ticks, cards, flags), while headings and code blocks omit icons. Visible Module:Chart, EasyTimeline, and Extension:Chart graphics are marked as "[chart omitted]" across section and full reads. Phylogenetic clade trees render as fenced, indented branches, with unnamed forks preserved; unparseable trees leave "[table omitted: unparseable clade]". Ancestry charts (Ahnentafel) render once per numbered ancestor in ascending numeric order, and family tree charts list each box once in document order under "[tree chart: connecting lines omitted]". Clade trees, ancestry charts, and tree charts have no table_index or omission marker. Tables used only for layout, such as multi-column lists, keep their content as ordinary text. Reference lists are omitted; call wikipedia_get_references for sources. Page furniture is omitted from content as well — navboxes, sidebars, barboxes, maintenance banners, sister-project and library-resource boxes, portal bars, and spoken-article notices — while a hatnote naming a related article is kept. Recognized English Wikipedia content-warning banners (ambox-speedy, ambox-delete, ambox-content, ambox-move) are reported separately in the optional warnings array across full, outline, section, and table reads (omitted when none match); absence does not mean the text is verified, non-English banner classes are not parsed, and callers reading a section should also read section_index: 0 for article-level warnings. On FlaggedRevs editions (such as de, ru, pl, and protected en pages), current reads (full, outline, section, and table) also return optional pending_review (since, reviewed_revision_id, reviewed_revision_url) when the returned revision includes unreviewed edits newer than the latest reviewed revision; pass pending_review.reviewed_revision_id as revision_id to read the reviewed text. Cite the reported revision_id with revision_url when available. The canonical url opens the current page. A current full read also returns the revision timestamp when available. Redirect pages are followed automatically, and the citation fields name the target article. If no exact title matches, falls back once to Wikipedia\'s near-match title lookup (ignoring letter-case, hyphen, and diacritic differences) and reports the match in notice.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    title: z
      .string()
      .describe(
        'Article title (e.g. "Python (programming language)") or a Wikipedia article URL (/wiki/<title>, /<variant>/<title>, or /w/index.php?title=<title>). A trailing #fragment is accepted and ignored; the characters < > [ ] { } and | cannot appear in a Wikipedia page name. Special: and Media: titles, and interwiki links such as "wikt:cat", name no page.',
      ),
    section_index: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Section index from wikipedia_get_sections. 0 reads the lead section (Introduction) — the text above the first heading. Omit for the full article. Providing this returns the targeted section plus every subsection nested under it, as plain text.',
      ),
    full_text: z
      .boolean()
      .default(false)
      .describe(
        'Return the full rendered article text even when it exceeds the outline size budget (default false, which outlines long articles). Lifts only the outline budget on full-article reads — oversized outer tables are still omitted with a pointer to section_index, and reference lists stay on wikipedia_get_references. Has no effect when section_index is set.',
      ),
    table_index: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        '1-based outer wikitable or infobox ordinal in the section. Requires section_index. Returns only that table in complete row pages; nested cell tables have no ordinal.',
      ),
    cursor: z
      .string()
      .optional()
      .describe(
        "Opaque next_cursor from the previous table page. It preserves the revision, original redirect, and any pending_review snapshot. Keep title, language, section_index and table_index unchanged. If supplied, revision_id must match the cursor's revision. Pass variant on every page it should convert. Empty means the first page.",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        `Rows per page of a table read (default ${PAGE_DEFAULT_LIMIT}), counted from row_offset; the header row is row 0 of the first page. Requires table_index. Positive integers above ${PAGE_MAX_LIMIT} are clamped with a notice. Each call's limit sizes its own page, so it may change between pages.`,
      ),
    revision_id: revisionIdInputField,
    language: readLanguageInput,
    variant: variantInput,
  }),
  output: z.object({
    table_index: z.number().optional().describe('Selected table ordinal, for table reads only.'),
    table_count: z
      .number()
      .optional()
      .describe('Available outer data tables in the pinned section.'),
    table_rows: z
      .number()
      .optional()
      .describe(
        'Total nonempty rendered rows, including the first visible wikitable row as its header.',
      ),
    row_offset: z
      .number()
      .optional()
      .describe('Number of nonempty rendered rows before this page.'),
    rows_returned: z
      .number()
      .optional()
      .describe(
        'Complete rows this page counts toward limit; the header row a continuation page repeats is not one of them.',
      ),
    table_continued: z
      .boolean()
      .optional()
      .describe(
        'True on pages after the first, which carry no caption; a wikitable continuation page repeats the header row and delimiter above its rows.',
      ),
    next_cursor: z
      .string()
      .optional()
      .describe(
        'Pass unchanged as cursor with the same table request to read the pinned revision. Absent on the final page.',
      ),
    redirected_from: z
      .string()
      .optional()
      .describe('Original alias followed to the resolved article.'),
    redirect_section: z
      .string()
      .optional()
      .describe(
        'Redirect target fragment, or its normalized heading when verified. Explicit section_index still controls the read.',
      ),
    title: z.string().describe('Resolved article title.'),
    pageid: z
      .number()
      .optional()
      .describe('Wikipedia page ID. Absent on API parse responses that omit it.'),
    content: z
      .string()
      .describe(
        'Plain-text article content. Literal ~~…~~ marks struck-out text. Both full articles and section reads carry == Section == markers above the text each one heads, code samples as ``` fenced blocks, list items as "- " or "N." lines indented two spaces per nesting level, data and non-furniture unclassed tables as | cell | cell | rows with a | --- | row under the header, infoboxes as "label: value" lines, small inline icons (<= 30px) as bare alt when alone in a cell/line or (alt) beside other text, visible Module:Chart/EasyTimeline/Extension:Chart graphics as "[chart omitted]", ancestry charts (Ahnentafel) once per numbered ancestor in ascending numeric order, family tree charts under "[tree chart: connecting lines omitted]", and superscripts and subscripts as Unicode characters (10²³, H₂O), or as ^x / ^(…) and _x / _(…) where a character has none. Formulas read as linear text in that notation (TeX on a wiki that still serves it), with a/b for a fraction (set apart by a space from what it multiplies: 1/2 (a + b)), √(…) for a root, and parentheses grouping a numerator, denominator, or script of more than one part (x = (−b ± √(b² − 4ac))/(2a)); a display formula stands on a line of its own, as does each row of a displayed system of equations, and an inline formula stays in its sentence. When truncated is true, this instead carries a section outline (heading names and byte sizes) plus pointers to section_index and full_text: true.',
      ),
    external_links: z
      .array(
        z
          .object({
            text: z.string().describe('Visible link label as plain text.'),
            url: z
              .string()
              .describe('Link destination, with https: added to protocol-relative URLs.'),
          })
          .describe('One distinct label and destination pair.'),
      )
      .optional()
      .describe(
        'External links in the returned text, in document order. Excludes footnotes, edit controls, GeoHack coordinates and omitted rows. Absent on outlines and when no links remain.',
      ),
    section_title: z
      .string()
      .optional()
      .describe(
        'Section title when section_index was provided — "Introduction" for the lead, which has no heading of its own. Absent for full-article reads.',
      ),
    content_type: z.string().describe('Content type: "full_article" or "section".'),
    page_type: z
      .literal('disambiguation')
      .optional()
      .describe(
        'Present only on a disambiguation page — one that lists the articles a title can refer to — and then "disambiguation", the value wikipedia_get_summary reports for it.',
      ),
    truncated: z
      .boolean()
      .describe(
        'True when a full-article read exceeded the size budget (with full_text false) and content is a section outline instead of the full text. Always false for section reads, full_text: true reads, and full articles within budget.',
      ),
    original_length: z
      .number()
      .optional()
      .describe(
        'Character length of the full article text before outlining. Present only when truncated is true.',
      ),
    sections_suggested: z
      .boolean()
      .optional()
      .describe(
        'True when content is an outline — use its verified section_index values with wikipedia_get_article, or call wikipedia_get_sections for unindexed entries. Present only when truncated is true.',
      ),
    url: z
      .string()
      .optional()
      .describe(
        'Canonical desktop URL of the article (e.g. "https://en.wikipedia.org/wiki/Eiffel_Tower"), for citing the page rather than composing a URL from the title.',
      ),
    revision_id: z
      .string()
      .optional()
      .describe('ID of the revision the content was read from. Cite it with revision_url.'),
    revision_url: revisionUrlOutput,
    last_modified: z
      .string()
      .optional()
      .describe(
        'ISO 8601 timestamp of that revision, for dating the content. Current full-article reads only (omitted if the optional revision-metadata lookup is unavailable); historical and section reads carry none.',
      ),
    pending_review: pendingReviewOutput,
    language: z.string().describe('Language edition queried.'),
    variant: variantOutput,
    warnings: z
      .array(
        z
          .object({
            type: z.enum(CONTENT_WARNING_TYPES).describe('Wikimedia message-box severity class.'),
            text: z
              .string()
              .describe('Main warning message from the banner, with editor boilerplate removed.'),
            date: z
              .string()
              .optional()
              .describe('Date tag from the banner when present (e.g. "July 2025").'),
            section: z
              .string()
              .optional()
              .describe(
                'Plain-text heading the banner sits under; absent for article-level banners above the first heading.',
              ),
          })
          .describe('One recognized English Wikipedia content-warning banner.'),
      )
      .optional()
      .describe(
        'English Wikipedia content-warning banners found in the parsed HTML. Omitted when none are recognized; absence does not mean the text is verified, and non-English banner classes are not parsed. Read section_index: 0 for article-level warnings when reading another section.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Near-match title resolution (naming requested and matched titles), disambiguation-page guidance, direct member searches for confirmed category pages, redirect guidance, disclosure that an optional lookup (TOC verification, the disambiguation check) was unavailable, or that a table read clamped limit.',
      ),
  },
  enrichmentTrailer: {
    // Near-match notices quote caller and matched titles, and redirect guidance quotes the target section.
    notice: { render: quotedNotice },
  },

  errors: [
    {
      reason: 'invalid_table',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A table selector is unavailable, or section_index/table_index is missing for a table read, a cursor, or a limit.',
      recovery: 'Provide section_index and a table_index within the available table count.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A table cursor is malformed, mismatched (including conflicting with revision_id), or points past the pinned table.',
      recovery:
        'Pass the previous next_cursor unchanged with the same title, language, section_index, table_index, and revision_id (if passed), or omit cursor to restart.',
      thrownBy: 'service',
    },
    {
      reason: 'revision_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The requested revision_id or cursor-pinned table revision no longer exists, is hidden, or cannot be read or verified.',
      recovery:
        'Retry if the failure was transient; if the revision no longer exists or is hidden, omit cursor and revision_id to read the current revision, or omit cursor and pick another revision_id from wikipedia_get_revisions.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_revision_id',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The revision_id or URL ?oldid= parameter is not a positive safe integer, or revision_id conflicts with ?oldid= in the URL.',
      recovery:
        'Pass a positive integer revision_id from wikipedia_get_revisions or a prior read, or omit revision_id for the current revision.',
      thrownBy: 'service',
    },
    {
      reason: 'revision_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The requested revision_id belongs to a different Wikipedia article than title.',
      recovery:
        'Call wikipedia_get_revisions for this article to find valid revision_id values, or omit revision_id to read the current revision.',
      thrownBy: 'service',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No Wikipedia article exists for the given title.',
      recovery:
        'Use wikipedia_search_articles to discover the correct article title and try again.',
    },
    {
      reason: 'invalid_title',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The title can name no page: it contains characters MediaWiki forbids in a page name, is a Special: or Media: title in any edition\'s spelling, is an interwiki link such as "wikt:cat", or is a malformed or unsupported Wikipedia URL (non-edition/non-Wikipedia host, userinfo, non-default port, missing title, or Special:Permalink).',
      recovery:
        'Use wikipedia_search_articles to find the exact article title and pass it verbatim.',
    },
    {
      reason: 'invalid_section',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The section_index is out of range for this article.',
      recovery: 'Call wikipedia_get_sections first to obtain valid section_index values.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_language',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The language is not a valid BCP 47 code, names a Wikipedia edition that does not exist, or conflicts with the edition in a Wikipedia article URL.',
      recovery: 'Use a valid BCP 47 language code such as "fr", "de", or "ja".',
    },
    {
      reason: 'invalid_variant',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The variant is not one the language edition converts to, the edition has no script variants, or variant conflicts with a variant-path Wikipedia URL.',
      recovery: 'Pass a variant code the error lists, or omit variant to read the text as stored.',
    },
  ],

  async handler(input, ctx) {
    const svc = getWikipediaService();
    const resolved = await resolveTitleUrl(
      svc,
      {
        title: input.title,
        language: input.language,
        supportsVariant: true,
        variant: input.variant,
        supportsRevisionId: true,
        revisionId: input.revision_id,
      },
      ctx,
    );
    if (!resolved.ok) {
      if (resolved.reason === 'invalid_title') {
        throw ctx.fail('invalid_title', resolved.message, resolved.data);
      }
      if (resolved.reason === 'invalid_language') {
        throw ctx.fail('invalid_language', resolved.message, resolved.data);
      }
      throw ctx.fail('invalid_variant', resolved.message, resolved.data);
    }
    const { title, language, urlVariant, revisionId } = resolved;
    const tableRead = articleTableRead(
      title,
      language,
      input.section_index,
      input.table_index,
      input.cursor,
      input.limit,
      ctx,
      revisionId,
    );

    // Validate language code eagerly so the contract reason appears in data.reason.
    if (isMalformedLanguage(language)) {
      throw ctx.fail(
        'invalid_language',
        `Invalid language code "${language}". Use a BCP 47 language code such as "fr", "de", or "ja".`,
        { language },
      );
    }

    // Reject a code that names no Wikipedia edition, checked against the live sitematrix registry
    // (skipped when a single-instance base-URL override is set — that host may serve any editions).
    if (await svc.isUnknownEdition(language, ctx)) {
      const failure = await unknownEditionFailure(svc, language, ctx);
      throw ctx.fail('invalid_language', failure.message, failure.data);
    }

    // Reject a blank/whitespace-only title before any fetch — once, ahead of the section/full
    // branch, so both paths get a consistent typed error instead of a leaked upstream one.
    if (isBlankTitle(title)) {
      throw ctx.fail(
        'not_found',
        'Article title must not be blank. Provide a title, or use wikipedia_search_articles to find one.',
        {
          recovery: {
            hint: 'Provide a non-empty article title, or use wikipedia_search_articles to discover one.',
          },
        },
      );
    }

    // Reject a title MediaWiki cannot name a page with, before any fetch — `Cat|Dog` otherwise
    // returns the `Cat` article, and `A<B` an "exists but has no readable content" claim.
    if (isInvalidTitle(title)) {
      throw ctx.fail(
        'invalid_title',
        `Article title "${title}" is not a valid Wikipedia page name. The characters < > [ ] { } and | are not allowed in a title, nor are percent escapes (%41), three or more tildes, or relative paths; a trailing #fragment is fine.`,
        { title },
      );
    }

    // Last of the checks and before any read: every read below converts by this one variant, the
    // handler's own table-of-contents lookup included. A cursor carries none of its own.
    let variant = urlVariant;
    if (!variant) {
      const check = await checkVariant(svc, language, input.variant, ctx);
      if (!check.ok) throw ctx.fail('invalid_variant', check.message, check.data);
      variant = check.variant;
    }

    // Bounds on section_index live on the schema, so they advertise themselves in inputSchema and
    // a negative or fractional value is rejected before the handler runs. Index 0 is the lead,
    // which the parser renders like any other section.
    if (input.section_index != null) {
      // Section-targeted path: the section plus its subsections, rendered to plain text.
      ctx.log.info('Fetching article section', {
        title,
        sectionIndex: input.section_index,
        language,
        variant,
        ...(revisionId !== undefined && { revisionId }),
      });
      let result: Awaited<ReturnType<typeof svc.getArticleSection>>;
      try {
        result = await svc.getArticleSection(
          title,
          input.section_index,
          language,
          ctx,
          tableRead,
          variant,
          revisionId,
        );
      } catch (err) {
        if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
          throw ctx.fail('not_found', err.message, {
            title,
            language,
            recovery: { hint: 'Use wikipedia_search_articles to find the correct article title.' },
          });
        }
        throw err;
      }
      ctx.log.info('Section fetched', {
        title: result.title,
        sectionTitle: result.sectionTitle,
        contentLength: result.content.length,
      });
      // `notice` is last-wins, so every condition that has something to say contributes a segment.
      const notices: string[] = [];
      if (result.matchedTitle) notices.push(matchedTitleNotice(title, result.matchedTitle));
      if (result.categoryName) notices.push(categoryNotice(result.categoryName));
      if (result.disambiguation) notices.push(DISAMBIGUATION_NOTICE);
      else if (result.disambiguation === undefined) {
        const pinned = revisionId ?? tableRead?.continuation?.revisionId;
        notices.push(
          pinned === undefined
            ? 'Whether this page is a disambiguation page could not be checked because the optional page-property lookup was unavailable. Call wikipedia_get_summary to check its page_type.'
            : `Whether this page is a disambiguation page could not be checked because the optional page-property lookup was unavailable. Call wikipedia_get_sections with revision_id ${pinned} to check its page_type.`,
        );
      }
      if (tableRead && input.limit !== undefined && input.limit > tableRead.limit)
        notices.push(
          `Requested limit ${input.limit} was clamped to ${tableRead.limit} rows per page.`,
        );
      if (notices.length) ctx.enrich.notice(notices.join(' '));
      return {
        title: result.title,
        pageid: result.pageid,
        content: result.content,
        ...(result.externalLinks && { external_links: result.externalLinks }),
        ...result.tablePage,
        section_title: result.sectionTitle,
        content_type: 'section',
        ...(result.disambiguation && { page_type: 'disambiguation' as const }),
        truncated: false,
        ...result.redirect,
        ...(result.url !== undefined && { url: result.url }),
        ...(result.revisionId !== undefined && { revision_id: result.revisionId }),
        ...(result.revisionUrl && { revision_url: result.revisionUrl }),
        ...(result.pendingReview && {
          pending_review: toPendingReviewOutput(result.pendingReview),
        }),
        language,
        ...(variant && { variant }),
        ...(result.warnings?.length && { warnings: result.warnings }),
      };
    }

    // Full-article path
    ctx.log.info('Fetching full article', {
      title,
      language,
      variant,
      ...(input.full_text && { fullText: true }),
      ...(revisionId !== undefined && { revisionId }),
    });
    let result: Awaited<ReturnType<typeof svc.getArticleFull>>;
    try {
      result = await svc.getArticleFull(title, language, ctx, variant, revisionId);
    } catch (err) {
      if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
        throw ctx.fail('not_found', err.message, {
          title,
          language,
          recovery: { hint: 'Use wikipedia_search_articles to find the correct article title.' },
        });
      }
      throw err;
    }

    // Overflow handling: pre-shape the article into one key per section (so the primitive
    // measures real sections, not one giant `content` blob), then let outlineOnOverflow decide
    // full vs. outline against this server's domain-tuned byte budget — unless the caller passed
    // full_text: true to lift the outline budget. Section-targeted reads above never reach here.
    const originalLength = result.content.length;
    const parts = !input.full_text ? splitArticleIntoSections(result.content) : [];
    const seen = new Map<string, number>();
    const outlineHeadings = new Map<string, string>();
    let overflow: ReturnType<typeof outlineOnOverflow> | undefined;
    if (!input.full_text) {
      const sectionDoc: Record<string, string> = Object.create(null);
      for (const { heading } of parts) seen.set(heading, (seen.get(heading) ?? 0) + 1);
      const nextSuffix = new Map<string, number>();
      for (const { heading, body } of parts) {
        let name = heading;
        if (Object.hasOwn(sectionDoc, name)) {
          let suffix = nextSuffix.get(heading) ?? 2;
          do {
            name = `${heading} (${suffix++})`;
          } while (seen.has(name) || Object.hasOwn(sectionDoc, name));
          nextSuffix.set(heading, suffix);
        }
        // Reserve actual headings before assigning duplicate labels, so a real "Foo (2)" survives.
        sectionDoc[name] = body;
        outlineHeadings.set(name, heading);
      }

      const reCallNotice =
        revisionId !== undefined
          ? `This article is large. Use a listed section_index together with revision_id ${revisionId} on wikipedia_get_article to read a specific section of this revision, or pass full_text: true together with revision_id ${revisionId} to read the full text in one call; call wikipedia_get_sections with revision_id ${revisionId} for unindexed entries. section_index 0 reads ${LEAD_SECTION_TITLE}, the text above the first heading.`
          : `This article is large. Use a listed section_index with wikipedia_get_article to read a specific section, or pass full_text: true to read the full text in one call; call wikipedia_get_sections for unindexed entries. section_index 0 reads ${LEAD_SECTION_TITLE}, the text above the first heading.`;
      overflow = outlineOnOverflow(sectionDoc, {
        budget: getServerConfig().articleOverflowBytes,
        notice: () => reCallNotice,
      });
    }
    const isOutlined = overflow?.kind === 'outline';

    // Both current and historical full reads carry the revision's own tocdata from action=parse.
    const needsToc = isOutlined || Boolean(result.redirect?.redirect_section);
    const toc = result.toc;
    const redirect = result.redirects ? redirectInfo(result.redirects, toc) : result.redirect;
    const notices: string[] = [];
    if (result.matchedTitle) notices.push(matchedTitleNotice(title, result.matchedTitle));
    if (result.categoryName) notices.push(categoryNotice(result.categoryName));
    if (result.disambiguation) notices.push(DISAMBIGUATION_NOTICE);
    if (needsToc && !toc)
      notices.push(
        `Section indices could not be verified because the optional table of contents lookup was unavailable. Call wikipedia_get_sections${revisionId !== undefined ? ` with revision_id ${revisionId}` : ''} to retry.`,
      );
    if (redirect?.redirect_section) {
      notices.push(
        redirect.redirect_section_index === undefined
          ? `The alias targets "${redirect.redirect_section}". This remains a full-article read. Open the canonical URL or call wikipedia_get_sections${revisionId !== undefined ? ` with revision_id ${revisionId}` : ''} to locate the target.`
          : `The alias targets "${redirect.redirect_section}". This remains a full-article read; use wikipedia_get_article with section_index: ${redirect.redirect_section_index}${revisionId !== undefined ? ` and revision_id: ${revisionId}` : ''} to read that section.`,
      );
    }
    if (notices.length) ctx.enrich.notice(notices.join(' '));

    ctx.log.info('Article fetched', {
      title: result.title,
      contentLength: originalLength,
      truncated: isOutlined,
    });

    // The outline cites the same revision the full text would have, so both shapes carry it.
    const citation = {
      ...(redirect && {
        redirected_from: redirect.redirected_from,
        redirect_section: redirect.redirect_section,
      }),
      ...(result.url !== undefined && { url: result.url }),
      ...(result.revisionId !== undefined && { revision_id: result.revisionId }),
      ...(result.revisionUrl && { revision_url: result.revisionUrl }),
      ...(result.lastModified !== undefined && { last_modified: result.lastModified }),
      ...(result.pendingReview && {
        pending_review: toPendingReviewOutput(result.pendingReview),
      }),
    };
    const pageType = result.disambiguation ? { page_type: 'disambiguation' as const } : {};

    if (overflow?.kind === 'outline') {
      const indices = new Map<string, number>();
      const tocHeadings = new Map<string, Array<string | undefined>>();
      for (const section of toc?.tocdata?.sections ?? []) {
        const heading = tocLineToPlainText(section.line ?? '');
        const matches = tocHeadings.get(heading) ?? [];
        matches.push(section.index);
        tocHeadings.set(heading, matches);
      }
      for (const [name, heading] of outlineHeadings) {
        if (
          name === LEAD_SECTION_TITLE &&
          parts[0]?.heading === heading &&
          !result.content.startsWith('==')
        ) {
          indices.set(name, 0);
          continue;
        }
        const matches = tocHeadings.get(heading);
        const index = matches?.length === 1 ? tocSectionIndex(matches[0]) : undefined;
        if (seen.get(heading) === 1 && index !== undefined && index > 0) indices.set(name, index);
      }
      const content = [
        `Full article outlined — ${originalLength} characters across ${overflow.sections.length} sections (largest first):`,
        '',
        ...overflow.sections.map(
          (s) =>
            `- ${s.name} — ${s.bytes} bytes${indices.has(s.name) ? ` (section_index: ${indices.get(s.name)})` : ''}`,
        ),
        '',
        overflow.notice,
      ].join('\n');
      return {
        title: result.title,
        pageid: result.pageid,
        content,
        content_type: 'full_article',
        ...pageType,
        truncated: true,
        original_length: originalLength,
        sections_suggested: true,
        ...citation,
        language,
        ...(variant && { variant }),
        ...(result.warnings?.length && { warnings: result.warnings }),
      };
    }

    return {
      title: result.title,
      pageid: result.pageid,
      content: result.content,
      ...(result.externalLinks && { external_links: result.externalLinks }),
      content_type: 'full_article',
      ...pageType,
      truncated: false,
      ...citation,
      language,
      ...(variant && { variant }),
      ...(result.warnings?.length && { warnings: result.warnings }),
    };
  },

  // Upstream text is escaped on the way into the markdown; structuredContent keeps it raw.
  format: (result) => {
    const lines: string[] = [];
    lines.push(`# ${escapeMarkdown(result.title)}`);
    lines.push(
      `**Type:** ${result.content_type} | **Language:** ${result.language}` +
        (result.pageid != null ? ` | **Page ID:** ${result.pageid}` : ''),
    );
    if (result.variant) lines.push(`**Variant:** ${escapeMarkdown(result.variant)}`);
    if (result.page_type) lines.push(`**Page type:** ${result.page_type}`);
    if (result.section_title) lines.push(`**Section:** ${escapeMarkdown(result.section_title)}`);
    if (result.redirected_from)
      lines.push(`**Redirected from:** ${escapeMarkdown(result.redirected_from)}`);
    if (result.redirect_section)
      lines.push(`**Redirect section:** ${escapeMarkdown(result.redirect_section)}`);
    if (result.url) lines.push(`**URL:** ${urlLink(result.url)}`);
    if (result.revision_id) lines.push(`**Revision ID:** ${result.revision_id}`);
    if (result.revision_url) lines.push(`**Revision URL:** ${urlLink(result.revision_url)}`);
    if (result.last_modified) lines.push(`**Last modified:** ${result.last_modified}`);
    lines.push(...formatPendingReviewLines(result.pending_review));
    if (result.table_index !== undefined) lines.push(`**Table index:** ${result.table_index}`);
    if (result.table_count !== undefined) lines.push(`**Table count:** ${result.table_count}`);
    if (result.table_rows !== undefined) lines.push(`**Table rows:** ${result.table_rows}`);
    if (result.row_offset !== undefined) lines.push(`**Row offset:** ${result.row_offset}`);
    if (result.rows_returned !== undefined)
      lines.push(`**Rows returned:** ${result.rows_returned}`);
    if (result.table_continued !== undefined)
      lines.push(`**Table continued:** ${result.table_continued}`);
    if (result.next_cursor) lines.push(`**Next cursor:** ${result.next_cursor}`);
    // Overflow disclosure — render each field on its own presence, never as mutually-exclusive
    // branches, so format-parity's all-fields-populated sample renders every field.
    if (result.truncated) {
      lines.push('**Truncated:** full article outlined (exceeds the size budget).');
    }
    if (result.original_length != null) {
      lines.push(`**Original length:** ${result.original_length} characters.`);
    }
    if (result.sections_suggested) {
      lines.push(
        '**Sections suggested** — use the listed section_index, or call wikipedia_get_sections for unindexed entries.',
      );
    }
    if (result.warnings?.length) {
      lines.push('**Warnings:**');
      for (const warning of result.warnings) {
        const section = warning.section ? ` (${escapeMarkdown(warning.section)})` : '';
        const date = warning.date ? ` (${escapeMarkdown(warning.date)})` : '';
        lines.push(`- **${warning.type}**${section}: ${escapeMarkdown(warning.text)}${date}`);
      }
    }
    lines.push('');
    // Prose escapes like every other upstream string; a fenced code block and a table row's
    // delimiters are the renderer's own syntax and pass through. The outline the overflow path writes
    // rides in `content` too, so its bullets escape with the section names they carry. A continuation
    // page of a wikitable repeats the header row and delimiter, so it renders as a table on its own.
    lines.push(escapeMarkdownOutsideBlocks(result.content));
    if (result.external_links?.length) {
      lines.push('', '**External links**', '');
      for (const { text, url } of result.external_links) lines.push(`- ${markdownLink(text, url)}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
