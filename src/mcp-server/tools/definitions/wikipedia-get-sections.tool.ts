/**
 * @fileoverview wikipedia_get_sections tool — fetch the table of contents for a Wikipedia article.
 * @module mcp-server/tools/definitions/wikipedia-get-sections.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdown, quotedNotice, urlLink } from '@/mcp-server/tools/utils/escape-markdown.js';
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
import {
  getWikipediaService,
  isBlankTitle,
  isInvalidTitle,
  isMalformedLanguage,
  LEAD_SECTION_INDEX,
  LEAD_SECTION_TITLE,
  matchedTitleNotice,
} from '@/services/wikipedia/wikipedia-service.js';

/**
 * The lead — the text above the first heading — as a table-of-contents entry.
 *
 * Wikipedia's own table of contents starts at the first heading, so the lead has no upstream row;
 * without one, the section an agent most often wants is the one section this tool never names.
 * Level 1 places it above every `==` section, matching where the page puts it.
 */
const LEAD_SECTION_ENTRY = {
  index: LEAD_SECTION_INDEX,
  number: String(LEAD_SECTION_INDEX),
  title: LEAD_SECTION_TITLE,
  level: 1,
} as const;

/**
 * The notice for table-of-contents rows left out because their `index` names no section of this
 * page — headings transcluded from another page. Their text sits inside the wikitext span of the
 * last local heading before the transclusion, so that listed section's read returns it.
 */
function unindexedNotice(count: number): string {
  return count === 1
    ? '1 heading is not listed: it is transcluded from another page and has no section_index of its own. wikipedia_get_article returns it inside the listed section above it.'
    : `${count} headings are not listed: they are transcluded from another page and have no section_index of their own. wikipedia_get_article returns each inside the listed section above it.`;
}

export const wikipediaGetSections = tool('wikipedia_get_sections', {
  title: 'Get Wikipedia Article Sections',
  description:
    "Fetch the table of contents for a Wikipedia article. Returns section titles, heading levels, section numbering (e.g. \"2.1\"), section_index values, and the reported revision_id with its revision_url when available. The first entry is the lead section, index 0, titled Introduction — the text above the first heading, which Wikipedia's own table of contents omits. Pass a section_index to wikipedia_get_article to retrieve just that section, or pass optional revision_id (from wikipedia_get_revisions or a prior read) to inspect a historical revision's section structure. On FlaggedRevs editions, current reads also return optional pending_review when the returned revision includes unreviewed edits newer than the latest reviewed revision; pass pending_review.reviewed_revision_id as revision_id to inspect the reviewed revision. Headings transcluded from another page have no section_index of their own and are left out, with a notice giving their count; wikipedia_get_article returns each inside the listed section above it. Useful for enumerating article structure before doing a targeted section read. Redirect pages are followed automatically. If no exact title matches, falls back once to Wikipedia's near-match title lookup (ignoring letter-case, hyphen, and diacritic differences) and reports the match in notice.",
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    title: z
      .string()
      .describe(
        'Article title (e.g. "Python (programming language)") or a Wikipedia article URL (/wiki/<title>, /<variant>/<title>, or /w/index.php?title=<title>). A trailing #fragment is accepted and ignored; the characters < > [ ] { } and | cannot appear in a Wikipedia page name. Special: and Media: titles, and interwiki links such as "wikt:cat", name no page.',
      ),
    revision_id: revisionIdInputField,
    language: readLanguageInput,
    variant: variantInput,
  }),
  output: z.object({
    redirected_from: z.string().optional().describe('Original alias followed to this article.'),
    redirect_section: z
      .string()
      .optional()
      .describe('Target fragment of the redirect, normalized to its heading when matched.'),
    redirect_section_index: z
      .number()
      .int()
      .optional()
      .describe(
        'Unique numeric TOC index matching the redirect anchor. Absent when no index is verified.',
      ),
    title: z.string().describe('Article title as resolved by Wikipedia.'),
    pageid: z.number().optional().describe('Wikipedia page ID. Absent for stub articles.'),
    revision_id: z
      .string()
      .optional()
      .describe(
        'ID of the revision the table of contents was read from. Pass to wikipedia_get_article or wikipedia_get_references as revision_id to read that exact revision.',
      ),
    revision_url: revisionUrlOutput,
    pending_review: pendingReviewOutput,
    sections: z
      .array(
        z
          .object({
            index: z
              .number()
              .describe(
                'Section index — pass to wikipedia_get_article as section_index. 0 is the lead section.',
              ),
            number: z
              .string()
              .describe(
                'Section number (e.g. "2.1") for hierarchical navigation; "0" for the lead section.',
              ),
            title: z
              .string()
              .describe('Section heading text; "Introduction" for the lead, which has no heading.'),
            level: z
              .number()
              .describe('Heading depth: 2 = ==, 3 = ===, etc. The lead section reports 1.'),
          })
          .describe('A single table-of-contents entry.'),
      )
      .describe(
        'Article sections in document order with index values for targeted reads, led by the index-0 lead entry.',
      ),
    total_sections: z
      .number()
      .describe('Number of entries returned, counting the index-0 lead section.'),
    page_type: z
      .literal('disambiguation')
      .optional()
      .describe(
        'Present only on a disambiguation page — one that lists the articles a title can refer to — and then "disambiguation", the value wikipedia_get_summary reports for it.',
      ),
    categories: z
      .array(z.string())
      .describe(
        'Visible categories the article belongs to, without the namespace prefix and with spaces for underscores. Pass one to wikipedia_search_articles as incategory:"<name>", writing any double quote in the name as \\".',
      ),
    variant: variantOutput,
    language: z.string().describe('Language edition queried.'),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Near-match title resolution (naming requested and matched titles), guidance for a disambiguation page, whose sections group candidate articles, and the count of transcluded headings left out of sections.',
      ),
  },
  enrichmentTrailer: {
    // Near-match notices quote caller and matched title text.
    notice: { render: quotedNotice },
  },

  errors: [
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
      reason: 'no_sections',
      code: JsonRpcErrorCode.NotFound,
      when: 'The page exists but has no sections: a stub, a very short article, or a disambiguation page with no headings.',
      recovery:
        'Use wikipedia_get_article without section_index to read the full page; for a disambiguation page, use wikipedia_search_articles to find the intended article.',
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
      reason: 'revision_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The requested revision_id no longer exists, is hidden, or cannot be read or verified.',
      recovery:
        'Retry if the failure was transient; if the revision no longer exists or is hidden, omit revision_id to read the current revision or pick another from wikipedia_get_revisions.',
      thrownBy: 'service',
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

    // Reject a blank/whitespace-only title before any fetch — the parse API otherwise returns a
    // generic "Bad title" error that bypasses this tool's typed contract.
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

    // Reject a title MediaWiki cannot name a page with, before any fetch — the parse API otherwise
    // answers `invalidtitle`, and `Cat|Dog` resolves to a different article entirely.
    if (isInvalidTitle(title)) {
      throw ctx.fail(
        'invalid_title',
        `Article title "${title}" is not a valid Wikipedia page name. The characters < > [ ] { } and | are not allowed in a title, nor are percent escapes (%41), three or more tildes, or relative paths; a trailing #fragment is fine.`,
        { title },
      );
    }

    // Every gate before the read has passed; an unchecked code would read as applied upstream.
    let variant = urlVariant;
    if (!variant) {
      const check = await checkVariant(svc, language, input.variant, ctx);
      if (!check.ok) throw ctx.fail('invalid_variant', check.message, check.data);
      variant = check.variant;
    }

    ctx.log.info('Fetching sections', {
      title,
      language,
      variant,
      ...(revisionId !== undefined && { revisionId }),
    });

    let result: Awaited<ReturnType<typeof svc.getSections>>;
    try {
      result = await svc.getSections(title, language, ctx, variant, revisionId);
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

    // A table of contents of transcluded rows alone still answers: the lead entry holds them all.
    if (result.sections.length === 0 && result.unindexedHeadings === 0) {
      const revSuffix = revisionId !== undefined ? ` at revision ${revisionId}` : '';
      const revArg = revisionId !== undefined ? ` with revision_id ${revisionId}` : '';
      throw ctx.fail(
        'no_sections',
        result.disambiguation
          ? `"${title}"${revSuffix} is a disambiguation page with no sections: it lists the articles the title can refer to.`
          : `Article "${title}"${revSuffix} exists but has no sections. It may be a stub.`,
        {
          title,
          ...(revisionId !== undefined && { revisionId }),
          recovery: {
            hint: result.disambiguation
              ? `Use wikipedia_search_articles to find the intended article, or wikipedia_get_article without section_index${revArg} to read the candidate list.`
              : `Use wikipedia_get_article without section_index${revArg} to read the full article content.`,
          },
        },
      );
    }

    ctx.log.info('Sections fetched', { title, count: result.sections.length });

    // One notice call carries all active notices: a second ctx.enrich.notice() would replace the first.
    const notices: string[] = [];
    if (result.matchedTitle) notices.push(matchedTitleNotice(title, result.matchedTitle));
    if (result.disambiguation) {
      notices.push(
        'This is a disambiguation page: its sections group the articles the title can refer to rather than covering one topic. Use wikipedia_search_articles to find the intended article, or pass a candidate title the page lists to wikipedia_get_article.',
      );
    }
    if (result.unindexedHeadings > 0) notices.push(unindexedNotice(result.unindexedHeadings));
    if (notices.length) ctx.enrich.notice(notices.join(' '));

    // The lead is prepended here rather than in the service so `no_sections` keeps meaning "this
    // article has no headed sections" — upstream's own table of contents is what that judges.
    const sections = [LEAD_SECTION_ENTRY, ...result.sections];

    return {
      // Resolved title from the service (redirects are followed), not the raw input alias.
      title: result.title,
      pageid: result.pageid,
      ...(result.revisionId && { revision_id: result.revisionId }),
      ...(result.revisionUrl && { revision_url: result.revisionUrl }),
      ...(result.pendingReview && {
        pending_review: toPendingReviewOutput(result.pendingReview),
      }),
      ...result.redirect,
      sections,
      total_sections: sections.length,
      ...(result.disambiguation && { page_type: 'disambiguation' as const }),
      categories: result.categories,
      ...(variant && { variant }),
      language,
    };
  },

  // Upstream titles are escaped on the way into the markdown; structuredContent keeps them raw.
  format: (result) => {
    const lines: string[] = [
      `## Table of Contents — ${escapeMarkdown(result.title)} (${result.language})`,
      `${result.total_sections} sections` +
        (result.pageid != null ? ` | Page ID: ${result.pageid}` : ''),
      '',
    ];
    if (result.revision_id) lines.push(`**Revision ID:** ${result.revision_id}`);
    if (result.revision_url) lines.push(`**Revision URL:** ${urlLink(result.revision_url)}`);
    lines.push(...formatPendingReviewLines(result.pending_review));
    if (result.page_type) lines.push(`**Page type:** ${result.page_type}`);
    if (result.variant) lines.push(`**Variant:** ${escapeMarkdown(result.variant)}`);
    if (result.redirected_from)
      lines.push(`**Redirected from:** ${escapeMarkdown(result.redirected_from)}`);
    if (result.redirect_section)
      lines.push(`**Redirect section:** ${escapeMarkdown(result.redirect_section)}`);
    if (result.redirect_section_index !== undefined)
      lines.push(`**Redirect section index:** ${result.redirect_section_index}`);
    for (const s of result.sections) {
      const depth = Number.isFinite(s.level)
        ? Math.min(Math.max(0, Math.floor(s.level) - 2), 6)
        : 0;
      const indent = '  '.repeat(depth);
      lines.push(
        `${indent}${s.number}. **${escapeMarkdown(s.title)}** (index: ${s.index}, level: ${s.level})`,
      );
    }
    // One bullet per name: a name can hold a comma or any other separator a joined line would use.
    lines.push('');
    if (result.categories.length === 0) lines.push('**Categories:** none');
    else {
      lines.push(`**Categories (${result.categories.length}):**`);
      for (const name of result.categories) lines.push(`- ${escapeMarkdown(name)}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
