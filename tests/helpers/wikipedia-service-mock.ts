/**
 * @fileoverview Test helper — stub `getWikipediaService()` for tool-handler tests.
 * @module tests/helpers/wikipedia-service-mock
 */

import { vi } from 'vitest';
import * as svcModule from '@/services/wikipedia/wikipedia-service.js';

/**
 * Editions the stubbed registry knows. `ht` and `bat-smg` are real editions the hand-maintained
 * allowlist rejected; `gsw` is a MediaWiki language code whose edition lives on `als`.
 */
const TEST_EDITIONS = new Set([
  'en',
  'fr',
  'de',
  'ja',
  'es',
  'simple',
  'ht',
  'als',
  'gsw',
  'bat-smg',
]);

/**
 * Replace `getWikipediaService()` with a stub built from `methods`.
 *
 * The edition guard every tool handler calls pre-fetch is defaulted to a lookup over
 * {@link TEST_EDITIONS}, so no tool test reaches the live sitematrix endpoint. Pass
 * `isUnknownEdition` in `methods` to override it. The script-variant check accepts any code as
 * spelled, with no siteinfo request; pass `resolveVariant` to model an edition's own list.
 */
export function mockWikipediaService(methods: Record<string, unknown> = {}): void {
  vi.spyOn(svcModule, 'getWikipediaService').mockReturnValue({
    isUnknownEdition: async (language: string) => !TEST_EDITIONS.has(language.toLowerCase()),
    resolveVariant: async (
      _language: string,
      variant: string | undefined,
    ): Promise<svcModule.VariantResolution> =>
      variant === undefined
        ? { ok: true }
        : { ok: true, variant: variant as svcModule.ScriptVariant },
    getArticleToc: async () => undefined,
    getPageviews: async () => ({
      title: 'Test',
      language: 'en',
      project: 'en.wikipedia',
      access: 'all-access',
      agent: 'user',
      granularity: 'daily',
      start: '2026-07-01',
      end: '2026-07-01',
      total: 0,
      items: [],
      noViews: true,
      partialMonthlyEdges: false,
    }),
    getMostViewed: async () => ({
      project: 'en.wikipedia',
      language: 'en',
      date: '2026-12-26',
      access: 'all-access',
      articles: [],
      total: 0,
      requestedLimit: 25,
      appliedLimit: 25,
    }),
    getRevisions: async () => ({
      title: 'Test',
      language: 'en',
      direction: 'older',
      revisions: [],
      requestedLimit: 25,
      appliedLimit: 25,
    }),
    ...methods,
  } as unknown as svcModule.WikipediaService);
}
