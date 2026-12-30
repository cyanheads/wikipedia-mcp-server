/**
 * @fileoverview Shared Wikipedia article URL resolver for title-taking tools.
 *
 * Detects Wikipedia article URLs (`https://`, `http://`, `//`, schemeless `<subdomain>.wikipedia.org/`,
 * or `<configured-host>/` under `WIKIPEDIA_BASE_URL`), extracts the plain title, edition, optional
 * script variant path, and optional `oldid`, and enforces host, edition, variant, and revision
 * consistency before cursor handling or upstream reads. Plain titles pass through untouched.
 * @module mcp-server/tools/utils/title-url
 */

import { validationError } from '@cyanheads/mcp-ts-core/errors';
import { DEFAULT_LANGUAGE } from '@/mcp-server/tools/utils/language-input.js';
import { parseRevisionId } from '@/mcp-server/tools/utils/revision-id.js';
import { unknownEditionFailure } from '@/mcp-server/tools/utils/script-variant.js';
import {
  fallbackEditionHost,
  isInvalidTitle,
  isMalformedLanguage,
  type ScriptVariant,
  type WikipediaService,
} from '@/services/wikipedia/wikipedia-service.js';

/** Supported article URL path forms named in `invalid_title` error messages. */
export const SUPPORTED_URL_FORMS =
  '/wiki/<title>, /<variant>/<title>, or /w/index.php?title=<title>';

/** Notice emitted by `wikipedia_get_summary` and `wikipedia_get_languages` when a URL carries `?oldid=`. */
export const OLDID_CURRENT_PAGE_NOTICE =
  "The URL's oldid parameter was ignored; this tool reads the current page. Use wikipedia_get_article, wikipedia_get_sections, or wikipedia_get_references to read a historical revision.";

/** Notice emitted by `wikipedia_get_pageviews` when a URL carries `?oldid=`. */
export const OLDID_PAGEVIEWS_NOTICE =
  "The URL's oldid parameter was ignored; pageviews cover the article across the requested date range rather than a single revision.";

/** Notice emitted by `wikipedia_get_revisions` when a URL carries `?oldid=`. */
export const OLDID_REVISIONS_NOTICE =
  "The URL's oldid parameter was ignored; this tool lists the article's revision history rather than reading a single revision.";

const WIKIPEDIA_DOMAIN_SUFFIX = '.wikipedia.org';
const NON_EDITION_SUBDOMAINS = new Set(['www', 'm']);
const RESERVED_PATH_SEGMENTS = new Set(['wiki', 'w', 'api', 'static']);
const CONTROL_WHITESPACE_RE = /[\r\n\t]/;
const AUTHORITY_DISALLOWED_RE = /[\s?#]/;
const SPECIAL_PERMALINK_RE = /^special:(?:permalink|permanentlink)(?:\/|$)/i;

/** Service capabilities {@link resolveTitleUrl} uses. */
export type TitleUrlLookups = Pick<
  WikipediaService,
  'baseUrl' | 'isUnknownEdition' | 'resolveVariant'
> & {
  editionHost?: WikipediaService['editionHost'];
};

type LookupContext = Parameters<WikipediaService['resolveVariant']>[2];

type InvalidTitleFailure = {
  ok: false;
  reason: 'invalid_title';
  message: string;
  data: { title: string };
};

type InvalidLanguageFailure = {
  ok: false;
  reason: 'invalid_language';
  message: string;
  data: { language: string; urlEdition?: string; recovery?: { hint: string } };
};

type InvalidVariantFailure = {
  ok: false;
  reason: 'invalid_variant';
  message: string;
  data: {
    language: string;
    variant: string;
    urlVariant: string;
    recovery: { hint: string };
  };
};

/** Resolved plain title, edition, and optional URL-derived variant / revision metadata. */
export type ResolvedTitleUrl = {
  ok: true;
  title: string;
  language: string;
  urlVariant?: ScriptVariant;
  revisionId?: number;
  oldidIgnored: boolean;
  fromUrl: boolean;
};

/** Input for tools that support `variant` (`summary`, `article`, `sections`, `references`). */
export type ResolveVariantTitleUrlInput = {
  title: string;
  language: string | undefined;
  supportsVariant: true;
  variant: string | undefined;
  supportsRevisionId: boolean;
  revisionId?: number | string | undefined;
};

/** Input for tools without script conversion, including wikitext comparisons. */
export type ResolvePlainTitleUrlInput = {
  title: string;
  language: string | undefined;
  supportsVariant: false;
} & ({ supportsRevisionId: false } | { supportsRevisionId: true; revisionId: number | string });

/** Extract a Wikimedia Wikipedia edition subdomain from a hostname, stripping optional `.m`. */
function extractWikipediaEdition(hostname: string): string | undefined {
  const lower = hostname.toLowerCase();
  if (!lower.endsWith(WIKIPEDIA_DOMAIN_SUFFIX)) return undefined;
  const prefix = lower.slice(0, -WIKIPEDIA_DOMAIN_SUFFIX.length);
  if (!prefix) return undefined;
  const edition = prefix.endsWith('.m') ? prefix.slice(0, -2) : prefix;
  if (!edition || edition.includes('.') || NON_EDITION_SUBDOMAINS.has(edition)) return undefined;
  return edition;
}

/** Whether `authority` has a raw `@` before its first path/query/fragment delimiter. */
function rawAuthorityHasAt(trimmed: string, authorityStart: number): boolean {
  for (let i = authorityStart; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '/' || ch === '?' || ch === '#') return false;
    if (ch === '@') return true;
  }
  return false;
}

type UrlCandidate = {
  parseInput: string;
  authorityStart: number;
};

/**
 * Determine whether `trimmed` should be parsed as an article URL rather than a plain title.
 *
 * Matches (case-insensitively) `http://`, `https://`, protocol-relative `//<authority>` (where
 * `<authority>` is non-empty, whitespace-free, and contains `.`, `:`, or is followed by `/`),
 * `<subdomain>.wikipedia.org/`, or `<configured-host>/` when `baseUrl` is configured. Plain titles
 * such as `Wikipedia.org`, `AC/DC`, `//`, `///`, `// (disambiguation)`, and bare `en.wikipedia.org`
 * (without `/`) return `undefined`.
 */
function detectUrlCandidate(trimmed: string, configured: URL | null): UrlCandidate | undefined {
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('https://')) return { parseInput: trimmed, authorityStart: 8 };
  if (lower.startsWith('http://')) return { parseInput: trimmed, authorityStart: 7 };
  const scheme =
    configured && (configured.protocol === 'http:' || configured.protocol === 'https:')
      ? configured.protocol
      : 'https:';
  if (trimmed.startsWith('//')) {
    const rest = trimmed.slice(2);
    const delimIdx = rest.search(/[/?#]/);
    const authority = delimIdx >= 0 ? rest.slice(0, delimIdx) : rest;
    // Bare "//", "///", and "// (disambiguation)" are valid Wikipedia titles (e.g. page "//").
    if (
      authority.length > 0 &&
      !/\s/.test(authority) &&
      (authority.includes('.') || authority.includes(':') || rest[delimIdx] === '/')
    ) {
      return { parseInput: `${scheme}${trimmed}`, authorityStart: 2 };
    }
    return undefined;
  }

  const slashIdx = trimmed.indexOf('/');
  if (slashIdx <= 0) return undefined;
  const authority = trimmed.slice(0, slashIdx);
  if (AUTHORITY_DISALLOWED_RE.test(authority)) return undefined;

  const parsedAuth = URL.parse(`${scheme}//${authority}`);
  if (!parsedAuth) return undefined;

  const host = parsedAuth.hostname.toLowerCase();
  const isWikipediaSubdomain =
    host.endsWith(WIKIPEDIA_DOMAIN_SUFFIX) && host.length > WIKIPEDIA_DOMAIN_SUFFIX.length;
  if (isWikipediaSubdomain) {
    return { parseInput: `${scheme}//${trimmed}`, authorityStart: 0 };
  }

  if (configured) {
    const configuredHost = configured.hostname.toLowerCase();
    if (host === configuredHost) {
      return { parseInput: `${scheme}//${trimmed}`, authorityStart: 0 };
    }
  }

  return undefined;
}

/** Normalize an extracted URL title: drop any decoded `#fragment` and convert `_` to spaces. */
function normalizeUrlTitle(raw: string): string {
  const hashIdx = raw.indexOf('#');
  const withoutFragment = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  return withoutFragment.replaceAll('_', ' ');
}

function invalidTitle(title: string, message: string): InvalidTitleFailure {
  return { ok: false, reason: 'invalid_title', message, data: { title } };
}

function unsupportedPathFailure(rawUrl: string, detail: string): InvalidTitleFailure {
  return invalidTitle(
    rawUrl,
    `${detail} Pass a Wikipedia article URL in one of the supported forms: ${SUPPORTED_URL_FORMS}.`,
  );
}

/** Percent-decode and normalize the title segment of a `/wiki/` or `/<variant>/` URL path. */
function decodePathTitle(
  rawUrl: string,
  trimmed: string,
  rawEncoded: string,
): { ok: true; title: string } | InvalidTitleFailure {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawEncoded);
  } catch {
    return unsupportedPathFailure(
      rawUrl,
      `Article URL "${trimmed}" contains malformed percent-encoding.`,
    );
  }
  const title = normalizeUrlTitle(decoded);
  if (!title.trim()) {
    return unsupportedPathFailure(rawUrl, `Article URL "${trimmed}" contains no article title.`);
  }
  return { ok: true, title };
}

/** Canonical edition origin for `code`, preferring the live registry and falling back to offline. */
async function canonicalEditionOrigin(
  svc: TitleUrlLookups,
  code: string,
  ctx: LookupContext,
): Promise<string> {
  const fromRegistry = svc.editionHost ? await svc.editionHost(code, ctx) : undefined;
  return fromRegistry ?? fallbackEditionHost(code) ?? `https://${code.toLowerCase()}.wikipedia.org`;
}

/** Format an unknown-edition failure matching the tool's variant capability. */
async function unknownLanguageResult(
  svc: TitleUrlLookups,
  language: string,
  supportsVariant: boolean,
  ctx: LookupContext,
): Promise<InvalidLanguageFailure> {
  if (supportsVariant) {
    const failure = await unknownEditionFailure(svc, language, ctx);
    return { ok: false, reason: 'invalid_language', message: failure.message, data: failure.data };
  }
  return {
    ok: false,
    reason: 'invalid_language',
    message: `Language edition "${language}" does not exist on Wikipedia. Use a valid Wikipedia language code such as "fr", "de", or "ja".`,
    data: { language },
  };
}

/**
 * Resolve `input.title` (plain title or Wikipedia article URL) together with `language`, optional
 * `variant`, and optional `revision_id` / `?oldid=` before cursor validation or upstream reads.
 */
export async function resolveTitleUrl(
  svc: TitleUrlLookups,
  input: ResolveVariantTitleUrlInput,
  ctx: LookupContext,
): Promise<ResolvedTitleUrl | InvalidTitleFailure | InvalidLanguageFailure | InvalidVariantFailure>;
export async function resolveTitleUrl(
  svc: TitleUrlLookups,
  input: ResolvePlainTitleUrlInput & { supportsRevisionId: true },
  ctx: LookupContext,
): Promise<
  (ResolvedTitleUrl & { revisionId: number }) | InvalidTitleFailure | InvalidLanguageFailure
>;
export async function resolveTitleUrl(
  svc: TitleUrlLookups,
  input: ResolvePlainTitleUrlInput,
  ctx: LookupContext,
): Promise<ResolvedTitleUrl | InvalidTitleFailure | InvalidLanguageFailure>;
export async function resolveTitleUrl(
  svc: TitleUrlLookups,
  input: ResolveVariantTitleUrlInput | ResolvePlainTitleUrlInput,
  ctx: LookupContext,
): Promise<
  ResolvedTitleUrl | InvalidTitleFailure | InvalidLanguageFailure | InvalidVariantFailure
> {
  const explicitLanguage =
    input.language !== undefined && input.language !== '' ? input.language : undefined;
  const configured = svc.baseUrl ? URL.parse(svc.baseUrl) : null;
  const trimmed = input.title.trim();
  const candidate = detectUrlCandidate(trimmed, configured);
  const revisionField = input.supportsVariant ? 'revision_id' : 'to_revision_id';

  if (!candidate) {
    const revisionId = input.supportsRevisionId
      ? parseRevisionId(input.revisionId, revisionField)
      : undefined;
    return {
      ok: true,
      title: input.title,
      language: explicitLanguage ?? DEFAULT_LANGUAGE,
      ...(revisionId !== undefined && { revisionId }),
      oldidIgnored: false,
      fromUrl: false,
    };
  }

  if (CONTROL_WHITESPACE_RE.test(trimmed)) {
    return unsupportedPathFailure(input.title, `Malformed article URL "${trimmed}".`);
  }

  const parsed = URL.parse(candidate.parseInput);
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
    return unsupportedPathFailure(input.title, `Malformed article URL "${trimmed}".`);
  }

  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    rawAuthorityHasAt(trimmed, candidate.authorityStart)
  ) {
    return unsupportedPathFailure(
      input.title,
      'Wikipedia article URLs must not include userinfo (username or password).',
    );
  }

  // Host & base-path validation (fixed-host mode vs default compose mode).
  let effectivePathname: string;
  let urlEdition: string | undefined;

  if (svc.baseUrl) {
    if (!configured) {
      return unsupportedPathFailure(
        input.title,
        'Configured WIKIPEDIA_BASE_URL is not a valid URL.',
      );
    }
    const configuredHost = configured.hostname.toLowerCase();
    const configuredEdition = extractWikipediaEdition(configuredHost);
    const parsedHost = parsed.hostname.toLowerCase();
    const hostMatches =
      configuredEdition !== undefined
        ? parsedHost === `${configuredEdition}${WIKIPEDIA_DOMAIN_SUFFIX}` ||
          parsedHost === `${configuredEdition}.m${WIKIPEDIA_DOMAIN_SUFFIX}`
        : parsedHost === configuredHost;

    if (!hostMatches || parsed.port !== configured.port) {
      return unsupportedPathFailure(
        input.title,
        `Article URL host "${parsed.host}" does not match the configured Wikipedia host "${configured.host}".`,
      );
    }

    const basePath = configured.pathname.replace(/\/+$/, '');
    if (basePath !== '') {
      if (!parsed.pathname.startsWith(`${basePath}/`)) {
        return unsupportedPathFailure(
          input.title,
          `Article URL path "${parsed.pathname}" does not match the configured base path "${basePath}".`,
        );
      }
      effectivePathname = parsed.pathname.slice(basePath.length);
    } else {
      effectivePathname = parsed.pathname;
    }
  } else {
    if (parsed.port !== '') {
      return unsupportedPathFailure(
        input.title,
        `Wikipedia article URLs must not include a non-default port ("${parsed.host}").`,
      );
    }

    const hostname = parsed.hostname.toLowerCase();
    if (!hostname.endsWith(WIKIPEDIA_DOMAIN_SUFFIX)) {
      return unsupportedPathFailure(
        input.title,
        `URL host "${hostname}" is not a *.wikipedia.org edition host.`,
      );
    }

    const edition = extractWikipediaEdition(hostname);
    if (!edition) {
      return unsupportedPathFailure(
        input.title,
        `Host "${hostname}" is not a Wikipedia language edition host.`,
      );
    }

    urlEdition = edition;
    effectivePathname = parsed.pathname;
  }

  // Extract path shape and decoded title before any network call.
  let extractedTitle: string;
  let candidateVariantSegment: string | undefined;

  if (effectivePathname.startsWith('/wiki/')) {
    const rawEncoded = effectivePathname.slice('/wiki/'.length);
    if (!rawEncoded) {
      return unsupportedPathFailure(
        input.title,
        `Article URL "${trimmed}" has no title after /wiki/.`,
      );
    }
    const decodedTitle = decodePathTitle(input.title, trimmed, rawEncoded);
    if (!decodedTitle.ok) return decodedTitle;
    extractedTitle = decodedTitle.title;
  } else if (effectivePathname === '/w/index.php') {
    const titleParam = parsed.searchParams.get('title');
    if (titleParam === null) {
      return unsupportedPathFailure(
        input.title,
        `Article URL "${trimmed}" has no title query parameter (links with only curid= or oldid= are not supported).`,
      );
    }
    extractedTitle = normalizeUrlTitle(titleParam);
    if (!extractedTitle.trim()) {
      return unsupportedPathFailure(
        input.title,
        `Article URL "${trimmed}" has an empty title parameter.`,
      );
    }
  } else {
    const rest = effectivePathname.startsWith('/') ? effectivePathname.slice(1) : effectivePathname;
    const sep = rest.indexOf('/');
    if (sep <= 0) {
      return unsupportedPathFailure(
        input.title,
        `Unsupported Wikipedia URL path "${effectivePathname}".`,
      );
    }
    const firstSeg = rest.slice(0, sep);
    const rawEncoded = rest.slice(sep + 1);
    if (
      !rawEncoded ||
      RESERVED_PATH_SEGMENTS.has(firstSeg.toLowerCase()) ||
      isMalformedLanguage(firstSeg)
    ) {
      return unsupportedPathFailure(
        input.title,
        `Unsupported Wikipedia URL path "${effectivePathname}".`,
      );
    }
    const decodedTitle = decodePathTitle(input.title, trimmed, rawEncoded);
    if (!decodedTitle.ok) return decodedTitle;
    extractedTitle = decodedTitle.title;
    candidateVariantSegment = firstSeg;
  }

  if (SPECIAL_PERMALINK_RE.test(extractedTitle.trim())) {
    return unsupportedPathFailure(
      input.title,
      'Special:Permalink URLs cannot be resolved without an article title.',
    );
  }

  // Edition & explicit-language conflict resolution (default compose mode only).
  let language: string;
  if (urlEdition !== undefined) {
    if (explicitLanguage === undefined) {
      language = urlEdition;
    } else {
      if (isMalformedLanguage(explicitLanguage)) {
        return {
          ok: false,
          reason: 'invalid_language',
          message: `Invalid language code "${explicitLanguage}". Use a BCP 47 language code such as "fr", "de", or "ja".`,
          data: { language: explicitLanguage },
        };
      }
      if (isMalformedLanguage(urlEdition)) {
        return {
          ok: false,
          reason: 'invalid_language',
          message: `Invalid language code "${urlEdition}" in article URL. Use a BCP 47 language code such as "fr", "de", or "ja".`,
          data: { language: urlEdition },
        };
      }

      if (explicitLanguage.toLowerCase() === urlEdition.toLowerCase()) {
        language = explicitLanguage;
      } else {
        if (await svc.isUnknownEdition(explicitLanguage, ctx)) {
          return await unknownLanguageResult(svc, explicitLanguage, input.supportsVariant, ctx);
        }
        if (await svc.isUnknownEdition(urlEdition, ctx)) {
          return await unknownLanguageResult(svc, urlEdition, input.supportsVariant, ctx);
        }
        const [urlOrigin, langOrigin] = await Promise.all([
          canonicalEditionOrigin(svc, urlEdition, ctx),
          canonicalEditionOrigin(svc, explicitLanguage, ctx),
        ]);
        if (urlOrigin !== langOrigin) {
          return {
            ok: false,
            reason: 'invalid_language',
            message: `Language "${explicitLanguage}" conflicts with the "${urlEdition}" edition in the article URL. Omit language to use the URL's edition, or pass a matching language code.`,
            data: {
              language: explicitLanguage,
              urlEdition,
              recovery: {
                hint: `Omit language to query the "${urlEdition}" edition from the URL, or pass language: "${urlEdition}".`,
              },
            },
          };
        }
        language = explicitLanguage;
      }
    }
  } else {
    language = explicitLanguage ?? DEFAULT_LANGUAGE;
  }

  // Verify candidate variant path (`/<variant>/<title>`) against the edition's variant list.
  let urlVariant: ScriptVariant | undefined;
  if (candidateVariantSegment !== undefined) {
    if (isInvalidTitle(extractedTitle)) {
      return invalidTitle(
        input.title,
        `Article title "${extractedTitle}" is not a valid Wikipedia page name. The characters < > [ ] { } and | are not allowed in a title, nor are percent escapes (%41), three or more tildes, or relative paths; a trailing #fragment is fine.`,
      );
    }
    if (isMalformedLanguage(language)) {
      return {
        ok: false,
        reason: 'invalid_language',
        message: `Invalid language code "${language}". Use a BCP 47 language code such as "fr", "de", or "ja".`,
        data: { language },
      };
    }
    if (await svc.isUnknownEdition(language, ctx)) {
      return await unknownLanguageResult(svc, language, input.supportsVariant, ctx);
    }

    const varRes = await svc.resolveVariant(language, candidateVariantSegment, ctx);
    if (!varRes.ok || !varRes.variant) {
      return unsupportedPathFailure(
        input.title,
        `Path segment "/${candidateVariantSegment}/" is not a recognized Wikipedia article path or script variant.`,
      );
    }
    urlVariant = varRes.variant;

    if (input.supportsVariant) {
      const explicitVariant =
        input.variant !== undefined && input.variant !== '' ? input.variant : undefined;
      if (
        explicitVariant !== undefined &&
        explicitVariant.toLowerCase() !== urlVariant.toLowerCase()
      ) {
        return {
          ok: false,
          reason: 'invalid_variant',
          message: `Variant "${explicitVariant}" conflicts with the "${urlVariant}" variant in the article URL. Omit variant to use the URL's variant, or pass variant: "${urlVariant}".`,
          data: {
            language,
            variant: explicitVariant,
            urlVariant,
            recovery: {
              hint: `Omit variant to use "${urlVariant}" from the URL, or pass variant: "${urlVariant}".`,
            },
          },
        };
      }
    }
  }

  // Handle `?oldid=` (empty `oldid=` treated as absent).
  const oldidValues = parsed.searchParams.getAll('oldid').filter((value) => value !== '');
  let revisionId: number | undefined;
  let oldidIgnored = false;

  if (input.supportsRevisionId) {
    const explicitRevisionId = parseRevisionId(input.revisionId, revisionField);
    if (oldidValues.length === 0) {
      revisionId = explicitRevisionId;
    } else {
      const parsedOldids = oldidValues.map((value) => parseRevisionId(value) as number);
      const firstOldid = parsedOldids[0] as number;
      if (parsedOldids.some((id) => id !== firstOldid)) {
        throw validationError(
          `Conflicting oldid parameters in article URL (${oldidValues.join(', ')}). Provide a single positive safe integer oldid.`,
          { reason: 'invalid_revision_id', revisionId: oldidValues.join(',') },
        );
      }
      if (explicitRevisionId !== undefined && explicitRevisionId !== firstOldid) {
        throw validationError(
          input.supportsVariant
            ? `Revision ID ${explicitRevisionId} conflicts with oldid=${firstOldid} in the article URL. Omit revision_id to use the URL's revision, or pass revision_id: ${firstOldid}.`
            : `Revision ID ${explicitRevisionId} conflicts with oldid=${firstOldid} in the article URL. Remove oldid or pass to_revision_id: ${firstOldid}.`,
          { reason: 'invalid_revision_id', revisionId: explicitRevisionId, urlOldid: firstOldid },
        );
      }
      revisionId = explicitRevisionId ?? firstOldid;
    }
  } else if (oldidValues.length > 0) {
    oldidIgnored = true;
  }

  return {
    ok: true,
    title: extractedTitle,
    language,
    ...(input.supportsVariant && urlVariant && { urlVariant }),
    ...(revisionId !== undefined && { revisionId }),
    oldidIgnored,
    fromUrl: true,
  };
}
