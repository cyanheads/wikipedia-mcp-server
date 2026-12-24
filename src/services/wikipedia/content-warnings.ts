/**
 * @fileoverview Extract recognized English Wikipedia content-warning `ambox` banners from raw
 * `action=parse` HTML before page-furniture stripping removes them.
 * @module services/wikipedia/content-warnings
 */

import { decodeEntities } from './text-characters.js';

/**
 * Recognized English Wikipedia `ambox` severity classes in priority order. When a banner carries
 * more than one severity token, the earliest entry wins.
 */
export const CONTENT_WARNING_TYPES = [
  'ambox-speedy',
  'ambox-delete',
  'ambox-content',
  'ambox-move',
] as const;

/** A recognized English Wikipedia content-warning severity class. */
export type ContentWarningType = (typeof CONTENT_WARNING_TYPES)[number];

/** One English Wikipedia content-warning banner extracted from parsed article HTML. */
export interface ContentWarning {
  /** Date tag from the banner when present (e.g. "July 2025"). */
  date?: string;
  /** Plain-text heading the banner sits under; absent above the first heading. */
  section?: string;
  /** Main warning message from the banner, with editor boilerplate removed. */
  text: string;
  /** Wikimedia message-box severity class. */
  type: ContentWarningType;
}

/**
 * HTML void elements that never have a closing tag, so container scans never walk past them looking
 * for a close tag.
 */
const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

/** Classes on elements stripped from banner text before plain-text extraction. */
const BANNER_DROP_CLASSES = new Set([
  'hide-when-compact',
  'date-container',
  'verbose',
  'sysop-show',
  'mw-inputbox-centered',
]);

/** Classes on elements stripped from `<h1..h6>` headings before plain-text normalization. */
const HEADING_DROP_CLASSES = new Set(['mw-editsection', 'mw-headline-number', 'cs1-hidden-error']);

/** `Multiple issues` wrapper classes (entity-decoded and lowercased) that wrap child banners. */
const WRAPPER_CLASSES = new Set(['ambox-multiple_issues', 'box-multiple_issues']);

/** Any element's open tag; group 1 is the tag name (hyphenated custom elements included). */
const OPEN_TAG = /<([a-z][a-z0-9-]*)(?=[\s/>])[^>]*>/i;

/** Single-pass attribute reader for an HTML open tag. */
const TAG_ATTRIBUTE =
  /(?<=\s)([a-z][a-z0-9:_-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'/>]+)))?/gi;

/** Inline `display:none` declaration inside a `style` attribute value. */
const DISPLAY_NONE_STYLE = /(?:^|;)\s*display\s*:\s*none(?:\s*!important)?\s*(?:;|$)/i;

/** Block or break tags replaced with a single space so adjacent sentences never jam together. */
const BLOCK_BREAK_TAG = /<\/?(?:br|hr|p|div|li|tr|td|th)(?=[\s/>])[^>]*>/gi;

/** Heading close tag scanner for O(1)-amortized pairing of `<h1..h6>` elements. */
const HEADING_CLOSE_TAG = /<\/(h[1-6])\s*>/gi;

/** Boilerplate prefixes dropped from `<small>` / `span.plainlinks` banner elements. */
const FIND_SOURCES_PREFIX = /^find sources:/i;
const LAST_EDITED_PREFIX = /^this page was last edited\b/i;

/** Parsed open-tag attributes needed for banner and heading classification. */
interface TagAttributes {
  classTokens: readonly string[];
  hiddenByStyle: boolean;
}

/**
 * Remove HTML comments in one linear pass. An unclosed `<!--` stays as text with everything after
 * it, matching the article renderer's comment pass.
 */
function dropComments(html: string): string {
  let kept = '';
  let cursor = 0;
  for (let open = html.indexOf('<!--'); open >= 0; open = html.indexOf('<!--', cursor)) {
    const close = html.indexOf('-->', open + 4);
    if (close < 0) break;
    kept += html.slice(cursor, open);
    cursor = close + 3;
  }
  return kept + html.slice(cursor);
}

/**
 * Read entity-decoded, lowercased `class` tokens and inline `display:none` from a single open tag.
 *
 * Decoding entities before splitting class tokens is essential because MediaWiki emits `&#95;` for
 * underscores in generated banner classes (`box-Multiple&#95;issues`, `ambox-multiple&#95;issues`).
 */
function parseTagAttributes(openTag: string): TagAttributes {
  const lower = openTag.toLowerCase();
  if (!lower.includes('class') && !lower.includes('style')) {
    return { classTokens: [], hiddenByStyle: false };
  }

  let classTokens: string[] = [];
  let hiddenByStyle = false;
  const attr = new RegExp(TAG_ATTRIBUTE.source, 'gi');
  for (let match = attr.exec(openTag); match; match = attr.exec(openTag)) {
    const name = (match[1] as string).toLowerCase();
    if (name === 'class') {
      const raw = match[2] ?? match[3] ?? match[4] ?? '';
      const decoded = decodeEntities(raw).trim();
      classTokens = decoded ? decoded.toLowerCase().split(/\s+/) : [];
    } else if (name === 'style') {
      const raw = match[2] ?? match[3] ?? match[4] ?? '';
      if (DISPLAY_NONE_STYLE.test(decodeEntities(raw))) hiddenByStyle = true;
    }
  }
  return { classTokens, hiddenByStyle };
}

/**
 * Find the inner end (`bodyEnd`, start of the closing tag) and outer end (`outerEnd`, just past the
 * closing tag) of the `tagName` element whose body begins at `from`, honoring nested elements of
 * the same tag name. An unclosed element runs to `unclosedEnd`.
 */
function elementBounds(
  html: string,
  tagName: string,
  from: number,
  unclosedEnd = html.length,
): { bodyEnd: number; outerEnd: number } {
  const boundary = new RegExp(`<${tagName}(?=[\\s/>])[^>]*>|</${tagName}\\s*>`, 'gi');
  boundary.lastIndex = from;
  let depth = 1;
  for (let next = boundary.exec(html); next; next = boundary.exec(html)) {
    if (next[0].startsWith('</')) {
      depth--;
      if (depth === 0) return { bodyEnd: next.index, outerEnd: next.index + next[0].length };
    } else if (!next[0].endsWith('/>')) {
      depth++;
    }
  }
  return { bodyEnd: unclosedEnd, outerEnd: unclosedEnd };
}

/**
 * Strip every `<...>` construct from `html` in one linear pass. Stopping at the first `<` with no
 * closing `>` leaves an unclosed trailing `<` intact without scanning past it, and jumping from
 * each `<` to the next `>` removes nested `<...<...>` prefixes in a single pass.
 */
function stripTags(html: string): string {
  let kept = '';
  let cursor = 0;
  for (let open = html.indexOf('<'); open >= 0; open = html.indexOf('<', cursor)) {
    const close = html.indexOf('>', open + 1);
    if (close < 0) break;
    kept += html.slice(cursor, open);
    cursor = close + 1;
  }
  return cursor === 0 ? html : kept + html.slice(cursor);
}

/**
 * Render an HTML fragment to collapsed single-line plain text: block/break tags become spaces,
 * remaining tags strip before entities decode once, and whitespace collapses.
 */
function htmlFragmentToPlainText(html: string): string {
  const end = html.lastIndexOf('>') + 1;
  const spaced = html.slice(0, end).replace(BLOCK_BREAK_TAG, ' ') + html.slice(end);
  return decodeEntities(stripTags(spaced)).replace(/\s+/g, ' ').trim();
}

/**
 * Drop every element matched by `shouldDrop` in one linear non-recursive pass over `html`.
 * Dropped elements advance past their closing tag (or EOF if unclosed), so no inner tag is rescanned.
 */
function dropMatchingElements(
  html: string,
  shouldDrop: (tagName: string, attrs: TagAttributes) => boolean,
): string {
  const tagged = html.slice(0, html.lastIndexOf('>') + 1);
  if (!tagged) return html;
  const openTag = new RegExp(OPEN_TAG.source, 'gi');
  let kept = '';
  let cursor = 0;
  for (let open = openTag.exec(tagged); open; open = openTag.exec(tagged)) {
    const tagName = (open[1] as string).toLowerCase();
    if (VOID_TAGS.has(tagName) || open[0].endsWith('/>')) continue;
    const attrs = parseTagAttributes(open[0]);
    if (!shouldDrop(tagName, attrs)) continue;
    kept += html.slice(cursor, open.index);
    const { outerEnd } = elementBounds(tagged, tagName, open.index + open[0].length, html.length);
    cursor = outerEnd;
    openTag.lastIndex = outerEnd;
  }
  return kept + html.slice(cursor);
}

/**
 * Drop outermost elements matching `matchOpen` whose plain text satisfies `shouldDropText`, in one
 * linear non-recursive pass. Every matched element advances past its closing tag whether kept or
 * dropped, so nested occurrences never trigger quadratic rescanning.
 */
function dropElementsByPlainText(
  html: string,
  matchOpen: (tagName: string, attrs: TagAttributes) => boolean,
  shouldDropText: (plainText: string) => boolean,
): string {
  const tagged = html.slice(0, html.lastIndexOf('>') + 1);
  if (!tagged) return html;
  const openTag = new RegExp(OPEN_TAG.source, 'gi');
  let kept = '';
  let cursor = 0;
  for (let open = openTag.exec(tagged); open; open = openTag.exec(tagged)) {
    const tagName = (open[1] as string).toLowerCase();
    if (VOID_TAGS.has(tagName) || open[0].endsWith('/>')) continue;
    const attrs = parseTagAttributes(open[0]);
    if (!matchOpen(tagName, attrs)) continue;
    const bodyStart = open.index + open[0].length;
    const { bodyEnd, outerEnd } = elementBounds(tagged, tagName, bodyStart, html.length);
    const plain = htmlFragmentToPlainText(html.slice(bodyStart, bodyEnd));
    if (shouldDropText(plain)) {
      kept += html.slice(cursor, open.index);
      cursor = outerEnd;
    }
    openTag.lastIndex = outerEnd;
  }
  return kept + html.slice(cursor);
}

/** Find the inner HTML of the first non-void element carrying whole class token `targetClass`. */
function findFirstElementByClass(html: string, targetClass: string): string | undefined {
  const tagged = html.slice(0, html.lastIndexOf('>') + 1);
  if (!tagged) return undefined;
  const openTag = new RegExp(OPEN_TAG.source, 'gi');
  for (let open = openTag.exec(tagged); open; open = openTag.exec(tagged)) {
    const tagName = (open[1] as string).toLowerCase();
    if (VOID_TAGS.has(tagName) || open[0].endsWith('/>')) continue;
    const { classTokens } = parseTagAttributes(open[0]);
    if (!classTokens.includes(targetClass)) continue;
    const bodyStart = open.index + open[0].length;
    const { bodyEnd } = elementBounds(tagged, tagName, bodyStart, html.length);
    return html.slice(bodyStart, bodyEnd);
  }
  return undefined;
}

/** Strip one enclosing pair of balanced parentheses around `text`, if present. */
function stripOuterParens(text: string): string {
  if (!text.startsWith('(') || !text.endsWith(')')) return text;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')') depth--;
    if (depth === 0 && i < text.length - 1) return text;
  }
  return depth === 0 ? text.slice(1, -1).trim() : text;
}

/** Normalize an `<h1..h6>` heading body to plain text, stripping edit links and hidden spans. */
function headingToPlainText(innerHtml: string): string {
  const cleaned = dropMatchingElements(
    innerHtml,
    (tagName, attrs) =>
      tagName === 'style' ||
      tagName === 'script' ||
      attrs.hiddenByStyle ||
      (tagName === 'sup' && attrs.classTokens.includes('reference')) ||
      attrs.classTokens.some((token) => HEADING_DROP_CLASSES.has(token)),
  );
  return htmlFragmentToPlainText(cleaned);
}

/** Extract the banner's date string from `.date-container .date` (or paren-stripped `.date-container`). */
function extractBannerDate(textContainerHtml: string): string | undefined {
  const container = findFirstElementByClass(textContainerHtml, 'date-container');
  if (container === undefined) return undefined;

  const visible = (html: string) =>
    dropMatchingElements(
      html,
      (tagName, attrs) => tagName === 'style' || tagName === 'script' || attrs.hiddenByStyle,
    );

  const innerDate = findFirstElementByClass(container, 'date');
  if (innerDate !== undefined) {
    const parsed = htmlFragmentToPlainText(visible(innerDate));
    if (parsed) return parsed;
  }

  const fallback = stripOuterParens(htmlFragmentToPlainText(visible(container)));
  return fallback || undefined;
}

/** Select the highest-priority warning type carried in `classTokens`, or `undefined` if excluded. */
function warningTypeForClasses(classTokens: readonly string[]): ContentWarningType | undefined {
  for (const type of CONTENT_WARNING_TYPES) {
    if (classTokens.includes(type)) return type;
  }
  return undefined;
}

/** Extract cleaned `text` and optional `date` from one qualifying `ambox` banner's body HTML. */
function extractBannerFields(
  bannerBodyHtml: string,
  type: ContentWarningType,
  classTokens: readonly string[],
): { text: string; date?: string } | undefined {
  const container =
    findFirstElementByClass(bannerBodyHtml, 'mbox-text-span') ??
    findFirstElementByClass(bannerBodyHtml, 'mbox-text') ??
    bannerBodyHtml;

  const date = extractBannerDate(container);
  const isSpeedy = type === 'ambox-speedy' || classTokens.includes('mbox-db');

  // Pass 1: unconditional boilerplate drops (compact-hidden text, dates, verbose/sysop/form chrome).
  let cleaned = dropMatchingElements(
    container,
    (tagName, attrs) =>
      tagName === 'style' ||
      tagName === 'script' ||
      tagName === 'form' ||
      attrs.hiddenByStyle ||
      attrs.classTokens.some((token) => BANNER_DROP_CLASSES.has(token)),
  );

  // Pass 2: drop `<small>` footers carrying `Find sources:` or `mbox-db` / `ambox-speedy` last-edited text.
  if (cleaned.toLowerCase().includes('<small')) {
    cleaned = dropElementsByPlainText(
      cleaned,
      (tagName) => tagName === 'small',
      (plain) =>
        FIND_SOURCES_PREFIX.test(plain) ||
        (isSpeedy && (plain === '' || LAST_EDITED_PREFIX.test(plain))),
    );
  }

  // Pass 3: drop standalone `span.plainlinks` blocks carrying `Find sources:` outside `.hide-when-compact`.
  if (cleaned.toLowerCase().includes('plainlinks')) {
    cleaned = dropElementsByPlainText(
      cleaned,
      (tagName, attrs) => tagName === 'span' && attrs.classTokens.includes('plainlinks'),
      (plain) => FIND_SOURCES_PREFIX.test(plain),
    );
  }

  const text = htmlFragmentToPlainText(cleaned);
  if (!text) return undefined;
  return date ? { text, date } : { text };
}

/**
 * Extract recognized English Wikipedia content-warning banners (`ambox-speedy`, `ambox-delete`,
 * `ambox-content`, `ambox-move`) from raw `action=parse` HTML in document order.
 *
 * Scans in linear time without mutating or calling into the full article renderer:
 * - Unwraps `Multiple issues` containers (`ambox-multiple_issues` / `box-Multiple_issues`, after
 *   HTML-entity decoding `class` attributes) without emitting the wrapper itself.
 * - Ignores `ambox-style`, `ambox-notice`, `ambox-protection`, and other non-warning classes.
 * - Attributes each banner to the latest preceding `<h1..h6>` heading when one precedes it.
 */
export function extractContentWarnings(html: string): ContentWarning[] {
  if (!html) return [];
  const uncommented = dropComments(html);
  const tagged = uncommented.slice(0, uncommented.lastIndexOf('>') + 1);
  if (!tagged) return [];

  // Pre-index heading close tags so repeated unclosed `<h2` / `<h2>` tags never scan super-linearly.
  const headingCloses = new Map<string, { tags: RegExpExecArray[]; next: number }>();
  const closeScan = new RegExp(HEADING_CLOSE_TAG.source, 'gi');
  for (let close = closeScan.exec(tagged); close; close = closeScan.exec(tagged)) {
    const tagName = (close[1] as string).toLowerCase();
    const list = headingCloses.get(tagName) ?? { tags: [], next: 0 };
    list.tags.push(close);
    headingCloses.set(tagName, list);
  }

  const warnings: ContentWarning[] = [];
  const openTag = new RegExp(OPEN_TAG.source, 'gi');
  let currentSection: string | undefined;

  for (let open = openTag.exec(tagged); open; open = openTag.exec(tagged)) {
    const tagName = (open[1] as string).toLowerCase();
    if (VOID_TAGS.has(tagName) || open[0].endsWith('/>')) continue;
    const bodyStart = open.index + open[0].length;

    // Track section headings in document order.
    if (/^h[1-6]$/.test(tagName)) {
      const attrs = parseTagAttributes(open[0]);
      const closes = headingCloses.get(tagName);
      if (!closes) continue;
      while ((closes.tags[closes.next]?.index ?? Number.POSITIVE_INFINITY) < bodyStart) {
        closes.next++;
      }
      const close = closes.tags[closes.next];
      if (!close) continue;
      if (!attrs.hiddenByStyle) {
        const heading = headingToPlainText(tagged.slice(bodyStart, close.index));
        if (heading) currentSection = heading;
      }
      openTag.lastIndex = close.index + close[0].length;
      continue;
    }

    if (tagName === 'style' || tagName === 'script') {
      const { outerEnd } = elementBounds(tagged, tagName, bodyStart, uncommented.length);
      openTag.lastIndex = outerEnd;
      continue;
    }

    const attrs = parseTagAttributes(open[0]);
    if (attrs.hiddenByStyle) {
      const { outerEnd } = elementBounds(tagged, tagName, bodyStart, uncommented.length);
      openTag.lastIndex = outerEnd;
      continue;
    }

    if ((tagName !== 'table' && tagName !== 'div') || !attrs.classTokens.includes('ambox')) {
      continue;
    }

    // Multiple issues wrappers carry their worst child's severity class; skip the wrapper and
    // continue scanning its descendants in document order.
    if (attrs.classTokens.some((token) => WRAPPER_CLASSES.has(token))) {
      continue;
    }

    const { bodyEnd, outerEnd } = elementBounds(tagged, tagName, bodyStart, uncommented.length);
    const type = warningTypeForClasses(attrs.classTokens);
    if (type !== undefined) {
      const extracted = extractBannerFields(
        uncommented.slice(bodyStart, bodyEnd),
        type,
        attrs.classTokens,
      );
      if (extracted) {
        warnings.push({
          type,
          text: extracted.text,
          ...(extracted.date !== undefined && { date: extracted.date }),
          ...(currentSection !== undefined && { section: currentSection }),
        });
      }
    }
    openTag.lastIndex = outerEnd;
  }

  return warnings;
}
