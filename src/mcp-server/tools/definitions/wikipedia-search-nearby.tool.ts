/**
 * @fileoverview wikipedia_search_nearby tool — find geotagged Wikipedia articles near a coordinate.
 * @module mcp-server/tools/definitions/wikipedia-search-nearby.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdown } from '@/mcp-server/tools/utils/escape-markdown.js';
import { languageInput } from '@/mcp-server/tools/utils/language-input.js';
import {
  GEOSEARCH_MAX_LIMIT,
  GEOSEARCH_MAX_RADIUS_METERS,
  GEOSEARCH_MIN_RADIUS_METERS,
  getWikipediaService,
  isMalformedLanguage,
  SEARCH_RESULT_WINDOW,
} from '@/services/wikipedia/wikipedia-service.js';

/** {@link SEARCH_RESULT_WINDOW} as every caller-facing string spells it. */
const SEARCH_WINDOW = SEARCH_RESULT_WINDOW.toLocaleString('en-US');

/**
 * Truncation guidance for a list with no pagination behind it. MediaWiki's geosearch module has no
 * `offset` or `continue`, and this tool has no filter parameters, so callers needing more than 500
 * matches or keyword filtering can switch to `wikipedia_search_articles` with CirrusSearch's
 * `nearcoord:` operator (relevance-ordered, without distances, up to {@link SEARCH_RESULT_WINDOW})
 * or sweep narrower radii for distance-ordered coverage. `truncated` itself is reported the same
 * either way: at the ceiling there is no room to probe past the cap, so a full page is reported as
 * capped.
 */
function truncationGuidance(
  limit: number,
  radiusMeters: number,
  latitude: number,
  longitude: number,
  language: string,
): string {
  const nearcoord = `nearcoord:${radiusMeters}m,${latitude},${longitude}`;
  const langNote = language !== 'en' ? ` (with language "${language}")` : '';
  return limit >= GEOSEARCH_MAX_LIMIT
    ? `Results were capped at Wikipedia's ${GEOSEARCH_MAX_LIMIT}-result ceiling; more matches may exist. To page past ${GEOSEARCH_MAX_LIMIT} or combine with keywords, call wikipedia_search_articles with query "${nearcoord}"${langNote} — results return by relevance without distances, up to Wikipedia's ${SEARCH_WINDOW}-result search window. Reduce radius_meters and sweep adjacent sub-areas when you need distance sorting or coverage past ${SEARCH_WINDOW} results.`
    : `Results were capped. Raise limit (max ${GEOSEARCH_MAX_LIMIT}) for more distance-ordered results, or call wikipedia_search_articles with query "${nearcoord}"${langNote} to filter with keywords or page past ${GEOSEARCH_MAX_LIMIT} (relevance-ordered, without distances). Reduce radius_meters and sweep adjacent sub-areas for exhaustive distance-ordered coverage.`;
}

export const wikipediaSearchNearby = tool('wikipedia_search_nearby', {
  title: 'Search Wikipedia Nearby',
  description:
    'Find Wikipedia articles about places near a geographic coordinate. Returns articles sorted by distance from the query point, with titles, short descriptions, Wikidata QIDs, page IDs, coordinates, and distance in meters. Useful for "what is notable near X?" research workflows. Only articles carrying their own coordinate tag (GeoData, set on the article itself — not the Wikidata item\'s coordinate) are returned, and that tag is what places and measures each result; not all articles about locations are geotagged, and an article whose tag is wrong appears where the tag puts it, which its description usually makes plain. To combine a location with search terms or page past the 500-result ceiling, use wikipedia_search_articles with nearcoord:<radius>m,<lat>,<lon>.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    latitude: z
      .number()
      .min(-90)
      .max(90)
      .describe('WGS 84 latitude in decimal degrees (range: −90 to 90).'),
    longitude: z
      .number()
      .min(-180)
      .max(180)
      .describe('WGS 84 longitude in decimal degrees (range: −180 to 180).'),
    radius_meters: z
      .number()
      .int()
      .min(GEOSEARCH_MIN_RADIUS_METERS)
      .default(1000)
      .describe(
        `Search radius in meters (default 1000, min ${GEOSEARCH_MIN_RADIUS_METERS}, max ${GEOSEARCH_MAX_RADIUS_METERS} — the MediaWiki geosearch bounds). Must be an integer; a value above the maximum is clamped to it with a notice.`,
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(10)
      .describe(
        `Maximum number of results to return (default 10). Positive integers above ${GEOSEARCH_MAX_LIMIT} are clamped with a notice. Geosearch has no pagination; at the ceiling, use wikipedia_search_articles with nearcoord: to page past ${GEOSEARCH_MAX_LIMIT} or combine with search terms, or sweep narrower radii for distance-ordered coverage.`,
      ),
    language: languageInput,
  }),
  output: z.object({
    results: z
      .array(
        z
          .object({
            title: z.string().describe('Article title (e.g. "Eiffel Tower").'),
            pageid: z
              .number()
              .describe(
                'Stable numeric Wikipedia page ID — a durable reference for cross-referencing or de-duplication. Not a tool input; pass the title to follow-up tools.',
              ),
            latitude: z
              .number()
              .describe("Latitude of the article's own coordinate tag, in decimal degrees."),
            longitude: z
              .number()
              .describe("Longitude of the article's own coordinate tag, in decimal degrees."),
            distance_meters: z.number().describe('Distance from the query coordinate in meters.'),
            description: z
              .string()
              .optional()
              .describe(
                'Short description of the article subject (e.g. "Tower in Paris, France"). Absent when the article has none.',
              ),
            wikibase_item: z
              .string()
              .optional()
              .describe(
                'Wikidata QID (e.g. "Q243") for chaining into wikidata-mcp-server. Absent when the article has no Wikidata item.',
              ),
          })
          .describe('A single geotagged article result.'),
      )
      .describe('Geotagged articles sorted ascending by distance_meters.'),
    language: z.string().describe('Language edition queried.'),
  }),

  // Agent-facing context — echoes the search parameters, clamp and truncation disclosure, plus
  // an optional notice. Reaches both structuredContent and content[].
  enrichment: {
    requestedLimit: z
      .number()
      .int()
      .optional()
      .describe('Requested result count, present only when clamped.'),
    appliedLimit: z
      .number()
      .int()
      .optional()
      .describe('Applied result count, present only when clamped.'),
    queryLatitude: z.number().describe('Latitude used for the search.'),
    queryLongitude: z.number().describe('Longitude used for the search.'),
    radiusMetersUsed: z.number().describe('Radius in meters used for the search.'),
    requestedRadiusMeters: z
      .number()
      .int()
      .optional()
      .describe(
        'Requested radius in meters, present only when clamped; radiusMetersUsed carries the applied value.',
      ),
    truncated: z
      .boolean()
      .describe(
        'True when more articles matched than the limit allowed. Established by probing one result past the limit, so a match count landing exactly on the limit reports false — except at the 500 ceiling, where no probe is possible and any full page reports true.',
      ),
    shown: z.number().describe('Number of results returned.'),
    cap: z.number().describe('The limit that was applied.'),
    notice: z
      .string()
      .optional()
      .describe(
        `Guidance when radius_meters or limit was clamped, when results were capped (raise limit, use wikipedia_search_articles with nearcoord: to filter with keywords or page past ${GEOSEARCH_MAX_LIMIT}, or sweep narrower radii), or when no geotagged articles were found (increase radius_meters, or — at the ${GEOSEARCH_MAX_RADIUS_METERS} m ceiling — search from another point or the local-language edition). Absent when none applies.`,
      ),
  },

  errors: [
    {
      reason: 'invalid_language',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The language is not a valid BCP 47 code, or names a Wikipedia edition that does not exist.',
      recovery: 'Use a valid BCP 47 language code such as "fr", "de", or "ja".',
    },
  ],

  async handler(input, ctx) {
    const svc = getWikipediaService();

    const radiusMeters = Math.min(input.radius_meters, GEOSEARCH_MAX_RADIUS_METERS);
    const { language } = input;
    const limit = Math.min(input.limit, GEOSEARCH_MAX_LIMIT);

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

    ctx.log.info('Geo search', {
      latitude: input.latitude,
      longitude: input.longitude,
      radiusMeters,
      limit,
      language,
    });

    const { results, truncated } = await svc.searchNearby(
      input.latitude,
      input.longitude,
      radiusMeters,
      limit,
      language,
      ctx,
    );

    const radiusClamped = input.radius_meters > radiusMeters;
    ctx.enrich({
      ...(input.limit > limit && { requestedLimit: input.limit, appliedLimit: limit }),
      queryLatitude: input.latitude,
      queryLongitude: input.longitude,
      radiusMetersUsed: radiusMeters,
      ...(radiusClamped && { requestedRadiusMeters: input.radius_meters }),
      truncated,
      shown: results.length,
      cap: limit,
    });

    // `notice` is last-wins, so every condition that has something to say contributes a segment and
    // the page carries them as one notice: the clamps in input order, then the truncation guidance
    // or the empty-result advice.
    const notices: string[] = [];
    if (radiusClamped)
      notices.push(
        `Requested radius_meters ${input.radius_meters} was clamped to ${radiusMeters}, the geosearch maximum. Search from adjacent points to cover a wider area.`,
      );
    if (input.limit > limit)
      notices.push(
        `Requested limit ${input.limit} was clamped to ${limit}. Reduce radius_meters for coverage beyond the ceiling.`,
      );
    if (truncated)
      notices.push(
        truncationGuidance(limit, radiusMeters, input.latitude, input.longitude, language),
      );
    if (results.length === 0) {
      notices.push(
        radiusMeters === GEOSEARCH_MAX_RADIUS_METERS
          ? `No geotagged Wikipedia articles found within ${radiusMeters}m of (${input.latitude}, ${input.longitude}), the widest radius geosearch allows. Verify the coordinates, search from another point, or set language to the local-language edition, where geotag coverage is often denser.`
          : `No geotagged Wikipedia articles found within ${radiusMeters}m of (${input.latitude}, ${input.longitude}). Try increasing radius_meters or verify the coordinates are correct.`,
      );
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    ctx.log.info('Geo search complete', { count: results.length, language });

    return { results, language };
  },

  // Upstream titles are escaped on the way into the markdown; structuredContent keeps them raw.
  format: (result) => {
    const lines: string[] = [`**${result.results.length} articles** (${result.language})\n`];
    for (const item of result.results) {
      lines.push(`### ${escapeMarkdown(item.title)}`);
      if (item.description) lines.push(`*${escapeMarkdown(item.description)}*`);
      lines.push(
        `**Page ID:** ${item.pageid} | **Distance:** ${item.distance_meters}m | **Coords:** (${item.latitude}, ${item.longitude})${item.wikibase_item ? ` | **Wikidata QID:** ${item.wikibase_item}` : ''}`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
