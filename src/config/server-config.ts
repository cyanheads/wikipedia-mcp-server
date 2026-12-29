/**
 * @fileoverview Server-specific configuration for wikipedia-mcp-server.
 * @module config/server-config
 */

import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';
import { isWikimediaWikipediaHost } from '@/services/wikipedia/pageviews.js';

const ServerConfigSchema = z.object({
  baseUrl: z
    .string()
    .optional()
    .describe(
      "Optional single-instance override. Unset (default): compose per-language hosts (https://<language>.wikipedia.org), so each call's `language` selects the edition. Set to a full base URL (e.g. https://en.wikipedia.org, or a private MediaWiki mirror / alternate instance) to route every request at that one fixed host — in this mode `language` no longer varies the host.",
    ),
  userAgent: z
    .string()
    .optional()
    .describe('User-Agent header sent with every request per Wikimedia policy'),
  articleOverflowBytes: z.coerce
    .number()
    .int()
    .positive()
    .default(80_000)
    .describe(
      'Byte budget above which a full-article read (wikipedia_get_article without section_index, unless full_text is true) returns a section outline instead of the full text. Tuned for this domain: ordinary articles run large (Dog ~51 KB, Python ~40 KB) and stay whole, while only genuine mega-articles (World War II ~86 KB, United States ~139 KB) outline. Section-targeted reads and full_text: true reads are never affected.',
    ),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

const SERVER_CONFIG_ENV_MAP = {
  baseUrl: 'WIKIPEDIA_BASE_URL',
  userAgent: 'WIKIPEDIA_USER_AGENT',
  articleOverflowBytes: 'WIKIPEDIA_ARTICLE_OVERFLOW_BYTES',
} as const;

/** Default Wikimedia-compliant User-Agent built from the running server version. */
export function defaultUserAgent(version: string): string {
  return `wikipedia-mcp-server/${version} (https://github.com/cyanheads/wikipedia-mcp-server)`;
}

/** Parse server config from `env` (defaults to `process.env`) without mutating the cached singleton. */
export function parseServerConfig(env?: Record<string, string | undefined>): ServerConfig {
  return parseEnvConfig(ServerConfigSchema, SERVER_CONFIG_ENV_MAP, env);
}

let _config: ServerConfig | undefined;

export function getServerConfig(): ServerConfig {
  _config ??= parseServerConfig();
  return _config;
}

const PageviewsGateSchema = z.object({
  baseUrl: ServerConfigSchema.shape.baseUrl.catch(undefined),
});

/**
 * Whether `wikipedia_get_pageviews` and `wikipedia_get_most_viewed` are enabled for the
 * configured `WIKIPEDIA_BASE_URL`.
 * Reads only `WIKIPEDIA_BASE_URL` with a `.catch(undefined)` fallback so an invalid value in any
 * unrelated env var still surfaces through `createApp()`'s startup banner in `setup()`.
 */
export function isPageviewsEnabled(): boolean {
  const { baseUrl } = parseEnvConfig(PageviewsGateSchema, {
    baseUrl: 'WIKIPEDIA_BASE_URL',
  });
  return isWikimediaWikipediaHost(baseUrl);
}
