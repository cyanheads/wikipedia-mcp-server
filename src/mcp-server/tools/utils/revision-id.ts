/**
 * @fileoverview Shared historical read input, permalink output, and pending-review output helpers.
 * @module mcp-server/tools/utils/revision-id
 */

import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdown, urlLink } from '@/mcp-server/tools/utils/escape-markdown.js';
import type { PendingReview } from '@/services/wikipedia/types.js';

/** Matches a positive base-10 integer with no leading zeros. */
const POSITIVE_INT_STRING = /^[1-9]\d*$/;

/** Only the standard Wikipedia routing has a known permalink path. */
export const revisionUrlOutput = z
  .string()
  .optional()
  .describe(
    'Permanent link to the reported revision_id. Absent when the revision is unknown or the server uses a fixed base URL.',
  );

/**
 * Optional FlaggedRevs pending-review metadata shared by `wikipedia_get_article`,
 * `wikipedia_get_sections`, and `wikipedia_get_references`.
 */
export const pendingReviewOutput = z
  .object({
    since: z
      .string()
      .describe('ISO 8601 UTC timestamp of the oldest unreviewed edit waiting for review.'),
    reviewed_revision_id: z
      .string()
      .describe(
        'ID of the latest reviewed (stable) revision. Pass as revision_id to read the reviewed text.',
      ),
    reviewed_revision_url: z
      .string()
      .optional()
      .describe(
        'Permanent link to reviewed_revision_id. Absent when the server uses a fixed base URL.',
      ),
  })
  .optional()
  .describe(
    'Present on current reads of a FlaggedRevs edition when the returned revision includes unreviewed edits newer than the latest reviewed revision. Absent when the page is fully reviewed, has never been reviewed, is on a non-FlaggedRevs edition, was read at an explicit revision_id, or when the optional lookup was unavailable.',
  );

/** Wire-format shape of {@link pendingReviewOutput} when present. */
export type PendingReviewOutput = NonNullable<z.infer<typeof pendingReviewOutput>>;

/** Map service-layer {@link PendingReview} to the snake_case tool output object. */
export function toPendingReviewOutput(pendingReview: PendingReview): PendingReviewOutput {
  return {
    since: pendingReview.since,
    reviewed_revision_id: pendingReview.reviewedRevisionId,
    ...(pendingReview.reviewedRevisionUrl && {
      reviewed_revision_url: pendingReview.reviewedRevisionUrl,
    }),
  };
}

/**
 * Render {@link PendingReviewOutput} as Markdown lines for `format()`, using independent presence
 * checks so every populated field reaches `content[]` and passes `format-parity`.
 */
export function formatPendingReviewLines(pendingReview: PendingReviewOutput | undefined): string[] {
  if (!pendingReview) return [];
  const lines: string[] = [];
  if (pendingReview.since) {
    lines.push(`**Pending review since:** ${escapeMarkdown(pendingReview.since)}`);
  }
  if (pendingReview.reviewed_revision_id) {
    lines.push(`**Reviewed revision ID:** ${escapeMarkdown(pendingReview.reviewed_revision_id)}`);
  }
  if (pendingReview.reviewed_revision_url) {
    lines.push(`**Reviewed revision URL:** ${urlLink(pendingReview.reviewed_revision_url)}`);
  }
  return lines;
}

/**
 * Optional `revision_id` input shared by `wikipedia_get_article`, `wikipedia_get_sections`, and
 * `wikipedia_get_references`. Accepts either a positive safe integer or a decimal string so a
 * `revision_id` string returned by any read tool or `wikipedia_get_revisions` chains directly back.
 */
export const revisionIdInputField = z
  .union([
    z.number().int().positive().describe('Positive integer MediaWiki revision ID.'),
    z
      .string()
      .regex(POSITIVE_INT_STRING)
      .describe('Positive integer MediaWiki revision ID as a decimal string.'),
  ])
  .optional()
  .describe(
    'Historical revision ID to read instead of the current revision (from wikipedia_get_revisions or a prior read). When title is a Wikipedia URL with ?oldid=…, revision_id defaults to that revision and must match if supplied.',
  );

/**
 * Validate and normalize a caller-supplied `revision_id` to a positive safe integer, or `undefined`
 * when omitted. Throws `ValidationError` (`reason: 'invalid_revision_id'`) for strings whose digits
 * exceed `Number.MAX_SAFE_INTEGER` or any non-positive/unsafe numeric value.
 */
export function parseRevisionId(
  raw: number | string | undefined,
  field: 'revision_id' | 'from_revision_id' | 'to_revision_id' = 'revision_id',
): number | undefined {
  if (raw === undefined) return undefined;
  const parsed =
    typeof raw === 'number' ? raw : POSITIVE_INT_STRING.test(raw) ? Number(raw) : Number.NaN;
  if (
    !Number.isSafeInteger(parsed) ||
    parsed <= 0 ||
    (typeof raw === 'string' && String(parsed) !== raw)
  ) {
    throw validationError(
      `Invalid ${field} "${String(raw)}". Provide a positive safe integer MediaWiki revision ID.`,
      { reason: 'invalid_revision_id', revisionId: raw },
    );
  }
  return parsed;
}
