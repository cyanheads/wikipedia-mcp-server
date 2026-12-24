/**
 * @fileoverview Wikipedia edition selection for all tool inputs.
 * @module mcp-server/tools/utils/language-input
 */
import { z } from '@cyanheads/mcp-ts-core';

/** Default Wikipedia language edition when neither `language` nor a URL edition is supplied. */
export const DEFAULT_LANGUAGE = 'en';

/** Forms send "" for an untouched field. Preserve every other value for edition validation. */
export const languageInput = z
  .string()
  .overwrite((code) => (code === '' ? DEFAULT_LANGUAGE : code))
  .default(DEFAULT_LANGUAGE)
  .describe('Wikipedia language edition code (default "en"). Examples: "fr", "de", "ja".');

/**
 * Edition selection for the seven title-taking read tools. Advertises the same JSON Schema
 * (`"type": "string"`, `"default": "en"`, optional) as {@link languageInput} while leaving omitted
 * and `""` distinct from an explicit `"en"` so handlers can detect conflicts with a non-`en` URL.
 */
export const readLanguageInput = z
  .string()
  .optional()
  .meta({ default: DEFAULT_LANGUAGE })
  .describe(
    'Wikipedia language edition code (default "en", or the edition in a Wikipedia article URL passed as title). Examples: "fr", "de", "ja".',
  );
