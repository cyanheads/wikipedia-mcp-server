/**
 * @fileoverview wikipedia_get_pageviews tool — fetch daily or monthly article pageview counts
 * from the Wikimedia Analytics Pageviews API.
 * @module mcp-server/tools/definitions/wikipedia-get-pageviews.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdown, quotedNotice } from '@/mcp-server/tools/utils/escape-markdown.js';
import { readLanguageInput } from '@/mcp-server/tools/utils/language-input.js';
import { OLDID_PAGEVIEWS_NOTICE, resolveTitleUrl } from '@/mcp-server/tools/utils/title-url.js';
import {
  PAGEVIEW_ACCESS,
  PAGEVIEW_AGENTS,
  PAGEVIEW_EARLIEST_DATE,
  PAGEVIEW_GRANULARITIES,
  validatePageviewDateRange,
} from '@/services/wikipedia/pageviews.js';
import type { PageviewsResult } from '@/services/wikipedia/types.js';
import {
  getWikipediaService,
  isBlankTitle,
  isInvalidTitle,
  isMalformedLanguage,
  matchedTitleNotice,
} from '@/services/wikipedia/wikipedia-service.js';

const NO_VIEWS_NOTICE =
  'No pageview counts were recorded for this article in the requested date range and filters. The article may not have existed yet, may have received zero views, or data for very recent dates may not be loaded yet; try broadening the date range or setting access to "all-access" and agent to "all-agents".';

const PARTIAL_MONTHLY_EDGES_NOTICE =
  'A mid-month boundary gives a partial-month total labeled with the first of the month (YYYY-MM-01). For whole months, select months that have ended and request the first through the last day.';

function pageviewNotices(result: PageviewsResult): string[] {
  const { start, end, granularity, items } = result;
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const yesterday = new Date(now - 86_400_000).toISOString().slice(0, 10);
  const monthly = granularity === 'monthly';
  const notices: string[] = [];
  if (result.movedOn && result.redirectedFrom) {
    notices.push(
      `"${result.redirectedFrom}" was moved to "${result.title}" on ${result.movedOn}. Counts above only cover "${result.title}"; query "${result.redirectedFrom}" with follow_redirects: false for pre-move views.`,
    );
  }
  if (result.titleMissing) {
    notices.push(
      `No Wikipedia page currently exists at "${result.title}" (it may have been moved without a redirect, deleted, or never existed); counts reflect historical Wikimedia Analytics records for that title.`,
    );
  }
  if (result.noViews && start < today) notices.push(NO_VIEWS_NOTICE);
  if (result.partialMonthlyEdges) notices.push(PARTIAL_MONTHLY_EDGES_NOTICE);

  // A daily row (even a zero) confirms publication. A monthly total cannot do that.
  const includesToday = start <= today && today <= end;
  if (
    start <= yesterday &&
    yesterday <= end &&
    (monthly || !items.some((item) => item.date === yesterday))
  ) {
    notices.push(`Counts for ${yesterday} UTC may still be missing.`);
    if (monthly && (!includesToday || today.endsWith('-01'))) {
      notices.push(`The ${yesterday.slice(0, 7)}-01 bucket may be partial.`);
    }
  }
  if (includesToday) {
    notices.push(`${today} UTC is unfinished.`);
    if (monthly) notices.push(`The ${today.slice(0, 7)}-01 bucket is partial.`);
  }
  if (end > today) {
    const tomorrow = new Date(now + 86_400_000).toISOString().slice(0, 10);
    const first = start > today ? start : tomorrow;
    notices.push(
      `No final counts exist for future dates (${first === end ? first : `${first} through ${end}`} UTC).`,
    );
  }
  return notices;
}

export const wikipediaGetPageviews = tool('wikipedia_get_pageviews', {
  title: 'Get Wikipedia Article Pageviews',
  description:
    'Fetch daily or monthly pageview counts for a Wikipedia article from the Wikimedia Analytics Pageviews API (coverage from 2015-07-01 onward). Wikimedia counts views per title, excluding redirects and former titles: when an article was moved, pre-move views stay under the old title (check wikipedia_get_revisions edit comments for earlier titles) and can be read with follow_redirects set to false. By default (follow_redirects true), redirects are resolved through the Wikipedia edition before querying Analytics (falling back once to Wikipedia\'s near-match title lookup when no exact title matches, reported in notice), reporting the canonical title and redirected_from when an alias was followed, and flagging recent moves onto the target title in notice. Returns per-period view counts verbatim (upstream may omit zero-view days or return explicit 0 rows), the summed total, and the peak period (earliest date on ties; omitted when no views were recorded). Use granularity "monthly" for multi-month trends (requires at least one complete calendar month in the range) and "daily" for day-level spikes; filter by access ("all-access", "desktop", "mobile-app", "mobile-web") and agent ("user" by default to exclude automated/spider traffic). Unavailable when WIKIPEDIA_BASE_URL points at a non-Wikimedia host.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    title: z
      .string()
      .describe(
        'Article title (URL-decoded), e.g. "2026 FIFA World Cup final" or "AC/DC", or a Wikipedia article URL (/wiki/<title>, /<variant>/<title>, or /w/index.php?title=<title>). Counts are tracked per title, excluding redirects and former titles; check wikipedia_get_revisions edit comments for earlier titles after a page move, then pass follow_redirects: false to read pre-move views. Redirects are followed by default and a trailing #fragment is accepted and ignored; the characters < > [ ] { } and | cannot appear in a Wikipedia page name.',
      ),
    language: readLanguageInput.describe(
      'Wikipedia language edition code (default "en", or the edition in a Wikipedia article URL passed as title). Examples: "fr", "de", "ja", "simple", "gsw", "nb".',
    ),
    start: z
      .string()
      .describe(
        `Inclusive start date in YYYY-MM-DD format (earliest ${PAGEVIEW_EARLIEST_DATE}). For whole months, start on the first day of a month that has ended.`,
      ),
    end: z
      .string()
      .describe(
        'Inclusive YYYY-MM-DD date on or after start. Monthly granularity requires at least one complete calendar month. For whole months, end on the last day of a month that has ended. Today (UTC) is unfinished and yesterday may still be missing.',
      ),
    granularity: z
      .enum(PAGEVIEW_GRANULARITIES)
      .default('daily')
      .describe(
        'Aggregation bucket size: "daily" (default) or "monthly" (requires at least one complete calendar month between start and end).',
      ),
    agent: z
      .enum(PAGEVIEW_AGENTS)
      .default('user')
      .describe(
        'Traffic agent filter: "user" (default, human readers), "all-agents", "automated", or "spider".',
      ),
    access: z
      .enum(PAGEVIEW_ACCESS)
      .default('all-access')
      .describe(
        'Client access filter: "all-access" (default), "desktop", "mobile-app", or "mobile-web".',
      ),
    follow_redirects: z
      .boolean()
      .default(true)
      .describe(
        'Follow Wikipedia redirects to the canonical article before querying Analytics (default true). Set to false to query Analytics under the normalized title verbatim (without following redirects or near-match fallback) — useful for reading views under a former title from before a page move or under a redirect itself.',
      ),
  }),
  output: z.object({
    title: z
      .string()
      .describe(
        'Article title queried in Analytics (the resolved canonical title when follow_redirects is true, or the normalized requested title when follow_redirects is false). Counts cover only this title, excluding redirects and former titles.',
      ),
    redirected_from: z
      .string()
      .optional()
      .describe(
        'Original redirect alias followed to the canonical title. Absent when not a redirect or when follow_redirects is false.',
      ),
    language: z.string().describe('Wikipedia language edition code queried.'),
    project: z
      .string()
      .describe(
        'Wikimedia Analytics project identifier derived from the resolved host (e.g. "en.wikipedia", "als.wikipedia").',
      ),
    access: z.enum(PAGEVIEW_ACCESS).describe('Client access filter applied.'),
    agent: z.enum(PAGEVIEW_AGENTS).describe('Traffic agent filter applied.'),
    granularity: z
      .enum(PAGEVIEW_GRANULARITIES)
      .describe('Time bucket granularity ("daily" or "monthly").'),
    start: z.string().describe('Inclusive start date requested (YYYY-MM-DD).'),
    end: z.string().describe('Inclusive end date requested (YYYY-MM-DD).'),
    total: z
      .number()
      .describe('Sum of views across all returned items (0 when none were recorded).'),
    peak: z
      .object({
        date: z
          .string()
          .describe('Date of the highest-view bucket (YYYY-MM-DD; earliest date on ties).'),
        views: z.number().describe('View count on the peak date.'),
      })
      .optional()
      .describe(
        'Highest-view bucket in items (earliest date on ties). Absent when items is empty.',
      ),
    items: z
      .array(
        z
          .object({
            date: z
              .string()
              .describe('Bucket date in YYYY-MM-DD format (YYYY-MM-01 for monthly buckets).'),
            views: z.number().describe('Recorded view count for this bucket.'),
          })
          .describe('One pageview time bucket.'),
      )
      .describe('Per-period pageview buckets returned verbatim from Wikimedia Analytics.'),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Reports near-match title resolution (when follow_redirects is true), an ignored URL oldid parameter, recent page moves whose pre-move views remain under redirected_from, missing pages queried with follow_redirects false, empty results, mid-month boundaries, and dates or monthly totals affected by unfinished days or possible publication delays.',
      ),
  },
  enrichmentTrailer: {
    // Near-match, move, and missing-page notices quote caller or upstream title text.
    notice: { render: quotedNotice },
  },

  errors: [
    {
      reason: 'invalid_language',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The language is not a valid BCP 47 code, names a Wikipedia edition that does not exist, or conflicts with the edition in a Wikipedia article URL.',
      recovery: 'Use a valid Wikipedia language code such as "en", "fr", "de", or "ja".',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No Wikipedia article exists for the given title (when follow_redirects is true), or the title is blank.',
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
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The start or end date is not a valid YYYY-MM-DD calendar date, start is before 2015-07-01, start is after end, or granularity is "monthly" without a complete calendar month.',
      recovery:
        'Pass valid YYYY-MM-DD dates with start >= 2015-07-01 and start <= end; for monthly granularity cover at least one full calendar month, or switch to daily.',
    },
    {
      reason: 'pageviews_unavailable',
      code: JsonRpcErrorCode.InvalidRequest,
      when: 'Pageview counts are unavailable because WIKIPEDIA_BASE_URL points at a non-Wikimedia host.',
      recovery:
        'Unset WIKIPEDIA_BASE_URL or point it at a Wikimedia *.wikipedia.org edition to query pageviews.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const { start, end, granularity, access, agent, follow_redirects } = input;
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

    if (await svc.isUnknownEdition(language, ctx)) {
      throw ctx.fail(
        'invalid_language',
        `Language edition "${language}" does not exist on Wikipedia. Use a valid Wikipedia language code such as "fr", "de", or "ja".`,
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

    const dateCheck = validatePageviewDateRange(start, end, granularity);
    if (!dateCheck.ok) {
      throw ctx.fail('invalid_date_range', dateCheck.message, { start, end, granularity });
    }

    ctx.log.info('Fetching pageviews', {
      title,
      language,
      start,
      end,
      granularity,
      access,
      agent,
      followRedirects: follow_redirects,
    });

    let result: Awaited<ReturnType<typeof svc.getPageviews>>;
    try {
      result = await svc.getPageviews(
        {
          title,
          language,
          start,
          end,
          granularity,
          access,
          agent,
          followRedirects: follow_redirects,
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
    const notices = pageviewNotices(result);
    if (oldidIgnored) notices.unshift(OLDID_PAGEVIEWS_NOTICE);
    if (result.matchedTitle) {
      notices.unshift(matchedTitleNotice(title, result.matchedTitle));
    }
    if (notices.length) ctx.enrich.notice(notices.join(' '));

    ctx.log.info('Pageviews fetched', {
      title: result.title,
      project: result.project,
      items: result.items.length,
      total: result.total,
    });

    return {
      title: result.title,
      ...(result.redirectedFrom && { redirected_from: result.redirectedFrom }),
      language: result.language,
      project: result.project,
      access: result.access,
      agent: result.agent,
      granularity: result.granularity,
      start: result.start,
      end: result.end,
      total: result.total,
      ...(result.peak && { peak: result.peak }),
      items: result.items,
    };
  },

  // Render every output field with raw integers (no locale commas) for format-parity, and escape
  // upstream title strings so CommonMark reads them back unchanged.
  format: (result) => {
    const lines: string[] = [`# Pageviews for "${escapeMarkdown(result.title)}"`];
    if (result.redirected_from) {
      lines.push(`**Redirected from:** ${escapeMarkdown(result.redirected_from)}`);
    }
    lines.push(
      `**Project:** ${result.project} | **Language:** ${result.language} | **Granularity:** ${result.granularity}`,
    );
    lines.push(`**Access:** ${result.access} | **Agent:** ${result.agent}`);
    lines.push(`**Range:** ${result.start} to ${result.end}`);
    lines.push(`**Total views:** ${result.total}`);
    if (result.peak) {
      lines.push(`**Peak:** ${result.peak.date} (${result.peak.views} views)`);
    }
    if (result.items.length > 0) {
      lines.push('');
      for (const item of result.items) {
        lines.push(`- ${item.date}: ${item.views}`);
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
