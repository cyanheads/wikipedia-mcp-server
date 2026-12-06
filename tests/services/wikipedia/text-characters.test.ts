/**
 * @fileoverview Tests for entity decoding (`decodeEntities`) and element drop rules (`DROP_RULES`)
 * prototype-key safety and baseline entity coverage.
 * @module tests/services/wikipedia/text-characters.test
 */

import { describe, expect, it } from 'vitest';
import { linearizeMathml } from '@/services/wikipedia/mathml.js';
import { decodeEntities } from '@/services/wikipedia/text-characters.js';
import { htmlSectionToPlainText } from '@/services/wikipedia/wikipedia-service.js';

describe('decodeEntities — named and numeric character references (#93)', () => {
  it.each([
    ['&amp;', '&'],
    ['&apos;', "'"],
    ['&gt;', '>'],
    ['&lt;', '<'],
    ['&nbsp;', ' '],
    ['&quot;', '"'],
    ['&AMP;', '&'],
    ['&Apos;', "'"],
    ['&GT;', '>'],
    ['&Lt;', '<'],
    ['&NBSP;', ' '],
    ['&Quot;', '"'],
    ['&#39;', "'"],
    ['&#160;', '\u{a0}'],
    ['&#x27;', "'"],
    ['&#X222F;', '∯'],
    ['&amp;#39;', '&#39;'],
    ['&amp;lt;', '&lt;'],
    ['&bogus;', '&bogus;'],
    ['&#65535;', '&#65535;'],
    ['&#xFFFF;', '&#xFFFF;'],
    ['&#1114112;', '&#1114112;'],
    ['&#x110000;', '&#x110000;'],
  ])('decodes %s to %j', (input, expected) => {
    expect(decodeEntities(input)).toBe(expected);
  });

  it.each([
    '&constructor;',
    '&CONSTRUCTOR;',
    '&Constructor;',
    '&toString;',
    '&valueOf;',
    '&hasOwnProperty;',
  ])('leaves Object.prototype key entity %s unchanged', (entity) => {
    expect(decodeEntities(`x ${entity} y`)).toBe(`x ${entity} y`);
  });

  it('leaves &constructor; unchanged through htmlSectionToPlainText', () => {
    expect(htmlSectionToPlainText('<p>x &constructor; y</p>')).toBe('x &constructor; y');
    expect(htmlSectionToPlainText('<p>x &CONSTRUCTOR; y</p>')).toBe('x &CONSTRUCTOR; y');
  });

  it('leaves &constructor; unchanged through linearizeMathml and rendered MathML', () => {
    expect(linearizeMathml('<mtext>x &constructor; y</mtext>', false)).toBe(
      'x &amp;constructor; y',
    );
    expect(htmlSectionToPlainText('<p><math><mtext>x &constructor; y</mtext></math></p>')).toBe(
      'x &constructor; y',
    );
  });
});

describe('htmlSectionToPlainText — DROP_RULES ignores Object.prototype tag names', () => {
  it('does not truncate to EOF on an unclosed <constructor> tag', () => {
    expect(htmlSectionToPlainText('<p>before <constructor> mid</p><p>after</p>')).toBe(
      'before mid\n\nafter',
    );
  });

  it.each(['constructor', 'toString', 'valueOf'])(
    'keeps text inside a <%s> element instead of dropping it',
    (tag) => {
      expect(htmlSectionToPlainText(`<p><${tag}>mid</${tag}></p>`)).toBe('mid');
    },
  );
});
