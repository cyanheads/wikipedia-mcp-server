/**
 * @fileoverview Pure CirrusSearch query normalization — straightens paired typographic double quotes
 * outside straight-quoted phrases and CirrusSearch regexes so phrase and operator matching works.
 * @module services/wikipedia/search-query
 */

const QUOTE_STRAIGHT = 0x0022; // "
const BACKSLASH = 0x005c; // \
const SLASH = 0x002f; // /
const HYPHEN = 0x002d; // -
const LETTER_I = 0x0069; // i
const LEFT_DOUBLE = 0x201c; // “
const LOW_DOUBLE = 0x201e; // „
const LEFT_GUILLEMET = 0x00ab; // «
const FULLWIDTH_QUOTE = 0xff02; // ＂

const RIGHT_DOUBLE_CHAR = '\u201D'; // ”
const LEFT_DOUBLE_CHAR = '\u201C'; // “
const RIGHT_GUILLEMET_CHAR = '\u00BB'; // »
const FULLWIDTH_QUOTE_CHAR = '\uFF02'; // ＂

/** Whether `index` sits at a CirrusSearch operator boundary (start of string, whitespace, or `(`, `+`, `!`). */
function isRegexBoundary(query: string, index: number): boolean {
  if (index === 0) return true;
  const prev = query.charCodeAt(index - 1);
  if (
    prev === 0x20 ||
    prev === 0x09 ||
    prev === 0x0a ||
    prev === 0x0d ||
    prev === 0x28 ||
    prev === 0x2b ||
    prev === 0x21
  ) {
    return true;
  }
  return /\s/.test(query[index - 1] ?? '');
}

/**
 * If a CirrusSearch regex (`-?insource:/` or `-?intitle:/`) starts at `index`, return the index of
 * its opening `/`; otherwise `-1`.
 */
function matchRegexStart(query: string, index: number): number {
  if (!isRegexBoundary(query, index)) return -1;
  let pos = index;
  if (query.charCodeAt(pos) === HYPHEN) pos++;
  if (query.startsWith('insource:/', pos)) return pos + 9;
  if (query.startsWith('intitle:/', pos)) return pos + 8;
  return -1;
}

/**
 * Scan from `openIndex + 1` for an unescaped `delimiterCode`, skipping `\` and the character
 * immediately after it. Returns `-1` if unclosed.
 */
function scanEscapedEnd(query: string, openIndex: number, delimiterCode: number): number {
  for (let j = openIndex + 1; j < query.length; j++) {
    const code = query.charCodeAt(j);
    if (code === BACKSLASH) {
      j++;
      continue;
    }
    if (code === delimiterCode) return j;
  }
  return -1;
}

/**
 * Straighten paired typographic double quotes inside an unprotected segment (guaranteed to contain
 * no straight `"` and no CirrusSearch regexes) in linear time.
 */
function normalizeSegment(seg: string): string {
  // Monotone closer cursors (-2 = unsearched, -1 = none remaining). Each closer character is scanned
  // at most once across the entire segment.
  let nextRightDouble = -2;
  let nextLeftDouble = -2;
  let nextRightGuillemet = -2;
  let nextFullwidth = -2;

  // 1-slot cache for odd trailing backslash checks so repeated openers sharing a closer stay O(1).
  let cachedBsPos = -1;
  let cachedBsOdd = false;
  const hasOddBackslashesBefore = (pos: number): boolean => {
    if (pos === 0 || seg.charCodeAt(pos - 1) !== BACKSLASH) return false;
    if (pos === cachedBsPos) return cachedBsOdd;
    let k = pos - 1;
    while (k >= 0 && seg.charCodeAt(k) === BACKSLASH) k--;
    cachedBsPos = pos;
    cachedBsOdd = ((pos - 1 - k) & 1) === 1;
    return cachedBsOdd;
  };

  const parts: string[] = [];
  let lastCopied = 0;
  let i = 0;

  while (i < seg.length) {
    const code = seg.charCodeAt(i);
    let closeIdx = -1;

    if (code === LEFT_DOUBLE) {
      if (nextRightDouble !== -1 && nextRightDouble <= i) {
        nextRightDouble = seg.indexOf(RIGHT_DOUBLE_CHAR, i + 1);
      }
      closeIdx = nextRightDouble;
    } else if (code === LOW_DOUBLE) {
      if (nextLeftDouble !== -1 && nextLeftDouble <= i) {
        nextLeftDouble = seg.indexOf(LEFT_DOUBLE_CHAR, i + 1);
      }
      if (nextRightDouble !== -1 && nextRightDouble <= i) {
        nextRightDouble = seg.indexOf(RIGHT_DOUBLE_CHAR, i + 1);
      }
      if (nextLeftDouble === -1) {
        closeIdx = nextRightDouble;
      } else if (nextRightDouble === -1) {
        closeIdx = nextLeftDouble;
      } else {
        closeIdx = Math.min(nextLeftDouble, nextRightDouble);
      }
    } else if (code === LEFT_GUILLEMET) {
      if (nextRightGuillemet !== -1 && nextRightGuillemet <= i) {
        nextRightGuillemet = seg.indexOf(RIGHT_GUILLEMET_CHAR, i + 1);
      }
      closeIdx = nextRightGuillemet;
    } else if (code === FULLWIDTH_QUOTE) {
      if (nextFullwidth !== -1 && nextFullwidth <= i) {
        nextFullwidth = seg.indexOf(FULLWIDTH_QUOTE_CHAR, i + 1);
      }
      closeIdx = nextFullwidth;
    } else {
      i++;
      continue;
    }

    // Do not straighten when an odd run of backslashes immediately precedes the closer: turning
    // the closer into ASCII `"` would escape it and break idempotency / CirrusSearch quoting.
    if (closeIdx !== -1 && !hasOddBackslashesBefore(closeIdx)) {
      parts.push(seg.slice(lastCopied, i), '"', seg.slice(i + 1, closeIdx), '"');
      lastCopied = closeIdx + 1;
      i = closeIdx + 1;
    } else {
      i++;
    }
  }

  if (parts.length === 0) return seg;
  if (lastCopied < seg.length) parts.push(seg.slice(lastCopied));
  return parts.join('');
}

/**
 * Straighten paired typographic double quotes (`“…”`, `„…“`, `„…”`, `«…»`, `＂…＂`) to ASCII `"`
 * outside straight-quoted phrases and `-?insource:/…/` / `-?intitle:/…/` regexes.
 *
 * Preserves inner whitespace as typed, leaves lone/unmatched marks (including inch marks using `”`,
 * which never opens a pair), straight-quoted spans (honoring `\"` and `\\`), CirrusSearch regexes
 * (honoring `\/` and `\\`; unclosed regexes protect the remainder), candidate spans crossing a
 * straight `"`, corner brackets (`「」`, `『』`), and single quotes/apostrophes untouched.
 * Strictly linear in input length and idempotent.
 */
export function normalizeSearchQuery(query: string): string {
  // Fast path: skip allocation when no typographic opener appears anywhere in the query.
  let hasOpener = false;
  for (let i = 0; i < query.length; i++) {
    const code = query.charCodeAt(i);
    if (
      code === LEFT_DOUBLE ||
      code === LOW_DOUBLE ||
      code === LEFT_GUILLEMET ||
      code === FULLWIDTH_QUOTE
    ) {
      hasOpener = true;
      break;
    }
  }
  if (!hasOpener) return query;

  const parts: string[] = [];
  let segStart = 0;
  let i = 0;

  while (i < query.length) {
    const code = query.charCodeAt(i);

    if (code === QUOTE_STRAIGHT) {
      if (i > segStart) parts.push(normalizeSegment(query.slice(segStart, i)));
      const closeIdx = scanEscapedEnd(query, i, QUOTE_STRAIGHT);
      if (closeIdx === -1) {
        // Unclosed straight quote: leave the remainder untouched so straightening a later pair
        // cannot hijack the open quote.
        parts.push(query.slice(i));
        return parts.join('');
      }
      parts.push(query.slice(i, closeIdx + 1));
      i = closeIdx + 1;
      segStart = i;
      continue;
    }

    if (code === HYPHEN || code === LETTER_I) {
      const slashIdx = matchRegexStart(query, i);
      if (slashIdx !== -1) {
        if (i > segStart) parts.push(normalizeSegment(query.slice(segStart, i)));
        const closeIdx = scanEscapedEnd(query, slashIdx, SLASH);
        if (closeIdx === -1) {
          // Unclosed CirrusSearch regex: leave the remainder untouched.
          parts.push(query.slice(i));
          return parts.join('');
        }
        parts.push(query.slice(i, closeIdx + 1));
        i = closeIdx + 1;
        segStart = i;
        continue;
      }
    }

    i++;
  }

  if (segStart === 0) return normalizeSegment(query);
  if (segStart < query.length) parts.push(normalizeSegment(query.slice(segStart)));
  return parts.join('');
}
