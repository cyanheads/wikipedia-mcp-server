/**
 * @fileoverview wikipedia_get_references tool — list an article's footnotes with their links and DOIs.
 * @module mcp-server/tools/definitions/wikipedia-get-references.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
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
import {
  getWikipediaService,
  isBlankTitle,
  isInvalidTitle,
  isMalformedLanguage,
  matchedTitleNotice,
  PAGE_DEFAULT_LIMIT,
  PAGE_MAX_LIMIT,
  referencesContinuation,
  referencesCursor,
} from '@/services/wikipedia/wikipedia-service.js';

const NO_REFERENCES_NOTICE =
  'This article has no footnotes. For a bibliography, further-reading, or external-links section, find it with wikipedia_get_sections and read it with wikipedia_get_article. Its external_links field lists visible link destinations.';

const ReferenceParentSchema = z
  .object({
    id: z
      .string()
      .optional()
      .describe(
        'Anchor id of the parent footnote when the parent itself is cited directly. Absent when the parent is cited only through sub-references.',
      ),
    label: z
      .string()
      .optional()
      .describe(
        'In-text marker of the parent footnote without brackets (e.g. "31"). Absent when no marker in the article links directly to the parent.',
      ),
    text: z
      .string()
      .describe(
        'Parent citation as plain text. Literal ~~…~~ marks struck-out text. Markers of other footnotes inside it are kept as [label].',
      ),
    urls: z
      .array(z.string())
      .optional()
      .describe('Every external link in the parent citation, verbatim, archive copies included.'),
    dois: z
      .array(z.string())
      .optional()
      .describe('DOIs from doi.org links in the parent citation, percent-decoded.'),
    work_ids: z
      .array(z.string())
      .optional()
      .describe(
        'CITEREF anchors the parent citation links to. The full citations they name are in works on the same page.',
      ),
  })
  .describe('Enclosing parent citation of a sub-reference.');

const ReferenceSchema = z
  .object({
    id: z.string().describe('Anchor id of the footnote (e.g. "cite_note-sandre-2").'),
    group: z
      .string()
      .optional()
      .describe(
        'Notes group the footnote belongs to (e.g. "lower-alpha", "N"). Absent for the main reference list.',
      ),
    label: z
      .string()
      .optional()
      .describe(
        'In-text marker without brackets (e.g. "2", "a", "N 1"). Absent when no marker in the article links to the footnote.',
      ),
    text: z
      .string()
      .describe(
        'Footnote as plain text. Literal ~~…~~ marks struck-out text. Markers of other footnotes inside it are kept as [label].',
      ),
    urls: z
      .array(z.string())
      .optional()
      .describe('Every external link in the footnote, verbatim, archive copies included.'),
    dois: z.array(z.string()).optional().describe('DOIs from doi.org links, percent-decoded.'),
    work_ids: z
      .array(z.string())
      .optional()
      .describe(
        'CITEREF anchors a short citation links to. The citations they name are in works on the same page.',
      ),
    parent: ReferenceParentSchema.optional().describe(
      'Enclosing parent citation when this entry is a Cite sub-reference (e.g. marker "31.1" or "a.1"). Absent for ordinary footnotes.',
    ),
  })
  .describe('One footnote.');

const WorkSchema = z
  .object({
    id: z.string().describe('CITEREF anchor id of the full citation (e.g. "CITEREFGalinsky2012").'),
    text: z.string().describe('Full citation as plain text. Literal ~~…~~ marks struck-out text.'),
    urls: z
      .array(z.string())
      .optional()
      .describe('Every external link in the citation, verbatim, archive copies included.'),
    dois: z.array(z.string()).optional().describe('DOIs from doi.org links, percent-decoded.'),
  })
  .describe('One full citation.');

const OutputSchema = z.object({
  title: z.string().describe('Resolved article title.'),
  pageid: z
    .number()
    .optional()
    .describe('Wikipedia page ID. Absent on API parse responses that omit it.'),
  url: z
    .string()
    .optional()
    .describe(
      'Canonical desktop URL of the article (e.g. "https://en.wikipedia.org/wiki/Seine"), for citing the page.',
    ),
  revision_id: z
    .string()
    .describe(
      'ID of the revision the footnotes were read from. Every page of one read carries the same revision.',
    ),
  revision_url: revisionUrlOutput,
  pending_review: pendingReviewOutput,
  redirected_from: z
    .string()
    .optional()
    .describe('Original alias followed to the resolved article.'),
  redirect_section: z
    .string()
    .optional()
    .describe(
      "Section the alias points into, as the redirect's raw fragment names it. The footnotes listed are still the whole article's.",
    ),
  total_references: z
    .number()
    .describe('Footnotes in the article across every reference list, on all pages.'),
  references: z
    .array(ReferenceSchema)
    .describe('Footnotes on this page, in document order. Empty when the article has none.'),
  works: z
    .array(WorkSchema)
    .describe(
      'Full citations the work_ids (including parent.work_ids) on this page resolve to, each once. A work_id with no matching anchor in the article has no entry.',
    ),
  next_cursor: z
    .string()
    .optional()
    .describe(
      'Pass unchanged as cursor with the same title and language for the next page. Absent on the last page.',
    ),
  variant: variantOutput,
});

type ReferencesOutput = z.infer<typeof OutputSchema>;

export const wikipediaGetReferences = tool('wikipedia_get_references', {
  title: 'Get Wikipedia References',
  description:
    'List the footnotes an article cites — its reference lists, in document order — with each footnote\'s text, external links (archive copies included), and DOIs. wikipedia_get_article drops footnote markers and reference lists, so use this for the sources behind a claim. Pass optional revision_id (from wikipedia_get_revisions or a prior read) to read a historical revision\'s footnotes. On FlaggedRevs editions, current reads also return optional pending_review when the returned revision includes unreviewed edits newer than the latest reviewed revision; pass pending_review.reviewed_revision_id as revision_id to read the reviewed revision\'s footnotes. label is the in-text marker without brackets; group names a notes list such as "lower-alpha" and is absent for the main list. Sub-references (e.g. marker "31.1" or "a.1") appear in document order as their own entries carrying parent with the enclosing source\'s text, links, DOIs, work_ids, and (when cited directly) id and label. A short citation such as "Galinsky 2012, pp. 75–76" carries work_ids, and works on the same page holds the full citations they (and any parent.work_ids) name, each once. Pages hold limit whole footnotes; each page repeats the full-article parse, so read the whole list in as few pages as it allows by passing a limit up to total_references (at most 500 per page). Follow next_cursor as cursor with the same title and language to continue at the same revision. Bibliography and further-reading entries no footnote points to are not listed — read those sections with wikipedia_get_article. Redirects are followed. If no exact title matches, falls back once to Wikipedia\'s near-match title lookup (ignoring letter-case, hyphen, and diacritic differences) and reports the match in notice. Cite the reported revision_id with revision_url when available.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    title: z
      .string()
      .describe(
        'Article title (e.g. "Seine") or a Wikipedia article URL (/wiki/<title>, /<variant>/<title>, or /w/index.php?title=<title>). A trailing #fragment is accepted and ignored; the characters < > [ ] { } and | cannot appear in a Wikipedia page name. Special: and Media: titles, and interwiki links such as "wikt:cat", name no page.',
      ),
    cursor: z
      .string()
      .optional()
      .describe(
        "Opaque next_cursor from the previous page. It preserves the revision, original redirect, and any pending_review snapshot. Keep title and language unchanged. If supplied, revision_id must match the cursor's revision. Pass variant on every page it should convert. Empty means the first page.",
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(PAGE_DEFAULT_LIMIT)
      .describe(
        `Footnotes per page (default ${PAGE_DEFAULT_LIMIT}). Positive integers above ${PAGE_MAX_LIMIT} are clamped with a notice. Each call's limit sizes its own page, so it may change between pages.`,
      ),
    revision_id: revisionIdInputField,
    language: readLanguageInput,
    variant: variantInput,
  }),
  output: OutputSchema,

  enrichment: {
    totalCount: z
      .number()
      .describe('Footnotes in the article across every reference list — total_references.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Near-match title resolution (naming requested and matched titles), where to look instead when the article has no footnotes, or that limit was clamped.',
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
      when: 'No Wikipedia article exists for the given title, or the title is blank.',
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
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The cursor is malformed, was issued for another title, language, or revision_id, or points past the last footnote.',
      recovery:
        'Pass the previous next_cursor unchanged with the same title, language, and matching revision_id (if passed), or omit cursor to start again.',
      thrownBy: 'service',
    },
    {
      reason: 'revision_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The requested revision_id or cursor-pinned revision no longer exists, is hidden, or cannot be read or verified.',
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
    const continuation = referencesContinuation(title, language, input.cursor, ctx, revisionId);

    if (isMalformedLanguage(language)) {
      throw ctx.fail(
        'invalid_language',
        `Invalid language code "${language}". Use a BCP 47 language code such as "fr", "de", or "ja".`,
        { language },
      );
    }
    if (await svc.isUnknownEdition(language, ctx)) {
      const failure = await unknownEditionFailure(svc, language, ctx);
      throw ctx.fail('invalid_language', failure.message, failure.data);
    }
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
    if (isInvalidTitle(title)) {
      throw ctx.fail(
        'invalid_title',
        `Article title "${title}" is not a valid Wikipedia page name. The characters < > [ ] { } and | are not allowed in a title, nor are percent escapes (%41), three or more tildes, or relative paths; a trailing #fragment is fine.`,
        { title },
      );
    }
    // A cursor carries no variant: each page converts by its own call's.
    let variant = urlVariant;
    if (!variant) {
      const check = await checkVariant(svc, language, input.variant, ctx);
      if (!check.ok) throw ctx.fail('invalid_variant', check.message, check.data);
      variant = check.variant;
    }

    ctx.log.info('Fetching references', {
      title,
      language,
      variant,
      offset: continuation?.offset ?? 0,
      ...(revisionId !== undefined && { revisionId }),
    });
    let result: Awaited<ReturnType<typeof svc.getReferences>>;
    try {
      result = await svc.getReferences(title, language, ctx, continuation, variant, revisionId);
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

    const offset = continuation?.offset ?? 0;
    const limit = Math.min(input.limit, PAGE_MAX_LIMIT);
    const total = result.references.length;
    const references = result.references.slice(offset, offset + limit);
    const workIds = new Set(
      references.flatMap((entry) => [...(entry.work_ids ?? []), ...(entry.parent?.work_ids ?? [])]),
    );
    const next = offset + references.length;

    // `notice` is last-wins, so every condition that has something to say contributes a segment.
    const notices: string[] = [];
    if (result.matchedTitle) notices.push(matchedTitleNotice(title, result.matchedTitle));
    if (input.limit > limit)
      notices.push(`Requested limit ${input.limit} was clamped to ${limit} footnotes per page.`);
    if (total === 0) notices.push(NO_REFERENCES_NOTICE);
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    ctx.enrich.total(total);

    ctx.log.info('References fetched', {
      title: result.title,
      total,
      returned: references.length,
    });
    return {
      title: result.title,
      pageid: result.pageid,
      url: result.url,
      revision_id: String(result.revisionId),
      ...(result.revisionUrl && { revision_url: result.revisionUrl }),
      ...(result.pendingReview && {
        pending_review: toPendingReviewOutput(result.pendingReview),
      }),
      ...(result.redirect?.redirected_from && {
        redirected_from: result.redirect.redirected_from,
      }),
      ...(result.redirect?.redirect_section && {
        redirect_section: result.redirect.redirect_section,
      }),
      total_references: total,
      references,
      works: [...workIds].flatMap((id) => result.works.get(id) ?? []),
      ...(next < total && {
        next_cursor: referencesCursor(title, language, result, next, limit, continuation),
      }),
      ...(variant && { variant }),
    };
  },

  // Upstream text is escaped on the way into the markdown; structuredContent keeps it raw.
  format: (result) => [{ type: 'text', text: formatReferences(result) }],
});

/** Indented body lines for a footnote, parent citation, or work. */
function citationBody(
  text: string,
  urls: readonly string[] = [],
  dois: readonly string[] = [],
  workIds: readonly string[] = [],
  fieldPrefix = '',
): string[] {
  const lines: string[] = [];
  if (text) {
    lines.push(
      escapeMarkdownOutsideBlocks(text)
        .split('\n')
        .map((line) => (line ? `  ${line}` : line))
        .join('\n'),
    );
  }
  for (const url of urls) lines.push(`  ${fieldPrefix}URL: ${urlLink(url)}`);
  for (const doi of dois) lines.push(`  ${escapeMarkdown(`${fieldPrefix}DOI: ${doi}`)}`);
  for (const id of workIds) lines.push(`  ${escapeMarkdown(`${fieldPrefix}Work: ${id}`)}`);
  return lines;
}

/**
 * A footnote or work as a list item: heading line, indented text, then one line per link or id. Each
 * line escapes whole, so an id or DOI that opens a line (`10.1017/…`) is not read as a list marker.
 */
function citationItem(
  heading: string,
  text: string,
  urls: readonly string[] = [],
  dois: readonly string[] = [],
  workIds: readonly string[] = [],
  parent?: ReferencesOutput['references'][number]['parent'],
): string[] {
  const lines = [`- ${escapeMarkdown(heading)}`, ...citationBody(text, urls, dois, workIds)];
  if (parent) {
    const parentHeader = [parent.label === undefined ? '' : `[${parent.label}]`, parent.id ?? '']
      .filter(Boolean)
      .join(' ');
    lines.push(`  ${escapeMarkdown(parentHeader ? `Parent: ${parentHeader}` : 'Parent:')}`);
    lines.push(...citationBody(parent.text, parent.urls, parent.dois, parent.work_ids, 'Parent '));
  }
  return lines;
}

/** The Markdown twin of a references page. */
function formatReferences(result: ReferencesOutput): string {
  const lines = [`# ${escapeMarkdown(result.title)}`];
  lines.push(
    `**Revision ID:** ${result.revision_id}` +
      (result.pageid != null ? ` | **Page ID:** ${result.pageid}` : ''),
  );
  if (result.url) lines.push(`**URL:** ${urlLink(result.url)}`);
  if (result.revision_url) lines.push(`**Revision URL:** ${urlLink(result.revision_url)}`);
  lines.push(...formatPendingReviewLines(result.pending_review));
  if (result.variant) lines.push(`**Variant:** ${escapeMarkdown(result.variant)}`);
  if (result.redirected_from)
    lines.push(`**Redirected from:** ${escapeMarkdown(result.redirected_from)}`);
  if (result.redirect_section)
    lines.push(`**Redirect section:** ${escapeMarkdown(result.redirect_section)}`);
  lines.push(
    `**Total references:** ${result.total_references} (${result.references.length} on this page)`,
  );
  if (result.next_cursor) lines.push(`**Next cursor:** ${result.next_cursor}`);
  if (result.references.length) {
    lines.push('', '## References');
    for (const entry of result.references) {
      const heading = `${entry.label === undefined ? '' : `[${entry.label}] `}${entry.id}${entry.group === undefined ? '' : ` (group: ${entry.group})`}`;
      lines.push(
        ...citationItem(heading, entry.text, entry.urls, entry.dois, entry.work_ids, entry.parent),
      );
    }
  }
  if (result.works.length) {
    lines.push('', '## Works');
    for (const work of result.works) {
      lines.push(...citationItem(work.id, work.text, work.urls, work.dois));
    }
  }
  return lines.join('\n');
}
