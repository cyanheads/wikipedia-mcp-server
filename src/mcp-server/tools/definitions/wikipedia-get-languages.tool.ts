/**
 * @fileoverview wikipedia_get_languages tool — list language editions available for a Wikipedia article.
 * @module mcp-server/tools/definitions/wikipedia-get-languages.tool
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { markdown, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { escapeMarkdown, quotedNotice } from '@/mcp-server/tools/utils/escape-markdown.js';
import { readLanguageInput } from '@/mcp-server/tools/utils/language-input.js';
import { OLDID_CURRENT_PAGE_NOTICE, resolveTitleUrl } from '@/mcp-server/tools/utils/title-url.js';
import {
  getWikipediaService,
  isBlankTitle,
  isInvalidTitle,
  isMalformedLanguage,
  matchedTitleNotice,
  type WikipediaService,
} from '@/services/wikipedia/wikipedia-service.js';

/** One langlink as the tool returns it, before the `editions` filter selects from the set. */
type LanguageEntry = {
  language_code: string;
  edition_code?: string;
  title: string;
  url?: string;
};

/**
 * One edition code in the form both sides of the `editions` filter are compared in. Codes are
 * matched case-insensitively, and a caller's stray surrounding space is not a reason to report an
 * edition missing.
 */
function normalizeEditionCode(code: string): string {
  return code.trim().toLowerCase();
}

/** Every code an entry answers to — its language code, and its subdomain when the two differ. */
function codesFor(entry: LanguageEntry): string[] {
  const language = normalizeEditionCode(entry.language_code);
  return entry.edition_code === undefined
    ? [language]
    : [language, normalizeEditionCode(entry.edition_code)];
}

/**
 * Where the requested codes landed. Every code is echoed as passed, so the caller reads back the
 * spelling it sent, and lands in exactly one of `matched` (through its entry), `sourceEditions`,
 * `unknownEditions`, or `missing`.
 */
type EditionsFilterResult = {
  matched: LanguageEntry[];
  sourceEditions: string[];
  unknownEditions: string[];
  missing: string[];
};

/**
 * Select the requested editions out of an article's full langlink set, and classify every code that
 * selected nothing. Each code is tested, on its normalized form, in this order:
 *
 * 1. **matched** — it names an entry: equals its `language_code` or `edition_code`, or the registry
 *    serves it from the entry's host (`be-x-old` finds the `be-tarask` entry).
 * 2. **source** — it names the edition being queried, which langlinks never lists: equals
 *    `language`, or the registry serves both from one host (`als` while querying `gsw`).
 * 3. **unknown** — it names no Wikipedia edition at all (`jp` for `ja`).
 * 4. **missing** — a real edition with no article for this title.
 *
 * Under a base-URL override, or while the registry is unavailable, `editionHost` knows no host, so
 * only the string comparisons apply and no code is classified unknown: only a live or cached
 * sitematrix index can back "names no edition", and the offline set lacks real editions (`gsw`),
 * so an unmatched code is reported missing, unchecked. The handler's own `language` check has
 * already loaded the registry, so classifying makes no upstream request.
 *
 * A local selection rather than a narrower upstream request: `prop=langlinks`' `lllang` parameter
 * is single-valued, so several codes have no request shape of their own and the one `lllimit=500`
 * fetch already holds every candidate.
 */
async function applyEditionsFilter(
  entries: LanguageEntry[],
  requested: string[],
  language: string,
  svc: WikipediaService,
  ctx: Context,
): Promise<EditionsFilterResult> {
  const source = normalizeEditionCode(language);
  const sourceHost = await svc.editionHost(source, ctx);
  // The `language` gate accepted the queried code, so a loaded index always serves it: no host
  // for it means an override or a degraded registry, where no code can be checked.
  const registryLoaded = sourceHost !== undefined;
  const entryHosts = entries.map((entry) => (entry.url ? URL.parse(entry.url)?.origin : undefined));
  const hit = new Set<LanguageEntry>();
  const sourceEditions: string[] = [];
  const unknownEditions: string[] = [];
  const missing: string[] = [];

  for (const code of requested) {
    const normalized = normalizeEditionCode(code);
    const host = await svc.editionHost(normalized, ctx);
    const matches = entries.filter(
      (entry, i) =>
        codesFor(entry).includes(normalized) || (host !== undefined && entryHosts[i] === host),
    );
    if (matches.length > 0) {
      for (const entry of matches) hit.add(entry);
    } else if (normalized === source || (host !== undefined && host === sourceHost)) {
      sourceEditions.push(code);
    } else if (registryLoaded && (await svc.isUnknownEdition(normalized, ctx))) {
      unknownEditions.push(code);
    } else {
      missing.push(code);
    }
  }

  return {
    matched: entries.filter((entry) => hit.has(entry)),
    sourceEditions,
    unknownEditions,
    missing,
  };
}

export const wikipediaGetLanguages = tool('wikipedia_get_languages', {
  title: 'Get Wikipedia Article Languages',
  description:
    "List the language editions available for a Wikipedia article. Returns language codes, article titles in each language, and full URLs. Useful for cross-language research and for discovering the correct article title in a target language before fetching it. A popular article exists in hundreds of editions, so pass editions to narrow the answer to the codes you care about — the codes with no article come back under missing, and total_languages still reports the full count. Redirect pages are followed automatically, and source_title reports the resolved article the links belong to. If no exact title matches, falls back once to Wikipedia's near-match title lookup (ignoring letter-case, hyphen, and diacritic differences) and reports the match in notice. The language parameter specifies which edition to query from.",
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    title: z
      .string()
      .describe(
        'Article title in the source language edition or a Wikipedia article URL (/wiki/<title>, /<variant>/<title>, or /w/index.php?title=<title>). A trailing #fragment is accepted and ignored; the characters < > [ ] { } and | cannot appear in a Wikipedia page name. Special: and Media: titles, and interwiki links such as "wikt:cat", name no page.',
      ),
    language: readLanguageInput.describe(
      'Wikipedia language edition to query from (default "en", or the edition in a Wikipedia article URL passed as title). Examples: "fr", "de", "ja".',
    ),
    editions: z
      .array(z.string())
      .min(1)
      .optional()
      .describe(
        'Edition codes to keep, e.g. ["fr", "de", "gsw"]. Each is matched case-insensitively against both edition_code and language_code, so either spelling of a mismatch edition finds it ("gsw" matches the edition whose edition_code is "als"), and so does a legacy code naming it ("nb" for "no"). Omit to list every edition. Every code comes back in exactly one place, none of them a failure: its entry in languages; source_editions when it names the queried edition itself; unknown_editions when it names no Wikipedia edition; missing when the edition has no article for this title. With editions given, an article with no other editions returns an empty languages list instead of failing.',
      ),
  }),
  output: z.object({
    source_title: z
      .string()
      .describe(
        'Resolved article title in the source language edition — the redirect target when the input was an alias.',
      ),
    source_language: z.string().describe('The language edition that was queried.'),
    languages: z
      .array(
        z
          .object({
            language_code: z
              .string()
              .describe(
                'MediaWiki language code from langlinks (e.g. "gsw"). May differ from the Wikipedia subdomain — use edition_code as the `language` input to other tools.',
              ),
            edition_code: z
              .string()
              .optional()
              .describe(
                'Wikipedia edition subdomain that serves this article (e.g. "als"). Pass THIS value as the `language` parameter to other wikipedia-mcp-server tools; language_code is not always a valid edition. Absent when the serving host could not be established — language_code alone does not determine it.',
              ),
            title: z.string().describe('Article title in this language edition.'),
            url: z
              .string()
              .optional()
              .describe(
                'Full URL to the article in this language edition. Absent when the API omitted it and no host is known for the language code.',
              ),
          })
          .describe('A single language edition entry.'),
      )
      .describe(
        'Available language editions excluding the source language. Narrowed to the requested codes when editions was given, and empty when none of them matched.',
      ),
    total_languages: z
      .number()
      .describe(
        'Total number of other language editions the article has. Always the unfiltered count, so it exceeds the length of languages whenever editions narrowed the list.',
      ),
    missing: z
      .array(z.string())
      .optional()
      .describe(
        'Requested codes with no article for this title, echoed as they were passed. Each names a real Wikipedia edition whenever the edition registry could check it; while the registry is unavailable an unchecked code lands here instead of unknown_editions. Present whenever editions was given — empty when no code fell here — and absent otherwise.',
      ),
    source_editions: z
      .array(z.string())
      .optional()
      .describe(
        'Requested codes naming the queried edition itself — the article read here, which is never listed among its own language editions — echoed as they were passed. Either spelling of a mismatch edition counts ("als" and "gsw" while querying "gsw"). Present only when non-empty.',
      ),
    unknown_editions: z
      .array(z.string())
      .optional()
      .describe(
        'Requested codes that name no Wikipedia edition, echoed as they were passed — a slip such as "jp" for "ja" or "cn" for "zh". Checked against the live edition registry only, so never reported while it is unavailable. Present only when non-empty.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        "Near-match title resolution (naming requested and matched titles), guidance when a requested code names no Wikipedia edition, or when a URL's oldid parameter was ignored (this tool reads the current page).",
      ),
  },
  enrichmentTrailer: {
    // Near-match notices quote caller and matched title text.
    notice: { render: quotedNotice },
  },

  errors: [
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'No Wikipedia article exists for the title in the specified language.',
      recovery:
        'Use wikipedia_search_articles to discover the correct article title and try again.',
    },
    {
      reason: 'invalid_title',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The title can name no page: it contains characters MediaWiki forbids in a page name, is a Special: or Media: title in any edition\'s spelling, is an interwiki link such as "wikt:cat", or is a malformed or unsupported Wikipedia URL (non-edition/non-Wikipedia host, userinfo, non-default port, missing title, or Special:Permalink).',
      recovery:
        'Use wikipedia_search_articles to find the exact article title and pass it verbatim.',
    },
    {
      reason: 'no_other_languages',
      code: JsonRpcErrorCode.NotFound,
      when: 'Article exists but has no other language editions, and editions was not given.',
      recovery: 'The article may be too new or too regional to have been translated yet.',
    },
    {
      reason: 'invalid_language',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The language is not a valid BCP 47 code, names a Wikipedia edition that does not exist, or conflicts with the edition in a Wikipedia article URL.',
      recovery: 'Use a valid BCP 47 language code such as "fr", "de", or "ja".',
    },
  ],

  async handler(input, ctx) {
    const svc = getWikipediaService();
    const resolved = await resolveTitleUrl(
      svc,
      {
        title: input.title,
        language: input.language,
        supportsVariant: false,
        supportsRevisionId: false,
      },
      ctx,
    );
    if (!resolved.ok) {
      if (resolved.reason === 'invalid_title') {
        throw ctx.fail('invalid_title', resolved.message, resolved.data);
      }
      throw ctx.fail('invalid_language', resolved.message, resolved.data);
    }
    const { title, language, oldidIgnored } = resolved;

    if (isMalformedLanguage(language)) {
      throw ctx.fail(
        'invalid_language',
        `Invalid language code "${language}". Use a BCP 47 language code such as "fr", "de", or "ja".`,
        { language },
      );
    }

    // Reject a code that names no Wikipedia edition, checked against the live sitematrix registry
    // (skipped when a single-instance base-URL override is set — that host may serve any editions).
    if (await svc.isUnknownEdition(language, ctx)) {
      throw ctx.fail(
        'invalid_language',
        `Language edition "${language}" does not exist on Wikipedia. Use a valid Wikipedia language code such as "fr", "de", or "ja".`,
        { language },
      );
    }

    // Reject a blank/whitespace-only title before any fetch — the langlinks query otherwise returns
    // an empty response shape that leaks as a generic serviceUnavailable with no typed reason.
    if (isBlankTitle(title)) {
      throw ctx.fail(
        'not_found',
        'Article title must not be blank. Provide a title, or use wikipedia_search_articles to find one.',
        {
          recovery: {
            hint: 'Provide a non-empty article title, or use wikipedia_search_articles to discover one.',
          },
        },
      );
    }

    // Reject a title MediaWiki cannot name a page with, before any fetch — `Cat|Dog` is two titles
    // to the langlinks query, which answered it with the `Cat` article's 278 language links.
    if (isInvalidTitle(title)) {
      throw ctx.fail(
        'invalid_title',
        `Article title "${title}" is not a valid Wikipedia page name. The characters < > [ ] { } and | are not allowed in a title, nor are percent escapes (%41), three or more tildes, or relative paths; a trailing #fragment is fine.`,
        { title },
      );
    }

    ctx.log.info('Fetching language links', { title, language });

    let getLanguagesResult: Awaited<ReturnType<typeof svc.getLanguages>>;
    try {
      getLanguagesResult = await svc.getLanguages(title, language, ctx);
    } catch (err) {
      if (err instanceof McpError && err.code === JsonRpcErrorCode.NotFound) {
        throw ctx.fail('not_found', err.message, {
          title,
          language,
          recovery: { hint: 'Use wikipedia_search_articles to find the correct article title.' },
        });
      }
      throw err;
    }
    const { title: resolvedTitle, matchedTitle, languages } = getLanguagesResult;

    // With editions given, every requested code is still classified, so a bare article answers
    // with an empty match instead of failing before any code is placed.
    if (languages.length === 0 && !input.editions) {
      throw ctx.fail(
        'no_other_languages',
        `Article "${title}" in language "${language}" has no other language editions.`,
        {
          title,
          language,
        },
      );
    }

    const entries: LanguageEntry[] = languages.map((l) => ({
      language_code: l.languageCode,
      ...(l.editionCode && { edition_code: l.editionCode }),
      title: l.title,
      ...(l.url && { url: l.url }),
    }));

    const filter = input.editions
      ? await applyEditionsFilter(entries, input.editions, language, svc, ctx)
      : undefined;

    ctx.log.info('Language links fetched', {
      title: resolvedTitle,
      count: entries.length,
      ...(filter && { requested: input.editions?.length, matched: filter.matched.length }),
    });

    const notices: string[] = [];
    if (matchedTitle) notices.push(matchedTitleNotice(title, matchedTitle));
    if (oldidIgnored) notices.push(OLDID_CURRENT_PAGE_NOTICE);
    if (filter?.unknownEditions.length) {
      notices.push(
        'The codes under unknown_editions name no Wikipedia edition. An edition code is a Wikipedia subdomain or language code, such as "ja" (not "jp") or "zh" (not "cn").',
      );
    }
    if (notices.length) ctx.enrich.notice(notices.join(' '));

    return {
      source_title: resolvedTitle,
      source_language: language,
      languages: filter?.matched ?? entries,
      // Always the unfiltered count — the filter narrows what is returned, not what exists.
      total_languages: entries.length,
      ...(filter && { missing: filter.missing }),
      ...(filter?.sourceEditions.length && { source_editions: filter.sourceEditions }),
      ...(filter?.unknownEditions.length && { unknown_editions: filter.unknownEditions }),
    };
  },

  // Upstream titles are escaped on the way into the markdown; structuredContent keeps them raw.
  // Edition codes stay in code spans, which suppress markdown on their own, and a URL goes in a
  // `<…>` link destination, which reads back as the URL even with an unmatched parenthesis.
  format: (result) => {
    // `missing` is present exactly when the caller passed `editions`, so it is also what says
    // whether the list below is the whole set or the slice that was asked for.
    const filtered = result.missing !== undefined;
    const lines: string[] = [
      `## Language editions for "${escapeMarkdown(result.source_title)}" (${result.source_language})`,
      filtered
        ? `**${result.languages.length} of ${result.total_languages} languages available** (narrowed to the requested editions)`
        : `**${result.total_languages} languages available**`,
    ];
    // Each code in its own span, so a requested code holding ", " still reads as one code.
    const codeList = (codes: string[]) =>
      codes.map((code) => markdown().inlineCode(code).build()).join(', ');
    if (result.source_editions) {
      lines.push(`**Queried edition (this article):** ${codeList(result.source_editions)}`);
    }
    if (result.unknown_editions) {
      lines.push(`**Not a Wikipedia edition:** ${codeList(result.unknown_editions)}`);
    }
    if (result.missing?.length) {
      lines.push(`**No article in:** ${codeList(result.missing)}`);
    } else if (filtered && !result.unknown_editions) {
      lines.push('**Every requested edition matched.**');
    }
    lines.push('');
    for (const lang of result.languages) {
      // An entry whose serving host is unknown carries neither edition_code nor url — say so
      // rather than rendering an empty link the caller cannot follow.
      const target = lang.edition_code
        ? `pass \`language: "${lang.edition_code}"\``
        : 'edition subdomain unavailable';
      const link = lang.url ? `: ${markdownLink('article', lang.url)}` : ' (no URL available)';
      lines.push(
        `- **${escapeMarkdown(lang.title)}** — ${target} (code \`${lang.language_code}\`)${link}`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
