/**
 * @fileoverview Linear-time inline CSS `style` attribute parser and cascade helpers shared by the
 * article HTML renderer and the content-warning banner extractor.
 * @module services/wikipedia/inline-style
 */

import { decodeEntities } from './text-characters.js';

/** Fast pre-check so open tags without a `style` attribute skip attribute scanning. */
const STYLE_ATTR_HINT = /style\s*=/i;

/** Trailing CSS `!important` flag (optional whitespace between `!` and `important`). */
const IMPORTANT_SUFFIX = /!\s*important$/i;

/** Negative CSS numeric length or percentage (validated separately to reject `-0` forms). */
const NEGATIVE_LENGTH = /^-\s*(\d+(?:\.\d+)?|\.\d+)(?:[a-z%]+)?$/i;

/** Zero CSS length or percentage (`0`, `0px`, `0.0em`, `.0em`). */
const ZERO_CSS_LENGTH = /^(?:0+(?:\.0+)?|\.0+)(?:[a-z%]+)?$/i;

/** Winning declaration for one CSS property after cascade evaluation. */
interface WinningDeclaration {
  important: boolean;
  value: string;
}

/** Parsed inline style state for one HTML open tag. */
interface ParsedInlineStyle {
  /** Winning declaration per lowercased exact property name (`text-decoration-line` folds into `text-decoration`). */
  declarations: Map<string, WinningDeclaration>;
  /** Whether any `display` declaration in the style attribute set `none`. */
  sawDisplayNone: boolean;
}

/** ASCII whitespace per HTML/CSS tokenization (` `, `\t`, `\n`, `\f`, `\r`). */
function isAsciiSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d;
}

/**
 * Read the first matching HTML attribute and decode its value exactly once in a linear pass.
 *
 * Matches the exact lowercase name (never a data attribute or text quoted inside another attribute)
 * with double-quoted, single-quoted, or unquoted values.
 */
export function htmlAttribute(openTag: string, attribute: string): string | undefined {
  const len = openTag.length;
  let i = openTag[0] === '<' ? 1 : 0;

  // Skip tag name.
  while (
    i < len &&
    !isAsciiSpace(openTag.charCodeAt(i)) &&
    openTag[i] !== '>' &&
    openTag[i] !== '/'
  ) {
    i++;
  }

  while (i < len) {
    while (i < len && (isAsciiSpace(openTag.charCodeAt(i)) || openTag[i] === '/')) i++;
    if (i >= len || openTag[i] === '>') break;

    const nameStart = i;
    while (
      i < len &&
      !isAsciiSpace(openTag.charCodeAt(i)) &&
      openTag[i] !== '=' &&
      openTag[i] !== '>' &&
      openTag[i] !== '/'
    ) {
      i++;
    }
    const name = openTag.slice(nameStart, i).toLowerCase();
    while (i < len && isAsciiSpace(openTag.charCodeAt(i))) i++;

    let value: string | undefined;
    if (i < len && openTag[i] === '=') {
      i++;
      while (i < len && isAsciiSpace(openTag.charCodeAt(i))) i++;
      if (i < len && (openTag[i] === '"' || openTag[i] === "'")) {
        const quote = openTag[i] as string;
        i++;
        const close = openTag.indexOf(quote, i);
        if (close < 0) {
          value = openTag.slice(i);
          i = len;
        } else {
          value = openTag.slice(i, close);
          i = close + 1;
        }
      } else {
        const valStart = i;
        while (i < len && !isAsciiSpace(openTag.charCodeAt(i)) && openTag[i] !== '>') i++;
        let valEnd = i;
        if (valEnd > valStart && openTag[valEnd - 1] === '/' && openTag[valEnd] === '>') {
          valEnd--;
        }
        value = openTag.slice(valStart, valEnd);
      }
    }

    if (name === attribute) return value === undefined ? undefined : decodeEntities(value);
  }
  return undefined;
}

/**
 * Strip CSS `/* ... *\/` comments in one linear pass, replacing each comment with a single space so
 * tokens separated by a comment (`underline/*c*\/overline`) never merge into one identifier. An
 * unclosed comment runs to the end of `css`, matching CSS tokenization.
 */
function stripCssComments(css: string): string {
  let open = css.indexOf('/*');
  if (open < 0) return css;
  let out = '';
  let cursor = 0;
  while (open >= 0) {
    out += `${css.slice(cursor, open)} `;
    const close = css.indexOf('*/', open + 2);
    if (close < 0) return out;
    cursor = close + 2;
    open = css.indexOf('/*', cursor);
  }
  return out + css.slice(cursor);
}

/** Split a CSS declaration list on top-level `;` (outside quotes and parentheses) in linear time. */
function splitDeclarations(css: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote = '';
  let parenDepth = 0;

  for (let i = 0; i < css.length; i++) {
    const ch = css[i] as string;
    if (quote) {
      if (ch === '\\' && i + 1 < css.length) i++;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      parenDepth++;
    } else if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
    } else if (ch === ';' && parenDepth === 0) {
      parts.push(css.slice(start, i));
      start = i + 1;
    }
  }
  if (start < css.length) parts.push(css.slice(start));
  return parts;
}

/** Split a CSS value on top-level ASCII whitespace, keeping `(...)` function arguments intact. */
function topLevelWhitespaceTokens(value: string): string[] {
  const tokens: string[] = [];
  let start = -1;
  let parenDepth = 0;

  for (let i = 0; i < value.length; i++) {
    const ch = value[i] as string;
    if (ch === '(') {
      if (start < 0) start = i;
      parenDepth++;
    } else if (ch === ')') {
      if (parenDepth > 0) parenDepth--;
    } else if (parenDepth === 0 && isAsciiSpace(value.charCodeAt(i))) {
      if (start >= 0) {
        tokens.push(value.slice(start, i));
        start = -1;
      }
    } else if (start < 0) {
      start = i;
    }
  }
  if (start >= 0) tokens.push(value.slice(start));
  return tokens;
}

/**
 * Parse and evaluate the CSS declaration cascade of `openTag`'s inline `style` attribute.
 *
 * Last `!important` declaration wins over all plain declarations; otherwise the last plain
 * declaration wins. Empty values are ignored. `text-decoration` and `text-decoration-line` share
 * one cascade slot so later shorthand/longhand resets (`text-decoration: overline;
 * text-decoration-line: none` and vice versa) resolve per CSS Text Decoration rules.
 */
function parseInlineStyle(openTag: string): ParsedInlineStyle | undefined {
  if (!STYLE_ATTR_HINT.test(openTag)) return undefined;
  const raw = htmlAttribute(openTag, 'style');
  if (!raw) return undefined;

  const cleaned = stripCssComments(raw);
  const declarations = new Map<string, WinningDeclaration>();
  let sawDisplayNone = false;

  for (const decl of splitDeclarations(cleaned)) {
    const colon = decl.indexOf(':');
    if (colon < 0) continue;

    const property = decl.slice(0, colon).trim().toLowerCase();
    if (!property) continue;

    let value = decl.slice(colon + 1).trim();
    let important = false;
    const imp = IMPORTANT_SUFFIX.exec(value);
    if (imp) {
      important = true;
      value = value.slice(0, imp.index).trim();
    }
    if (!value) continue;

    const normalized = value.toLowerCase();
    if (property === 'display' && normalized === 'none') sawDisplayNone = true;

    const slot = property === 'text-decoration-line' ? 'text-decoration' : property;
    const existing = declarations.get(slot);
    if (important || !existing?.important) {
      declarations.set(slot, { important, value: normalized });
    }
  }

  return { declarations, sawDisplayNone };
}

/** Whether `openTag`'s winning inline `display` declaration is `none`. */
export function isHiddenByInlineStyle(openTag: string): boolean {
  return parseInlineStyle(openTag)?.declarations.get('display')?.value === 'none';
}

/**
 * Whether `openTag`'s inline `style` declared `display: none` but a winning declaration overrode it
 * to a visible `display` value (the pattern emitted by `{{overset}}`, `{{underset}}`, and their
 * non-English equivalents).
 */
export function hasOverriddenDisplayNone(openTag: string): boolean {
  const parsed = parseInlineStyle(openTag);
  if (!parsed?.sawDisplayNone) return false;
  const winning = parsed.declarations.get('display')?.value;
  return winning !== undefined && winning !== 'none';
}

/** Whether `openTag`'s winning inline `display` declaration is `block`. */
export function isBlockDisplay(openTag: string): boolean {
  return parseInlineStyle(openTag)?.declarations.get('display')?.value === 'block';
}

/**
 * Whether `openTag` is styled as an inline-block stack with a strictly negative `margin-bottom`
 * (`{{nuclide}}`, `{{chem}}`, `{{su}}`, `{{subatomic particle}}`, `{{val}}`, French `{{Nucléide}}`).
 * Rejects `-0` forms (`-0`, `-0px`, `-0.0em`).
 */
export function isNegativeMarginInlineBlock(openTag: string): boolean {
  const parsed = parseInlineStyle(openTag);
  if (!parsed) return false;
  if (parsed.declarations.get('display')?.value !== 'inline-block') return false;
  const marginBottom = parsed.declarations.get('margin-bottom')?.value;
  if (!marginBottom) return false;
  const match = NEGATIVE_LENGTH.exec(marginBottom);
  return match !== null && /[1-9]/.test(match[1] as string);
}

/**
 * Test a whole keyword in the winning text-decoration or text-decoration-line declaration.
 */
export function hasTextDecoration(openTag: string, keyword: 'line-through' | 'overline'): boolean {
  const value = parseInlineStyle(openTag)?.declarations.get('text-decoration')?.value;
  if (!value) return false;
  return topLevelWhitespaceTokens(value).includes(keyword);
}

/**
 * Whether `openTag`'s winning exact `border-top` property draws a visible border (neither `none`,
 * `hidden`, nor a zero width such as `0`, `0px`, or `0em`). Longhands like `border-top-color` do
 * not match.
 */
export function hasVisibleBorderTop(openTag: string): boolean {
  const value = parseInlineStyle(openTag)?.declarations.get('border-top')?.value;
  if (!value) return false;
  const tokens = topLevelWhitespaceTokens(value);
  if (tokens.length === 0) return false;
  return !tokens.some(
    (token) => token === 'none' || token === 'hidden' || ZERO_CSS_LENGTH.test(token),
  );
}
