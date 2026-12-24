/**
 * @fileoverview Tests for CirrusSearch query normalization (issue #125).
 * @module tests/services/wikipedia/search-query.test
 */

import { describe, expect, it } from 'vitest';
import { normalizeSearchQuery } from '@/services/wikipedia/search-query.js';
import { expectLinearGrowth } from '../../helpers/cpu-growth.js';

describe('normalizeSearchQuery', () => {
  it.each([
    ['empty string', ''],
    ['whitespace only', '   '],
    ['plain keywords', 'Great Seattle Fire'],
    ['unicode keywords', '東京タワー'],
    ['straight phrase', '"Great Seattle Fire"'],
    ['straight incategory', 'incategory:"1648 treaties"'],
    ['straight intitle', 'intitle:"Peace of Westphalia"'],
    ['straight deepcat', 'deepcat:"1648 treaties"'],
    ['straight linksto', 'linksto:"Great Seattle Fire"'],
    ['straight escaped inner quotes', 'incategory:"Foo \\"Bar\\""'],
    ['insource regex', 'insource:/foo/'],
    ['negated insource regex', '-insource:/foo/'],
    ['intitle regex', 'intitle:/foo/'],
    ['negated intitle regex', '-intitle:/foo/'],
  ])('leaves existing straight/plain queries unchanged: %s', (_label, input) => {
    expect(normalizeSearchQuery(input)).toBe(input);
  });

  const STRAIGHTENED_CASES: ReadonlyArray<readonly [string, string, string]> = [
    // English / curved double quotes “…” (U+201C…U+201D)
    ['bare curly phrase', '“Great Seattle Fire”', '"Great Seattle Fire"'],
    ['incategory curly', 'incategory:“1648 treaties”', 'incategory:"1648 treaties"'],
    ['intitle curly', 'intitle:“Peace of Westphalia”', 'intitle:"Peace of Westphalia"'],
    ['deepcat curly', 'deepcat:“1648 treaties”', 'deepcat:"1648 treaties"'],
    ['linksto curly', 'linksto:“Great Seattle Fire”', 'linksto:"Great Seattle Fire"'],
    ['insource phrase curly', 'insource:“exact phrase”', 'insource:"exact phrase"'],
    ['negated insource phrase curly', '-insource:“exact phrase”', '-insource:"exact phrase"'],
    [
      'negated intitle phrase curly',
      '-intitle:“Peace of Westphalia”',
      '-intitle:"Peace of Westphalia"',
    ],
    [
      'nearcoord with curly phrase',
      'nearcoord:500m,47.6017,-122.3319 “Great Seattle Fire”',
      'nearcoord:500m,47.6017,-122.3319 "Great Seattle Fire"',
    ],
    [
      'straight phrase followed by curly phrase',
      '"Seattle" “Great Fire of London”',
      '"Seattle" "Great Fire of London"',
    ],
    [
      'curly phrase followed by straight phrase',
      '“Seattle” "Great Fire of London"',
      '"Seattle" "Great Fire of London"',
    ],
    [
      'two consecutive curly phrases',
      '“Great Seattle Fire” “Peace of Westphalia”',
      '"Great Seattle Fire" "Peace of Westphalia"',
    ],

    // German / low-high double quotes „…“ (U+201E…U+201C) and „…” (U+201E…U+201D)
    ['German low-high phrase', '„Great Seattle Fire“', '"Great Seattle Fire"'],
    ['German low-high incategory', 'incategory:„1648 treaties“', 'incategory:"1648 treaties"'],
    ['German low-right phrase', '„Great Seattle Fire”', '"Great Seattle Fire"'],
    ['German low-right incategory', 'incategory:„1648 treaties”', 'incategory:"1648 treaties"'],
    ['German low-high followed by English curly', '„foo“ “bar”', '"foo" "bar"'],
    ['German low-right followed by low-high', '„foo” „bar“', '"foo" "bar"'],

    // Guillemets «…» (U+00AB…U+00BB), keeping inner whitespace as typed
    ['tight guillemets', 'incategory:«1648 treaties»', 'incategory:"1648 treaties"'],
    [
      'spaced guillemets keep inner spaces',
      'incategory:« 1648 treaties »',
      'incategory:" 1648 treaties "',
    ],
    [
      'bare spaced guillemets keep inner spaces',
      '« Great Seattle Fire »',
      '" Great Seattle Fire "',
    ],

    // Fullwidth double quotes ＂…＂ (U+FF02…U+FF02)
    ['fullwidth incategory', 'incategory:＂1648 treaties＂', 'incategory:"1648 treaties"'],
    ['multiple fullwidth phrases', '＂Seattle＂ ＂London＂', '"Seattle" "London"'],

    // Mixed styles in one query
    [
      'all four typographic styles in one query',
      'incategory:“1648 treaties” intitle:«Peace» „Westphalia“ ＂Europe＂',
      'incategory:"1648 treaties" intitle:"Peace" "Westphalia" "Europe"',
    ],

    // Interactions with escapes, regexes, lone marks, and apostrophes
    [
      'escaped quotes inside straight span do not block following curly pair',
      'incategory:"Foo \\"Bar\\"" “baz”',
      'incategory:"Foo \\"Bar\\"" "baz"',
    ],
    [
      'escaped backslash before straight closer lets following curly pair straighten',
      'incategory:"Foo \\\\" “baz”',
      'incategory:"Foo \\\\" "baz"',
    ],
    [
      'escaped slashes inside insource regex leave regex intact and straighten trailing pair',
      'insource:/a\\/“b”\\/c/ “d”',
      'insource:/a\\/“b”\\/c/ "d"',
    ],
    [
      'escaped backslash before regex closer ends regex cleanly',
      'insource:/a\\\\/ “d”',
      'insource:/a\\\\/ "d"',
    ],
    [
      'negated intitle regex with escaped slash followed by curly pair',
      '-intitle:/“foo”\\/bar/ “baz”',
      '-intitle:/“foo”\\/bar/ "baz"',
    ],
    [
      'parenthesized regexes protect interior and straighten trailing pair',
      '(insource:/“foo”/) (-intitle:/“bar”/) “baz”',
      '(insource:/“foo”/) (-intitle:/“bar”/) "baz"',
    ],
    [
      'non-boundary lookalike regex prefix does not shield curly pair',
      'myinsource:/“foo”/ foo-insource:/“bar”/',
      'myinsource:/"foo"/ foo-insource:/"bar"/',
    ],
    [
      'curly pair wrapping literal insource:/ text straightens cleanly',
      '“insource:/bar/”',
      '"insource:/bar/"',
    ],
    [
      'lone inch mark before valid curly pair',
      '27” “Great Seattle Fire”',
      '27” "Great Seattle Fire"',
    ],
    [
      'valid curly pair before lone inch mark',
      '“Great Seattle Fire” 27”',
      '"Great Seattle Fire" 27”',
    ],
    [
      'unclosed curly opener before valid guillemets',
      '“unmatched «matched»',
      '“unmatched "matched"',
    ],
    [
      'unclosed curly opener before valid German pair',
      '“unmatched „matched“',
      '“unmatched "matched"',
    ],
    [
      'apostrophes stay while curly double quotes straighten',
      'O’Reilly’s “guide”',
      'O’Reilly’s "guide"',
    ],
    ['even trailing backslashes inside curly pair straighten safely', '“foo\\\\”', '"foo\\\\"'],
  ];

  it.each(STRAIGHTENED_CASES)('straightens %s', (_label, input, expected) => {
    expect(normalizeSearchQuery(input)).toBe(expected);
  });

  const UNTOUCHED_CASES: ReadonlyArray<readonly [string, string]> = [
    // Lone / unmatched marks and reversed pairs
    ['lone right curly inch mark', '27” monitor'],
    ['multiple right curly inch marks', '27” monitor 32” monitor'],
    ['right curly never opens a pair', '”foo”'],
    ['reversed curly marks', '”backwards“'],
    ['reversed guillemets', '»backwards«'],
    ['stray left curly opener', '“unclosed phrase'],
    ['stray German low opener', '„unclosed phrase'],
    ['stray left guillemet', '«unclosed phrase'],
    ['stray fullwidth quote', '＂unclosed phrase'],

    // Inside straight-quoted spans
    ['curly pair inside straight quotes', '"foo “bar” baz"'],
    ['guillemets inside straight quotes', '"foo «bar» baz"'],
    ['German pair inside straight quotes', '"foo „bar“ baz"'],
    ['fullwidth pair inside straight quotes', '"foo ＂bar＂ baz"'],
    ['escaped quotes + curly pair inside straight span', 'incategory:"Foo \\"“Bar”\\""'],
    [
      'escaped backslash + escaped quote keeps straight span open',
      'incategory:"Foo \\\\\\" “baz”"',
    ],
    [
      'unclosed straight quote leaves trailing curly pair untouched',
      '27" monitor “Great Seattle Fire”',
    ],

    // Inside CirrusSearch regexes
    ['curly pair inside insource regex', 'insource:/“test”/'],
    ['curly pair inside negated insource regex', '-insource:/“test”/'],
    ['curly pair inside intitle regex', 'intitle:/“test”/'],
    ['curly pair inside negated intitle regex', '-intitle:/“test”/'],
    ['unclosed insource regex leaves remainder untouched', 'insource:/unclosed “test”'],
    ['unclosed intitle regex leaves remainder untouched', 'intitle:/unclosed “test”'],
    ['unclosed opener cannot steal closer inside regex', '“unclosed insource:/foo”bar/'],

    // Candidate typographic pair crossing a straight "
    ['curly pair wrapping straight phrase', '“foo "bar" baz”'],
    ['guillemets wrapping straight phrase', '«foo "bar" baz»'],
    ['German pair wrapping straight phrase', '„foo "bar" baz“'],
    ['fullwidth pair wrapping straight phrase', '＂foo "bar" baz＂'],
    ['curly pair crossing lone straight quote', '“foo "bar”'],

    // Odd trailing backslash inside candidate pair (would escape closing ASCII ")
    ['odd trailing backslash before closer', '“foo\\”'],
    ['odd trailing backslash before protected straight span', '“foo\\” "hello “world”"'],

    // Corner brackets and single quotes / apostrophes
    ['CJK single corner brackets', '「Great Seattle Fire」'],
    ['CJK double corner brackets', '『Great Seattle Fire』'],
    ['single curly quotes', '‘Great Seattle Fire’'],
    ['curly apostrophe', 'O’Reilly'],
  ];

  it.each(UNTOUCHED_CASES)('leaves untouched: %s', (_label, input) => {
    expect(normalizeSearchQuery(input)).toBe(input);
  });

  it('is idempotent across every normalized and untouched test case', () => {
    const allInputs = [
      ...STRAIGHTENED_CASES.map(([, input]) => input),
      ...UNTOUCHED_CASES.map(([, input]) => input),
    ];
    for (const input of allInputs) {
      const once = normalizeSearchQuery(input);
      expect(normalizeSearchQuery(once)).toBe(once);
    }
  });
});

describe('normalizeSearchQuery — work stays linear in input size (issue #125)', () => {
  const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));

  it.each([
    ['repeated unclosed left curly quotes', (n: number) => '“'.repeat(n)],
    ['repeated unclosed German low quotes', (n: number) => '„'.repeat(n)],
    ['repeated unclosed guillemets', (n: number) => '«'.repeat(n)],
    ['repeated unclosed openers before straight quote', (n: number) => `${'“'.repeat(n - 1)}"`],
    [
      'repeated unclosed openers before backslashes and closer',
      (n: number) => `${'“'.repeat(Math.floor(n / 2))}${'\\'.repeat(Math.floor(n / 2))}”`,
    ],
    ['repeated insource:/ tokens', (n: number) => fill('insource:/', n)],
    ['repeated space-separated insource: prefixes', (n: number) => fill('insource: ', n)],
    ['one long line ending in a break', (n: number) => `${fill('§1 x', n)}\ny`],
    ['breaks throughout', (n: number) => fill('  \r\n', n)],
  ])(
    'stays linear on %s',
    (_label, shape) => {
      expectLinearGrowth(normalizeSearchQuery, shape, 5_000);
    },
    0,
  );
});
