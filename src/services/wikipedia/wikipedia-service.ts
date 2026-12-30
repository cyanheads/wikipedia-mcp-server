/**
 * @fileoverview Wikipedia service — wraps the MediaWiki REST API and Action API.
 * @module services/wikipedia/wikipedia-service
 */

import { z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  invalidRequest,
  JsonRpcErrorCode,
  McpError,
  notFound,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import type { RequestContext } from '@cyanheads/mcp-ts-core/utils';
import {
  createPacer,
  decodeCursor,
  encodeCursor,
  fetchWithTimeout,
  logger,
  withExtra,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { type ContentWarning, extractContentWarnings } from './content-warnings.js';
import {
  hasOverriddenDisplayNone,
  hasTextDecoration,
  hasVisibleBorderTop,
  htmlAttribute,
  isBlockDisplay,
  isHiddenByInlineStyle,
  isNegativeMarginInlineBlock,
} from './inline-style.js';
import { linearizeMathml } from './mathml.js';
import {
  ANALYTICS_PAGEVIEWS_BASE,
  ANALYTICS_TOP_BASE,
  encodePageviewsArticle,
  findRecentMoveDate,
  isWikimediaWikipediaHost,
  MOST_VIEWED_MAX_LIMIT,
  normalizeMostViewedArticles,
  normalizePageviewsItems,
  PAGEVIEW_EARLIEST_DATE,
  PAGEVIEW_EARLIEST_MONTH,
  parseMostViewedDate,
  projectFromBaseUrl,
  validatePageviewDateRange,
} from './pageviews.js';
import { fetchRevisionComparison } from './revision-comparison.js';
import {
  accumulateRevisionCounts,
  type DecodedRevisionsCountCursor,
  decodeRevisionsCountCursor,
  decodeRevisionsCursor,
  encodeRevisionsCountCursor,
  encodeRevisionsCursor,
  mapCountRevisionBounds,
  mapRevisionBounds,
  normalizeRevisionEntries,
  parseRevisionDateRange,
  periodResumeBoundary,
  REVISION_COUNT_MAX_REQUESTS,
} from './revisions.js';
import { normalizeSearchQuery } from './search-query.js';
import { fenceCodeBlock, listLine, tableDelimiterRow, tableRow } from './text-blocks.js';
import {
  BLOCK_MARK,
  decodeEntities,
  SUBSCRIPT_GLYPHS,
  SUPERSCRIPT_GLYPHS,
} from './text-characters.js';
import type {
  ActionApiErrorRaw,
  ActionExtractsRaw,
  ActionGeoSearchRaw,
  ActionInterwikiRaw,
  ActionLangLinksRaw,
  ActionMoveLogRaw,
  ActionPageMetaQueryRaw,
  ActionPageMetaRaw,
  ActionParseTextRaw,
  ActionRedirectRaw,
  ActionRevisionsRaw,
  ActionSearchRaw,
  ActionSectionsRaw,
  ActionTitleResolveRaw,
  AnalyticsMostViewedRaw,
  AnalyticsPageviewsRaw,
  MostViewedQuery,
  MostViewedResult,
  PageviewsQuery,
  PageviewsResult,
  PendingReview,
  RestSummaryRaw,
  RevisionComparisonQuery,
  RevisionCountBucket,
  RevisionsQuery,
  RevisionsResult,
  SiteMatrixLanguage,
  SiteMatrixRaw,
  UnnameablePageRaw,
} from './types.js';

// ---------------------------------------------------------------------------
// Parser-HTML → plain-text pipeline
// ---------------------------------------------------------------------------

/**
 * Matches a section-heading line in wikitext or a plain-text extract (`== Title ==`,
 * `=== Title ===`, up to level 6). Group 1 is the leading `=` run, group 2 the trimmed title.
 * Global + multiline; only ever consumed via `String.prototype.matchAll`, which clones the regex
 * internally, so sharing this single instance across call sites is safe (no `lastIndex` bleed).
 */
const HEADING_LINE = /^(={2,6})\s*(.+?)\s*\1\s*$/gm;

/*
 * Every open-tag attribute rule in this file reads an attribute name only where whitespace precedes
 * it, `(?<=\s)class`. A `\b` boundary also matches after a hyphen, and MediaWiki passes an editor's
 * `data-*` attributes through, so `\bclass` or `\bstyle` would read a `data-x-class` or `data-x-style`
 * standing before the real attribute, or in place of it.
 */

/**
 * Open-tag test for any of the given class tokens, compiled once per rule. A token matches whole, so
 * `navbar` does not reach `navbar-ct-mini`, the title beside a navbar's edit links.
 */
function hasClass(...tokens: string[]): (openTag: string) => boolean {
  const re = new RegExp(
    `(?<=\\s)class\\s*=\\s*"(?:[^"]*\\s)?(?:${tokens.join('|')})(?=[\\s"])`,
    'i',
  );
  return (openTag) => re.test(openTag);
}

/**
 * `role="presentation"` is the parser's own marker for a table it lays content out in rather than
 * one holding data — set by `{{col-begin}}`, succession boxes, and the other layout templates — so
 * it tracks new layout templates instead of a hand-maintained class list.
 */
const PRESENTATION_ROLE = /(?<=\s)role\s*=\s*"presentation"/i;

/**
 * MediaWiki's marker for page furniture that is not article content. Maintenance banners
 * (`{{Update}}` and the rest of the ambox family) are `role="presentation"` tables carrying it, so
 * the marker is what separates a layout table wrapping real prose from one wrapping an editor
 * notice about the article.
 *
 * On its own it does not establish that an element is furniture — see {@link isFurniture}.
 */
const NOT_CONTENT = /(?<=\s)class\s*=\s*"[^"]*\bmetadata\b/i;

/** Whether a table lays out article content, and so must survive rather than be dropped. */
function isLayoutTable(openTag: string): boolean {
  return PRESENTATION_ROLE.test(openTag) && !NOT_CONTENT.test(openTag);
}

/** An open tag's `class` attribute value. */
const CLASS_ATTRIBUTE = /(?<=\s)class\s*=\s*"([^"]*)"/i;

/** Phylogenetic trees carry article content, independently of selectable data tables. */
const isClade = hasClass('clade');

/** Ancestry charts list numbered ancestors once in ascending numeric order, unindexed. */
const isAhnentafel = hasClass('ahnentafel');

/** Family tree charts list each box once in document order with a connector-omission notice, unindexed. */
const isTreeChart = hasClass('tree-chart');

/**
 * How a table holding data is rendered: `grid` for a `wikitable`, as pipe rows; `infobox` as one
 * `label: value` line per row. Tested on whole class tokens, so `infobox-subbox` and the other
 * `infobox-*` parts an infobox is built from do not count as infoboxes of their own.
 *
 * A layout table is never a data table, whatever its classes: a standalone succession box is
 * `role="presentation" class="wikitable succession-box"`, and its cells are prose lines.
 */
function dataTableKind(openTag: string): 'grid' | 'infobox' | undefined {
  if (isLayoutTable(openTag)) return;
  const tokens = CLASS_ATTRIBUTE.exec(openTag)?.[1]?.split(/\s+/) ?? [];
  if (tokens.includes('infobox')) return 'infobox';
  if (tokens.includes('wikitable')) return 'grid';
  return;
}

/** The parser's marker for an element that points elsewhere rather than carrying prose. */
const NAVIGATION_ROLE = /(?<=\s)role\s*=\s*"navigation"/i;

/**
 * Sister-project boxes (`sistersitebox`) and portal boxes — English/Chinese `portalbox`,
 * French/Arabic `bandeau-portail`, and Italian `itwiki-template-occhiello` — are furniture on any
 * tag without requiring `metadata`.
 */
const isUnconditionalFurniture = hasClass(
  'sistersitebox',
  'portalbox',
  'bandeau-portail',
  'itwiki-template-occhiello',
);

/**
 * Container families whose entire body is furniture when paired with {@link NOT_CONTENT} on tags
 * outside `table`/`div` (those two tags drop `ambox`, `mbox`, `fmbox`, and non-`listen` `side-box`
 * unconditionally in {@link DROP_RULES}).
 */
const FURNITURE_BOX = hasClass('side-box', 'ambox', 'mbox', 'fmbox');

/**
 * Whether an element is page furniture, judged from its open tag whatever its tag name.
 *
 * {@link NOT_CONTENT} alone does not decide this. French Wikipedia's `{{Article détaillé}}` — the
 * pointer to the fuller article on a subtopic, the counterpart of English Wikipedia's `{{Main}}` — is
 * `<div class="bandeau-container bandeau-section metadata bandeau-niveau-information">`, so the marker
 * also sits on links a reader is meant to follow. `fr:Paris` carries 46 of those against 7
 * maintenance banners of the same `bandeau-container … metadata` shape, so dropping every element
 * carrying the marker deletes several times more content there than furniture.
 *
 * `sistersitebox`, `portalbox`, `bandeau-portail`, and `itwiki-template-occhiello` are always
 * furniture on any tag. Elsewhere, {@link NOT_CONTENT} must pair with one of the
 * {@link FURNITURE_BOX} families or `role="navigation"` (`{{Portal bar}}`, `{{Sister bar}}`). A
 * hatnote is `role="note"` (or `role="navigation"` without `metadata`, as on German
 * `div.hauptartikel`/`div.sieheauch`) and keeps its text either way.
 */
function isFurniture(openTag: string): boolean {
  return (
    isUnconditionalFurniture(openTag) ||
    (NOT_CONTENT.test(openTag) && (FURNITURE_BOX(openTag) || NAVIGATION_ROLE.test(openTag)))
  );
}

/**
 * Single-pass attribute scanner for an HTML open tag: reads each attribute name and quoted or
 * bare value sequentially in linear time, so `data-*` lookalikes and text quoted inside other
 * attribute values are never mistaken for `width`, `height`, `alt`, or `href`.
 */
const TAG_ATTRIBUTE =
  /(?<=\s)([a-z][a-z0-9:_-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|((?:[^\s"'<>/]|\/(?!>))+)))?/gi;

/** Fast pre-check so non-Wikidata `<a>` tags skip attribute scanning. */
const WIKIDATA_STATEMENT_HINT = /wikidata\.org\/wiki\/Q\d/i;

/**
 * Wikidata statement-edit anchor (`https://www.wikidata.org/wiki/Q123#P456`, with optional query
 * params such as `?uselang=en`). English, Dutch, and other editions emit Wikidata edit-pencil
 * icons inside these links without `wikidata-link*` or `noprint` classes. Ordinary item links
 * (`Q42`) and property pages (`Property:P31`) do not match.
 */
const WIKIDATA_STATEMENT_LINK =
  /^https?:\/\/(?:www\.)?wikidata\.org\/wiki\/Q\d+(?:\?[^"#]*)?#P\d+/i;

function isWikidataEditAnchor(openTag: string): boolean {
  if (!WIKIDATA_STATEMENT_HINT.test(openTag)) return false;
  const attr = new RegExp(TAG_ATTRIBUTE.source, 'gi');
  for (let match = attr.exec(openTag); match; match = attr.exec(openTag)) {
    if ((match[1] as string).toLowerCase() === 'href') {
      const href = match[2] ?? match[3] ?? match[4];
      return href !== undefined && WIKIDATA_STATEMENT_LINK.test(href);
    }
  }
  return false;
}

/**
 * Links for editing the page or its Wikidata item rather than content: `Module:Navbar`'s `navbar`
 * (English "view · talk · edit", French "modifier"), Spanish infoboxes' `wikidata-link`
 * ("[editar datos en Wikidata]"), and French infoboxes' `wikidata-linkback` edit-pencil spans.
 * Named by class, not by `noprint`, which also marks content inside infoboxes — an age, a date's
 * "137 years ago", German coordinates.
 */
const isEditLinks = hasClass('navbar', 'wikidata-link', 'wikidata-linkback');

/**
 * Module:Chart (`div.chart`) and EasyTimeline (`div.timeline-wrapper`) draw bars, pie slices, or
 * timelines visually. Axes and legends alone lose their meaning, and timeline images disappear.
 */
const isChartDiv = hasClass('chart', 'timeline-wrapper');

/** Whether an element is a visual chart replaced by `[chart omitted]` when visible. */
function isChartElement(openTag: string, tagName: string): boolean {
  return tagName === 'wiki-chart' || (tagName === 'div' && isChartDiv(openTag));
}

/** Match a declaration, not a property such as backface-visibility. */
const HIDDEN_VISIBILITY =
  /(?<=\s)style\s*=\s*"(?:[^"]*;)?\s*visibility\s*:\s*hidden\s*(?:!important\s*)?[;"]/i;

const isNoprint = hasClass('noprint');
const isPlainlinks = hasClass('plainlinks');
const isDablink = hasClass('dablink');
const isSideBox = hasClass('side-box');
const isListen = hasClass('listen');
const isDroppedTableClass = hasClass(
  'navbox',
  'navbox-inner',
  'navbox-subgroup',
  'vertical-navbox',
  'navigatie-tabel',
  'navbox2',
  'navbox2-inner',
  'navbox2-subgroup',
  'CdA',
  'sidebar',
  'metadata',
  'ambox',
  'mbox',
  'fmbox',
);
const isDroppedDivClass = hasClass(
  'spoken-wikipedia',
  'infobox-caption',
  'preview-warning',
  'navbox',
  'navbox-container',
  'navigatie',
  'navbox2',
  'navileiste',
  'barbox',
  'bandeau-icone',
  'ambox',
  'mbox',
  'fmbox',
);

/**
 * Elements dropped whole from parser HTML, keyed by tag name. Each value tests the element's own
 * open tag, so a rule reaches only the elements carrying the artifact it is written for.
 *
 * `figure` goes because the plain-text conventions of the full-article extract path drop it too.
 * Named table and div furniture goes explicitly: navboxes (`div.navbox`, `div.navbox-container`,
 * `div.navigatie`, `div.navbox2`, `div.navileiste`, `table.navbox`, `table.navbox-inner`,
 * `table.navbox-subgroup`, `table.vertical-navbox`, `table.navigatie-tabel`, `table.navbox2`,
 * `table.navbox2-inner`, `table.navbox2-subgroup`, `table.CdA`), sidebars (`table.sidebar`),
 * message boxes (`ambox`, `mbox`, `fmbox` on `table` and `div` without requiring `metadata`),
 * `metadata` tables (whole-token on `<table>` only, leaving French `div.bandeau-container.metadata`
 * hatnotes intact), non-`listen` `div.side-box` panels (keeping `{{Listen}}` audio prose),
 * non-layout/non-data/non-`dablink` `table.noprint` stub boxes (keeping `role="presentation"`
 * succession boxes, Hungarian `table.dablink.noprint` hatnotes, and `wikitable`/`infobox` tables),
 * `tr.noprint.plainlinks` infobox sister-project rows (plus Japanese single-`Template:`-link
 * `tr.noprint` footer rows checked in {@link dropElements}), and `div.barbox` bar charts. Any other
 * table survives for {@link renderDataTables} — as a data table, a clade
 * tree, an ancestry/tree chart, a layout wrapper when it holds nested tables, or a leaf pipe-row
 * table. `div.spoken-wikipedia` is `{{Spoken Wikipedia}}`, whose body is a duration, the revision
 * date the recording was read from, and a disclaimer that later edits are not reflected — claims
 * about the article rather than any of its content, and the audio itself is not reachable from
 * plain text. `div.infobox-caption` is an infobox image's or map's caption, which a rendered
 * infobox would otherwise print as a stray line between the title and the first field — dropped for
 * the same reason `figure` is: it describes a picture the text cannot carry. `span.cs1-maint` and
 * `span.cs1-hidden-error` are Citation Style 1's editor-facing messages ("{{cite book}}: CS1 maint:
 * ignored ISBN errors"), which the page hides through TemplateStyles CSS rather than an inline
 * style, so {@link isHiddenByInlineStyle} never sees them. `span.cs1-visible-error` stays: readers see
 * it.
 *
 * The rest are artifacts of asking the parser for one section in isolation: for a section that cites
 * something, `sup.reference` is the `[1]` footnote marker whose target is not in the payload,
 * `ol.references` is the reference list the parser appends after the content, and
 * `span.mw-ext-cite-error` is its complaint that the article's `<references/>` tag lives in a section
 * this payload does not contain. A section citing nothing carries none of the three.
 * `div.preview-warning` is the same kind of artifact. `action=parse` renders the section as an edit
 * preview, so templates emit editor-only notices ("Preview warning: Page using … with deprecated
 * parameter …") that the saved page never shows.
 */
const DROP_RULES: ReadonlyMap<string, (openTag: string) => boolean> = new Map<
  string,
  (openTag: string) => boolean
>([
  ['style', () => true],
  ['script', () => true],
  ['figure', () => true],
  [
    'table',
    (openTag) =>
      isDroppedTableClass(openTag) ||
      (isNoprint(openTag) &&
        !isDablink(openTag) &&
        !isLayoutTable(openTag) &&
        !dataTableKind(openTag)),
  ],
  ['div', (openTag) => isDroppedDivClass(openTag) || (isSideBox(openTag) && !isListen(openTag))],
  ['tr', (openTag) => isNoprint(openTag) && isPlainlinks(openTag)],
  ['a', isWikidataEditAnchor],
  ['sup', hasClass('reference')],
  ['ol', hasClass('references')],
  ['span', hasClass('mw-ext-cite-error', 'cs1-maint', 'cs1-hidden-error')],
]);

/**
 * Tags with no end tag. A nesting walk started from one would find no close and consume the rest of
 * the payload, so they are never treated as containers — the generic tag strip removes them.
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

/**
 * Any element's open tag; group 1 is the tag name (hyphenated custom elements such as
 * `<wiki-chart>` match whole). Held without the global flag and cloned per scan, so no
 * `lastIndex` from one document's walk can bleed into the next.
 */
const OPEN_TAG = /<([a-z][a-z0-9-]*)(?=[\s/>])[^>]*>/i;

/**
 * Any `<img>` tag, scanned in one linear pass before {@link dropElements}. The tag's own text stops
 * at a `<` as well as at its `>`: the parser escapes both inside attribute values
 * (`alt="{\displaystyle H&gt;0}"`), so stopping there never cuts a real tag short.
 */
const IMAGE_TAG = /<img\b[^<>]*>/gi;

/**
 * The Math extension's rendered formula on a setup that still serves images: a `display:none` MathML
 * twin for screen readers, then an `<img>` whose `alt` carries the TeX the article itself stores.
 * Dropping the hidden twin keeps the formula from rendering twice; recovering the `alt` keeps the
 * TeX, which lived only inside that twin's `<annotation>` before. Wikimedia's editions now serve
 * visible MathML alone ({@link MATH_ELEMENT}).
 */
const MATH_FALLBACK_CLASS = /(?<=\s)class\s*=\s*"[^"]*\bmwe-math-fallback-image-[^"]*"/i;

/** MediaWiki's class on rendered `[[File:...]]` images, including math-sign templates. */
const isFileElement = hasClass('mw-file-element');

/**
 * Unicode integral glyphs that Wikipedia's `{{oiint}}`, `{{oiiint}}`, and `{{intorient}}` templates
 * emit as `class="mw-file-element"` `<img>` tags because AMS-LaTeX lacks the commands. Only the
 * commands with a single Unicode code point are mapped; other `mw-file-element` images stay dropped.
 */
const INTEGRAL_IMAGE_GLYPHS: ReadonlyMap<string, string> = new Map([
  ['\\oiint', '∯'],
  ['\\oiiint', '∰'],
  ['\\ointclockwise', '∲'],
  ['\\varointclockwise', '∲'],
  ['\\ointctrclockwise', '∳'],
  ['\\varointctrclockwise', '∳'],
]);

/** The `alt` attribute of a single tag, still HTML-escaped as the parser emitted it. */
const ALT_ATTRIBUTE = /(?<=\s)alt\s*=\s*"([^"]*)"/i;

/** Fast pre-check so lines with no `<img>` skip icon scanning completely. */
const ICON_HINT = /<img\b/i;

/** Maximum width and height (in px) for an inline status/flag/chess `<img>` icon. */
const ICON_MAX_PX = 30;

/** Strict positive decimal integer string for icon `width`/`height` attributes. */
const POSITIVE_INT = /^\d+$/;

/** A positive integer dimension within `1..ICON_MAX_PX`, or `undefined`. */
function iconDimension(raw: string | undefined): number | undefined {
  if (!raw || !POSITIVE_INT.test(raw)) return;
  const value = Number(raw);
  return value >= 1 && value <= ICON_MAX_PX ? value : undefined;
}

/**
 * Decoded, whitespace-normalized `alt` text of a qualifying inline icon `<img>` (`width` and
 * `height` both positive integers `1..30`, non-empty `alt`, not hidden or furniture/edit chrome),
 * or `undefined` if the image stays dropped.
 */
function iconAlt(openTag: string): string | undefined {
  if (isHiddenByInlineStyle(openTag) || isFurniture(openTag) || isEditLinks(openTag)) return;
  const attr = new RegExp(TAG_ATTRIBUTE.source, 'gi');
  let width: string | undefined;
  let height: string | undefined;
  let alt: string | undefined;
  for (let match = attr.exec(openTag); match; match = attr.exec(openTag)) {
    const name = (match[1] as string).toLowerCase();
    const value = match[2] ?? match[3] ?? match[4];
    if (name === 'width' && width === undefined) width = value;
    else if (name === 'height' && height === undefined) height = value;
    else if (name === 'alt' && alt === undefined) alt = value;
  }
  if (iconDimension(width) === undefined || iconDimension(height) === undefined) return;
  if (alt === undefined) return;
  const decoded = decodeEntities(alt).replace(/\s+/g, ' ').trim();
  return decoded || undefined;
}

/**
 * Render one line-broken HTML fragment to plain text while expanding surviving icon `<img>` tags.
 *
 * Math fallback images and integral glyphs were already replaced in {@link prepareInlineHtml},
 * dropped ancestors are gone from {@link dropElements}, and headings / `<pre>` / TOC lines strip
 * tags before reaching here — so every qualifying `<img>` remaining on a line is a real icon. A
 * single icon with no other non-whitespace text on the line renders bare `alt`; beside other text
 * (or another icon) each icon renders as `(alt)` spaced cleanly from its neighbors. Entities in
 * both text and `alt` are decoded once, and decoded `<tag>` text in `alt` never passes through
 * {@link stripTags}. Runs in linear time in `lineHtml.length`.
 */
function renderHtmlLine(lineHtml: string, preserveNewlines = false): string {
  const spaceRe = preserveNewlines ? /[^\S\n]+/g : /\s+/g;
  const normalize = (value: string) =>
    (preserveNewlines
      ? value.replace(spaceRe, ' ').replace(/ *\n */g, '\n')
      : value.replace(spaceRe, ' ')
    ).trim();

  if (!ICON_HINT.test(lineHtml)) return normalize(decodeEntities(stripTags(lineHtml)));

  const tagged = taggedPrefix(lineHtml);
  const img = new RegExp(IMAGE_TAG.source, 'gi');
  const parts: Array<{ icon: boolean; text: string }> = [];
  let cursor = 0;
  let iconCount = 0;
  let hasText = false;

  const pushText = (raw: string) => {
    if (!raw) return;
    const text = decodeEntities(stripTags(raw)).replace(spaceRe, ' ');
    if (/\S/.test(text)) hasText = true;
    const prev = parts.at(-1);
    if (prev && !prev.icon) prev.text += text;
    else parts.push({ icon: false, text });
  };

  for (let match = img.exec(tagged); match; match = img.exec(tagged)) {
    const alt = iconAlt(match[0]);
    if (alt === undefined) continue;
    pushText(lineHtml.slice(cursor, match.index));
    parts.push({ icon: true, text: alt });
    iconCount++;
    cursor = match.index + match[0].length;
  }
  pushText(lineHtml.slice(cursor));

  if (iconCount === 0) return normalize(parts[0]?.text ?? '');
  if (iconCount === 1 && !hasText) return (parts.find((part) => part.icon)?.text ?? '').trim();

  let out = '';
  for (const part of parts) {
    if (part.icon) {
      if (out && !/[\s([{]$/.test(out)) out += ' ';
      out += `(${part.text})`;
    } else {
      if (!part.text) continue;
      if (out.endsWith(')') && !/^[\s.,;:!?)\]}]/.test(part.text)) out += ' ';
      out += part.text;
    }
  }
  return normalize(out);
}

/**
 * A MathML formula, visible — the form both the parser and TextExtracts' HTML mode now emit, with no
 * fallback image and no hidden twin. Group 1 is the open tag's attributes, whose `alttext` carries the
 * TeX where the page has it; group 2 is the presentation markup, linearized when it has none. The
 * open tag is read attribute by attribute because that TeX holds a literal `>` (`\varepsilon >0`),
 * which would end a `[^>]*` match mid-attribute and spill the rest of the formula into the text. A
 * `<` ends the open tag's scan, quoted or not: TextExtracts escapes it in an attribute
 * (`0&lt;|x-p|`), so stopping there never cuts a real tag short. The body cannot run into another
 * `<math`, so an unclosed formula swallows nothing past the next one.
 */
const MATH_ELEMENT =
  /<math\b((?:"[^"<]*"|'[^'<]*'|[^<>"'])*)>((?:(?!<math\b)[\s\S])*?)<\/math\s*>/gi;

/** The `alttext` attribute of a `<math>` open tag, still HTML-escaped. */
const ALTTEXT_ATTRIBUTE = /(?<=\s)alttext\s*=\s*"([^"]*)"/i;

/**
 * A display formula's mark, on the fallback image (its `-display` class) or a visible `<math>` (its
 * `display="block"`). A browser lays a display formula out on a line of its own, so its text gets one.
 */
const DISPLAY_FORMULA = /\bmwe-math-fallback-image-display\b|(?<=\s)display\s*=\s*["']?block\b/i;

/**
 * Index just past the end tag closing the `tagName` element whose body starts at `from`, honoring
 * nesting so an inner element of the same tag does not end the outer one — the ordinary case for
 * Wikipedia tables, where a non-greedy match would stop at an inner `</table>` and spill the outer
 * table's remaining cells into the text as prose. An unclosed element runs to the end of `html`.
 */
function elementEnd(
  html: string,
  tagName: string,
  from: number,
  unclosedEnd = html.length,
): number {
  const boundary = new RegExp(`<${tagName}(?=[\\s/>])[^>]*>|</${tagName}\\s*>`, 'gi');
  boundary.lastIndex = from;
  let depth = 1;
  for (let next = boundary.exec(html); next; next = boundary.exec(html)) {
    depth += next[0].startsWith('</') ? -1 : 1;
    if (depth === 0) return next.index + next[0].length;
  }
  return unclosedEnd;
}

/**
 * Whether an element must be dropped whole, judged from its open tag alone.
 *
 * The hidden-element test comes first and is tag-agnostic: MediaWiki hides screen-reader MathML and
 * unrendered gadget chrome behind an inline `display:none` on whatever element wraps them, so an
 * enumeration of gadget class names would keep needing new entries. Whatever the page does not
 * render is not content. {@link isFurniture} and {@link isEditLinks} are tag-agnostic for the same
 * reason — the families they name are emitted as a `<div>` on one edition and a `<p>`, a `<td>`, or
 * a `<table>` on another.
 */
function isDropped(openTag: string, tagName: string): boolean {
  if (isHiddenByInlineStyle(openTag) || isFurniture(openTag) || isEditLinks(openTag)) return true;
  return DROP_RULES.get(tagName)?.(openTag) ?? false;
}

/** Fast pre-check so non-template `href` values skip URL parsing. */
const TEMPLATE_HREF_HINT = /template(?::|%3a)/i;

/** Canonical MediaWiki `/wiki/Template:<name>` path (percent-encoded colon allowed). */
const TEMPLATE_WIKI_PATH = /^\/wiki\/template(?::|%3a)./i;

/** Query `title=Template:<name>` parameter on `/w/index.php`. */
const TEMPLATE_TITLE = /^template:./i;

/** First row boundary after a `<tr class="noprint">` open tag: its close or a nested row/table. */
const TR_NOPRINT_BOUNDARY = /<\/tr\s*>|<tr(?=[\s/>])|<table(?=[\s/>])/gi;

/** Closed `<a>` open or close tag inside a row body; stops at `<` as well as `>` to stay linear. */
const ANCHOR_BOUNDARY = /<(\/?)a(?=[\s/>])[^<>]*>/gi;

/** Any `<a` open-tag start (closed or unclosed) for rejecting extra or malformed anchors. */
const ANCHOR_OPENER_START = /<a(?=[\s/>])/i;

/** Whether `rawHref` targets a `Template:` page via `/wiki/Template:` or `/w/index.php?title=Template:`. */
function isTemplateLinkHref(rawHref: string): boolean {
  const decoded = decodeEntities(rawHref).trim();
  if (!TEMPLATE_HREF_HINT.test(decoded)) return false;
  const parsed = URL.parse(decoded, 'https://wikipedia.invalid');
  if (!parsed) return false;
  if (
    (parsed.origin !== 'https://wikipedia.invalid' || !decoded.startsWith('/')) &&
    projectFromBaseUrl(parsed.origin) === undefined
  ) {
    return false;
  }
  if (TEMPLATE_WIKI_PATH.test(parsed.pathname)) return true;
  if (parsed.pathname === '/w/index.php') {
    const title = parsed.searchParams.get('title');
    return title !== null && TEMPLATE_TITLE.test(title);
  }
  return false;
}

/** Whether an `<a>` open tag's first `href` attribute points to a `Template:` page. */
function isTemplateAnchor(openTag: string): boolean {
  const attr = new RegExp(TAG_ATTRIBUTE.source, 'gi');
  for (let match = attr.exec(openTag); match; match = attr.exec(openTag)) {
    if ((match[1] as string).toLowerCase() === 'href') {
      const href = match[2] ?? match[3] ?? match[4];
      return href !== undefined && isTemplateLinkHref(href);
    }
  }
  return false;
}

/**
 * Whether a closed, flat `<tr class="noprint">` body holds only a single `Template:` link with no
 * other visible text (Japanese infobox `テンプレートを表示` footer rows).
 */
function isSingleTemplateLinkBody(body: string): boolean {
  const anchor = new RegExp(ANCHOR_BOUNDARY.source, 'gi');
  const first = anchor.exec(body);
  if (!first || first[1] === '/' || first[0].endsWith('/>')) return false;
  if (!isTemplateAnchor(first[0])) return false;

  const firstEnd = first.index + first[0].length;
  const second = anchor.exec(body);
  if (second?.[1] !== '/') return false;
  if (ANCHOR_OPENER_START.test(body.slice(firstEnd, second.index))) return false;

  const after = body.slice(second.index + second[0].length);
  if (anchor.exec(body) || ANCHOR_OPENER_START.test(after)) return false;

  const before = body.slice(0, first.index);
  if (ANCHOR_OPENER_START.test(before)) return false;
  return renderHtmlLine(before) === '' && renderHtmlLine(after) === '';
}

/**
 * End index (past `</tr>`) when a `<tr class="noprint">` closes before any nested `<tr>`/`<table>`
 * with only a single `Template:` link, or `undefined` to keep the row. Scans only up to the first
 * `</tr>`, `<tr`, or `<table`, so repeated or unclosed openers stay linear.
 */
function templateLinkRowEnd(
  tagged: string,
  bodyStart: number,
  boundary: RegExp,
): number | undefined {
  boundary.lastIndex = bodyStart;
  const stop = boundary.exec(tagged);
  if (!stop?.[0].startsWith('</')) return undefined;
  const body = tagged.slice(bodyStart, stop.index);
  return isSingleTemplateLinkBody(body) ? stop.index + stop[0].length : undefined;
}

/** Edition-specific panels. Check a whole class on the actual tag, including Italian encoded underscores. */
const NOTICE_CLASSES = new Set([
  'asbox',
  'stub',
  'sisterwikilinkt',
  'autres-projets',
  'mw-authority-control',
  'sisterproject',
  'tfd',
]);
const SISTER_URL =
  /^(?:https?:)?\/\/(?:(?:commons|species)\.wikimedia|[a-z0-9-]+\.(?:wikiquote|wiktionary|wikisource|wikinews|wikibooks|wikivoyage|wikiversity))\.org\//i;

/**
 * A Portuguese mobile layout is generic. Require the template's text panel and a sister
 * link inside it. Stop at each div boundary so nested or unclosed candidates stay linear.
 */
function isMobileSisterPanel(html: string, start: number): boolean {
  const boundary = /<(\/?)div(?=[\s/>])[^<>]*>/gi;
  boundary.lastIndex = start;
  let panel = boundary.exec(html);
  if (!panel || /\S/.test(html.slice(start, panel.index))) return false;
  if (!panel[1] && hasToken(panel[0], 'image-container')) {
    if (!boundary.exec(html)?.[1]) return false;
    const afterImage = boundary.lastIndex;
    panel = boundary.exec(html);
    if (!panel || /\S/.test(html.slice(afterImage, panel.index))) return false;
  }
  if (panel[1] || !hasToken(panel[0], 'text-container')) return false;
  const from = boundary.lastIndex;
  const close = boundary.exec(html);
  if (!close?.[1]) return false;
  const end = /\s*<\/div\s*>/iy;
  end.lastIndex = boundary.lastIndex;
  if (!end.test(html)) return false;
  for (const anchor of html.slice(from, close.index).matchAll(/<a(?=[\s/>])[^<>]*>/gi)) {
    if (SISTER_URL.test(htmlAttribute(anchor[0], 'href') ?? '')) return true;
  }
  return false;
}

function hasToken(tag: string, token: string): boolean {
  return htmlAttribute(tag, 'class')?.split(/\s+/).includes(token) ?? false;
}

/** Italian interProject hides its menu but emits a visible sister-project list beside it. */
function italianSisterListEnd(html: string, start: number): number {
  const prefix = /\s*<ul(?=[\s>])[^<>]*>/iy;
  prefix.lastIndex = start;
  if (!prefix.test(html)) return start;
  const item = /\s*<li(?=[\s>])[^<>]*>\s*<span(?=[\s>])[^<>]*>\s*(<a(?=[\s>])[^<>]*>)/iy;
  const boundary = /<\/li\s*>|<(?:li|ul)(?=[\s/>])|<\/ul\s*>/gi;
  const end = /\s*<\/ul\s*>/iy;
  item.lastIndex = prefix.lastIndex;
  for (let match = item.exec(html); match; match = item.exec(html)) {
    const anchor = match[1];
    if (
      !anchor ||
      !/^Collabora\s+a\s+/i.test(htmlAttribute(anchor, 'title') ?? '') ||
      !SISTER_URL.test(htmlAttribute(anchor, 'href') ?? '')
    )
      return start;
    boundary.lastIndex = item.lastIndex;
    if (boundary.exec(html)?.[0].slice(0, 4).toLowerCase() !== '</li') return start;
    end.lastIndex = boundary.lastIndex;
    if (end.test(html)) return end.lastIndex;
    item.lastIndex = boundary.lastIndex;
  }
  return start;
}

function isEditionPanel(tag: string, name: string, html: string, start: number): boolean {
  if (name !== 'div' && name !== 'td' && name !== 'table' && name !== 'ul') return false;
  if (name === 'div' && htmlAttribute(tag, 'id') === 'normdaten') return true;
  const tokens = htmlAttribute(tag, 'class')?.toLowerCase().split(/\s+/);
  if (!tokens) return false;
  if (name === 'div') {
    return (
      tokens.some((token) => NOTICE_CLASSES.has(token)) ||
      (tokens.includes('bandeau-container') && tokens.includes('bandeau-article')) ||
      (tokens.includes('noprint') &&
        tokens.includes('mobile-stack') &&
        isMobileSisterPanel(html, start))
    );
  }
  if (!tokens.includes('noprint')) return false;
  if (name === 'table')
    return (
      tokens.includes('infobox') && tokens.includes('plainlinks') && !tokens.includes('dablink')
    );
  return tokens.includes(name === 'ul' ? 'navigation-box' : 'sinottico_piede2');
}

/**
 * Remove every element {@link isDropped} selects, in one linear pass over `html`'s open tags.
 *
 * A selected element is removed with its whole subtree, so a nested selection inside it needs no
 * separate visit. An element that is *not* selected is walked into, so named furniture nested in a
 * layout table, an unclassed container table, or a data table still drops while non-furniture
 * tables inside cells survive to be rendered or flattened by {@link renderDataTables}.
 */
function dropElements(html: string, hiddenUntil = 0): string {
  const openTag = new RegExp(OPEN_TAG.source, 'gi');
  const trBoundary = new RegExp(TR_NOPRINT_BOUNDARY.source, 'gi');
  const tagged = html.slice(0, html.lastIndexOf('>') + 1);
  let kept = '';
  let cursor = 0;
  for (let open = openTag.exec(tagged); open; open = openTag.exec(tagged)) {
    const tagName = (open[1] as string).toLowerCase();
    if (VOID_TAGS.has(tagName)) continue;
    const bodyStart = open.index + open[0].length;

    // Suppress chart markers without dropping structural tags that existing table cursors count.
    if (open.index >= hiddenUntil && HIDDEN_VISIBILITY.test(open[0])) {
      hiddenUntil = elementEnd(tagged, tagName, bodyStart, html.length);
    }
    if (isDropped(open[0], tagName) || isEditionPanel(open[0], tagName, tagged, bodyStart)) {
      kept += html.slice(cursor, open.index);
      cursor = elementEnd(tagged, tagName, bodyStart, html.length);
      if (
        tagName === 'div' &&
        htmlAttribute(open[0], 'id') === 'interProject' &&
        isHiddenByInlineStyle(open[0])
      ) {
        cursor = italianSisterListEnd(tagged, cursor);
      }
    } else if (tagName === 'tr' && isNoprint(open[0])) {
      const end = templateLinkRowEnd(tagged, bodyStart, trBoundary);
      if (end === undefined) continue;
      kept += html.slice(cursor, open.index);
      cursor = end;
    } else if (isChartElement(open[0], tagName)) {
      kept += html.slice(cursor, open.index);
      if (open.index >= hiddenUntil) kept += '<div>[chart omitted]</div>';
      cursor = elementEnd(tagged, tagName, bodyStart, html.length);
    } else {
      continue;
    }
    openTag.lastIndex = cursor;
  }
  return kept + html.slice(cursor);
}

/**
 * Strip every `<...>` construct from `html`, looping the removal to a fixed point rather than one
 * pass. A single pass can uncover a tag it did not remove — the outer bracket of `<scr<script>ipt>`
 * strips to leave `script>`, and the next pass removes what remains — so anything short of a fixed
 * point is an incomplete sanitizer against Wikipedia's own attacker-editable markup, and every call
 * site here quotes the result straight into a read path's output.
 */
function stripTags(html: string): string {
  let text = html;
  let previous: string;
  do {
    previous = text;
    const end = text.lastIndexOf('>') + 1;
    text = text.slice(0, end).replace(/<[^>]+>/g, '') + text.slice(end);
  } while (text !== previous);
  return text;
}

/** A parked block's placeholder: its index between two {@link BLOCK_MARK}s. */
const PARKED_BLOCK = /\uFFFF(\d+)\uFFFF/g;

/**
 * Text the prose passes must not touch — a fenced code sample, a rendered table — set aside behind a
 * placeholder and restored once the prose around it is normalized. The placeholder stands on its own
 * paragraph, so a block is never run into the sentence beside it.
 */
class ParkedBlocks {
  private readonly blocks: string[] = [];

  /**
   * Set `block` aside and return its placeholder, or an empty paragraph for an empty block — a tag,
   * since the prose passes read a raw line break as a space.
   */
  park(block: string): string {
    if (!block) return '<p></p>';
    this.blocks.push(block);
    return `\n\n${BLOCK_MARK}${this.blocks.length - 1}${BLOCK_MARK}\n\n`;
  }

  /** The block `line` is the placeholder of, or `undefined` for any other line. */
  blockAt(line: string): string | undefined {
    const index = /^￿(\d+)￿$/.exec(line)?.[1];
    return index === undefined ? undefined : this.blocks[Number(index)];
  }

  /** Put every parked block back in place of its placeholder. */
  restore(text: string): string {
    return text.replace(
      PARKED_BLOCK,
      (match, index: string) => this.blocks[Number(index)] ?? match,
    );
  }
}

/** Block tags no inline element spans. */
const BLOCK_TAG = '(?:p|div|h[1-6]|ul|ol|li|dl|dd|dt|table|tr|td|th|pre|blockquote)';

/**
 * An innermost `<sup>` or `<sub>` element; group 1 is the tag name, group 2 its body. A script never
 * spans a block, so the body stops short of any block tag: an unclosed `<sup>` then reads as ordinary
 * text rather than reaching past a paragraph or heading to the next `</sup>` and folding a whole
 * section — heading included — into one superscript. The body holds no script of its own, so a nested
 * one is rendered first and its parent then sees `2ⁿ`, not a flattened `2n`.
 */
const SCRIPT_ELEMENT = new RegExp(
  `<(sup|sub)\\b[^>]*>((?:(?!<\\/?${BLOCK_TAG}\\b|<(?:sup|sub)\\b)[\\s\\S])*?)<\\/\\1\\s*>`,
  'gi',
);

/** An `<abbr>` element, bounded by blocks the way {@link SCRIPT_ELEMENT} is. */
const ABBREVIATION_ELEMENT = new RegExp(
  `<abbr\\b[^>]*>(?:(?!<\\/?${BLOCK_TAG}\\b|<abbr\\b)[\\s\\S])*?<\\/abbr\\s*>`,
  'gi',
);

/** A footnote-style marker rather than an exponent: `[citation needed]`, `[I]`, `[a]`. */
const BRACKETED = /^\[.*\]$/;

/** Text carrying a letter or digit — what an exponent or index has and `†` or `ⓘ` do not. */
const ALPHANUMERIC = /[\p{L}\p{N}]/u;

/**
 * Render superscripts and subscripts so they stay distinct from the text beside them — flattened,
 * `6.02214076×10<sup>23</sup>` reads as the number `6.02214076×1023`.
 *
 * A script whose every character has a Unicode form becomes those characters (`10²³`, `mol⁻¹`,
 * `H₂O`). Any other script is marked the way plain-text math writes it — `^` for a superscript, `_`
 * for a subscript, with parentheses past one character (`e^x`, `19^(th)`, `N_A`) — except a
 * bracketed or letterless one (`[citation needed]`, `†`, `ⓘ`), which is a marker and keeps its text
 * as written. A marked body stays escaped, so the one decode pass later reads it exactly once.
 *
 * A script inside an `<abbr>` is part of an abbreviation, never an exponent, and keeps its text joined
 * the way the edition writes it in plain text. French Wikipedia wraps its ordinals and abbreviations
 * that way (`{{s|XIX}}`, `{{1er}}`, `{{Mme}}`, `{{n°}}`), and marked they read `XIX^e`, `1^(er)`,
 * `M^(me)`; in a live sample of five editions they were three in four of all marks. Whether the text
 * beside a script is a digit or a letter decides nothing: `2<sup>K</sup>` and `e<sup>x</sup>` are
 * exponents in the same shape.
 *
 * Runs after {@link dropElements}, which has already removed `sup.reference` footnote markers whole.
 */
function renderScripts(html: string): string {
  if (!/<\/(?:sup|sub)\s*>/i.test(html)) return html;
  const render = (text: string, inAbbreviation: boolean): string => {
    const next = text.replace(SCRIPT_ELEMENT, (_match, tag: string, body: string) =>
      renderScript(tag.toLowerCase() === 'sup', body, inAbbreviation),
    );
    return next === text ? text : render(next, inAbbreviation);
  };
  const abbreviations = /<\/abbr\s*>/i.test(html)
    ? html.replace(ABBREVIATION_ELEMENT, (abbreviation) => render(abbreviation, true))
    : html;
  return render(abbreviations, false);
}

/** One script's body rendered as {@link renderScripts} describes. */
function renderScript(superscript: boolean, body: string, inAbbreviation: boolean): string {
  const escaped = stripTags(body).trim();
  const chars = [...decodeEntities(escaped)];
  if (chars.length === 0) return '';

  const glyphs = superscript ? SUPERSCRIPT_GLYPHS : SUBSCRIPT_GLYPHS;
  if (chars.every((c) => glyphs.has(c))) return chars.map((c) => glyphs.get(c)).join('');

  const text = chars.join('');
  if (inAbbreviation || BRACKETED.test(text) || !ALPHANUMERIC.test(text)) return escaped;
  const mark = superscript ? '^' : '_';
  return chars.length === 1 ? `${mark}${escaped}` : `${mark}(${escaped})`;
}

/**
 * Largest rendered data table, in UTF-8 bytes, that a section read carries in full. A larger one is
 * replaced by a `[table omitted: N rows (table T)]` marker, so the gap stays visible without one table
 * outweighing the rest of the section many times over.
 *
 * Sized from rendered tables: results and statistics tables run 1–5 KB, a US election's per-state
 * results 12 KB, the chemical elements 15 KB, and the Nobel physics laureates 37 KB, all of which
 * fit; the 500-row S&P 500 roster (64 KB) does not. At half the default 80 KB full-article budget, one
 * table never outweighs what a whole article may carry.
 */
export const DATA_TABLE_MAX_BYTES = 40_000;

/** Rows of a selected table, or footnotes of a references read, on a page whose call names no `limit`. */
export const PAGE_DEFAULT_LIMIT = 25;

/**
 * Most rows or footnotes one page holds. A larger `limit` is clamped to it, with a notice, as search
 * and nearby clamp theirs at the same figure.
 */
export const PAGE_MAX_LIMIT = 500;

/** Snapshot of pending-review state carried across pages of a pinned table/references walk. */
const cursorPendingReviewSchema = z.strictObject({
  since: z.string().refine((value) => value.trim().length > 0),
  reviewedRevisionId: z
    .string()
    .regex(/^[1-9]\d*$/)
    .refine((value) => {
      const n = Number(value);
      return Number.isSafeInteger(n) && n > 0;
    }),
});

/**
 * A cursor's `limit` records the limit the page that issued it applied. The call's own `limit` sizes
 * every page and is never compared with it, so a walk may change its page size, and any positive
 * integer redeems — a cursor recording the former 40,000-byte page budget included.
 */
const cursorPosition = {
  limit: z.number().int().positive(),
  offset: z.number().int().positive(),
  title: z.string(),
  language: z.string(),
  revisionId: z.number().int().positive(),
  // Null records a direct read. A legacy cursor carries no redirect history.
  redirect: z
    .strictObject({
      redirected_from: z.string().refine((value) => !isBlankTitle(value)),
      redirect_section: z
        .string()
        .refine((value) => !isBlankTitle(value))
        .exactOptional(),
    })
    .nullable()
    .exactOptional(),
  // Snapshotted from page 1 when the read had pending edits; omitted otherwise and on legacy cursors.
  pendingReview: cursorPendingReviewSchema.exactOptional(),
};

/** Snapshot pending-review fields into a cursor (URL is derived from edition origin on read). */
function cursorPendingReview(pendingReview: PendingReview | undefined) {
  if (!pendingReview) return {};
  return {
    pendingReview: {
      since: pendingReview.since,
      reviewedRevisionId: pendingReview.reviewedRevisionId,
    },
  };
}

/** Preserve the upstream spelling, which may differ from the caller's after title conversion. */
function cursorRedirect(
  redirect: RedirectInfo | undefined,
  continuation?: ReferencesCursor | TableCursor,
) {
  if (continuation)
    return continuation.redirect === undefined ? {} : { redirect: continuation.redirect };
  if (!redirect?.redirected_from) return { redirect: null };
  return {
    redirect: {
      redirected_from: redirect.redirected_from,
      ...(redirect.redirect_section && { redirect_section: redirect.redirect_section }),
    },
  };
}

/** Revision and row position bound to the exact selected-table request. */
const TableCursorSchema = z
  .strictObject({
    kind: z.literal('wikipedia_table_v1'),
    ...cursorPosition,
    sectionIndex: z.number().int().nonnegative(),
    tableIndex: z.number().int().positive(),
  })
  .refine(
    (cursor) =>
      !cursor.pendingReview || Number(cursor.pendingReview.reviewedRevisionId) < cursor.revisionId,
  );

type TableCursor = z.infer<typeof TableCursorSchema>;

/**
 * Decode a continuation cursor against its schema. One that does not decode, or decodes to the wrong
 * shape, is malformed; whether it was issued for this request is the caller's check.
 */
function decodePinnedCursor<T>(
  schema: z.ZodType<T>,
  label: 'table' | 'references',
  cursor: string,
  ctx: RequestContext,
): T {
  const malformed = (cause: unknown) =>
    validationError(
      `The ${label} cursor is malformed. Pass the previous next_cursor unchanged.`,
      { reason: 'invalid_cursor' },
      { cause },
    );
  let decoded: unknown;
  try {
    decoded = decodeCursor(cursor, ctx);
  } catch (error) {
    if (!(error instanceof McpError) || error.data?.reason !== 'invalid_cursor') throw error;
    throw malformed(error);
  }
  const parsed = schema.safeParse(decoded);
  if (!parsed.success) throw malformed(parsed.error);
  return parsed.data;
}

/** A selected table, the page size the call applies, and an already validated continuation. */
export type ArticleTableRead = { index: number; limit: number; continuation?: TableCursor };

/**
 * Reject malformed cursors and request mismatches before any edition or article lookup. `limit`
 * defaults to {@link PAGE_DEFAULT_LIMIT} and is clamped to {@link PAGE_MAX_LIMIT}; like `cursor`, it
 * applies only to a table read. When `revisionId` is supplied alongside `cursor`, it must match the
 * cursor's pinned revision.
 */
export function articleTableRead(
  title: string,
  language: string,
  sectionIndex: number | undefined,
  tableIndex: number | undefined,
  cursor: string | undefined,
  limit: number | undefined,
  ctx: RequestContext,
  revisionId?: number,
): ArticleTableRead | undefined {
  if (tableIndex === undefined && !cursor && limit === undefined) return;
  if (sectionIndex === undefined || tableIndex === undefined) {
    throw validationError(
      'A table read requires section_index and table_index; cursor and limit apply only to a table read.',
      { reason: 'invalid_table' },
    );
  }
  const read = { index: tableIndex, limit: Math.min(limit ?? PAGE_DEFAULT_LIMIT, PAGE_MAX_LIMIT) };
  if (!cursor) return read;
  const continuation = decodePinnedCursor(TableCursorSchema, 'table', cursor, ctx);
  if (revisionId !== undefined && continuation.revisionId !== revisionId) {
    throw validationError(
      `The table cursor is pinned to revision ${continuation.revisionId}, which conflicts with revision_id ${revisionId}.`,
      { reason: 'invalid_cursor' },
    );
  }
  if (
    continuation.title !== title ||
    continuation.language !== language ||
    continuation.sectionIndex !== sectionIndex ||
    continuation.tableIndex !== tableIndex
  ) {
    throw validationError(
      'The table cursor does not match this article, language, section, or table.',
      { reason: 'invalid_cursor' },
    );
  }
  return { ...read, continuation };
}

/** Revision and entry position bound to the exact references request. */
const ReferencesCursorSchema = z
  .strictObject({
    kind: z.literal('wikipedia_references_v1'),
    ...cursorPosition,
  })
  .refine(
    (cursor) =>
      !cursor.pendingReview || Number(cursor.pendingReview.reviewedRevisionId) < cursor.revisionId,
  );

/** A validated references continuation: the pinned revision and the first entry of the next page. */
export type ReferencesCursor = z.infer<typeof ReferencesCursorSchema>;

/**
 * Decode a references cursor, rejecting a malformed one or one minted for another title, language,
 * or conflicting `revisionId` before any edition or article lookup. An empty cursor is the first
 * page.
 */
export function referencesContinuation(
  title: string,
  language: string,
  cursor: string | undefined,
  ctx: RequestContext,
  revisionId?: number,
): ReferencesCursor | undefined {
  if (!cursor) return;
  const continuation = decodePinnedCursor(ReferencesCursorSchema, 'references', cursor, ctx);
  if (revisionId !== undefined && continuation.revisionId !== revisionId) {
    throw validationError(
      `The references cursor is pinned to revision ${continuation.revisionId}, which conflicts with revision_id ${revisionId}.`,
      { reason: 'invalid_cursor' },
    );
  }
  if (continuation.title !== title || continuation.language !== language) {
    throw validationError('The references cursor does not match this article or language.', {
      reason: 'invalid_cursor',
    });
  }
  return continuation;
}

/**
 * The opaque `next_cursor` continuing a references read at `offset` of the pinned revision, recording
 * the `limit` the issuing page applied.
 */
export function referencesCursor(
  title: string,
  language: string,
  result: { revisionId: number; redirect?: RedirectInfo; pendingReview?: PendingReview },
  offset: number,
  limit: number,
  continuation?: ReferencesCursor,
): string {
  return encodeCursor({
    kind: 'wikipedia_references_v1',
    title,
    language,
    revisionId: result.revisionId,
    offset,
    limit,
    ...cursorRedirect(result.redirect, continuation),
    ...cursorPendingReview(result.pendingReview),
  } satisfies ReferencesCursor);
}

/** Selected-table metadata; `truncated` remains reserved for full-article outlining. */
type TablePage = {
  table_index: number;
  table_count: number;
  table_rows: number;
  row_offset: number;
  rows_returned: number;
  table_continued: boolean;
  next_cursor?: string;
};

/** A table cell as {@link parseTable} found it. */
type TableCell = { header: boolean; html: string; colspan: number; rowspan: number };

/** HTML's own ceiling on `colspan`. `rowspan` is bounded by the rows the table actually has. */
const MAX_COLSPAN = 1000;

/** A structural tag of a table; group 1 marks a close tag, group 2 is the tag name. */
const TABLE_STRUCTURE_TAG = /<(\/?)(table|caption|tr|td|th)\b[^>]*>/gi;

/** Tags that break a cell's text into separate lines: line breaks, lists, and nested blocks. */
const CELL_LINE_BREAK =
  /<br\s*\/?>|<\/?(?:p|div|ul|ol|li|dl|dd|dt|blockquote|pre|table|caption|tr|td|th|h[1-6])\b[^>]*>/gi;

/** A `colspan`/`rowspan` value; a missing, zero, or non-numeric one spans a single cell. */
function spanAttribute(openTag: string, name: 'colspan' | 'rowspan'): number {
  const value = Number(
    new RegExp(`(?<=\\s)${name}\\s*=\\s*"?(\\d+)`, 'i').exec(openTag)?.[1] ?? '1',
  );
  return Math.max(value, 1);
}

/**
 * A cell's text on one line: the inline pipeline — icon `alt` expansion, tags stripped, entities
 * decoded once, whitespace collapsed — with each line break or block inside the cell joined by
 * `separator`. Code inside a cell is flattened with the rest: a row holds one line, and a fence
 * cannot sit inside one.
 */
function cellText(html: string, separator: string): string {
  const broken = html.replace(/\s+/g, ' ').replace(CELL_LINE_BREAK, '\n');
  if (!ICON_HINT.test(broken)) {
    return decodeEntities(stripTags(broken))
      .split('\n')
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join(separator);
  }
  return broken
    .split('\n')
    .flatMap((line) =>
      ICON_HINT.test(line)
        ? [renderHtmlLine(line)]
        : decodeEntities(stripTags(line))
            .split('\n')
            .map((part) => part.replace(/\s+/g, ' ').trim()),
    )
    .filter(Boolean)
    .join(separator);
}

/** A cell's text, joining a header cell's wrapped lines with spaces and a data cell's items with `; `. */
function cellLine(cell: Pick<TableCell, 'header' | 'html'>): string {
  return cellText(cell.html, cell.header ? ' ' : '; ');
}

/**
 * Split a table's body — everything after its open tag — into its caption and rows.
 *
 * Only the outer table's own structure counts: tags of a table nested in a cell are kept in that
 * cell's HTML, and the outer table ends at the close tag that brings the nesting back to zero. A
 * missing end tag is inferred the way HTML does — a new cell ends the previous one, a new row ends
 * the previous row — and an unclosed table runs to the end of `body` with its last cell's text kept.
 */
function parseTable(body: string): { caption: string; rows: TableCell[][] } {
  const tag = new RegExp(TABLE_STRUCTURE_TAG.source, 'gi');
  const rows: TableCell[][] = [];
  let caption = '';
  let inCaption = false;
  let row: TableCell[] | undefined;
  let cell: TableCell | undefined;
  let depth = 0;
  let cursor = 0;
  const append = (html: string) => {
    if (cell) cell.html += html;
    else if (inCaption) caption += html;
  };

  for (let match = tag.exec(body); match; match = tag.exec(body)) {
    append(body.slice(cursor, match.index));
    cursor = match.index + match[0].length;
    const closing = match[1] === '/';
    const name = (match[2] as string).toLowerCase();

    if (name === 'table') {
      if (closing && depth === 0) return { caption, rows };
      depth += closing ? -1 : 1;
      append(match[0]);
    } else if (depth > 0) {
      append(match[0]);
    } else if (name === 'caption') {
      inCaption = !closing;
      cell = undefined;
    } else if (name === 'tr') {
      cell = undefined;
      row = closing ? undefined : [];
      if (row) rows.push(row);
    } else if (closing) {
      cell = undefined;
    } else {
      if (!row) {
        row = [];
        rows.push(row);
      }
      cell = {
        header: name === 'th',
        html: '',
        colspan: Math.min(spanAttribute(match[0], 'colspan'), MAX_COLSPAN),
        rowspan: spanAttribute(match[0], 'rowspan'),
      };
      row.push(cell);
    }
  }
  append(body.slice(cursor));
  return { caption, rows };
}

/**
 * Lay a table's rows out on a rectangular grid of cell text.
 *
 * A `rowspan` cell repeats down every row it covers, so each row reads on its own. A `colspan` cell
 * repeats across its columns only in a header row — there it names every column it heads (`Popular
 * vote` over `Count` and `Percentage`); in a body row it fills its first column and leaves the rest
 * blank, so a note spanning the whole table appears once rather than once per column. A header cell
 * alone on its row heads no columns — it is a title or a group label (`Group A`, `Season by season`)
 * — so it is written once too, where repeating it would fill a whole line with one phrase.
 */
function tableGrid(rows: readonly TableCell[][]) {
  type Slot = { text: string; source: TableCell } | undefined;
  const grid: Slot[][] = [];
  const carried: Array<{ slot: Slot; rows: number } | undefined> = [];
  const takeCarried = (line: Slot[], column: number): boolean => {
    const carry = carried[column];
    if (!carry || carry.rows === 0) return false;
    line[column] = carry.slot;
    carry.rows--;
    return true;
  };

  for (const row of rows) {
    const line: Slot[] = [];
    const headerRow = row.length > 1 && row.every((cell) => cell.header);
    let column = 0;
    for (const cell of row) {
      while (takeCarried(line, column)) column++;
      const slot = { text: cellLine(cell), source: cell };
      for (let offset = 0; offset < cell.colspan; offset++, column++) {
        const value = offset === 0 || headerRow ? slot : undefined;
        line[column] = value;
        carried[column] = cell.rowspan > 1 ? { slot: value, rows: cell.rowspan - 1 } : undefined;
      }
    }
    for (; column < carried.length; column++) takeCarried(line, column);
    grid.push(line);
  }

  const width = grid.reduce((widest, line) => Math.max(widest, line.length), 0);
  return { grid, width };
}

/** A header beside data labels the row. Spanish taxoboxes already include the colon in labels. */
function infoboxFields(row: readonly Pick<TableCell, 'header' | 'html'>[]): string {
  const [label, ...values] = row;
  if (label?.header && values.length > 0 && values.every((cell) => !cell.header)) {
    const text = cellLine(label);
    const labelText = text.endsWith(':') ? text.slice(0, -1).trimEnd() : text;
    const valueText = values.map(cellLine).filter(Boolean).join('; ');
    return labelText && valueText ? `${labelText}: ${valueText}` : labelText || valueText;
  }
  return row.map(cellLine).filter(Boolean).join('; ');
}

/**
 * Nested tables start and end a line inside one pageable source row. Flush each run of
 * adjacent fields as we reach it, saving only the enclosing cell's header flag. Re-parsing
 * each child table or copying its rendered text through every ancestor would be quadratic.
 */
function infoboxLine(row: readonly TableCell[]): string {
  if (!row.some((cell) => /<table\b/i.test(cell.html))) return infoboxFields(row);
  const lines: string[] = [];
  const fields: Pick<TableCell, 'header' | 'html'>[] = [];
  const flush = () => {
    const line = infoboxFields(fields);
    if (line) lines.push(line);
    fields.length = 0;
  };
  for (const cell of row) {
    const parents: boolean[] = [];
    let header = cell.header;
    let start = 0;
    let insideCell = true;
    for (const match of cell.html.matchAll(TABLE_STRUCTURE_TAG)) {
      const name = (match[2] as string).toLowerCase();
      const closing = match[1] === '/';
      const fragment = cell.html.slice(start, match.index);
      if (insideCell || /\S/.test(fragment)) fields.push({ header, html: fragment });
      start = match.index + match[0].length;
      insideCell = name === 'table' ? closing : !closing && name !== 'tr';
      if (name === 'table') {
        flush();
        if (closing) header = parents.pop() ?? cell.header;
        else parents.push(header);
      } else if (name === 'tr' || name === 'caption') {
        flush();
        header = name === 'caption';
      } else if (!closing) {
        header = name === 'th';
      }
    }
    if (start < cell.html.length || !start) fields.push({ header, html: cell.html.slice(start) });
  }
  flush();
  return lines.join('\n');
}

type TableRenderer = (kind: 'grid' | 'infobox', body: string, index: number) => string;

/**
 * Cursors address source rows so existing cursors still work. Count only rows with text after
 * expanding spans, before adding pipes. Inline reads take every visible row through the same path.
 */
function pageTable(
  kind: 'grid' | 'infobox',
  body: string,
  offset = 0,
  limit = Infinity,
  links?: ArticleLinks,
) {
  const { caption, rows } = parseTable(body);
  if (offset > 0 && offset >= rows.length) {
    throw validationError('The table cursor row offset is past the end of the pinned table.', {
      reason: 'invalid_cursor',
    });
  }

  const layout = kind === 'grid' ? tableGrid(rows) : undefined;
  // The same source cell can appear on several pages. Visit it once in document order,
  // even when the first time this page displays it is midway through a rowspan.
  const selected = links && new Set<TableCell>();
  let headerIndex = -1;
  const lines: string[] = [];
  let header = '';
  let rowOffset = 0;
  let rowsReturned = 0;
  let total = 0;
  let nextOffset: number | undefined;
  for (const [index, row] of rows.entries()) {
    const slots = layout?.grid[index];
    const line = layout
      ? Array.from({ length: layout.width }, (_, i) => slots?.[i]?.text ?? '')
      : infoboxLine(row);
    if (typeof line === 'string') {
      if (!line) continue;
    } else {
      if (!line.some(Boolean)) continue;
      if (total === 0) {
        header = `${tableRow(line)}\n${tableDelimiterRow(line.length)}`;
        headerIndex = index;
      }
    }
    total++;
    if (index < offset) rowOffset++;
    else if (rowsReturned < limit) {
      if (selected) {
        if (slots) {
          for (const slot of slots) if (slot?.text) selected.add(slot.source);
        } else {
          for (const cell of row) selected.add(cell);
        }
      }
      if (!rowsReturned && header) lines.push(header);
      if (typeof line === 'string') lines.push(line);
      else if (total > 1) lines.push(tableRow(line));
      rowsReturned++;
    } else nextOffset ??= index;
  }
  if (links && selected) {
    if (!offset) links.collect(caption);
    for (const [index, row] of rows.entries()) {
      for (const cell of row) {
        if (selected.has(cell) || (rowsReturned && index === headerIndex)) links.collect(cell.html);
      }
    }
  }
  return {
    captionHtml: caption,
    caption: offset === 0 ? cellText(caption, ' ') : '',
    table: lines.join('\n'),
    rowOffset,
    rowsReturned,
    total,
    nextOffset,
  };
}

/** Keep a caption even when the table is empty or too large to show inline. */
function tableContent(kind: 'grid' | 'infobox', caption: string, table: string): string {
  return [caption, table].filter(Boolean).join(kind === 'infobox' ? '\n' : '\n\n');
}

/** An article-wide ordinal would not match the section-local selector a table read needs. */
function renderTable(
  kind: 'grid' | 'infobox',
  body: string,
  index: number,
  omitOrdinal = false,
  links?: ArticleLinks,
): string {
  const { caption, captionHtml, table, total } = pageTable(kind, body);
  const omitted = new TextEncoder().encode(table).length > DATA_TABLE_MAX_BYTES;
  links?.collect(omitted ? captionHtml : body);
  const rendered = omitted
    ? omitOrdinal
      ? `[table omitted: ${total} rows — call with section_index to read]`
      : `[table omitted: ${total} rows (table ${index})]`
    : table;
  return tableContent(kind, caption, rendered);
}

/** Render a table whole with no `table_index` and no byte-budget omission marker. */
function renderUnindexedTable(kind: 'grid' | 'infobox', body: string): string {
  const { caption, table } = pageTable(kind, body);
  return tableContent(kind, caption, table);
}

/** One `<table>` element in the linear nesting forest built by {@link parseTableTree}. */
type TableNode = {
  openStart: number;
  bodyStart: number;
  end: number;
  kind: 'grid' | 'infobox' | undefined;
  clade: boolean;
  ahnentafel: boolean;
  treeChart: boolean;
  layout: boolean;
  children: TableNode[];
};

/** Open or close `<table>` tag, used to build the nesting forest in one linear scan. */
const TABLE_TAG = /<(\/?)table\b[^>]*>/gi;

/**
 * Build the nesting forest of all `<table>` elements in `html` in one linear pass (iterative stack,
 * O(n) even on deeply nested or unclosed openers).
 */
function parseTableTree(html: string): TableNode[] {
  const tagged = taggedPrefix(html);
  const tag = new RegExp(TABLE_TAG.source, 'gi');
  const roots: TableNode[] = [];
  const stack: TableNode[] = [];
  for (let match = tag.exec(tagged); match; match = tag.exec(tagged)) {
    if (match[1] === '/') {
      const node = stack.pop();
      if (node) node.end = match.index + match[0].length;
    } else {
      const openTag = match[0];
      const node: TableNode = {
        openStart: match.index,
        bodyStart: match.index + openTag.length,
        end: html.length,
        kind: dataTableKind(openTag),
        clade: isClade(openTag),
        ahnentafel: isAhnentafel(openTag),
        treeChart: isTreeChart(openTag),
        layout: isLayoutTable(openTag),
        children: [],
      };
      const parent = stack.at(-1);
      if (parent) parent.children.push(node);
      else roots.push(node);
      stack.push(node);
    }
  }
  return roots;
}

/** An Ahnentafel entry: positive integer ancestor number followed by `. ` and a name. */
const AHNENTAFEL_ENTRY = /^([1-9]\d*)\.\s+\S/;

/**
 * Render a classed `table.ahnentafel`: read each HTML cell once from {@link parseTable} (before
 * `tableGrid` expands `rowspan`), sort numbered entries in ascending numeric order while preserving
 * missing-ancestor gaps, and keep any caption and unnumbered non-empty cells.
 */
function renderAhnentafel(body: string): string {
  const { caption, rows } = parseTable(body);
  const captionText = cellText(caption, ' ');
  const leading: string[] = [];
  const numbered: Array<{ num: number; order: number; text: string }> = [];
  const trailing: string[] = [];
  for (const row of rows) {
    for (const cell of row) {
      const text = cellText(cell.html, ' ');
      if (!text) continue;
      const match = AHNENTAFEL_ENTRY.exec(text);
      const num = match ? Number(match[1]) : Number.NaN;
      if (match && Number.isSafeInteger(num)) {
        numbered.push({ num, order: numbered.length, text });
      } else if (numbered.length === 0) {
        leading.push(text);
      } else {
        trailing.push(text);
      }
    }
  }
  numbered.sort((a, b) => a.num - b.num || a.order - b.order);
  const lines = [...leading, ...numbered.map((entry) => entry.text), ...trailing];
  return [captionText, ...lines].filter(Boolean).join('\n');
}

/**
 * Render an unclassed leaf ancestry chart (French/Spanish style) when it has at least 3 non-empty
 * cells, every non-empty cell matches `N. <name>` with distinct positive integers `N`, and at least
 * one non-empty cell carries `rowspan > 1`. Returns `undefined` otherwise so the caller falls back
 * to pipe-row rendering.
 */
function renderUnclassedAhnentafel(body: string): string | undefined {
  const { caption, rows } = parseTable(body);
  const seen = new Set<number>();
  const entries: Array<{ num: number; text: string }> = [];
  let hasRowspan = false;
  for (const row of rows) {
    for (const cell of row) {
      const text = cellText(cell.html, ' ');
      if (!text) continue;
      const match = AHNENTAFEL_ENTRY.exec(text);
      if (!match) return;
      const num = Number(match[1]);
      if (!Number.isSafeInteger(num) || seen.has(num)) return;
      seen.add(num);
      if (cell.rowspan > 1) hasRowspan = true;
      entries.push({ num, text });
    }
  }
  if (entries.length < 3 || !hasRowspan) return;
  entries.sort((a, b) => a.num - b.num);
  const captionText = cellText(caption, ' ');
  return [captionText, ...entries.map((entry) => entry.text)].filter(Boolean).join('\n');
}

/**
 * Render a classed `table.tree-chart`: read each non-empty HTML cell once from {@link parseTable}
 * in document order without deduplicating by text (distinct people in the same tree can share a
 * label), joining `<br>` wraps with spaces under a connector-omission notice.
 */
function renderTreeChart(body: string): string {
  const { caption, rows } = parseTable(body);
  const captionText = cellText(caption, ' ');
  const entries: string[] = [];
  for (const row of rows) {
    for (const cell of row) {
      const text = cellText(cell.html, ' ');
      if (text) entries.push(`- ${text}`);
    }
  }
  if (entries.length === 0) return captionText;
  return [captionText, '[tree chart: connecting lines omitted]', ...entries]
    .filter(Boolean)
    .join('\n');
}

/**
 * Render data tables, clade trees, ancestry/tree charts, and leaf unclassed tables in `html` and
 * park the result, so the prose passes that follow cannot re-decode their text or strip a `<tag>`
 * their cells quote.
 *
 * A data table nested in a cell of another is flattened into that cell rather than rendered on its
 * own. A non-`wikitable`, non-`infobox`, non-`clade`, non-`ahnentafel`, non-`tree-chart`,
 * non-`role="presentation"` table holding a nested `<table>` is read through as layout; its
 * descendants (including nested `wikitable` and `infobox` tables) and every leaf unclassed table
 * render whole with no `table_index` and no omission marker. A `wikitable` or `infobox` directly
 * inside `role="presentation"` keeps its `table_index`.
 */
function renderDataTables(
  html: string,
  parked: ParkedBlocks,
  render: TableRenderer,
  links?: ArticleLinks,
): string {
  const roots = parseTableTree(html);
  if (!roots.length) {
    links?.collect(html);
    return html;
  }

  let rendered = '';
  let cursor = 0;
  let index = 0;
  const pending: Array<{ node: TableNode; unindexed: boolean }> = [];
  for (let i = roots.length - 1; i >= 0; i--) {
    pending.push({ node: roots[i] as TableNode, unindexed: false });
  }

  for (let task = pending.pop(); task; task = pending.pop()) {
    const { node, unindexed } = task;
    const chart = node.clade || node.ahnentafel || node.treeChart;
    if (!chart && !node.kind && (node.layout || node.children.length > 0)) {
      const childUnindexed = unindexed || !node.layout;
      for (let i = node.children.length - 1; i >= 0; i--) {
        pending.push({ node: node.children[i] as TableNode, unindexed: childUnindexed });
      }
      continue;
    }
    const prose = html.slice(cursor, node.openStart);
    links?.collect(prose);
    const body = html.slice(node.bodyStart, node.end);
    let block: string;
    if (node.clade) {
      block = renderClade(body);
    } else if (node.ahnentafel) {
      block = renderAhnentafel(body);
    } else if (node.treeChart) {
      block = renderTreeChart(body);
    } else if (node.kind) {
      block = unindexed ? renderUnindexedTable(node.kind, body) : render(node.kind, body, ++index);
    } else {
      block = renderUnclassedAhnentafel(body) ?? renderUnindexedTable('grid', body);
    }
    // Only indexed data tables have their own byte-budget decision in renderTable.
    if ((chart || !node.kind || unindexed) && block && !(node.clade && block === OMITTED_CLADE))
      links?.collect(body);
    rendered += prose + parked.park(block);
    cursor = node.end;
  }
  links?.collect(html.slice(cursor));
  return rendered + html.slice(cursor);
}

const OMITTED_CLADE = '[table omitted: unparseable clade]';

/** A clade cell's own text and nested tables, excluding descendant text from that own text. */
type CladeCell = { html: string[]; children: CladeRow[][] };
type CladeRow = { label?: CladeCell; leaf?: CladeCell; secondary?: CladeCell };
type CladeFrame = { rows: CladeRow[]; row?: CladeRow; cell?: CladeCell };

/**
 * Parse all nested clades in one structural walk. Row ownership pairs a label with its leaf;
 * separate rows are siblings even when both labels occur in the same table. Empty secondary-label
 * rows are connector geometry. Unknown or incomplete structure gets an explicit omission marker.
 * Both parsing and output traversal use stacks so deeply nested forks do not consume the JS stack.
 */
function renderClade(body: string): string {
  const omitted = OMITTED_CLADE;
  const root: CladeFrame = { rows: [] };
  const frames = [root];
  const tag = new RegExp(TABLE_STRUCTURE_TAG.source, 'gi');
  let cursor = 0;
  let closed = false;
  for (let match = tag.exec(body); match; match = tag.exec(body)) {
    const frame = frames.at(-1);
    if (!frame) return omitted;
    frame.cell?.html.push(body.slice(cursor, match.index));
    cursor = match.index + match[0].length;
    const closing = match[1] === '/';
    const name = (match[2] as string).toLowerCase();
    if (name === 'table') {
      if (closing) {
        if (frame.row || frame.cell) return omitted;
        frames.pop();
        if (!frames.length) {
          closed = true;
          break;
        }
      } else {
        if (!isClade(match[0]) || !frame.cell || frame.cell !== frame.row?.leaf) return omitted;
        const child: CladeFrame = { rows: [] };
        frame.cell.children.push(child.rows);
        frames.push(child);
      }
    } else if (name === 'tr') {
      if (frame.cell || (closing ? !frame.row : frame.row)) return omitted;
      if (closing) delete frame.row;
      else {
        frame.row = {};
        frame.rows.push(frame.row);
      }
    } else if (name === 'td' || name === 'th') {
      if (!frame.row) return omitted;
      if (closing) {
        if (!frame.cell) return omitted;
        delete frame.cell;
      } else {
        if (frame.cell) return omitted;
        const classes = CLASS_ATTRIBUTE.exec(match[0])?.[1]?.split(/\s+/) ?? [];
        const role = classes.includes('clade-label')
          ? 'label'
          : classes.includes('clade-leaf')
            ? 'leaf'
            : classes.includes('clade-slabel')
              ? 'secondary'
              : undefined;
        if (!role || frame.row[role]) return omitted;
        frame.cell = { html: [], children: [] };
        frame.row[role] = frame.cell;
      }
    } else return omitted;
  }
  if (!closed || !root.rows.length) return omitted;

  const lines: string[] = [];
  const pending = root.rows.map((row) => ({ row, depth: 0 })).reverse();
  while (pending.length) {
    const { row, depth } = pending.pop() as { row: CladeRow; depth: number };
    if (row.secondary) {
      if (
        row.label ||
        row.leaf ||
        row.secondary.children.length ||
        cellText(row.secondary.html.join(''), ' ')
      )
        return omitted;
      continue;
    }
    if (!row.label || !row.leaf || row.label.children.length) return omitted;
    const label = cellText(row.label.html.join(''), ' ');
    const leaf = cellText(row.leaf.html.join(''), ' ');
    const children = row.leaf.children;
    if ((!leaf && !children.length) || (leaf && children.length)) return omitted;
    const indent = '  '.repeat(depth);
    lines.push(`${indent}-${label ? ` ${label}` : children.length ? '' : ` ${leaf}`}`);
    if (label && leaf) lines.push(`${indent}  - ${leaf}`);
    for (let table = children.length - 1; table >= 0; table--) {
      const rows = children[table] as CladeRow[];
      if (!rows.length) return omitted;
      for (let index = rows.length - 1; index >= 0; index--) {
        pending.push({ row: rows[index] as CladeRow, depth: depth + 1 });
      }
    }
  }
  return lines.length ? fenceCodeBlock(lines.join('\n')) : omitted;
}

/**
 * Convert article HTML into the plain-text shape every read path returns: `== Heading ==` markers in
 * document order, paragraphs separated by a blank line, list items as marked lines. It renders all three
 * HTML sources the read paths fetch — the parser's HTML for one section (`action=parse&prop=text`),
 * TextExtracts' HTML-mode full-article extract (`prop=extracts` without `explaintext`), and the REST
 * summary's `extract_html` — so a superscript, a formula, or a code sample reads the same on each.
 *
 * Sourcing section reads from rendered HTML rather than raw wikitext is what makes inline templates
 * survive — `{{code|if}}` reaches this function already expanded to `if`, where a wikitext stripper
 * has to re-implement the template grammar and drops what it cannot expand.
 *
 * Several constructs carry syntax of their own, written by `text-blocks.ts`. A `<pre>` sample becomes
 * a fenced code block that keeps its line breaks and indentation while everything around it is
 * collapsed, because in a code sample indentation is syntax. A data table becomes pipe rows, and an
 * infobox `label: value` lines. A clade tree uses a fence to preserve branch indentation on both
 * surfaces. A list keeps its markers and nesting: `- ` or `N.` item lines, two spaces deeper per
 * level ({@link renderLists}). Superscripts and subscripts stay distinct from their neighbours
 * ({@link renderScripts}). A formula reads as its TeX where the page carries it, and otherwise as
 * linear text built from its MathML ({@link linearizeMathml}), a display formula on a line of its own.
 *
 * Pass order is what keeps each pass's input intact. Furniture, hidden elements, and footnote markers
 * go first, so no later pass renders them. Scripts render next, so a table cell or a heading reads
 * `10²³` the way prose does. Tables render before code is parked, so a `<pre>` inside a cell is
 * flattened onto that cell's line. Lists render after both, so a table or code sample inside an item
 * keeps its lines under the item's indent. All three are parked before the prose passes, which would
 * otherwise decode their text a second time and strip any tag it quotes. Unbalanced input — which
 * TextExtracts warns its HTML mode may emit — loses nothing for being unclosed beyond what a drop rule
 * selects: an unclosed table renders to the end of the input, an unclosed list closes where HTML
 * would close it, an unclosed heading, `<pre>`, `<sup>`, or `<math>` reads as ordinary text, and an
 * unclosed script cannot reach past a block boundary, nor an unclosed formula past the next formula,
 * to borrow a later close tag.
 *
 * Pure and exported for unit testing.
 */
export function htmlSectionToPlainText(
  html: string,
  options?: { omitTableOrdinal?: boolean },
): string {
  return renderArticleHtml(html, options?.omitTableOrdinal);
}

/** Keep link collection in sync across prose, captions and inline tables. */
function renderArticleHtml(html: string, omitTableOrdinal = false, links?: ArticleLinks): string {
  return renderSectionHtml(
    html,
    (kind, body, index) => renderTable(kind, body, index, omitTableOrdinal, links),
    links,
  );
}

/** One HTML tag token in document order with its matched close-tag index (when balanced). */
interface TagToken {
  close: boolean;
  closeIdx: number;
  end: number;
  raw: string;
  start: number;
  tagName: string;
}

/** Single-pass open/close tag scanner stopping at `<` as well as `>`. */
const INLINE_HTML_TAG = /<(\/?)([a-z][a-z0-9-]*)(?=[\s/>])[^<>]*>/gi;

/** Pair every balanced non-void element in `html` with its close tag in one linear stack pass. */
function scanBalancedTags(html: string): TagToken[] {
  const tagged = taggedPrefix(html);
  if (!tagged) return [];
  const re = new RegExp(INLINE_HTML_TAG.source, 'gi');
  const tokens: TagToken[] = [];
  const stacks = new Map<string, number[]>();

  for (let match = re.exec(tagged); match; match = re.exec(tagged)) {
    const close = match[1] === '/';
    const tagName = (match[2] as string).toLowerCase();
    const raw = match[0];
    const idx = tokens.length;
    tokens.push({
      close,
      closeIdx: -1,
      end: match.index + raw.length,
      raw,
      start: match.index,
      tagName,
    });

    if (close) {
      const openIdx = stacks.get(tagName)?.pop();
      if (openIdx !== undefined) {
        const openTok = tokens[openIdx];
        if (openTok) openTok.closeIdx = idx;
      }
    } else if (!VOID_TAGS.has(tagName) && !raw.endsWith('/>')) {
      let stack = stacks.get(tagName);
      if (!stack) {
        stack = [];
        stacks.set(tagName, stack);
      }
      stack.push(idx);
    }
  }
  return tokens;
}

/** `<br>` (and surrounding whitespace) joining a stacked `<sup>`/`<sub>` pair in either order. */
const SCRIPT_PAIR_BREAK =
  /(<\/sup\s*>)\s*<br\s*\/?>\s*(<sub(?=[\s/>]))|(<\/sub\s*>)\s*<br\s*\/?>\s*(<sup(?=[\s/>]))/gi;

/** Block/break tags that reset the preceding-digit check for stacked uncertainty spans. */
const STACKED_BLOCK_BOUNDARY = new Set([
  'blockquote',
  'br',
  'caption',
  'dd',
  'div',
  'dl',
  'dt',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'li',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'ul',
]);

/**
 * Flatten `<br>` breaks inside stacked `inline-block` spans with negative `margin-bottom`
 * (`{{nuclide}}`, `{{chem}}`, `{{su}}`, `{{subatomic particle}}`, `{{val}}`, French `{{Nucléide}}`).
 *
 * Uses linear stack-paired `<span>` bounds so nested digit-grouping spans inside `{{val}}` close
 * at the outer span, removes `<br>` between `<sup>`/`<sub>` pairs in either order, turns any other
 * `<br>` into a space, and prepends a space before script-free spans that follow a digit (skipping
 * adjacent inline wrapper tags such as `<span style="margin-left:0.3em;">` and `</span>`).
 */
function flattenStackedSpans(html: string): string {
  if (!/margin-bottom/i.test(html)) return html;
  const tokens = scanBalancedTags(html);
  const stackedClose = new Map<number, number>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] as TagToken;
    if (!tok.close && tok.closeIdx !== -1 && tok.tagName === 'span') {
      if (isNegativeMarginInlineBlock(tok.raw)) stackedClose.set(i, tok.closeIdx);
    }
  }
  if (stackedClose.size === 0) return html;

  const out: string[] = [];
  let cursor = 0;
  let textCursor = 0;
  let afterDigit = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] as TagToken;
    if (tok.start > textCursor) {
      const code = html.charCodeAt(tok.start - 1);
      afterDigit = code >= 0x30 && code <= 0x39;
    }

    const closeIdx = stackedClose.get(i);
    if (closeIdx !== undefined) {
      const closeTok = tokens[closeIdx] as TagToken;
      const body = html.slice(tok.end, closeTok.start);
      const hasScript = /<\/?(?:sup|sub)(?=[\s/>])/i.test(body);
      const flattened = body.replace(SCRIPT_PAIR_BREAK, '$1$2$3$4').replace(/<br\s*\/?>/gi, ' ');

      out.push(html.slice(cursor, tok.start));
      if (!hasScript && afterDigit) out.push(' ');
      out.push(tok.raw, flattened, closeTok.raw);
      cursor = closeTok.end;
      textCursor = closeTok.end;

      const plain = stripTags(flattened);
      if (plain.length > 0) {
        const code = plain.charCodeAt(plain.length - 1);
        afterDigit = code >= 0x30 && code <= 0x39;
      }
      i = closeIdx;
    } else {
      if (STACKED_BLOCK_BOUNDARY.has(tok.tagName)) afterDigit = false;
      textCursor = tok.end;
    }
  }
  out.push(html.slice(cursor));
  return out.join('');
}

/** Single-dot markers in `{{overset}}` first child that combine onto a single base char as U+0307. */
const OVER_DOT_CHARS = new Set(['.', '·', '•', '˙']);

/** Combining dot above (`U+0307`) and combining overline (`U+0305`). */
const COMBINING_DOT_ABOVE = '\u0307';
const COMBINING_OVERLINE = '\u0305';

/** Sticky HTML entity matcher at the current index, matching `decodeEntities`. */
const INLINE_ENTITY_AT = /&(?:#\d+|#x[0-9a-f]+|[a-z]+);/iy;

/** Characters skipped by combining-mark insertion: whitespace, combining marks, format/control. */
const SKIP_COMBINING_BASE = /[\s\p{M}\p{Cf}\p{Cc}]/u;

/** Any Unicode combining mark. */
const COMBINING_MARK_CHAR = /\p{M}/u;

/** Read one HTML entity or full Unicode code point starting at `pos` in `text`. */
function readInlineToken(
  text: string,
  pos: number,
): { decoded: string; isEntity: boolean; next: number; raw: string } {
  if (text[pos] === '&') {
    INLINE_ENTITY_AT.lastIndex = pos;
    const match = INLINE_ENTITY_AT.exec(text);
    if (match) {
      return {
        decoded: decodeEntities(match[0]),
        isEntity: true,
        next: pos + match[0].length,
        raw: match[0],
      };
    }
  }
  const codePoint = text.codePointAt(pos) as number;
  const raw = String.fromCodePoint(codePoint);
  return { decoded: raw, isEntity: false, next: pos + raw.length, raw };
}

/**
 * If `body` contains exactly one visible base character (skipping tags, whitespace, and combining
 * marks, and keeping HTML entities escaped for single-pass decoding), append U+0307 after that
 * character (and its existing combining marks) unless U+0307 is already present.
 */
function appendOverDotIfSingleBaseChar(body: string): string | undefined {
  let baseCount = 0;
  let insertPos = -1;
  let hasOverDot = false;
  let i = 0;

  while (i < body.length) {
    if (body[i] === '<') {
      const close = body.indexOf('>', i + 1);
      if (close >= 0) {
        i = close + 1;
        continue;
      }
    }
    const tok = readInlineToken(body, i);
    i = tok.next;
    const unrecognizedEntity = tok.isEntity && tok.decoded === tok.raw;
    if (!unrecognizedEntity && COMBINING_MARK_CHAR.test(tok.decoded)) {
      if (baseCount === 0) return undefined;
      if (tok.decoded === COMBINING_DOT_ABOVE) hasOverDot = true;
      insertPos = tok.next;
      continue;
    }
    if (!unrecognizedEntity && SKIP_COMBINING_BASE.test(tok.decoded)) continue;
    baseCount++;
    if (baseCount > 1) return undefined;
    insertPos = tok.next;
  }

  if (baseCount !== 1 || insertPos < 0) return undefined;
  return hasOverDot
    ? body
    : `${body.slice(0, insertPos)}${COMBINING_DOT_ABOVE}${body.slice(insertPos)}`;
}

/**
 * Format elements whose inline style declared `display:none` and then overrode it to a visible
 * display value (`{{overset}}`, `{{underset}}`, and their non-English equivalents).
 *
 * When a restored element has exactly two direct `display:block` children whose first child's
 * visible text is a lone dot in `{'.', '·', '•', '˙'}` and whose second child has no `<sup>`/`<sub>`
 * and one visible base character, render that character with U+0307. Otherwise separate
 * `display:block` children with one space and replace remaining `<br>` tags inside the restored
 * element with one space while leaving entities escaped and ordinary `display:block` spans outside
 * restored elements untouched. Runs in linear O(n) time.
 */
function formatRestoredHiddenElements(html: string): string {
  if (!/style\s*=/i.test(html)) return html;
  const tokens = scanBalancedTags(html);
  const isRestored = new Array<boolean>(tokens.length).fill(false);
  let restoredCount = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] as TagToken;
    if (!tok.close && tok.closeIdx !== -1 && hasOverriddenDisplayNone(tok.raw)) {
      isRestored[i] = true;
      restoredCount++;
    }
  }
  if (restoredCount === 0) return html;

  // Mark restored elements that wrap another restored element so single-dot checks only scan
  // pairwise-disjoint innermost restored elements, keeping total work strictly linear.
  const hasInnerRestored = new Array<boolean>(tokens.length).fill(false);
  const activeRestored: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    while (activeRestored.length > 0) {
      const top = activeRestored[activeRestored.length - 1] as number;
      if ((tokens[top] as TagToken).closeIdx <= i) activeRestored.pop();
      else break;
    }
    if (isRestored[i]) {
      if (activeRestored.length > 0) {
        hasInnerRestored[activeRestored[activeRestored.length - 1] as number] = true;
      }
      activeRestored.push(i);
    }
  }

  const trySingleDot = (openIdx: number, closeIdx: number): string | undefined => {
    const openTok = tokens[openIdx] as TagToken;
    const closeTok = tokens[closeIdx] as TagToken;
    const blocks: Array<{ bodyEnd: number; bodyStart: number }> = [];
    let pos = openTok.end;

    for (let k = openIdx + 1; k < closeIdx; k++) {
      const tok = tokens[k] as TagToken;
      if (/\S/.test(html.slice(pos, tok.start))) return undefined;
      if (!tok.close && tok.closeIdx !== -1 && tok.closeIdx < closeIdx) {
        if (!isBlockDisplay(tok.raw) || blocks.length >= 2) return undefined;
        const childClose = tokens[tok.closeIdx] as TagToken;
        blocks.push({ bodyEnd: childClose.start, bodyStart: tok.end });
        pos = childClose.end;
        k = tok.closeIdx;
      } else if (tok.tagName === 'link' || tok.tagName === 'wbr') {
        pos = tok.end;
      } else {
        return undefined;
      }
    }
    if (/\S/.test(html.slice(pos, closeTok.start)) || blocks.length !== 2) return undefined;

    const first = blocks[0] as { bodyEnd: number; bodyStart: number };
    const second = blocks[1] as { bodyEnd: number; bodyStart: number };
    const dot = decodeEntities(stripTags(html.slice(first.bodyStart, first.bodyEnd))).trim();
    if (!OVER_DOT_CHARS.has(dot)) return undefined;

    const secondBody = html.slice(second.bodyStart, second.bodyEnd);
    if (/<\/?(?:sup|sub)(?=[\s/>])/i.test(secondBody)) return undefined;
    return appendOverDotIfSingleBaseChar(secondBody);
  };

  const out: string[] = [];

  type EmitFrame =
    | {
        kind: 'range';
        endPos: number;
        k: number;
        pos: number;
        restoredDepth: number;
        tokEnd: number;
      }
    | {
        kind: 'restored';
        closeIdx: number;
        hasPriorContent: boolean;
        k: number;
        pos: number;
        prevWasBlock: boolean;
        restoredDepth: number;
      };

  const pushRestored = (openIdx: number, restoredDepth: number): void => {
    const openTok = tokens[openIdx] as TagToken;
    const closeIdx = openTok.closeIdx;
    if (!hasInnerRestored[openIdx]) {
      const dotted = trySingleDot(openIdx, closeIdx);
      if (dotted !== undefined) {
        out.push(dotted);
        return;
      }
    }
    out.push(openTok.raw);
    stack.push({
      kind: 'restored',
      closeIdx,
      hasPriorContent: false,
      k: openIdx + 1,
      pos: openTok.end,
      prevWasBlock: false,
      restoredDepth,
    });
  };

  const stack: EmitFrame[] = [
    {
      kind: 'range',
      endPos: html.length,
      k: 0,
      pos: 0,
      restoredDepth: 0,
      tokEnd: tokens.length,
    },
  ];

  while (stack.length > 0) {
    const frame = stack[stack.length - 1] as EmitFrame;
    if (frame.kind === 'range') {
      if (frame.k >= frame.tokEnd) {
        out.push(html.slice(frame.pos, frame.endPos));
        stack.pop();
        continue;
      }
      const k = frame.k;
      const tok = tokens[k] as TagToken;
      out.push(html.slice(frame.pos, tok.start));
      if (isRestored[k]) {
        const closeTok = tokens[tok.closeIdx] as TagToken;
        frame.pos = closeTok.end;
        frame.k = tok.closeIdx + 1;
        pushRestored(k, frame.restoredDepth);
      } else if (frame.restoredDepth > 0 && !tok.close && tok.tagName === 'br') {
        out.push(' ');
        frame.pos = tok.end;
        frame.k = k + 1;
      } else {
        out.push(tok.raw);
        frame.pos = tok.end;
        frame.k = k + 1;
      }
    } else {
      if (frame.k >= frame.closeIdx) {
        const closeTok = tokens[frame.closeIdx] as TagToken;
        const tail = html.slice(frame.pos, closeTok.start);
        if (/\S/.test(tail) && frame.prevWasBlock) out.push(' ');
        out.push(tail, closeTok.raw);
        stack.pop();
        continue;
      }
      const k = frame.k;
      const tok = tokens[k] as TagToken;
      const gap = html.slice(frame.pos, tok.start);
      if (/\S/.test(gap)) {
        if (frame.prevWasBlock) out.push(' ');
        frame.prevWasBlock = false;
        frame.hasPriorContent = true;
      }
      out.push(gap);

      if (!tok.close && tok.closeIdx !== -1 && tok.closeIdx < frame.closeIdx) {
        const childClose = tokens[tok.closeIdx] as TagToken;
        const childIsBlock = isBlockDisplay(tok.raw);
        if (childIsBlock) {
          if (frame.hasPriorContent) out.push(' ');
        } else if (frame.prevWasBlock) {
          out.push(' ');
        }
        frame.hasPriorContent = true;
        frame.prevWasBlock = childIsBlock;
        frame.pos = childClose.end;
        frame.k = tok.closeIdx + 1;
        if (isRestored[k]) {
          pushRestored(k, frame.restoredDepth + 1);
        } else {
          stack.push({
            kind: 'range',
            endPos: childClose.end,
            k,
            pos: tok.start,
            restoredDepth: frame.restoredDepth + 1,
            tokEnd: tok.closeIdx + 1,
          });
        }
      } else if (!tok.close && tok.tagName === 'br') {
        out.push(' ');
        frame.pos = tok.end;
        frame.k = k + 1;
      } else {
        out.push(tok.raw);
        frame.pos = tok.end;
        frame.k = k + 1;
      }
    }
  }

  return out.join('');
}

/** Fast hint for a radical sign preceding a `{{radic}}` `border-top` span. */
const RADICAL_HINT = /(?:√|&#0*8730;|&#x0*221a;|&radic;)/i;

/** HTML entity forms of the radical sign `√`. */
const RADICAL_ENTITY = /^&(?:#0*8730|#x0*221a|radic);$/i;

/**
 * Wrap the body of each `{{radic}}` radical `<span>` (`√` / `&#8730;` / `&#x221a;` / `&radic;`
 * followed by optional whitespace and a balanced `<span>` carrying a visible `border-top`) in
 * parentheses (`√(1 − (b/a)²)`, `⁵√(100)`). Runs in linear O(n) time, including nested roots.
 */
function wrapRadicalSpans(html: string): string {
  if (!RADICAL_HINT.test(html)) return html;
  const tagged = taggedPrefix(html);
  if (!tagged) return html;
  const re = /<(\/?)span(?=[\s/>])[^<>]*>/gi;
  const stack: Array<{ bodyStart: number; openStart: number; openTag: string }> = [];
  const edits: Array<{ end: number; start: number; text: string }> = [];

  for (let match = re.exec(tagged); match; match = re.exec(tagged)) {
    const raw = match[0];
    if (match[1] === '/') {
      const open = stack.pop();
      if (!open || !hasVisibleBorderTop(open.openTag) || match.index <= open.bodyStart) continue;

      let wsEnd = open.openStart;
      while (wsEnd > 0 && /\s/.test(html[wsEnd - 1] as string)) wsEnd--;

      let radStart = -1;
      if (wsEnd > 0 && html[wsEnd - 1] === '√') {
        radStart = wsEnd - 1;
      } else if (wsEnd > 0 && html[wsEnd - 1] === ';') {
        let amp = wsEnd - 2;
        while (amp >= 0) {
          const ch = html[amp] as string;
          if (ch === '&') break;
          if (ch === '<' || ch === '>' || ch === ';' || /\s/.test(ch)) {
            amp = -1;
            break;
          }
          amp--;
        }
        if (amp >= 0 && RADICAL_ENTITY.test(html.slice(amp, wsEnd))) radStart = amp;
      }
      if (radStart < 0) continue;

      edits.push(
        { end: open.openStart, start: radStart, text: '√' },
        { end: open.bodyStart, start: open.bodyStart, text: '(' },
        { end: match.index, start: match.index, text: ')' },
      );
    } else if (!raw.endsWith('/>')) {
      stack.push({ bodyStart: match.index + raw.length, openStart: match.index, openTag: raw });
    }
  }

  if (edits.length === 0) return html;
  edits.sort((a, b) => a.start - b.start || a.end - b.end);

  const out: string[] = [];
  let cursor = 0;
  for (const edit of edits) {
    out.push(html.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
  }
  out.push(html.slice(cursor));
  return out.join('');
}

/** `Template:Roman numeral` classes for overline (`-t`) and top+side frame (`-tv`). */
const isRomanNumeralT = hasClass('roman-numeral-t');
const isRomanNumeralTV = hasClass('roman-numeral-tv');

/**
 * Append U+0305 after each visible base character in raw HTML text `segment`, keeping HTML entities
 * escaped for the single decode pass, skipping whitespace/combining/format characters, and avoiding
 * duplicate U+0305 when already present.
 */
function overlineTextSegment(segment: string): { sawVisible: boolean; text: string } {
  let out = '';
  let sawVisible = false;
  let i = 0;

  while (i < segment.length) {
    const tok = readInlineToken(segment, i);
    i = tok.next;
    const unrecognizedEntity = tok.isEntity && tok.decoded === tok.raw;
    if (!unrecognizedEntity && SKIP_COMBINING_BASE.test(tok.decoded)) {
      out += tok.raw;
      continue;
    }

    sawVisible = true;
    let cluster = tok.raw;
    let hasOverline = false;
    while (i < segment.length) {
      const peek = readInlineToken(segment, i);
      const peekUnrecognized = peek.isEntity && peek.decoded === peek.raw;
      if (peekUnrecognized || !COMBINING_MARK_CHAR.test(peek.decoded)) break;
      if (peek.decoded === COMBINING_OVERLINE) hasOverline = true;
      cluster += peek.raw;
      i = peek.next;
    }
    out += hasOverline ? cluster : `${cluster}${COMBINING_OVERLINE}`;
  }

  return { sawVisible, text: out };
}

/**
 * Apply combining overlines (U+0305) to elements styled with CSS `overline` (any tag, including
 * German `<u>`) and `<span>` elements carrying whole class token `roman-numeral-t` or
 * `roman-numeral-tv` (wrapping `roman-numeral-tv` in literal `|...|`). Skips nested `<sup>`/`<sub>`
 * elements and runs in linear O(n) time.
 */
function applyOverlines(html: string): string {
  if (!/(?:overline|roman-numeral-t)/i.test(html)) return html;
  const tokens = scanBalancedTags(html);
  const isOverlined = new Array<boolean>(tokens.length).fill(false);
  const isTv = new Array<boolean>(tokens.length).fill(false);
  const closeOverAt = new Set<number>();

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] as TagToken;
    if (tok.close || tok.closeIdx === -1) continue;
    const tv = tok.tagName === 'span' && isRomanNumeralTV(tok.raw);
    const over =
      tv ||
      (tok.tagName === 'span' && isRomanNumeralT(tok.raw)) ||
      hasTextDecoration(tok.raw, 'overline');
    if (over) {
      isOverlined[i] = true;
      isTv[i] = tv;
      closeOverAt.add(tok.closeIdx);
    }
  }
  if (closeOverAt.size === 0) return html;

  const out: string[] = [];
  let cursor = 0;
  let overlineDepth = 0;
  let supSubDepth = 0;
  let activeTvCloseIdx = -1;
  let tvParts: string[] = [];
  let tvSawVisible = false;

  const emitText = (segment: string): void => {
    if (!segment) return;
    if (overlineDepth > 0 && supSubDepth === 0) {
      const rendered = overlineTextSegment(segment);
      if (activeTvCloseIdx !== -1) {
        tvParts.push(rendered.text);
        if (rendered.sawVisible) tvSawVisible = true;
      } else {
        out.push(rendered.text);
      }
    } else if (activeTvCloseIdx !== -1) {
      tvParts.push(segment);
    } else {
      out.push(segment);
    }
  };

  const emitTag = (raw: string): void => {
    if (activeTvCloseIdx !== -1) tvParts.push(raw);
    else out.push(raw);
  };

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] as TagToken;
    emitText(html.slice(cursor, tok.start));
    cursor = tok.end;

    if (i === activeTvCloseIdx) {
      const body = tvParts.join('');
      if (tvSawVisible) {
        const leadLen = (/^\s*/.exec(body)?.[0] ?? '').length;
        const trailLen = (/\s*$/.exec(body)?.[0] ?? '').length;
        const coreEnd = Math.max(leadLen, body.length - trailLen);
        out.push(
          body.slice(0, leadLen),
          '|',
          body.slice(leadLen, coreEnd),
          '|',
          body.slice(coreEnd),
        );
      } else {
        out.push(body);
      }
      tvParts = [];
      tvSawVisible = false;
      activeTvCloseIdx = -1;
      if (closeOverAt.has(i)) {
        overlineDepth = Math.max(0, overlineDepth - 1);
        if (overlineDepth === 0) supSubDepth = 0;
      }
      out.push(tok.raw);
    } else if (isOverlined[i]) {
      emitTag(tok.raw);
      overlineDepth++;
      if (isTv[i] && activeTvCloseIdx === -1) {
        activeTvCloseIdx = tok.closeIdx;
        tvParts = [];
        tvSawVisible = false;
      }
    } else if (closeOverAt.has(i)) {
      overlineDepth = Math.max(0, overlineDepth - 1);
      if (overlineDepth === 0) supSubDepth = 0;
      emitTag(tok.raw);
    } else if (overlineDepth > 0 && (tok.tagName === 'sup' || tok.tagName === 'sub')) {
      if (!tok.close && !tok.raw.endsWith('/>')) supSubDepth++;
      else if (tok.close) supSubDepth = Math.max(0, supSubDepth - 1);
      emitTag(tok.raw);
    } else {
      emitTag(tok.raw);
    }
  }
  emitText(html.slice(cursor));
  return out.join('');
}

/**
 * Emit literal marks only around visible text. Remember its last chunk so closing punctuation
 * precedes trailing whitespace, including entities and whitespace inside nested tags. A block
 * ends the current run. Its pending break is consumed only between values, so adjacent blocks
 * neither double the break nor turn a paragraph into a series of empty lines.
 */
function markInlineRuns(html: string): string {
  if (!/<(?:s|del|strike|q|hr|center)(?=[\s/>])|text-decoration|display/i.test(html)) return html;
  const tokens = scanBalancedTags(html);
  const out: string[] = [];
  const marks: { close: number; mark: string }[] = [];
  const blockEnds = new Set<number>();
  let restoredEnd = -1;
  let marked = 0;
  let last = -1;
  let pendingBreak = false;
  let cursor = 0;

  const finish = (keep = 0) => {
    for (let end = marks[marked - 1]; end && marked > keep; end = marks[marked - 1]) {
      out[last] += end.mark;
      marked--;
    }
  };

  const emit = (raw: string) => {
    if (!raw) return;
    if (!marks.length && !pendingBreak) {
      out.push(raw);
      if (/\S/.test(raw)) last = out.length - 1;
      return;
    }
    let first = -1;
    let end = 0;
    for (let i = 0; i < raw.length; ) {
      const token = readInlineToken(raw, i);
      if (!/^[\s\p{Cf}]+$/u.test(token.decoded)) {
        if (first < 0) first = i;
        end = token.next;
      }
      i = token.next;
    }
    if (first < 0) {
      out.push(raw);
      return;
    }
    out.push(raw.slice(0, first));
    if (pendingBreak) out.push('<br>');
    pendingBreak = false;
    for (let next = marks[marked]; next; next = marks[++marked]) out.push(next.mark);
    last = out.push(raw.slice(first, end)) - 1;
    out.push(raw.slice(end));
  };

  for (const [i, tok] of tokens.entries()) {
    if (tok.start < cursor) continue;
    emit(html.slice(cursor, tok.start));
    cursor = tok.end;
    const name = tok.tagName;
    const paired = tokens[tok.closeIdx];
    if (paired && (name === 'pre' || name === 'code')) {
      if (name === 'pre') {
        finish();
        pendingBreak = false;
        last = -1;
        out.push(html.slice(tok.start, paired.end));
      } else {
        const code = html.slice(tok.start, paired.end);
        if ((marks.length || pendingBreak) && !stripMarkup(code)) out.push(code);
        else emit(code);
      }
      cursor = paired.end;
      continue;
    }
    if (name === 'img') {
      const alt = iconAlt(tok.raw);
      if (alt) {
        if (marks.length)
          emit(alt.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
        else emit(tok.raw);
        continue;
      }
    }
    const structural = name !== 'hr' && STACKED_BLOCK_BOUNDARY.has(name);
    const block =
      name === 'hr' ||
      name === 'center' ||
      blockEnds.has(i) ||
      (paired && i > restoredEnd && isBlockDisplay(tok.raw));
    if (paired && block) blockEnds.add(tok.closeIdx);
    if (paired && i > restoredEnd && hasOverriddenDisplayNone(tok.raw)) restoredEnd = tok.closeIdx;
    if (structural || block) {
      finish();
      pendingBreak = !structural && last !== -1;
      if (structural) last = -1;
    }
    for (let top = marks.at(-1); top && top.close <= i; top = marks.at(-1)) {
      finish(marks.length - 1);
      marks.pop();
    }
    if (paired) {
      const strike =
        name === 's' ||
        name === 'strike' ||
        name === 'del' ||
        hasTextDecoration(tok.raw, 'line-through');
      if (strike && !marks.some(({ mark }) => mark === '~~'))
        marks.push({ close: tok.closeIdx, mark: '~~' });
      if (name === 'q' && !marks.some(({ mark }) => mark === '"'))
        marks.push({ close: tok.closeIdx, mark: '"' });
    }
    out.push(tok.raw);
  }
  emit(html.slice(cursor));
  finish();
  return out.join('');
}

/** Preserve formulas, stacked spans, restored boxes, roots, overlines, and scripts before tag stripping. */
function prepareInlineHtml(html: string): string {
  let text = dropComments(html);

  // Lift each formula out of its `<img alt>` before anything is dropped, so the TeX survives the
  // removal of the hidden MathML twin that used to be its only carrier. A visible `<math>` becomes its
  // `alttext` the same way, or, where the page carries no TeX — every Wikimedia edition now — the
  // linearized MathML; the hidden twin a section read carries beside a fallback image becomes text
  // too, and is then dropped whole with the element hiding it. All are inserted still escaped, so the
  // single decode pass below reads each exactly once. A display formula sits between line breaks, an
  // inline one in its sentence.
  const formula = (tag: string, rendered: string): string =>
    rendered && DISPLAY_FORMULA.test(tag) ? `<br>${rendered}<br>` : rendered;
  const end = text.lastIndexOf('>') + 1;
  text =
    text
      .slice(0, end)
      .replace(IMAGE_TAG, (match) => {
        if (MATH_FALLBACK_CLASS.test(match)) {
          return formula(match, ALT_ATTRIBUTE.exec(match)?.[1] ?? '');
        }
        if (isFileElement(match)) {
          const glyph = INTEGRAL_IMAGE_GLYPHS.get(ALT_ATTRIBUTE.exec(match)?.[1]?.trim() ?? '');
          if (glyph !== undefined) return glyph;
        }
        return match;
      })
      .replace(MATH_ELEMENT, (_match, attributes: string, body: string) =>
        formula(
          attributes,
          ALTTEXT_ATTRIBUTE.exec(attributes)?.[1] ||
            linearizeMathml(body, DISPLAY_FORMULA.test(attributes)),
        ),
      ) + text.slice(end);

  text = dropElements(text);
  text = flattenStackedSpans(text);
  text = formatRestoredHiddenElements(text);
  text = wrapRadicalSpans(text);
  text = applyOverlines(text);
  return markInlineRuns(renderScripts(text));
}

/** Share the preparation and table walk between inline rendering and selected-table reads. */
function renderSectionHtml(html: string, render: TableRenderer, links?: ArticleLinks): string {
  let text = prepareInlineHtml(html);

  const parked = new ParkedBlocks();
  text = renderDataTables(text, parked, render, links);

  // A table parked inside a `<pre>` is restored into the code before the fence is sized, so no
  // backtick run in it can close the fence early.
  text = replaceElements(text, 'pre', (_tagName, body) => {
    const code = parked
      .restore(decodeEntities(stripTags(body)))
      .replace(/[^\S\n]+$/gm, '')
      .replace(/^\n+|\n+$/g, '');
    return parked.park(code && fenceCodeBlock(code));
  });

  text = renderLists(text, parked);
  return parked.restore(renderProse(text));
}

/** A parked block's placeholder, captured, for splitting text around it. */
const PARKED_PLACEHOLDER = /(￿\d+￿)/;

/**
 * A source line break, with the spaces and tabs around it, between two wide East Asian characters
 * (Han, kana, CJK punctuation, fullwidth forms; Hangul excluded). A browser removes such a break
 * rather than showing it as a space (CSS Text's segment-break rule), so `ください。` and the next
 * line's `後述` read as one run.
 */
const WIDE_SEGMENT_BREAK =
  /(?<=[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}　-〿！-｠￠-￦])[ \t\r]*\n[ \t\r\n]*(?=[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}　-〿！-｠￠-￦])/gu;

/**
 * The prose passes, over HTML whose code samples, tables, and lists are parked. Every whitespace run
 * becomes one space first — a source line break inside a paragraph is a space, as a browser renders
 * it, except between two wide East Asian characters ({@link WIDE_SEGMENT_BREAK}), where it is
 * dropped — while each placeholder keeps a paragraph of its own. Then headings become `== Heading ==`
 * markers, `<br>` a line break, and every other block boundary a paragraph break; `tr`/`td`/`th` are
 * boundaries because a layout table's cells reach here, and without them two columns of a
 * `{{col-begin}}` list run into one line. Tags and entities go last.
 */
function renderProse(html: string): string {
  let text = html
    .split(PARKED_PLACEHOLDER)
    .map((part, i) =>
      i % 2 ? `\n\n${part}\n\n` : part.replace(WIDE_SEGMENT_BREAK, '').replace(/\s+/g, ' '),
    )
    .join('');
  text = replaceElements(text, 'h[1-6]', (tagName, inner) => {
    const bar = '='.repeat(Math.max(2, Number(tagName.slice(1))));
    return `\n\n${bar} ${stripTags(inner).trim()} ${bar}\n\n`;
  });
  const end = text.lastIndexOf('>') + 1;
  text =
    text
      .slice(0, end)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/?(p|div|ul|ol|dl|dd|dt|blockquote|section|tr|td|th)\b[^>]*>/gi, '\n\n') +
    text.slice(end);
  const plain = ICON_HINT.test(text)
    ? text
        .split('\n')
        .map((line) => renderHtmlLine(line, true))
        .join('\n')
    : decodeEntities(stripTags(text))
        .replace(/[^\S\n]+/g, ' ')
        .replace(/ *\n */g, '\n');
  return plain.replace(/\n{3,}/g, '\n\n').trim();
}

/** `html` without its comments. An unclosed `<!--` stays, as text, with everything after it. */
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
 * Replace each element of the tags `name` matches — a regex source such as `h[1-6]` — with
 * `replace(tagName, body)`, `tagName` lowercased. An open tag pairs with the first end tag of its own
 * name after it, its body is everything between the two, and an open tag with no such end tag stays
 * as text. Pairing resumes after each replaced element, so no open tag inside a body is paired again.
 */
function replaceElements(
  html: string,
  name: string,
  replace: (tagName: string, body: string) => string,
): string {
  // Each tag name's end tags in document order, and the first one an open tag can still pair with.
  const ends = new Map<string, { tags: RegExpExecArray[]; next: number }>();
  for (const tag of html.matchAll(new RegExp(`</(${name})\\s*>`, 'gi'))) {
    const tagName = (tag[1] as string).toLowerCase();
    const found = ends.get(tagName) ?? { tags: [], next: 0 };
    found.tags.push(tag);
    ends.set(tagName, found);
  }

  const open = new RegExp(`<(${name})\\b`, 'gi');
  let replaced = '';
  let cursor = 0;
  // The `>` ending the latest open tag, which also ends every open tag that starts before it.
  let bracket = -1;
  for (let tag = open.exec(html); tag; tag = open.exec(html)) {
    const attributes = tag.index + tag[0].length;
    if (bracket < attributes) bracket = html.indexOf('>', attributes);
    if (bracket < 0) break;
    const tagName = (tag[1] as string).toLowerCase();
    const end = ends.get(tagName);
    if (!end) continue;
    while ((end.tags[end.next]?.index ?? Number.POSITIVE_INFINITY) <= bracket) end.next++;
    const close = end.tags[end.next];
    if (!close) continue;
    replaced +=
      html.slice(cursor, tag.index) + replace(tagName, html.slice(bracket + 1, close.index));
    cursor = close.index + close[0].length;
    open.lastIndex = cursor;
  }
  return replaced + html.slice(cursor);
}

/** An item MediaWiki hides with CSS because it is empty: dropped, and not counted. */
const isEmptyItem = hasClass('mw-empty-elt');

/** An open tag's `start` or `value` attribute, quoted or bare, still unparsed. */
const START_ATTRIBUTE = /(?<=\s)start\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
const VALUE_ATTRIBUTE = /(?<=\s)value\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;

/** An ordered list's `reversed` attribute. */
const REVERSED_ATTRIBUTE = /(?<=\s)reversed(?=[\s=/>])/i;

/**
 * An integer attribute read by HTML's rules for parsing integers — leading whitespace, a sign, then
 * digits, the rest ignored, so `14a` reads 14 — or `undefined` when it is absent, holds no integer, or
 * lies past the range a number carries exactly.
 */
function integerAttribute(openTag: string, attribute: RegExp): number | undefined {
  const match = attribute.exec(openTag);
  const digits = /^[\t\n\f\r ]*([+-]?\d+)/.exec(match?.[1] ?? match?.[2] ?? match?.[3] ?? '')?.[1];
  const value = Number(digits);
  return digits !== undefined && Number.isSafeInteger(value) ? value : undefined;
}

/** One item of a list, or an unmarked entry holding a list nested directly inside a list. */
type ListEntry = { marked: boolean; value?: number; content: Array<string | ListFrame> };

/** One list the walk read; its item count is known once it closes, before any line is written. */
type ListFrame = {
  ordered: boolean;
  reversed: boolean;
  start?: number;
  entries: ListEntry[];
  /** Marked items: where a reversed list without `start` counts down from. */
  items: number;
  /** The entry text and nested lists go to now; a hidden item's is never rendered. */
  open?: ListEntry;
  /** Block containers opened inside the list and not yet closed, by tag name. */
  containers: Map<string, number>;
};

/** The tags the list walk reads: lists and items, the blocks a list sits inside, and headings. */
const LIST_WALK_TAG =
  /<(\/?)(ul|ol|li|div|table|tr|td|th|blockquote|section|dl|dd|dt|h[1-6])\b[^>]*>/gi;

/** Deepest indentation level a list line takes; a list nested deeper is laid out at this level. */
const LIST_MAX_LEVEL = 16;

/**
 * Render every outermost list in `html` to its final lines and park it, in one walk over the tags.
 *
 * An item is `- text` in a `<ul>` and `N. text` in an `<ol>`, numbered as a browser numbers it: from
 * `start`, or a `reversed` list's item count, counting down in a reversed list, and from an item's own
 * `value`; the marker is decimal whatever `type` says. A nested list sits two spaces deeper than the
 * item holding it, and every other line of an item — a paragraph, a `<br>`, a definition line, a
 * parked table or code sample — two spaces deeper than its marker line, with no blank line anywhere
 * in a list. Each list is parked whole, so the whitespace passes never reach its indentation.
 *
 * Unbalanced input closes where HTML would close it: an item at the next item or its list's end, a
 * list at the end tag of a block it sits inside. A heading also ends every open list, and so does
 * text inside a list but outside any item, which is where a lost `</ul>` leaves the text after it, so
 * nothing past a list is swallowed into its last item. An item outside any list is a line break.
 */
function renderLists(html: string, parked: ParkedBlocks): string {
  const tag = new RegExp(LIST_WALK_TAG.source, 'gi');
  const tagged = taggedPrefix(html);
  const frames: ListFrame[] = [];
  const openLists = { ul: 0, ol: 0 };
  let rendered = '';
  let cursor = 0;

  const close = () => {
    const frame = frames.pop() as ListFrame;
    openLists[frame.ordered ? 'ol' : 'ul']--;
    if (!frames.length) rendered += parked.park(listText(frame, parked));
  };
  const addContent = (entry: ListEntry, part: string | ListFrame) => {
    const last = entry.content.length - 1;
    if (typeof part === 'string' && typeof entry.content[last] === 'string') {
      entry.content[last] += part;
    } else entry.content.push(part);
  };
  const append = (text: string) => {
    if (!text) return;
    while (frames.length && !frames.at(-1)?.open && /\S/.test(stripTags(text))) close();
    const frame = frames.at(-1);
    if (!frame) rendered += text;
    else if (frame.open) addContent(frame.open, text);
  };

  for (let match = tag.exec(tagged); match; match = tag.exec(tagged)) {
    append(html.slice(cursor, match.index));
    cursor = match.index + match[0].length;
    const closing = match[1] === '/';
    const name = (match[2] as string).toLowerCase();
    const frame = frames.at(-1);

    if (name === 'ul' || name === 'ol') {
      if (!closing) {
        const start = name === 'ol' ? integerAttribute(match[0], START_ATTRIBUTE) : undefined;
        const list: ListFrame = {
          ordered: name === 'ol',
          reversed: name === 'ol' && REVERSED_ATTRIBUTE.test(match[0]),
          ...(start !== undefined && { start }),
          entries: [],
          items: 0,
          containers: new Map(),
        };
        if (frame) {
          if (!frame.open) {
            frame.open = { marked: false, content: [] };
            frame.entries.push(frame.open);
          }
          addContent(frame.open, list);
        }
        frames.push(list);
        openLists[name]++;
      } else if (openLists[name] > 0) {
        while ((frames.at(-1) as ListFrame).ordered !== (name === 'ol')) close();
        close();
      } else if (!frame) rendered += match[0];
    } else if (name === 'li') {
      if (!frame) rendered += closing ? '' : '<br>';
      else if (closing) delete frame.open;
      else if (isEmptyItem(match[0])) frame.open = { marked: false, content: [] };
      else {
        const value = frame.ordered ? integerAttribute(match[0], VALUE_ATTRIBUTE) : undefined;
        const item: ListEntry = {
          marked: true,
          ...(value !== undefined && { value }),
          content: [],
        };
        frame.open = item;
        frame.entries.push(item);
        frame.items++;
      }
    } else if (name.startsWith('h')) {
      if (!closing) while (frames.length) close();
      append(match[0]);
    } else if (!frame) {
      rendered += match[0];
    } else if (!closing) {
      frame.containers.set(name, (frame.containers.get(name) ?? 0) + 1);
      append(match[0]);
    } else {
      while (frames.length && !frames.at(-1)?.containers.get(name)) close();
      const holder = frames.at(-1);
      holder?.containers.set(name, (holder.containers.get(name) as number) - 1);
      append(match[0]);
    }
  }
  append(html.slice(cursor));
  while (frames.length) close();
  return rendered;
}

/** A closed list's lines. */
function listText(root: ListFrame, parked: ParkedBlocks): string {
  type Task =
    | { kind: 'list'; frame: ListFrame; level: number }
    | { kind: 'marker'; entry: ListEntry; marker: string; level: number }
    | { kind: 'text'; entry: ListEntry; html: string; level: number };
  const lines: string[] = [];
  // The marker line still waiting for its item's first line of text.
  let marker: { entry: ListEntry; line: number } | undefined;
  const emit = (level: number, text: string) => {
    lines.push(listLine(Math.min(level, LIST_MAX_LEVEL), text));
    marker = undefined;
  };

  const pending: Task[] = [{ kind: 'list', frame: root, level: 0 }];
  for (let task = pending.pop(); task; task = pending.pop()) {
    if (task.kind === 'marker') {
      emit(task.level, task.marker);
      marker = { entry: task.entry, line: lines.length - 1 };
    } else if (task.kind === 'text') {
      for (const line of renderProse(task.html).split('\n')) {
        if (!line) continue;
        const block = parked.blockAt(line);
        if (block !== undefined) {
          for (const blockLine of block.split('\n')) emit(task.level, blockLine);
        } else if (marker?.entry === task.entry) {
          lines[marker.line] += ` ${line}`;
          marker = undefined;
        } else emit(task.level, line);
      }
    } else {
      const { frame, level } = task;
      const tasks: Task[] = [];
      let ordinal = frame.start ?? (frame.reversed ? frame.items : 1);
      for (const entry of frame.entries) {
        if (entry.marked) {
          if (entry.value !== undefined) ordinal = entry.value;
          tasks.push({ kind: 'marker', entry, marker: frame.ordered ? `${ordinal}.` : '-', level });
          ordinal += frame.reversed ? -1 : 1;
        }
        for (const part of entry.content) {
          tasks.push(
            typeof part === 'string'
              ? { kind: 'text', entry, html: part, level: level + 1 }
              : { kind: 'list', frame: part, level: level + 1 },
          );
        }
      }
      for (let i = tasks.length - 1; i >= 0; i--) pending.push(tasks[i] as Task);
    }
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Reference lists
// ---------------------------------------------------------------------------

/** The enclosing parent citation of a Cite sub-reference (`<ref details="…">`). */
export interface ReferenceParent {
  dois?: string[];
  id?: string;
  label?: string;
  text: string;
  urls?: string[];
  work_ids?: string[];
}

/** One footnote of an article's reference lists, in the shape `wikipedia_get_references` returns. */
export type ReferenceEntry = {
  id: string;
  group?: string;
  label?: string;
  text: string;
  urls?: string[];
  dois?: string[];
  work_ids?: string[];
  parent?: ReferenceParent;
};

/** A full citation a short citation (`{{sfn}}`) links to through its `CITEREF…` anchor. */
export type ReferenceWork = { id: string; text: string; urls?: string[]; dois?: string[] };

/** An in-text footnote marker, `[2]`; the same class the renderer drops it by. */
const isFootnoteMarker = hasClass('reference');

/** A rendered reference list, `<references/>` or `{{reflist}}`. */
const isReferenceList = hasClass('references');

/** A nested Cite sub-reference list (`<ref details="…">`) inside a parent reference `<li>`. */
const isSubReferenceList = hasClass('mw-subreference-list');

/** A list entry's citation body, without the backlinks beside it. */
const isReferenceText = hasClass('reference-text');

/** A link leaving the wiki: `external text`, `external free`, or `external autonumber`. */
const isExternalLink = hasClass('external');

/**
 * An open tag's `id`, `href`, and reference-list group attributes, still HTML-escaped. Each name
 * must follow whitespace: `\b` also matches after a hyphen, so `\bhref` would read the
 * `data-mw-original-href` that precedes `href` on a link the parser rewrote from http to https.
 */
const ID_ATTRIBUTE = /(?<=\s)id\s*=\s*"([^"]*)"/i;
const HREF_ATTRIBUTE = /(?<=\s)href\s*=\s*"([^"]*)"/i;
const GROUP_ATTRIBUTE = /(?<=\s)data-mw-group\s*=\s*"([^"]*)"/i;

/** The id prefix CS1 and Harvard templates give a full citation that short citations link to. */
const WORK_ANCHOR_PREFIX = 'CITEREF';

/** Hosts whose path is a DOI: `{{doi}}` and CS1 `doi=` link `doi.org`; some editions `dx.doi.org`. */
const DOI_HOSTS: ReadonlySet<string> = new Set(['doi.org', 'dx.doi.org']);

/** `html` cut after its last `>`, so a tag scan never runs `[^>]*` off the end of the payload. */
function taggedPrefix(html: string): string {
  return html.slice(0, html.lastIndexOf('>') + 1);
}

type ArticleLink = { text: string; url: string };

/** Collect from prepared, emitted HTML fragments only. No sentinels enter text or byte counts. */
class ArticleLinks {
  private readonly origin: URL;
  private readonly project: string | undefined;
  private readonly entries: ArticleLink[] = [];
  private readonly seen = new Map<string, Set<string>>();

  constructor(origin: string) {
    this.origin = new URL(origin);
    this.project = projectFromBaseUrl(origin);
  }

  collect(html: string) {
    if (!ANCHOR_OPENER_START.test(html)) return;
    let open: RegExpExecArray | undefined;
    for (const tag of html.matchAll(ANCHOR_BOUNDARY)) {
      // HTML anchors cannot nest. Reset at a new opener rather than rescanning overlapping labels.
      if (tag[1] !== '/') {
        open = tag;
        continue;
      }
      if (!open) continue;
      const start = open;
      open = undefined;
      if (!hasToken(start[0], 'external')) continue;
      const decoded = htmlAttribute(start[0], 'href');
      if (!decoded) continue;
      const url = decoded.startsWith('//') ? `https:${decoded}` : decoded;
      const target = URL.parse(url, this.origin);
      if (
        target?.hostname === 'geohack.toolforge.org' ||
        (target?.hostname === 'tools.wmflabs.org' && target.pathname.startsWith('/geohack/')) ||
        (target?.hostname === 'toolserver.org' && target.pathname.startsWith('/~geohack/'))
      )
        continue;
      if (
        target &&
        (target.searchParams.has('action', 'edit') ||
          target.searchParams.has('veaction', 'edit')) &&
        (target.host === this.origin.host ||
          (this.project && projectFromBaseUrl(target.origin) === this.project))
      )
        continue;
      const text = cellText(html.slice(start.index + start[0].length, tag.index), ' ');
      if (!text) continue;
      const labels = this.seen.get(url) ?? new Set<string>();
      if (labels.has(text)) continue;
      labels.add(text);
      this.seen.set(url, labels);
      this.entries.push({ text, url });
    }
  }

  result() {
    return this.entries.length ? { externalLinks: this.entries } : {};
  }
}

/**
 * A footnote marker's visible text, `[2]` or `[N 1]`, read from its body, each whitespace run one
 * space. Untrimmed: an `{{rp}}` page number (`: 3–4`) ends in a hair space that separates it from
 * the next marker. A label trims it.
 */
function markerText(body: string): string {
  return decodeEntities(stripTags(body)).replace(/\s+/g, ' ');
}

/**
 * Turn every footnote marker in `html` into its visible text, so a note citing other notes keeps
 * them (`Attributed to multiple references:[1][2][3]`) instead of the renderer dropping them, and an
 * `{{rp}}` page number keeps the space after it (`[288]: 3–4 [289]`). The text goes back in
 * HTML-escaped, for the renderer's one decode pass.
 */
function markersToText(html: string): string {
  const tagged = taggedPrefix(html);
  const supTag = /<sup\b[^>]*>/gi;
  let kept = '';
  let cursor = 0;
  for (let open = supTag.exec(tagged); open; open = supTag.exec(tagged)) {
    if (!isFootnoteMarker(open[0])) continue;
    const bodyStart = open.index + open[0].length;
    const end = elementEnd(tagged, 'sup', bodyStart);
    const visible = markerText(tagged.slice(bodyStart, end))
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');
    kept += html.slice(cursor, open.index) + visible;
    cursor = end;
    supTag.lastIndex = end;
  }
  return kept + html.slice(cursor);
}

/** The DOI a `doi.org` link names, percent-decoded; `undefined` for any other URL. */
function doiOf(url: string): string | undefined {
  const parsed = URL.parse(url);
  if (!parsed || !DOI_HOSTS.has(parsed.hostname)) return;
  const path = parsed.pathname.slice(1);
  if (!path) return;
  try {
    return decodeURIComponent(path);
  } catch {
    // A malformed escape cannot be decoded; the path as linked is still the DOI the page cites.
    return path;
  }
}

/**
 * A citation's rendered text, its external links (each once, verbatim, archive copies included), the
 * DOIs among them, and the `CITEREF…` anchors it links to.
 */
function citationParts(html: string): {
  text: string;
  urls: string[];
  dois: string[];
  workIds: string[];
} {
  const urls = new Set<string>();
  const workIds = new Set<string>();
  const linkTag = /<a\b[^>]*>/gi;
  const tagged = taggedPrefix(html);
  for (let open = linkTag.exec(tagged); open; open = linkTag.exec(tagged)) {
    const href = HREF_ATTRIBUTE.exec(open[0])?.[1];
    if (href === undefined) continue;
    const target = decodeEntities(href);
    if (isExternalLink(open[0])) urls.add(target);
    else if (target.startsWith(`#${WORK_ANCHOR_PREFIX}`)) workIds.add(target.slice(1));
  }
  const dois = new Set<string>();
  for (const url of urls) {
    const doi = doiOf(url);
    if (doi) dois.add(doi);
  }
  return {
    text: htmlSectionToPlainText(markersToText(html)),
    urls: [...urls],
    dois: [...dois],
    workIds: [...workIds],
  };
}

/** The body of the first `tagName` element in `html` its open tag passes `test` for. */
function firstElementBody(
  html: string,
  tagName: string,
  test: (openTag: string) => boolean,
): string | undefined {
  const tagged = taggedPrefix(html);
  const openTag = new RegExp(`<${tagName}\\b[^>]*>`, 'gi');
  for (let open = openTag.exec(tagged); open; open = openTag.exec(tagged)) {
    if (!test(open[0])) continue;
    const bodyStart = open.index + open[0].length;
    return tagged.slice(bodyStart, elementEnd(tagged, tagName, bodyStart));
  }
  return;
}

/**
 * Split a reference `<li>` body into the parent HTML (with every nested `ol.mw-subreference-list`
 * removed) and the inner bodies of each `ol.mw-subreference-list` in document order. Ordinary
 * nested `<ol>`/`<ul>` lists inside `span.reference-text` stay in `parentHtml` untouched.
 */
function splitSubReferenceLists(item: string): { parentHtml: string; subLists: string[] } {
  const tagged = taggedPrefix(item);
  const olTag = /<ol\b[^>]*>/gi;
  const subLists: string[] = [];
  let parentHtml = '';
  let cursor = 0;
  for (let open = olTag.exec(tagged); open; open = olTag.exec(tagged)) {
    if (!isSubReferenceList(open[0])) continue;
    const bodyStart = open.index + open[0].length;
    const end = elementEnd(tagged, 'ol', bodyStart);
    parentHtml += item.slice(cursor, open.index);
    subLists.push(tagged.slice(bodyStart, end));
    cursor = end;
    olTag.lastIndex = end;
  }
  return {
    parentHtml: subLists.length ? parentHtml + item.slice(cursor) : item,
    subLists,
  };
}

/**
 * Every footnote in a page's parser HTML (`action=parse&prop=text` for the whole page), in document
 * order across its reference lists and nested `ol.mw-subreference-list` sub-reference lists, plus
 * the full citations its short citations link to.
 *
 * One walk over the open tags collects the three things a footnote is assembled from: each
 * `ol.references` list with its `data-mw-group`; the first in-text marker naming each footnote,
 * whose text is the footnote's label; and each element whose `id` is a `CITEREF…` anchor. List
 * entries are then read in order — the `id` decoded from the parser's entity-escaped form
 * (`cite&#95;note-sandre-2`), the citation body from `span.reference-text`, rendered through
 * {@link htmlSectionToPlainText} with any marker inside it kept as text. Nested Cite sub-references
 * inherit their enclosing list's `group` and carry their parent's citation fields in `parent`; a
 * parent `<li>` without an `id` is omitted as a standalone entry and carried on its sub-references.
 * Only a work some emitted entry (or its parent) links to is rendered.
 *
 * Every scan jumps past the element it consumed and every tag scan stops at the last `>`, so the work
 * stays linear in the payload — up to 1.6 MB for the largest articles — whatever the nesting.
 */
export function extractReferences(html: string): {
  references: ReferenceEntry[];
  works: Map<string, ReferenceWork>;
} {
  const tagged = taggedPrefix(html);
  const labels = new Map<string, string>();
  const anchors = new Map<string, string>();
  const lists: Array<{ body: string; group?: string }> = [];

  const openTag = new RegExp(OPEN_TAG.source, 'gi');
  let listEnd = 0;
  for (let open = openTag.exec(tagged); open; open = openTag.exec(tagged)) {
    const tagName = (open[1] as string).toLowerCase();
    if (VOID_TAGS.has(tagName)) continue;
    const bodyStart = open.index + open[0].length;

    if (tagName === 'sup' && isFootnoteMarker(open[0])) {
      const end = elementEnd(tagged, 'sup', bodyStart);
      const body = tagged.slice(bodyStart, end);
      const href = HREF_ATTRIBUTE.exec(body)?.[1];
      const target = href?.startsWith('#') ? decodeEntities(href.slice(1)) : undefined;
      if (target !== undefined && !labels.has(target)) {
        labels.set(
          target,
          markerText(body)
            .trim()
            .replace(/^\[([\s\S]*)\]$/, '$1'),
        );
      }
      openTag.lastIndex = end;
      continue;
    }

    if (tagName === 'ol' && open.index >= listEnd && isReferenceList(open[0])) {
      listEnd = elementEnd(tagged, 'ol', bodyStart);
      const group = GROUP_ATTRIBUTE.exec(open[0])?.[1];
      lists.push({
        body: tagged.slice(bodyStart, listEnd),
        ...(group && { group: decodeEntities(group) }),
      });
      continue;
    }

    const rawId = ID_ATTRIBUTE.exec(open[0])?.[1];
    const id = rawId === undefined ? undefined : decodeEntities(rawId);
    if (id?.startsWith(WORK_ANCHOR_PREFIX)) {
      const end = elementEnd(tagged, tagName, bodyStart);
      if (!anchors.has(id)) anchors.set(id, tagged.slice(bodyStart, end));
      openTag.lastIndex = end;
    }
  }

  const references: ReferenceEntry[] = [];
  const linked = new Set<string>();
  for (const list of lists) {
    const itemTag = /<li\b[^>]*>/gi;
    for (let open = itemTag.exec(list.body); open; open = itemTag.exec(list.body)) {
      const bodyStart = open.index + open[0].length;
      const end = elementEnd(list.body, 'li', bodyStart);
      itemTag.lastIndex = end;
      const rawId = ID_ATTRIBUTE.exec(open[0])?.[1];
      const item = list.body.slice(bodyStart, end);
      const { parentHtml, subLists } = splitSubReferenceLists(item);
      if (rawId === undefined && subLists.length === 0) continue;

      const id = rawId === undefined ? undefined : decodeEntities(rawId);
      const label = id === undefined ? undefined : labels.get(id);
      const parts = citationParts(
        firstElementBody(parentHtml, 'span', isReferenceText) ?? parentHtml,
      );

      if (id !== undefined) {
        for (const workId of parts.workIds) linked.add(workId);
        references.push({
          id,
          ...(list.group && { group: list.group }),
          ...(label && { label }),
          text: parts.text,
          ...(parts.urls.length && { urls: parts.urls }),
          ...(parts.dois.length && { dois: parts.dois }),
          ...(parts.workIds.length && { work_ids: parts.workIds }),
        });
      }

      if (subLists.length === 0) continue;

      let emittedSubRef = false;
      for (const subList of subLists) {
        const subItemTag = /<li\b[^>]*>/gi;
        for (let subOpen = subItemTag.exec(subList); subOpen; subOpen = subItemTag.exec(subList)) {
          const subStart = subOpen.index + subOpen[0].length;
          const subEnd = elementEnd(subList, 'li', subStart);
          subItemTag.lastIndex = subEnd;
          const subRawId = ID_ATTRIBUTE.exec(subOpen[0])?.[1];
          if (subRawId === undefined) continue;
          const subId = decodeEntities(subRawId);
          const subItem = subList.slice(subStart, subEnd);
          const subParts = citationParts(
            firstElementBody(subItem, 'span', isReferenceText) ?? subItem,
          );
          for (const workId of subParts.workIds) linked.add(workId);
          const subLabel = labels.get(subId);
          references.push({
            id: subId,
            ...(list.group && { group: list.group }),
            ...(subLabel && { label: subLabel }),
            text: subParts.text,
            ...(subParts.urls.length && { urls: subParts.urls }),
            ...(subParts.dois.length && { dois: subParts.dois }),
            ...(subParts.workIds.length && { work_ids: subParts.workIds }),
            parent: {
              ...(id !== undefined && { id }),
              ...(label && { label }),
              text: parts.text,
              ...(parts.urls.length && { urls: [...parts.urls] }),
              ...(parts.dois.length && { dois: [...parts.dois] }),
              ...(parts.workIds.length && { work_ids: [...parts.workIds] }),
            },
          });
          emittedSubRef = true;
        }
      }
      if (id === undefined && emittedSubRef) {
        for (const workId of parts.workIds) linked.add(workId);
      }
    }
  }

  const works = new Map<string, ReferenceWork>();
  for (const id of linked) {
    const body = anchors.get(id);
    if (body === undefined) continue;
    const parts = citationParts(body);
    works.set(id, {
      id,
      text: parts.text,
      ...(parts.urls.length && { urls: parts.urls }),
      ...(parts.dois.length && { dois: parts.dois }),
    });
  }
  return { references, works };
}

/**
 * The lead section — the text above the first heading — under the one label every surface uses for
 * it: the overflow outline's entry, `wikipedia_get_sections`' index-0 row, and the `section_title`
 * a `section_index: 0` read reports. The lead carries no heading of its own upstream, so without a
 * fixed label the read path falls back to `Section 0` and names something the outline never listed.
 */
export const LEAD_SECTION_TITLE = 'Introduction';

/** The section index that reads {@link LEAD_SECTION_TITLE} through `action=parse&section=0`. */
export const LEAD_SECTION_INDEX = 0;

/**
 * Split a plain-text article extract into per-section parts on its preserved `== Heading ==`
 * markers (via the shared {@link HEADING_LINE}). Text before the first heading becomes the
 * {@link LEAD_SECTION_TITLE} lead at `level: 1` (omitted when empty); each subsequent heading
 * opens a part at `level` 2–6 (matching the `=` run length) whose trimmed body runs to the next
 * heading (empty bodies are preserved so empty leaf sections remain visible). Pure and exported —
 * `wikipedia_get_article` relies on it for overflow outlining and empty-section detection, and it
 * is unit-tested directly.
 */
export function splitArticleIntoSections(
  content: string,
): Array<{ heading: string; level: number; body: string }> {
  const matches = [...content.matchAll(HEADING_LINE)];
  const parts: Array<{ heading: string; level: number; body: string }> = [];

  const firstStart = matches[0]?.index ?? content.length;
  const lead = content.slice(0, firstStart).trim();
  if (lead) parts.push({ heading: LEAD_SECTION_TITLE, level: 1, body: lead });

  for (const [i, m] of matches.entries()) {
    const level = m[1]?.length ?? 2;
    const heading = m[2] ?? `Section ${i + 1}`;
    const bodyStart = (m.index ?? 0) + (m[0] ?? '').length;
    const bodyEnd = matches[i + 1]?.index ?? content.length;
    const body = content.slice(bodyStart, bodyEnd).trim();
    parts.push({ heading, level, body });
  }

  return parts;
}

// ---------------------------------------------------------------------------
// Strip HTML markup from Action API text fields
// ---------------------------------------------------------------------------

/**
 * Drop the markup an Action API text field carries, then unescape it.
 *
 * Tags go before entities are decoded, which is what keeps a decoded `<` from being read as the
 * start of a tag: an article writing about markup reaches here as `&amp;lt;ref&amp;gt;` and must
 * come out as the literal text `&lt;ref&gt;`. {@link decodeEntities} makes that one left-to-right
 * pass; a chained per-name replace would decode it twice.
 */
function stripMarkup(html: string): string {
  return decodeEntities(stripTags(html)).trim();
}

/**
 * Render a `prop=tocdata` section `line` — rendered HTML, not plain text — as the same plain text
 * the article read path reports for that section.
 *
 * Headings built from inline templates arrive wrapped (`Siglo<span>XVIII</span>` from the Spanish
 * edition's Roman-numeral templates), and a heading whose wikitext used `&nbsp;` arrives carrying a
 * literal U+00A0. {@link htmlSectionToPlainText} folds both away on the article path — its
 * whitespace pass matches `\s`, which includes U+00A0 — so the same fold here is what makes
 * `wikipedia_get_sections`' `title` and `wikipedia_get_article`'s `section_title` byte-identical for
 * one index. `stripMarkup` has already trimmed, so the collapse cannot leave an edge space behind.
 */
export function tocLineToPlainText(line: string): string {
  return stripMarkup(prepareInlineHtml(line)).replace(/\s+/g, ' ');
}

// ---------------------------------------------------------------------------
// Language code validation
// ---------------------------------------------------------------------------

/**
 * Shape a `language` input must have before any edition lookup is attempted. The first subtag spans
 * BCP 47's full 2–8 character range for a language subtag, which is also what `simple`
 * (simple.wikipedia.org) needs — a real edition a 2–3 character bound rejects outright.
 */
const STRUCTURAL_LANGUAGE_RE = /^[a-z]{2,8}(-[a-z0-9]+)*$/i;

/**
 * Report whether `language` cannot name any edition on shape alone — the cheap check a tool handler
 * runs before {@link WikipediaService.isUnknownEdition} so a malformed code is rejected with the
 * typed `invalid_language` contract and a "not a valid code" message, distinct from the
 * "edition does not exist" message a well-formed but unknown code gets.
 */
export function isMalformedLanguage(language: string): boolean {
  return !STRUCTURAL_LANGUAGE_RE.test(language);
}

/**
 * Offline fallback edition subdomains — the hand-maintained allowlist this server shipped
 * before the sitematrix registry replaced it, used only while the live registry is unavailable.
 *
 * It is materially incomplete (Wikipedia runs ~360 editions), which is why it is no longer the
 * primary check. What it still buys on the degraded path is the guard's original purpose: a
 * structurally valid but nonexistent subdomain is rejected up front instead of burning four
 * retries and leaking the fetch URL in the error message.
 *
 * Entries are subdomains only. Editions whose MediaWiki language code differs from their
 * subdomain (`gsw` → `als.wikipedia.org`) appear on the subdomain side alone, so the language-code
 * spelling resolves only while the live registry is available.
 */
const FALLBACK_EDITION_SUBDOMAINS = [
  'en',
  'de',
  'fr',
  'ja',
  'es',
  'ru',
  'zh',
  'pt',
  'ar',
  'it',
  'fa',
  'pl',
  'nl',
  'uk',
  'he',
  'sv',
  'ko',
  'vi',
  'ca',
  'no',
  'fi',
  'cs',
  'hu',
  'ro',
  'tr',
  'id',
  'th',
  'sr',
  'ms',
  'eo',
  'eu',
  'da',
  'bg',
  'sk',
  'min',
  'hr',
  'et',
  'lt',
  'simple',
  'sl',
  'az',
  'la',
  'ur',
  'be',
  'ce',
  'nn',
  'cy',
  'hy',
  'ka',
  'el',
  'uz',
  'gl',
  'lv',
  'bn',
  'ta',
  'mk',
  'sh',
  'hi',
  'af',
  'bs',
  'kk',
  'war',
  'mg',
  'te',
  'sq',
  'oc',
  'mr',
  'tl',
  'ml',
  'ceb',
  'br',
  'ast',
  'be-tarask',
  'azb',
  'pa',
  'zh-yue',
  'an',
  'lb',
  'is',
  'ba',
  'my',
  'fy',
  'wuu',
  'sw',
  'yo',
  'ga',
  'new',
  'tt',
  'gu',
  'kn',
  'io',
  'ia',
  'or',
  'su',
  'ne',
  'ckb',
  'si',
  'cv',
  'ps',
  'fo',
  'scn',
  'nds',
  'bpy',
  'qu',
  'diq',
  'li',
  'bar',
  'als',
  'mn',
  'sa',
  'jv',
  'sco',
  'roa-tara',
  'as',
  'mzn',
  'nah',
  'ace',
  'pnb',
  'am',
  'wa',
  'lmo',
  'tg',
  'pms',
  'nds-nl',
  'ku',
  'ky',
  'vec',
  'sc',
  'os',
  'arz',
  'vls',
  'rue',
  'frr',
  'hif',
  'zh-min-nan',
  'crh',
  'sd',
  'bo',
  'vep',
  'hak',
  'se',
  'bcl',
  'km',
  'tk',
  'krc',
  'gag',
  'nso',
  'ab',
  'xmf',
  'sah',
  'map-bms',
  'mi',
  'hsb',
  'szl',
  'nrm',
  'pcd',
  'ksh',
  'lij',
  'mhr',
  'ug',
  'bxr',
  'glk',
  'zh-classical',
  'roa-rup',
  'stq',
  'co',
  'frp',
  'kv',
  'so',
  'kw',
  'mwl',
  'to',
  'csb',
  'myv',
  'lad',
  'rm',
  'ie',
  'bjn',
  'ln',
  'fur',
  'ang',
  'ext',
  'cbk-zam',
  'mt',
  'xh',
  'eml',
  'ilo',
  'wo',
  'sn',
  'za',
  'pfl',
  'gd',
  'nap',
  'ig',
  'tw',
  'tet',
  'fiu-vro',
  'ay',
  'got',
  'bm',
  'chy',
  'kl',
  'tpi',
  'bh',
  'aa',
  'ki',
  'ff',
  'cu',
  'sm',
  'gn',
  'ts',
  'tn',
  'cr',
  'sg',
  'ty',
  'ss',
  've',
  'iu',
  'ch',
  'st',
  'hz',
  'rw',
  'ee',
  'lg',
  'pi',
  'ii',
] as const;

/**
 * Legacy language codes the sitematrix no longer lists, each with the edition it names. Wikipedia's
 * interwiki map still routes all three to that edition, and `nb` is the code langlinks reports for
 * no.wikipedia.org, so a caller can pass back a code `wikipedia_get_languages` handed it. `zh-cn`
 * and `zh-tw` stay out: the interwiki map routes them to zh.wikipedia.org, but they name script
 * variants of one edition, not editions.
 */
const LEGACY_EDITION_CODES: ReadonlyMap<string, string> = new Map([
  ['nb', 'no'],
  ['be-x-old', 'be-tarask'],
  ['egl', 'eml'],
]);

/**
 * The origin `hosts` maps `code` to, matched case-insensitively. Own keys only, since `code` is
 * caller input and a plain object answers `constructor` from its prototype.
 */
function indexedHost(hosts: Readonly<Record<string, string>>, code: string): string | undefined {
  const key = code.toLowerCase();
  return Object.hasOwn(hosts, key) ? hosts[key] : undefined;
}

/**
 * `hosts` with each {@link LEGACY_EDITION_CODES} entry keyed to the origin of the edition it names,
 * wherever that edition is indexed — never over a code the index already holds.
 */
function withLegacyCodes(hosts: Readonly<Record<string, string>>): Record<string, string> {
  const keyed = { ...hosts };
  for (const [legacy, edition] of LEGACY_EDITION_CODES) {
    const origin = indexedHost(hosts, edition);
    if (origin && !Object.hasOwn(keyed, legacy)) keyed[legacy] = origin;
  }
  return keyed;
}

/**
 * Fallback code → canonical origin, for the degraded resolution path: every fallback subdomain,
 * plus the legacy codes naming one of them, as the live index keys them.
 */
const FALLBACK_EDITION_HOSTS: ReadonlyMap<string, string> = new Map(
  Object.entries(
    withLegacyCodes(
      Object.fromEntries(
        FALLBACK_EDITION_SUBDOMAINS.map((code) => [code, `https://${code}.wikipedia.org`]),
      ),
    ),
  ),
);

/**
 * Canonical origin for `code` from the offline fallback map (including {@link LEGACY_EDITION_CODES}),
 * matched case-insensitively. Used when the live edition registry is unavailable.
 */
export function fallbackEditionHost(code: string): string | undefined {
  return FALLBACK_EDITION_HOSTS.get(code.toLowerCase());
}

/**
 * Every Wikipedia edition indexed by each code a caller may legitimately pass: the edition's
 * subdomain, its MediaWiki language code when the two differ, and any legacy code naming it
 * ({@link LEGACY_EDITION_CODES}). Every spelling maps to the same canonical origin, so `als` and
 * `gsw` alike resolve to `https://als.wikipedia.org` — which is what lets the langlinks host
 * fallback compose a real host from a language code.
 */
export type EditionIndex = {
  /** Lowercased edition code → `https://<subdomain>.wikipedia.org`. */
  hosts: Record<string, string>;
  /** ISO timestamp the index was built from a sitematrix response. */
  fetchedAt: string;
};

/** How long a fetched edition index is trusted, in seconds. Editions are created rarely. */
const EDITION_INDEX_TTL_SECONDS = 86_400;

/**
 * How long a failed index build suppresses further attempts, in milliseconds. Without it a
 * Wikipedia outage would re-attempt the sitematrix fetch on every single call, so the guard meant
 * to make bad input fail fast would itself become the slow path.
 */
const EDITION_INDEX_RETRY_AFTER_FAILURE_MS = 60_000;

/** Storage key for the cached index. The framework key validator rejects `:` separators. */
const EDITION_INDEX_STORAGE_KEY = 'wikipedia/edition-index';

/** English Wikipedia serves the shared sitematrix and has no script converter. */
const ENGLISH_WIKIPEDIA = 'https://en.wikipedia.org';

/**
 * Upstream ceiling for `list=geosearch`'s `gslimit`, per `action=paraminfo`. The module's
 * `highmax` of 5000 requires the `apihighlimits` right, which an anonymous caller never has, so
 * 500 is the real bound.
 */
export const GEOSEARCH_MAX_LIMIT = 500;

/**
 * Bounds `action=paraminfo` reports for `list=geosearch`'s `gsradius`. Below the floor upstream
 * answers `outofrange` rather than an empty result, so the floor is enforced at the tool's schema;
 * above the ceiling the radius is clamped, which keeps a working over-wide call working.
 */
export const GEOSEARCH_MIN_RADIUS_METERS = 10;
export const GEOSEARCH_MAX_RADIUS_METERS = 10_000;

/**
 * Upstream ceiling for `list=search`'s `srlimit`, per `action=paraminfo`. The module's `highmax` of
 * 5000 requires the `apihighlimits` right, which an anonymous caller never has, so 500 is the real
 * bound. A page past {@link PAGE_META_CHUNK_SIZE} results has its metadata looked up in chunks.
 */
export const SEARCH_MAX_LIMIT = 500;

/** Supported upstream search orders. */
export const SEARCH_SORTS = [
  'relevance',
  'last_edit_desc',
  'create_timestamp_desc',
  'incoming_links_desc',
  'title_natural_asc',
] as const;

/** Redirect origin and target fragment, with an index only after TOC verification. */
export type RedirectInfo = {
  redirected_from?: string;
  redirect_section?: string;
  redirect_section_index?: number;
};

/**
 * The `section_index` a `prop=tocdata` row's `index` names, or `undefined` when it names none.
 *
 * Only a non-negative decimal integer written the way MediaWiki writes one (`15`, never `015`,
 * `1e1`, or ` 15`) is a section of this page. A heading transcluded from another page carries
 * `T-N` instead, numbered per transclusion rather than per page, so `T-1` names a different heading
 * under each parent, and `action=parse&section=T-1` reads the whole page rather than that heading.
 */
export function tocSectionIndex(index: string | undefined): number | undefined {
  const value = Number(index);
  return Number.isSafeInteger(value) && value >= 0 && String(value) === index ? value : undefined;
}

/** Resolve a redirect chain's final fragment against actual upstream anchors. */
export function redirectInfo(
  redirects: ActionRedirectRaw[] | undefined,
  toc?: ActionSectionsRaw['parse'],
): RedirectInfo {
  if (!redirects?.length) return {};
  let fragment: string | undefined;
  for (const hop of redirects) if (hop.tofragment) fragment = hop.tofragment;
  const origin = redirects[0]?.from;
  const info: RedirectInfo = { ...(origin && { redirected_from: origin }) };
  if (!fragment) return info;
  const normalized = fragment.replaceAll('_', ' ');
  const matches = (toc?.tocdata?.sections ?? []).filter(
    (section) => section.anchor?.replaceAll('_', ' ') === normalized,
  );
  const match = matches.length === 1 ? matches[0] : undefined;
  const index = tocSectionIndex(match?.index);
  return {
    ...info,
    redirect_section: match?.line ? tocLineToPlainText(match.line) : fragment,
    ...(index !== undefined && { redirect_section_index: index }),
  };
}

/**
 * What a summary's redirect lookup established: the title needed no redirect, the redirect REST
 * followed, or nothing, because the lookup failed or answered for another page.
 */
type SummaryRedirect =
  { kind: 'none' } | { kind: 'followed'; info: RedirectInfo } | { kind: 'unchecked' };

/**
 * MediaWiki's title whitespace, which a page title folds in runs to one space. Narrower than `\s`
 * on purpose: a BOM is not whitespace to MediaWiki, so a title holding one names a different page.
 */
const TITLE_WHITESPACE = /[ _\u00A0\u1680\u180E\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+/;

/**
 * Whether `input`, normalized as MediaWiki normalizes a page title, already is `resolvedTitle` — so
 * the REST summary reached it without a redirect and the redirect lookup is not needed.
 *
 * The `#fragment` is dropped, the text NFC-normalized, and each run of title whitespace (underscore
 * included) folded to one space with none left at either end. The first letter matches as written or
 * uppercased, the uppercase trusted only when it is one code point: MediaWiki titlecases rather than
 * uppercases (`ǆ` → `ǅ`, `ﬀ` → `Ff`) and keeps `ß`, so a title opening on such a letter pays the
 * lookup unless upstream kept it as written. A `false` for a title that needed no redirect costs one
 * request and reports nothing. A `true` can hide a redirect only where an edition capitalizes a first
 * letter other than to its uppercase — not at all, or Turkish `i` → `İ` — and the alias differs from
 * its target in exactly that letter.
 */
export function resolvesWithoutRedirect(input: string, resolvedTitle: string): boolean {
  const name = (input.split('#', 1)[0] ?? '')
    .normalize('NFC')
    .split(TITLE_WHITESPACE)
    .filter(Boolean)
    .join(' ');
  if (name === resolvedTitle) return true;
  const first = name.codePointAt(0);
  if (first === undefined) return false;
  const letter = String.fromCodePoint(first);
  const upper = letter.toUpperCase();
  return [...upper].length === 1 && upper + name.slice(letter.length) === resolvedTitle;
}

/**
 * The part of a TOC lookup a summary reads: the page it resolved to, the redirect chain, and the
 * anchors that index a section target. Parsed rather than cast, so a malformed body leaves the
 * redirect unchecked instead of failing a summary that already answered.
 */
const SummaryLookupSchema = z.object({
  title: z.string(),
  redirects: z
    .array(
      z.object({
        from: z.string().min(1),
        to: z.string().exactOptional(),
        tofragment: z.string().exactOptional(),
      }),
    )
    .exactOptional(),
  tocdata: z
    .object({
      sections: z
        .array(
          z.object({
            line: z.string().exactOptional(),
            index: z.string().exactOptional(),
            anchor: z.string().exactOptional(),
          }),
        )
        .exactOptional(),
    })
    .exactOptional(),
});

/**
 * The optional TOC lookup's whole `prop=tocdata` response, parsed rather than cast: an error
 * envelope, or a `parse` carrying the {@link SummaryLookupSchema} fields, whose `title` only the
 * summary requires. A body of any other shape is an unavailable lookup, never a failed read.
 */
const ArticleTocLookupSchema = z.object({
  error: z.object({ code: z.string().optional(), info: z.string().optional() }).optional(),
  parse: SummaryLookupSchema.extend({ title: z.string().exactOptional() }).optional(),
});

/**
 * The deep-paging window CirrusSearch enforces on `sroffset`. At or past it the API refuses the
 * request outright (`cirrussearch-offset-too-large`); below it, a page that would cross the window
 * is silently cut at the 10,000th result instead. Matches beyond it have no continuation — a
 * narrower query is the only way to reach them.
 */
export const SEARCH_RESULT_WINDOW = 10_000;

/** {@link SEARCH_RESULT_WINDOW} written the way every user-facing message spells it. */
const SEARCH_RESULT_WINDOW_LABEL = SEARCH_RESULT_WINDOW.toLocaleString('en-US');

/**
 * Short budget for a best-effort read beside a primary answer that is already in hand: the whole of
 * a search page's description lookup — every chunk, queue wait included, no retries — and the one
 * attempt of each other side lookup. A stalled lookup must not hold back an answer that is ready.
 */
const PAGE_META_TIMEOUT_MS = 5_000;

/**
 * Pageids one `prop=description|pageprops` request takes from an anonymous caller: `action=paraminfo`
 * reports `pageids` limit 50, and its `highlimit` of 500 requires `apihighlimits`.
 */
const PAGE_META_CHUNK_SIZE = 50;

/**
 * Description lookups in flight at once across every call this process serves. A module-level
 * queue rather than a per-call pool: one hosted process answers many callers at a time.
 */
const pageMetaPacer = createPacer({ name: 'wikipedia-page-meta', maxConcurrent: 4 });

/** A result's short description and Wikidata QID, each present only when upstream has one. */
type PageMeta = { description?: string; wikibase_item?: string };

/**
 * Index `prop=description|pageprops` entries by pageid.
 *
 * An empty `description` is how upstream reports a short description explicitly set to "none"
 * (`List of Python software`), so it maps to an absent field rather than an empty one.
 */
function pageMetaById(pages: ActionPageMetaRaw[] | undefined): Map<number, PageMeta> {
  const byId = new Map<number, PageMeta>();
  for (const page of pages ?? []) {
    if (page.pageid === undefined) continue;
    const qid = page.pageprops?.wikibase_item;
    byId.set(page.pageid, {
      ...(page.description && { description: page.description }),
      ...(qid && { wikibase_item: qid }),
    });
  }
  return byId;
}

function assertStructuralLanguage(language: string): void {
  if (isMalformedLanguage(language)) {
    throw validationError(
      `Invalid language code "${language}". Use a BCP 47 language code such as "fr", "de", or "ja".`,
      { recovery: { hint: 'Use a valid BCP 47 language code such as "fr", "de", or "ja".' } },
    );
  }
}

function unknownEditionError(language: string): McpError {
  return validationError(
    `Language edition "${language}" does not exist on Wikipedia. Use a valid Wikipedia language code such as "fr", "de", or "ja".`,
    {
      language,
      recovery: {
        hint: 'Use a Wikipedia language code that has an active edition, such as "fr", "de", or "ja".',
      },
    },
  );
}

/** The miss every read path reports the same way, whichever endpoint discovered it. */
function articleNotFoundError(title: string, language: string): McpError {
  return notFound(
    `No Wikipedia article found for "${title}" in language "${language}". Use wikipedia_search_articles to find the correct title.`,
    {
      title,
      language,
      recovery: { hint: 'Use wikipedia_search_articles to find the correct article title.' },
    },
  );
}

/**
 * A title that can name no page. Carries the `invalid_title` reason the five title-taking read
 * tools declare, so a refusal raised here reaches the client with the same typed contract as the
 * handler-edge guard, instead of an untyped upstream message or a claim that the article exists.
 * `detail` says why: the API's own `invalidreason` or `info`, {@link NO_PAGE_NAMESPACE_DETAIL}, which
 * reads the same on every read path, or {@link INTERWIKI_DETAIL} on the `action=query` paths — a
 * parse refuses an interwiki title through `invalidtitle` and its `info`.
 */
function invalidTitleError(title: string, detail?: string): McpError {
  return validationError(
    `"${title}" is not a valid Wikipedia page name.${detail ? ` ${detail}` : ''}`,
    { title, reason: 'invalid_title' },
  );
}

/**
 * Why a Special: or Media: title names no page — `action=parse`'s `pagecannotexist` and an
 * `action=query` page entry marked `special` alike. The namespace names are localized
 * (`Spezial:`, `特別:`), which is why the refusal keys on those upstream signals, not on a prefix.
 */
const NO_PAGE_NAMESPACE_DETAIL =
  "Special: and Media: titles, in any edition's spelling, name no page; a file's description page is in the File: namespace.";

/** Why an interwiki-prefixed title (`wikt:cat`, `fr:Chat`) names no page on this edition. */
const INTERWIKI_DETAIL =
  "It begins with an interwiki prefix, which links to another wiki. For another Wikipedia edition, pass the title without the prefix and the edition's code as language.";

/**
 * The first page entry of an `action=query` answer for one title, after refusing a title that can
 * name no page with {@link invalidTitleError}; `undefined` when the answer carries no entry.
 *
 * Read in the order that keeps each answer true: an interwiki title arrives under
 * `query.interwiki` with no page entry at all; an unnameable title as `invalid` with no `missing`
 * key; and a Special: or Media: title as `special`, beside `missing` when that special page or file
 * does not exist, so `special` is read before the caller tests `missing`. An ordinary entry,
 * present or missing, is returned for the caller to read.
 */
function nameablePageEntry<P extends UnnameablePageRaw>(
  title: string,
  query:
    | {
        interwiki?: readonly ActionInterwikiRaw[];
        pages?: Readonly<Record<string, P>> | readonly P[];
      }
    | undefined,
): P | undefined {
  if (query?.interwiki?.length) throw invalidTitleError(title, INTERWIKI_DETAIL);
  const page = query?.pages && Object.values(query.pages)[0];
  if (page?.invalid) throw invalidTitleError(title, page.invalidreason);
  if (page?.special) throw invalidTitleError(title, NO_PAGE_NAMESPACE_DETAIL);
  return page;
}

/** An `offset` at or past {@link SEARCH_RESULT_WINDOW}, where no continuation exists. */
function searchWindowError(offset: number): McpError {
  return validationError(
    `Offset ${offset} is at or past Wikipedia's ${SEARCH_RESULT_WINDOW_LABEL}-result search window, which has no continuation. Narrow the query instead of paging further.`,
    {
      offset,
      reason: 'offset_too_large',
      recovery: {
        hint: `Narrow the query with more specific terms — results past ${SEARCH_RESULT_WINDOW_LABEL} are not reachable by paging.`,
      },
    },
  );
}

const REGEX_QUERY_HINT =
  'Correct or simplify the regex, or remove the insource:/…/ or intitle:/…/ operator and try again.';
const TOO_LONG_QUERY_HINT = 'Shorten the query to 300 characters or fewer.';
const TOO_COMPLEX_QUERY_HINT = 'Simplify the query or reduce wildcard characters and try again.';

/**
 * CirrusSearch caller-input refusals that map to `invalid_query` (`ValidationError`, non-retryable),
 * paired with their code-specific recovery hint.
 */
const INVALID_QUERY_HINTS: ReadonlyMap<string, string> = new Map([
  ['cirrussearch-regex-syntax-error', REGEX_QUERY_HINT],
  ['cirrussearch-regex-too-complex-error', REGEX_QUERY_HINT],
  ['cirrussearch-query-too-long', TOO_LONG_QUERY_HINT],
  ['cirrussearch-query-too-long-with-exemptions', TOO_LONG_QUERY_HINT],
  ['cirrussearch-query-too-complex-error', TOO_COMPLEX_QUERY_HINT],
]);

/**
 * Translate the Action API's top-level `error` envelope into this server's typed failures.
 *
 * `title` is passed by the page-addressed endpoints, whose `missingtitle`, `invalidtitle`, and
 * `pagecannotexist` codes map onto declared tool contracts — the last is `action=parse`'s answer
 * for a Special: or Media: title, on every edition. CirrusSearch caller-input refusals in
 * {@link INVALID_QUERY_HINTS} (regex syntax/complexity, over-long queries, overly complex queries)
 * map to `invalid_query`; other codes surface as service failures carrying the API's `info` text.
 * The {@link TRANSIENT_ENVELOPE_CODES} never reach here unless their retries ran out —
 * {@link transientEnvelopeError} throws them inside the retry.
 */
function actionApiError(error: ActionApiErrorRaw, language: string, title?: string): McpError {
  const code = error.code ?? '';
  const queryHint = INVALID_QUERY_HINTS.get(code);
  if (queryHint) {
    return validationError(`Wikipedia API error (${code}): ${error.info ?? code}`, {
      reason: 'invalid_query',
      upstreamCode: code,
      recovery: { hint: queryHint },
    });
  }
  if (title !== undefined) {
    if (code === 'missingtitle') return articleNotFoundError(title, language);
    if (code === 'invalidtitle') return invalidTitleError(title, error.info);
    if (code === 'pagecannotexist') return invalidTitleError(title, NO_PAGE_NAMESPACE_DETAIL);
  }
  return serviceUnavailable(`Wikipedia API error: ${error.info ?? code}`);
}

/**
 * Action API codes for a pinned `oldid` that will never be readable again: `nosuchrevid` for a
 * revision that does not exist (its page was deleted, or it never did) and `permissiondenied` for
 * one whose text was hidden by revision deletion.
 */
const REVISION_GONE_CODES: ReadonlySet<string> = new Set(['nosuchrevid', 'permissiondenied']);

const PINNED_REVISION_RETRY_HINT =
  'Retry the same cursor if the failure was transient; if the pinned revision no longer exists or is hidden, omit cursor to start over at the current revision.';

/**
 * The `revision_unavailable` failure for an error envelope answering a continuation's pinned
 * `oldid`, with the envelope's code as `upstreamCode`. A gone or hidden revision carries its own
 * recovery, since retrying the cursor cannot succeed; any other envelope keeps the cursor-specific
 * retry hint so cursor-only calls never inherit the combined `cursor` + `revision_id` contract copy.
 */
function pinnedRevisionError(
  cursorKind: 'table' | 'references',
  revisionId: number,
  error: ActionApiErrorRaw,
): McpError {
  const upstreamCode = error.code;
  if (upstreamCode && REVISION_GONE_CODES.has(upstreamCode)) {
    return serviceUnavailable(
      `The ${cursorKind} cursor is pinned to revision ${revisionId}, which no longer exists or is hidden (${upstreamCode}).`,
      {
        reason: 'revision_unavailable',
        revisionId,
        upstreamCode,
        recovery: {
          hint: 'Omit cursor to start over at the current revision; retrying this cursor cannot succeed.',
        },
      },
    );
  }
  return serviceUnavailable(
    `The pinned ${cursorKind} revision ${revisionId} could not be read${upstreamCode ? ` (${upstreamCode})` : ''}.`,
    {
      reason: 'revision_unavailable',
      revisionId,
      ...(upstreamCode && { upstreamCode }),
      recovery: { hint: PINNED_REVISION_RETRY_HINT },
    },
  );
}

const EXPLICIT_REVISION_RETRY_HINT =
  'Retry the same request if the failure was transient; if the revision no longer exists or is hidden, omit revision_id to read the current revision or pick another from wikipedia_get_revisions.';

const EXPLICIT_REVISION_WITH_CURSOR_RETRY_HINT =
  'Retry the same request if the failure was transient; if the revision no longer exists or is hidden, omit both cursor and revision_id to read the current revision, or omit cursor and pick another revision_id from wikipedia_get_revisions.';

/**
 * The `revision_unavailable` failure for an explicit caller-supplied `revision_id` (not a
 * cursor-only continuation). Gone or hidden revisions are marked `retryable: false` with recovery
 * naming `revision_id` (and `cursor` when both were supplied); transient or other upstream errors
 * keep matching retry guidance so explicit `revision_id` calls never inherit cursor-only wording.
 */
function explicitRevisionError(
  revisionId: number,
  error: ActionApiErrorRaw,
  hasCursor = false,
): McpError {
  const upstreamCode = error.code;
  if (upstreamCode && REVISION_GONE_CODES.has(upstreamCode)) {
    return serviceUnavailable(
      `Revision ${revisionId} does not exist or is hidden (${upstreamCode}).`,
      {
        reason: 'revision_unavailable',
        retryable: false,
        revisionId,
        upstreamCode,
        recovery: {
          hint: hasCursor
            ? 'Omit both cursor and revision_id to read the current revision, or omit cursor and pick an available revision_id from wikipedia_get_revisions.'
            : 'Omit revision_id to read the current revision, or pick an available revision from wikipedia_get_revisions.',
        },
      },
    );
  }
  return serviceUnavailable(
    `Revision ${revisionId} could not be read${upstreamCode ? ` (${upstreamCode})` : ''}.`,
    {
      reason: 'revision_unavailable',
      retryable: true,
      revisionId,
      ...(upstreamCode && { upstreamCode }),
      recovery: {
        hint: hasCursor ? EXPLICIT_REVISION_WITH_CURSOR_RETRY_HINT : EXPLICIT_REVISION_RETRY_HINT,
      },
    },
  );
}

/**
 * The `revision_unavailable` failure when an explicit `revision_id` parse response omits the
 * expected `revid` or payload, with explicit `revision_id` recovery guidance.
 */
function explicitRevisionUnverifiedError(revisionId: number, hasCursor = false): McpError {
  return serviceUnavailable(
    `The response did not contain the requested revision ${revisionId}. Retry the same request.`,
    {
      reason: 'revision_unavailable',
      retryable: true,
      revisionId,
      recovery: {
        hint: hasCursor ? EXPLICIT_REVISION_WITH_CURSOR_RETRY_HINT : EXPLICIT_REVISION_RETRY_HINT,
      },
    },
  );
}

/**
 * Action API error codes for a condition that clears on its own, which the API reports inside an
 * HTTP 200 body rather than as a 429 or 503. `ratelimited` and `readonly` are MediaWiki core's codes;
 * the two CirrusSearch codes are its search pool counter's queue being full — the regex variant is
 * the same refusal for a query using `insource:/…/`. `cirrussearch-backend-error` stays out: it also
 * covers backend failures a retry does not clear.
 */
const TRANSIENT_ENVELOPE_CODES: ReadonlySet<string> = new Set([
  'ratelimited',
  'readonly',
  'cirrussearch-too-busy-error',
  'cirrussearch-regex-too-busy-error',
]);

/**
 * The retryable failure for a parsed body carrying a {@link TRANSIENT_ENVELOPE_CODES} envelope, or
 * `undefined` for every other body — including every other envelope, which each call site maps
 * after the retry returns. The message is the one {@link actionApiError} gives the same envelope,
 * and a `Retry-After` header on the 200 response rides as `data.retryAfter`, the field `withRetry`
 * reads its wait from.
 */
function transientEnvelopeError(body: unknown, response: Response): McpError | undefined {
  const error = (body as { error?: ActionApiErrorRaw } | null)?.error;
  if (!error?.code || !TRANSIENT_ENVELOPE_CODES.has(error.code)) return;
  const retryAfter = response.headers.get('retry-after');
  return serviceUnavailable(`Wikipedia API error: ${error.info ?? error.code}`, {
    ...(retryAfter !== null && { retryAfter }),
  });
}

/**
 * Wall-clock budget for one request's whole retry ladder — every attempt, backoff, and honored
 * `Retry-After`. Without it the default ladder runs four 15 s attempts past a client's 60 s request
 * timeout, and three honored `Retry-After` waits of up to 30 s each reach 90 s, so the caller would
 * see a transport timeout instead of this server's classified error.
 */
const REQUEST_DEADLINE_MS = 30_000;

/**
 * Per-attempt timeout for a references read, which parses the whole page on every call. A cold parse
 * of a large article runs past the default 15 s (Barack Obama at an unparsed revision took 13.9 s),
 * so the one attempt that can finish gets most of {@link REQUEST_DEADLINE_MS}; the deadline still
 * bounds the attempt and any retry together.
 */
const REFERENCES_PARSE_TIMEOUT_MS = 25_000;

/**
 * Build an {@link EditionIndex} from an `action=sitematrix` response.
 *
 * Pure and exported for unit testing. Closed editions are kept: a closed wiki is read-only, not
 * gone — `aa.wikipedia.org` still answers, and dropping them would newly reject codes that work.
 * Subdomains are indexed first so a language code can never displace a real subdomain's host, and
 * legacy codes last, so neither can be displaced by one.
 */
export function parseSiteMatrix(raw: SiteMatrixRaw): EditionIndex {
  const editions: Array<{ subdomain: string; code: string | undefined; origin: string }> = [];

  for (const [key, value] of Object.entries(raw.sitematrix ?? {})) {
    // Languages live under numeric-string keys; `count` (a number) is a sibling of them.
    if (!/^\d+$/.test(key) || typeof value !== 'object' || value === null) continue;
    const language = value as SiteMatrixLanguage;
    const wiki = language.site?.find((site) => site.code === 'wiki');
    if (!wiki?.url) continue;
    try {
      const { origin, hostname } = new URL(wiki.url);
      const subdomain = hostname.split('.')[0];
      if (subdomain) editions.push({ subdomain, code: language.code, origin });
    } catch {
      // A malformed url for one language must not discard the rest of the matrix.
    }
  }

  const hosts: Record<string, string> = {};
  for (const { subdomain, origin } of editions) hosts[subdomain.toLowerCase()] = origin;
  for (const { code, origin } of editions) if (code) hosts[code.toLowerCase()] ??= origin;

  if (Object.keys(hosts).length === 0) {
    throw serviceUnavailable('Wikipedia sitematrix response listed no language editions.');
  }
  return { hosts: withLegacyCodes(hosts), fetchedAt: new Date().toISOString() };
}

/**
 * Resolve the base URL for MediaWiki API calls from the offline fallback set.
 *
 * With a single-instance override configured (`WIKIPEDIA_BASE_URL`), every call routes at that
 * fixed host and the per-call `language` no longer varies it — the mode for a private mirror or an
 * alternate MediaWiki instance, which may host any editions, so no Wikipedia-specific checks run.
 *
 * Without an override this composes `https://<language>.wikipedia.org` after checking the code's
 * BCP 47 structure and its membership in {@link FALLBACK_EDITION_SUBDOMAINS}. It is the degraded
 * path only — {@link WikipediaService.resolveBaseUrl} consults the live sitematrix index first and
 * falls back here when that index cannot be built.
 *
 * Exported for unit testing. A pure utility — it cannot call `ctx.fail`, so tool handlers
 * pre-validate (structural check, plus `WikipediaService.isUnknownEdition` in compose mode) via
 * `ctx.fail('invalid_language', ...)` to satisfy the typed contract; the throws here are the
 * defence-in-depth fallback for direct service callers.
 */
export function buildBaseUrl(language: string, baseUrlOverride?: string): string {
  // Single-instance override: fixed host, language is not used to construct it.
  if (baseUrlOverride) {
    return baseUrlOverride.replace(/\/+$/, '');
  }
  assertStructuralLanguage(language);
  const host = FALLBACK_EDITION_HOSTS.get(language.toLowerCase());
  // Without this check a nonexistent subdomain burns the whole retry ladder and leaks the URL.
  if (!host) throw unknownEditionError(language);
  return host;
}

/** Escapes `encodeURIComponent` writes that MediaWiki's `wfUrlencode` leaves literal in a title. */
const LITERAL_IN_TITLE_PATH = /%(?:3B|40|24|2C|2F|3A)/g;

/**
 * The canonical URL of the article `title` on the edition served from `origin`, encoded the way
 * MediaWiki encodes its own `fullurl`: spaces become underscores, `wfUrlencode` percent-encodes the
 * rest but leaves `; @ $ ! * ( ) , / ~ :` literal, and `'` is escaped. The result is byte-identical to
 * the `fullurl` `prop=info&inprop=url` reports for the same title — `AC/DC` stays
 * `/wiki/AC/DC` and `C++` becomes `/wiki/C%2B%2B` — so a section read cites the same URL a full read
 * does.
 *
 * `title` must be the title MediaWiki resolved (`parse.title`), not the caller's input: a redirect
 * alias or a lowercase first letter names a different URL than the article's own.
 */
export function articleUrl(origin: string, title: string): string {
  const path = encodeURIComponent(title.replaceAll(' ', '_'))
    .replaceAll("'", '%27')
    .replace(LITERAL_IN_TITLE_PATH, decodeURIComponent);
  return `${origin}/wiki/${path}`;
}

/**
 * Extract the Wikipedia edition subdomain (the first host label) from an article URL — the value a
 * caller passes as `language` to other tools. Returns `undefined` for a URL that cannot be parsed,
 * so a single malformed langlink degrades to an omitted field rather than a guessed code.
 */
function editionCodeFromUrl(url: string): string | undefined {
  try {
    return new URL(url).hostname.split('.')[0] || undefined;
  } catch {
    return;
  }
}

// ---------------------------------------------------------------------------
// WikipediaService
// ---------------------------------------------------------------------------

/**
 * The context every service method takes: the canonical {@link RequestContext} the logger and
 * storage layer read, plus the live `AbortSignal` a handler context carries.
 *
 * `RequestContext` is closed and declares no `signal` — it is the serializable projection, and the
 * network helpers strip non-serializable fields from the context they are handed. Cancellation has
 * to be wired through `fetchWithTimeout`'s own `signal` option instead, so the type names the field
 * rather than casting to reach it. A caller holding only a plain `RequestContext` still satisfies
 * this: the request simply runs to its timeout with nothing to cancel it early.
 */
type ServiceContext = RequestContext & { signal?: AbortSignal };

/** Whether `err` represents a caller abort or framework request cancellation. */
function isCancellationError(err: unknown): boolean {
  return (
    (err instanceof Error && err.name === 'AbortError') ||
    (err instanceof McpError && err.code === JsonRpcErrorCode.RequestCancelled)
  );
}

/** Validated FlaggedRevs metadata extracted from a `prop=flagged` page entry. */
type FlaggedMeta = { stableRevid: number; pendingSince: string };

const FlaggedPropSchema = z.object({
  stable_revid: z.number().int().positive().refine(Number.isSafeInteger),
  pending_since: z.string().refine((value) => value.trim().length > 0),
});

/**
 * Parse `page.flagged` leniently and independently of sibling props so a malformed `flagged`
 * payload never degrades `disambiguation`, `lastModified`, or `fullurl`.
 */
function parseFlaggedMeta(raw: unknown): FlaggedMeta | undefined {
  if (raw === undefined) return undefined;
  const parsed = FlaggedPropSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  return {
    stableRevid: parsed.data.stable_revid,
    pendingSince: parsed.data.pending_since,
  };
}

/** Parse category identity separately so malformed namespace data cannot hide other metadata. */
const categoryFields = {
  ns: z.unknown().optional(),
  pageid: z.unknown().optional(),
  title: z.unknown().optional(),
};
const CategoryPage = z.object({
  ns: z.literal(14),
  pageid: z.number().int().positive(),
  title: z.string(),
});

/** The title query and the parse may follow different redirects if a page moves between requests. */
function categoryName(
  page: z.infer<typeof CategoryPage> | undefined,
  parse: ActionParseTextRaw['parse'],
): { categoryName?: string } {
  if (!page || page.pageid !== parse?.pageid || page.title !== parse.title) return {};
  const colon = page.title.indexOf(':');
  const name = page.title.slice(colon + 1);
  return colon > 0 && name.trim() ? { categoryName: name } : {};
}

/**
 * The section read's `prop=pageprops|flagged&ppprop=disambiguation` response, parsed rather than
 * cast: a body of any other shape is an unavailable lookup, never an unflagged page. `flagged` is
 * typed `unknown` here and parsed independently via {@link parseFlaggedMeta} so a malformed
 * `flagged` payload cannot degrade `disambiguation`.
 */
const PagePropsLookupSchema = z.object({
  error: z.object({ code: z.string().optional(), info: z.string().optional() }).optional(),
  query: z
    .object({
      pages: z.array(
        z.object({
          ...categoryFields,
          missing: z.boolean().optional(),
          invalid: z.boolean().optional(),
          pageprops: z.record(z.string(), z.unknown()).optional(),
          flagged: z.unknown().optional(),
        }),
      ),
    })
    .optional(),
});

/** A missing properties object does not establish that a page is unflagged. */
const RevisionPropsLookupSchema = z.object({
  error: z.never().optional(),
  parse: z.object({
    revid: z.number().int().positive(),
    properties: z.object({ disambiguation: z.string().optional() }),
  }),
});

/**
 * Pinned `revids` metadata response for current full reads (`prop=revisions|info|flagged`), parsed
 * rather than cast so a missing, malformed, or mismatched body degrades cleanly without fabricating
 * a timestamp or URL. `flagged` stays `unknown` here and is parsed independently via
 * {@link parseFlaggedMeta} so a malformed `flagged` value never degrades `lastModified` or `url`.
 */
const RevisionMetaLookupSchema = z.object({
  error: z.object({ code: z.string().optional(), info: z.string().optional() }).optional(),
  query: z
    .object({
      pages: z
        .array(
          z.object({
            ...categoryFields,
            missing: z.boolean().optional(),
            invalid: z.boolean().optional(),
            fullurl: z.string().optional(),
            revisions: z
              .array(
                z.object({
                  revid: z.number().int().positive().optional(),
                  timestamp: z.string().optional(),
                }),
              )
              .optional(),
            flagged: z.unknown().optional(),
          }),
        )
        .optional(),
    })
    .optional(),
});

/**
 * Standalone `prop=flagged` query response for current `getSections` and page-1 `getReferences`
 * reads. Non-FlaggedRevs editions return a `warnings` block with no `flagged` key, which parses
 * cleanly and yields `undefined`.
 */
const FlaggedLookupSchema = z.object({
  error: z.object({ code: z.string().optional(), info: z.string().optional() }).optional(),
  query: z
    .object({
      pages: z.array(
        z.object({
          missing: z.boolean().optional(),
          invalid: z.boolean().optional(),
          flagged: z.unknown().optional(),
        }),
      ),
    })
    .optional(),
});

/**
 * Notice emitted when a read fell back to MediaWiki's `nearmatch` spelling matcher after the
 * requested title missed. Names both the requested and matched titles; every title-taking tool
 * renders `notice` through `quotedNotice` so Markdown-active characters round-trip cleanly.
 */
export function matchedTitleNotice(requestedTitle: string, matchedTitle: string): string {
  return `No exact title matched "${requestedTitle}"; resolved to "${matchedTitle}" via Wikipedia's near-match title lookup.`;
}

/** Whether an `action=query` page entry marks a missing page (`true` in formatversion 2, `""` in v1). */
function isPageMissing(page: { missing?: boolean | string } | undefined): boolean {
  return page?.missing !== undefined && page.missing !== false;
}

/** Collect every non-empty normalized or converted spelling already tried by an `action=query`. */
function triedQueryTitles(query?: {
  normalized?: Array<{ to?: string }>;
  converted?: Array<{ to?: string }>;
}): string[] {
  const tried: string[] = [];
  for (const entry of query?.converted ?? []) if (entry.to) tried.push(entry.to);
  for (const entry of query?.normalized ?? []) if (entry.to) tried.push(entry.to);
  return tried;
}

/**
 * The Action API `list=search&srwhat=nearmatch` response, parsed rather than cast so a malformed
 * payload degrades cleanly to `not_found`.
 */
const NearMatchSchema = z.object({
  error: z.object({ code: z.string().optional(), info: z.string().optional() }).optional(),
  query: z
    .object({
      search: z.array(z.object({ title: z.string().min(1) })),
    })
    .optional(),
});

/**
 * The summary pre-check's `action=query&titles=…` response: the flags {@link nameablePageEntry}
 * reads, parsed rather than cast, so a body of any other shape leaves the title to REST.
 */
const TitleCheckSchema = z.object({
  query: z.object({
    interwiki: z
      .array(z.object({ title: z.string().exactOptional(), iw: z.string().exactOptional() }))
      .exactOptional(),
    pages: z
      .array(
        z.object({
          invalid: z.boolean().exactOptional(),
          invalidreason: z.string().exactOptional(),
          special: z.boolean().exactOptional(),
        }),
      )
      .exactOptional(),
  }),
});

/**
 * A script variant an edition's language converter accepts (`zh-cn`, `sr-el`), spelled as that
 * edition's own variant list spells it. Only {@link WikipediaService.resolveVariant} produces one,
 * so a read method is never handed a code upstream has not listed: MediaWiki answers an unknown
 * variant, or any variant on an edition without a converter, with the stored text and no warning.
 *
 * Upstream converts the text under a variant — extracts, section and table HTML, headings and table
 * of contents lines, footnotes, the summary's description — and leaves every identifier as stored:
 * the title (only `displaytitle` converts, and nothing reads it), URL, revision, section indices
 * and anchors, categories, and footnote ids. Table and references cursors therefore carry no
 * variant, and a cursor minted under one redeems under any.
 */
export type ScriptVariant = string & { readonly __brand: 'ScriptVariant' };

/**
 * What {@link WikipediaService.resolveVariant} found: the variant to send (none when the caller
 * named none), or every code the edition accepts — none at all on an edition without a converter.
 */
export type VariantResolution =
  { ok: true; variant?: ScriptVariant } | { ok: false; variants: readonly string[] };

/**
 * How long an edition's variant list is trusted, in seconds, counted from its fetch. The list comes
 * from MediaWiki's converter configuration and changes with it, never with page content.
 */
const VARIANTS_TTL_SECONDS = 86_400;

/**
 * The storage key of the variant list for the edition served from `base`. Hex keeps every base URL
 * — a single-instance override's port and path included — inside the storage key alphabet.
 */
function variantsStorageKey(base: string): string {
  const hex = Array.from(new TextEncoder().encode(base), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  return `wikipedia/variants/${hex}`;
}

/** A persisted variant list and the epoch ms it was fetched at. */
const StoredVariantsSchema = z.object({ variants: z.array(z.string()), fetchedAt: z.number() });

/**
 * The `meta=siteinfo&siprop=general` field the variant lookup reads. `general.variants` is absent on
 * an edition without a converter; an error envelope or a body without `general` is no answer.
 */
const SiteVariantsSchema = z.object({
  query: z.object({
    general: z.object({
      variants: z.array(z.object({ code: z.string().min(1) })).exactOptional(),
    }),
  }),
});

/**
 * Await shared `work` for one caller, rejecting with `signal`'s reason once it aborts. The work runs
 * on for everyone else: one caller leaving neither cancels it nor fails it for the others.
 */
async function awaitUnlessAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return await work;
  const cancelled = Promise.withResolvers<never>();
  const onAbort = () => cancelled.reject(signal.reason);
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([work, cancelled.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

export class WikipediaService {
  /** Process-local index cache, so a warm process never re-reads storage per call. */
  private indexMemo?: { index: EditionIndex; expiresAt: number };

  /** Shared in-flight build, so concurrent calls issue one sitematrix fetch between them. */
  private indexInFlight: Promise<EditionIndex | undefined> | undefined;

  /** Epoch ms until which a failed build suppresses further attempts. */
  private indexRetryAfter = 0;

  /** Process-local variant lists by edition base URL, each trusted until its `expiresAt`. */
  private readonly variantsMemo = new Map<
    string,
    { variants: readonly string[]; expiresAt: number }
  >();

  /** Shared in-flight variant lookups by edition base URL: concurrent calls send one between them. */
  private readonly variantsInFlight = new Map<string, Promise<readonly string[]>>();

  /**
   * Last `#102` script-converted spelling tried for a `parse` response object that still came back
   * `missingtitle`, keyed by the returned body so callers can pass it to {@link nearMatchTitle}
   * without altering {@link actionGet}'s call signature.
   */
  private readonly convertedParseTitles = new WeakMap<object, string>();

  constructor(
    _config: AppConfig,
    private readonly storage: StorageService,
    private readonly userAgent: string,
    /**
     * Optional single-instance base-URL override (`WIKIPEDIA_BASE_URL`). When set, every request
     * routes at this fixed host and the per-call `language` no longer varies it.
     */
    readonly baseUrl?: string,
  ) {}

  /** Shared fetch headers for all requests. */
  private headers(): Record<string, string> {
    return {
      'User-Agent': this.userAgent,
      Accept: 'application/json',
    };
  }

  /**
   * Fetch, JSON-parse, and retry one MediaWiki endpoint, the whole ladder bounded by `deadlineMs`,
   * {@link REQUEST_DEADLINE_MS} unless the caller sets a tighter one.
   *
   * MediaWiki serves an HTML error page under rate limiting and maintenance, so a 2xx body that is
   * not a JSON object — that page, an XML body, a `null`, anything else — is a retryable
   * `serviceUnavailable` with one fixed message carrying none of the body; a parse error rides as
   * its `cause`, for the logs. Every endpoint this server reads answers with an object.
   * The Action API reports its own transient refusals inside an HTTP 200 body, so those are thrown
   * here, inside the retry, and every caller gets the same backoff a 503 gets; every other body is
   * returned, `error` envelope and all, for the caller to map. The caller's signal ends a backoff
   * as well as a request in flight. `headers` join the shared ones on every attempt.
   */
  private async apiGet<T>(
    url: string,
    operation: string,
    apiLabel: string,
    ctx: ServiceContext,
    options: {
      expectedStatuses?: number[];
      timeoutMs?: number;
      maxRetries?: number;
      deadlineMs?: number;
      headers?: Record<string, string>;
    } = {},
  ): Promise<T> {
    const timeoutMs = options.timeoutMs ?? 15_000;
    return await withRetry(
      async ({ signal, remainingMs }) => {
        const response = await fetchWithTimeout(url, Math.min(timeoutMs, remainingMs), ctx, {
          headers: { ...this.headers(), ...options.headers },
          ...(options.expectedStatuses && { expectedStatuses: options.expectedStatuses }),
          signal,
        });
        const text = await response.text();
        const unusable = (options?: { cause: unknown }) =>
          serviceUnavailable(
            `Wikipedia ${apiLabel} returned a response that is not a JSON object — likely rate-limited or under maintenance.`,
            undefined,
            options,
          );
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch (err) {
          throw unusable({ cause: err });
        }
        if (typeof body !== 'object' || body === null || Array.isArray(body)) throw unusable();
        const transient = transientEnvelopeError(body, response);
        if (transient) throw transient;
        return body as T;
      },
      {
        operation,
        context: ctx,
        baseDelayMs: 1000,
        deadlineMs: options.deadlineMs ?? REQUEST_DEADLINE_MS,
        ...(ctx.signal && { signal: ctx.signal }),
        ...(options.maxRetries !== undefined && { maxRetries: options.maxRetries }),
      },
    );
  }

  /**
   * GET from the REST API (`/api/rest_v1/`).
   *
   * `expectedStatuses` lists statuses the caller treats as an outcome rather than a failure — a
   * listed status logs at `debug` instead of `error` while the thrown, status-mapped `McpError`
   * is unchanged. `getSummary` passes `[404]` because it remaps a miss to a friendly `notFound`.
   * `headers` join the shared request headers — REST takes a script variant as `Accept-Language`.
   */
  async restGet<T>(
    language: string,
    path: string,
    ctx: ServiceContext,
    options: { expectedStatuses?: number[]; headers?: Record<string, string> } = {},
  ): Promise<T> {
    const base = await this.resolveBaseUrl(language, ctx);
    return await this.apiGet<T>(
      `${base}/api/rest_v1${path}`,
      'WikipediaService.restGet',
      'REST API',
      ctx,
      options,
    );
  }

  /**
   * MediaWiki converts query titles before following redirects. Parse has no equivalent flag:
   * only on missingtitle, ask for the stored spelling without following redirects, then parse
   * that spelling once so a converted alias still appears in the redirect chain. All three
   * requests share the original deadline, including a best-effort TOC's shorter budget.
   */
  async actionGet<T>(
    language: string,
    params: Record<string, string>,
    ctx: ServiceContext,
    options: {
      timeoutMs?: number;
      maxRetries?: number;
      deadlineMs?: number;
      skipTitleConversion?: boolean;
    } = {},
  ): Promise<T> {
    const base = await this.resolveBaseUrl(language, ctx);
    const startedAt = Date.now();
    const get = <R>(
      fields: Record<string, string>,
      settings: { timeoutMs?: number; maxRetries?: number; deadlineMs?: number } = options,
    ) => {
      const qs = new URLSearchParams({ format: 'json', formatversion: '2', ...fields });
      if (fields.action === 'query' && fields.titles !== undefined) qs.set('converttitles', 'true');
      return this.apiGet<R>(
        `${base}/w/api.php?${qs}`,
        'WikipediaService.actionGet',
        'Action API',
        ctx,
        settings,
      );
    };
    const body = await get<T & { error?: ActionApiErrorRaw }>(params);
    // A custom host may convert titles even when the caller passes language=en.
    if (
      options.skipTitleConversion ||
      params.action !== 'parse' ||
      !params.page ||
      params.oldid !== undefined ||
      body.error?.code !== 'missingtitle' ||
      base === ENGLISH_WIKIPEDIA
    ) {
      return body;
    }

    const budgetMs =
      options.deadlineMs ??
      (options.maxRetries === 0 && options.timeoutMs ? options.timeoutMs : REQUEST_DEADLINE_MS);
    const remainingMs = () => {
      ctx.signal?.throwIfAborted();
      const left = startedAt + budgetMs - Date.now();
      if (left <= 0) throw timeout('Wikipedia title conversion exceeded the parse deadline.');
      return left;
    };
    const unavailable = 'Wikipedia could not resolve the title spelling. Retry the request.';
    // A transport 404 names the endpoint. Only MediaWiki can establish a missing page.
    const conversionFailure = (cause: unknown): never => {
      if (cause instanceof McpError && cause.code === JsonRpcErrorCode.NotFound) {
        throw serviceUnavailable(unavailable, undefined, { cause });
      }
      throw cause;
    };
    const lookup = await get<ActionTitleResolveRaw>(
      { action: 'query', titles: params.page },
      { timeoutMs: PAGE_META_TIMEOUT_MS, maxRetries: 0, deadlineMs: remainingMs() },
    ).catch(conversionFailure);
    if (lookup.error) throw actionApiError(lookup.error, language, params.page);
    const spelling = lookup.query?.converted?.[0]?.to;
    if (typeof spelling !== 'string' || !spelling) {
      const page = nameablePageEntry(params.page, lookup.query);
      if (page && (page.missing === true || typeof page.pageid === 'number')) return body;
      throw serviceUnavailable(unavailable);
    }
    if (spelling === params.page) return body;
    const retried = await get<T>(
      { ...params, page: spelling },
      { ...options, deadlineMs: remainingMs() },
    ).catch(conversionFailure);
    if (typeof retried === 'object' && retried !== null) {
      this.convertedParseTitles.set(retried, spelling);
    }
    return retried;
  }

  // ---------------------------------------------------------------------------
  // Edition registry
  // ---------------------------------------------------------------------------

  /**
   * Read the authoritative edition set from `action=sitematrix`.
   *
   * The network seam of the registry, kept public so tests can stub it without stubbing
   * `actionGet` (which routes through the registry itself). Always reads `en.wikipedia.org`: the
   * endpoint returns the whole matrix from any edition, and going through per-language resolution
   * would recurse. Retries once rather than the default three — a caller is waiting on a guard
   * whose value is failing fast, and the fallback set covers the miss.
   */
  async fetchEditionIndex(ctx: ServiceContext): Promise<EditionIndex> {
    const qs = new URLSearchParams({
      action: 'sitematrix',
      format: 'json',
      formatversion: '2',
      smtype: 'language',
      smsiteprop: 'url|code',
      smlangprop: 'code|site',
    }).toString();
    const raw = await this.apiGet<SiteMatrixRaw>(
      `${ENGLISH_WIKIPEDIA}/w/api.php?${qs}`,
      'WikipediaService.fetchEditionIndex',
      'sitematrix API',
      ctx,
      { timeoutMs: 10_000, maxRetries: 1 },
    );
    if (raw.error) throw actionApiError(raw.error, 'en');
    return parseSiteMatrix(raw);
  }

  /**
   * The live edition index, or `undefined` when it cannot be built.
   *
   * Reads the process memo, then the injected `StorageService`, then the sitematrix endpoint,
   * caching each success under {@link EDITION_INDEX_TTL_SECONDS}. An `undefined` return is the
   * signal to degrade to {@link FALLBACK_EDITION_SUBDOMAINS} — never to open the gate, and never
   * to fail a call that would otherwise have succeeded. Returns `undefined` immediately in
   * single-instance override mode: that host may serve any editions, so no Wikipedia edition set
   * describes it and no sitematrix fetch is warranted.
   *
   * Concurrent callers share one build, which therefore runs on its own deadline and never on a
   * caller's signal: one caller's cancellation must neither abort the request the others are
   * waiting on nor read as an outage that arms the back-off for all of them. A cancelled caller's
   * own await rejects with its signal's reason; the build carries on for everyone else.
   */
  private async editionIndex(ctx: ServiceContext): Promise<EditionIndex | undefined> {
    if (this.baseUrl) return;

    const now = Date.now();
    if (this.indexMemo && this.indexMemo.expiresAt > now) return this.indexMemo.index;
    if (now < this.indexRetryAfter) return;
    const { signal, ...buildCtx } = ctx;
    signal?.throwIfAborted();
    this.indexInFlight ??= this.buildEditionIndex(buildCtx).finally(() => {
      this.indexInFlight = undefined;
    });
    return await awaitUnlessAborted(this.indexInFlight, signal);
  }

  private async buildEditionIndex(ctx: ServiceContext): Promise<EditionIndex | undefined> {
    try {
      const cached = await this.storage.get<EditionIndex>(EDITION_INDEX_STORAGE_KEY, ctx);
      if (cached?.hosts && Object.keys(cached.hosts).length > 0) {
        // An index persisted before a legacy code was keyed answers for it without a rebuild.
        const index = { ...cached, hosts: withLegacyCodes(cached.hosts) };
        this.memoize(index);
        return index;
      }
    } catch (err) {
      logger.warning(
        'Wikipedia edition index unreadable from storage; refetching.',
        withExtra(ctx, { error: err instanceof Error ? err.message : String(err) }),
      );
    }

    try {
      const index = await this.fetchEditionIndex(ctx);
      this.memoize(index);
      await this.storage
        .set(EDITION_INDEX_STORAGE_KEY, index, ctx, { ttl: EDITION_INDEX_TTL_SECONDS })
        .catch((err: unknown) => {
          logger.warning(
            'Wikipedia edition index could not be persisted; memo only.',
            withExtra(ctx, { error: err instanceof Error ? err.message : String(err) }),
          );
        });
      return index;
    } catch (err) {
      this.indexRetryAfter = Date.now() + EDITION_INDEX_RETRY_AFTER_FAILURE_MS;
      logger.warning(
        'Wikipedia sitematrix unavailable; falling back to the offline edition set, which rejects some real editions.',
        withExtra(ctx, { error: err instanceof Error ? err.message : String(err) }),
      );
      return;
    }
  }

  private memoize(index: EditionIndex): void {
    this.indexMemo = { index, expiresAt: Date.now() + EDITION_INDEX_TTL_SECONDS * 1000 };
    this.indexRetryAfter = 0;
  }

  /**
   * Report whether `language` names no existing Wikipedia edition — the signal a tool handler uses
   * to reject it with the typed `invalid_language` contract before any network call, mirroring how
   * the structural BCP 47 check is already pre-validated in-handler.
   *
   * An edition answers to every spelling the registry indexes: the subdomain a caller reads off
   * `wikipedia_get_languages`' `edition_code`, its MediaWiki language code, and a legacy code
   * naming it (`nb` for `no`).
   *
   * Always `false` in single-instance override mode: that host may serve any editions, so the
   * Wikipedia-specific edition set must not gate it.
   */
  async isUnknownEdition(language: string, ctx: ServiceContext): Promise<boolean> {
    if (this.baseUrl) return false;
    if (isMalformedLanguage(language)) return true;
    const index = await this.editionIndex(ctx);
    return index
      ? indexedHost(index.hosts, language) === undefined
      : !FALLBACK_EDITION_HOSTS.has(language.toLowerCase());
  }

  /**
   * The canonical origin serving `code`, or `undefined` when no edition is known for it — the
   * lookup that lets a langlinks entry missing its `url` resolve a real host from its language
   * code instead of interpolating one that may not exist, and that tells two spellings of one
   * edition apart from two editions. Always `undefined` in single-instance override mode and while
   * the registry is unavailable.
   */
  async editionHost(code: string, ctx: ServiceContext): Promise<string | undefined> {
    const index = await this.editionIndex(ctx);
    return index ? indexedHost(index.hosts, code) : undefined;
  }

  /**
   * Check a caller's script `variant` against the variants the edition serving `language` accepts —
   * the signal a tool handler uses to reject it with the typed `invalid_variant` contract before any
   * read request, as {@link isUnknownEdition} gates `language`.
   *
   * `undefined` is no variant and costs no request. Any other code is matched case-insensitively
   * against the edition's own list ({@link editionVariants}) and returned in its spelling (`zh-CN` →
   * `zh-cn`), or answered with that whole list, which is empty on an edition without a converter.
   * Throws `ServiceUnavailable` when the list cannot be read and none is cached.
   */
  async resolveVariant(
    language: string,
    variant: string | undefined,
    ctx: ServiceContext,
  ): Promise<VariantResolution> {
    if (variant === undefined) return { ok: true };
    const variants = await this.editionVariants(language, ctx);
    const wanted = variant.toLowerCase();
    const code = variants.find((known) => known.toLowerCase() === wanted);
    return code === undefined
      ? { ok: false, variants }
      : { ok: true, variant: code as ScriptVariant };
  }

  /**
   * The variant codes the edition serving `language` accepts, from that host's own
   * `meta=siteinfo&siprop=general` `variants` — in single-instance override mode the configured
   * host's, the one every read goes to.
   *
   * Read through the process memo, then the injected `StorageService`, then upstream, keyed by the
   * edition's base URL, so the codes of one edition (`gsw`, `als`) and every language under an
   * override share one entry; trusted for {@link VARIANTS_TTL_SECONDS} from the fetch. Concurrent
   * callers share one lookup, which runs on its own deadline and never on a caller's signal, as the
   * edition index's build does; a cancelled caller's await rejects with its signal's reason.
   *
   * Unlike the edition index this never degrades: upstream answers a code it does not know with the
   * stored text, so an unchecked code would read as applied. A failed lookup with nothing cached is a
   * `ServiceUnavailable` for each waiting caller, cached for no one, and the next call asks again.
   */
  private async editionVariants(language: string, ctx: ServiceContext): Promise<readonly string[]> {
    const base = await this.resolveBaseUrl(language, ctx);
    const memo = this.variantsMemo.get(base);
    if (memo && memo.expiresAt > Date.now()) return memo.variants;
    const { signal, ...lookupCtx } = ctx;
    signal?.throwIfAborted();
    let lookup = this.variantsInFlight.get(base);
    if (!lookup) {
      lookup = this.lookUpVariants(base, lookupCtx).finally(() => {
        this.variantsInFlight.delete(base);
      });
      this.variantsInFlight.set(base, lookup);
    }
    try {
      return await awaitUnlessAborted(lookup, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      const owner = this.baseUrl ? 'the configured Wikipedia host' : `the "${language}" edition`;
      throw serviceUnavailable(
        `Could not read the script variants ${owner} accepts, so variant cannot be checked. Retry the call, or omit variant to read the text as stored.`,
        undefined,
        { cause: err },
      );
    }
  }

  /** One edition's variant list from storage or, failing that, upstream; memoized either way. */
  private async lookUpVariants(base: string, ctx: ServiceContext): Promise<readonly string[]> {
    const key = variantsStorageKey(base);
    try {
      const stored = StoredVariantsSchema.safeParse(await this.storage.get<unknown>(key, ctx));
      if (stored.success && stored.data.fetchedAt + VARIANTS_TTL_SECONDS * 1000 > Date.now()) {
        this.memoizeVariants(base, stored.data);
        return stored.data.variants;
      }
    } catch (err) {
      logger.warning(
        'Wikipedia variant list unreadable from storage; refetching.',
        withExtra(ctx, { error: err instanceof Error ? err.message : String(err) }),
      );
    }

    const entry = { variants: await this.fetchVariants(base, ctx), fetchedAt: Date.now() };
    this.memoizeVariants(base, entry);
    await this.storage.set(key, entry, ctx, { ttl: VARIANTS_TTL_SECONDS }).catch((err: unknown) => {
      logger.warning(
        'Wikipedia variant list could not be persisted; memo only.',
        withExtra(ctx, { error: err instanceof Error ? err.message : String(err) }),
      );
    });
    return entry.variants;
  }

  /**
   * The network seam of the variant lookup: the codes in `meta=siteinfo&siprop=general` on `base`.
   * The read it gates waits on it, and that read's own 30 s ladder still has to finish inside a
   * client's 60 s request timeout after a cold edition-index build (two 10 s sitematrix attempts and
   * a backoff, about 21 s), so the whole lookup, retry included, is held to 6 s: two 3 s attempts.
   */
  private async fetchVariants(base: string, ctx: ServiceContext): Promise<string[]> {
    const qs = new URLSearchParams({
      format: 'json',
      formatversion: '2',
      action: 'query',
      meta: 'siteinfo',
      siprop: 'general',
    }).toString();
    const body = await this.apiGet<unknown>(
      `${base}/w/api.php?${qs}`,
      'WikipediaService.fetchVariants',
      'siteinfo API',
      ctx,
      { timeoutMs: 3_000, maxRetries: 1, deadlineMs: 6_000 },
    );
    const parsed = SiteVariantsSchema.safeParse(body);
    if (!parsed.success) {
      throw serviceUnavailable('The siteinfo response carried no variant list.', undefined, {
        cause: parsed.error,
      });
    }
    return (parsed.data.query.general.variants ?? []).map(({ code }) => code);
  }

  private memoizeVariants(base: string, entry: { variants: readonly string[]; fetchedAt: number }) {
    this.variantsMemo.set(base, {
      variants: entry.variants,
      expiresAt: entry.fetchedAt + VARIANTS_TTL_SECONDS * 1000,
    });
  }

  /**
   * The base URL every request for `language` routes at: the override when configured, otherwise
   * the origin the live registry maps the code to, falling back to {@link buildBaseUrl}'s offline
   * set when the registry is unavailable. Throws `invalid_language`-shaped validation errors,
   * which tool handlers pre-empt with their own typed `ctx.fail`.
   */
  private async resolveBaseUrl(language: string, ctx: ServiceContext): Promise<string> {
    if (this.baseUrl) return this.baseUrl.replace(/\/+$/, '');
    assertStructuralLanguage(language);
    const index = await this.editionIndex(ctx);
    if (!index) return buildBaseUrl(language);
    const host = indexedHost(index.hosts, language);
    if (!host) throw unknownEditionError(language);
    return host;
  }

  // ---------------------------------------------------------------------------
  // Domain methods
  // ---------------------------------------------------------------------------

  /**
   * Best-effort fallback for a missing title: asks MediaWiki's Go-box matcher
   * (`list=search&srwhat=nearmatch`) for a single verified title differing in letter case, hyphens,
   * diacritics, underscores, or namespace casing.
   *
   * One attempt under {@link PAGE_META_TIMEOUT_MS} and no retries. Returns `undefined` on a miss,
   * on a fragment-only input, on any upstream/shape failure (logged at warning), or when the
   * candidate is already equivalent to `title` under MediaWiki normalization
   * ({@link resolvesWithoutRedirect}) or equals a spelling already tried (such as a `#102`
   * script-converted title). Caller cancellation propagates.
   */
  private async nearMatchTitle(
    title: string,
    language: string,
    ctx: ServiceContext,
    triedTitles: readonly string[] = [],
  ): Promise<string | undefined> {
    if (!(title.split('#', 1)[0] ?? '').trim()) return;

    const degrade = (detail: string): undefined => {
      logger.warning(
        'Wikipedia near-match title lookup failed; reporting article not found.',
        withExtra(ctx, { error: detail }),
      );
      return;
    };

    let body: unknown;
    try {
      body = await this.actionGet<unknown>(
        language,
        {
          action: 'query',
          list: 'search',
          srwhat: 'nearmatch',
          srsearch: title,
        },
        ctx,
        { timeoutMs: PAGE_META_TIMEOUT_MS, maxRetries: 0 },
      );
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      if (err instanceof McpError) return degrade(err.message);
      throw err;
    }

    const parsed = NearMatchSchema.safeParse(body);
    if (!parsed.success) return degrade('The near-match response had an unexpected shape.');
    if (parsed.data.error) {
      return degrade(parsed.data.error.info ?? parsed.data.error.code ?? 'unknown API error');
    }
    if (!parsed.data.query) return degrade('The near-match response omitted query.');
    const matched = parsed.data.query.search[0]?.title;
    if (!matched) return;
    if (
      resolvesWithoutRedirect(title, matched) ||
      triedTitles.some((tried) => tried === matched || resolvesWithoutRedirect(tried, matched))
    ) {
      return;
    }
    return matched;
  }

  /**
   * Retry a `missingtitle` parse once with MediaWiki's near-match spelling, skipping `#102` title
   * conversion so the fallback cannot chain a second conversion lookup.
   */
  private async retryParseWithNearMatch<T extends { error?: ActionApiErrorRaw }>(
    failedBody: T,
    title: string,
    language: string,
    parseParams: (lookupTitle: string) => Record<string, string>,
    ctx: ServiceContext,
    options: { timeoutMs?: number } = {},
  ): Promise<{ raw: T; matchedTitle: string }> {
    const converted = this.convertedParseTitles.get(failedBody);
    const matched = await this.nearMatchTitle(title, language, ctx, converted ? [converted] : []);
    if (!matched) throw articleNotFoundError(title, language);
    const raw = await this.actionGet<T>(language, parseParams(matched), ctx, {
      ...options,
      skipTitleConversion: true,
    });
    return { raw, matchedTitle: matched };
  }

  /**
   * Fetch the REST summary for an article.
   *
   * The extract is rendered from `extract_html` through {@link htmlSectionToPlainText}, the renderer
   * every read path shares. The plain `extract` flattens superscripts into the digits beside them —
   * `6.02214076×10<sup>23</sup>` reads as `6.02214076×1023` — and runs a disambiguation page's list
   * into the sentence introducing it, where the rendered list keeps a `- ` line per entry. The plain
   * `extract` stands in for a payload without `extract_html`. An existing page without either
   * extract still returns its metadata and an empty string.
   *
   * `latitude`/`longitude` come from the response's `coordinates`, which a non-geotagged article
   * carries as an explicit `null` rather than omitting — both are left undefined for that, for an
   * absent key, and for a partial pair, so a caller never reads half a coordinate as a location.
   *
   * REST answers a redirect with its target and no record of the alias, so a title that is not
   * already the one REST resolved ({@link resolvesWithoutRedirect}) gets one best-effort lookup,
   * {@link summaryRedirect}, after the summary is in hand; a title that is costs no request.
   *
   * REST carries no signal for a title that can name no page, so a title containing `:` — which
   * every namespace and interwiki prefix needs — is first checked by {@link refuseUnnameableTitle};
   * a title without one costs no request.
   *
   * `url` is composed from the resolved title by {@link articleUrl}, as the other reads cite it:
   * REST's `content_urls` encodes with `encodeURIComponent`, escaping the `/ , : @` MediaWiki's own
   * `fullurl` leaves literal and leaving the `'` it escapes. It is present whenever REST gave a page
   * URL, and under a single-instance override, whose article path is unknown, is that URL as given.
   *
   * A {@link ScriptVariant} rides the REST request as `Accept-Language` (preserving metadata and
   * Wikidata-backed variant descriptions such as `zh-cn`/`zh-tw`), a parallel Action API
   * `prop=extracts&exintro=true` request as `variant` (since REST ignores `Accept-Language` on
   * some converting editions such as `sr`), and the redirect lookup as `variant`.
   */
  async getSummary(
    title: string,
    language: string,
    ctx: ServiceContext,
    variant?: ScriptVariant,
  ): Promise<{
    title: string;
    matchedTitle?: string;
    pageType: string;
    pageid: number | undefined;
    wikidataQid: string | undefined;
    description: string | undefined;
    extract: string;
    thumbnailUrl: string | undefined;
    latitude: number | undefined;
    longitude: number | undefined;
    url: string | undefined;
    revisionId: string | undefined;
    revisionUrl?: string;
    lastModified: string | undefined;
    redirect: SummaryRedirect;
  }> {
    if (title.includes(':')) await this.refuseUnnameableTitle(title, language, ctx);

    const origin = await this.resolveBaseUrl(language, ctx);
    const isNotFound = (err: unknown): boolean =>
      err instanceof McpError && err.code === JsonRpcErrorCode.NotFound;

    const fetchSummary = async (
      lookupTitle: string,
    ): Promise<{ raw: RestSummaryRaw; extractRaw?: ActionExtractsRaw }> => {
      const encodedTitle = encodeURIComponent(lookupTitle.replace(/ /g, '_'));
      if (variant) {
        const stopExtract = new AbortController();
        const extractSignal = ctx.signal
          ? AbortSignal.any([ctx.signal, stopExtract.signal])
          : stopExtract.signal;
        // A 404 is an outcome here, not a failure — remapped below to a friendly notFound. Listing
        // it drops the framework's error-level log line for every article miss to debug.
        const restPromise = this.restGet<RestSummaryRaw>(
          language,
          `/page/summary/${encodedTitle}`,
          ctx,
          { expectedStatuses: [404], headers: { 'Accept-Language': variant } },
        ).then(
          (summary) => {
            if (summary.type === 'no-extract' || !(summary.extract_html || summary.extract)) {
              stopExtract.abort();
            }
            return summary;
          },
          (err: unknown) => {
            stopExtract.abort();
            throw err;
          },
        );
        const extractPromise = this.actionGet<ActionExtractsRaw>(
          language,
          {
            action: 'query',
            titles: lookupTitle,
            prop: 'extracts',
            exintro: 'true',
            redirects: 'true',
            variant,
          },
          { ...ctx, signal: extractSignal },
        );

        const [restResult, extractResult] = await Promise.allSettled([restPromise, extractPromise]);
        if (ctx.signal?.aborted) {
          if (restResult.status === 'rejected') throw restResult.reason;
          if (extractResult.status === 'rejected') throw extractResult.reason;
          throw ctx.signal.reason ?? new DOMException('Aborted', 'AbortError');
        }
        if (restResult.status === 'rejected') throw restResult.reason;
        const summaryRaw = restResult.value;
        const needsConvertedExtract =
          summaryRaw.type !== 'no-extract' &&
          Boolean(summaryRaw.extract_html || summaryRaw.extract);
        let convertedRaw: ActionExtractsRaw | undefined;
        if (needsConvertedExtract) {
          if (extractResult.status === 'rejected') throw extractResult.reason;
          convertedRaw = extractResult.value;
          if (convertedRaw.error) throw actionApiError(convertedRaw.error, language, lookupTitle);
        }
        return { raw: summaryRaw, ...(convertedRaw && { extractRaw: convertedRaw }) };
      }

      // A 404 is an outcome here, not a failure — remapped below to a friendly notFound. Listing
      // it drops the framework's error-level log line for every article miss to debug.
      const summaryRaw = await this.restGet<RestSummaryRaw>(
        language,
        `/page/summary/${encodedTitle}`,
        ctx,
        { expectedStatuses: [404] },
      );
      return { raw: summaryRaw };
    };

    let matchedTitle: string | undefined;
    let raw: RestSummaryRaw;
    let extractRaw: ActionExtractsRaw | undefined;
    try {
      ({ raw, extractRaw } = await fetchSummary(title));
    } catch (err: unknown) {
      if (ctx.signal?.aborted || !isNotFound(err)) throw err;
      const matched = await this.nearMatchTitle(title, language, ctx);
      if (!matched) throw articleNotFoundError(title, language);
      matchedTitle = matched;
      try {
        ({ raw, extractRaw } = await fetchSummary(matched));
      } catch (retryErr: unknown) {
        if (!ctx.signal?.aborted && isNotFound(retryErr)) {
          throw articleNotFoundError(title, language);
        }
        throw retryErr;
      }
    }

    const lookupTitle = matchedTitle ?? title;
    const hasRestExtract = raw.type !== 'no-extract' && Boolean(raw.extract_html || raw.extract);
    let extract: string;
    if (!hasRestExtract) {
      extract = '';
    } else if (extractRaw) {
      const page = nameablePageEntry(lookupTitle, extractRaw.query);
      if (!page || isPageMissing(page) || typeof page.extract !== 'string') {
        throw serviceUnavailable(
          'Wikipedia Action API response did not include an extract for the requested variant.',
          { title: lookupTitle, language, variant },
        );
      }
      const rendered = htmlSectionToPlainText(page.extract);
      const singleParagraph = raw.type === undefined || raw.type === 'standard';
      extract = singleParagraph ? (rendered.split('\n\n')[0] ?? '') : rendered;
    } else {
      extract = (raw.extract_html && htmlSectionToPlainText(raw.extract_html)) || raw.extract || '';
    }

    const { lat, lon } = raw.coordinates ?? {};
    const geotagged = typeof lat === 'number' && typeof lon === 'number';
    const pageUrl = raw.content_urls?.desktop?.page;
    const url = pageUrl && (this.composeArticleUrl(origin, raw.title) ?? pageUrl);
    const redirect: SummaryRedirect =
      raw.title === undefined || resolvesWithoutRedirect(lookupTitle, raw.title)
        ? { kind: 'none' }
        : await this.summaryRedirect(lookupTitle, raw.title, language, ctx, variant);

    return {
      title: raw.title ?? lookupTitle,
      ...(matchedTitle && { matchedTitle }),
      pageType: raw.type ?? 'article',
      pageid: raw.pageid,
      wikidataQid: raw.wikibase_item,
      description: raw.description || undefined,
      extract,
      thumbnailUrl: raw.thumbnail?.source,
      latitude: geotagged ? lat : undefined,
      longitude: geotagged ? lon : undefined,
      url,
      revisionId: raw.revision,
      ...this.revisionLink(origin, raw.revision),
      lastModified: raw.timestamp,
      redirect,
    };
  }

  /**
   * Refuse a summary title that can name no page, before the REST request: REST answers a
   * Special: title with 404, a Media: title with a 500, and an interwiki title with 504, none of
   * which says why.
   *
   * One `action=query` request for the title as written, read by {@link nameablePageEntry} — no
   * `redirects`, since REST follows those itself, and a `missing` entry is left to REST to report.
   * Best effort, under the side-lookup bound of one {@link PAGE_META_TIMEOUT_MS} attempt and no
   * retries: a refusal of any status, a timeout, an HTML or malformed body, or an error envelope
   * leaves the title to REST exactly as before. Only the caller's cancellation propagates.
   */
  private async refuseUnnameableTitle(
    title: string,
    language: string,
    ctx: ServiceContext,
  ): Promise<void> {
    const proceed = (detail: string): void => {
      logger.warning(
        'Summary title check failed; the summary is read without it.',
        withExtra(ctx, { error: detail }),
      );
    };

    let body: unknown;
    try {
      body = await this.actionGet<unknown>(language, { action: 'query', titles: title }, ctx, {
        timeoutMs: PAGE_META_TIMEOUT_MS,
        maxRetries: 0,
      });
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      if (err instanceof McpError) return proceed(err.message);
      throw err;
    }

    const parsed = TitleCheckSchema.safeParse(body);
    if (!parsed.success) return proceed('The title check response had an unexpected shape.');
    nameablePageEntry(title, parsed.data.query);
  }

  /**
   * How the REST summary for `title` reached `resolvedTitle`, read from a {@link getArticleToc}
   * request, which carries the redirect chain and the anchors that index a section target together.
   *
   * The lookup shares one {@link PAGE_META_TIMEOUT_MS} budget across title conversion and
   * parsing, without retries. No upstream failure fails the summary:
   * {@link getArticleToc} returns `undefined` for every one, and that, a body without the summary's
   * fields, or an answer for a page other than `resolvedTitle` is `unchecked`. The caller's
   * cancellation and this server's own failures propagate.
   */
  private async summaryRedirect(
    title: string,
    resolvedTitle: string,
    language: string,
    ctx: ServiceContext,
    variant: ScriptVariant | undefined,
  ): Promise<SummaryRedirect> {
    const toc = await this.getArticleToc(title, language, ctx, variant);
    const lookup = SummaryLookupSchema.safeParse(toc);
    if (!lookup.success || lookup.data.title !== resolvedTitle) return { kind: 'unchecked' };
    const info = redirectInfo(lookup.data.redirects, lookup.data);
    return info.redirected_from ? { kind: 'followed', info } : { kind: 'none' };
  }

  /**
   * Full-text search across Wikipedia articles.
   *
   * `offset` trails `ctx` with a default so existing four-argument callers keep working — the
   * pagination change stays additive at the call level. It maps to the Action API `sroffset`
   * (this server's own {@link SEARCH_MAX_LIMIT} page-size cap is orthogonal to it). `nextOffset`
   * echoes the API's own `continue.sroffset`, present only while more results remain.
   *
   * The `error` envelope is read before the payload: it arrives on HTTP 200, so reading
   * `raw.query` first renders an upstream refusal — an unset `srsearch`, an offset past the search
   * window — as a successful empty result indistinguishable from a real answer.
   *
   * `suggestion` is CirrusSearch's spelling correction, which `srinfo`'s default already requests
   * on every page — empty or not. Each result's `description` and `wikibase_item` come from a
   * separate {@link lookupPageMeta} call, because `list=search` cannot return page props and
   * `generator=search` drops `snippet` and `wordcount`. `metaUnavailableCount` counts the results
   * that lookup failed for, which carry neither field; the results are returned either way.
   */
  async search(
    query: string,
    limit: number,
    language: string,
    ctx: ServiceContext,
    offset = 0,
    sort: (typeof SEARCH_SORTS)[number] = 'relevance',
  ): Promise<{
    results: Array<
      {
        title: string;
        pageid: number;
        snippet: string;
        wordcount: number;
        matched_section?: string;
        matched_redirect?: string;
        last_edited?: string;
      } & PageMeta
    >;
    totalResults: number;
    nextOffset: number | undefined;
    suggestion?: string;
    searchWarning?: string;
    metaUnavailableCount: number;
  }> {
    const raw = await this.actionGet<ActionSearchRaw>(
      language,
      {
        action: 'query',
        list: 'search',
        srsearch: normalizeSearchQuery(query),
        srsort: sort,
        srlimit: String(Math.min(limit, SEARCH_MAX_LIMIT)),
        sroffset: String(offset),
        srprop: 'snippet|wordcount|timestamp|sectiontitle|redirecttitle',
      },
      ctx,
    );

    if (raw.error) {
      if (raw.error.code === 'cirrussearch-offset-too-large') throw searchWindowError(offset);
      throw actionApiError(raw.error, language);
    }

    const results =
      raw.query?.search?.map((r) => ({
        title: r.title,
        pageid: r.pageid,
        snippet: stripMarkup(r.snippet),
        wordcount: r.wordcount ?? 0,
        ...(typeof r.sectiontitle === 'string' &&
          r.sectiontitle.trim() && { matched_section: r.sectiontitle }),
        ...(typeof r.redirecttitle === 'string' &&
          r.redirecttitle.trim() && { matched_redirect: r.redirecttitle }),
        ...(typeof r.timestamp === 'string' && r.timestamp ? { last_edited: r.timestamp } : {}),
      })) ?? [];

    const { meta, unavailable } =
      results.length > 0
        ? await this.lookupPageMeta(
            results.map((r) => r.pageid),
            language,
            ctx,
          )
        : { meta: new Map<number, PageMeta>(), unavailable: 0 };
    const suggestion = raw.query?.searchinfo?.suggestion;
    const searchWarning = raw.warnings?.search?.warnings;

    return {
      // Merged by pageid: the lookup answers in pageid order, and the search ranking must survive.
      results: results.map((r) => ({ ...r, ...meta.get(r.pageid) })),
      totalResults: raw.query?.searchinfo?.totalhits ?? results.length,
      nextOffset: raw.continue?.sroffset,
      ...(suggestion && { suggestion }),
      ...(typeof searchWarning === 'string' && searchWarning && { searchWarning }),
      metaUnavailableCount: unavailable,
    };
  }

  /**
   * Best-effort short description and Wikidata QID for a page of search results, keyed by pageid.
   *
   * The page is looked up in {@link PAGE_META_CHUNK_SIZE}-id chunks queued on
   * {@link pageMetaPacer}, all under one {@link PAGE_META_TIMEOUT_MS} budget that starts before the
   * first chunk queues, so queue wait counts against it. Nothing retries. A chunk that fails — a
   * transport error, an Action API `error` envelope, or the budget running out while it is queued
   * or in flight — costs only its own results the two fields, and `unavailable` counts those
   * results; a lookup never delays the search past the budget or fails it. A caller cancellation
   * is not a lookup failure: it propagates, as it would from the search request itself.
   */
  private async lookupPageMeta(
    pageids: number[],
    language: string,
    ctx: ServiceContext,
  ): Promise<{ meta: Map<number, PageMeta>; unavailable: number }> {
    const budget = new AbortController();
    const timer = setTimeout(() => {
      budget.abort(
        new DOMException(
          `Search description lookup ran past its ${PAGE_META_TIMEOUT_MS} ms budget.`,
          'TimeoutError',
        ),
      );
    }, PAGE_META_TIMEOUT_MS);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, budget.signal]) : budget.signal;

    const lookupChunk = async (
      chunk: number[],
    ): Promise<{ meta: Map<number, PageMeta> } | { failed: number; reason: string }> => {
      try {
        const raw = await pageMetaPacer.run(
          (slotSignal) =>
            this.actionGet<ActionPageMetaQueryRaw>(
              language,
              {
                action: 'query',
                pageids: chunk.join('|'),
                prop: 'description|pageprops',
                ppprop: 'wikibase_item',
              },
              { ...ctx, signal: slotSignal },
              { maxRetries: 0 },
            ),
          { signal },
        );
        if (raw.error) {
          const reason = raw.error.info ?? raw.error.code ?? 'unknown API error';
          return { failed: chunk.length, reason };
        }
        return { meta: pageMetaById(raw.query?.pages) };
      } catch (err) {
        if (ctx.signal?.aborted) throw err;
        return { failed: chunk.length, reason: err instanceof Error ? err.message : String(err) };
      }
    };

    const chunks: number[][] = [];
    for (let i = 0; i < pageids.length; i += PAGE_META_CHUNK_SIZE) {
      chunks.push(pageids.slice(i, i + PAGE_META_CHUNK_SIZE));
    }
    const outcomes = await Promise.allSettled(chunks.map(lookupChunk));
    clearTimeout(timer);

    const meta = new Map<number, PageMeta>();
    const reasons = new Set<string>();
    let unavailable = 0;
    for (const outcome of outcomes) {
      // Only a caller cancellation rejects, and every chunk has settled, so none is left running.
      if (outcome.status === 'rejected') throw outcome.reason;
      if ('meta' in outcome.value) {
        for (const [pageid, entry] of outcome.value.meta) meta.set(pageid, entry);
      } else {
        unavailable += outcome.value.failed;
        reasons.add(outcome.value.reason);
      }
    }
    if (unavailable > 0) {
      logger.warning(
        'Wikipedia description lookup failed; returning those search results without descriptions.',
        withExtra(ctx, { unavailable, results: pageids.length, errors: [...reasons] }),
      );
    }
    return { meta, unavailable };
  }

  /** Only a resolved title on a host with a known article path establishes a canonical URL. */
  private composeArticleUrl(origin: string, title: string | undefined): string | undefined {
    return title && !this.baseUrl ? articleUrl(origin, title) : undefined;
  }

  /** A fixed host may serve MediaWiki at a different path, even when the ID is known. */
  private revisionLink(origin: string, id: string | number | undefined): { revisionUrl?: string } {
    if (this.baseUrl || !id) return {};
    return { revisionUrl: `${origin}/w/index.php?oldid=${encodeURIComponent(id)}` };
  }

  /**
   * Build {@link PendingReview} only when `flagged` carries a valid `pending_since` and
   * `stable_revid` strictly older than the returned revision ID.
   */
  private buildPendingReview(
    flagged: FlaggedMeta | undefined,
    returnedRevisionId: number | string | undefined,
    origin: string,
  ): PendingReview | undefined {
    if (!flagged || returnedRevisionId === undefined) return undefined;
    const revNum =
      typeof returnedRevisionId === 'number'
        ? returnedRevisionId
        : /^[1-9]\d*$/.test(returnedRevisionId)
          ? Number(returnedRevisionId)
          : Number.NaN;
    if (!Number.isSafeInteger(revNum) || revNum <= 0) return undefined;
    if (revNum <= flagged.stableRevid) return undefined;
    const { revisionUrl } = this.revisionLink(origin, flagged.stableRevid);
    return {
      since: flagged.pendingSince,
      reviewedRevisionId: String(flagged.stableRevid),
      ...(revisionUrl && { reviewedRevisionUrl: revisionUrl }),
    };
  }

  /** Re-derive `reviewedRevisionUrl` from the resolved edition origin for a cursor snapshot. */
  private hydrateCursorPendingReview(
    snapshot: { since: string; reviewedRevisionId: string } | undefined,
    origin: string,
  ): PendingReview | undefined {
    if (!snapshot) return undefined;
    const { revisionUrl } = this.revisionLink(origin, snapshot.reviewedRevisionId);
    return {
      since: snapshot.since,
      reviewedRevisionId: snapshot.reviewedRevisionId,
      ...(revisionUrl && { reviewedRevisionUrl: revisionUrl }),
    };
  }

  /**
   * Verify that a historical `action=parse&oldid` response belongs to `requestedTitle`.
   *
   * Fast path (0 extra requests): `parse.title` matches `requestedTitle` under MediaWiki title
   * normalization ({@link resolvesWithoutRedirect}). Otherwise resolves `requestedTitle` via
   * `action=query&titles=…&redirects=true` and compares `pageid`; a matching redirect returns its
   * redirect metadata, and any mismatch fails `revision_mismatch` without leaking the other page's
   * title or content.
   */
  private async verifyRevisionOwnership(
    parse: { title?: string; pageid?: number },
    requestedTitle: string,
    revisionId: number,
    language: string,
    ctx: ServiceContext,
    toc?: ActionSectionsRaw['parse'],
    operation: 'read' | 'compare' = 'read',
  ): Promise<{ redirect?: RedirectInfo; redirects?: ActionRedirectRaw[]; matchedTitle?: string }> {
    if (parse.title !== undefined && resolvesWithoutRedirect(requestedTitle, parse.title)) {
      return {};
    }
    const retryHint =
      operation === 'compare'
        ? 'Retry this comparison. If the failure persists, choose revisions of the same article from wikipedia_get_revisions.'
        : EXPLICIT_REVISION_RETRY_HINT;
    if (typeof parse.pageid !== 'number') {
      throw serviceUnavailable(
        `Revision ${revisionId} ownership could not be verified because the parse response omitted pageid.`,
        {
          reason: 'revision_unavailable',
          retryable: true,
          revisionId,
          recovery: { hint: retryHint },
        },
      );
    }
    const mismatchError = () =>
      validationError(`Revision ${revisionId} does not belong to "${requestedTitle}".`, {
        title: requestedTitle,
        revisionId,
        reason: 'revision_mismatch',
        recovery: {
          hint:
            operation === 'compare'
              ? 'Call wikipedia_get_revisions for this article and select revisions belonging to that page.'
              : 'Call wikipedia_get_revisions for this article to find valid revision_id values, or omit revision_id to read the current revision.',
        },
      });
    const resolveTitle = async (lookupTitle: string) => {
      const res = await this.actionGet<ActionTitleResolveRaw>(
        language,
        { action: 'query', titles: lookupTitle, redirects: 'true' },
        ctx,
      );
      if (res.error) throw actionApiError(res.error, language, requestedTitle);
      if (!res.query) {
        throw serviceUnavailable(
          'Unexpected response shape from Wikipedia query API while verifying revision ownership.',
          {
            reason: 'revision_unavailable',
            retryable: true,
            revisionId,
            recovery: { hint: retryHint },
          },
        );
      }
      return res.query;
    };
    const resolvedQuery = await resolveTitle(requestedTitle);
    const page = nameablePageEntry(requestedTitle, resolvedQuery);
    if (!page || isPageMissing(page)) {
      const matchedTitle = await this.nearMatchTitle(
        requestedTitle,
        language,
        ctx,
        triedQueryTitles(resolvedQuery),
      );
      if (!matchedTitle) throw mismatchError();
      if (parse.title !== undefined && resolvesWithoutRedirect(matchedTitle, parse.title)) {
        return { matchedTitle };
      }
      const retryQuery = await resolveTitle(matchedTitle);
      const retryPage = nameablePageEntry(matchedTitle, retryQuery);
      if (
        !retryPage ||
        isPageMissing(retryPage) ||
        retryPage.pageid === undefined ||
        retryPage.pageid !== parse.pageid
      ) {
        throw mismatchError();
      }
      const redirects = retryQuery.redirects;
      return {
        matchedTitle,
        ...(redirects?.length && { redirect: redirectInfo(redirects, toc), redirects }),
      };
    }
    if (page.pageid === undefined || page.pageid !== parse.pageid) {
      throw mismatchError();
    }
    const redirects = resolvedQuery.redirects;
    return redirects?.length ? { redirect: redirectInfo(redirects, toc), redirects } : {};
  }

  /**
   * Best-effort revision metadata for a current full read: fetches the exact `revid`'s timestamp,
   * canonical `fullurl`, and FlaggedRevs state
   * (`prop=revisions|info|flagged&rvprop=ids|timestamp&inprop=url`) in one attempt under
   * {@link PAGE_META_TIMEOUT_MS} and no retries.
   *
   * Accepts `timestamp`, `fullurl`, and `flagged` only when `revisions[0].revid === revid`; any
   * upstream failure, malformed body, missing page, or `revid` mismatch logs a warning and returns
   * `{}` so the full read degrades cleanly (omitting `lastModified` and `flagged`, falling back to
   * {@link composeArticleUrl}). A malformed `flagged` field alone is ignored without affecting
   * `lastModified` or `url`. Caller cancellation propagates untouched.
   */
  private async lookupRevisionMeta(
    revid: number,
    language: string,
    ctx: ServiceContext,
  ): Promise<{
    lastModified?: string;
    url?: string;
    flagged?: FlaggedMeta;
    category?: z.infer<typeof CategoryPage> | undefined;
  }> {
    const degrade = (
      detail: string,
    ): { lastModified?: string; url?: string; flagged?: FlaggedMeta } => {
      logger.warning(
        'Wikipedia revision metadata lookup failed; returning full article without last_modified.',
        withExtra(ctx, { revid, error: detail }),
      );
      return {};
    };

    let body: unknown;
    try {
      body = await this.actionGet<unknown>(
        language,
        {
          action: 'query',
          revids: String(revid),
          prop: 'revisions|info|flagged',
          rvprop: 'ids|timestamp',
          inprop: 'url',
        },
        ctx,
        { timeoutMs: PAGE_META_TIMEOUT_MS, maxRetries: 0 },
      );
    } catch (err) {
      if (ctx.signal?.aborted || isCancellationError(err)) throw err;
      if (err instanceof McpError) return degrade(err.message);
      throw err;
    }

    const parsed = RevisionMetaLookupSchema.safeParse(body);
    if (!parsed.success) return degrade('The lookup response had an unexpected shape.');
    const { error, query } = parsed.data;
    if (error) return degrade(error.info ?? error.code ?? 'unknown API error');
    const page = query?.pages?.[0];
    if (!page || page.missing || page.invalid) return degrade('The lookup returned no page.');
    const revision = page.revisions?.[0];
    if (revision?.revid !== revid) {
      return degrade(`The lookup did not match revision ${revid}.`);
    }
    const flagged = parseFlaggedMeta(page.flagged);
    return {
      category: query?.pages?.length === 1 ? CategoryPage.safeParse(page).data : undefined,
      ...(revision.timestamp && { lastModified: revision.timestamp }),
      ...(page.fullurl && { url: page.fullurl }),
      ...(flagged && { flagged }),
    };
  }

  /**
   * Fetch full article content as plain text with `== Section ==` headings preserved.
   *
   * Both current and historical (`revisionId` set) reads route through
   * `action=parse&prop=text|revid|tocdata|properties` rendered via
   * {@link htmlSectionToPlainText} with `{ omitTableOrdinal: true }`, so poems, highlighted code,
   * multi-column lists, infoboxes, data tables, clade trees, ancestry/tree charts, inline icons,
   * and `[chart omitted]` markers match section reads, while `toc` and `disambiguation` ride the
   * same response without an extra `getArticleToc` request.
   *
   * Current reads additionally run a best-effort pinned {@link lookupRevisionMeta} for
   * `lastModified`, `fullurl`, and `pendingReview` (unless `options.includeMetadata` is `false`, as
   * in {@link getSections}'s zero-TOC fallback); historical reads omit `lastModified` and
   * `pendingReview`.
   */
  async getArticleFull(
    title: string,
    language: string,
    ctx: ServiceContext,
    variant?: ScriptVariant,
    revisionId?: number,
    options: { includeMetadata?: boolean } = {},
  ): Promise<{
    title: string;
    matchedTitle?: string;
    pageid: number | undefined;
    content: string;
    externalLinks?: ArticleLink[];
    revisionId: string | undefined;
    revisionUrl?: string;
    lastModified: string | undefined;
    pendingReview?: PendingReview;
    url: string | undefined;
    disambiguation: boolean;
    redirect?: RedirectInfo;
    redirects?: ActionRedirectRaw[];
    toc?: ActionSectionsRaw['parse'];
    categoryName?: string;
    warnings?: ContentWarning[];
  }> {
    const origin = await this.resolveBaseUrl(language, ctx);
    if (revisionId !== undefined) {
      const raw = await this.actionGet<ActionParseTextRaw>(
        language,
        {
          action: 'parse',
          oldid: String(revisionId),
          prop: 'text|revid|tocdata|properties',
          disableeditsection: 'true',
          disabletoc: 'true',
          disablelimitreport: 'true',
          ...(variant && { variant }),
        },
        ctx,
        { timeoutMs: REFERENCES_PARSE_TIMEOUT_MS },
      );

      if (raw.error) throw explicitRevisionError(revisionId, raw.error);
      if (raw.parse?.revid !== revisionId || typeof raw.parse.text !== 'string') {
        throw explicitRevisionUnverifiedError(revisionId);
      }

      const parseToc = raw.parse.tocdata ? raw.parse : undefined;
      const ownership = await this.verifyRevisionOwnership(
        raw.parse,
        title,
        revisionId,
        language,
        ctx,
        parseToc,
      );
      const warnings = extractContentWarnings(raw.parse.text);
      const links = new ArticleLinks(origin);
      const content = renderArticleHtml(raw.parse.text, true, links);
      const resolvedTitle = raw.parse.title;
      return {
        title: resolvedTitle ?? title,
        ...(ownership.matchedTitle && { matchedTitle: ownership.matchedTitle }),
        pageid: raw.parse.pageid,
        content,
        ...links.result(),
        revisionId: String(raw.parse.revid),
        ...this.revisionLink(origin, raw.parse.revid),
        lastModified: undefined,
        url: this.composeArticleUrl(origin, resolvedTitle),
        disambiguation: raw.parse.properties?.disambiguation !== undefined,
        ...(ownership.redirect && { redirect: ownership.redirect }),
        ...(ownership.redirects && { redirects: ownership.redirects }),
        toc: parseToc,
        ...(warnings.length > 0 && { warnings }),
      };
    }

    const parseParams = (lookupTitle: string): Record<string, string> => ({
      action: 'parse',
      page: lookupTitle,
      prop: 'text|revid|tocdata|properties',
      // Resolve redirects server-side so aliases (e.g. "NYC" → "New York City") return the
      // target's content, pageid, revision, TOC, and properties in one parse.
      redirects: 'true',
      disableeditsection: 'true',
      disabletoc: 'true',
      disablelimitreport: 'true',
      ...(variant && { variant }),
    });

    let matchedTitle: string | undefined;
    let raw = await this.actionGet<ActionParseTextRaw>(language, parseParams(title), ctx, {
      timeoutMs: REFERENCES_PARSE_TIMEOUT_MS,
    });

    if (raw.error) {
      if (raw.error.code === 'missingtitle') {
        ({ raw, matchedTitle } = await this.retryParseWithNearMatch(
          raw,
          title,
          language,
          parseParams,
          ctx,
          { timeoutMs: REFERENCES_PARSE_TIMEOUT_MS },
        ));
        if (raw.error) {
          if (raw.error.code === 'missingtitle') throw articleNotFoundError(title, language);
          throw actionApiError(raw.error, language, matchedTitle);
        }
      } else {
        throw actionApiError(raw.error, language, title);
      }
    }

    if (!raw.parse) {
      throw articleNotFoundError(title, language);
    }

    // A page whose rendered HTML reduces to nothing is no more readable than none.
    const rawHtml = raw.parse.text ?? '';
    const links = options.includeMetadata === false ? undefined : new ArticleLinks(origin);
    const content = renderArticleHtml(rawHtml, true, links);
    if (!content) {
      throw notFound(`Article "${title}" exists but has no readable content.`, { title, language });
    }
    const warnings = extractContentWarnings(rawHtml);

    const parseToc = raw.parse.tocdata ? raw.parse : undefined;
    const resolvedTitle = raw.parse.title;
    const revid = raw.parse.revid;
    const includeMetadata = options.includeMetadata ?? true;
    const meta =
      includeMetadata && typeof revid === 'number' && Number.isInteger(revid) && revid > 0
        ? await this.lookupRevisionMeta(revid, language, ctx)
        : {};
    const pendingReview = this.buildPendingReview(meta.flagged, revid, origin);
    const redirects = raw.parse.redirects;
    return {
      title: resolvedTitle ?? matchedTitle ?? title,
      ...(matchedTitle && { matchedTitle }),
      pageid: raw.parse.pageid,
      content,
      ...links?.result(),
      revisionId: revid?.toString(),
      ...this.revisionLink(origin, revid),
      lastModified: meta.lastModified,
      ...categoryName(meta.category, raw.parse),
      ...(pendingReview && { pendingReview }),
      url: meta.url ?? this.composeArticleUrl(origin, resolvedTitle),
      disambiguation: raw.parse.properties?.disambiguation !== undefined,
      ...(redirects?.length && {
        redirect: redirectInfo(redirects, parseToc),
        redirects,
      }),
      ...(parseToc && { toc: parseToc }),
      ...(warnings.length > 0 && { warnings }),
    };
  }

  /**
   * Fetch a single section as plain text, rendered from the parser's HTML for that section.
   *
   * `section=N` returns the requested section together with every subsection nested under it, and
   * the same index space `getSections` reports — both properties of the endpoint, not of this
   * method. An out-of-range index is the API's own `nosuchsection`, so no separate bounds check
   * against the section list is needed.
   *
   * `prop=text` rather than `prop=wikitext`: the parser expands templates and emits headings inline,
   * so inline `{{code}}`-style templates survive and each subsection heading stays attached to its
   * own body. See {@link htmlSectionToPlainText}.
   *
   * `prop=revid` names the revision the text was parsed from. `action=parse` offers no URL and no
   * revision timestamp, so `url` is composed from the resolved `parse.title` with {@link articleUrl}
   * — byte-identical to the full read's `fullurl` — and the section read carries no `lastModified`,
   * which would cost a second request. Under a single-instance override the host's article path is
   * unknown, so `url` is omitted rather than guessed.
   *
   * A section parse can miss page properties. Run {@link lookupDisambiguation} beside it,
   * pinning both requests to the same revision on historical reads and table continuations.
   *
   * A {@link ScriptVariant} rides the parse — an `oldid` parse too — and not the text-free
   * page-property lookup.
   */
  async getArticleSection(
    title: string,
    sectionIndex: number,
    language: string,
    ctx: ServiceContext,
    tableRead?: ArticleTableRead,
    variant?: ScriptVariant,
    revisionId?: number,
  ): Promise<{
    title: string;
    matchedTitle?: string;
    pageid: number | undefined;
    sectionTitle: string;
    content: string;
    externalLinks?: ArticleLink[];
    revisionId: string | undefined;
    revisionUrl?: string;
    pendingReview?: PendingReview;
    url: string | undefined;
    redirect?: RedirectInfo;
    tablePage?: TablePage;
    categoryName?: string;
    /** Whether the page is a disambiguation page, or `undefined` when unavailable. */
    disambiguation: boolean | undefined;
    warnings?: ContentWarning[];
  }> {
    const isExplicitRevision = revisionId !== undefined;
    const hasCursor = tableRead?.continuation !== undefined;
    const isCursorOnly = !isExplicitRevision && hasCursor;
    const oldid = revisionId ?? tableRead?.continuation?.revisionId;
    const origin = await this.resolveBaseUrl(language, ctx);

    const parseParams = (lookupTitle: string): Record<string, string> => ({
      action: 'parse',
      // Resolve redirects on page reads so an alias (e.g. "NYC") targets the resolved article;
      // omit redirects on oldid reads so MediaWiki does not redirect an earlier redirect
      // revision to the target's current revision.
      ...(oldid !== undefined
        ? { oldid: String(oldid) }
        : { page: lookupTitle, redirects: 'true' }),
      prop: 'text|revid',
      section: String(sectionIndex),
      // Suppress the edit links, table of contents, and parser report — page furniture that
      // would only be stripped again on the way to plain text.
      disableeditsection: 'true',
      disabletoc: 'true',
      disablelimitreport: 'true',
      ...(variant && { variant }),
    });

    const mapParseError = (error: ActionApiErrorRaw, errorTitle: string): never => {
      if (isCursorOnly && tableRead?.continuation) {
        throw pinnedRevisionError('table', tableRead.continuation.revisionId, error);
      }
      if (error.code === 'nosuchsection') {
        const atRevision = isExplicitRevision ? ` at revision ${revisionId}` : '';
        const withRevision = isExplicitRevision ? ` with revision_id ${revisionId}` : '';
        throw validationError(
          `Section index ${sectionIndex} does not exist in "${errorTitle}"${atRevision}. Call wikipedia_get_sections${withRevision} to get valid index values.`,
          {
            title: errorTitle,
            sectionIndex,
            ...(isExplicitRevision && { revisionId }),
            reason: 'invalid_section',
            recovery: {
              hint: `Call wikipedia_get_sections${withRevision} to obtain valid section_index values${isExplicitRevision ? ' for this revision' : ''}.`,
            },
          },
        );
      }
      if (isExplicitRevision) {
        throw explicitRevisionError(revisionId, error, hasCursor);
      }
      if (error.code === 'missingtitle') throw articleNotFoundError(title, language);
      throw actionApiError(error, language, errorTitle);
    };

    const stopLookup = new AbortController();
    let raw: ActionParseTextRaw;
    let lookupResult: Awaited<ReturnType<typeof this.lookupDisambiguation>>;
    let matchedTitle: string | undefined;
    try {
      const parsePromise = (async () => {
        const body = await this.actionGet<ActionParseTextRaw>(language, parseParams(title), ctx);
        if (!body.error) return body;
        if (oldid === undefined && body.error.code === 'missingtitle') {
          stopLookup.abort();
          const retry = await this.retryParseWithNearMatch(body, title, language, parseParams, ctx);
          matchedTitle = retry.matchedTitle;
          if (!retry.raw.error) return retry.raw;
          return mapParseError(retry.raw.error, retry.matchedTitle);
        }
        return mapParseError(body.error, title);
      })();

      [raw, lookupResult] = await Promise.all([
        parsePromise,
        this.lookupDisambiguation(title, language, ctx, stopLookup.signal, oldid),
      ]);
    } finally {
      stopLookup.abort();
    }

    if (
      oldid === undefined &&
      matchedTitle !== undefined &&
      lookupResult.disambiguation === undefined
    ) {
      lookupResult = await this.lookupDisambiguation(matchedTitle, language, ctx);
    }
    const disambiguation = lookupResult.disambiguation;

    if (isExplicitRevision) {
      if (raw.parse?.revid !== revisionId || typeof raw.parse.text !== 'string') {
        throw explicitRevisionUnverifiedError(revisionId, hasCursor);
      }
    } else if (
      tableRead &&
      (!raw.parse?.revid ||
        typeof raw.parse.text !== 'string' ||
        (tableRead.continuation && raw.parse.revid !== tableRead.continuation.revisionId))
    ) {
      // formatversion=2: text is a plain string, not { '*': string }.
      throw serviceUnavailable(
        'The table response did not contain the requested revision and HTML. Retry the same request.',
        {
          reason: 'revision_unavailable',
          ...(tableRead.continuation && { recovery: { hint: PINNED_REVISION_RETRY_HINT } }),
        },
      );
    }
    const { redirect, matchedTitle: ownershipMatchedTitle } = await this.readRedirect(
      raw.parse,
      tableRead?.continuation,
      title,
      language,
      ctx,
      revisionId,
    );
    matchedTitle ??= ownershipMatchedTitle;
    let selected: { kind: 'grid' | 'infobox'; body: string } | undefined;
    let tableCount = 0;
    const rawHtml = raw.parse?.text ?? '';
    const warnings = extractContentWarnings(rawHtml);
    const links = new ArticleLinks(origin);
    const sectionContent = tableRead
      ? renderSectionHtml(rawHtml, (kind, body, index) => {
          tableCount = index;
          if (index === tableRead.index) selected = { kind, body };
          return '';
        })
      : renderArticleHtml(rawHtml, false, links);
    const pendingReview = isExplicitRevision
      ? undefined
      : tableRead?.continuation
        ? this.hydrateCursorPendingReview(tableRead.continuation.pendingReview, origin)
        : this.buildPendingReview(lookupResult.flagged, raw.parse?.revid, origin);

    let content = sectionContent;
    let tablePage: TablePage | undefined;
    if (tableRead) {
      if (!selected)
        throw validationError(
          `Table index ${tableRead.index} does not exist; this section has ${tableCount} available tables.`,
          { reason: 'invalid_table', availableCount: tableCount },
        );
      const offset = tableRead.continuation?.offset ?? 0;
      const page = pageTable(selected.kind, selected.body, offset, tableRead.limit, links);
      content = tableContent(selected.kind, page.caption, page.table);
      tablePage = {
        table_index: tableRead.index,
        table_count: tableCount,
        table_rows: page.total,
        row_offset: page.rowOffset,
        rows_returned: page.rowsReturned,
        table_continued: offset > 0,
        ...(page.nextOffset !== undefined && {
          next_cursor: encodeCursor({
            kind: 'wikipedia_table_v1',
            title,
            language,
            sectionIndex,
            tableIndex: tableRead.index,
            revisionId: raw.parse?.revid,
            offset: page.nextOffset,
            limit: tableRead.limit,
            ...cursorRedirect(redirect, tableRead.continuation),
            ...cursorPendingReview(pendingReview),
          }),
        }),
      };
    }

    // The lead carries no heading of its own, so it takes the label every other surface prints for
    // it rather than the positional fallback. A heading inside a lead — a template can emit one —
    // must not rename it either, or the read reports a title the section list never offered.
    // Every other section's own heading opens its rendered text; markup inside it is already
    // stripped, so a heading like `<i>Pax Romana</i>` reports as `Pax Romana`.
    const sectionTitle =
      sectionIndex === LEAD_SECTION_INDEX
        ? LEAD_SECTION_TITLE
        : ([...sectionContent.matchAll(HEADING_LINE)][0]?.[2] ?? `Section ${sectionIndex}`);

    const resolvedTitle = raw.parse?.title;
    return {
      title: resolvedTitle ?? matchedTitle ?? title,
      ...(matchedTitle && { matchedTitle }),
      pageid: raw.parse?.pageid,
      sectionTitle,
      content,
      ...links.result(),
      ...(tablePage && { tablePage }),
      ...categoryName(lookupResult.category, raw.parse),
      revisionId: raw.parse?.revid?.toString(),
      ...this.revisionLink(origin, raw.parse?.revid),
      ...(pendingReview && { pendingReview }),
      ...(redirect && { redirect }),
      // Only the title MediaWiki resolved names the article's URL — the caller's input may be an alias.
      url: this.composeArticleUrl(origin, resolvedTitle),
      disambiguation,
      ...(warnings.length > 0 && { warnings }),
    };
  }

  /**
   * Best-effort `disambiguation` page property (and on current reads, FlaggedRevs state) for a
   * section or page-1 table read: `disambiguation` is `true`, `false`, or `undefined` when the
   * lookup was unavailable; `flagged` is parsed independently so malformed `flagged` never degrades
   * `disambiguation`.
   *
   * A `section=N` parse cannot answer it — the property comes from a template at the foot of the
   * page, which only a whole-page parse or the stored page props see. Pinned reads parse those
   * properties at the same oldid (and omit `flagged`). Current reads follow redirects by title
   * (`prop=pageprops|flagged`). One attempt under {@link PAGE_META_TIMEOUT_MS} and no retries; an
   * upstream failure of any shape returns `{ disambiguation: undefined }` so the read never fails
   * on the lookup or waits past that budget for it. Caller cancellation propagates, and `stop`
   * ends a lookup whose read has already settled.
   */
  private async lookupDisambiguation(
    title: string,
    language: string,
    ctx: ServiceContext,
    stop?: AbortSignal,
    oldid?: number,
  ): Promise<{
    disambiguation: boolean | undefined;
    flagged?: FlaggedMeta;
    category?: z.infer<typeof CategoryPage> | undefined;
  }> {
    const degrade = (detail: string): { disambiguation: undefined } => {
      logger.warning(
        'Wikipedia page-property lookup failed; returning the section without the disambiguation flag.',
        withExtra(ctx, { error: detail }),
      );
      return { disambiguation: undefined };
    };

    let body: unknown;
    try {
      body = await this.actionGet<unknown>(
        language,
        oldid !== undefined
          ? { action: 'parse', oldid: String(oldid), prop: 'properties|revid' }
          : {
              action: 'query',
              titles: title,
              prop: 'pageprops|flagged',
              ppprop: 'disambiguation',
              redirects: 'true',
            },
        stop ? { ...ctx, signal: ctx.signal ? AbortSignal.any([ctx.signal, stop]) : stop } : ctx,
        { timeoutMs: PAGE_META_TIMEOUT_MS, maxRetries: 0 },
      );
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      if (stop?.aborted) return { disambiguation: undefined };
      if (isCancellationError(err)) throw err;
      // apiGet reports every upstream failure, a body that is not JSON included, as an McpError.
      if (err instanceof McpError) return degrade(err.message);
      throw err;
    }

    if (oldid !== undefined) {
      const pinned = RevisionPropsLookupSchema.safeParse(body);
      if (!pinned.success || pinned.data.parse.revid !== oldid)
        return degrade('The lookup did not return properties for the requested revision.');
      return { disambiguation: Object.hasOwn(pinned.data.parse.properties, 'disambiguation') };
    }

    const parsed = PagePropsLookupSchema.safeParse(body);
    if (!parsed.success) return degrade('The lookup response had an unexpected shape.');
    const { error, query } = parsed.data;
    if (error) return degrade(error.info ?? error.code ?? 'unknown API error');
    const page = query?.pages[0];
    if (!page || page.missing || page.invalid) return degrade('The lookup returned no page.');
    const flagged = parseFlaggedMeta(page.flagged);
    return {
      category: query?.pages.length === 1 ? CategoryPage.safeParse(page).data : undefined,
      disambiguation: page.pageprops?.disambiguation !== undefined,
      ...(flagged && { flagged }),
    };
  }

  /**
   * Best-effort FlaggedRevs lookup for current `getSections` and page-1 `getReferences` reads:
   * `action=query&titles=…&prop=flagged&redirects=true` in one attempt under
   * {@link PAGE_META_TIMEOUT_MS} and no retries, bypassing any shared pacer.
   *
   * Non-FlaggedRevs editions return HTTP 200 with a warning and no `flagged` field; any HTTP
   * error, timeout, malformed JSON, or error envelope degrades to `undefined`. Caller cancellation
   * propagates untouched; `stop` aborts a lookup whose sibling parse has already settled or missed.
   */
  private async lookupFlagged(
    title: string,
    language: string,
    ctx: ServiceContext,
    stop?: AbortSignal,
  ): Promise<FlaggedMeta | undefined> {
    const degrade = (detail: string): undefined => {
      logger.warning(
        'Wikipedia flagged-revision lookup failed; omitting pending_review.',
        withExtra(ctx, { error: detail }),
      );
      return;
    };

    let body: unknown;
    try {
      body = await this.actionGet<unknown>(
        language,
        {
          action: 'query',
          titles: title,
          prop: 'flagged',
          redirects: 'true',
        },
        stop ? { ...ctx, signal: ctx.signal ? AbortSignal.any([ctx.signal, stop]) : stop } : ctx,
        { timeoutMs: PAGE_META_TIMEOUT_MS, maxRetries: 0 },
      );
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      if (stop?.aborted) return undefined;
      if (isCancellationError(err)) throw err;
      if (err instanceof McpError) return degrade(err.message);
      throw err;
    }

    const parsed = FlaggedLookupSchema.safeParse(body);
    if (!parsed.success) return degrade('The lookup response had an unexpected shape.');
    const { error, query } = parsed.data;
    if (error) return degrade(error.info ?? error.code ?? 'unknown API error');
    if (!query) return degrade('The lookup response omitted query.');
    const page = query.pages[0];
    if (!page || page.missing || page.invalid) return undefined;
    return parseFlaggedMeta(page.flagged);
  }

  /**
   * Run a current-revision `action=parse` alongside a best-effort {@link lookupFlagged} query,
   * aborting the initial flagged lookup if the parse misses so a near-match fallback can re-query
   * on the matched title.
   */
  private async parseCurrentWithFlagged<T extends { error?: ActionApiErrorRaw }>(
    title: string,
    language: string,
    parseParams: (lookupTitle: string) => Record<string, string>,
    ctx: ServiceContext,
    options?: { timeoutMs?: number },
  ): Promise<{ raw: T; flagged?: FlaggedMeta; matchedTitle?: string }> {
    const stopLookup = new AbortController();
    let matchedTitle: string | undefined;
    let raw: T;
    let flagged: FlaggedMeta | undefined;
    try {
      const parsePromise = (async () => {
        const body = options
          ? await this.actionGet<T>(language, parseParams(title), ctx, options)
          : await this.actionGet<T>(language, parseParams(title), ctx);
        if (!body.error) return body;
        if (body.error.code === 'missingtitle') {
          stopLookup.abort();
          const retry = await this.retryParseWithNearMatch(
            body,
            title,
            language,
            parseParams,
            ctx,
            options,
          );
          matchedTitle = retry.matchedTitle;
          if (!retry.raw.error) return retry.raw;
          if (retry.raw.error.code === 'missingtitle') throw articleNotFoundError(title, language);
          throw actionApiError(retry.raw.error, language, retry.matchedTitle);
        }
        throw actionApiError(body.error, language, title);
      })();

      [raw, flagged] = await Promise.all([
        parsePromise,
        this.lookupFlagged(title, language, ctx, stopLookup.signal),
      ]);
    } finally {
      stopLookup.abort();
    }
    if (matchedTitle !== undefined && flagged === undefined) {
      flagged = await this.lookupFlagged(matchedTitle, language, ctx);
    }
    return { raw, ...(flagged && { flagged }), ...(matchedTitle && { matchedTitle }) };
  }

  /**
   * Read an article's footnotes from one full-page parse ({@link extractReferences}).
   *
   * A section parse cannot stand in: it renumbers footnote anchors and reports a footnote defined in
   * another section as a cite error. A continuation or explicit `revisionId` reads by `oldid`, so
   * an edit between pages cannot shift entries across a page boundary; a revision that cannot be
   * read or does not match fails as `revision_unavailable` rather than falling back to the current
   * text, and an offset past the revision's last entry fails as `invalid_cursor`. Nothing is cached
   * between pages — each one repeats the parse, under {@link REFERENCES_PARSE_TIMEOUT_MS}.
   *
   * A {@link ScriptVariant} rides that parse, a continuation's included: footnote text converts, and
   * the footnote ids and count a cursor offset counts are the stored ones.
   */
  async getReferences(
    title: string,
    language: string,
    ctx: ServiceContext,
    continuation?: ReferencesCursor,
    variant?: ScriptVariant,
    revisionId?: number,
  ): Promise<{
    title: string;
    matchedTitle?: string;
    pageid: number | undefined;
    revisionId: number;
    revisionUrl?: string;
    pendingReview?: PendingReview;
    url: string | undefined;
    redirect?: RedirectInfo;
    references: ReferenceEntry[];
    works: Map<string, ReferenceWork>;
  }> {
    const isExplicitRevision = revisionId !== undefined;
    const hasCursor = continuation !== undefined;
    const isCursorOnly = !isExplicitRevision && hasCursor;
    const oldid = revisionId ?? continuation?.revisionId;
    const origin = await this.resolveBaseUrl(language, ctx);

    const parseParams = (lookupTitle: string): Record<string, string> => ({
      action: 'parse',
      ...(oldid !== undefined
        ? { oldid: String(oldid) }
        : { page: lookupTitle, redirects: 'true' }),
      prop: 'text|revid',
      disableeditsection: 'true',
      disabletoc: 'true',
      disablelimitreport: 'true',
      ...(variant && { variant }),
    });

    let matchedTitle: string | undefined;
    let raw: ActionParseTextRaw;
    let flagged: FlaggedMeta | undefined;
    if (oldid !== undefined) {
      raw = await this.actionGet<ActionParseTextRaw>(language, parseParams(title), ctx, {
        timeoutMs: REFERENCES_PARSE_TIMEOUT_MS,
      });
      if (raw.error) {
        if (isCursorOnly && continuation) {
          throw pinnedRevisionError('references', continuation.revisionId, raw.error);
        }
        if (isExplicitRevision) throw explicitRevisionError(revisionId, raw.error, hasCursor);
        throw actionApiError(raw.error, language, title);
      }
    } else {
      ({ raw, flagged, matchedTitle } = await this.parseCurrentWithFlagged<ActionParseTextRaw>(
        title,
        language,
        parseParams,
        ctx,
        { timeoutMs: REFERENCES_PARSE_TIMEOUT_MS },
      ));
    }

    const resolvedRevId = raw.parse?.revid;
    const html = raw.parse?.text;
    if (isExplicitRevision) {
      if (resolvedRevId !== revisionId || typeof html !== 'string' || !raw.parse) {
        throw explicitRevisionUnverifiedError(revisionId, hasCursor);
      }
    } else if (
      !resolvedRevId ||
      typeof html !== 'string' ||
      (continuation && resolvedRevId !== continuation.revisionId)
    ) {
      throw serviceUnavailable(
        'The references response did not contain the requested revision and HTML. Retry the same request.',
        {
          reason: 'revision_unavailable',
          ...(continuation && { recovery: { hint: PINNED_REVISION_RETRY_HINT } }),
        },
      );
    }

    const { redirect, matchedTitle: ownershipMatchedTitle } = await this.readRedirect(
      raw.parse,
      continuation,
      title,
      language,
      ctx,
      revisionId,
    );
    matchedTitle ??= ownershipMatchedTitle;
    const { references, works } = extractReferences(html);
    if (continuation && continuation.offset >= references.length) {
      throw validationError(
        'The references cursor offset is past the last entry of the pinned revision.',
        { reason: 'invalid_cursor' },
      );
    }

    const pendingReview = isExplicitRevision
      ? undefined
      : continuation
        ? this.hydrateCursorPendingReview(continuation.pendingReview, origin)
        : this.buildPendingReview(flagged, resolvedRevId, origin);

    const resolvedTitle = raw.parse?.title;
    return {
      title: resolvedTitle ?? matchedTitle ?? title,
      ...(matchedTitle && { matchedTitle }),
      pageid: raw.parse?.pageid,
      revisionId: resolvedRevId,
      ...this.revisionLink(origin, resolvedRevId),
      ...(pendingReview && { pendingReview }),
      url: this.composeArticleUrl(origin, resolvedTitle),
      ...(redirect && { redirect }),
      references,
      works,
    };
  }

  /**
   * On a continuation the cursor supplies display metadata only. The parse must still return the
   * pinned revision. Repeating that ID is a consistency check, not a fresh resolution of the alias.
   * A new historical read always verifies title ownership against MediaWiki.
   */
  private async readRedirect(
    parse: ActionParseTextRaw['parse'],
    continuation: ReferencesCursor | TableCursor | undefined,
    title: string,
    language: string,
    ctx: ServiceContext,
    revisionId?: number,
  ): Promise<{ redirect?: RedirectInfo; matchedTitle?: string }> {
    if (continuation) return continuation.redirect ? { redirect: continuation.redirect } : {};
    if (revisionId !== undefined && parse) {
      const ownership = await this.verifyRevisionOwnership(parse, title, revisionId, language, ctx);
      return {
        ...(ownership.redirect && { redirect: ownership.redirect }),
        ...(ownership.matchedTitle && { matchedTitle: ownership.matchedTitle }),
      };
    }
    return parse?.redirects?.length ? { redirect: redirectInfo(parse.redirects) } : {};
  }

  /**
   * An article's table of contents and redirect chain from one `prop=tocdata` parse, for
   * enriching a summary's redirect lookup.
   *
   * Optional by contract, without the section-list fallback: one {@link PAGE_META_TIMEOUT_MS}
   * budget including title conversion, no retries. Every upstream failure — any status, a timeout,
   * a body that is not JSON, an error envelope, a body of another shape — returns `undefined`, so
   * the read it serves answers as it does without it. A caller cancellation propagates, and so does
   * a failure of this server's own.
   *
   * Under a {@link ScriptVariant} the `line`s convert and `index`, `number`, `anchor`, and `title`
   * stay stored.
   */
  async getArticleToc(
    title: string,
    language: string,
    ctx: ServiceContext,
    variant?: ScriptVariant,
  ): Promise<ActionSectionsRaw['parse'] | undefined> {
    const degrade = (detail: string): undefined => {
      logger.warning(
        'Wikipedia table-of-contents lookup failed; continuing without it.',
        withExtra(ctx, { error: detail }),
      );
      return;
    };

    let body: unknown;
    try {
      body = await this.actionGet<unknown>(
        language,
        {
          action: 'parse',
          page: title,
          prop: 'tocdata',
          redirects: 'true',
          ...(variant && { variant }),
        },
        ctx,
        { timeoutMs: PAGE_META_TIMEOUT_MS, maxRetries: 0 },
      );
    } catch (err) {
      if (ctx.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) throw err;
      // apiGet reports every upstream failure as an McpError; anything else is this server's own.
      if (err instanceof McpError) return degrade(err.message);
      throw err;
    }

    const parsed = ArticleTocLookupSchema.safeParse(body);
    if (!parsed.success) return degrade('The lookup response had an unexpected shape.');
    const { error, parse } = parsed.data;
    if (error) return degrade(error.info ?? error.code ?? 'unknown API error');
    if (!parse) return degrade('The lookup returned no parse.');
    return parse;
  }

  /**
   * Fetch an article's table of contents, its visible categories, its revision ID, and whether it
   * is a disambiguation page, all from one parse request.
   *
   * `categories` keeps upstream order and drops the hidden maintenance categories; each name is the
   * database key with underscores turned back into spaces, which is how `incategory:` and every
   * other title surface writes it. `disambiguation` is the page's `disambiguation` property, the one
   * the REST summary's `type` reads. Both come from the first response on the fallback path too.
   *
   * `sections` keeps only the rows whose `index` is a section of this page ({@link tocSectionIndex});
   * `unindexedHeadings` counts the rows left out, headings transcluded from another page, whose text
   * a read of the listed section above them already returns.
   *
   * When `revisionId` is set, the parse uses `oldid` (never falling back to current
   * {@link getArticleFull}) and verifies ownership against `title`.
   *
   * A {@link ScriptVariant} rides the parse and the fallback's full read: section titles convert, and
   * every index, number, level, and category stays as stored.
   */
  async getSections(
    title: string,
    language: string,
    ctx: ServiceContext,
    variant?: ScriptVariant,
    revisionId?: number,
  ): Promise<{
    title: string;
    matchedTitle?: string;
    pageid: number | undefined;
    revisionId: string | undefined;
    revisionUrl?: string;
    pendingReview?: PendingReview;
    sections: Array<{ index: number; number: string; title: string; level: number }>;
    unindexedHeadings: number;
    categories: string[];
    disambiguation: boolean;
    redirect?: RedirectInfo;
  }> {
    const origin = await this.resolveBaseUrl(language, ctx);
    // prop=tocdata replaces the deprecated prop=sections (same data, renamed/renested fields).
    // redirects resolves aliases (e.g. "NYC" → "New York City") on current reads.
    const parseParams = (lookupTitle: string): Record<string, string> => ({
      action: 'parse',
      ...(revisionId !== undefined ? { oldid: String(revisionId) } : { page: lookupTitle }),
      prop: 'tocdata|categories|properties|revid',
      ...(revisionId === undefined && { redirects: 'true' }),
      ...(variant && { variant }),
    });

    let matchedTitle: string | undefined;
    let raw: ActionSectionsRaw;
    let flagged: FlaggedMeta | undefined;
    if (revisionId !== undefined) {
      raw = await this.actionGet<ActionSectionsRaw>(language, parseParams(title), ctx);
      if (raw.error) throw explicitRevisionError(revisionId, raw.error);
    } else {
      ({ raw, flagged, matchedTitle } = await this.parseCurrentWithFlagged<ActionSectionsRaw>(
        title,
        language,
        parseParams,
        ctx,
      ));
    }

    let ownership: { redirect?: RedirectInfo; matchedTitle?: string } | undefined;
    if (revisionId !== undefined) {
      if (!raw.parse || raw.parse.revid !== revisionId) {
        throw explicitRevisionUnverifiedError(revisionId);
      }
      ownership = await this.verifyRevisionOwnership(
        raw.parse,
        title,
        revisionId,
        language,
        ctx,
        raw.parse,
      );
      matchedTitle ??= ownership.matchedTitle;
    }

    const resolvedTitle = raw.parse?.title ?? matchedTitle ?? title;
    const resolvedRevisionId = raw.parse?.revid !== undefined ? String(raw.parse.revid) : undefined;
    const rawSections = raw.parse?.tocdata?.sections ?? [];
    const pageFacts = {
      categories: (raw.parse?.categories ?? []).flatMap(({ category, hidden }) =>
        category && !hidden ? [category.replaceAll('_', ' ')] : [],
      ),
      disambiguation: raw.parse?.properties?.disambiguation !== undefined,
    };
    const redirect =
      ownership?.redirect ??
      (raw.parse?.redirects?.length ? redirectInfo(raw.parse.redirects, raw.parse) : undefined);

    // Fallback: if tocdata has no rows at all on a current read, derive headers from full-article
    // text. Historical reads never fall back to current getArticleFull, and a table of contents
    // whose rows are all transcluded never comes here either.
    if (rawSections.length === 0) {
      if (revisionId !== undefined) {
        return {
          title: resolvedTitle,
          ...(matchedTitle && { matchedTitle }),
          pageid: raw.parse?.pageid,
          revisionId: resolvedRevisionId,
          ...this.revisionLink(origin, resolvedRevisionId),
          sections: [],
          unindexedHeadings: 0,
          ...pageFacts,
          ...(redirect && { redirect }),
        };
      }
      const fullArticle = await this.getArticleFull(
        matchedTitle ?? title,
        language,
        ctx,
        variant,
        undefined,
        { includeMetadata: false },
      );
      let idx = 0;
      const fallbackSections = [...fullArticle.content.matchAll(HEADING_LINE)].flatMap((m) => {
        const level = m[1]?.length;
        const headingTitle = m[2];
        if (!level || !headingTitle) return [];
        const i = ++idx;
        return [{ index: i, number: String(i), title: headingTitle, level }];
      });
      const reportedId = resolvedRevisionId ?? fullArticle.revisionId;
      const pendingReview = this.buildPendingReview(flagged, reportedId, origin);
      return {
        title: fullArticle.title,
        ...(matchedTitle && { matchedTitle }),
        pageid: fullArticle.pageid,
        revisionId: reportedId,
        ...this.revisionLink(origin, reportedId),
        ...(pendingReview && { pendingReview }),
        sections: fallbackSections,
        unindexedHeadings: 0,
        ...pageFacts,
        ...(redirect && { redirect }),
      };
    }

    const sections = rawSections.flatMap((s) => {
      const index = tocSectionIndex(s.index);
      if (index === undefined) return [];
      return [
        {
          index,
          number: s.number ?? '',
          // `line` is rendered HTML — see tocLineToPlainText for why it is normalized here.
          title: tocLineToPlainText(s.line ?? ''),
          // hLevel is a number under tocdata (prop=sections' level was a string).
          level: s.hLevel ?? 2,
        },
      ];
    });

    const pendingReview =
      revisionId === undefined
        ? this.buildPendingReview(flagged, resolvedRevisionId, origin)
        : undefined;
    return {
      title: resolvedTitle,
      ...(matchedTitle && { matchedTitle }),
      pageid: raw.parse?.pageid,
      revisionId: resolvedRevisionId,
      ...this.revisionLink(origin, resolvedRevisionId),
      ...(pendingReview && { pendingReview }),
      sections,
      unindexedHeadings: rawSections.length - sections.length,
      ...pageFacts,
      ...(redirect && { redirect }),
    };
  }

  /**
   * List language editions available for an article.
   *
   * `redirects` resolves aliases like the other read paths, so an alias returns the target's
   * interwiki links instead of a redirect stub's empty set, and `title` reports the article the
   * links actually belong to.
   *
   * `url` and `editionCode` are omitted for an entry whose host cannot be established — the API
   * left `url` out and the edition registry knows no host for that language code. The subdomain
   * genuinely is not recoverable from the language code for mismatch editions (`gsw` lives on
   * `als`), so an interpolated `https://<code>.wikipedia.org` would be a fabricated host.
   */
  async getLanguages(
    title: string,
    sourceLanguage: string,
    ctx: ServiceContext,
  ): Promise<{
    title: string;
    matchedTitle?: string;
    languages: Array<{
      languageCode: string;
      editionCode?: string;
      title: string;
      url?: string;
    }>;
  }> {
    const queryParams = (lookupTitle: string): Record<string, string> => ({
      action: 'query',
      titles: lookupTitle,
      prop: 'langlinks',
      lllimit: '500',
      llprop: 'url',
      redirects: 'true',
    });

    const raw = await this.actionGet<ActionLangLinksRaw>(sourceLanguage, queryParams(title), ctx);
    if (raw.error) throw actionApiError(raw.error, sourceLanguage, title);

    // Refused before the shape check, since an interwiki title carries no `pages`, and before
    // `missing`, or the entry falls through into "has no other language editions".
    let page = nameablePageEntry(title, raw.query);
    if (!raw.query?.pages) {
      throw serviceUnavailable('Unexpected response shape from Wikipedia langlinks API.');
    }
    let matchedTitle: string | undefined;
    if (!page || isPageMissing(page)) {
      const matched = await this.nearMatchTitle(
        title,
        sourceLanguage,
        ctx,
        triedQueryTitles(raw.query),
      );
      if (!matched) throw articleNotFoundError(title, sourceLanguage);
      const retryRaw = await this.actionGet<ActionLangLinksRaw>(
        sourceLanguage,
        queryParams(matched),
        ctx,
      );
      if (retryRaw.error) throw actionApiError(retryRaw.error, sourceLanguage, title);
      page = nameablePageEntry(matched, retryRaw.query);
      if (!retryRaw.query?.pages) {
        throw serviceUnavailable('Unexpected response shape from Wikipedia langlinks API.');
      }
      if (!page || isPageMissing(page)) {
        throw articleNotFoundError(title, sourceLanguage);
      }
      matchedTitle = matched;
    }

    const langlinks = page.langlinks ?? [];
    // llprop=url normally populates every url, so the registry is consulted only on the rare miss.
    const index = langlinks.some((ll) => !ll.url) ? await this.editionIndex(ctx) : undefined;

    const languages = langlinks.map((ll) => {
      // Own keys only: `ll.lang` is upstream text, and `constructor` would read the prototype.
      const host = index ? indexedHost(index.hosts, ll.lang) : undefined;
      const url =
        ll.url ??
        (host ? `${host}/wiki/${encodeURIComponent(ll.title.replace(/ /g, '_'))}` : undefined);
      // The subdomain that actually serves the edition — the value usable as `language` on other
      // tools. Derived from the real host so it stays correct when the MediaWiki code and the
      // Wikipedia subdomain diverge (e.g. code "gsw" lives on subdomain "als").
      const editionCode = url ? editionCodeFromUrl(url) : undefined;
      return {
        languageCode: ll.lang,
        ...(editionCode && { editionCode }),
        // formatversion=2: title is a plain key, not '*'.
        title: ll.title,
        ...(url && { url }),
      };
    });

    return {
      title: page.title ?? matchedTitle ?? title,
      ...(matchedTitle && { matchedTitle }),
      languages,
    };
  }

  /**
   * Find geotagged Wikipedia articles near a coordinate.
   *
   * `limit` is clamped to {@link GEOSEARCH_MAX_LIMIT}, the ceiling `action=paraminfo` reports for
   * `gslimit` and the ceiling an anonymous caller actually gets — geosearch's `highmax` of 5000
   * needs `apihighlimits`, which this server never holds. Geosearch has no `offset` or `continue`,
   * so the clamp is the entire reachable set.
   *
   * `truncated` is established by requesting one result past the clamp and reporting the overflow,
   * so a match count landing exactly on `limit` is not misreported as truncated. At the upstream
   * ceiling there is no room to probe, and a full page is reported as truncated — nothing further
   * is retrievable there either way.
   *
   * Coordinates and distances are the GeoData tag set on each article itself, not Wikidata's
   * coordinate. Each result's `description` and `wikibase_item` come from the same geosearch run
   * again as a generator in this one request, merged by pageid. The list stays the source of the
   * result set: the generator alone answers in pageid order, and its `coordinates` prop rounds to
   * eight decimals and needs `colimit=max` to report a distance past the tenth page — re-sorting it
   * reproduces the distances but reorders equal-distance ties, which changes which tied article
   * survives the cap.
   */
  async searchNearby(
    latitude: number,
    longitude: number,
    radiusMeters: number,
    limit: number,
    language: string,
    ctx: ServiceContext,
  ): Promise<{
    results: Array<
      {
        title: string;
        pageid: number;
        latitude: number;
        longitude: number;
        distance_meters: number;
      } & PageMeta
    >;
    truncated: boolean;
  }> {
    const cap = Math.min(Math.max(limit, 1), GEOSEARCH_MAX_LIMIT);
    const probe = Math.min(cap + 1, GEOSEARCH_MAX_LIMIT);
    const coord = `${latitude}|${longitude}`;
    const radius = String(Math.min(radiusMeters, GEOSEARCH_MAX_RADIUS_METERS));

    const raw = await this.actionGet<ActionGeoSearchRaw>(
      language,
      {
        action: 'query',
        list: 'geosearch',
        gscoord: coord,
        gsradius: radius,
        gslimit: String(probe),
        // The same search again as a generator, selecting the list's page set with its props. A
        // page the generator does not return simply carries neither field.
        generator: 'geosearch',
        ggscoord: coord,
        ggsradius: radius,
        ggslimit: String(probe),
        prop: 'description|pageprops',
        ppprop: 'wikibase_item',
      },
      ctx,
    );

    if (raw.error) throw actionApiError(raw.error, language);

    const meta = pageMetaById(raw.query?.pages);
    const matches =
      raw.query?.geosearch?.map((r) => ({
        title: r.title,
        pageid: r.pageid,
        latitude: r.lat,
        longitude: r.lon,
        distance_meters: r.dist,
        ...meta.get(r.pageid),
      })) ?? [];

    return {
      results: matches.slice(0, cap),
      // Filling the probe means more may exist. At the ceiling the probe equals the cap, so a full
      // page reports truncated — correct either way, since nothing past it is retrievable.
      truncated: matches.length >= probe,
    };
  }

  /** Validate language syntax (when composing hosts) and reject blank or illegal titles. */
  private assertTitleAndLanguage(title: string, language: string): void {
    if (!this.baseUrl) assertStructuralLanguage(language);
    if (isBlankTitle(title)) {
      throw notFound(
        'Article title must not be blank. Provide a title, or use wikipedia_search_articles to find one.',
        {
          reason: 'not_found',
          recovery: {
            hint: 'Provide a non-empty article title, or use wikipedia_search_articles to discover one.',
          },
        },
      );
    }
    if (isInvalidTitle(title)) {
      throw invalidTitleError(title);
    }
  }

  /**
   * Fetch daily or monthly per-article pageview counts from the Wikimedia Analytics Pageviews API.
   *
   * Pre-validates host eligibility, language, title, and date range, then queries the Action API
   * (`action=query&titles=…`, with `redirects=true` when `followRedirects` is true) before hitting
   * `wikimedia.org`. When `followRedirects` is true (default), missing pages fail `not_found`,
   * redirects route to the canonical article whose views Analytics tracks, and a followed redirect
   * runs a concurrent best-effort move-log check (`list=logevents&letype=move`) to flag pre-move
   * views left under `redirectedFrom`. When `followRedirects` is false, MediaWiki normalization
   * and script conversion still apply, redirects are not followed, and a missing page (`missing:
   * true`) still queries Analytics and sets `titleMissing: true`.
   */
  async getPageviews(query: PageviewsQuery, ctx: ServiceContext): Promise<PageviewsResult> {
    if (this.baseUrl && !isWikimediaWikipediaHost(this.baseUrl)) {
      throw invalidRequest(
        'Pageview counts are unavailable for the configured WIKIPEDIA_BASE_URL because Wikimedia Analytics only serves *.wikipedia.org editions.',
        { reason: 'pageviews_unavailable' },
      );
    }

    const { title, language, start, end, granularity, access, agent } = query;
    const followRedirects = query.followRedirects ?? true;
    this.assertTitleAndLanguage(title, language);

    const dateCheck = validatePageviewDateRange(start, end, granularity);
    if (!dateCheck.ok) {
      throw validationError(dateCheck.message, {
        reason: 'invalid_date_range',
        start,
        end,
        granularity,
      });
    }

    const base = await this.resolveBaseUrl(language, ctx);
    const project = projectFromBaseUrl(base);
    if (!project) {
      throw invalidRequest(
        'Pageview counts are unavailable for this host because Wikimedia Analytics only serves *.wikipedia.org editions.',
        { reason: 'pageviews_unavailable' },
      );
    }

    const resolved = await this.actionGet<ActionTitleResolveRaw>(
      language,
      { action: 'query', titles: title, ...(followRedirects && { redirects: 'true' }) },
      ctx,
    );
    if (resolved.error) throw actionApiError(resolved.error, language, title);
    if (!resolved.query) {
      throw serviceUnavailable('Unexpected response shape from Wikipedia query API.');
    }

    let resolvedQuery = resolved.query;
    let page = nameablePageEntry(title, resolvedQuery);
    let pageMissing = isPageMissing(page);
    let matchedTitle: string | undefined;
    if (!followRedirects) {
      if (!page) throw articleNotFoundError(title, language);
    } else if (!page || pageMissing) {
      const matched = await this.nearMatchTitle(
        title,
        language,
        ctx,
        triedQueryTitles(resolvedQuery),
      );
      if (!matched) throw articleNotFoundError(title, language);
      const retryResolved = await this.actionGet<ActionTitleResolveRaw>(
        language,
        { action: 'query', titles: matched, redirects: 'true' },
        ctx,
      );
      if (retryResolved.error) throw actionApiError(retryResolved.error, language, title);
      if (!retryResolved.query) {
        throw serviceUnavailable('Unexpected response shape from Wikipedia query API.');
      }
      page = nameablePageEntry(matched, retryResolved.query);
      pageMissing = isPageMissing(page);
      if (!page || pageMissing) throw articleNotFoundError(title, language);
      resolvedQuery = retryResolved.query;
      matchedTitle = matched;
    }

    const resolvedTitle = page.title ?? ((matchedTitle ?? title).split('#', 1)[0] ?? title).trim();
    const redirectedFrom = followRedirects
      ? redirectInfo(resolvedQuery.redirects).redirected_from
      : undefined;
    const encodedArticle = encodePageviewsArticle(resolvedTitle);
    const analyticsUrl = `${ANALYTICS_PAGEVIEWS_BASE}/${project}/${access}/${agent}/${encodedArticle}/${granularity}/${dateCheck.startCompact}/${dateCheck.endCompact}`;

    const stopMoveLookup = new AbortController();
    let analytics: AnalyticsPageviewsRaw | 'not_found';
    let movedOn: string | undefined;
    try {
      // Analytics returns 404 when an existing article has no recorded views for the window; list
      // 404 as expected so the transport logs it at debug instead of error.
      const analyticsPromise = this.apiGet<AnalyticsPageviewsRaw>(
        analyticsUrl,
        'WikipediaService.getPageviews',
        'Analytics Pageviews API',
        ctx,
        { expectedStatuses: [404] },
      ).catch((err: unknown) => {
        if (ctx.signal?.aborted) throw err;
        if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
          return 'not_found' as const;
        }
        throw err;
      });

      const movePromise = redirectedFrom
        ? this.lookupRecentMove(
            redirectedFrom,
            resolvedTitle,
            language,
            start,
            ctx,
            stopMoveLookup.signal,
          )
        : Promise.resolve(undefined);

      [analytics, movedOn] = await Promise.all([analyticsPromise, movePromise]);
    } finally {
      stopMoveLookup.abort();
    }

    const baseResult = {
      title: resolvedTitle,
      ...(matchedTitle && { matchedTitle }),
      ...(redirectedFrom && { redirectedFrom }),
      language,
      project,
      access,
      agent,
      granularity,
      start,
      end,
      partialMonthlyEdges: dateCheck.partialMonthlyEdges,
      ...(movedOn && { movedOn }),
      ...(pageMissing && { titleMissing: true }),
    };

    if (analytics === 'not_found') {
      return { ...baseResult, total: 0, items: [], noViews: true };
    }

    if (!Array.isArray(analytics.items)) {
      throw serviceUnavailable('Unexpected response shape from Wikimedia Analytics Pageviews API.');
    }

    const normalized = normalizePageviewsItems(analytics.items);
    return {
      ...baseResult,
      total: normalized.total,
      ...(normalized.peak && { peak: normalized.peak }),
      items: normalized.items,
      noViews: normalized.items.length === 0,
    };
  }

  /**
   * Best-effort lookup of whether `redirectedFrom` was moved to `resolvedTitle` on or after
   * `start`. One `list=logevents&letype=move` attempt under {@link PAGE_META_TIMEOUT_MS} and no
   * retries; any upstream or shape failure degrades to `undefined`, while caller cancellation
   * propagates and `stop` cancels an in-flight lookup if the Analytics request fails first.
   */
  private async lookupRecentMove(
    redirectedFrom: string,
    resolvedTitle: string,
    language: string,
    start: string,
    ctx: ServiceContext,
    stop: AbortSignal,
  ): Promise<string | undefined> {
    const degrade = (detail: string): undefined => {
      logger.warning(
        'Wikipedia move-log lookup failed; returning pageviews without move notice.',
        withExtra(ctx, { error: detail }),
      );
      return;
    };

    let body: ActionMoveLogRaw;
    try {
      body = await this.actionGet<ActionMoveLogRaw>(
        language,
        {
          action: 'query',
          list: 'logevents',
          letype: 'move',
          letitle: redirectedFrom,
          leend: `${start}T00:00:00Z`,
          lelimit: '50',
        },
        { ...ctx, signal: ctx.signal ? AbortSignal.any([ctx.signal, stop]) : stop },
        { timeoutMs: PAGE_META_TIMEOUT_MS, maxRetries: 0 },
      );
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      if (stop.aborted) return;
      if (err instanceof McpError) return degrade(err.message);
      throw err;
    }

    if (body.error) return degrade(body.error.info ?? body.error.code ?? 'unknown API error');
    const events = body.query?.logevents;
    if (!Array.isArray(events)) {
      return degrade('The move-log lookup response had an unexpected shape.');
    }
    return findRecentMoveDate(events, resolvedTitle, start);
  }

  /**
   * Fetch the most-viewed pages for a day (`YYYY-MM-DD`) or completed month (`YYYY-MM`) from the
   * Wikimedia Analytics Pageviews `metrics/pageviews/top` endpoint.
   *
   * Shares host gating (`pageviews_unavailable`) and edition project derivation with
   * {@link getPageviews}. An explicit `date` is pre-validated and makes 1 upstream request,
   * mapping 404 (including today UTC or an incomplete current month) to `invalid_date_range`. An
   * omitted or blank `date` tries yesterday UTC and steps back 1 day on 404 at most twice (≤3
   * requests total under one shared {@link REQUEST_DEADLINE_MS} budget), failing retryable
   * `ServiceUnavailable` if all three days return 404.
   */
  async getMostViewed(query: MostViewedQuery, ctx: ServiceContext): Promise<MostViewedResult> {
    if (this.baseUrl && !isWikimediaWikipediaHost(this.baseUrl)) {
      throw invalidRequest(
        'Most-viewed rankings are unavailable for the configured WIKIPEDIA_BASE_URL because Wikimedia Analytics only serves *.wikipedia.org editions.',
        { reason: 'pageviews_unavailable' },
      );
    }

    const { language, access, offset } = query;
    const requestedLimit = query.limit;
    const appliedLimit = Math.min(requestedLimit, MOST_VIEWED_MAX_LIMIT);
    const rawDate = query.date || undefined;

    if (!this.baseUrl) assertStructuralLanguage(language);

    const now = Date.now();
    const parsedExplicit = rawDate !== undefined ? parseMostViewedDate(rawDate, now) : undefined;
    if (parsedExplicit && !parsedExplicit.ok) {
      throw validationError(parsedExplicit.message, {
        reason: 'invalid_date_range',
        date: rawDate,
      });
    }

    const base = await this.resolveBaseUrl(language, ctx);
    const project = projectFromBaseUrl(base);
    if (!project) {
      throw invalidRequest(
        'Most-viewed rankings are unavailable for this host because Wikimedia Analytics only serves *.wikipedia.org editions.',
        { reason: 'pageviews_unavailable' },
      );
    }

    let analytics: AnalyticsMostViewedRaw | undefined;
    let resolvedDate: string | undefined;
    const skippedDates: string[] = [];

    if (parsedExplicit?.ok) {
      resolvedDate = parsedExplicit.date;
      const analyticsUrl = `${ANALYTICS_TOP_BASE}/${project}/${access}/${parsedExplicit.pathSegment}`;
      try {
        analytics = await this.apiGet<AnalyticsMostViewedRaw>(
          analyticsUrl,
          'WikipediaService.getMostViewed',
          'Analytics Pageviews API',
          ctx,
          { expectedStatuses: [404] },
        );
      } catch (err) {
        ctx.signal?.throwIfAborted();
        if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
          const detail =
            parsedExplicit.kind === 'monthly'
              ? `No most-viewed ranking is available for ${project} (${access}) for month "${parsedExplicit.date}". Wikimedia Analytics only publishes monthly rankings after a month has ended (earliest ${PAGEVIEW_EARLIEST_MONTH}).`
              : `No most-viewed ranking is available for ${project} (${access}) on "${parsedExplicit.date}". Today (UTC) and very recent days may not be published yet, or this edition has no ranked data for that date (earliest ${PAGEVIEW_EARLIEST_DATE}).`;
          throw validationError(detail, {
            reason: 'invalid_date_range',
            date: parsedExplicit.date,
          });
        }
        throw err;
      }
    } else {
      const candidates = [1, 2, 3].map((daysAgo) => {
        const iso = new Date(now - daysAgo * 86_400_000).toISOString().slice(0, 10);
        return { date: iso, pathSegment: iso.replaceAll('-', '/') };
      });
      const startedAt = Date.now();

      for (const candidate of candidates) {
        ctx.signal?.throwIfAborted();
        const left = startedAt + REQUEST_DEADLINE_MS - Date.now();
        if (left <= 0) {
          throw timeout('Wikimedia Analytics top-articles lookup exceeded the request deadline.');
        }
        const analyticsUrl = `${ANALYTICS_TOP_BASE}/${project}/${access}/${candidate.pathSegment}`;
        try {
          analytics = await this.apiGet<AnalyticsMostViewedRaw>(
            analyticsUrl,
            'WikipediaService.getMostViewed',
            'Analytics Pageviews API',
            ctx,
            { expectedStatuses: [404], deadlineMs: left },
          );
          resolvedDate = candidate.date;
          break;
        } catch (err) {
          ctx.signal?.throwIfAborted();
          if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
            skippedDates.push(candidate.date);
            continue;
          }
          throw err;
        }
      }

      if (!analytics || !resolvedDate) {
        throw serviceUnavailable(
          `Wikimedia Analytics has not published most-viewed rankings for ${project} (${access}) for the last three UTC days (${skippedDates.join(', ')}).`,
          {
            project,
            access,
            triedDates: skippedDates,
            retryable: true,
            recovery: {
              hint: 'Retry later once daily Analytics data is published, or pass an explicit historical date (YYYY-MM-DD) or completed month (YYYY-MM).',
            },
          },
        );
      }
    }

    const firstItem = Array.isArray(analytics.items) ? analytics.items[0] : undefined;
    if (!firstItem || typeof firstItem !== 'object' || !Array.isArray(firstItem.articles)) {
      throw serviceUnavailable(
        'Unexpected response shape from Wikimedia Analytics top-articles API.',
      );
    }

    const allArticles = normalizeMostViewedArticles(firstItem.articles);
    const total = allArticles.length;
    const articles = allArticles.slice(offset, offset + appliedLimit);
    const nextOffset = offset + articles.length < total ? offset + articles.length : undefined;

    return {
      project,
      language,
      date: resolvedDate,
      access,
      articles,
      total,
      ...(nextOffset !== undefined && { nextOffset }),
      requestedLimit,
      appliedLimit,
      ...(skippedDates.length > 0 && { skippedDates }),
    };
  }

  /** Compare the exact ordered pair and verify its common page before exposing any source. */
  async compareRevisions(query: RevisionComparisonQuery, ctx: ServiceContext) {
    const { title, language, toRevisionId } = query;
    this.assertTitleAndLanguage(title, language);
    const deadline = AbortSignal.timeout(REQUEST_DEADLINE_MS);
    const request = {
      ...ctx,
      signal: ctx.signal ? AbortSignal.any([ctx.signal, deadline]) : deadline,
    };
    const result = await fetchRevisionComparison(query, request, (params) =>
      this.actionGet<unknown>(language, params, request),
    );
    const { matchedTitle } = await this.verifyRevisionOwnership(
      result,
      title,
      toRevisionId,
      language,
      request,
      undefined,
      'compare',
    );
    return {
      ...result,
      ...(matchedTitle && { matchedTitle }),
      ...(!this.baseUrl && {
        url: articleUrl(await this.resolveBaseUrl(language, request), result.title),
      }),
    };
  }

  /**
   * List revision history metadata or UTC period edit counts for a Wikipedia article via the
   * Action API `prop=revisions|info`.
   *
   * Validates `language`, `title`, date bounds, and opaque cursors before fetching, follows
   * redirects and near-match fallback, and maps upstream `badcontinue` / `badtimestamp` errors to
   * typed validation reasons. When `countBy` is set, ignores `limit` and pages up to
   * {@link REVISION_COUNT_MAX_REQUESTS} timestamp requests (500 revisions/page) under a shared
   * deadline and `ctx.signal`, holding back any partial trailing period when ≥2 periods exist so
   * no period splits across cursor pages.
   */
  async getRevisions(query: RevisionsQuery, ctx: ServiceContext): Promise<RevisionsResult> {
    const { title, language, direction, countBy } = query;
    const filters = {
      ...(query.user && { user: query.user }),
      ...(query.tag && { tag: query.tag }),
    };
    const upstreamFilters = {
      ...(filters.user && { rvuser: filters.user }),
      ...(filters.tag && { rvtag: filters.tag }),
    };
    const requestedLimit = query.limit;
    const appliedLimit = countBy ? PAGE_MAX_LIMIT : Math.min(requestedLimit, PAGE_MAX_LIMIT);

    this.assertTitleAndLanguage(title, language);

    const range = parseRevisionDateRange(query.start, query.end);
    if (!range.ok) {
      throw validationError(range.message, {
        reason: 'invalid_date_range',
        ...(query.start !== undefined && { start: query.start }),
        ...(query.end !== undefined && { end: query.end }),
      });
    }

    const selection = {
      ...filters,
      language,
      direction,
      ...(range.start && { start: range.start }),
      ...(range.end && { end: range.end }),
    };
    const cursor = query.cursor || undefined;
    let decodedCountCursor: DecodedRevisionsCountCursor | undefined;
    let rowRvContinue: string | undefined;
    if (cursor) {
      const binding = { title, ...selection };
      if (countBy) {
        decodedCountCursor = decodeRevisionsCountCursor(cursor, { ...binding, countBy }, ctx);
      } else {
        rowRvContinue = decodeRevisionsCursor(cursor, binding, ctx);
      }
    }

    const bounds = countBy
      ? mapCountRevisionBounds(
          direction,
          range.start,
          range.end,
          decodedCountCursor?.mode === 'boundary' ? decodedCountCursor.resumeAt : undefined,
        )
      : mapRevisionBounds(direction, range.start, range.end);

    const initialRvContinue = countBy
      ? decodedCountCursor?.mode === 'continue'
        ? decodedCountCursor.rvcontinue
        : undefined
      : rowRvContinue;

    const params: Record<string, string> = {
      action: 'query',
      titles: title,
      prop: range.empty ? 'info' : 'revisions|info',
      inprop: 'url',
      redirects: 'true',
      ...(!range.empty && {
        rvprop: countBy ? 'timestamp' : 'ids|timestamp|user|comment|size|flags|tags',
        ...upstreamFilters,
        rvdir: direction,
        rvlimit: String(appliedLimit),
        ...bounds,
        ...(initialRvContinue && { rvcontinue: initialRvContinue }),
      }),
    };

    const checkRevisionsError = (rawBody: ActionRevisionsRaw) => {
      if (!rawBody.error) return;
      if (rawBody.error.code === 'baduser') {
        throw validationError('Wikipedia rejected the editor name in user.', {
          reason: 'invalid_user',
          upstreamCode: rawBody.error.code,
        });
      }
      if (rawBody.error.code === 'badcontinue') {
        throw validationError(
          `Wikipedia rejected the revisions cursor: ${rawBody.error.info ?? rawBody.error.code}`,
          { reason: 'invalid_cursor', upstreamCode: rawBody.error.code },
        );
      }
      if (rawBody.error.code === 'badtimestamp') {
        throw validationError(
          `Wikipedia rejected the date range timestamp: ${rawBody.error.info ?? rawBody.error.code}`,
          { reason: 'invalid_date_range', upstreamCode: rawBody.error.code },
        );
      }
      throw actionApiError(rawBody.error, language, title);
    };

    const deadlineAt = countBy && !range.empty ? Date.now() + REQUEST_DEADLINE_MS : undefined;
    const nextRequestOptions = (): { deadlineMs?: number } => {
      ctx.signal?.throwIfAborted();
      if (deadlineAt === undefined) return {};
      const left = deadlineAt - Date.now();
      if (left <= 0) {
        throw timeout('Wikipedia revisions count exceeded the request deadline.');
      }
      return { deadlineMs: left };
    };

    let raw = await this.actionGet<ActionRevisionsRaw>(language, params, ctx, nextRequestOptions());
    checkRevisionsError(raw);
    if (!raw.query) {
      throw serviceUnavailable('Unexpected response shape from Wikipedia revisions API.');
    }

    let rawQuery = raw.query;
    let page = nameablePageEntry(title, rawQuery);
    let matchedTitle: string | undefined;
    if (!page || isPageMissing(page)) {
      const matched = await this.nearMatchTitle(title, language, ctx, triedQueryTitles(rawQuery));
      if (!matched) throw articleNotFoundError(title, language);
      const retryRaw = await this.actionGet<ActionRevisionsRaw>(
        language,
        { ...params, titles: matched },
        ctx,
        nextRequestOptions(),
      );
      checkRevisionsError(retryRaw);
      if (!retryRaw.query) {
        throw serviceUnavailable('Unexpected response shape from Wikipedia revisions API.');
      }
      page = nameablePageEntry(matched, retryRaw.query);
      if (!page || isPageMissing(page)) {
        throw articleNotFoundError(title, language);
      }
      raw = retryRaw;
      rawQuery = retryRaw.query;
      matchedTitle = matched;
    }

    const resolvedTitle = page.title ?? ((matchedTitle ?? title).split('#', 1)[0] ?? title).trim();
    const redirect = redirectInfo(rawQuery.redirects);
    const baseResult = {
      ...selection,
      title: resolvedTitle,
      ...(matchedTitle && { matchedTitle }),
      ...(page.pageid !== undefined && { pageid: page.pageid }),
      ...(page.fullurl && { url: page.fullurl }),
      ...(redirect.redirected_from && { redirectedFrom: redirect.redirected_from }),
      ...(redirect.redirect_section && { redirectSection: redirect.redirect_section }),
      requestedLimit,
      appliedLimit,
    };
    const cursorTarget = {
      ...selection,
      title,
      ...(resolvedTitle !== title && { resolvedTitle }),
    };

    if (countBy) {
      if (range.empty) {
        return {
          ...baseResult,
          countBy,
          totalEdits: 0,
          counts: [],
          revisions: [],
        };
      }

      const buckets = new Map<string, number>();
      accumulateRevisionCounts(page.revisions ?? [], countBy, buckets);

      let nextRvContinue = raw.continue?.rvcontinue;
      let prevRvContinue = initialRvContinue;
      if (nextRvContinue && nextRvContinue === prevRvContinue) {
        throw serviceUnavailable(
          'Wikipedia revisions API returned a duplicate continuation token.',
        );
      }
      let requestsMade = 1;

      while (nextRvContinue && requestsMade < REVISION_COUNT_MAX_REQUESTS) {
        prevRvContinue = nextRvContinue;
        const followUpParams: Record<string, string> = {
          action: 'query',
          titles: resolvedTitle,
          prop: 'revisions',
          redirects: 'true',
          rvprop: 'timestamp',
          rvdir: direction,
          ...upstreamFilters,
          rvlimit: String(PAGE_MAX_LIMIT),
          ...bounds,
          rvcontinue: nextRvContinue,
        };

        const nextRaw = await this.actionGet<ActionRevisionsRaw>(
          language,
          followUpParams,
          ctx,
          nextRequestOptions(),
        );
        checkRevisionsError(nextRaw);
        if (!nextRaw.query) {
          throw serviceUnavailable('Unexpected response shape from Wikipedia revisions API.');
        }
        const nextPage = nameablePageEntry(resolvedTitle, nextRaw.query);
        if (!nextPage || isPageMissing(nextPage)) {
          throw articleNotFoundError(title, language);
        }
        accumulateRevisionCounts(nextPage.revisions ?? [], countBy, buckets);
        nextRvContinue = nextRaw.continue?.rvcontinue;
        if (nextRvContinue && nextRvContinue === prevRvContinue) {
          throw serviceUnavailable(
            'Wikipedia revisions API returned a duplicate continuation token.',
          );
        }
        requestsMade += 1;
      }

      const counts: RevisionCountBucket[] = [];
      let totalEdits = 0;
      for (const [date, edits] of buckets) {
        counts.push({ date, edits });
        totalEdits += edits;
      }

      let nextCursor: string | undefined;
      let countPeriodPartial: boolean | undefined;

      if (nextRvContinue) {
        if (counts.length >= 2) {
          const trailing = counts.pop();
          if (trailing) {
            totalEdits -= trailing.edits;
            nextCursor = encodeRevisionsCountCursor({
              ...cursorTarget,
              countBy,
              resumeAt: periodResumeBoundary(trailing.date, countBy, direction),
              limit: PAGE_MAX_LIMIT,
            });
          }
        } else {
          countPeriodPartial = counts.length === 1;
          nextCursor = encodeRevisionsCountCursor({
            ...cursorTarget,
            countBy,
            rvcontinue: nextRvContinue,
            limit: PAGE_MAX_LIMIT,
          });
        }
      }

      return {
        ...baseResult,
        countBy,
        totalEdits,
        counts,
        ...(countPeriodPartial && { countPeriodPartial }),
        revisions: [],
        ...(nextCursor && { nextCursor }),
      };
    }

    const revisions = normalizeRevisionEntries(page.revisions ?? []);
    const nextRvContinue = raw.continue?.rvcontinue;
    const nextCursor = nextRvContinue
      ? encodeRevisionsCursor({
          ...cursorTarget,
          rvcontinue: nextRvContinue,
          limit: appliedLimit,
        })
      : undefined;

    return {
      ...baseResult,
      revisions,
      ...(nextCursor && { nextCursor }),
    };
  }
}

// ---------------------------------------------------------------------------
// Init/accessor pattern
// ---------------------------------------------------------------------------

let _service: WikipediaService | undefined;

export function initWikipediaService(
  config: AppConfig,
  storage: StorageService,
  userAgent: string,
  baseUrl?: string,
): void {
  _service = new WikipediaService(config, storage, userAgent, baseUrl);
}

export function getWikipediaService(): WikipediaService {
  if (!_service) {
    throw new Error('WikipediaService not initialized — call initWikipediaService() in setup()');
  }
  return _service;
}

/**
 * Report whether `title` is blank or whitespace-only — the signal a tool handler uses to reject it
 * with the typed `not_found` contract before any network call. A blank title otherwise leaks an
 * inconsistent generic upstream error that varies by endpoint (an absent `query` object, an
 * `invalidtitle` API error, or a 403 whose raw message carries the fetch URL); the pre-fetch guard
 * normalizes all of them to one typed result, mirroring how `WikipediaService.isUnknownEdition`
 * pre-validates language codes in-handler.
 */
export function isBlankTitle(title: string): boolean {
  return !title.trim();
}

/**
 * Characters MediaWiki's `$wgLegalTitleChars` excludes, minus `#`: the fragment is stripped before
 * the title is resolved, so `Python (programming language)#History` names a real page on every
 * read path and rejecting it would be a regression.
 */
const ILLEGAL_TITLE_CHARS = /[<>[\]{}]/;

/**
 * `|` separates titles in the Action API's `titles` parameter, so `Cat|Dog` is two lookups rather
 * than one bad title: the request succeeds and the reader takes the first page, answering about
 * `Cat` a question that was asked about neither article.
 */
const MULTI_TITLE_SEPARATOR = '|';

/** A percent escape, which MediaWiki decodes rather than reads — a bare `%` stays legal. */
const PERCENT_ESCAPE = /%[0-9a-f]{2}/i;

/** Three or more tildes, MediaWiki's signature magic. Two are legal. */
const MAGIC_TILDES = /~~~/;

/** The relative-path segments MediaWiki refuses: a leading, embedded, or trailing `.` or `..`. */
const RELATIVE_PATH_SEGMENT = /^\.{1,2}(?:\/|$)|\/\.{1,2}(?:\/|$)/;

/**
 * Report whether `title` names no page MediaWiki can address — the signal a tool handler uses to
 * reject it with the typed `invalid_title` contract before any network call, alongside
 * {@link isBlankTitle}.
 *
 * The guard runs at the handler edge because the upstream shapes disagree: `action=query` answers
 * with an `invalid: true` page entry, `action=parse` with an `invalidtitle` error code, and REST
 * with a 403 or a 500 — while `|` produces no error at all and silently returns a different
 * article. One pre-fetch check normalizes all four.
 *
 * Coverage is MediaWiki's whole page-name rule, not only the characters that motivated it: percent
 * escapes, magic tildes, and relative paths are `invalid: true` upstream exactly as `A<B` is, so
 * excluding them would leave the same "exists but has no readable content" claim in place for
 * `A%41B` and `./Cat`.
 */
export function isInvalidTitle(title: string): boolean {
  return (
    ILLEGAL_TITLE_CHARS.test(title) ||
    title.includes(MULTI_TITLE_SEPARATOR) ||
    PERCENT_ESCAPE.test(title) ||
    MAGIC_TILDES.test(title) ||
    RELATIVE_PATH_SEGMENT.test(title)
  );
}
