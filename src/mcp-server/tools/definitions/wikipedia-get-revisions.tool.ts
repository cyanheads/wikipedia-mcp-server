/**
 * @fileoverview wikipedia_get_revisions tool — list an article's revision history metadata with
 * date-window filtering and cursor pagination.
 * @module mcp-server/tools/definitions/wikipedia-get-revisions.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdown, quotedNotice, urlLink } from '@/mcp-server/tools/utils/escape-markdown.js';
import { readLanguageInput } from '@/mcp-server/tools/utils/language-input.js';
import { OLDID_REVISIONS_NOTICE, resolveTitleUrl } from '@/mcp-server/tools/utils/title-url.js';
import {
  assertRevisionCursorFilters,
  decodeRevisionsCountCursor,
  decodeRevisionsCursor,
  parseRevisionDateRange,
  REVISION_COUNT_GRANULARITIES,
  REVISION_COUNT_MAX_REQUESTS,
  REVISION_DIRECTIONS,
} from '@/services/wikipedia/revisions.js';
import {
  getWikipediaService,
  isBlankTitle,
  isInvalidTitle,
  isMalformedLanguage,
  matchedTitleNotice,
  PAGE_DEFAULT_LIMIT,
  PAGE_MAX_LIMIT,
} from '@/services/wikipedia/wikipedia-service.js';

const EMPTY_WINDOW_NOTICE =
  'No revisions were recorded for this article in the requested date window. Broaden or omit start and end to inspect more of the edit history.';

const EMPTY_HISTORY_NOTICE = 'No revisions were returned for this article.';

const RevisionEntrySchema = z
  .object({
    revision_id: z
      .string()
      .describe('Revision ID as a string, matching revision_id on other Wikipedia read tools.'),
    parent_id: z
      .string()
      .optional()
      .describe(
        'Parent revision ID as a string. Omitted on the initial revision of an article (upstream parentid 0).',
      ),
    timestamp: z.string().describe('UTC timestamp when the revision was saved (ISO 8601).'),
    user: z
      .string()
      .optional()
      .describe(
        'Editor username or IP address. Omitted when hidden by revision deletion (user_hidden is true) or absent upstream.',
      ),
    user_hidden: z
      .boolean()
      .optional()
      .describe('True when the editor identity is hidden by revision deletion.'),
    comment: z
      .string()
      .optional()
      .describe(
        'Edit summary text ("" when the editor left an empty summary). Omitted when hidden by revision deletion (comment_hidden is true) or absent upstream.',
      ),
    comment_hidden: z
      .boolean()
      .optional()
      .describe('True when the edit summary is hidden by revision deletion.'),
    size: z
      .number()
      .optional()
      .describe('Revision wikitext size in bytes. Omitted when absent upstream.'),
    minor: z.boolean().describe('Whether the edit was marked as minor.'),
    tags: z
      .array(z.string())
      .optional()
      .describe(
        'MediaWiki change tags applied to the revision (open wiki-defined strings, e.g. "mw-reverted" when a later edit undid this one, or "mw-undo", "mw-rollback", "mw-manual-revert" when this edit undid earlier ones). Omitted when the revision has no tags or upstream omits them. Absence of "mw-reverted" does not prove an edit survived — older revisions (pre-2020) and some manual edits do not carry it.',
      ),
  })
  .describe('One revision metadata entry.');

const RevisionCountBucketSchema = z
  .object({
    date: z
      .string()
      .describe(
        'UTC period label: YYYY-MM-DD when count_by is "day", or YYYY-MM when count_by is "month".',
      ),
    edits: z.number().int().describe('Number of edits recorded in this UTC period.'),
  })
  .describe('One UTC period edit-count bucket.');

const OutputSchema = z.object({
  user: z.string().optional().describe('Editor filter sent to Wikipedia.'),
  tag: z.string().optional().describe('Change tag filter sent to Wikipedia.'),
  title: z.string().describe('Resolved canonical article title.'),
  pageid: z.number().optional().describe('Wikipedia page ID. Absent if the API response omits it.'),
  url: z
    .string()
    .optional()
    .describe(
      'Canonical desktop URL of the article from prop=info fullurl (works under WIKIPEDIA_BASE_URL).',
    ),
  redirected_from: z
    .string()
    .optional()
    .describe(
      'Original redirect alias followed to the canonical title. Absent when not a redirect.',
    ),
  redirect_section: z
    .string()
    .optional()
    .describe(
      "Section fragment the redirect points into. The revision history is still the whole article's.",
    ),
  direction: z
    .enum(REVISION_DIRECTIONS)
    .describe('Traversal direction applied: "older" (newest-first) or "newer" (oldest-first).'),
  start: z
    .string()
    .optional()
    .describe('Normalized inclusive UTC lower bound (YYYY-MM-DDTHH:MM:SSZ) echoed when supplied.'),
  end: z
    .string()
    .optional()
    .describe('Normalized inclusive UTC upper bound (YYYY-MM-DDTHH:MM:SSZ) echoed when supplied.'),
  count_by: z
    .enum(REVISION_COUNT_GRANULARITIES)
    .optional()
    .describe(
      'Aggregation granularity applied ("day" or "month"). Absent when count_by was omitted.',
    ),
  total_edits: z
    .number()
    .int()
    .optional()
    .describe(
      'Matching edits across all periods on this page, including partial periods. Absent when count_by was omitted.',
    ),
  counts: z
    .array(RevisionCountBucketSchema)
    .optional()
    .describe(
      'Per-period UTC edit counts in requested direction order, omitting zero-edit periods. Absent when count_by was omitted.',
    ),
  revisions: z
    .array(RevisionEntrySchema)
    .describe(
      'Revision metadata entries on this page, in requested direction order. Empty array ([]) when count_by is set.',
    ),
  next_cursor: z
    .string()
    .optional()
    .describe(
      'Opaque continuation token for the next page. Keep title, language, user, tag, start, end, direction and count_by unchanged. Omitted on the final page.',
    ),
  language: z.string().describe('Wikipedia language edition code queried.'),
});

type RevisionsOutput = z.infer<typeof OutputSchema>;

export const wikipediaGetRevisions = tool('wikipedia_get_revisions', {
  title: 'Get Wikipedia Article Revisions',
  description:
    'List an article\'s revision history metadata (revision_id, parent_id, timestamp, user, comment, size, minor, tags) or count edits per UTC day or month from the MediaWiki Action API prop=revisions. Use user and tag together for their intersection. Compare wikitext with wikipedia_compare_revisions. Filter by an optional inclusive UTC window using start and end — bare YYYY-MM-DD dates expand to full UTC days (T00:00:00Z for start, T23:59:59Z for end, so start === end covers the whole day), and full ISO 8601 timestamps with Z or an explicit ±HH:MM offset normalize to UTC. Use direction "older" (default, newest-first) or "newer" (oldest-first). Returns up to limit revisions per page (default 25; values above 500 are clamped with a notice) and an opaque next_cursor when more revisions remain; pass next_cursor as cursor with the same title, language, user, tag, start, end, direction, and count_by (limit may change between pages). Set count_by to "day" or "month" to aggregate UTC edit counts (returning count_by, total_edits, counts[] in direction order with zero-edit periods omitted, and revisions: []) instead of full revision rows; count_by ignores limit (no clamp notice) and pages up to 20 timestamp requests (10,000 edits) per call, emitting next_cursor if more periods remain. Each revision\'s optional tags array carries open wiki-defined MediaWiki change tags (such as "mw-reverted" when a later edit undid it, or "mw-undo", "mw-rollback", "mw-manual-revert" when it undid earlier edits) and is omitted when empty; absence of "mw-reverted" does not prove an edit survived, since older (pre-2020) revisions and some manual edits do not carry it. Revision-deleted editor names or edit summaries omit the text field and set user_hidden or comment_hidden to true; empty edit summaries return comment: ""; the initial revision omits parent_id. Redirects are followed automatically and reported via redirected_from and redirect_section. If no exact title matches, falls back once to Wikipedia\'s near-match title lookup (ignoring letter-case, hyphen, and diacritic differences) and reports the match in notice.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    user: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'One editor name or IP address. Names are case-sensitive after the first letter. Omit or pass "" for all editors.',
      ),
    tag: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'One wiki-defined change tag as spelled in tags[], such as "mw-reverted". Omit or pass "" for all edits.',
      ),
    title: z
      .string()
      .describe(
        'Article title (URL-decoded), e.g. "Great Seattle Fire" or "2026 FIFA World Cup final", or a Wikipedia article URL (/wiki/<title>, /<variant>/<title>, or /w/index.php?title=<title>). Redirects are followed automatically and a trailing #fragment is accepted; the characters < > [ ] { } and | cannot appear in a Wikipedia page name.',
      ),
    start: z
      .string()
      .optional()
      .describe(
        'Inclusive lower UTC bound. Use YYYY-MM-DD (T00:00:00Z) or an ISO 8601 timestamp with Z, ±HH:MM or ±HHMM. A nonzero fraction rounds up to the next whole second, which must still have a four-digit UTC year. Omit or pass "" for no lower bound.',
      ),
    end: z
      .string()
      .optional()
      .describe(
        'Inclusive upper UTC bound. Use YYYY-MM-DD (the entire day, through T23:59:59Z at edit precision) or an ISO 8601 timestamp with Z, ±HH:MM or ±HHMM. Must be on or after start before rounding. Fractional seconds round down. Omit or pass "" for no upper bound.',
      ),
    direction: z
      .enum(REVISION_DIRECTIONS)
      .default('older')
      .describe('Traversal order: "older" (default, newest-first) or "newer" (oldest-first).'),
    limit: z
      .number()
      .int()
      .min(1)
      .default(PAGE_DEFAULT_LIMIT)
      .describe(
        `Revisions per page (default ${PAGE_DEFAULT_LIMIT}). Positive integers above ${PAGE_MAX_LIMIT} are clamped with a notice; limit may change between cursor pages. Ignored when count_by is set.`,
      ),
    count_by: z
      .enum(REVISION_COUNT_GRANULARITIES)
      .optional()
      .describe(
        'Aggregate edits per UTC "day" (YYYY-MM-DD) or "month" (YYYY-MM) instead of returning individual revision rows. Omit or pass "" for individual revision rows. Zero-edit periods are omitted, revisions is returned as [], and limit is ignored.',
      ),
    cursor: z
      .string()
      .optional()
      .describe(
        'Opaque next_cursor from the previous page. Bound to title, language, user, tag, start, end, direction and count_by. Omit or pass "" for the first page.',
      ),
    language: readLanguageInput.describe(
      'Wikipedia language edition code (default "en", or the edition in a Wikipedia article URL passed as title). Examples: "fr", "de", "ja", "simple".',
    ),
  }),
  output: OutputSchema,

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        "Near-match title resolution (naming requested and matched titles), guidance when no revisions exist in the requested window, when limit was clamped to the 500-revision page cap, when a single count_by period exceeds the 20-request per-call cap and continues on next_cursor, or when a URL's oldid parameter was ignored.",
      ),
  },
  enrichmentTrailer: {
    // Near-match notices quote caller and matched title text.
    notice: { render: quotedNotice },
  },

  errors: [
    {
      reason: 'invalid_user',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Wikipedia rejected the editor name (baduser).',
      recovery: 'Pass a single editor name from revisions or omit user.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_language',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The language is not a valid BCP 47 code, names a Wikipedia edition that does not exist, or conflicts with the edition in a Wikipedia article URL.',
      recovery: 'Use a valid Wikipedia language code such as "en", "fr", "de", or "ja".',
    },
    {
      reason: 'invalid_title',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The title can name no page: it contains characters MediaWiki forbids in a page name, is a Special: or Media: title in any edition\'s spelling, is an interwiki link such as "wikt:cat", or is a malformed or unsupported Wikipedia URL (non-edition/non-Wikipedia host, userinfo, non-default port, missing title, or Special:Permalink).',
      recovery:
        'Use wikipedia_search_articles to find the exact article title and pass it verbatim.',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No Wikipedia article exists for the given title, or the title is blank.',
      recovery:
        'Use wikipedia_search_articles to discover the correct article title and try again.',
    },
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A date or timestamp is invalid, start is after end, a UTC bound falls outside years 0000–9999 after rounding, or MediaWiki rejected the timestamp.',
      recovery:
        'Pass YYYY-MM-DD dates or ISO 8601 timestamps with Z, ±HH:MM or ±HHMM. Keep start on or before end. Both bounds must have a four-digit UTC year after rounding start up and end down to whole seconds.',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The cursor is malformed, does not match this title, language, date range, user, tag, direction or count_by mode, or was rejected upstream (badcontinue).',
      recovery:
        'Pass the previous next_cursor unchanged with the same title, language, start, end, user, tag, direction and count_by, or omit cursor to start over.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const { direction, limit, count_by } = input;
    const filters = {
      ...(input.user && { user: input.user }),
      ...(input.tag && { tag: input.tag }),
    };
    if (input.cursor && input.title.includes('/'))
      assertRevisionCursorFilters(input.cursor, filters, ctx);
    const svc = getWikipediaService();
    const resolved = await resolveTitleUrl(
      svc,
      {
        title: input.title,
        language: input.language,
        supportsVariant: false,
        supportsRevisionId: false,
      },
      ctx,
    );
    if (!resolved.ok) {
      if (resolved.reason === 'invalid_title') {
        throw ctx.fail('invalid_title', resolved.message, resolved.data);
      }
      throw ctx.fail('invalid_language', resolved.message, resolved.data);
    }
    const { title, language, oldidIgnored } = resolved;

    if (isMalformedLanguage(language)) {
      throw ctx.fail(
        'invalid_language',
        `Invalid language code "${language}". Use a BCP 47 language code such as "fr", "de", or "ja".`,
        { language },
      );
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

    const range = parseRevisionDateRange(input.start, input.end);
    if (!range.ok) {
      throw ctx.fail('invalid_date_range', range.message, {
        ...(input.start !== undefined && { start: input.start }),
        ...(input.end !== undefined && { end: input.end }),
      });
    }

    // Validate cursor eagerly before any edition or article network lookup.
    const cursor = input.cursor || undefined;
    if (cursor) {
      const binding = {
        title,
        language,
        direction,
        start: range.start,
        end: range.end,
        ...filters,
      };
      if (count_by) {
        decodeRevisionsCountCursor(cursor, { ...binding, countBy: count_by }, ctx);
      } else {
        decodeRevisionsCursor(cursor, binding, ctx);
      }
    }

    if (await svc.isUnknownEdition(language, ctx)) {
      throw ctx.fail(
        'invalid_language',
        `Language edition "${language}" does not exist on Wikipedia. Use a valid Wikipedia language code such as "fr", "de", or "ja".`,
        { language },
      );
    }

    ctx.log.info('Fetching revisions', {
      title,
      language,
      direction,
      start: range.start,
      end: range.end,
      limit,
      ...(count_by && { countBy: count_by }),
      hasCursor: Boolean(cursor),
    });

    let result: Awaited<ReturnType<typeof svc.getRevisions>>;
    try {
      result = await svc.getRevisions(
        {
          title,
          language,
          start: input.start,
          end: input.end,
          ...filters,
          direction,
          limit,
          ...(count_by && { countBy: count_by }),
          cursor,
        },
        ctx,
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

    // `notice` is last-wins, so combine all applicable notices into one call.
    const notices: string[] = [];
    if (result.matchedTitle) notices.push(matchedTitleNotice(title, result.matchedTitle));
    if (oldidIgnored) notices.push(OLDID_REVISIONS_NOTICE);
    if (!result.countBy && result.requestedLimit > result.appliedLimit) {
      notices.push(
        `Requested limit ${result.requestedLimit} was clamped to ${result.appliedLimit} revisions per page.`,
      );
    }
    const partialBucket = result.counts?.[0];
    if (result.countPeriodPartial && partialBucket) {
      notices.push(
        `Reached the ${REVISION_COUNT_MAX_REQUESTS}-request per-call cap inside period ${partialBucket.date}; the count for ${partialBucket.date} is partial on this page. Pass next_cursor to continue counting remaining edits.`,
      );
    }
    const isEmpty = result.countBy
      ? (result.counts?.length ?? 0) === 0 && !result.nextCursor
      : result.revisions.length === 0;
    if (range.empty) {
      notices.push(
        'Revision timestamps have one-second precision. The requested window contains no whole second, so the rounded start falls after the rounded end.',
      );
    }
    if (isEmpty && (result.user || result.tag)) {
      const names = [
        result.user && `user "${result.user}"`,
        result.tag && `tag "${result.tag}"`,
      ].filter(Boolean);
      notices.push(
        `No revisions matched ${names.join(' and ')}${result.start || result.end ? ' in the requested window' : ''}.`,
      );
      if (result.user) notices.push('Editor names are case-sensitive after the first letter.');
    } else if (isEmpty && !range.empty) {
      notices.push(result.start || result.end ? EMPTY_WINDOW_NOTICE : EMPTY_HISTORY_NOTICE);
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    ctx.log.info('Revisions fetched', {
      title: result.title,
      language: result.language,
      count: result.revisions.length,
      ...(result.countBy && {
        countBy: result.countBy,
        totalEdits: result.totalEdits,
        periods: result.counts?.length ?? 0,
      }),
      hasNextCursor: Boolean(result.nextCursor),
    });

    return {
      title: result.title,
      ...(result.pageid !== undefined && { pageid: result.pageid }),
      ...(result.url && { url: result.url }),
      ...(result.redirectedFrom && { redirected_from: result.redirectedFrom }),
      ...(result.redirectSection && { redirect_section: result.redirectSection }),
      direction: result.direction,
      ...(result.user && { user: result.user }),
      ...(result.tag && { tag: result.tag }),
      ...(result.start && { start: result.start }),
      ...(result.end && { end: result.end }),
      ...(result.countBy !== undefined && { count_by: result.countBy }),
      ...(result.totalEdits !== undefined && { total_edits: result.totalEdits }),
      ...(result.counts !== undefined && { counts: result.counts }),
      revisions: result.revisions,
      ...(result.nextCursor && { next_cursor: result.nextCursor }),
      language: result.language,
    };
  },

  // Render every output field with raw integers/IDs for format-parity and CommonMark-escaped text.
  format: (result) => [{ type: 'text', text: formatRevisions(result) }],
});

/** Render a revisions page as CommonMark-safe Markdown mirroring every structuredContent field. */
function formatRevisions(result: RevisionsOutput): string {
  const lines = [`# Revisions for "${escapeMarkdown(result.title)}"`];
  const headerMeta = [`**Language:** ${result.language}`, `**Direction:** ${result.direction}`];
  if (result.pageid !== undefined) headerMeta.unshift(`**Page ID:** ${result.pageid}`);
  lines.push(headerMeta.join(' | '));
  if (result.url) lines.push(`**URL:** ${urlLink(result.url)}`);
  if (result.redirected_from) {
    lines.push(`**Redirected from:** ${escapeMarkdown(result.redirected_from)}`);
  }
  if (result.redirect_section) {
    lines.push(`**Redirect section:** ${escapeMarkdown(result.redirect_section)}`);
  }
  if (result.start) lines.push(`**Start:** ${result.start}`);
  if (result.end) lines.push(`**End:** ${result.end}`);
  if (result.user) lines.push(`**Editor filter:** ${escapeMarkdown(result.user)}`);
  if (result.tag) lines.push(`**Tag filter:** ${escapeMarkdown(result.tag)}`);
  if (result.count_by !== undefined) lines.push(`**Count by:** ${result.count_by}`);
  if (result.total_edits !== undefined) lines.push(`**Total edits:** ${result.total_edits}`);
  if (result.revisions.length > 0 || result.count_by === undefined) {
    lines.push(`**Revisions returned:** ${result.revisions.length}`);
  }
  if (result.next_cursor) lines.push(`**Next cursor:** ${result.next_cursor}`);

  if (result.counts && result.counts.length > 0) {
    lines.push('');
    for (const bucket of result.counts) {
      lines.push(`- ${escapeMarkdown(bucket.date)}: ${bucket.edits}`);
    }
  }

  if (result.revisions.length > 0) {
    lines.push('');
    for (const rev of result.revisions) {
      const meta = [`**${rev.revision_id}** (${rev.timestamp})`];
      if (rev.parent_id !== undefined) meta.push(`Parent: ${rev.parent_id}`);
      if (rev.user !== undefined) meta.push(`User: ${escapeMarkdown(rev.user)}`);
      if (rev.user_hidden) meta.push('user_hidden: true');
      if (rev.size !== undefined) meta.push(`Size: ${rev.size} bytes`);
      if (rev.minor) meta.push('minor');
      lines.push(`- ${meta.join(' | ')}`);

      if (rev.comment !== undefined) {
        if (rev.comment === '') {
          lines.push('  Comment: (empty)');
        } else {
          const escaped = escapeMarkdown(rev.comment)
            .split('\n')
            .map((line, index) => (index === 0 ? `  Comment: ${line}` : line ? `  ${line}` : line))
            .join('\n');
          lines.push(escaped);
        }
      }
      if (rev.comment_hidden) {
        lines.push('  comment_hidden: true');
      }
      if (rev.tags?.length) {
        lines.push(`  Tags: ${rev.tags.map(escapeMarkdown).join(', ')}`);
      }
    }
  }

  return lines.join('\n');
}
