/**
 * @fileoverview Tests for formulas served as MathML without TeX: the linearizer's rules, its wiring
 * into every read path that renders HTML, and its cost on adversarial markup.
 * @module tests/services/wikipedia/mathml.test
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { escapeMarkdownOutsideBlocks } from '@/mcp-server/tools/utils/escape-markdown.js';
import { linearizeMathml } from '@/services/wikipedia/mathml.js';
import {
  htmlSectionToPlainText,
  tocLineToPlainText,
} from '@/services/wikipedia/wikipedia-service.js';
import { expectLinearGrowth } from '../../helpers/cpu-growth.js';

/**
 * Upstream parser HTML captured on 2026-11-27, stored as served in `tests/fixtures/formulas/`:
 *
 * | Fixture | Source | Revision |
 * |:--|:--|:--|
 * | `euler-identity-s0` | `action=parse&prop=text`, `Euler's identity` section 0 | 1388094100 |
 * | `euler-identity-extract` | `prop=extracts` (HTML mode), `Euler's identity`, lead only | 1388094100 |
 * | `formulas` | single `<math>` elements (or the `<p>` holding one) from en `Quadratic formula` (1387897432), en `Maxwell's equations` (1387899184), en `Fourier transform` (1387638169), de `Maxwell-Gleichungen` (270209972) | — |
 */
function fixture(name: 'euler-identity-s0' | 'euler-identity-extract'): string {
  const raw = readFileSync(
    new URL(`../../fixtures/formulas/${name}.json`, import.meta.url),
    'utf8',
  );
  return (JSON.parse(raw) as { html: string }).html;
}

/** One captured formula, by its `formulas.json` key. */
function formula(key: string): string {
  const raw = readFileSync(
    new URL('../../fixtures/formulas/formulas.json', import.meta.url),
    'utf8',
  );
  const html = (JSON.parse(raw) as { formulas: Record<string, string> }).formulas[key];
  if (html === undefined) throw new Error(`No captured formula ${key}`);
  return html;
}

describe('htmlSectionToPlainText — formulas served as MathML without TeX (#89)', () => {
  it("reads Euler's identity section 0 with every formula in place", () => {
    const text = htmlSectionToPlainText(fixture('euler-identity-s0'));
    expect(text).toContain(
      "In mathematics, Euler's identity (also known as Euler's equation) is the equality\ne^(iπ) + 1 = 0\nwhere\n",
    );
    expect(text).toContain("- e is Euler's number, the base of natural logarithms,\n");
    expect(text).toContain(
      '- i is the imaginary unit, which by definition satisfies i² = −1, and\n',
    );
    expect(text).toContain(
      "It is a special case of Euler's formula e^(ix) = cos x + i sin x when evaluated for x = π.",
    );
  });

  it("reads the same text from the full-article extract's lead", () => {
    const text = htmlSectionToPlainText(fixture('euler-identity-extract'));
    expect(text).toBe(
      [
        "In mathematics, Euler's identity (also known as Euler's equation) is the equality",
        'e^(iπ) + 1 = 0',
        'where',
        '',
        "- e is Euler's number, the base of natural logarithms,",
        '- i is the imaginary unit, which by definition satisfies i² = −1, and',
        '- π is pi, the ratio of the circumference of a circle to its diameter.',
        '',
        "Euler's identity is named after the Swiss mathematician Leonhard Euler. It is a special case of Euler's formula e^(ix) = cos x + i sin x when evaluated for x = π. Euler's identity is considered an exemplar of mathematical beauty, as it involves several of the most important numbers in mathematics.",
      ].join('\n'),
    );
  });

  it("reads the quadratic formula's first display formula", () => {
    expect(htmlSectionToPlainText(formula('quadratic-formula/first-display'))).toBe(
      'x = (−b ± √(b² − 4ac))/(2a),',
    );
  });

  it('sets a fraction apart from the bracket after it', () => {
    expect(htmlSectionToPlainText(formula('quadratic-formula/half-sums'))).toBe(
      'α = 1/2 (r₁ + r₂), β = 1/2 (r₁ − r₂).',
    );
  });

  it("puts each row of Maxwell's equations on a line of its own", () => {
    expect(htmlSectionToPlainText(formula('maxwells-equations/first-display'))).toBe(
      ['∇ ⋅ 𝐄 = ρ/ε₀', '∇ ⋅ 𝐁 = 0', '∇ × 𝐄 = −(∂𝐁)/(∂t)', '∇ × 𝐁 = μ₀(𝐉 + ε₀ (∂𝐄)/(∂t))'].join(
        '\n',
      ),
    );
  });

  it.each([
    ['fourier-transform/definition', 'f(x) = ∫_(−∞)^∞ f̂(ξ) e^(i2πξx) dξ, ∀x ∈ ℝ.'],
    ['fourier-transform/transform-pair', 'δ(x) ⟷^ℱ 1.'],
    ['fourier-transform/inner-product', '⟨f, g⟩ = 1/|T| ∫_([0,1)) f(y)g̅(y)dμ(y)'],
    ['fourier-transform/conjugate', '(f(x))‾'],
    ['fourier-transform/hermite', 'ψ_n(x) = ∜(2)/√(n!) e^(−πx²)(He)_n(2x√(π)),'],
    ['fourier-transform/sum', '∑_(n=0)^(N−1)'],
    [
      'fourier-transform/underbrace',
      'f̂(ξ) = (Ae^(iθ))_(polar coordinate form) = (A cos(θ) + iA sin(θ))_(rectangular coordinate form).',
    ],
    ['fourier-transform/column-vectors', 'J(x; ξ) = (−ξ; x)'],
    ['fourier-transform/prime', 'f′'],
    ['fourier-transform/nested-subscript', 'f_(RE) + f_(RO)'],
    ['fourier-transform/nested-subscript-after-accent', 'f̂_(RE) + f̂_(RO)'],
    ['maxwell-gleichungen/vector', 'B⃗'],
    ['maxwell-gleichungen/rot', '∇⃗ × E⃗ ≡ rot E⃗'],
    ['maxwell-gleichungen/metric', 'η⃡ = (+1 0 0 0; 0 −1 0 0; 0 0 −1 0; 0 0 0 −1)'],
    ['maxwell-gleichungen/vector-prime', 'E⃗′'],
    ['maxwell-gleichungen/free-charge', '∇⃗ ⋅ D⃗ = ρ_(frei)'],
  ])('reads the captured formula %s', (key, expected) => {
    expect(htmlSectionToPlainText(formula(key))).toBe(expected);
  });

  it('decodes leaf text once', () => {
    expect(
      htmlSectionToPlainText(
        '<p>So <math><mi>a</mi><mo>&lt;</mo><mi>b</mi><mo>,</mo><mi>c</mi><mo>&amp;</mo><mi>d</mi><mo>,</mo><mtext>&amp;lt;</mtext></math>.</p>',
      ),
    ).toBe('So a < b, c&d, &lt;.');
  });

  it('keeps a reference to the parked-block mark as written, escaped or not', () => {
    expect(
      htmlSectionToPlainText(
        '<p>x <math><mtext>&amp;#xFFFF;</mtext><mo>,</mo><mtext>&#xFFFF;</mtext></math> y</p>',
      ),
    ).toBe('x &#xFFFF;, &#xFFFF; y');
  });

  it.each([
    [
      'a data table cell',
      '<table class="wikitable"><tr><th>Law</th><th>Form</th></tr><tr><td>Gauss</td><td><math class="mwe-math-element mwe-math-element-inline"><mi mathvariant="normal">∇</mi><mo>⋅</mo><mi>𝐄</mi><mo>=</mo><mfrac><mi>ρ</mi><msub><mi>ε</mi><mn>0</mn></msub></mfrac></math></td></tr></table>',
      '| Law | Form |\n| --- | --- |\n| Gauss | ∇ ⋅ 𝐄 = ρ/ε₀ |',
    ],
    [
      'a list item',
      '<ul><li><math><mi>x</mi><mo>&gt;</mo><mn>0</mn></math> holds</li></ul>',
      '- x > 0 holds',
    ],
    [
      'a paragraph, as a display table one row per line',
      '<p>so<math display="block"><mtable><mtr><mtd><mi>a</mi><mo>=</mo><mn>1</mn></mtd></mtr><mtr><mtd><mi>b</mi><mo>=</mo><mn>2</mn></mtd></mtr></mtable></math>holds.</p>',
      'so\na = 1\nb = 2\nholds.',
    ],
  ])('reads a formula inside %s', (_name, html, expected) => {
    expect(htmlSectionToPlainText(html)).toBe(expected);
  });

  it('reads a heading formula the same in the section list and the article', () => {
    const heading =
      'Proof that <math class="mwe-math-element mwe-math-element-inline"><msup><mi>e</mi><mrow><mi>i</mi><mi>π</mi></mrow></msup><mo>=</mo><mo>−</mo><mn>1</mn></math>';
    expect(tocLineToPlainText(heading)).toBe('Proof that e^(iπ) = −1');
    expect(htmlSectionToPlainText(`<h2>${heading}</h2><p>Body.</p>`)).toBe(
      '== Proof that e^(iπ) = −1 ==\n\nBody.',
    );
  });
});

describe('htmlSectionToPlainText — a page that carries TeX keeps it (characterization, #33, #48)', () => {
  it('prefers the alttext TeX to the MathML beside it', () => {
    expect(
      htmlSectionToPlainText(
        '<p>Let <math display="block" alttext="{\\displaystyle x^{2}}"><msup><mi>x</mi><mn>2</mn></msup></math> hold.</p>',
      ),
    ).toBe('Let\n{\\displaystyle x^{2}}\nhold.');
  });

  it('renders a hidden twin without alttext once, from the fallback image', () => {
    expect(
      htmlSectionToPlainText(
        '<p>Here <span class="mwe-math-element"><span class="mwe-math-mathml-inline mwe-math-mathml-a11y" style="display: none;"><math><msup><mi>x</mi><mn>2</mn></msup></math></span><img src="s" class="mwe-math-fallback-image-inline" alt="{\\displaystyle x^{2}}"></span> holds.</p>',
      ),
    ).toBe('Here {\\displaystyle x^{2}} holds.');
  });
});

describe('htmlSectionToPlainText — {{oiint}}, {{oiiint}}, and {{intorient}} integral images (#94)', () => {
  it("renders Maxwell's equations section 17 {{oiint}} on both structuredContent and content[]", () => {
    const plain = htmlSectionToPlainText(formula('maxwells-equations/oiint-s17'));
    expect(plain).toBe('∯ _(∂Ω)𝐄 ⋅ d𝐒 = ∭_Ω ∇ ⋅ 𝐄 dV.');
    expect(escapeMarkdownOutsideBlocks(plain)).toBe('∯ \\_(∂Ω)𝐄 ⋅ d𝐒 = ∭\\_Ω ∇ ⋅ 𝐄 dV.');
  });

  it("renders Maxwell's equations section 13 {{oiint}} list item on both structuredContent and content[]", () => {
    const plain = htmlSectionToPlainText(formula('maxwells-equations/oiint-s13'));
    expect(plain).toBe(
      '- ∯ _(∂Ω) is a surface integral over the boundary surface ∂Ω, with the loop indicating the surface is closed',
    );
    expect(escapeMarkdownOutsideBlocks(plain)).toBe(
      '\\- ∯ \\_(∂Ω) is a surface integral over the boundary surface ∂Ω, with the loop indicating the surface is closed',
    );
  });

  it.each([
    ['{{oiint}}', '\\oiint', '∯'],
    ['{{oiiint}}', '\\oiiint', '∰'],
    ['{{intorient}} clockwise', '\\ointclockwise', '∲'],
    ['{{intorient}} var clockwise', '\\varointclockwise', '∲'],
    ['{{intorient}} counterclockwise', '\\ointctrclockwise', '∳'],
    ['{{intorient}} var counterclockwise', '\\varointctrclockwise', '∳'],
  ])(
    'maps %s (%s) to %s regardless of attribute order or surrounding spaces',
    (_label, alt, glyph) => {
      const altFirst = `<p><span typeof="mw:File"><span><img alt="${alt}" src="/x.png" class="mw-file-element" /></span></span> f dS</p>`;
      const classFirst = `<p><span typeof="mw:File"><span><img class="skin-invert mw-file-element" src="/x.png" alt=" ${alt} "></span></span> f dS</p>`;
      expect(htmlSectionToPlainText(altFirst)).toBe(`${glyph} f dS`);
      expect(escapeMarkdownOutsideBlocks(htmlSectionToPlainText(altFirst))).toBe(`${glyph} f dS`);
      expect(htmlSectionToPlainText(classFirst)).toBe(`${glyph} f dS`);
    },
  );

  it.each([
    [
      'unmapped mw-file-element alt',
      '<p>before <img alt="icon" src="/x.png" class="mw-file-element" /> after</p>',
    ],
    [
      'mw-file-element without alt',
      '<p>before <img src="/x.png" class="mw-file-element" /> after</p>',
    ],
    [
      'unmapped intorient command without Unicode glyph',
      '<p>before <img alt="\\oiintclockwise" src="/x.png" class="mw-file-element" /> after</p>',
    ],
    [
      'non-mw-file-element image with integral alt',
      '<p>before <img alt="\\oiint" src="/x.png" class="thumbimage" /> after</p>',
    ],
    [
      'prefix-similar class token',
      '<p>before <img alt="\\oiint" src="/x.png" class="mw-file-element-extra" /> after</p>',
    ],
    [
      'integral image inside dropped figure',
      '<p>before</p><figure><img alt="\\oiint" src="/x.png" class="mw-file-element" /></figure><p>after</p>',
    ],
    [
      'integral image inside display:none container',
      '<p>before <span style="display:none"><img alt="\\oiint" src="/x.png" class="mw-file-element" /></span> after</p>',
    ],
  ])('keeps %s dropped', (_label, html) => {
    const plain = htmlSectionToPlainText(html);
    expect(plain).not.toContain('∯');
    expect(plain).not.toContain('\\oiint');
  });
});

describe('linearizeMathml — layout rules (#89)', () => {
  it.each([
    ['an empty formula', '', ''],
    ['a formula of whitespace', '  \n ', ''],
    ['a formula holding only a phantom', '<mphantom><mi>x</mi></mphantom>', ''],
    ['token text trimmed of XML whitespace', '<mo> = </mo><mi> x </mi>', '= x'],
    ['a no-break space in text', '<mi>a</mi><mtext>&#160;</mtext><mi>b</mi>', 'a b'],
    ['text directly in a row', '<mrow> abc </mrow>', 'abc'],
    ['an element inside a token', '<mi>a<mglyph alt="g"/>b</mi>', 'ab'],
    [
      'leaf text decoded once and escaped again',
      '<mtext>&amp;lt;</mtext><mo>&lt;</mo><mtext>&amp;amp;</mtext>',
      '&amp;lt; &lt; &amp;amp;',
    ],
    ['a prefix sign', '<mo>−</mo><mn>1</mn>', '−1'],
    ['an infix sign', '<mi>a</mi><mo>−</mo><mi>b</mi>', 'a − b'],
    ['a sign after a relation', '<mi>x</mi><mo>=</mo><mo>−</mo><mi>y</mi>', 'x = −y'],
    ['separators', '<mi>a</mi><mo>,</mo><mi>b</mi><mo>;</mo><mi>c</mi>', 'a, b; c'],
    [
      'bars that open and close by position',
      '<mo>|</mo><mi>x</mi><mo>|</mo><mo>+</mo><mo>|</mo><mi>y</mi><mo>|</mo>',
      '|x| + |y|',
    ],
    ['function application as a space', '<mi>sin</mi><mo>&#x2061;</mo><mi>x</mi>', 'sin x'],
    // Two one-letter operands, which only the U+2061 between them sets apart.
    ['function application between letters', '<mi>f</mi><mo>&#x2061;</mo><mi>x</mi>', 'f x'],
    [
      'function application absorbed by a bracket',
      '<mi>sin</mi><mo>&#x2061;</mo><mo>(</mo><mi>x</mi><mo>)</mo>',
      'sin(x)',
    ],
    [
      'function application absorbed by a bracketed group',
      '<mi>sin</mi><mo>&#x2061;</mo><mrow data-mjx-texclass="INNER"><mo data-mjx-texclass="OPEN">(</mo><mi>x</mi><mo data-mjx-texclass="CLOSE">)</mo></mrow>',
      'sin(x)',
    ],
    ['an invisible operator', '<mn>2</mn><mo>&#x2062;</mo><mi>x</mi>', '2x'],
    ['a name beside a letter', '<mi>i</mi><mi>sin</mi><mi>x</mi>', 'i sin x'],
    ['a name after a bracket', '<msqrt><mn>2</mn></msqrt><mi>sgn</mi>', '√(2) sgn'],
    [
      'a name by MathJax class',
      '<mi mathvariant="normal" data-mjx-texclass="OP">rot</mi><mi>E</mi>',
      'rot E',
    ],
    [
      'a named operator before its arguments',
      '<mo>max</mo><mo>(</mo><mi>a</mi><mo>,</mo><mi>b</mi><mo>)</mo>',
      'max(a, b)',
    ],
    ['a named operator between operands', '<mi>a</mi><mo>mod</mo><mi>b</mi>', 'a mod b'],
    ['a large operator', '<mi>a</mi><mo>∑</mo><mi>b</mi>', 'a ∑ b'],
    ['prefix symbols', '<mo>∂</mo><mi>f</mi><mo>/</mo><mo>∂</mo><mi>x</mi>', '∂f/∂x'],
    ['symbols that end an operand', '<mi>n</mi><mo>!</mo><mo>.</mo>', 'n!.'],
    [
      'an ellipsis as an operand',
      '<msub><mi>x</mi><mn>1</mn></msub><mo>+</mo><mo>⋯</mo><mo>+</mo><msub><mi>x</mi><mi>n</mi></msub>',
      'x₁ + ⋯ + x_n',
    ],
    [
      'a lone operator MathJax marks ordinary',
      '<mn>3</mn><mrow data-mjx-texclass="ORD"><mo>,</mo></mrow><mn>14</mn>',
      '3,14',
    ],
    [
      'a superscript in Unicode forms',
      '<msup><mi>x</mi><mrow><mi>n</mi><mo>+</mo><mn>1</mn></mrow></msup>',
      'xⁿ⁺¹',
    ],
    ['a subscript in Unicode forms', '<msub><mi>a</mi><mn>12</mn></msub>', 'a₁₂'],
    [
      'a marked subscript',
      '<msub><mi>x</mi><mrow><mi>i</mi><mo>+</mo><mn>1</mn></mrow></msub>',
      'x_(i+1)',
    ],
    ['a one-character marked superscript', '<msup><mi>e</mi><mi>x</mi></msup>', 'e^x'],
    ['a star superscript', '<msup><mi>x</mi><mo>∗</mo></msup>', 'x∗'],
    [
      'a dagger in an ordinary wrapper',
      '<msup><mi>A</mi><mrow data-mjx-texclass="ORD"><mo>†</mo></mrow></msup>',
      'A†',
    ],
    [
      'a prime before an argument',
      '<msup><mi>f</mi><mo>′</mo></msup><mo>(</mo><mi>x</mi><mo>)</mo>',
      'f′(x)',
    ],
    [
      'letterless limits',
      '<msubsup><mo>∫</mo><mrow><mo>−</mo><mi>∞</mi></mrow><mi>∞</mi></msubsup><mi>f</mi>',
      '∫_(−∞)^∞ f',
    ],
    [
      'limits in Unicode forms',
      '<msubsup><mo>∫</mo><mn>0</mn><mn>1</mn></msubsup><mi>f</mi><mi>d</mi><mi>x</mi>',
      '∫₀¹ fdx',
    ],
    [
      'operators inside a script',
      '<munderover><mo>∑</mo><mrow><mi>n</mi><mo>=</mo><mn>0</mn></mrow><mrow><mi>N</mi><mo>−</mo><mn>1</mn></mrow></munderover>',
      '∑_(n=0)^(N−1)',
    ],
    [
      'limits under a named operator',
      '<munder><mo>lim</mo><mrow><mi>x</mi><mo>→</mo><mn>0</mn></mrow></munder><mi>f</mi>',
      'lim_(x→0) f',
    ],
    [
      'a row as a base',
      '<msup><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow><mn>2</mn></msup>',
      '(a + b)²',
    ],
    [
      'an exponent on a closing bracket',
      '<mo>(</mo><mi>a</mi><mo>+</mo><mi>b</mi><msup><mo>)</mo><mn>2</mn></msup>',
      '(a + b)²',
    ],
    [
      'a bracketed group as a base',
      '<msup><mrow data-mjx-texclass="INNER"><mo data-mjx-texclass="OPEN">(</mo><mi>a</mi><mo>+</mo><mi>b</mi><mo data-mjx-texclass="CLOSE">)</mo></mrow><mn>2</mn></msup>',
      '(a + b)²',
    ],
    [
      'two bracketed groups as a base',
      '<msup><mrow><mo>(</mo><mi>a</mi><mo>)</mo><mo>(</mo><mi>b</mi><mo>)</mo></mrow><mn>2</mn></msup>',
      '((a)(b))²',
    ],
    ['an empty base', '<msup><mrow></mrow><mn>14</mn></msup><mi>C</mi>', '¹⁴C'],
    [
      'a subscript holding only an empty-base subscript',
      '<msub><mi>f</mi><msub><mrow></mrow><mtext>RE</mtext></msub></msub>',
      'f_(RE)',
    ],
    [
      'a one-character subscript holding only an empty-base subscript',
      '<msub><mi>a</mi><msub><mrow></mrow><mi>i</mi></msub></msub><mi>b</mi>',
      'a_i b',
    ],
    [
      'a Unicode-form subscript holding only an empty-base subscript',
      '<msub><mi>x</mi><msub><mrow></mrow><mn>2</mn></msub></msub>',
      'x₂',
    ],
    [
      'empty-base subscripts nested three deep',
      '<msub><mi>f</mi><msub><mrow></mrow><msub><mrow></mrow><msub><mrow></mrow><mtext>RE</mtext></msub></msub></msub></msub>',
      'f_(RE)',
    ],
    [
      'a superscript holding only an empty-base superscript',
      '<msup><mi>x</mi><mrow><msup><mrow></mrow><mfrac><mi>a</mi><mi>b</mi></mfrac></msup></mrow></msup>',
      'x^(a/b)',
    ],
    [
      'a superscript holding an empty-base subscript',
      '<msup><mi>x</mi><msub><mrow></mrow><mi>a</mi></msub></msup>',
      'x^(_a)',
    ],
    [
      'a subscript holding an empty-base subscript beside more',
      '<msub><mi>x</mi><mrow><msub><mrow></mrow><mi>a</mi></msub><mi>b</mi></mrow></msub>',
      'x_(_a b)',
    ],
    [
      'scripts nested three deep',
      '<msup><mi>x</mi><msup><mi>y</mi><msup><mi>z</mi><mn>2</mn></msup></msup></msup>',
      'x^(y^(z²))',
    ],
    [
      'Unicode-form scripts nested three deep',
      '<msup><mn>2</mn><msup><mn>2</mn><msup><mn>2</mn><mn>2</mn></msup></msup></msup>',
      '2^(2^(2²))',
    ],
    [
      'operands after one-character marks',
      '<msub><mi>a</mi><mi>i</mi></msub><msub><mi>b</mi><mi>j</mi></msub><mn>2</mn>',
      'a_i b_j 2',
    ],
    [
      'an operand after a Unicode-form script',
      '<msub><mi>a</mi><mn>1</mn></msub><mi>b</mi>',
      'a₁b',
    ],
    [
      'an accent over one character',
      '<mover><mi>f</mi><mo stretchy="true">^</mo></mover>',
      'f\u{302}',
    ],
    [
      'dot accents',
      '<mover><mi>x</mi><mo>˙</mo></mover><mo>,</mo><mover><mi>y</mi><mo>¨</mo></mover>',
      'x\u{307}, y\u{308}',
    ],
    [
      'stacked accents',
      '<mover><mover><mi>x</mi><mo>^</mo></mover><mo>~</mo></mover>',
      'x\u{302}\u{303}',
    ],
    [
      'an underline under a vector',
      '<munder><mover><mi>D</mi><mo>→</mo></mover><mo>_</mo></munder>',
      'D\u{20d7}\u{332}',
    ],
    [
      'an accent over more than one character',
      '<mover><mrow><mi>a</mi><mi>b</mi></mrow><mo>→</mo></mover>',
      '(ab)^→',
    ],
    ['a brace', '<munder><mrow><mi>a</mi><mi>b</mi></mrow><mo>⏟</mo></munder>', 'ab'],
    [
      'a braced span with its label',
      '<mover><mover><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow><mo>⏞</mo></mover><mtext>sum</mtext></mover>',
      '(a + b)^(sum)',
    ],
    [
      'prescripts',
      '<mmultiscripts><mi>C</mi><mprescripts/><mn>6</mn><mn>14</mn></mmultiscripts>',
      '₆¹⁴C',
    ],
    [
      'postscripts with empty places',
      '<mmultiscripts><mi>R</mi><mi>i</mi><none/><none/><mi>j</mi></mmultiscripts>',
      'R_i^j',
    ],
    [
      'a fraction with a row above',
      '<mfrac><mrow><mi>a</mi><mo>+</mo><mi>b</mi></mrow><mn>2</mn></mfrac>',
      '(a + b)/2',
    ],
    ['a fraction set apart', '<mn>2</mn><mfrac><mi>a</mi><mi>b</mi></mfrac><mi>c</mi>', '2 a/b c'],
    [
      'a fraction before a bracket',
      '<mfrac><mn>1</mn><msqrt><mn>3</mn></msqrt></mfrac><mo>(</mo><mi>i</mi><mo>+</mo><mi>j</mi><mo>)</mo>',
      '1/√(3) (i + j)',
    ],
    [
      'a fraction before a bracket inside a script',
      '<msup><mi>e</mi><mrow><mfrac><mn>1</mn><mn>2</mn></mfrac><mo>(</mo><mi>a</mi><mo>+</mo><mi>b</mi><mo>)</mo></mrow></msup>',
      'e^(1/2 (a+b))',
    ],
    [
      'a bracket before a fraction',
      '<mo>(</mo><mi>a</mi><mo>)</mo><mfrac><mn>1</mn><mn>2</mn></mfrac>',
      '(a) 1/2',
    ],
    [
      'a fraction before a closing bracket and a separator',
      '<mo>(</mo><mfrac><mn>1</mn><mn>2</mn></mfrac><mo>)</mo><mo>,</mo><mfrac><mn>1</mn><mn>3</mn></mfrac>',
      '(1/2), 1/3',
    ],
    [
      'a binomial',
      '<mrow data-mjx-texclass="ORD"><mo data-mjx-texclass="OPEN">(</mo><mfrac linethickness="0"><mi>n</mi><mi>k</mi></mfrac><mo data-mjx-texclass="CLOSE">)</mo></mrow>',
      '(n k)',
    ],
    ['a square root of a token', '<msqrt><mi>x</mi></msqrt>', '√(x)'],
    ['a square root of a row', '<msqrt><mi>x</mi><mo>+</mo><mn>1</mn></msqrt>', '√(x + 1)'],
    ['a cube root', '<mroot><mi>x</mi><mn>3</mn></mroot>', '∛(x)'],
    [
      'an nth root',
      '<mroot><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow><mi>n</mi></mroot>',
      '√[n](x + 1)',
    ],
    [
      'a root index with operators',
      '<mroot><mi>x</mi><mrow><mi>n</mi><mo>+</mo><mn>1</mn></mrow></mroot>',
      '√[n+1](x)',
    ],
    [
      'an inline table',
      '<mtable><mtr><mtd><mi>a</mi></mtd><mtd><mi>b</mi></mtd></mtr><mtr><mtd><mi>c</mi></mtd><mtd><mi>d</mi></mtd></mtr></mtable>',
      'a b; c d',
    ],
    [
      'an inline table through wrappers',
      '<mrow><mstyle><mtable><mtr><mtd><mi>a</mi></mtd><mtd><mo>=</mo><mn>1</mn></mtd></mtr><mtr><mtd><mi>b</mi></mtd><mtd><mo>=</mo><mn>2</mn></mtd></mtr></mtable></mstyle></mrow>',
      'a = 1; b = 2',
    ],
    ['a space', '<mi>a</mi><mspace width="1em"/><mi>b</mi>', 'a b'],
    ['a negative space', '<mi>a</mi><mo>/</mo><mspace width="-0.167em"></mspace><mi>b</mi>', 'a/b'],
    [
      'a space at the edge of a wrapper',
      '<mi>a</mi><mrow><mspace width="1em"></mspace><mi>b</mi></mrow>',
      'a b',
    ],
    ['an unknown element', '<mfoo><mi>a</mi><mo>=</mo><mi>b</mi></mfoo>', 'a = b'],
    [
      'a TeX annotation',
      '<semantics><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow><annotation encoding="application/x-tex">x+1</annotation></semantics>',
      'x + 1',
    ],
    [
      'a Content MathML annotation',
      '<mi>y</mi><annotation-xml encoding="MathML-Content"><ci>y</ci></annotation-xml>',
      'y',
    ],
    [
      'enclosing and styling wrappers',
      '<mstyle><menclose notation="box"><mpadded><merror><mtext>x</mtext></merror></mpadded></menclose></mstyle><mo>=</mo><mn>1</mn>',
      'x = 1',
    ],
    ['elements left open', '<mrow><mi>a</mi><mo>+</mo><msup><mi>b</mi><mn>2', 'a + b²'],
    [
      'close tags with no open element',
      '<mi>a</mi></mrow></msup><mo>+</mo><mi>b</mi></mi>',
      'a + b',
    ],
    ['a bare less-than sign', '<mi>a</mi> < <mi>b</mi>', 'a&lt;b'],
    [
      'a quoted greater-than sign in an attribute',
      '<mi title="a>b">x</mi><mo>+</mo><mi>y</mi>',
      'x + y',
    ],
    ['namespace prefixes', '<m:mrow><m:mi>x</m:mi><m:mo>=</m:mo><m:mn>1</m:mn></m:mrow>', 'x = 1'],
    ['a self-closed token', '<mi/><mi>x</mi>', 'x'],
    ['an empty element left open', '<mi>a</mi><mspace width="1em"><mi>b</mi>', 'a b'],
  ])('reads %s', (_name, body, expected) => {
    expect(linearizeMathml(body, false)).toBe(expected);
  });

  it.each([
    [
      'a table through wrappers',
      '<mrow><mstyle><mtable><mtr><mtd><mi>a</mi></mtd><mtd><mo>=</mo><mn>1</mn></mtd></mtr><mtr><mtd><mi>b</mi></mtd><mtd><mo>=</mo><mn>2</mn></mtd></mtr></mtable></mstyle></mrow>',
      'a = 1<br>b = 2',
    ],
    [
      'a table beside other content',
      '<mi>x</mi><mo>=</mo><mtable><mtr><mtd><mn>1</mn></mtd></mtr><mtr><mtd><mn>2</mn></mtd></mtr></mtable>',
      'x = 1; 2',
    ],
    [
      'a table nested in a cell',
      '<mtable><mtr><mtd><mtable><mtr><mtd><mi>a</mi></mtd></mtr><mtr><mtd><mi>b</mi></mtd></mtr></mtable></mtd><mtd><mi>c</mi></mtd></mtr><mtr><mtd><mi>d</mi></mtd></mtr></mtable>',
      'a; b c<br>d',
    ],
    [
      'a labeled row',
      '<mtable><mlabeledtr><mtd><mtext>(1)</mtext></mtd><mtd><mi>x</mi><mo>=</mo><mn>1</mn></mtd></mlabeledtr></mtable>',
      '(1) x = 1',
    ],
    [
      'a table with an empty row',
      '<mtable><mtr><mtd><mi>a</mi></mtd></mtr><mtr><mtd></mtd></mtr><mtr><mtd><mi>b</mi></mtd></mtr></mtable>',
      'a<br>b',
    ],
    ['a formula with no table', '<mi>x</mi><mo>=</mo><mn>1</mn>', 'x = 1'],
  ])('reads %s in a display formula', (_name, body, expected) => {
    expect(linearizeMathml(body, true)).toBe(expected);
  });
});

/** `size` characters of `unit` repeated, so every shape grows by the same count. */
const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));

describe('linearizeMathml — stays linear in the markup (#89)', () => {
  const linearize = (body: string) => linearizeMathml(body, true);

  // Each shape reaches a regex over markup-sized text — the entity decoder, an attribute read, the
  // final spacing pass — so each starts at 1,250 characters and its 64× span ends at 80,000, below
  // the size where Bun's regex engine changes mode. The digit runs below carry the span to 320,000.
  it.each([
    ['one long line ending in a break', (n: number) => `${fill('§1 x', n)}\ny`],
    ['breaks throughout', (n: number) => fill('  \r\n', n)],
    ['a token of breaks', (n: number) => `<mtext>${fill('  \r\n', n)}x</mtext>`],
    ['nested rows', (n: number) => fill('<mrow>', n)],
    ['nested square roots', (n: number) => `${fill('<msqrt>', n)}x`],
    ['nested superscripts', (n: number) => fill('<msup><mi>x</mi>', n)],
    ['nested Unicode-form superscripts', (n: number) => fill('<msup><mn>2</mn>', n)],
    ['nested empty-base subscripts', (n: number) => `${fill('<msub><mrow></mrow>', n)}x`],
    [
      'nested empty-base scripts of alternating position',
      (n: number) => `${fill('<msub><mrow></mrow><msup><mrow></mrow>', n)}x`,
    ],
    [
      'nested accents',
      (n: number) => `${fill('<mover>', n / 2)}<mi>x</mi>${fill('<mo>^</mo></mover>', n / 2)}`,
    ],
    ['nested fractions', (n: number) => fill('<mfrac><mi>a</mi>', n)],
    ['nested tables', (n: number) => fill('<mtable><mtr><mtd>', n)],
    ['nested multiscripts', (n: number) => fill('<mmultiscripts><mi>x</mi><mprescripts/>', n)],
    ['token tags never closed', (n: number) => `${fill('<mi', n / 2)}${fill('>', n / 2)}`],
    ['unclosed quotes in tags', (n: number) => fill('<mo "', n)],
    ['unclosed single quotes in tags', (n: number) => fill("<mi '", n)],
    ['rows and stray close tags', (n: number) => `${fill('<mrow>', n / 2)}${fill('</mi>', n / 2)}`],
    [
      'rows of tokens closed by rows',
      (n: number) => `${fill('<mrow><mi>', n / 2)}${fill('</mrow>', n / 2)}`,
    ],
    ['open operators then text', (n: number) => `${fill('<mo>', n / 2)}${fill('x', n / 2)}`],
    ['operators', (n: number) => fill('<mo>+</mo><mi>x</mi><mo>=</mo>', n)],
    ['function applications', (n: number) => fill('<mi>sin</mi><mo>&#x2061;</mo>', n)],
    ['one long operator', (n: number) => `<mo>${fill('=', n)}</mo>`],
    ['one token of combining marks', (n: number) => `<mi>x${fill('\u{302}', n)}</mi>`],
    ['escaped ampersands', (n: number) => fill('&amp;', n)],
    ['one unterminated character reference', (n: number) => `&#${fill('1', n)}`],
    ['brackets beside spaces', (n: number) => fill('( , ', n)],
    ['class attributes', (n: number) => `<mrow${fill(' data-mjx-texclass', n)}><mo>,</mo></mrow>`],
    ['width attributes', (n: number) => `<mspace${fill(' width=', n)}/>`],
    [
      'line thickness attributes',
      (n: number) => `<mfrac${fill(' linethickness=', n)}><mi>a</mi><mi>b</mi></mfrac>`,
    ],
  ])(
    'stays linear on %s',
    (_name, shape) => {
      expectLinearGrowth(linearize, shape, 1_250);
    },
    0,
  );

  it.each([
    ['a digit run', (n: number) => `<mn>${fill('1', n)}</mn>`],
    ['a digit-run superscript', (n: number) => `<msup><mi>x</mi><mn>${fill('1', n)}</mn></msup>`],
  ])(
    'stays linear across the full span on %s',
    (_name, shape) => {
      expectLinearGrowth(linearize, shape, 5_000);
    },
    0,
  );
});

describe('htmlSectionToPlainText — formulas stay linear in the payload (#89)', () => {
  // The formula match and the renderer's regex passes run over the whole payload, so each shape
  // starts at 625 characters and its 64× span ends at 40,000, as the renderer's other timing suites do.
  it.each([
    ['formula tags never closed', (n: number) => fill('<math', n)],
    ['formulas never closed', (n: number) => fill('<math>', n)],
    ['one unclosed formula', (n: number) => `<math>${fill('x', n)}`],
    ['unclosed formulas with text', (n: number) => fill('<math>x', n)],
    ['close tags never finished', (n: number) => `<math>${fill('</math', n)}`],
    ['one open tag with many attributes', (n: number) => `<math${fill(' a="b"', n)}>x</math>`],
    ['one open tag with an unclosed quote', (n: number) => `<p><math a="${fill('x', n)}`],
    ['inline formulas', (n: number) => `<p>${fill('<math>x</math>', n)}</p>`],
    [
      'display formulas',
      (n: number) => `<p>${fill('<math display="block"><mi>x</mi></math>', n)}</p>`,
    ],
    ['one formula holding a long line', (n: number) => `<math>${fill('§1 x', n)}\ny</math>`],
    ['one formula holding breaks', (n: number) => `<math>${fill('  \r\n', n)}</math>`],
    [
      'one display table',
      (n: number) =>
        `<math display="block"><mtable>${fill('<mtr><mtd><mi>x</mi></mtd></mtr>', n)}</mtable></math>`,
    ],
    ['unclosed img tags', (n: number) => `${fill('<img ', n)}>`],
    [
      'one img tag with repeated class attributes',
      (n: number) => `<img${fill(' class="x"', n)} alt="\\oiint">`,
    ],
    [
      'one img tag with an unclosed class quote',
      (n: number) => `<img class="${fill('a ', n)} alt="\\oiint">`,
    ],
    [
      'repeated mw-file-element integral images',
      (n: number) => `<p>${fill('<img alt="\\oiint" class="mw-file-element">', n)}</p>`,
    ],
    [
      'img tag beside long line ending in a break',
      (n: number) => `<p><img alt="\\oiint" class="mw-file-element">${fill('§1 x', n)}\ny</p>`,
    ],
    [
      'img tag beside repeated CRLF breaks',
      (n: number) => `<p><img alt="\\oiint" class="mw-file-element">${fill('  \r\n', n)}</p>`,
    ],
  ])(
    'stays linear on %s',
    (_name, shape) => {
      expectLinearGrowth(htmlSectionToPlainText, shape, 625);
    },
    0,
  );
});
