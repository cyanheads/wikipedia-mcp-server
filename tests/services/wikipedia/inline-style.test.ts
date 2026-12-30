/**
 * @fileoverview Unit and linear-time tests for the shared inline CSS style parser and cascade helpers.
 * @module tests/services/wikipedia/inline-style.test
 */

import { describe, expect, it } from 'vitest';
import {
  hasOverriddenDisplayNone,
  hasTextDecoration,
  hasVisibleBorderTop,
  isBlockDisplay,
  isHiddenByInlineStyle,
  isNegativeMarginInlineBlock,
} from '@/services/wikipedia/inline-style.js';
import { expectLinearGrowth } from '../../helpers/cpu-growth.js';

describe('inline-style CSS cascade helpers', () => {
  describe('isHiddenByInlineStyle and hasOverriddenDisplayNone (#135)', () => {
    it.each([
      ['plain display:none', '<span style="display:none">', true, false],
      [
        'display:none with trailing declarations',
        '<span style="display:none; padding:0">',
        true,
        false,
      ],
      ['single-quoted display:none', "<span style='display: none;'>", true, false],
      ['unquoted display:none', '<span style=display:none>', true, false],
      ['entity-encoded colon in style', '<span style="display&#58;none">', true, false],
      [
        '!important display:none beats later plain override',
        '<span style="display:none !important; display:inline-block">',
        true,
        false,
      ],
      [
        'empty override does not cancel display:none',
        '<span style="display:none; display: ;">',
        true,
        false,
      ],
      ['comment inside value', '<span style="display:/* hidden */none">', true, false],
      [
        'unclosed comment hides trailing override',
        '<span style="display:none; /* display:inline-block">',
        true,
        false,
      ],
      [
        'later plain display overrides display:none',
        '<span style="display:none; display:inline-block">',
        false,
        true,
      ],
      [
        'later !important beats earlier !important',
        '<span style="display:none !important; display:inline-block !important">',
        false,
        true,
      ],
      [
        'earlier !important beats later plain display:none',
        '<span style="display:inline-block !important; display:none">',
        false,
        true,
      ],
      [
        'entity-encoded override',
        '<span style="display&#58;none; display&#58;inline-block">',
        false,
        true,
      ],
      [
        'custom property --x-display:none is not display',
        '<span style="--x-display:none">',
        false,
        false,
      ],
      ['data-style attribute is not style', '<span data-style="display:none">', false, false],
      [
        'style text inside another attribute value is ignored',
        '<span title="style=\'display:none\'">',
        false,
        false,
      ],
      [
        'commented-out display:none does not trigger override',
        '<span style="/* display:none; */ display:inline-block">',
        false,
        false,
      ],
      [
        'semicolon inside quoted content string does not split declarations',
        '<span style="content:\'; display:none\'">',
        false,
        false,
      ],
      ['no style attribute', '<span class="nowrap">', false, false],
      [
        'first style attribute wins when duplicated',
        '<span style="display:inline-block" style="display:none">',
        false,
        false,
      ],
      [
        'comment splitting identifier name does not match display',
        '<span style="dis/*c*/play:none">',
        false,
        false,
      ],
    ])('%s', (_label, tag, hidden, overridden) => {
      expect(isHiddenByInlineStyle(tag)).toBe(hidden);
      expect(hasOverriddenDisplayNone(tag)).toBe(overridden);
    });
  });

  describe('isBlockDisplay', () => {
    it.each([
      ['<span style="display:block; line-height:1em;">', true],
      ['<span style="display: none; display: block !important">', true],
      ['<span style="display:inline-block">', false],
      ['<span style="display:block; display:inline">', false],
    ])('%s -> %s', (tag, expected) => {
      expect(isBlockDisplay(tag)).toBe(expected);
    });
  });

  describe('isNegativeMarginInlineBlock (#134)', () => {
    it.each([
      ['<span style="display:inline-block;margin-bottom:-0.3em;">', true],
      ['<span style="display:inline-block; margin-bottom:-.4em;">', true],
      ['<span style="display:inline-block; margin-bottom:-2px">', true],
      ['<span style="display:inline-block; margin-bottom:-10%">', true],
      ['<span style="display:inline-block; margin-bottom:-0">', false],
      ['<span style="display:inline-block; margin-bottom:-0px">', false],
      ['<span style="display:inline-block; margin-bottom:-0.0em">', false],
      ['<span style="display:inline-block; margin-bottom:-.0rem">', false],
      ['<span style="display:inline-block; margin-bottom:0.3em">', false],
      ['<span style="display:inline-block; vertical-align:top">', false],
      ['<span style="display:block; margin-bottom:-0.3em">', false],
      ['<span style="display:inline-block; margin-bottom:-0.3em; margin-bottom:0">', false],
      [
        '<span style="display:inline-block; margin-bottom:-0.3em !important; margin-bottom:0">',
        true,
      ],
    ])('%s -> %s', (tag, expected) => {
      expect(isNegativeMarginInlineBlock(tag)).toBe(expected);
    });
  });

  describe('text decoration (#136, #145)', () => {
    it.each([
      ['<span style="text-decoration:overline;">', true],
      ['<u style="text-decoration:overline">', true],
      ['<span style="text-decoration: underline overline;">', true],
      ['<span style="text-decoration: underline/*c*/overline;">', true],
      ['<span style="text-decoration-line: overline;">', true],
      ['<span style="text-decoration: overline; text-decoration-color: red;">', true],
      ['<span style="text-decoration: overline !important; text-decoration: none;">', true],
      ['<span style="text-decoration: overline !important; text-decoration-line: none;">', true],
      ['<span style="text-decoration: overline; text-decoration: none;">', false],
      ['<span style="text-decoration: overline; text-decoration-line: none;">', false],
      ['<span style="text-decoration-line: overline; text-decoration: none;">', false],
      ['<span style="text-decoration: underline;">', false],
      ['<span style="--text-decoration: overline;">', false],
      ['<span style="text-decoration: my-overline;">', false],
    ])('%s -> %s', (tag, expected) => {
      expect(hasTextDecoration(tag, 'overline')).toBe(expected);
      expect(hasTextDecoration(tag.replaceAll('overline', 'line-through'), 'line-through')).toBe(
        expected,
      );
    });
  });

  describe('hasVisibleBorderTop (#136)', () => {
    it.each([
      ['<span style="border-top:1px solid; padding:0 0.1em;">', true],
      ['<span style="border-top: 1px solid rgb(0 0 0);">', true],
      ['<span style="border-top: none; border-top: 1px solid;">', true],
      ['<span style="border-top: 1px solid !important; border-top: none;">', true],
      ['<span style="border-top: none;">', false],
      ['<span style="border-top: hidden;">', false],
      ['<span style="border-top: 0;">', false],
      ['<span style="border-top: 0px;">', false],
      ['<span style="border-top: 0em;">', false],
      ['<span style="border-top: 0.0px solid black;">', false],
      ['<span style="border-top: .0em solid;">', false],
      ['<span style="border-top: 1px none;">', false],
      ['<span style="border-top: 1px solid; border-top: none;">', false],
      ['<span style="border-top-color: var(--color-base,#202122);">', false],
      ['<span style="border: 1px solid transparent; border-top-color: black;">', false],
    ])('%s -> %s', (tag, expected) => {
      expect(hasVisibleBorderTop(tag)).toBe(expected);
    });
  });

  describe('linear-time bounds', () => {
    const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length));

    it.each([
      ['repeated declarations', (n: number) => `<span style="${fill('display:none;', n)}">`],
      [
        'repeated unclosed CSS comments',
        (n: number) => `<span style="${fill('/* ', n)}display:none">`,
      ],
      [
        'repeated non-style attributes',
        (n: number) => `<span${fill(' data-x="1"', n)} style="display:none">`,
      ],
      ['long border-top value', (n: number) => `<span style="border-top:${fill(' 0px', n)}">`],
    ])(
      'stays linear on %s',
      (_label, shape) => {
        expectLinearGrowth(isHiddenByInlineStyle, shape, 1_250);
        expectLinearGrowth(hasVisibleBorderTop, shape, 1_250);
      },
      0,
    );
  });
});
