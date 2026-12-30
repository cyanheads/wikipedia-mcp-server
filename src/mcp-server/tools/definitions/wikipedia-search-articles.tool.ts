/**
 * @fileoverview wikipedia_search_articles tool — full-text search across Wikipedia articles.
 * @module mcp-server/tools/definitions/wikipedia-search-articles.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdown, quotedNotice } from '@/mcp-server/tools/utils/escape-markdown.js';
import { languageInput } from '@/mcp-server/tools/utils/language-input.js';
import { normalizeSearchQuery } from '@/services/wikipedia/search-query.js';
import {
  getWikipediaService,
  isMalformedLanguage,
  SEARCH_MAX_LIMIT,
  SEARCH_RESULT_WINDOW,
  SEARCH_SORTS,
} from '@/services/wikipedia/wikipedia-service.js';

/** {@link SEARCH_RESULT_WINDOW} as every caller-facing string spells it. */
const WINDOW = SEARCH_RESULT_WINDOW.toLocaleString('en-US');

export const wikipediaSearchArticles = tool('wikipedia_search_articles', {
  title: 'Search Wikipedia',
  description:
    'Search Wikipedia articles by full-text query. Returns ranked results with plain-text titles, short descriptions, Wikidata QIDs, snippets (HTML stripped), page IDs, word counts, last-edited timestamps (last_edited) and any matched_section or matched_redirect reported by the search index. The description is usually enough to tell same-named articles apart without a summary call per result. When Wikipedia has a spelling correction for the query, it is returned as suggestion. Best when the exact article title is unknown or when multiple articles on a topic are needed. Pass a result title to wikipedia_get_summary, wikipedia_get_article, or wikipedia_get_sections for follow-up reads. Use offset to page beyond the first result page. Supports all Wikipedia language editions.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    query: z
      .string()
      .describe(
        'Search query. CirrusSearch operators include incategory:"1648 treaties", morelike:Peace of Westphalia, intitle:Python, hastemplate:Infobox, insource:Python, linksto:"Title", and nearcoord:500m,47.6017,-122.3319; support depends on the selected installation. wikipedia_get_sections returns an article\'s category names for incategory:. Must not be empty.',
      ),
    sort: z
      .enum(SEARCH_SORTS)
      .default('relevance')
      .describe(
        'Result order (default relevance). last_edit_desc orders by last_edited; create_timestamp_desc has no matching result field because MediaWiki search does not return creation dates. Keep the same query and sort when paging with offset.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(10)
      .describe(
        `Maximum number of results to return per page (default 10). Positive integers above ${SEARCH_MAX_LIMIT} are clamped with a notice.`,
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        `Result offset for pagination (default 0). Pass the nextOffset from a previous response to fetch the next page; limit still governs the per-page size. An offset past the total match count returns an empty result array, not an error. Wikipedia serves no result past ${WINDOW}, so an offset at or beyond that fails — narrow the query instead.`,
      ),
    language: languageInput,
  }),
  output: z.object({
    results: z
      .array(
        z
          .object({
            title: z.string().describe('Article title (e.g. "Python (programming language)").'),
            pageid: z
              .number()
              .describe(
                'Stable numeric Wikipedia page ID — a durable reference for cross-referencing or de-duplication. Not a tool input; pass the title to follow-up tools.',
              ),
            snippet: z.string().describe('Plain-text search snippet with matched terms.'),
            matched_section: z
              .string()
              .optional()
              .describe(
                'Heading matched by the index. Look for it in wikipedia_get_sections to find the section index. Spelling can differ, transcluded headings may be absent, and the snippet can come from elsewhere.',
              ),
            matched_redirect: z
              .string()
              .optional()
              .describe(
                'Redirect title matched by the index, sometimes on just one word. Use the result title for follow-up reads.',
              ),
            wordcount: z.number().describe('Article word count.'),
            description: z
              .string()
              .optional()
              .describe(
                'Short description of the article subject (e.g. "General-purpose programming language"). Absent when the article has none, or when it could not be loaded for this result (see notice).',
              ),
            wikibase_item: z
              .string()
              .optional()
              .describe(
                'Wikidata QID (e.g. "Q28865") for chaining into wikidata-mcp-server. Absent when the article has no Wikidata item, or when it could not be loaded for this result (see notice).',
              ),
            last_edited: z
              .string()
              .optional()
              .describe(
                'ISO 8601 UTC timestamp of the article\'s most recent edit in the search index (e.g. "2026-12-29T14:11:40Z"); may briefly lag very recent edits. Absent when omitted upstream.',
              ),
          })
          .describe('A single search result entry.'),
      )
      .describe('Ranked search results.'),
    language: z.string().describe('Language edition queried.'),
  }),

  enrichment: {
    sort: z.enum(SEARCH_SORTS).describe('Effective search order sent to Wikipedia.'),
    requestedLimit: z
      .number()
      .int()
      .optional()
      .describe('Requested page size, present only when clamped.'),
    appliedLimit: z
      .number()
      .int()
      .optional()
      .describe('Applied page size, present only when clamped.'),
    effectiveQuery: z
      .string()
      .describe(
        'The query sent to Wikipedia (paired typographic double quotes are straightened to ASCII ").',
      ),
    totalCount: z.number().describe('Total matching results in Wikipedia.'),
    offset: z
      .number()
      .int()
      .describe('The result offset applied to this page (echo of the input).'),
    shown: z.number().int().describe('Number of results returned on this page.'),
    nextOffset: z
      .number()
      .int()
      .optional()
      .describe(
        'Offset to request the next page. Present only when more results remain — pass it back as offset to continue; absent at the end of results.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        `True when this page was cut at Wikipedia's ${WINDOW}-result search window and totalCount matches remain that no offset can reach. Absent on every other page, including a genuine last page.`,
      ),
    cap: z
      .number()
      .int()
      .optional()
      .describe(
        'The result ceiling that cut this page — the search window. Present only alongside truncated.',
      ),
    suggestion: z
      .string()
      .optional()
      .describe(
        'Wikipedia\'s spelling correction for the query, when it has one (e.g. "einstein" for "einstien"). Re-run with it as query to search the corrected spelling. Absent when the query has no likely misspelling.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'CirrusSearch warnings, including ignored filters and partial category searches. Also carries guidance for no matches (with any spelling suggestion), the end of results, a page cut at the search window, a clamped limit, or a failed description and Wikidata QID lookup (naming how many results were affected). Absent on ordinary result pages.',
      ),
  },
  enrichmentTrailer: {
    suggestion: { label: 'Did you mean' },
    // The zero-hit and end-of-results guidance quotes the caller's query and upstream's suggestion.
    notice: { render: quotedNotice },
  },

  errors: [
    {
      reason: 'invalid_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'CirrusSearch refuses the query because a regex has invalid syntax or is too complex, the query exceeds the 300-character limit, or the query is too complex (e.g. too many wildcards).',
      recovery:
        'Shorten the query to 300 characters or fewer, simplify the query or reduce wildcards, or correct or remove any insource:/…/ or intitle:/…/ regex and try again.',
      thrownBy: 'service',
    },
    {
      reason: 'empty_query',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The query is an empty string, which Wikipedia reads as a missing parameter.',
      recovery:
        'Supply search terms describing the topic, such as a title or a descriptive phrase.',
    },
    {
      reason: 'offset_too_large',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The offset is at or past the search window, which has no continuation.',
      recovery:
        'Narrow the query with more specific terms rather than paging further into the result set.',
    },
    {
      reason: 'invalid_language',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The language is not a valid BCP 47 code, or names a Wikipedia edition that does not exist.',
      recovery: 'Use a valid BCP 47 language code such as "fr", "de", or "ja".',
    },
  ],

  async handler(input, ctx) {
    const { language } = input;
    const limit = Math.min(input.limit, SEARCH_MAX_LIMIT);
    const svc = getWikipediaService();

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
      throw ctx.fail(
        'invalid_language',
        `Language edition "${language}" does not exist on Wikipedia. Use a valid Wikipedia language code such as "fr", "de", or "ja".`,
        { language },
      );
    }

    // Reject an empty query before the fetch: upstream reads `srsearch=` as unset and answers with
    // an error envelope on HTTP 200, which rendered as a successful "no articles found". A
    // whitespace-only query is a different thing — a legitimate search that really matches nothing.
    if (input.query === '') {
      throw ctx.fail(
        'empty_query',
        'Search query must not be empty. Provide search terms, such as an article title or a descriptive phrase.',
      );
    }

    // Reject an offset at or past the search window before the fetch, for the same reason: upstream
    // refuses it with `cirrussearch-offset-too-large` inside a 200 response.
    if (input.offset >= SEARCH_RESULT_WINDOW) {
      throw ctx.fail(
        'offset_too_large',
        `Offset ${input.offset} is at or past Wikipedia's ${WINDOW}-result search window, which has no continuation. Narrow the query instead of paging further.`,
        { offset: input.offset },
      );
    }

    const effectiveQuery = normalizeSearchQuery(input.query);

    ctx.log.info('Searching Wikipedia', {
      query: effectiveQuery,
      limit,
      offset: input.offset,
      language,
    });

    const { results, totalResults, nextOffset, suggestion, metaUnavailableCount, searchWarning } =
      await svc.search(effectiveQuery, limit, language, ctx, input.offset, input.sort);

    ctx.enrich.echo(effectiveQuery);
    ctx.enrich.total(totalResults);
    ctx.enrich({
      sort: input.sort,
      ...(input.limit > limit && { requestedLimit: input.limit, appliedLimit: limit }),
      offset: input.offset,
      shown: results.length,
      ...(nextOffset != null ? { nextOffset } : {}),
      ...(suggestion ? { suggestion } : {}),
    });

    // `notice` is last-wins, so every condition that has something to say contributes a segment
    // and the page carries them as one notice.
    const notices: string[] = [];
    if (input.limit > limit)
      notices.push(
        `Requested limit ${input.limit} was clamped to ${limit} results per page. Continue with nextOffset, keeping the same query and sort.`,
      );
    if (results.length === 0) {
      notices.push(
        input.offset > 0
          ? `No results at offset ${input.offset} for "${effectiveQuery}" in language "${language}"${totalResults ? ` (total matches: ${totalResults})` : ''}. The end of the result set was reached — lower the offset to page back.`
          : `No Wikipedia articles found for "${effectiveQuery}" in language "${language}". Try different keywords or a broader query.${suggestion ? ` Did you mean "${suggestion}"? Re-run with that query.` : ''}`,
      );
    }
    if (metaUnavailableCount > 0) {
      notices.push(
        metaUnavailableCount === results.length
          ? 'Descriptions and Wikidata QIDs could not be loaded for this page, so results carry neither. wikipedia_get_summary returns both for any one title, or re-run the search to retry.'
          : `Descriptions and Wikidata QIDs could not be loaded for ${metaUnavailableCount} of ${results.length} results on this page, so those results carry neither. wikipedia_get_summary returns both for any one title, or re-run the search to retry.`,
      );
    }

    if (searchWarning) notices.push(searchWarning);

    // A page that ends on the search window looks exactly like the last page of results — full
    // page, no continuation — while matches remain that no offset reaches. Say so, because the
    // only route to them is a narrower query.
    const reached = input.offset + results.length;
    if (results.length > 0 && reached >= SEARCH_RESULT_WINDOW && totalResults > reached) {
      ctx.enrich.truncated({
        shown: results.length,
        cap: SEARCH_RESULT_WINDOW,
        guidance: [
          `Wikipedia serves at most ${WINDOW} results per query, and this page ends there. ${totalResults - reached} further matches exist but no offset reaches them — narrow the query with more specific terms to bring them into the first ${WINDOW}.`,
          ...notices,
        ].join(' '),
      });
    } else if (notices.length > 0) {
      ctx.enrich.notice(notices.join(' '));
    }

    ctx.log.info('Search complete', {
      count: results.length,
      totalResults,
      offset: input.offset,
      nextOffset,
      language,
      metaUnavailableCount,
    });

    return { results, language };
  },

  // Upstream text is escaped on the way into the markdown; structuredContent keeps it raw.
  format: (result) => {
    const lines: string[] = [`**${result.results.length} results** (${result.language})\n`];
    for (const item of result.results) {
      lines.push(`### ${escapeMarkdown(item.title)}`);
      if (item.description) lines.push(`*${escapeMarkdown(item.description)}*`);
      const meta = [`**Page ID:** ${item.pageid}`, `**Words:** ${item.wordcount}`];
      if (item.wikibase_item) meta.push(`**Wikidata QID:** ${item.wikibase_item}`);
      if (item.last_edited) meta.push(`**Last edited:** ${escapeMarkdown(item.last_edited)}`);
      lines.push(meta.join(' | '));
      if (item.matched_section)
        lines.push(`**Matched section:** ${escapeMarkdown(item.matched_section)}`);
      if (item.matched_redirect)
        lines.push(`**Matched redirect:** ${escapeMarkdown(item.matched_redirect)}`);
      if (item.snippet) lines.push(escapeMarkdown(item.snippet));
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
