/**
 * @fileoverview Presentation MathML → linear plain text, for the formulas a page serves without TeX.
 * @module services/wikipedia/mathml
 */

import { decodeEntities, SUBSCRIPT_GLYPHS, SUPERSCRIPT_GLYPHS } from './text-characters.js';

/**
 * A node's text as a tree of pieces, joined once when the formula is rendered. Composing a parent
 * from its children never copies their text, so a deeply nested formula costs no more than a flat one.
 */
type Rope = string | readonly Rope[];

/**
 * What the layout rules read from a node's text: computed once per leaf and combined in constant time
 * for every composition, so no rule re-reads a child's text. A base character is any code point that
 * is not a combining mark, so an accented letter (`E⃗`) counts as one.
 */
interface Chars {
  /** Every character is whitespace. */
  readonly blank: boolean;
  /** The first base character is a letter or digit. */
  readonly firstAlnum: boolean;
  /** The last base character is a letter or digit. */
  readonly lastAlnum: boolean;
  /** UTF-16 length. */
  readonly length: number;
  /** Every base character is a letter. */
  readonly letters: boolean;
  /** Every character is a prime, star, dagger, degree, or bar mark: a superscript shows it as is. */
  readonly marks: boolean;
  /** Base characters, saturating at 2. */
  readonly size: 0 | 1 | 2;
  /** Every character has a Unicode subscript form. */
  readonly sub: boolean;
  /** Every character has a Unicode superscript form. */
  readonly sup: boolean;
}

/** How an operator sits among its neighbours; see {@link join}. */
type Role =
  | 'apply'
  | 'close'
  | 'fence'
  | 'large'
  | 'leading'
  | 'open'
  | 'relation'
  | 'separator'
  | 'sign'
  | 'trailing'
  | 'word';

/** A node that renders text. */
interface Layout {
  /** Reads as one unit beside a script or a fraction bar, so it takes no parentheses there. */
  readonly atomic?: boolean;
  /**
   * A lone script with nothing under it (TeX's `{}_x`), by position. A script of the same position
   * holding only this one reads as it, since the nesting only shrinks the text (`f_{{}_x}` is `f_x`).
   */
  readonly bare?: 'sub' | 'sup';
  readonly chars: Chars;
  /** A row that opens and closes with brackets — what a function application binds to. */
  readonly fenced?: boolean;
  readonly fraction?: boolean;
  /** A space stood before the node inside a wrapper that otherwise held only the node. */
  readonly leadSpace?: boolean;
  /** Ends in a script marked without parentheses (`x_i`), which a letter or digit would run into. */
  readonly openScript?: boolean;
  readonly rope: Rope;
  /** A table's rows, which a display formula puts on lines of their own. */
  readonly rows?: readonly Rope[];
  /** A space stood after the node inside a wrapper that otherwise held only the node. */
  readonly trailSpace?: boolean;
  /** A multi-letter name (`sin`, `rot`), kept apart from the operand beside it. */
  readonly word?: boolean;
}

type Content =
  | (Layout & { readonly kind: 'operand' })
  | (Layout & { readonly kind: 'operator'; readonly role: Role });

type MathNode =
  | Content
  | { readonly kind: 'space' }
  | { readonly kind: 'skip' }
  | { readonly kind: 'prescripts' };

const SPACE: MathNode = { kind: 'space' };
const SKIP: MathNode = { kind: 'skip' };
const PRESCRIPTS: MathNode = { kind: 'prescripts' };

/** An element still open while the scan reads its children. */
interface Frame {
  /** The open tag's attributes, still escaped. */
  readonly attrs: string;
  /** Inside a script or a root's index, where operators take no spaces (`∑_(n=0)`). */
  readonly compact: boolean;
  /** Child elements appended so far, which decides whether the next one is a script. */
  elements: number;
  /** Decoded text runs and evaluated child elements, in document order. */
  readonly items: (string | MathNode)[];
  readonly name: string;
}

const TOKENS = new Set(['mi', 'mn', 'mo', 'mtext', 'ms']);

/** Elements whose children after the first are scripts or an index. */
const SCRIPTED = new Set([
  'mmultiscripts',
  'mover',
  'mroot',
  'msub',
  'msubsup',
  'msup',
  'munder',
  'munderover',
]);

/** Elements MathML defines as empty: an open tag never holds the siblings after it. */
const EMPTY_ELEMENTS = new Set([
  'maligngroup',
  'malignmark',
  'mglyph',
  'mprescripts',
  'mspace',
  'none',
]);

/** Elements that render nothing: reserved space, a source annotation, an alignment mark. */
const HIDDEN = new Set([
  'annotation',
  'annotation-xml',
  'maligngroup',
  'malignmark',
  'mglyph',
  'mphantom',
  'none',
]);

/** The scripts each script element carries after its base, as superscript or subscript positions. */
const SCRIPT_SLOTS = new Map<string, readonly boolean[]>([
  ['msub', [false]],
  ['msup', [true]],
  ['msubsup', [false, true]],
  ['munder', [false]],
  ['mover', [true]],
  ['munderover', [false, true]],
]);

/** An accent over one base character, as the combining mark that puts it there (`f̂`, `B⃗`). */
const OVER_ACCENTS = new Map([
  ['^', '\u{302}'],
  ['ˆ', '\u{302}'],
  ['~', '\u{303}'],
  ['˜', '\u{303}'],
  ['¯', '\u{304}'],
  ['‾', '\u{305}'],
  ['˘', '\u{306}'],
  ['˙', '\u{307}'],
  ['¨', '\u{308}'],
  ['˚', '\u{30a}'],
  ['ˇ', '\u{30c}'],
  ['´', '\u{301}'],
  ['`', '\u{300}'],
  ['→', '\u{20d7}'],
  ['←', '\u{20d6}'],
  ['↔', '\u{20e1}'],
]);

/** An accent under one base character: the underline of `\underline{\vec D}`. */
const UNDER_ACCENTS = new Map([['_', '\u{332}']]);

/** Braces over or under a span (`\underbrace`), which only draw: the span reads as itself. */
const BRACES = new Set(['⏟', '⏞', '⎵', '⎴', '⏜', '⏝', '︸', '︷']);

/** Characters a superscript shows as is rather than marking (`f′`, `x∗`, `A†`, `90°`). */
const MARKS = new Set(['′', '″', '‴', '⁗', "'", '*', '∗', '†', '‡', '°', '∘', '‾', '¯']);

const ROOT_SIGNS = new Map([
  ['2', '√'],
  ['3', '∛'],
  ['4', '∜'],
]);

const OPENERS = new Set(['(', '[', '{', '⟨', '⌈', '⌊', '⟦', '⟪']);
const CLOSERS = new Set([')', ']', '}', '⟩', '⌉', '⌋', '⟧', '⟫']);
const SIGNS = new Set(['+', '-', '−', '±', '∓', '∔']);
/** Large operators, set apart from both neighbours (`a ∑ b`). */
const LARGE = new Set([
  '∫',
  '∬',
  '∭',
  '∮',
  '∯',
  '∰',
  '∑',
  '∏',
  '∐',
  '⋃',
  '⋂',
  '⋁',
  '⋀',
  '⨀',
  '⨁',
  '⨂',
  '⨄',
  '⨆',
]);
/** Prefix symbols, bound to the operand after them (`∂f`, `∀x`, `a/b`). */
const LEADING = new Set(['/', '¬', '∀', '∃', '∄', '√', '∛', '∜', '∂', '∇']);
/**
 * Math symbols that stand as operands rather than relate two — infinity, the empty set, ellipses —
 * so a sign after one is infix (`x₁ + ⋯ + xₙ`). Any operator no other rule names reads this way too.
 */
const TRAILING = new Set(['∞', '∅', '∆', '℘', '∎', '⋯', '⋮', '⋰', '⋱']);
/** Invisible times, separator, and plus: they mark structure and render nothing. */
const INVISIBLE = new Set(['\u{2062}', '\u{2063}', '\u{2064}']);
/** Operators long enough to be no single symbol are classified by their letters alone. */
const CLASSIFIED_LENGTH = 16;
/** Relations and binary operators: every character a math symbol, an arrow, `·`, or `:`. */
const RELATION = /^[\p{Sm}←-⇿⟰-⟿⤀-⥿·:]+$/u;

/** The MathJax classes under which a lone operator in a wrapper reads as an ordinary symbol. */
const ORDINARY = new Set(['ORD', 'INNER']);
const TEX_CLASS = /(?<=\s)data-mjx-texclass\s*=\s*["']?([a-z]+)/i;
const LINE_THICKNESS = /(?<=\s)linethickness\s*=\s*["']([^"']*)["']/i;
const NO_LINE = /^0(?:\.0*)?(?:[a-z]+|%)?$/i;
/** A negative space (TeX's `\!`), which pulls its neighbours together rather than apart. */
const NEGATIVE_WIDTH = /(?<=\s)width\s*=\s*["']?-/i;

const LETTER = /\p{L}/u;
const ALNUM = /[\p{L}\p{N}]/u;
const COMBINING = /\p{M}/u;
const WHITESPACE = /\s/;

/**
 * Read a formula's presentation MathML as linear plain text — the form `{{math}}` markup already
 * renders as, the same raw and rendered: `e^(iπ) + 1 = 0`, `x = (−b ± √(b² − 4ac))/(2a)`.
 *
 * `body` is the markup between `<math …>` and `</math>`; `display` puts each row of a table that
 * is the whole formula on a line of its own (rows joined by `<br>`), where an inline formula or a
 * table inside brackets joins its rows with `; `. The result is HTML-escaped, so the renderer's one
 * decode pass reads every leaf exactly once: leaf text decodes here once, and `<mtext>&amp;lt;</mtext>`
 * reads `&lt;`. An empty string means the formula has no text.
 *
 * - Scripts follow the renderer's `<sup>`/`<sub>` convention: a script whose every character has a
 *   Unicode form becomes those characters (`b²`, `ε₀`), a superscript of primes, stars, or daggers
 *   reads as written (`f′`), and any other is marked, with parentheses past one character
 *   (`e^(iπ)`, `ψ_n`), and a letter or digit after a one-character mark is set apart from it
 *   (`a_i b_j`). A script holding only a script of its own position with nothing under it reads as
 *   that inner script (`f_{{}_{RE}}` reads `f_(RE)`). Inside a script operators take no spaces
 *   (`∑_(n=0)^(N−1)`). A base other than a single token or bracketed group is parenthesized
 *   (`(f(x))‾`). Under and over scripts
 *   read as sub and superscripts, except an accent over or under one character, which combines
 *   (`f̂`, `B⃗`), and a brace, which renders nothing.
 * - `mfrac` reads `a/b`, each part parenthesized unless it is one token or bracketed group, and is
 *   set apart from what stands beside it; a fraction with no bar reads `a b`. `msqrt` reads
 *   `√(…)`, `mroot` `∛(…)` or `√[n](…)`.
 * - Relations and infix operators take a space each side, a prefix sign binds to its operand
 *   (`−1`), a separator is followed by a space, a large operator stands apart (`∫_(−∞)^∞ f`), and
 *   function application is a space (`cos x`) that a bracket absorbs (`sin(θ)`). A multi-letter
 *   name is kept apart from the operand beside it (`i sin`, `√(2) sgn`) but not from a bracketed
 *   argument. Other invisible operators render nothing.
 * - Table cells are joined by a space. `mspace` is a space unless its width is negative;
 *   `mphantom`, `annotation`, and
 *   `annotation-xml` render nothing; any other element renders its children in order, so a formula
 *   with leaf text never renders empty. Unbalanced markup closes where it ends.
 *
 * One pass over `body` with an explicit stack: an element is evaluated when it closes, from its
 * children's ropes and summaries, so the cost is linear in `body` however deep the nesting.
 */
export function linearizeMathml(body: string, display: boolean): string {
  const root = frame('math', '', false);
  const stack: Frame[] = [root];
  /** Open frames per element name, so a close tag with no open element is ignored in O(1). */
  const open = new Map<string, number>();
  const top = (): Frame => stack[stack.length - 1] as Frame;
  const closeTop = (): string => {
    const done = stack.pop() as Frame;
    open.set(done.name, (open.get(done.name) as number) - 1);
    append(top(), evaluate(done));
    return done.name;
  };

  let textStart = 0;
  for (let at = body.indexOf('<'); at !== -1; at = body.indexOf('<', at + 1)) {
    const tag = readTag(body, at);
    if (!tag) continue;
    addText(top(), body.slice(textStart, at));
    textStart = tag.end;
    at = tag.end - 1;
    if (tag.closing) {
      if (open.get(tag.name)) while (closeTop() !== tag.name);
      continue;
    }
    const parent = top();
    const child = frame(
      tag.name,
      tag.attrs,
      parent.compact || (SCRIPTED.has(parent.name) && parent.elements > 0),
    );
    if (tag.selfClosing || EMPTY_ELEMENTS.has(tag.name)) {
      append(parent, evaluate(child));
    } else {
      stack.push(child);
      open.set(tag.name, (open.get(tag.name) ?? 0) + 1);
    }
  }
  addText(top(), body.slice(textStart));
  while (stack.length > 1) closeTop();

  const formula = row(root);
  if (formula.kind !== 'operand' && formula.kind !== 'operator') return '';
  const lines = display && formula.rows ? formula.rows : [formula.rope];
  return lines
    .map((line) => escapeHtml(tidy(flatten(line))))
    .filter(Boolean)
    .join('<br>');
}

function frame(name: string, attrs: string, compact: boolean): Frame {
  return { name, attrs, compact, items: [], elements: 0 };
}

function append(parent: Frame, node: MathNode): void {
  parent.items.push(node);
  parent.elements++;
}

function addText(parent: Frame, raw: string): void {
  if (raw) parent.items.push(decodeEntities(raw));
}

/** One tag the scan reads. */
interface Tag {
  readonly attrs: string;
  readonly closing: boolean;
  /** Index just past the tag's `>`. */
  readonly end: number;
  /** Lowercased local name, without a namespace prefix. */
  readonly name: string;
  readonly selfClosing: boolean;
}

/**
 * The tag starting at `at`, or `undefined` when the `<` there starts none and is text. The tag's own
 * text skips quoted values but stops at any `<`, quoted or not: the parser escapes `<` inside an
 * attribute, so a bare one means the tag never closed, and the scan resumes there.
 */
function readTag(html: string, at: number): Tag | undefined {
  let index = at + 1;
  const closing = html.charCodeAt(index) === 0x2f;
  if (closing) index++;
  const nameStart = index;
  if (!isAsciiLetter(html.charCodeAt(index))) return;
  index++;
  while (index < html.length && isNameChar(html.charCodeAt(index))) index++;
  const qualified = html.slice(nameStart, index).toLowerCase();
  const name = qualified.slice(qualified.lastIndexOf(':') + 1);
  const attrsStart = index;
  let quote = 0;
  for (; index < html.length; index++) {
    const code = html.charCodeAt(index);
    if (code === 0x3c) return;
    if (quote) {
      if (code === quote) quote = 0;
    } else if (code === 0x22 || code === 0x27) {
      quote = code;
    } else if (code === 0x3e) {
      const selfClosing = index > attrsStart && html.charCodeAt(index - 1) === 0x2f;
      return {
        name,
        closing,
        selfClosing,
        attrs: html.slice(attrsStart, selfClosing ? index - 1 : index),
        end: index + 1,
      };
    }
  }
  return;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a);
}

function isNameChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x3a ||
    code === 0x5f ||
    code === 0x2e ||
    code === 0x2d
  );
}

function evaluate(element: Frame): MathNode {
  const { name } = element;
  if (TOKENS.has(name)) return token(element);
  if (HIDDEN.has(name)) return SKIP;
  switch (name) {
    case 'mspace':
      return NEGATIVE_WIDTH.test(element.attrs) ? SKIP : SPACE;
    case 'mprescripts':
      return PRESCRIPTS;
    case 'mfrac':
      return fraction(element);
    case 'msqrt':
      return squareRoot(element);
    case 'mroot':
      return nthRoot(element);
    case 'mmultiscripts':
      return multiscripts(element);
    case 'mtable':
      return table(element);
    case 'mtr':
    case 'mlabeledtr':
      return tableRow(element);
  }
  const slots = SCRIPT_SLOTS.get(name);
  return slots ? scripted(element, slots) : row(element);
}

/** A token's text: its decoded content, with the XML whitespace at its edges trimmed. */
function token(element: Frame): MathNode {
  const text = new Builder();
  const { items } = element;
  for (let index = 0; index < items.length; index++) {
    const item = items[index] as string | MathNode;
    if (typeof item === 'string') {
      let run = index === 0 ? trimXmlSpaceStart(item) : item;
      if (index === items.length - 1) run = trimXmlSpaceEnd(run);
      text.text(run);
    } else if (item.kind === 'space') {
      text.text(' ');
    } else if (isContent(item)) {
      text.add(item);
    }
  }
  const { chars } = text;
  if (!chars.length) return SKIP;
  if (chars.blank) return SPACE;
  const rope = text.rope;
  if (element.name === 'mo') {
    const texClass = texClassOf(element.attrs);
    const role =
      texClass === 'OPEN'
        ? 'open'
        : texClass === 'CLOSE'
          ? 'close'
          : chars.length <= CLASSIFIED_LENGTH
            ? classify(flatten(rope), chars)
            : chars.letters
              ? 'word'
              : 'trailing';
    return role === 'invisible' ? SKIP : { kind: 'operator', role, rope, chars, atomic: true };
  }
  const word =
    element.name === 'mi' &&
    ((chars.letters && chars.size === 2) || texClassOf(element.attrs) === 'OP');
  return { kind: 'operand', rope, chars, atomic: true, word };
}

function classify(text: string, chars: Chars): Role | 'invisible' {
  if (text === '\u{2061}') return 'apply';
  if (INVISIBLE.has(text)) return 'invisible';
  if (text === ',' || text === ';') return 'separator';
  if (OPENERS.has(text)) return 'open';
  if (CLOSERS.has(text)) return 'close';
  if (text === '|' || text === '‖') return 'fence';
  if (SIGNS.has(text)) return 'sign';
  if (LARGE.has(text)) return 'large';
  if (LEADING.has(text)) return 'leading';
  if (TRAILING.has(text)) return 'trailing';
  if (chars.letters && chars.size === 2) return 'word';
  return RELATION.test(text) ? 'relation' : 'trailing';
}

function texClassOf(attrs: string): string | undefined {
  return TEX_CLASS.exec(attrs)?.[1]?.toUpperCase();
}

/** An element's children as nodes: a non-blank text run outside a token reads as an operand. */
function children(element: Frame): MathNode[] {
  const nodes: MathNode[] = [];
  for (const item of element.items) {
    if (typeof item !== 'string') {
      nodes.push(item);
      continue;
    }
    const text = trimXmlSpaceEnd(trimXmlSpaceStart(item));
    if (!text) continue;
    const chars = scan(text);
    nodes.push(chars.blank ? SPACE : { kind: 'operand', rope: text, chars, atomic: true });
  }
  return nodes;
}

/**
 * A row of children — `mrow` and every element that lays its children out in a line. A row holding a
 * single node is that node, so a table's rows and an operator's role survive any number of wrappers;
 * MathJax's `ORD` or `INNER` class on the wrapper makes a lone operator an ordinary symbol (`{,}`).
 */
function row(element: Frame): MathNode {
  const nodes = children(element);
  let only: Content | undefined;
  let count = 0;
  let lead = false;
  let trail = false;
  for (const node of nodes) {
    if (node.kind === 'space') {
      if (count) trail = true;
      else lead = true;
    } else if (isContent(node)) {
      if (++count > 1) return join(nodes, element.compact);
      only = node;
    }
  }
  if (!only) return lead ? SPACE : SKIP;
  const leadSpace = lead || only.leadSpace === true;
  const trailSpace = trail || only.trailSpace === true;
  if (only.kind === 'operator' && ORDINARY.has(texClassOf(element.attrs) ?? '')) {
    return {
      kind: 'operand',
      rope: only.rope,
      chars: only.chars,
      atomic: true,
      leadSpace,
      trailSpace,
    };
  }
  return leadSpace === (only.leadSpace === true) && trailSpace === (only.trailSpace === true)
    ? only
    : { ...only, leadSpace, trailSpace };
}

/** Nothing pending, a function application's space (absorbed by a bracket), or a plain space. */
type Pending = 'none' | 'apply' | 'space';

/**
 * Lay out a row of two or more nodes, left to right.
 *
 * Whether an operand is expected next decides a sign (prefix `−1` or infix ` − `) and a `|` (opening
 * or closing). Two operands side by side are joined directly (`4ac`, `f(x)`) unless
 * {@link setApart} spaces them. The row is bracketed — atomic — when it opens with a bracket that
 * closes only at its last node.
 */
function join(nodes: readonly MathNode[], compact: boolean): Content {
  const out = new Builder();
  let leadSpace = false;
  let pending: Pending = 'none';
  let expectOperand = true;
  let previous: Content | undefined;
  let first: Role | 'operand' | undefined;
  let last: Role | 'operand' | undefined;
  let depth = 0;
  let closings = 0;
  let openScript = false;

  const space = (): void => {
    if (out.chars.length) out.text(' ');
    else leadSpace = true;
  };
  const flush = (): void => {
    if (pending !== 'none') space();
    pending = 'none';
  };
  const put = (node: Content, as: Role | 'operand'): void => {
    out.add(node);
    previous = node;
    first ??= as;
    last = as;
    openScript = node.openScript === true;
    if (node.trailSpace) pending = 'space';
  };

  for (const node of nodes) {
    if (node.kind === 'space') {
      pending = 'space';
      continue;
    }
    if (!isContent(node)) continue;
    if (node.leadSpace) pending = 'space';

    if (node.kind === 'operand') {
      if (pending === 'apply' && node.fenced) pending = 'none';
      if (pending !== 'none') flush();
      else if (!expectOperand && previous && setApart(previous, node)) space();
      put(node, 'operand');
      expectOperand = false;
      continue;
    }

    const role = node.role === 'fence' ? (expectOperand ? 'open' : 'close') : node.role;
    switch (role) {
      case 'apply':
        if (pending === 'none') pending = 'apply';
        expectOperand = true;
        break;
      case 'open':
        if (pending === 'apply') pending = 'none';
        // A bracket after a fraction is set apart like an operand: `1/2 (a + b)`, never `1/2(a + b)`.
        if (pending === 'none' && previous?.fraction === true) space();
        else flush();
        put(node, role);
        depth++;
        expectOperand = true;
        break;
      case 'close':
        flush();
        put(node, role);
        if (--depth === 0) closings++;
        expectOperand = false;
        break;
      case 'separator':
        pending = 'none';
        put(node, role);
        if (!compact) pending = 'space';
        expectOperand = true;
        break;
      case 'sign':
      case 'relation':
        if (role === 'sign' && expectOperand) {
          flush();
          put(node, role);
          break;
        }
        pending = 'none';
        if (!compact) space();
        put(node, role);
        if (!compact) pending = 'space';
        expectOperand = true;
        break;
      case 'large':
      case 'word':
        if (compact) {
          flush();
        } else {
          if (pending !== 'none' || !expectOperand) space();
          pending = 'none';
        }
        put(node, role);
        if (!compact) pending = role === 'word' ? 'apply' : 'space';
        expectOperand = true;
        break;
      case 'leading':
        flush();
        put(node, role);
        expectOperand = true;
        break;
      case 'trailing':
        flush();
        put(node, role);
        expectOperand = false;
        break;
    }
  }

  const fenced = first === 'open' && last === 'close' && depth === 0 && closings === 1;
  return {
    kind: 'operand',
    rope: out.rope,
    chars: out.chars,
    atomic: fenced,
    fenced,
    openScript,
    leadSpace,
    trailSpace: pending !== 'none',
  };
}

/** Whether two operands side by side take a space between them. */
function setApart(left: Content, right: Content): boolean {
  return (
    (left.word === true && right.fenced !== true) ||
    right.word === true ||
    (left.openScript === true && right.chars.firstAlnum) ||
    left.fraction === true ||
    right.fraction === true
  );
}

/** `msub`, `msup`, `msubsup`, `munder`, `mover`, `munderover`. */
function scripted(element: Frame, slots: readonly boolean[]): MathNode {
  const [base = SKIP, ...scripts] = children(element);
  const accents =
    element.name === 'mover' ? OVER_ACCENTS : element.name === 'munder' ? UNDER_ACCENTS : undefined;
  const accent =
    accents && isContent(base) && base.chars.size === 1
      ? singleChar(scripts[0], accents)
      : undefined;
  if (accent !== undefined && isContent(base)) {
    return attached(base, new Builder().add(base).text(accent), false);
  }

  const marks = new Builder();
  let open = false;
  let placed = 0;
  let bare: 'sub' | 'sup' = 'sub';
  for (const [index, superscript] of slots.entries()) {
    const script = scripts[index];
    if (script && isContent(script) && singleChar(script, BRACES) === undefined) {
      const text = scriptText(script, superscript);
      marks.add(text);
      open = text.open;
      placed++;
      bare = superscript ? 'sup' : 'sub';
    }
  }
  if (!marks.chars.length) return base;
  const node = attached(base, wrapped(new Builder(), base).add(marks), open);
  const underNothing = !isContent(base) || !base.chars.length;
  return underNothing && placed === 1 ? { ...node, bare } : node;
}

/**
 * `mmultiscripts`: subscript and superscript pairs after the base, and after `mprescripts` the pairs
 * written before it (`₆¹⁴C`).
 */
function multiscripts(element: Frame): MathNode {
  const [base = SKIP, ...rest] = children(element);
  const split = rest.indexOf(PRESCRIPTS);
  const post = split === -1 ? rest : rest.slice(0, split);
  const pre = split === -1 ? [] : rest.slice(split + 1);
  const out = new Builder();
  let open = false;
  const pairs = (scripts: readonly MathNode[]): void => {
    scripts.forEach((script, index) => {
      if (!isContent(script)) return;
      const text = scriptText(script, index % 2 === 1);
      out.add(text);
      open = text.open;
    });
  };
  pairs(pre);
  open = false;
  wrapped(out, base);
  pairs(post);
  return out.chars.length ? attached(base, out, open) : SKIP;
}

/** A script's own text, as {@link linearizeMathml} describes; `open` when marked without parentheses. */
function scriptText(
  script: Content,
  superscript: boolean,
): { rope: Rope; chars: Chars; open: boolean } {
  const { chars } = script;
  if (script.bare === (superscript ? 'sup' : 'sub')) {
    return { rope: script.rope, chars, open: script.openScript === true };
  }
  if (superscript ? chars.sup : chars.sub) {
    const glyphs = superscript ? SUPERSCRIPT_GLYPHS : SUBSCRIPT_GLYPHS;
    const text = [...flatten(script.rope)].map((char) => glyphs.get(char)).join('');
    return { rope: text, chars: scan(text), open: false };
  }
  if (superscript && chars.marks) return { rope: script.rope, chars, open: false };
  const mark = superscript ? '^' : '_';
  const out = new Builder();
  if (chars.size > 1) out.text(`${mark}(`).add(script).text(')');
  else out.text(mark).add(script);
  return { rope: out.rope, chars: out.chars, open: chars.size <= 1 };
}

/**
 * The node a script element renders: atomic, and still the base's operator, so a large operator with
 * limits keeps its spacing and a closing bracket with an exponent still closes (`(a + b)²`).
 */
function attached(base: MathNode, out: Builder, openScript: boolean): Content {
  const { rope, chars } = out;
  if (base.kind === 'operator') {
    return { kind: 'operator', role: base.role, rope, chars, atomic: true, openScript };
  }
  return {
    kind: 'operand',
    rope,
    chars,
    atomic: true,
    word: isContent(base) && base.word === true,
    openScript,
  };
}

/** Add `node` to `out`, parenthesized unless it reads as one unit. */
function wrapped(out: Builder, node: MathNode): Builder {
  if (!isContent(node) || !node.chars.length) return out;
  return node.atomic ? out.add(node) : out.text('(').add(node).text(')');
}

function fraction(element: Frame): MathNode {
  const [numerator = SKIP, denominator = SKIP] = children(element);
  const thickness = LINE_THICKNESS.exec(element.attrs)?.[1];
  const out = wrapped(new Builder(), numerator).text(
    thickness !== undefined && NO_LINE.test(thickness) ? ' ' : '/',
  );
  const { rope, chars } = wrapped(out, denominator);
  return { kind: 'operand', rope, chars, fraction: true };
}

function squareRoot(element: Frame): MathNode {
  const radicand = row(element);
  const out = new Builder().text('√(');
  if (isContent(radicand)) out.add(radicand);
  const { rope, chars } = out.text(')');
  return { kind: 'operand', rope, chars, atomic: true };
}

function nthRoot(element: Frame): MathNode {
  const [radicand = SKIP, index = SKIP] = children(element);
  const out = new Builder();
  const sign = isContent(index) ? singleChar(index, ROOT_SIGNS) : '√';
  if (sign !== undefined) out.text(sign);
  else if (isContent(index)) out.text('√[').add(index).text(']');
  out.text('(');
  if (isContent(radicand)) out.add(radicand);
  const { rope, chars } = out.text(')');
  return { kind: 'operand', rope, chars, atomic: true };
}

/** `mtable`: rows joined by `; `, kept apart for a display formula to set on lines of their own. */
function table(element: Frame): MathNode {
  const rows = children(element).filter(
    (node): node is Content => isContent(node) && node.chars.length > 0,
  );
  if (!rows.length) return SKIP;
  const out = new Builder();
  rows.forEach((tableRow, index) => {
    if (index) out.text('; ');
    out.add(tableRow);
  });
  return {
    kind: 'operand',
    rope: out.rope,
    chars: out.chars,
    rows: rows.map((tableRow) => tableRow.rope),
  };
}

/** `mtr` and `mlabeledtr`: cells joined by a space. */
function tableRow(element: Frame): MathNode {
  const out = new Builder();
  for (const cell of children(element)) {
    if (!isContent(cell) || !cell.chars.length) continue;
    if (out.chars.length) out.text(' ');
    out.add(cell);
  }
  return out.chars.length ? { kind: 'operand', rope: out.rope, chars: out.chars } : SKIP;
}

/** The value `table` maps `node`'s text to, when that text is one short key of it. */
function singleChar(
  node: MathNode | undefined,
  table: ReadonlyMap<string, string> | ReadonlySet<string>,
): string | undefined {
  if (!node || !isContent(node) || node.chars.length > 2) return;
  const text = flatten(node.rope);
  if (table instanceof Map) return table.get(text);
  return table.has(text) ? text : undefined;
}

function isContent(node: MathNode): node is Content {
  return node.kind === 'operand' || node.kind === 'operator';
}

/** Accumulates a rope and its summary piece by piece, never holding an empty piece. */
class Builder {
  private readonly parts: Rope[] = [];
  chars: Chars = NO_CHARS;

  text(value: string): this {
    if (value) {
      this.parts.push(value);
      this.chars = concat(this.chars, scan(value));
    }
    return this;
  }

  add(part: { readonly rope: Rope; readonly chars: Chars }): this {
    if (part.chars.length) {
      this.parts.push(part.rope);
      this.chars = concat(this.chars, part.chars);
    }
    return this;
  }

  get rope(): Rope {
    return this.parts.length === 1 ? (this.parts[0] as Rope) : this.parts;
  }
}

const NO_CHARS: Chars = {
  length: 0,
  size: 0,
  firstAlnum: false,
  lastAlnum: false,
  letters: true,
  blank: true,
  sup: true,
  sub: true,
  marks: true,
};

function scan(text: string): Chars {
  let size: 0 | 1 | 2 = 0;
  let first: string | undefined;
  let last: string | undefined;
  let letters = true;
  let blank = true;
  let sup = true;
  let sub = true;
  let marks = true;
  for (const char of text) {
    if (blank && !WHITESPACE.test(char)) blank = false;
    if (sup && !SUPERSCRIPT_GLYPHS.has(char)) sup = false;
    if (sub && !SUBSCRIPT_GLYPHS.has(char)) sub = false;
    if (marks && !MARKS.has(char)) marks = false;
    if (COMBINING.test(char)) continue;
    if (letters && !LETTER.test(char)) letters = false;
    size = size === 0 ? 1 : 2;
    first ??= char;
    last = char;
  }
  return {
    length: text.length,
    size,
    firstAlnum: first !== undefined && ALNUM.test(first),
    lastAlnum: last !== undefined && ALNUM.test(last),
    letters,
    blank,
    sup,
    sub,
    marks,
  };
}

function concat(left: Chars, right: Chars): Chars {
  if (!left.length) return right;
  if (!right.length) return left;
  return {
    length: left.length + right.length,
    size: Math.min(2, left.size + right.size) as 0 | 1 | 2,
    firstAlnum: left.size ? left.firstAlnum : right.firstAlnum,
    lastAlnum: right.size ? right.lastAlnum : left.lastAlnum,
    letters: left.letters && right.letters,
    blank: left.blank && right.blank,
    sup: left.sup && right.sup,
    sub: left.sub && right.sub,
    marks: left.marks && right.marks,
  };
}

/** Join a rope's pieces in order, walking it with an explicit stack. */
function flatten(rope: Rope): string {
  if (typeof rope === 'string') return rope;
  const pieces: string[] = [];
  const pending: Rope[] = [rope];
  while (pending.length) {
    const part = pending.pop() as Rope;
    if (typeof part === 'string') {
      pieces.push(part);
      continue;
    }
    for (let index = part.length - 1; index >= 0; index--) pending.push(part[index] as Rope);
  }
  return pieces.join('');
}

/** XML whitespace — what MathML trims from a token's edges; a no-break space is content. */
function isXmlSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function trimXmlSpaceStart(text: string): string {
  let start = 0;
  while (start < text.length && isXmlSpace(text.charCodeAt(start))) start++;
  return start ? text.slice(start) : text;
}

function trimXmlSpaceEnd(text: string): string {
  let end = text.length;
  while (end > 0 && isXmlSpace(text.charCodeAt(end - 1))) end--;
  return end < text.length ? text.slice(0, end) : text;
}

/**
 * One line's final spacing: every whitespace run one space, none just inside a bracket or before a
 * closing bracket or punctuation.
 */
function tidy(line: string): string {
  return line
    .replace(/\s+/g, ' ')
    .replace(/([([{]) /g, '$1')
    .replace(/ ([)\]},.;])/g, '$1')
    .trim();
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>]/g, (char) =>
    char === '&' ? '&amp;' : char === '<' ? '&lt;' : '&gt;',
  );
}
