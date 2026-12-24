/**
 * @fileoverview Shared historical read input and permalink output for article citations.
 * @module mcp-server/tools/utils/revision-id
 */

import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';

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
export function parseRevisionId(raw: number | string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const parsed =
    typeof raw === 'number' ? raw : POSITIVE_INT_STRING.test(raw) ? Number(raw) : Number.NaN;
  if (
    !Number.isSafeInteger(parsed) ||
    parsed <= 0 ||
    (typeof raw === 'string' && String(parsed) !== raw)
  ) {
    throw validationError(
      `Invalid revision_id "${String(raw)}". Provide a positive safe integer MediaWiki revision ID.`,
      { reason: 'invalid_revision_id', revisionId: raw },
    );
  }
  return parsed;
}
