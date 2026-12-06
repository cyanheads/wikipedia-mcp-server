/**
 * @fileoverview Barrel export for all tool definitions.
 * @module mcp-server/tools/definitions/index
 */

import { disabledTool } from '@cyanheads/mcp-ts-core';
import { isPageviewsEnabled } from '@/config/server-config.js';
import { wikipediaGetArticle } from './wikipedia-get-article.tool.js';
import { wikipediaGetLanguages } from './wikipedia-get-languages.tool.js';
import { wikipediaGetPageviews } from './wikipedia-get-pageviews.tool.js';
import { wikipediaGetReferences } from './wikipedia-get-references.tool.js';
import { wikipediaGetRevisions } from './wikipedia-get-revisions.tool.js';
import { wikipediaGetSections } from './wikipedia-get-sections.tool.js';
import { wikipediaGetSummary } from './wikipedia-get-summary.tool.js';
import { wikipediaSearchArticles } from './wikipedia-search-articles.tool.js';
import { wikipediaSearchNearby } from './wikipedia-search-nearby.tool.js';

const gatedWikipediaGetPageviews = isPageviewsEnabled()
  ? wikipediaGetPageviews
  : disabledTool(wikipediaGetPageviews, {
      reason:
        'Wikimedia Analytics pageviews are only available when targeting Wikimedia *.wikipedia.org editions.',
      hint: 'Unset WIKIPEDIA_BASE_URL or set it to a Wikimedia *.wikipedia.org host.',
    });

export const allToolDefinitions = [
  wikipediaSearchArticles,
  wikipediaGetSummary,
  wikipediaGetArticle,
  wikipediaGetSections,
  wikipediaSearchNearby,
  wikipediaGetLanguages,
  wikipediaGetReferences,
  wikipediaGetRevisions,
  gatedWikipediaGetPageviews,
];
