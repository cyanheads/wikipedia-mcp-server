/**
 * @fileoverview Pure MediaWiki revision-history domain helpers — date/timestamp parsing and
 * UTC normalization, direction-to-rvstart/rvend mapping, UTC period bucketing and boundary
 * resume helpers, opaque `wikipedia_revisions_v1` / `wikipedia_revisions_count_v1` cursor
 * encoding/decoding, and raw revision entry normalization.
 * @module services/wikipedia/revisions
 */

import { z } from '@cyanheads/mcp-ts-core';
import { McpError, serviceUnavailable, validationError } from '@cyanheads/mcp-ts-core/errors';
import { decodeCursor, encodeCursor, type RequestContext } from '@cyanheads/mcp-ts-core/utils';
import type {
  ActionRevisionItemRaw,
  RevisionCountGranularity,
  RevisionDirection,
  RevisionEntry,
  RevisionFilters,
} from './types.js';

/** Valid traversal directions for `prop=revisions` (`rvdir`). */
export const REVISION_DIRECTIONS: readonly [RevisionDirection, ...RevisionDirection[]] = [
  'older',
  'newer',
];

/** Valid aggregation granularities for `wikipedia_get_revisions` `count_by`. */
export const REVISION_COUNT_GRANULARITIES: readonly [
  RevisionCountGranularity,
  ...RevisionCountGranularity[],
] = ['day', 'month'];

/** Maximum upstream `prop=revisions` requests per `count_by` call (≤10,000 edits at 500/page). */
export const REVISION_COUNT_MAX_REQUESTS = 20;

/** Maximum accepted length for a caller-supplied date or ISO 8601 timestamp string. */
const MAX_BOUND_LENGTH = 64;

const BARE_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:([Zz])|([+-])(\d{2}):?(\d{2}))$/;
const UTC_ISO_SECOND_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;
const REVISION_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?[Zz]$/;

/** Validate calendar date and clock time from a regex match with `(Y, M, D, h, m, s)` groups 1–6. */
function isValidCalendarTimestamp(match: RegExpExecArray): boolean {
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  return isRealCalendarDate(year, month, day) && hour <= 23 && minute <= 59 && second <= 59;
}

/** Validate an exact `YYYY-MM-DDTHH:MM:SSZ` UTC calendar timestamp. */
function isValidUtcIsoSecond(value: string): boolean {
  const match = UTC_ISO_SECOND_RE.exec(value);
  return match !== null && isValidCalendarTimestamp(match);
}

/** Number of calendar days in `(year, month)` where `month` is 1–12. */
function daysInMonth(year: number, month: number): number {
  const date = new Date(0);
  date.setUTCFullYear(year, month, 0);
  return date.getUTCDate();
}

/** Validate real calendar `(year, month, day)`. */
function isRealCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12) return false;
  return day >= 1 && day <= daysInMonth(year, month);
}

/** Format a UTC epoch millisecond instant as `YYYY-MM-DDTHH:MM:SSZ` (returns `undefined` if year is outside 0000–9999). */
function formatUtcIsoSecond(utcMs: number): string | undefined {
  const date = new Date(utcMs);
  const year = date.getUTCFullYear();
  if (!Number.isFinite(year) || year < 0 || year > 9999) return undefined;
  const pad2 = (n: number) => String(n).padStart(2, '0');
  return `${String(year).padStart(4, '0')}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}T${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())}Z`;
}

/** Keep the exact UTC key beside the API bound. A valid start that overflows on rounding returns null. */
function revisionInstant(
  value: string,
  edge: 'start' | 'end',
): { key: string; bound: string; display: string } | null | undefined {
  if (value.length === 0 || value.length > MAX_BOUND_LENGTH) return undefined;

  const bare = BARE_DATE_RE.exec(value);
  if (bare) {
    const year = Number(bare[1]);
    const month = Number(bare[2]);
    const day = Number(bare[3]);
    if (!isRealCalendarDate(year, month, day)) return undefined;
    const bound = edge === 'start' ? `${value}T00:00:00Z` : `${value}T23:59:59Z`;
    // A bare end includes the entire UTC day, even the fraction after its last edit time.
    return {
      key: `${bound}${edge === 'start' ? '000000000' : '999999999'}`,
      bound,
      display: bound,
    };
  }

  const dt = ISO_DATETIME_RE.exec(value);
  if (!dt) return undefined;

  const year = Number(dt[1]);
  const month = Number(dt[2]);
  const day = Number(dt[3]);
  const hour = Number(dt[4]);
  const minute = Number(dt[5]);
  const second = Number(dt[6]);

  if (!isRealCalendarDate(year, month, day)) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;

  let offsetMinutes = 0;
  if (!dt[8]) {
    const sign = dt[9] === '-' ? -1 : 1;
    const tzHour = Number(dt[10]);
    const tzMinute = Number(dt[11]);
    if (tzHour > 23 || tzMinute > 59) return undefined;
    offsetMinutes = sign * (tzHour * 60 + tzMinute);
  }

  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  const utcMs = date.getTime() - offsetMinutes * 60_000;
  const whole = formatUtcIsoSecond(utcMs);
  if (!whole) return undefined;
  const fraction = (dt[7] ?? '').padEnd(9, '0');
  const fractional = fraction !== '000000000';
  const bound = edge === 'start' && fractional ? formatUtcIsoSecond(utcMs + 1000) : whole;
  return bound ? { key: `${whole}${fraction}`, bound, display: fractional ? value : whole } : null;
}

/** Result of parsing and validating optional revision `start` and `end` bounds. */
export type RevisionDateRangeResult =
  { ok: true; start?: string; end?: string; empty?: true } | { ok: false; message: string };

/**
 * Parse and validate optional revision `start` and `end` bounds.
 *
 * Empty strings are omitted. Compare exact instants before rounding to distinguish an
 * inverted interval from a valid interval that contains no whole second.
 */
export function parseRevisionDateRange(
  start: string | undefined,
  end: string | undefined,
): RevisionDateRangeResult {
  const lower = start ? revisionInstant(start, 'start') : undefined;
  if (lower === null) {
    return {
      ok: false,
      message:
        'Rounding the start up would exceed the last supported UTC second. Use a start at or before 9999-12-31T23:59:59Z.',
    };
  }
  if (start && !lower) {
    return {
      ok: false,
      message: `Invalid start bound "${start}". Use a real YYYY-MM-DD date or an ISO 8601 timestamp with UTC "Z" or an explicit ±HH:MM offset.`,
    };
  }

  const upper = end ? revisionInstant(end, 'end') : undefined;
  if (end && !upper) {
    return {
      ok: false,
      message: `Invalid end bound "${end}". Use a real YYYY-MM-DD date or an ISO 8601 timestamp with UTC "Z" or an explicit ±HH:MM offset.`,
    };
  }

  if (lower && upper && lower.key > upper.key) {
    return {
      ok: false,
      message: `Start bound "${lower.display}" must be on or before end bound "${upper.display}".`,
    };
  }

  return {
    ok: true,
    ...(lower && { start: lower.bound }),
    ...(upper && { end: upper.bound }),
    ...(lower && upper && lower.bound > upper.bound && { empty: true as const }),
  };
}

/**
 * Map normalized UTC `[start, end]` bounds onto MediaWiki's `rvstart` / `rvend` query parameters
 * for the requested traversal `direction`.
 *
 * MediaWiki treats `rvstart` as the timestamp where enumeration begins and `rvend` as where it
 * stops: for `older` (newest-first), `rvstart` is the newer (`end`) bound and `rvend` is the older
 * (`start`) bound; for `newer` (oldest-first), `rvstart` is `start` and `rvend` is `end`.
 */
export function mapRevisionBounds(
  direction: RevisionDirection,
  start: string | undefined,
  end: string | undefined,
): { rvstart?: string; rvend?: string } {
  if (direction === 'older') {
    return {
      ...(end && { rvstart: end }),
      ...(start && { rvend: start }),
    };
  }
  return {
    ...(start && { rvstart: start }),
    ...(end && { rvend: end }),
  };
}

/**
 * Extract the UTC period label (`YYYY-MM-DD` or `YYYY-MM`) from a raw MediaWiki revision
 * timestamp, throwing `ServiceUnavailable` when a revision lacks a valid UTC timestamp rather than
 * silently dropping or fabricating counts.
 */
export function revisionPeriodKey(
  raw: ActionRevisionItemRaw,
  granularity: RevisionCountGranularity,
): string {
  const match =
    typeof raw.timestamp === 'string' ? REVISION_TIMESTAMP_RE.exec(raw.timestamp) : null;
  if (!match || !isValidCalendarTimestamp(match)) {
    throw serviceUnavailable(
      'Wikipedia revisions API returned a revision with no valid timestamp.',
    );
  }
  return granularity === 'day' ? `${match[1]}-${match[2]}-${match[3]}` : `${match[1]}-${match[2]}`;
}

/**
 * Accumulate raw MediaWiki revision timestamps into `buckets` in arrival order.
 * Throws `ServiceUnavailable` if any entry lacks a valid UTC timestamp.
 */
export function accumulateRevisionCounts(
  rawRevisions: readonly ActionRevisionItemRaw[],
  granularity: RevisionCountGranularity,
  buckets: Map<string, number>,
): void {
  for (const raw of rawRevisions) {
    const key = revisionPeriodKey(raw, granularity);
    buckets.set(key, (buckets.get(key) ?? 0) + 1);
  }
}

/**
 * Compute the inclusive UTC boundary second at which the next `count_by` call starts to count
 * `period` cleanly from its leading edge in `direction`:
 * - `older`: `YYYY-MM-DDT23:59:59Z` (day) or `YYYY-MM-<lastDay>T23:59:59Z` (month)
 * - `newer`: `YYYY-MM-DDT00:00:00Z` (day) or `YYYY-MM-01T00:00:00Z` (month)
 */
export function periodResumeBoundary(
  period: string,
  granularity: RevisionCountGranularity,
  direction: RevisionDirection,
): string {
  if (granularity === 'day') {
    return direction === 'older' ? `${period}T23:59:59Z` : `${period}T00:00:00Z`;
  }
  if (direction === 'newer') {
    return `${period}-01T00:00:00Z`;
  }
  const year = Number(period.slice(0, 4));
  const month = Number(period.slice(5, 7));
  const lastDay = String(daysInMonth(year, month)).padStart(2, '0');
  return `${period}-${lastDay}T23:59:59Z`;
}

/**
 * Map normalized UTC `[start, end]` bounds plus an optional `resumeAt` boundary override onto
 * MediaWiki's `rvstart` / `rvend` query parameters for `count_by` mode.
 *
 * Clamps `resumeAt` inside the caller's `[start, end]` window so resumed calls never cross the
 * original requested bounds even when sub-day or sub-month timestamps were supplied.
 */
export function mapCountRevisionBounds(
  direction: RevisionDirection,
  start: string | undefined,
  end: string | undefined,
  resumeAt: string | undefined,
): { rvstart?: string; rvend?: string } {
  if (!resumeAt) return mapRevisionBounds(direction, start, end);
  if (direction === 'older') {
    let rvstart = end && resumeAt > end ? end : resumeAt;
    if (start && rvstart < start) rvstart = start;
    return {
      rvstart,
      ...(start && { rvend: start }),
    };
  }
  let rvstart = start && resumeAt < start ? start : resumeAt;
  if (end && rvstart > end) rvstart = end;
  return {
    rvstart,
    ...(end && { rvend: end }),
  };
}

const RevisionsCursorBaseFields = {
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  title: z.string().min(1),
  resolvedTitle: z.string().min(1).optional(),
  user: z.string().min(1).optional(),
  tag: z.string().min(1).optional(),
  language: z.string().min(1),
  direction: z.enum(REVISION_DIRECTIONS),
  start: z.string().min(1).optional(),
  end: z.string().min(1).optional(),
};

/** Opaque continuation payload bound to a `wikipedia_get_revisions` query (independent of `limit`). */
const RevisionsCursorSchema = z.strictObject({
  kind: z.literal('wikipedia_revisions_v1'),
  ...RevisionsCursorBaseFields,
  rvcontinue: z.string().min(1),
});

/** Opaque continuation payload bound to a `count_by` query resuming at a UTC period boundary. */
const RevisionsCountBoundaryCursorSchema = z.strictObject({
  kind: z.literal('wikipedia_revisions_count_v1'),
  ...RevisionsCursorBaseFields,
  countBy: z.enum(REVISION_COUNT_GRANULARITIES),
  resumeAt: z.string().refine(isValidUtcIsoSecond),
});

/** Opaque continuation payload bound to a `count_by` query continuing an oversized single period. */
const RevisionsCountContinueCursorSchema = z.strictObject({
  kind: z.literal('wikipedia_revisions_count_v1'),
  ...RevisionsCursorBaseFields,
  countBy: z.enum(REVISION_COUNT_GRANULARITIES),
  rvcontinue: z.string().min(1),
});

const RevisionsCountCursorSchema = z.union([
  RevisionsCountBoundaryCursorSchema,
  RevisionsCountContinueCursorSchema,
]);

type RevisionsCursorPayload = z.infer<typeof RevisionsCursorSchema>;
type RevisionsCountCursorPayload = z.infer<typeof RevisionsCountCursorSchema>;

/** Inputs used to mint a `wikipedia_revisions_v1` continuation cursor. */
export type EncodeRevisionsCursorInput = RevisionFilters & {
  title: string;
  resolvedTitle?: string;
  language: string;
  direction: RevisionDirection;
  start?: string;
  end?: string;
  rvcontinue: string;
  /** Applied page size of the issuing page (recorded for PaginationState envelope; never compared on decode). */
  limit?: number;
};

/** Inputs used to mint a `wikipedia_revisions_count_v1` continuation cursor. */
export type EncodeRevisionsCountCursorInput = RevisionFilters & {
  title: string;
  resolvedTitle?: string;
  language: string;
  direction: RevisionDirection;
  start?: string;
  end?: string;
  countBy: RevisionCountGranularity;
  /** Recorded for the PaginationState envelope; never compared on decode. */
  limit?: number;
} & ({ resumeAt: string; rvcontinue?: never } | { rvcontinue: string; resumeAt?: never });

/** Request parameters that a `wikipedia_revisions_v1` cursor must match on decode. */
export type RevisionsCursorBinding = RevisionFilters & {
  title: string;
  language: string;
  direction: RevisionDirection;
  start?: string | undefined;
  end?: string | undefined;
};

/** Request parameters that a `wikipedia_revisions_count_v1` cursor must match on decode. */
export type RevisionsCountCursorBinding = RevisionsCursorBinding & {
  countBy: RevisionCountGranularity;
};

/** Decoded continuation target for a `count_by` revisions query. */
export type DecodedRevisionsCountCursor =
  { mode: 'boundary'; resumeAt: string } | { mode: 'continue'; rvcontinue: string };

const CURSOR_MALFORMED_MESSAGE =
  'The revisions cursor is malformed. Pass the previous next_cursor unchanged.';

const CURSOR_MISMATCH_MESSAGE =
  'The revisions cursor does not match this article, language, date range, user, tag, direction, or count_by mode.';

/** Decode raw base64/JSON cursor bytes, normalizing framework `invalid_cursor` errors. */
function decodeRawRevisionsCursor(cursor: string, ctx: RequestContext) {
  try {
    return decodeCursor(cursor, ctx);
  } catch (error) {
    if (!(error instanceof McpError) || error.data?.reason !== 'invalid_cursor') throw error;
    throw validationError(CURSOR_MALFORMED_MESSAGE, { reason: 'invalid_cursor' }, { cause: error });
  }
}

/** Variant URLs may need a siteinfo request before their title can be resolved. Check filters first. */
export function assertRevisionCursorFilters(
  cursor: string,
  filters: RevisionFilters,
  ctx: RequestContext,
) {
  const raw = decodeRawRevisionsCursor(cursor, ctx);
  if (raw.user !== filters.user || raw.tag !== filters.tag) {
    throw validationError(CURSOR_MISMATCH_MESSAGE, { reason: 'invalid_cursor' });
  }
}

/** Verify the common title/language/direction/bounds binding shared by row and count cursors. */
function matchesCommonCursorBinding(
  data: RevisionsCursorBinding & { resolvedTitle?: string | undefined },
  binding: RevisionsCursorBinding,
): boolean {
  const titleMatches =
    binding.title === data.title ||
    (data.resolvedTitle !== undefined && binding.title === data.resolvedTitle);
  return (
    titleMatches &&
    binding.language.toLowerCase() === data.language.toLowerCase() &&
    binding.direction === data.direction &&
    binding.user === data.user &&
    binding.tag === data.tag &&
    binding.start === data.start &&
    binding.end === data.end
  );
}

/** Encode an opaque `wikipedia_revisions_v1` continuation token wrapping upstream `rvcontinue`. */
export function encodeRevisionsCursor(input: EncodeRevisionsCursorInput): string {
  const payload: RevisionsCursorPayload = {
    kind: 'wikipedia_revisions_v1',
    offset: 0,
    limit: input.limit ?? 1,
    title: input.title,
    ...(input.resolvedTitle && input.resolvedTitle !== input.title
      ? { resolvedTitle: input.resolvedTitle }
      : {}),
    language: input.language.toLowerCase(),
    direction: input.direction,
    ...(input.start ? { start: input.start } : {}),
    ...(input.end ? { end: input.end } : {}),
    ...(input.user && { user: input.user }),
    ...(input.tag && { tag: input.tag }),
    rvcontinue: input.rvcontinue,
  };
  return encodeCursor(payload);
}

/** Encode an opaque `wikipedia_revisions_count_v1` continuation token for `count_by` mode. */
export function encodeRevisionsCountCursor(input: EncodeRevisionsCountCursorInput): string {
  const base = {
    kind: 'wikipedia_revisions_count_v1' as const,
    offset: 0,
    limit: input.limit ?? 1,
    title: input.title,
    ...(input.resolvedTitle && input.resolvedTitle !== input.title
      ? { resolvedTitle: input.resolvedTitle }
      : {}),
    language: input.language.toLowerCase(),
    direction: input.direction,
    ...(input.start ? { start: input.start } : {}),
    ...(input.end ? { end: input.end } : {}),
    ...(input.user && { user: input.user }),
    ...(input.tag && { tag: input.tag }),
    countBy: input.countBy,
  };
  const payload: RevisionsCountCursorPayload =
    input.resumeAt !== undefined
      ? { ...base, resumeAt: input.resumeAt }
      : { ...base, rvcontinue: input.rvcontinue };
  return encodeCursor(payload);
}

/**
 * Decode and verify a `wikipedia_revisions_v1` continuation cursor against the active row-mode
 * request binding (`title`, `language`, `direction`, normalized `start`/`end`), returning the
 * upstream `rvcontinue` parameter.
 *
 * Accepts either the original caller `title` or the canonical `resolvedTitle` recorded when page 1
 * followed a redirect or normalization, and never binds `limit` so callers may vary page size.
 * Rejects count-mode cursors and any malformed token or binding mismatch with
 * `ValidationError` (`reason: 'invalid_cursor'`).
 */
export function decodeRevisionsCursor(
  cursor: string,
  binding: RevisionsCursorBinding,
  ctx: RequestContext,
): string {
  const decoded = decodeRawRevisionsCursor(cursor, ctx);
  const parsed = RevisionsCursorSchema.safeParse(decoded);
  if (!parsed.success) {
    if (RevisionsCountCursorSchema.safeParse(decoded).success) {
      throw validationError(CURSOR_MISMATCH_MESSAGE, { reason: 'invalid_cursor' });
    }
    throw validationError(
      CURSOR_MALFORMED_MESSAGE,
      { reason: 'invalid_cursor' },
      { cause: parsed.error },
    );
  }

  if (!matchesCommonCursorBinding(parsed.data, binding)) {
    throw validationError(CURSOR_MISMATCH_MESSAGE, { reason: 'invalid_cursor' });
  }

  return parsed.data.rvcontinue;
}

/**
 * Decode and verify a `wikipedia_revisions_count_v1` continuation cursor against the active
 * `count_by` request binding (`title`, `language`, `direction`, normalized `start`/`end`, and
 * `countBy`), returning either the UTC boundary `resumeAt` or single-period `rvcontinue`.
 *
 * Rejects row-mode cursors, `day`↔`month` mismatches, and any malformed token or binding mismatch
 * with `ValidationError` (`reason: 'invalid_cursor'`).
 */
export function decodeRevisionsCountCursor(
  cursor: string,
  binding: RevisionsCountCursorBinding,
  ctx: RequestContext,
): DecodedRevisionsCountCursor {
  const decoded = decodeRawRevisionsCursor(cursor, ctx);
  const parsed = RevisionsCountCursorSchema.safeParse(decoded);
  if (!parsed.success) {
    if (RevisionsCursorSchema.safeParse(decoded).success) {
      throw validationError(CURSOR_MISMATCH_MESSAGE, { reason: 'invalid_cursor' });
    }
    throw validationError(
      CURSOR_MALFORMED_MESSAGE,
      { reason: 'invalid_cursor' },
      { cause: parsed.error },
    );
  }

  if (
    !matchesCommonCursorBinding(parsed.data, binding) ||
    parsed.data.countBy !== binding.countBy
  ) {
    throw validationError(CURSOR_MISMATCH_MESSAGE, { reason: 'invalid_cursor' });
  }

  return 'resumeAt' in parsed.data
    ? { mode: 'boundary', resumeAt: parsed.data.resumeAt }
    : { mode: 'continue', rvcontinue: parsed.data.rvcontinue };
}

/**
 * Normalize raw MediaWiki `revisions[]` items into {@link RevisionEntry} records.
 *
 * Preserves empty edit summaries (`comment: ""`) and zero-byte revisions (`size: 0`), omits
 * `parent_id` when `parentid` is `0` (initial revision), attaches `tags` only when non-empty
 * string entries are present in upstream order (including on revision-deleted rows, never
 * fabricating `tags: []` for empty or sparse upstream rows), and replaces revision-deleted
 * `user` / `comment` values with `user_hidden: true` / `comment_hidden: true`. Throws
 * `ServiceUnavailable` when a revision lacks a numeric `revid` or string `timestamp` rather than
 * fabricating identifiers.
 */
export function normalizeRevisionEntries(
  rawRevisions: readonly ActionRevisionItemRaw[],
): RevisionEntry[] {
  const entries: RevisionEntry[] = [];
  for (const raw of rawRevisions) {
    if (typeof raw.revid !== 'number' || !Number.isFinite(raw.revid)) {
      throw serviceUnavailable('Wikipedia revisions API returned a revision with no valid revid.');
    }
    if (typeof raw.timestamp !== 'string' || !raw.timestamp) {
      throw serviceUnavailable(
        'Wikipedia revisions API returned a revision with no valid timestamp.',
      );
    }

    const tags = Array.isArray(raw.tags)
      ? raw.tags.filter((tag): tag is string => typeof tag === 'string' && tag.length > 0)
      : [];

    const entry: RevisionEntry = {
      revision_id: String(raw.revid),
      ...(typeof raw.parentid === 'number' && raw.parentid > 0
        ? { parent_id: String(raw.parentid) }
        : {}),
      timestamp: raw.timestamp,
      ...(raw.userhidden === true
        ? { user_hidden: true }
        : typeof raw.user === 'string'
          ? { user: raw.user }
          : {}),
      ...(raw.commenthidden === true
        ? { comment_hidden: true }
        : typeof raw.comment === 'string'
          ? { comment: raw.comment }
          : {}),
      ...(typeof raw.size === 'number' && Number.isFinite(raw.size) ? { size: raw.size } : {}),
      minor: Boolean(raw.minor),
      ...(tags.length > 0 ? { tags } : {}),
    };
    entries.push(entry);
  }
  return entries;
}
