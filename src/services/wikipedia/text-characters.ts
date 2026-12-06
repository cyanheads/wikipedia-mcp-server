/**
 * @fileoverview Character-level primitives the HTML renderer and the MathML linearizer share: the
 * single entity-decoding pass, and the Unicode superscript and subscript forms.
 * @module services/wikipedia/text-characters
 */

/**
 * Delimits a parked block's index while the surrounding text is whitespace-normalized. `U+FFFF` is a
 * permanent noncharacter, which MediaWiki's input normalization never lets into a page, and it is not
 * whitespace, so the collapsing passes leave it in place. {@link decodeEntities} never produces it.
 */
export const BLOCK_MARK = '\u{FFFF}';
const BLOCK_MARK_CODE = BLOCK_MARK.charCodeAt(0);

/** Named HTML entities the MediaWiki parser emits, beyond the numeric escapes handled generically. */
const NAMED_ENTITIES: ReadonlyMap<string, string> = new Map([
  ['amp', '&'],
  ['apos', "'"],
  ['gt', '>'],
  ['lt', '<'],
  ['nbsp', ' '],
  ['quot', '"'],
]);

/** One entity: a decimal reference, a hex reference, or a name. */
const HTML_ENTITY = /&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi;

/**
 * Decode the HTML escapes the MediaWiki parser emits.
 *
 * One left-to-right pass, so a decoded ampersand is never re-read as the start of another entity:
 * an article that writes about a character reference reaches here as `&amp;#39;` and must decode to
 * the literal text `&#39;`, not to `'`. Chained passes cannot express that, and where the inner
 * reference is outside Unicode's range (`&amp;#1114112;`) the second pass has no character to
 * produce at all. An unrecognized name or an out-of-range code point keeps its escape as written, and
 * so does a reference to {@link BLOCK_MARK}: decoding one would let escaped prose spell out a parked
 * block's placeholder and pull that block into the middle of a sentence.
 */
export function decodeEntities(text: string): string {
  return text.replace(
    HTML_ENTITY,
    (match, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
      if (name !== undefined) return NAMED_ENTITIES.get(name.toLowerCase()) ?? match;
      const code = dec === undefined ? Number.parseInt(hex as string, 16) : Number(dec);
      return code <= 0x10ffff && code !== BLOCK_MARK_CODE ? String.fromCodePoint(code) : match;
    },
  );
}

/** Pair each character of `plain` with the character at the same position in `glyphs`. */
function glyphMap(plain: string, glyphs: string): ReadonlyMap<string, string> {
  const forms = [...glyphs];
  return new Map([...plain].map((char, i) => [char, forms[i] as string]));
}

/**
 * Unicode superscript and subscript forms, limited to the characters that have one in
 * general-purpose fonts. Both hyphen-minus and U+2212 MINUS SIGN map to the raised or lowered minus.
 */
export const SUPERSCRIPT_GLYPHS = glyphMap('0123456789+-−=()ni', '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁻⁼⁽⁾ⁿⁱ');
export const SUBSCRIPT_GLYPHS = glyphMap('0123456789+-−=()', '₀₁₂₃₄₅₆₇₈₉₊₋₋₌₍₎');
