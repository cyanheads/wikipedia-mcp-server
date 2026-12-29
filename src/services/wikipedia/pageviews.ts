/**
 * @fileoverview Pure Wikimedia Analytics Pageviews domain helpers — host/project derivation,
 * calendar date-range validation, article path encoding, and response normalization.
 * @module services/wikipedia/pageviews
 */

import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import type {
  ActionMoveLogEventRaw,
  AnalyticsMostViewedArticleRaw,
  AnalyticsPageviewItemRaw,
  MostViewedArticle,
  PageviewAccess,
  PageviewAgent,
  PageviewGranularity,
  PageviewItem,
} from './types.js';

/** Base URL for the Wikimedia Analytics per-article Pageviews API. */
export const ANALYTICS_PAGEVIEWS_BASE =
  'https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article';

/** Base URL for the Wikimedia Analytics top-viewed articles API. */
export const ANALYTICS_TOP_BASE = 'https://wikimedia.org/api/rest_v1/metrics/pageviews/top';

/** Earliest date covered by the Wikimedia Analytics Pageviews dataset (inclusive). */
export const PAGEVIEW_EARLIEST_DATE = '2015-07-01';

/** Earliest month covered by the Wikimedia Analytics Pageviews dataset (inclusive). */
export const PAGEVIEW_EARLIEST_MONTH = '2015-07';

/** Maximum ranked articles Wikimedia Analytics returns per day or month. */
export const MOST_VIEWED_MAX_LIMIT = 1000;

/** Default page size for `wikipedia_get_most_viewed`. */
export const MOST_VIEWED_DEFAULT_LIMIT = 25;

/** Valid granularity values for the Wikimedia Analytics Pageviews API. */
export const PAGEVIEW_GRANULARITIES: readonly [PageviewGranularity, ...PageviewGranularity[]] = [
  'daily',
  'monthly',
];

/** Valid access filter values for the Wikimedia Analytics Pageviews API. */
export const PAGEVIEW_ACCESS: readonly [PageviewAccess, ...PageviewAccess[]] = [
  'all-access',
  'desktop',
  'mobile-app',
  'mobile-web',
];

/** Valid agent filter values for the Wikimedia Analytics Pageviews API. */
export const PAGEVIEW_AGENTS: readonly [PageviewAgent, ...PageviewAgent[]] = [
  'user',
  'all-agents',
  'automated',
  'spider',
];

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_MONTH_RE = /^(\d{4})-(\d{2})$/;
const ANALYTICS_TIMESTAMP_RE = /^(\d{4})(\d{2})(\d{2})00$/;
const WIKIPEDIA_DOMAIN_SUFFIX = '.wikipedia.org';

/** Non-edition subdomains under `wikipedia.org` that have no Analytics per-article project. */
const NON_EDITION_SUBDOMAINS = new Set(['www', 'm']);

type CalendarDate = { year: number; month: number; day: number; compact: string };

/** Number of calendar days in `(year, month)` where `month` is 1–12. */
function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Parse a strict `YYYY-MM-DD` real calendar date; returns `undefined` for impossible dates. */
function parseCalendarDate(value: string): CalendarDate | undefined {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return undefined;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) return undefined;
  if (day < 1 || day > daysInMonth(year, month)) return undefined;
  return { year, month, day, compact: `${match[1]}${match[2]}${match[3]}` };
}

/**
 * Derive the Wikimedia Analytics project string (`<edition>.wikipedia`) from a resolved base URL.
 *
 * Accepts `http:`/`https:` `*.wikipedia.org` edition hosts (case-insensitive) and strips an
 * optional `.m.` mobile host segment (`en.m.wikipedia.org` → `en.wikipedia`, because Analytics
 * serves mobile traffic under `<edition>.wikipedia` via the `access` filter and 404s on `.m.`).
 * Returns `undefined` for non-Wikimedia hosts, `www.wikipedia.org`, `m.wikipedia.org`, bare
 * `wikipedia.org`, multi-label non-mobile subdomains, or unparseable URLs.
 */
export function projectFromBaseUrl(baseUrl: string): string | undefined {
  const parsed = URL.parse(baseUrl);
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return undefined;
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname.endsWith(WIKIPEDIA_DOMAIN_SUFFIX)) return undefined;
  const prefix = hostname.slice(0, -WIKIPEDIA_DOMAIN_SUFFIX.length);
  if (!prefix) return undefined;
  const edition = prefix.endsWith('.m') ? prefix.slice(0, -2) : prefix;
  if (!edition || edition.includes('.') || NON_EDITION_SUBDOMAINS.has(edition)) return undefined;
  return `${edition}.wikipedia`;
}

/**
 * Report whether `baseUrl` targets Wikimedia Wikipedia editions: `true` when unset/empty (compose
 * mode) or when {@link projectFromBaseUrl} extracts a valid `<edition>.wikipedia` project.
 */
export function isWikimediaWikipediaHost(baseUrl: string | undefined): boolean {
  if (!baseUrl) return true;
  return projectFromBaseUrl(baseUrl) !== undefined;
}

/** Result of validating a pageviews date range. */
export type PageviewDateRangeValidation =
  | {
      ok: true;
      startCompact: string;
      endCompact: string;
      partialMonthlyEdges: boolean;
    }
  | { ok: false; message: string };

/**
 * Validate `start` and `end` (`YYYY-MM-DD`, inclusive) against the Wikimedia Analytics Pageviews
 * rules: real calendar dates, `start >= 2015-07-01`, `start <= end`, and for `monthly` granularity
 * at least one complete calendar month within `[start, end]`.
 *
 * For `monthly`, `partialMonthlyEdges` is `true` when `start` is past the 1st of its month or
 * `end` is before the last day of its month — Analytics still returns those boundary months with
 * partial totals stamped `YYYY-MM-01`, so the tool surfaces a notice.
 */
export function validatePageviewDateRange(
  start: string,
  end: string,
  granularity: PageviewGranularity,
): PageviewDateRangeValidation {
  const parsedStart = parseCalendarDate(start);
  if (!parsedStart) {
    return {
      ok: false,
      message: `Invalid start date "${start}". Use a real calendar date in YYYY-MM-DD format (earliest ${PAGEVIEW_EARLIEST_DATE}).`,
    };
  }
  const parsedEnd = parseCalendarDate(end);
  if (!parsedEnd) {
    return {
      ok: false,
      message: `Invalid end date "${end}". Use a real calendar date in YYYY-MM-DD format.`,
    };
  }
  if (start < PAGEVIEW_EARLIEST_DATE) {
    return {
      ok: false,
      message: `Start date "${start}" is before ${PAGEVIEW_EARLIEST_DATE}, the earliest date available in the Wikimedia Analytics Pageviews dataset.`,
    };
  }
  if (start > end) {
    return {
      ok: false,
      message: `Start date "${start}" must be on or before end date "${end}".`,
    };
  }

  let partialMonthlyEdges = false;
  if (granularity === 'monthly') {
    const firstFullMonth =
      parsedStart.day === 1
        ? parsedStart.year * 12 + (parsedStart.month - 1)
        : parsedStart.year * 12 + parsedStart.month;
    const endMonthLastDay = daysInMonth(parsedEnd.year, parsedEnd.month);
    const lastFullMonth =
      parsedEnd.day === endMonthLastDay
        ? parsedEnd.year * 12 + (parsedEnd.month - 1)
        : parsedEnd.year * 12 + (parsedEnd.month - 2);
    if (firstFullMonth > lastFullMonth) {
      return {
        ok: false,
        message: `Monthly granularity requires at least one complete calendar month between "${start}" and "${end}" (e.g., first to last day of a month). Use granularity "daily" for shorter spans.`,
      };
    }
    partialMonthlyEdges = parsedStart.day > 1 || parsedEnd.day < endMonthLastDay;
  }

  return {
    ok: true,
    startCompact: parsedStart.compact,
    endCompact: parsedEnd.compact,
    partialMonthlyEdges,
  };
}

/**
 * Encode a canonical MediaWiki title for the Wikimedia Analytics Pageviews path segment: spaces
 * become underscores and every reserved path character (`/` in `AC/DC`, `?` in `What?`, `+` in
 * `C++`, non-ASCII) is percent-encoded.
 */
export function encodePageviewsArticle(title: string): string {
  return encodeURIComponent(title.replaceAll(' ', '_'));
}

/**
 * Normalize raw Wikimedia Analytics `items[]` entries into `{ date, views }` buckets, summing
 * `total` and selecting `peak` (earliest date on ties; `undefined` when `rawItems` is empty).
 *
 * Preserves explicit `views: 0` rows verbatim. Throws `ServiceUnavailable` when an item lacks a
 * valid `YYYYMMDD00` timestamp or a finite non-negative integer `views` count rather than
 * fabricating zero views or a guessed date.
 */
export function normalizePageviewsItems(rawItems: readonly AnalyticsPageviewItemRaw[]): {
  items: PageviewItem[];
  total: number;
  peak?: PageviewItem;
} {
  const items: PageviewItem[] = [];
  let total = 0;
  let peak: PageviewItem | undefined;

  for (const raw of rawItems) {
    const match =
      typeof raw.timestamp === 'string' ? ANALYTICS_TIMESTAMP_RE.exec(raw.timestamp) : null;
    if (!match) {
      throw serviceUnavailable(
        'Wikimedia Analytics Pageviews API returned an entry with a malformed timestamp.',
      );
    }
    const views = raw.views;
    if (typeof views !== 'number' || !Number.isInteger(views) || views < 0) {
      throw serviceUnavailable(
        'Wikimedia Analytics Pageviews API returned an entry with a missing or invalid views count.',
      );
    }
    const item: PageviewItem = { date: `${match[1]}-${match[2]}-${match[3]}`, views };
    items.push(item);
    total += views;
    if (!peak || item.views > peak.views) {
      peak = item;
    }
  }

  return {
    items,
    total,
    ...(peak && { peak }),
  };
}

/**
 * Find the most recent move date (`YYYY-MM-DD`, UTC) in MediaWiki's newest-first `logevents` list
 * where `params.target_title` equals `targetTitle` and the UTC date is on or after `start`.
 */
export function findRecentMoveDate(
  events: readonly ActionMoveLogEventRaw[],
  targetTitle: string,
  start: string,
): string | undefined {
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    if (event.params?.target_title !== targetTitle) continue;
    if (typeof event.timestamp !== 'string') continue;
    const date = event.timestamp.slice(0, 10);
    if (parseCalendarDate(date) && date >= start) return date;
  }
  return undefined;
}

/** Result of parsing an explicit `wikipedia_get_most_viewed` date (`YYYY-MM-DD` or `YYYY-MM`). */
export type MostViewedDateParse =
  | {
      ok: true;
      kind: 'daily' | 'monthly';
      date: string;
      pathSegment: string;
    }
  | { ok: false; message: string };

/**
 * Parse and validate an explicit `date` for Wikimedia Analytics `metrics/pageviews/top`:
 * `YYYY-MM-DD` (daily, earliest `2015-07-01`) or `YYYY-MM` (completed month → `YYYY/MM/all-days`,
 * earliest `2015-07`). Rejects malformed/non-existent calendar dates, pre-dataset dates, and
 * strictly future UTC days/months pre-fetch; today UTC and the current month pass through so
 * upstream 404 handles publication status without local clock-skew false negatives.
 */
export function parseMostViewedDate(rawDate: string, now = Date.now()): MostViewedDateParse {
  const date = rawDate.trim();
  const today = new Date(now).toISOString().slice(0, 10);
  const currentMonth = today.slice(0, 7);

  const parsedDay = parseCalendarDate(date);
  if (parsedDay) {
    if (date < PAGEVIEW_EARLIEST_DATE) {
      return {
        ok: false,
        message: `Date "${date}" is before ${PAGEVIEW_EARLIEST_DATE}, the earliest date available in the Wikimedia Analytics Pageviews dataset.`,
      };
    }
    if (date > today) {
      return {
        ok: false,
        message: `Date "${date}" is in the future (current UTC date is ${today}). Pass a past UTC day (YYYY-MM-DD) or completed month (YYYY-MM).`,
      };
    }
    return {
      ok: true,
      kind: 'daily',
      date,
      pathSegment: date.replaceAll('-', '/'),
    };
  }

  const monthMatch = ISO_MONTH_RE.exec(date);
  if (monthMatch) {
    const month = Number(monthMatch[2]);
    if (month >= 1 && month <= 12) {
      if (date < PAGEVIEW_EARLIEST_MONTH) {
        return {
          ok: false,
          message: `Month "${date}" is before ${PAGEVIEW_EARLIEST_MONTH}, the earliest month available in the Wikimedia Analytics Pageviews dataset.`,
        };
      }
      if (date > currentMonth) {
        return {
          ok: false,
          message: `Month "${date}" is in the future (current UTC month is ${currentMonth}). Pass a completed month in YYYY-MM format.`,
        };
      }
      return {
        ok: true,
        kind: 'monthly',
        date,
        pathSegment: `${monthMatch[1]}/${monthMatch[2]}/all-days`,
      };
    }
  }

  return {
    ok: false,
    message: `Invalid date "${rawDate}". Use a real calendar date in YYYY-MM-DD format (earliest ${PAGEVIEW_EARLIEST_DATE}) or a completed month in YYYY-MM format (earliest ${PAGEVIEW_EARLIEST_MONTH}).`,
  };
}

/**
 * Normalize raw Wikimedia Analytics `metrics/pageviews/top` `articles[]` entries into
 * `{ rank, title, views }`. Converts underscores to spaces while preserving raw UTF-8, unfiltered
 * entries, and upstream ranks (including ties). Throws `ServiceUnavailable` on malformed items.
 */
export function normalizeMostViewedArticles(
  rawArticles: readonly AnalyticsMostViewedArticleRaw[],
): MostViewedArticle[] {
  const articles: MostViewedArticle[] = [];
  for (const raw of rawArticles) {
    if (!raw || typeof raw !== 'object') {
      throw serviceUnavailable(
        'Wikimedia Analytics top-articles API returned a malformed article entry.',
      );
    }
    const title = typeof raw.article === 'string' ? raw.article.replaceAll('_', ' ') : '';
    if (!title.trim()) {
      throw serviceUnavailable(
        'Wikimedia Analytics top-articles API returned an entry with a missing or invalid article title.',
      );
    }
    const rank = raw.rank;
    if (typeof rank !== 'number' || !Number.isInteger(rank) || rank < 1) {
      throw serviceUnavailable(
        'Wikimedia Analytics top-articles API returned an entry with a missing or invalid rank.',
      );
    }
    const views = raw.views;
    if (typeof views !== 'number' || !Number.isInteger(views) || views < 0) {
      throw serviceUnavailable(
        'Wikimedia Analytics top-articles API returned an entry with a missing or invalid views count.',
      );
    }
    articles.push({ rank, title, views });
  }
  return articles;
}
