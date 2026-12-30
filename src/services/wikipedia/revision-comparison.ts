/**
 * @fileoverview Ordered MediaWiki source comparisons, with pagination by unified hunk.
 * @module services/wikipedia/revision-comparison
 */
import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable, validationError } from '@cyanheads/mcp-ts-core/errors';
import { decodeCursor, encodeCursor, type RequestContext } from '@cyanheads/mcp-ts-core/utils';
import { decodeEntities } from './text-characters.js';
import type { RevisionComparisonQuery } from './types.js';

const id = z.number().int().positive();
const cursorSchema = z.strictObject({
  kind: z.literal('wikipedia_compare_v1'),
  title: z.string().min(1),
  resolvedTitle: z.string().min(1),
  pageid: id,
  language: z.string().min(1),
  from: id.nullable(),
  to: id,
  offset: id,
  limit: id,
});

function invalidCursor() {
  return validationError(
    'The comparison cursor does not match this article, edition or revision pair.',
    { reason: 'invalid_cursor' },
  );
}

/** Validate before checking edition availability. Omitted from_revision_id reuses the pinned source. */
export function comparisonCursor(query: RevisionComparisonQuery, ctx: RequestContext) {
  if (!query.cursor) return;
  const parsed = cursorSchema.safeParse(decodeCursor(query.cursor, ctx));
  if (!parsed.success) throw invalidCursor();
  const pin = parsed.data;
  if (
    (query.title !== pin.title && query.title !== pin.resolvedTitle) ||
    query.language.toLowerCase() !== pin.language ||
    query.toRevisionId !== pin.to ||
    (query.fromRevisionId !== undefined && query.fromRevisionId !== pin.from)
  )
    throw invalidCursor();
  return pin;
}

function unavailable(retryable = true) {
  return serviceUnavailable(
    retryable
      ? 'Wikipedia did not return a verifiable unified comparison.'
      : 'A revision in this comparison is missing or its text is hidden.',
    { reason: 'revision_unavailable', retryable },
  );
}

const wrapper = '<tr><td colspan="4"><pre>';
const endWrapper = '</pre></td></tr>';
const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@$/;

/** Strip only the enclosing markup. A signed line containing @@ is still wikitext. */
export function parseUnifiedDiff(body: string) {
  if (body === '') return [];
  if (!body.startsWith(wrapper) || !body.endsWith(endWrapper)) throw unavailable();
  const text = decodeEntities(body.slice(wrapper.length, -endWrapper.length));
  const changes: { from_line: number; to_line: number; diff: string }[] = [];
  let start = 0;
  while (start < text.length) {
    const newline = text.indexOf('\n', start);
    if (newline === -1) throw unavailable();
    const match = header.exec(text.slice(start, newline));
    if (!match) throw unavailable();
    const from_line = Number(match[1]);
    const to_line = Number(match[3]);
    let fromRemaining = Number(match[2] ?? 1);
    let toRemaining = Number(match[4] ?? 1);
    if (!Number.isSafeInteger(from_line) || !Number.isSafeInteger(to_line)) throw unavailable();
    let end = newline + 1;
    let changed = false;
    while (end < text.length && !text.startsWith('@@', end)) {
      const sign = text[end];
      if (sign === '+' || sign === '-') changed = true;
      else if (sign !== ' ') throw unavailable();
      if (sign !== '+') fromRemaining--;
      if (sign !== '-') toRemaining--;
      const next = text.indexOf('\n', end);
      end = next === -1 ? text.length : next + 1;
    }
    if (!changed || fromRemaining !== 0 || toRemaining !== 0) throw unavailable();
    changes.push({ from_line, to_line, diff: text.slice(start, end) });
    start = end;
  }
  if (!changes.length) throw unavailable();
  return changes;
}

const sideSchema = z.object({
  pageid: id,
  title: z.string().min(1),
  revision_id: id,
  timestamp: z.iso.datetime(),
  size: z.number().int().nonnegative(),
  user: z.string().optional(),
  user_hidden: z.boolean().optional(),
  comment: z.string().optional(),
  comment_hidden: z.boolean().optional(),
});
function side(raw: Record<string, unknown>, prefix: 'from' | 'to') {
  const parsed = sideSchema.safeParse({
    pageid: raw[`${prefix}id`],
    title: raw[`${prefix}title`],
    revision_id: raw[`${prefix}revid`],
    timestamp: raw[`${prefix}timestamp`],
    size: raw[`${prefix}size`],
    user: raw[`${prefix}user`],
    user_hidden: raw[`${prefix}userhidden`],
    comment: raw[`${prefix}comment`],
    comment_hidden: raw[`${prefix}commenthidden`],
  });
  if (!parsed.success) throw unavailable();
  const {
    pageid,
    title,
    revision_id,
    timestamp,
    size,
    user,
    user_hidden,
    comment,
    comment_hidden,
  } = parsed.data;
  return {
    pageid,
    title,
    revision_id,
    metadata: {
      revision_id: String(revision_id),
      timestamp,
      size,
      ...(user_hidden ? { user_hidden: true } : user !== undefined && { user }),
      ...(comment_hidden ? { comment_hidden: true } : comment !== undefined && { comment }),
    },
  };
}

const responseSchema = z.object({
  error: z.object({ code: z.string() }).optional(),
  compare: z.record(z.string(), z.unknown()).optional(),
});
const initialRevision = z.object({
  query: z.object({
    pages: z.tuple([
      z.object({
        pageid: id,
        revisions: z.tuple([z.object({ revid: id, parentid: z.literal(0) })]),
      }),
    ]),
  }),
});

/** Resolve the pair once and pin its IDs for subsequent pages. Ownership is checked by WikipediaService. */
export async function fetchRevisionComparison(
  query: RevisionComparisonQuery,
  ctx: RequestContext,
  get: (params: Record<string, string>) => Promise<unknown>,
) {
  const pin = comparisonCursor(query, ctx);
  const source = pin ? pin.from : query.fromRevisionId;
  const target = String(query.toRevisionId);
  const response = responseSchema.safeParse(
    await get({
      action: 'compare',
      difftype: 'unified',
      prop: 'ids|diff|title|user|comment|size|timestamp',
      ...(source
        ? { fromrev: String(source), torev: target }
        : { fromrev: target, torelative: 'prev' }),
    }),
  );
  if (!response.success) throw unavailable();
  const { error, compare } = response.data;
  if (error)
    throw unavailable(!['nosuchrevid', 'missingcontent', 'permissiondenied'].includes(error.code));
  if (!compare) throw unavailable();
  if (compare.fromtexthidden || compare.totexthidden || compare.diffhidden)
    throw unavailable(false);
  if (typeof compare.body !== 'string') throw unavailable();
  const to = side(compare, 'to');
  const from = Object.keys(compare).some((key) => key.startsWith('from'))
    ? side(compare, 'from')
    : undefined;
  if (to.revision_id !== query.toRevisionId || (source && source !== from?.revision_id))
    throw unavailable();
  if (!source && from?.revision_id === to.revision_id) throw unavailable();
  if (from && (from.pageid !== to.pageid || from.title !== to.title)) {
    throw validationError('The revisions belong to different pages.', {
      reason: 'revision_mismatch',
    });
  }
  if (pin && (pin.pageid !== to.pageid || pin.from !== (from?.revision_id ?? null)))
    throw invalidCursor();
  if (!from) {
    // An omitted side alone does not prove a first edit. Check the parent independently.
    const initial = initialRevision.safeParse(
      await get({ action: 'query', prop: 'revisions', revids: target, rvprop: 'ids' }),
    );
    if (
      !initial.success ||
      initial.data.query.pages[0].pageid !== to.pageid ||
      initial.data.query.pages[0].revisions[0].revid !== to.revision_id
    )
      throw unavailable();
  }
  const changes = parseUnifiedDiff(compare.body);
  const offset = pin?.offset ?? 0;
  if (pin && offset >= changes.length) throw invalidCursor();
  const end = offset + query.limit;
  return {
    pageid: to.pageid,
    title: to.title,
    language: query.language,
    ...(from && { from: from.metadata }),
    to: to.metadata,
    totalChanges: changes.length,
    changes: changes.slice(offset, end),
    ...(end < changes.length && {
      nextCursor: encodeCursor({
        kind: 'wikipedia_compare_v1',
        title: pin?.title ?? query.title,
        resolvedTitle: to.title,
        pageid: to.pageid,
        language: query.language.toLowerCase(),
        from: from?.revision_id ?? null,
        to: to.revision_id,
        offset: end,
        limit: query.limit,
      }),
    }),
  };
}
