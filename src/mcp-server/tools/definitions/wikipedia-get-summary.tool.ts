/**
 * @fileoverview wikipedia_get_summary tool — fetch the lead section summary for a Wikipedia article.
 * @module mcp-server/tools/definitions/wikipedia-get-summary.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { markdownImage } from '@cyanheads/mcp-ts-core/utils';
import {
  escapeMarkdown,
  escapeMarkdownOutsideBlocks,
  quotedNotice,
  urlLink,
} from '@/mcp-server/tools/utils/escape-markdown.js';
import { readLanguageInput } from '@/mcp-server/tools/utils/language-input.js';
import { revisionUrlOutput } from '@/mcp-server/tools/utils/revision-id.js';
import {
  checkVariant,
  unknownEditionFailure,
  variantInput,
  variantOutput,
} from '@/mcp-server/tools/utils/script-variant.js';
import { OLDID_CURRENT_PAGE_NOTICE, resolveTitleUrl } from '@/mcp-server/tools/utils/title-url.js';
import {
  getWikipediaService,
  isBlankTitle,
  isInvalidTitle,
  isMalformedLanguage,
  matchedTitleNotice,
} from '@/services/wikipedia/wikipedia-service.js';

const NO_EXTRACT_NOTICE =
  'This page has no summary extract. Open its canonical URL, or try wikipedia_get_article with section_index: 0. Namespace pages may contain documentation or descriptive text rather than article prose; a readable lead is not guaranteed.';

const REDIRECT_UNCHECKED_NOTICE =
  'The redirect could not be checked because the lookup was unavailable, so redirected_from and redirect_section may be missing. Call wikipedia_get_sections with the same title to see the redirect.';

/** Guidance for an alias that points into a section, naming its index only once verified. */
function redirectSectionNotice(index: number | undefined): string {
  const lead =
    'This title redirects to a section of the article, named in redirect_section; the extract summarizes the whole article.';
  return index === undefined
    ? `${lead} Call wikipedia_get_sections to find that section's section_index.`
    : `${lead} Read that section with wikipedia_get_article and section_index: ${index}.`;
}

export const wikipediaGetSummary = tool('wikipedia_get_summary', {
  title: 'Get Wikipedia Summary',
  description:
    'Fetch the short article summary that answers "what is X?". The extract is a truncated fragment from the start of the lead section — usually a sentence or two, and as little as a tenth of the lead — alongside the Wikidata QID (wikibase_item) for cross-referencing with wikidata-mcp-server, a short description, a thumbnail URL, the canonical article URL, the reported revision and its revision_url when available, and, for a geotagged article, latitude and longitude that pass straight to wikipedia_search_nearby to answer "what else is notable near this". On FlaggedRevs editions (such as de, ru, pl, and protected en pages), the summary service returns the newest reviewed revision rather than pending edits, so its extract, revision_id, and last_modified can be older than wikipedia_get_article. For the lead section in full, call wikipedia_get_article with section_index 0. Wikipedia\'s summary service removes formulas from the extract, leaving gaps ("is the equality where"); that section_index 0 read carries them. With variant, extract converts on every edition with a language converter; description converts only where Wikidata carries a variant-specific entry (such as zh). Redirects are followed and reported in redirected_from, and in redirect_section when the alias points into a section; the extract still covers the whole article. If no exact title matches, falls back once to Wikipedia\'s near-match title lookup (ignoring letter-case, hyphen, and diacritic differences) and reports the match in notice. When page_type is "disambiguation", the title matched a disambiguation page — call wikipedia_search_articles with a more specific query to find the intended article. Prefer this over wikipedia_get_article unless article depth is needed.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    title: z
      .string()
      .describe(
        'Article title (URL-decoded), e.g. "Python (programming language)", or a Wikipedia article URL (/wiki/<title>, /<variant>/<title>, or /w/index.php?title=<title>). A trailing #fragment is accepted and ignored; the characters < > [ ] { } and | cannot appear in a Wikipedia page name. Special: and Media: titles, and interwiki links such as "wikt:cat", name no page.',
      ),
    language: readLanguageInput,
    variant: variantInput,
  }),
  output: z.object({
    title: z.string().describe('Resolved article title (may differ from input for redirects).'),
    redirected_from: z
      .string()
      .optional()
      .describe(
        'Original alias followed to the resolved article. Absent when the title is not a redirect, or when the redirect could not be checked (a notice then says so).',
      ),
    redirect_section: z
      .string()
      .optional()
      .describe(
        "Section of the article the alias points into — its heading when the table of contents confirms it, otherwise the alias's raw fragment. The extract still summarizes the whole article; a notice gives the section_index to read when it is confirmed.",
      ),
    page_type: z
      .string()
      .describe(
        'Page type from the Wikipedia REST API: "standard" (an article, including one whose lead yields no extract), "disambiguation" (a disambiguation page — call wikipedia_search_articles with a more specific query), "mainpage" (the edition\'s Main Page), or "no-extract" (a page outside the article namespace, such as a category, or with non-wikitext content).',
      ),
    pageid: z.number().optional().describe('Wikipedia page ID. Absent when the API omits it.'),
    wikibase_item: z
      .string()
      .optional()
      .describe(
        'Wikidata QID (e.g. "Q28865"). Use to chain into wikidata-mcp-server without a separate lookup.',
      ),
    description: z.string().optional().describe('Short description of the article subject.'),
    extract: z
      .string()
      .describe(
        'Plain-text summary extract — a truncated fragment from the start of the lead section, not the whole lead. Superscripts and subscripts stay apart from the text beside them (10²³, H₂O), as wikipedia_get_article renders them. Call wikipedia_get_article with section_index 0 for the full lead.',
      ),
    thumbnail_url: z
      .string()
      .optional()
      .describe('URL of the article thumbnail image, if available.'),
    latitude: z
      .number()
      .optional()
      .describe(
        'WGS 84 latitude of the article subject in decimal degrees. Pass with longitude to wikipedia_search_nearby, whose inputs carry these names, to find other notable articles around the same point. Absent for an article that is not geotagged.',
      ),
    longitude: z
      .number()
      .optional()
      .describe(
        'WGS 84 longitude of the article subject in decimal degrees. Pass with latitude to wikipedia_search_nearby, whose inputs carry these names, to find other notable articles around the same point. Absent for an article that is not geotagged.',
      ),
    url: z
      .string()
      .optional()
      .describe(
        'Canonical desktop URL of the article (e.g. "https://en.wikipedia.org/wiki/Eiffel_Tower"), for citing the page rather than composing a URL from the title.',
      ),
    revision_id: z
      .string()
      .optional()
      .describe(
        'Revision reported by the summary service. Cite it with revision_url. On FlaggedRevs editions, the summary service returns the newest reviewed revision, which can be older than wikipedia_get_article. A converted extract may be cached separately.',
      ),
    revision_url: revisionUrlOutput,
    last_modified: z
      .string()
      .optional()
      .describe(
        'ISO 8601 timestamp of that revision, for dating the content. On FlaggedRevs editions, this dates the newest reviewed revision returned by the summary service and can be older than wikipedia_get_article.',
      ),
    variant: variantOutput.describe(
      'Script variant the extract was converted to, spelled as the edition lists it ("zh-cn" for "zh-CN"). extract converts on every edition with a language converter; description converts only where Wikidata carries a variant-specific entry (such as zh). Absent when no variant was requested.',
    ),
    language: z.string().describe('Language edition queried.'),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        "Near-match title resolution (naming requested and matched titles), guidance when the page has no summary extract, when the title redirects into a section (naming its section_index once the table of contents confirms it), when the redirect could not be checked, or when a URL's oldid parameter was ignored (this tool reads the current page).",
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
      when: 'No Wikipedia article exists for the given title.',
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
      reason: 'invalid_language',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The language is not a valid BCP 47 code, names a Wikipedia edition that does not exist, or conflicts with the edition in a Wikipedia article URL.',
      recovery: 'Use a valid BCP 47 language code such as "fr", "de", or "ja".',
    },
    {
      reason: 'invalid_variant',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The variant is not one the language edition converts to, the edition has no script variants, or variant conflicts with a variant-path Wikipedia URL.',
      recovery: 'Pass a variant code the error lists, or omit variant to read the text as stored.',
    },
  ],

  async handler(input, ctx) {
    const svc = getWikipediaService();
    const resolved = await resolveTitleUrl(
      svc,
      {
        title: input.title,
        language: input.language,
        supportsVariant: true,
        variant: input.variant,
        supportsRevisionId: false,
      },
      ctx,
    );
    if (!resolved.ok) {
      if (resolved.reason === 'invalid_title') {
        throw ctx.fail('invalid_title', resolved.message, resolved.data);
      }
      if (resolved.reason === 'invalid_language') {
        throw ctx.fail('invalid_language', resolved.message, resolved.data);
      }
      throw ctx.fail('invalid_variant', resolved.message, resolved.data);
    }
    const { title, language, urlVariant, oldidIgnored } = resolved;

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
      const failure = await unknownEditionFailure(svc, language, ctx);
      throw ctx.fail('invalid_language', failure.message, failure.data);
    }

    // Reject a blank/whitespace-only title before any fetch — otherwise the REST endpoint returns a
    // 403 whose raw error carries the fetch URL, bypassing this tool's typed contract.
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

    // Reject a title MediaWiki cannot name a page with, before any fetch — the REST endpoint
    // otherwise answers 403 or retries a 500 four times, both leaking the fetch URL.
    if (isInvalidTitle(title)) {
      throw ctx.fail(
        'invalid_title',
        `Article title "${title}" is not a valid Wikipedia page name. The characters < > [ ] { } and | are not allowed in a title, nor are percent escapes (%41), three or more tildes, or relative paths; a trailing #fragment is fine.`,
        { title },
      );
    }

    // Every gate before the read has passed; an unchecked code would read as applied upstream.
    let variant = urlVariant;
    if (!variant) {
      const check = await checkVariant(svc, language, input.variant, ctx);
      if (!check.ok) throw ctx.fail('invalid_variant', check.message, check.data);
      variant = check.variant;
    }

    ctx.log.info('Fetching summary', { title, language, variant });

    let result: Awaited<ReturnType<typeof svc.getSummary>>;
    try {
      result = await svc.getSummary(title, language, ctx, variant);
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

    // `notice` is last-wins, so every condition that has something to say contributes a segment.
    const notices: string[] = [];
    if (result.matchedTitle) notices.push(matchedTitleNotice(title, result.matchedTitle));
    if (oldidIgnored) notices.push(OLDID_CURRENT_PAGE_NOTICE);
    if (!result.extract) notices.push(NO_EXTRACT_NOTICE);
    const redirect = result.redirect.kind === 'followed' ? result.redirect.info : undefined;
    if (result.redirect.kind === 'unchecked') notices.push(REDIRECT_UNCHECKED_NOTICE);
    if (redirect?.redirect_section)
      notices.push(redirectSectionNotice(redirect.redirect_section_index));
    if (notices.length) ctx.enrich.notice(notices.join(' '));

    ctx.log.info('Summary fetched', {
      title: result.title,
      pageType: result.pageType,
      hasQid: Boolean(result.wikidataQid),
      redirect: result.redirect.kind,
    });

    return {
      title: result.title,
      ...(redirect?.redirected_from && { redirected_from: redirect.redirected_from }),
      ...(redirect?.redirect_section && { redirect_section: redirect.redirect_section }),
      page_type: result.pageType,
      pageid: result.pageid,
      wikibase_item: result.wikidataQid,
      description: result.description,
      extract: result.extract,
      thumbnail_url: result.thumbnailUrl,
      latitude: result.latitude,
      longitude: result.longitude,
      url: result.url,
      revision_id: result.revisionId,
      ...(result.revisionUrl && { revision_url: result.revisionUrl }),
      last_modified: result.lastModified,
      ...(variant && { variant }),
      language,
    };
  },

  // Upstream text is escaped on the way into the markdown; structuredContent keeps it raw.
  format: (result) => {
    const lines: string[] = [];
    lines.push(`# ${escapeMarkdown(result.title)}`);
    if (result.description) lines.push(`*${escapeMarkdown(result.description)}*`);
    lines.push(`**Type:** ${result.page_type} | **Language:** ${result.language}`);
    if (result.variant) lines.push(`**Variant:** ${escapeMarkdown(result.variant)}`);
    if (result.redirected_from)
      lines.push(`**Redirected from:** ${escapeMarkdown(result.redirected_from)}`);
    if (result.redirect_section)
      lines.push(`**Redirect section:** ${escapeMarkdown(result.redirect_section)}`);
    if (result.pageid != null) lines.push(`**Page ID:** ${result.pageid}`);
    if (result.wikibase_item) lines.push(`**Wikidata QID:** ${result.wikibase_item}`);
    if (result.thumbnail_url)
      lines.push(`**Thumbnail:** ${markdownImage(result.title, result.thumbnail_url)}`);
    if (result.url) lines.push(`**URL:** ${urlLink(result.url)}`);
    // Each coordinate renders on its own presence rather than as a pair, so format-parity's
    // all-fields-populated sample renders both and a half-populated result cannot go silent.
    if (result.latitude != null) lines.push(`**Latitude:** ${result.latitude}`);
    if (result.longitude != null) lines.push(`**Longitude:** ${result.longitude}`);
    if (result.latitude != null && result.longitude != null) {
      lines.push(
        '**Nearby:** pass latitude and longitude to wikipedia_search_nearby for other notable articles around this point.',
      );
    }
    if (result.revision_id) lines.push(`**Revision ID:** ${result.revision_id}`);
    if (result.revision_url) lines.push(`**Revision URL:** ${urlLink(result.revision_url)}`);
    if (result.last_modified) lines.push(`**Last modified:** ${result.last_modified}`);
    lines.push('');
    // The extract comes from the same renderer as an article read, so a fenced code block or a
    // table row it writes passes through as syntax while the prose around it is escaped.
    lines.push(escapeMarkdownOutsideBlocks(result.extract));
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
