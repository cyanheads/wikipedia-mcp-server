/**
 * @fileoverview wikipedia_get_most_viewed tool — list the most-viewed Wikipedia pages
 * for a day or completed month from the Wikimedia Analytics Pageviews API.
 * @module mcp-server/tools/definitions/wikipedia-get-most-viewed.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdown } from '@/mcp-server/tools/utils/escape-markdown.js';
import { languageInput } from '@/mcp-server/tools/utils/language-input.js';
import {
  MOST_VIEWED_DEFAULT_LIMIT,
  MOST_VIEWED_MAX_LIMIT,
  PAGEVIEW_ACCESS,
  PAGEVIEW_EARLIEST_DATE,
  PAGEVIEW_EARLIEST_MONTH,
  parseMostViewedDate,
} from '@/services/wikipedia/pageviews.js';
import {
  getWikipediaService,
  isMalformedLanguage,
} from '@/services/wikipedia/wikipedia-service.js';

export const wikipediaGetMostViewed = tool('wikipedia_get_most_viewed', {
  title: 'Get Most-Viewed Wikipedia Articles',
  description:
    'List the most-viewed pages on a Wikipedia language edition for a single day (YYYY-MM-DD) or completed month (YYYY-MM) from the Wikimedia Analytics Pageviews API (coverage from 2015-07-01 / 2015-07 onward). Omit or pass "" for date to query yesterday UTC, stepping back up to two days if publication is delayed (reported in notice); explicit future dates, today UTC before publication, or an incomplete current month fail invalid_date_range. Upstream returns up to 1,000 entries unfiltered — including Main Page, Special: pages (rejected as invalid_title by article read tools), non-article namespaces, and bot-inflated entries — and may return fewer than 1,000 entries or tied ranks on mobile filters and smaller editions; entries and ranks are returned verbatim. Filter by access ("all-access", "desktop", "mobile-app", "mobile-web") and page through the ranked list with limit (default 25; values above 1,000 are clamped with a notice) and offset / nextOffset. Pass regular article titles to wikipedia_get_summary, wikipedia_get_article, or wikipedia_get_pageviews for follow-up reads. Unavailable when WIKIPEDIA_BASE_URL points at a non-Wikimedia host.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    date: z
      .string()
      .optional()
      .describe(
        `UTC day (YYYY-MM-DD, earliest ${PAGEVIEW_EARLIEST_DATE}) or completed month (YYYY-MM, earliest ${PAGEVIEW_EARLIEST_MONTH}). Omit or pass "" to fetch yesterday UTC, stepping back up to two days if not yet published.`,
      ),
    language: languageInput.describe(
      'Wikipedia language edition code (default "en"). Examples: "fr", "de", "ja", "simple", "gsw", "nb".',
    ),
    access: z
      .enum(PAGEVIEW_ACCESS)
      .default('all-access')
      .describe(
        'Client access filter: "all-access" (default), "desktop", "mobile-app", or "mobile-web".',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(MOST_VIEWED_DEFAULT_LIMIT)
      .describe(
        `Maximum ranked entries to return per page (default ${MOST_VIEWED_DEFAULT_LIMIT}). Positive integers above ${MOST_VIEWED_MAX_LIMIT} are clamped to ${MOST_VIEWED_MAX_LIMIT} with a notice.`,
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Zero-based offset into the ranked list (default 0). Pass nextOffset from a previous response to fetch the next page; an offset at or past total returns an empty articles array with a notice.',
      ),
  }),
  output: z.object({
    project: z
      .string()
      .describe(
        'Wikimedia Analytics project identifier derived from the resolved host (e.g. "en.wikipedia", "als.wikipedia").',
      ),
    language: z.string().describe('Wikipedia language edition code queried.'),
    date: z
      .string()
      .describe('UTC day (YYYY-MM-DD) or completed month (YYYY-MM) represented by the ranking.'),
    access: z.enum(PAGEVIEW_ACCESS).describe('Client access filter applied.'),
    articles: z
      .array(
        z
          .object({
            rank: z
              .number()
              .int()
              .describe('Upstream rank in the list (1-based; tied view counts share a rank).'),
            title: z
              .string()
              .describe(
                'Page title with underscores converted to spaces (may include Main Page, Special:, or non-article namespaces).',
              ),
            views: z.number().int().describe('Recorded view count for this page in the period.'),
          })
          .describe('One ranked Wikipedia page entry.'),
      )
      .describe('Ranked pages for the requested slice (unfiltered upstream entries).'),
    total: z
      .number()
      .int()
      .describe(
        'Total number of ranked entries returned by Wikimedia Analytics for this period (up to 1,000; may be smaller on mobile filters or smaller editions).',
      ),
    nextOffset: z
      .number()
      .int()
      .optional()
      .describe(
        'Offset to request the next page. Present only while offset + articles.length < total; omitted on the final page or when offset >= total.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Reports fallback to an earlier UTC day when yesterday was not yet published, limit clamping above 1,000, or an offset at or past total.',
      ),
  },

  errors: [
    {
      reason: 'invalid_language',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The language is not a valid BCP 47 code, or names a Wikipedia edition that does not exist.',
      recovery: 'Use a valid Wikipedia language code such as "en", "fr", "de", or "ja".',
    },
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The date is not a valid YYYY-MM-DD day or YYYY-MM month, precedes 2015-07-01 / 2015-07, is in the future, or has no published Wikimedia Analytics ranking yet (such as today UTC or an incomplete current month).',
      recovery:
        'Pass a published UTC day (YYYY-MM-DD, earliest 2015-07-01) or completed month (YYYY-MM, earliest 2015-07), or omit date for the most recent published day.',
    },
    {
      reason: 'pageviews_unavailable',
      code: JsonRpcErrorCode.InvalidRequest,
      when: 'Most-viewed rankings are unavailable because WIKIPEDIA_BASE_URL points at a non-Wikimedia host.',
      recovery:
        'Unset WIKIPEDIA_BASE_URL or point it at a Wikimedia *.wikipedia.org edition to query most-viewed rankings.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const { language, access, limit, offset } = input;
    const rawDate = input.date || undefined;
    const svc = getWikipediaService();

    if (isMalformedLanguage(language)) {
      throw ctx.fail(
        'invalid_language',
        `Invalid language code "${language}". Use a BCP 47 language code such as "fr", "de", or "ja".`,
        { language },
      );
    }

    if (await svc.isUnknownEdition(language, ctx)) {
      throw ctx.fail(
        'invalid_language',
        `Language edition "${language}" does not exist on Wikipedia. Use a valid Wikipedia language code such as "fr", "de", or "ja".`,
        { language },
      );
    }

    let explicitDate: string | undefined;
    if (rawDate !== undefined) {
      const dateCheck = parseMostViewedDate(rawDate);
      if (!dateCheck.ok) {
        throw ctx.fail('invalid_date_range', dateCheck.message, { date: rawDate });
      }
      explicitDate = dateCheck.date;
    }

    ctx.log.info('Fetching most-viewed articles', {
      date: explicitDate ?? 'latest',
      language,
      access,
      limit,
      offset,
    });

    const result = await svc.getMostViewed(
      { date: explicitDate, language, access, limit, offset },
      ctx,
    );

    const notices: string[] = [];
    if (result.skippedDates?.length) {
      notices.push(
        `Rankings for ${result.skippedDates.join(' and ')} UTC were not yet published; showing ${result.date} UTC instead.`,
      );
    }
    if (result.requestedLimit > result.appliedLimit) {
      notices.push(
        `Requested limit ${result.requestedLimit} was clamped to ${result.appliedLimit} entries per page.`,
      );
    }
    if (result.total === 0) {
      notices.push(
        `No ranked entries were returned for ${result.project} (${result.access}) on ${result.date}.`,
      );
    } else if (offset >= result.total) {
      notices.push(
        `Offset ${offset} is at or past the ${result.total} ranked entries available for ${result.date}. Lower offset below ${result.total} to read entries.`,
      );
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    ctx.log.info('Most-viewed articles fetched', {
      project: result.project,
      date: result.date,
      count: result.articles.length,
      total: result.total,
    });

    return {
      project: result.project,
      language: result.language,
      date: result.date,
      access: result.access,
      articles: result.articles,
      total: result.total,
      ...(result.nextOffset !== undefined && { nextOffset: result.nextOffset }),
    };
  },

  // Render every output field with raw integers (no locale commas) for format-parity, and escape
  // upstream titles so CommonMark reads them back unchanged.
  format: (result) => {
    const lines: string[] = [`# Most-viewed articles for ${result.date}`];
    lines.push(
      `**Project:** ${result.project} | **Language:** ${result.language} | **Access:** ${result.access}`,
    );
    lines.push(`**Total ranked entries:** ${result.total}`);
    if (result.nextOffset !== undefined) {
      lines.push(`**Next offset:** ${result.nextOffset}`);
    }
    if (result.articles.length > 0) {
      lines.push('');
      for (const article of result.articles) {
        lines.push(`- #${article.rank} ${escapeMarkdown(article.title)} (${article.views} views)`);
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
