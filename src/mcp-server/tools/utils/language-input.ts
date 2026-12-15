/**
 * @fileoverview Wikipedia edition selection for all tool inputs.
 * @module mcp-server/tools/utils/language-input
 */
import { z } from '@cyanheads/mcp-ts-core';

const DEFAULT_LANGUAGE = 'en';

/** Forms send "" for an untouched field. Preserve every other value for edition validation. */
export const languageInput = z
  .string()
  .overwrite((code) => (code === '' ? DEFAULT_LANGUAGE : code))
  .default(DEFAULT_LANGUAGE)
  .describe('Wikipedia language edition code (default "en"). Examples: "fr", "de", "ja".');
