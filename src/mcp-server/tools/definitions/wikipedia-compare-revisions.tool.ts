/**
 * @fileoverview Compare Wikipedia wikitext revisions by whole unified hunks.
 * @module mcp-server/tools/definitions/wikipedia-compare-revisions.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdown, quotedNotice, urlLink } from '@/mcp-server/tools/utils/escape-markdown.js';
import { readLanguageInput } from '@/mcp-server/tools/utils/language-input.js';
import { parseRevisionId, revisionIdInputField } from '@/mcp-server/tools/utils/revision-id.js';
import { resolveTitleUrl } from '@/mcp-server/tools/utils/title-url.js';
import { comparisonCursor } from '@/services/wikipedia/revision-comparison.js';
import { fenceCodeBlock } from '@/services/wikipedia/text-blocks.js';
import {
  getWikipediaService,
  isMalformedLanguage,
  matchedTitleNotice,
  PAGE_DEFAULT_LIMIT,
  PAGE_MAX_LIMIT,
} from '@/services/wikipedia/wikipedia-service.js';

const revision = z.object({
  revision_id: z.string().describe('Revision ID as a decimal string.'),
  timestamp: z.string().describe('Time the edit was saved, in UTC.'),
  size: z.number().int().describe('Wikitext size in bytes.'),
  user: z.string().optional().describe('Editor name or IP address, when visible.'),
  user_hidden: z.boolean().optional().describe('True when Wikipedia has hidden the editor.'),
  comment: z
    .string()
    .optional()
    .describe('Visible edit summary, including an empty string when left blank.'),
  comment_hidden: z
    .boolean()
    .optional()
    .describe('True when Wikipedia has hidden the edit summary.'),
});

function revisionLines(label: string, side: z.infer<typeof revision>) {
  const lines = [`**${label}:** ${side.revision_id} | ${side.timestamp} | ${side.size} bytes`];
  if (side.user !== undefined) lines.push(`User: ${escapeMarkdown(side.user)}`);
  if (side.user_hidden) lines.push('user_hidden: true');
  if (side.comment !== undefined)
    lines.push(`Comment: ${side.comment === '' ? '(empty)' : escapeMarkdown(side.comment)}`);
  if (side.comment_hidden) lines.push('comment_hidden: true');
  return lines;
}

/** Compare an explicit pair or show what changed in one edit. */
export const wikipediaCompareRevisions = tool('wikipedia_compare_revisions', {
  title: 'Compare Wikipedia Revisions',
  description:
    'Show what changed in the wikitext of a Wikipedia article, including edits hidden by rendered text. Pass to_revision_id from wikipedia_get_revisions to compare with the previous revision, or supply both IDs in the desired order. Both must belong to the same article. The first edit compares against empty text. Each page returns whole unified diff hunks with context, additions (+) and removals (-). Use wikipedia_get_article for rendered text.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    title: z
      .string()
      .describe(
        'Article title or Wikipedia article URL. Redirects are followed. A URL oldid must match to_revision_id.',
      ),
    to_revision_id: revisionIdInputField
      .unwrap()
      .describe(
        'Target revision ID from wikipedia_get_revisions, as a positive safe integer or decimal string.',
      ),
    from_revision_id: revisionIdInputField.describe(
      'Source revision ID as a positive safe integer or decimal string. Omit to use the target’s predecessor or the source pinned by cursor.',
    ),
    limit: z
      .number()
      .int()
      .positive()
      .default(PAGE_DEFAULT_LIMIT)
      .describe(
        `Whole hunks per page (default ${PAGE_DEFAULT_LIMIT}). Values above ${PAGE_MAX_LIMIT} are clamped with a notice.`,
      ),
    cursor: z
      .string()
      .optional()
      .describe(
        'Pass next_cursor unchanged with the same title, edition and revision pair. Omit or pass "" for the first page.',
      ),
    language: readLanguageInput,
  }),
  output: z.object({
    title: z.string().describe('Canonical title of the compared article.'),
    url: z.string().optional().describe('Article URL. Omitted on a fixed host.'),
    from: revision
      .optional()
      .describe('Source edit. Absent when comparing the first edit against empty text.'),
    to: revision.describe('Target edit.'),
    total_changes: z.number().int().describe('Total number of diff hunks across all pages.'),
    changes: z
      .array(
        z
          .object({
            from_line: z
              .number()
              .int()
              .describe('Source starting line from the unified hunk header.'),
            to_line: z
              .number()
              .int()
              .describe('Target starting line from the unified hunk header.'),
            diff: z
              .string()
              .describe('Wikitext hunk including its @@ header, context, additions and deletions.'),
          })
          .describe('One complete unified diff hunk.'),
      )
      .describe('Hunks on this page, in source order. Empty for identical content.'),
    next_cursor: z
      .string()
      .optional()
      .describe(
        'Continuation pinned to both revisions and their article. Omitted on the final page.',
      ),
    language: z.string().describe('Wikipedia edition queried.'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe('First edit, identical content, near-match title or clamped limit.'),
  },
  enrichmentTrailer: { notice: { render: quotedNotice } },
  errors: [
    {
      reason: 'invalid_language',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The edition is unknown, malformed or conflicts with a URL.',
      recovery: 'Use a valid Wikipedia edition matching the article URL.',
    },
    {
      reason: 'invalid_title',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The title or article URL cannot identify a Wikipedia page.',
      recovery: 'Pass the title from wikipedia_search_articles verbatim.',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The title is blank or the article is missing.',
      recovery: 'Use wikipedia_search_articles to find the article title.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_revision_id',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A revision ID is invalid or to_revision_id conflicts with a URL oldid.',
      recovery:
        'Pass positive safe integers from wikipedia_get_revisions and remove any conflicting oldid.',
      thrownBy: 'service',
    },
    {
      reason: 'revision_mismatch',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A revision belongs to another article.',
      recovery: 'Choose both IDs from wikipedia_get_revisions for this article.',
      thrownBy: 'service',
    },
    {
      reason: 'revision_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'The source or target text is missing, hidden or could not be verified.',
      recovery:
        'Retry transient failures. For hidden or missing text, omit cursor and choose two visible revisions from wikipedia_get_revisions.',
      thrownBy: 'service',
    },
    {
      reason: 'invalid_cursor',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The cursor is malformed, past the final hunk or conflicts with the pair, article or edition.',
      recovery:
        'Pass next_cursor unchanged with the same article, edition and revision pair, or omit cursor to restart.',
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
        supportsVariant: false,
        supportsRevisionId: true,
        revisionId: input.to_revision_id,
      },
      ctx,
    );
    if (!resolved.ok) {
      if (resolved.reason === 'invalid_title')
        throw ctx.fail('invalid_title', resolved.message, resolved.data);
      throw ctx.fail('invalid_language', resolved.message, resolved.data);
    }
    const { title, language } = resolved;
    const query = {
      title,
      language,
      toRevisionId: resolved.revisionId,
      fromRevisionId: parseRevisionId(input.from_revision_id, 'from_revision_id'),
      limit: Math.min(input.limit, PAGE_MAX_LIMIT),
      cursor: input.cursor,
    };
    comparisonCursor(query, ctx);
    if (isMalformedLanguage(language) || (await svc.isUnknownEdition(language, ctx)))
      throw ctx.fail('invalid_language', 'Use a valid Wikipedia language edition.', { language });
    const result = await svc.compareRevisions(query, ctx);
    const notices: string[] = [];
    if (result.matchedTitle) notices.push(matchedTitleNotice(title, result.matchedTitle));
    if (!result.from)
      notices.push('This is the first revision. The comparison starts from empty text.');
    if (result.totalChanges === 0) notices.push('The compared texts are identical.');
    if (input.limit > query.limit)
      notices.push(`Requested limit ${input.limit} was clamped to ${query.limit} hunks per page.`);
    if (notices.length) ctx.enrich.notice(notices.join(' '));
    return {
      title: result.title,
      language,
      ...(result.url && { url: result.url }),
      ...(result.from && { from: result.from }),
      to: result.to,
      total_changes: result.totalChanges,
      changes: result.changes,
      ...(result.nextCursor && { next_cursor: result.nextCursor }),
    };
  },
  format(result) {
    const lines = [
      `# Wikitext changes for "${escapeMarkdown(result.title)}"`,
      `**Language:** ${result.language}`,
    ];
    if (result.url) lines.push(`**URL:** ${urlLink(result.url)}`);
    if (result.from) lines.push(...revisionLines('From', result.from));
    lines.push(...revisionLines('To', result.to), `**Total changes:** ${result.total_changes}`);
    if (result.next_cursor) lines.push(`**Next cursor:** ${result.next_cursor}`);
    for (const change of result.changes) {
      lines.push(
        '',
        `**Lines:** ${change.from_line} → ${change.to_line}`,
        '',
        fenceCodeBlock(change.diff.endsWith('\n') ? change.diff.slice(0, -1) : change.diff, 'diff'),
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
