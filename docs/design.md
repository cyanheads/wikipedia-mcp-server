# wikipedia-mcp-server — Design

## MCP Surface

### Tools

| Name | Description | Key Inputs | Annotations | Errors |
|:-----|:------------|:-----------|:------------|:-------|
| `wikipedia_search_articles` | Full-text search across articles. Returns ranked results with plain-text titles, short descriptions, Wikidata QIDs, snippets, and page IDs, plus Wikipedia's spelling suggestion when it has one. Use when the exact article title is unknown or to find multiple articles on a topic. | `query`, `sort`, `limit`, `offset`, `language` | `readOnlyHint: true`, `openWorldHint: true` | `empty_query` (ValidationError), `invalid_query` (ValidationError), `offset_too_large` (ValidationError), `invalid_language` (ValidationError) |
| `wikipedia_get_summary` | Fetch the short summary for an article — a truncated fragment from the start of the lead section, which answers "what is X?". Returns plain-text extract, Wikidata QID for cross-referencing, description, thumbnail URL, canonical article URL, the revision reported by the summary service and its permanent link when available, and — for a geotagged article — coordinates that feed `wikipedia_search_nearby`. Handles disambiguation pages: returns `page_type: "disambiguation"` so the agent can detect and pivot to a more specific search. Reports a followed redirect in `redirected_from`, and in `redirect_section` when the alias points into a section. | `title`, `language`, `variant` | `readOnlyHint: true`, `openWorldHint: true` | `not_found` (NotFound), `invalid_title` (ValidationError), `invalid_language` (ValidationError), `invalid_variant` (ValidationError) |
| `wikipedia_get_article` | Fetch article content as clean plain text, with the canonical URL and the revision it was read from. Current full-article path uses `action=query&prop=extracts\|info\|revisions` — TextExtracts' HTML mode rendered to plain text (40–100KB for major articles). Historical full reads and section-targeted reads use `action=parse&prop=text\|revid…` (`oldid={revision_id}` for historical reads), rendering the parser's HTML to plain text — use `section_index` (from `wikipedia_get_sections`) to retrieve a single section and its subsections, or `section_index: 0` for the lead. Prefer section targeting when only part of the article is needed. | `title`, `section_index`, `table_index`, `cursor`, `limit`, `revision_id`, `language`, `variant` | `readOnlyHint: true`, `openWorldHint: true` | `not_found` (NotFound), `invalid_title` (ValidationError), `invalid_section` (ValidationError), `invalid_table` (ValidationError), `invalid_cursor` (ValidationError), `invalid_revision_id` (ValidationError), `revision_mismatch` (ValidationError), `revision_unavailable` (ServiceUnavailable), `invalid_language` (ValidationError), `invalid_variant` (ValidationError) |
| `wikipedia_get_sections` | Fetch the table of contents for an article (current or historical via `revision_id`) — section titles, numbers, levels, `section_index` values, and `revision_id`, led by the index-0 `Introduction` entry for the lead. Headings transcluded from another page have no `section_index` and are left out with a count notice. Also returns the article's visible `categories` and flags a disambiguation page with `page_type`. Call this before `wikipedia_get_article` when only a specific section is needed. | `title`, `revision_id`, `language`, `variant` | `readOnlyHint: true`, `openWorldHint: true` | `not_found` (NotFound), `invalid_title` (ValidationError), `no_sections` (NotFound), `invalid_revision_id` (ValidationError), `revision_mismatch` (ValidationError), `revision_unavailable` (ServiceUnavailable), `invalid_language` (ValidationError), `invalid_variant` (ValidationError) |
| `wikipedia_search_nearby` | Find Wikipedia articles about places near a geographic coordinate. Returns articles within a radius, sorted by distance, with short descriptions and Wikidata QIDs. Useful for "what's notable near X?" research. | `latitude`, `longitude`, `radius_meters`, `limit`, `language` | `readOnlyHint: true`, `openWorldHint: true` | `invalid_language` (ValidationError); coordinate ranges fail input validation |
| `wikipedia_get_languages` | List the language editions available for an article. Returns each edition's language code, tool-usable subdomain code, article title, and URL. Pass `editions` to narrow the list to specific codes; every code is placed in `languages`, `source_editions` (the queried edition), `unknown_editions` (no such edition), or `missing` (no article). Use for cross-language research or to find a non-English article title for a known concept. | `title`, `language`, `editions` | `readOnlyHint: true`, `openWorldHint: true` | `not_found` (NotFound), `invalid_title` (ValidationError), `no_other_languages` (NotFound), `invalid_language` (ValidationError) |
| `wikipedia_get_references` | List the footnotes an article cites (current or historical via `revision_id`) — its reference lists, in document order — with each footnote's text, external links (archive copies included), and DOIs. Short citations carry `work_ids`, and `works` holds the full citations they name. Pages hold `limit` whole footnotes (default 25, clamped above 500); `next_cursor` continues at the same revision. Use for the sources behind a claim; `wikipedia_get_article` drops footnote markers and reference lists. | `title`, `cursor`, `limit`, `revision_id`, `language`, `variant` | `readOnlyHint: true`, `openWorldHint: true` | `not_found` (NotFound), `invalid_title` (ValidationError), `invalid_cursor` (ValidationError), `invalid_revision_id` (ValidationError), `revision_mismatch` (ValidationError), `revision_unavailable` (ServiceUnavailable), `invalid_language` (ValidationError), `invalid_variant` (ValidationError) |
| `wikipedia_get_revisions` | List an article's revision history metadata (`revision_id`, `parent_id`, `timestamp`, `user`, `comment`, `size`, `minor`) via `action=query&prop=revisions\|info`. Supports inclusive UTC `start`/`end` bounds, `direction` (`"older"` newest-first or `"newer"` oldest-first), and cursor pagination. | `title`, `start`, `end`, `direction`, `limit`, `cursor`, `language` | `readOnlyHint: true`, `openWorldHint: true` | `not_found` (NotFound), `invalid_title` (ValidationError), `invalid_date_range` (ValidationError), `invalid_cursor` (ValidationError), `invalid_language` (ValidationError) |
| `wikipedia_get_pageviews` | Fetch daily or monthly readership counts from the Wikimedia Analytics Pageviews API (coverage from `2015-07-01` onward) after resolving redirects to the canonical title. Returns `project`, `total`, `peak`, and verbatim per-period `items[]`. Disabled at startup when `WIKIPEDIA_BASE_URL` targets a non-Wikimedia host. | `title`, `language`, `start`, `end`, `granularity`, `agent`, `access` | `readOnlyHint: true`, `openWorldHint: true` | `not_found` (NotFound), `invalid_title` (ValidationError), `invalid_date_range` (ValidationError), `invalid_language` (ValidationError), `pageviews_unavailable` (InvalidRequest) |

### Resources

None. All data access flows through tools — resources don't add value here since Wikipedia articles aren't stable addressable objects that benefit from URI-based injection (content changes continuously, and summaries already cover the injectable-context use case via tools).

### Prompts

None. This is a pure data-access server.

---

## Overview

Wikipedia MCP server providing encyclopedic context to AI agents via the MediaWiki REST API (`/api/rest_v1/`), Action API (`api.php`), and Wikimedia Analytics Pageviews API (`wikimedia.org`). Covers the dominant agent knowledge workflow — "what is X?" — plus current and historical section reading, full-text search, geographic search, cross-language lookup, cited footnotes, revision history, and per-article readership counts. No auth required; polite usage policy with a custom `User-Agent` header.

Complements `wikidata-mcp-server` (structured triples, SPARQL, entity properties) — this server provides the human-readable prose and narrative context that structured data can't.

## Requirements

- No API key — anonymous access with a descriptive `User-Agent` per Wikimedia policy (format: `tool-name/version (contact-url)`)
- No hard rate limits, but Wikimedia asks for polite usage: reasonable concurrency, retry on 429 with backoff
- Default language: `en` (English Wikipedia). Language is a per-call parameter — no session state
- Read-only surface throughout — no writes
- Disambiguation pages are not errors: surface `type: "disambiguation"` so the agent can detect and pivot to search
- Single-instance base-URL override (`WIKIPEDIA_BASE_URL`): unset, the host is composed per call from `language`; set, every call routes at one fixed host — a private mirror or an alternate MediaWiki instance. Selecting a WMF sibling project (Wikiquote, Wiktionary) per call remains out of scope

## Services

| Service | Wraps | Used By |
|:--------|:------|:--------|
| `WikipediaService` | MediaWiki REST API + Action API + Wikimedia Analytics Pageviews API | All tools |

Single service — the MediaWiki APIs and Analytics Pageviews client share the same User-Agent, retry/backoff transport, and edition resolution. Internally: `restGet(path)` for REST API calls, `actionGet(params)` for Action API calls, and `apiGet(url)` directly for Wikimedia Analytics Pageviews requests.

## Config

| Env Var | Required | Description |
|:--------|:---------|:------------|
| `WIKIPEDIA_BASE_URL` | No | Optional single-instance override. Unset (default): compose per-language hosts and let per-call `language` select the edition. Set to a full base URL (e.g. a private MediaWiki mirror) to route every call at that one fixed host — `language` no longer varies the host. |
| `WIKIPEDIA_USER_AGENT` | No | Override the User-Agent string. Defaults to a reasonable `wikipedia-mcp-server/VERSION (https://github.com/cyanheads/wikipedia-mcp-server)` value. |

No API key needed. By default, language is a per-call parameter on every tool (defaults to `en`), so one instance serves every edition; setting `WIKIPEDIA_BASE_URL` pins all calls to a single host for mirror or alternate-instance deployments.

## Implementation Order

1. `WikipediaService` — `restGet` + `actionGet` with retry/backoff, User-Agent header
2. HTML-to-plain-text utility (`htmlSectionToPlainText`) — renders the parser's section HTML, the HTML-mode full-article extract, and the summary's `extract_html` to plain text with headings kept inline; verify against real upstream HTML before proceeding
3. `wikipedia_get_summary` — REST API `/page/summary/{title}`, core "what is X?" tool
4. `wikipedia_search_articles` — Action API `action=query&list=search`, strip snippet HTML before returning; a best-effort `pageids=` follow-up adds each result's description and QID
5. `wikipedia_get_sections` — Action API `action=parse&prop=tocdata|categories|properties` (`line` rendered to plain text) with `== Title ==` fallback
6. `wikipedia_get_article` — full-article path (`action=query&prop=extracts`) and section path (`action=parse&prop=text` rendered to plain text)
7. `wikipedia_get_languages` — Action API `action=query&prop=langlinks`
8. `wikipedia_search_nearby` — Action API `action=query&list=geosearch`, with the same geosearch as a generator in the same request for descriptions and QIDs
9. `wikipedia_get_references` — Action API `action=parse&prop=text|revid` over the full page, footnotes extracted from the parser's HTML and paged under a revision-pinned cursor
10. `wikipedia_get_revisions` — Action API `action=query&prop=revisions|info` with UTC date-window filtering, direction mapping, and opaque cursor pagination; plus optional `revision_id` on `wikipedia_get_article`, `wikipedia_get_sections`, and `wikipedia_get_references` via `action=parse&oldid={id}`
11. `wikipedia_get_pageviews` — Action API redirect resolution followed by Wikimedia Analytics Pageviews REST API (`metrics/pageviews/per-article`), gated off via `disabledTool` when `WIKIPEDIA_BASE_URL` targets a non-Wikimedia host

Each step is independently testable.

---

## Design Decisions

### Tool count: 9

Nine tools cover search, summaries, current and historical article/section reads, nearby search, language editions, cited references, revision history, and per-article readership counts. `wikipedia_get_references` exists because section and full reads drop footnote markers and reference lists (see [`wikipedia_get_references` is a tool, not a mode of `wikipedia_get_article`](#wikipedia_get_references-is-a-tool-not-a-mode-of-wikipedia_get_article)). `wikipedia_get_revisions` lists edit history metadata so callers can track edits or bisect when a passage entered, then pass `revision_id` into `wikipedia_get_article`, `wikipedia_get_sections`, or `wikipedia_get_references` to read any historical revision via `action=parse&oldid`. `wikipedia_get_pageviews` adds Wikimedia Analytics readership counts from `2015-07-01` onward (gated off via `disabledTool` when `WIKIPEDIA_BASE_URL` points at a non-Wikimedia host).

The idea doc also proposed `wikipedia_random`. Deferred — random article retrieval has no agent workflow that justifies a dedicated tool. Agents exploring Wikipedia for research or testing can use `wikipedia_search_articles` with broad queries. The Action API has `action=query&list=random` if demand warrants it later.

### `wikipedia_get_references` is a tool, not a mode of `wikipedia_get_article`

The footnotes an article cites are a different shape from article text: a list of entries with ids, labels, links, and DOIs, not one `content` string. A `mode` on `wikipedia_get_article` would add a third output shape to a tool whose contract is one text field, the same objection that keeps the summary a separate tool (see [Summary vs. article](#summary-vs-article-two-tools-with-a-clear-contract)). Decisions:

- **One full-page `action=parse&prop=text|revid`, redirects followed.** A section parse cannot replace it: it renumbers footnote anchors and turns a reference defined in another section into a cite error. REST `mobile-html` was measured and rejected (larger than the parse for `Augustus`, a stale revision through the `Obama` redirect, one 404 for missing and invalid titles, and HTML the JSON fetch path rejects), as were REST `page/html` (about 1.5× the parse) and `wikitext`/`parsetree` (templates unexpanded).
- **Entries come from the parsed HTML, not wikitext.** Each footnote's `text` is its `span.reference-text` through the shared renderer, inner markers kept as `[label]`; `urls` are every external link verbatim, archive copies included; `dois` come from `doi.org` links, percent-decoded; `group` is the list's `data-mw-group`; `label` is the in-text marker without brackets. A short citation (`{{sfn}}`) carries `work_ids`, the `CITEREF…` anchors it links to, and `works` holds the full citations those anchors resolve to, once per page. Bibliography and further-reading entries no footnote links to are not listed; a section read already returns them.
- **A page is `limit` whole footnotes, never a byte count.** `limit` defaults to 25 and a larger value is clamped to 500 with a notice, the same figures as a table page. A byte cut landed below what the caller asked for and left two page boundaries to reason about; output size is the caller's `limit`. The call's `limit` sizes every page, so a walk may change it between pages.
- **The cursor pins the revision.** It binds title, language, revision and offset. The service checks the shape and selectors before fetching, then parses `oldid` so an edit between pages cannot skip or repeat a footnote. The issuing `limit` is recorded, but any positive integer redeems. Offsets outside the list fail `invalid_cursor`. An unreadable pinned revision fails `revision_unavailable`. Table and footnote cursors carry the first page’s redirect context, so later pages keep that origin and fragment even if the alias changes. Older cursors still work without a redirect snapshot.
- **Every page repeats the full parse.** There is no cross-page cache, so the parse gets a 25 s per-attempt timeout (`REFERENCES_PARSE_TIMEOUT_MS`) inside the 30 s `REQUEST_DEADLINE_MS` that bounds every attempt and backoff together. Other reads keep 15 s. A caller who wants the whole list passes a `limit` up to `total_references` (at most 500 per page) rather than walking 25-footnote pages.
- **An article with no footnotes is a successful empty result.** `references: []`, `total_references: 0`, and a notice pointing to `wikipedia_get_sections` and `wikipedia_get_article` for a bibliography or external-links section.
- **Non-goals:** linking passages to references (article reads keep dropping markers and lists), ISBN or PMID fields (ISBNs stay in `text`, PubMed links in `urls`), and fetching or judging the external sources.

### The skill is published, not only documented

The server ships `skills/wikipedia-guide/SKILL.md` and serves it over MCP with `createApp({ skills: 'skills' })`, and the server `instructions` point to it. Why: the gates it carries (never carry a title across editions, `section_index` versus section number, what to check before reporting something absent) are lessons about how the tools combine, which no single tool description can state and an agent without repository access cannot otherwise reach.

### Summary vs. article: two tools with a clear contract

The core tension is granularity. Most "what is X?" queries need 2–4 paragraphs, not 30–100KB. Two tools with distinct contracts:

- `wikipedia_get_summary` — REST API `/page/summary/{title}`. Returns the start of the lead section as a plain-text extract rendered from the response's `extract_html`, plus description, thumbnail URL, and Wikidata QID. This is the right tool for 90% of agent lookups. The REST API's summary endpoint is purpose-built for this and returns consistent, clean data.
- `wikipedia_get_article` — Action API `action=query&prop=extracts|info|revisions`. Returns the full article as plain text rendered from TextExtracts' HTML mode (40–100KB for major articles). With `section_index` provided, uses `action=parse&prop=text|revid&section={index}` and renders the parser's HTML for that section to plain text. The full article path exists for agents that genuinely need depth; the section path exists for targeted reads.

This is cleaner than a single `wikipedia_get_article` tool with a `mode` switch — the two tools have meaningfully different call patterns, output sizes, and use cases.

### Content format: plain text throughout

The API can return HTML, wikitext, or plain text. HTML carries citation markup, `<ref>` tags, infobox tables, and edit-section links — useful for rendering but noisy for agent comprehension. Wikitext is raw markup the agent can't easily parse. Every tool therefore returns plain text — but every read path fetches HTML and renders it to plain text itself, through one renderer (`htmlSectionToPlainText`), rather than taking the upstream plain-text form.

Upstream plain text was used first — `explaintext=true` on the full-article extract, the REST summary's `extract` — and dropped because it flattens markup that carries meaning: a superscript joins the digits beside it, so `6.02214076×10<sup>23</sup>` read as `6.02214076×1023`, `1.496×10⁸ km` as `1.496×108 km`, and `O(n²)` as `O(n2)`, with nothing marking the change. The HTML forms of the same responses keep it:

- **Full article:** `prop=extracts` without `explaintext` is TextExtracts' HTML mode. It strips the same infoboxes, tables, and navboxes the plain-text mode does, so across `United States`, `Python (programming language)`, `Avogadro constant`, `Sun`, `Quicksort`, and `Limit of a function` the rendered text splits into exactly the sections, in the same order, that the `explaintext` form did, and on `Sun` and `United States` a word-level diff against it differs only in superscripts. Headings arrive as bare `<hN>` and render to the `== Heading ==` markers the section split and the overflow outline read. Two things beyond superscripts change for the better: a `<pre>` sample, which `explaintext` passed through as unfenced lines, arrives fenced; and a formula, which `explaintext` rendered as a column of one MathML glyph per line followed by its TeX, arrives once: as its TeX where the page carries it (`<math alttext>`), otherwise as linear text built from the MathML (`e^(iπ) + 1 = 0`), a display formula on a line of its own.
- **Summary:** the REST `extract_html` sits beside `extract` in the same response. Rendering it also keeps a disambiguation page's list apart from the sentence introducing it, which `extract` runs together (`refers to:Mercury (planet)`): each candidate is a `- ` line. The plain `extract` stands in when the HTML renders no text; if neither provides text, the existing page still returns its metadata and an empty extract.

TextExtracts warns that its HTML "may be malformed and/or unbalanced". This server requests no `exchars`/`exsentences` truncation, and every full extract sampled was balanced; the renderer is still held to losing no text after an unclosed tag. An unclosed `<sup>` cannot reach past a block tag to a later `</sup>`, which would otherwise fold a heading into a superscript and drop it from the section split, and an unclosed `<math>` cannot reach past the next formula.

Whitespace normalization folds no-break spaces into ordinary ones, on the summary as on every other path, so `12 grams` reads with a plain space. Every whitespace run in prose collapses to one space, a source newline inside a paragraph included; only headings, `<br>`, block tags, and list items start a new line. An unclosed `<pre>` or heading reads as ordinary text.

### Upstream text is escaped at the render boundary, not in the payload

Plain text is not inert text: an article about markup delivers literal `<script>` and an article about markdown delivers literal `_word_`, and every `format()` interpolates that into the markdown it builds for `content[]`. A client rendering that markdown then interprets it — tags become elements a sanitizer may drop, emphasis syntax italicizes the word it describes, and a line beginning `#`, `>`, `-`, or `1.` becomes a heading, quote, or list item.

A single helper (`src/mcp-server/tools/utils/escape-markdown.ts`) backslash-escapes the markdown-active set — `` \ ` * _ [ ] < > & # | ~ `` inline, plus line-leading bullet and ordered-list markers — and every `format()` runs its upstream-sourced strings through it. Three decisions hold it in place:

- **CommonMark escapes, not HTML entities.** `content[]` is read raw by a model far more often than it is rendered, and `\<script\>` stays legible raw while rendering as the literal characters; `&lt;script&gt;` is noise on both surfaces.
- **The render path only.** `structuredContent` carries the text exactly as the API returned it. The two surfaces disagree byte-for-byte on purpose — one is data, the other is a rendering of it.
- **A URL renders as a link, never as escaped text.** Escaping a URL breaks the link, and a bare one is not inert: `M*A*S*H_(TV_series)` rendered `*A*` as emphasis, and a footnote URL lost the underscores of its `_-_`. Every URL field — the article `url`, each footnote and work URL, each language edition — goes through the framework's `markdownLink` as `[label](<url>)`, whose `<…>` destination reads back under CommonMark as the URL byte for byte, unbalanced parentheses, spaces, `<`, `>`, `\`, and entity-shaped `&` included; a CommonMark round-trip test pins it per tool. The label is the URL's host (`[doi.org](<https://doi.org/…>)`), short enough that a rendered line still names the source without repeating the URL — `[article]` on a language edition's line. The summary's thumbnail renders as an image, `![title](<url>)`. A URL that cannot be a link destination (a protocol-relative `//host/path`) is written as escaped text, which reads back unchanged.
- **Edition codes are left alone.** They render inside code spans, which suppress markdown on their own.

Line-leading `=` is deliberately not escaped: a line of only `=` would underline the paragraph above it as a heading, but the `== Heading ==` markers the article path emits are far more common and escaping them would mangle every one.

**The article renderer's own syntax is exempt, by one shared grammar.** The renderer writes three constructs whose syntax is load-bearing — a code sample as a backtick fence, on every read path, a data table as pipe rows, on a section read (see [Section reads render parser HTML, not wikitext](#section-reads-render-parser-html-not-wikitext)), and a list as marker lines indented two spaces per level — and escaping them as prose turns `n < 0` into `n \< 0` and every `|` into `\|`. The `format()` of `wikipedia_get_article` and of `wikipedia_get_summary`, whose extract comes from the same renderer, therefore runs `escapeMarkdownOutsideBlocks`, which reads the text back through the same module that wrote it (`src/services/wikipedia/text-blocks.ts`) and exempts three things: a code block, raw; a table row's ` | ` delimiters, with every cell escaped inline; and a list block holding an indented line, which is fenced whole. Decisions:

- **The fence and the rows live in `structuredContent` too.** `format()` receives only the schema-parsed output, so any boundary it needs must be in `content` itself; a fence and a pipe row are boundaries a raw reader and a markdown client read the same way, where offsets or private markers would be noise on one surface or unavailable on the other. A list's indent is the one construct a markdown read cannot keep: CommonMark strips a paragraph line's leading spaces, so `content[]` fences a list block that holds an indented line (the fence outruns any backtick run inside it) and `structuredContent` carries the list with no fence. A flat list has no indent to lose, so it stays prose and escapes as before (`\-`, `1\.`).
- **Only what CommonMark renders literally goes unescaped.** A code block is recognized only as a bare opening fence plus the first closing line CommonMark itself accepts, and a fence is one backtick longer than any run inside it, so code cannot close its own block. An unclosed fence reads as prose and its backticks are escaped. Prose shaped like a fence or a row can make text render as code or as a table, but never unescaped outside a code block: cells are always escaped.
- **Cells escape inline only.** A cell never starts a line, so the line-leading list-marker rule would only corrupt data — `49.80%` came out as `49\.80%` in field testing before this rule.

**Notices that embed caller or upstream text are quoted, not interpolated.** The `wikipedia_get_article` notice (redirect guidance embedding `redirect_section`) and the `wikipedia_search_articles` notice (zero-hit and past-the-end guidance embedding the query and the spelling suggestion) render in `content[]` through `quotedNotice`: escaped inline, then each line prefixed `> `, so the quoted text reads as quoted data. `structuredContent.notice` stays raw. Every other tool's notice embeds neither and renders unchanged.

### Sections: TOC first, then targeted fetch

The idea doc proposed `wikipedia_get_sections` + section ID parameter on `wikipedia_get_article`. This is confirmed correct by the API. The flow:

1. `wikipedia_get_sections` — Action API `action=parse&prop=tocdata|categories|properties` in one request: `tocdata` returns `index`, `number` (e.g. "2.1"), `line` (the heading as rendered HTML), and `hLevel` (heading depth) for every section — `index` is a number for a heading on the page itself, and `T-N` for one transcluded from another page (see the paragraph below); `line` uses the article renderer’s formula extraction, hidden-element removal and script normalization, followed by tag stripping, one entity decode and whitespace folding, so it matches the `section_title` the article path reports for the same index. The same request carries the page's visible categories (upstream order, namespace prefix dropped, underscores as spaces; hidden categories left out) and the `disambiguation` page property, so the table of contents costs no second lookup. Categories are returned because `incategory:"<name>"` on `wikipedia_search_articles` takes exactly these names
2. `wikipedia_get_article` with `section_index` — Action API `action=parse&prop=text&section={index}` returns the parser's HTML for just that section and its subsections; it is rendered to plain text before returning (see [Section reads render parser HTML, not wikitext](#section-reads-render-parser-html-not-wikitext))

**`prop=tocdata` and the fallback:** `prop=sections` is deprecated in favor of `prop=tocdata`, which the service reads (same data, renamed and re-nested fields). A fallback parses section headers (`== Title ==`) out of the full `action=query&prop=extracts` response only when `tocdata` has no rows at all, so `wikipedia_get_sections` keeps working for an article the parser reports no table of contents for. `no_sections` is reserved for a page with no headings at all, and a headingless disambiguation page gets its own message and a hint to search instead.

**Transcluded headings are left out, with a count.** MediaWiki gives a heading transcluded from another page a `tocdata` `index` of `T-N` and a `fromTitle`. `T-N` names nothing on the page itself: the number restarts per transclusion (`T-1` is three different headings on `New Glenn`), and `action=parse&section=T-1` parses the whole page. The service keeps a row only when its `index` is a non-negative decimal integer (`tocSectionIndex`, the same test the redirect fragment match and the overflow outline use), so every `index` returned is one `wikipedia_get_article` accepts as `section_index`, and a notice gives the count of rows left out and says each is read inside the listed section above it, which `section_index` returns whole (`section_index: 15` on `New Glenn` renders its three transcluded headings). Decisions:
- **Drop and disclose, rather than keep.** Keeping a row without an index retypes the required `index` field, and borrowing the parent's index would put two rows on one index.
- **An all-transcluded table of contents is a success.** It returns the lead entry plus the notice, never `no_sections` and never the heading fallback: the fallback's positional indices come from the extract, which counts the transcluded headings, so they would name the wrong sections.

### `wikipedia_get_article`: two distinct code paths

The tool has two meaningfully different implementations sharing one name:

- **Full article** — `action=query&prop=extracts|info|revisions|pageprops&inprop=url&rvprop=ids|timestamp&ppprop=disambiguation`. Returns TextExtracts' HTML-mode extract, rendered to plain text with `== Section ==` markers (see [Content format](#content-format-plain-text-throughout)), plus the citation fields below. Size: 40–100KB.
- **Section-targeted** — `action=parse&prop=text|revid&section={index}`. Returns the parser's HTML for that section and every subsection under it, converted to plain text before returning (see [Section reads render parser HTML, not wikitext](#section-reads-render-parser-html-not-wikitext)). Size: 1–15KB, much more manageable.

The two paths differ in: which API action is called, what their HTML carries (the extract has no tables or infoboxes), and the order-of-magnitude difference in output size. Both share the renderer. Document both code paths in the handler and in inline comments so maintainers don't assume the full-article path is reused for section reads.

### Article reads carry their citation fields

`wikipedia_get_article` uses the same optional field names as `wikipedia_get_summary` for citations (`url`, `revision_id`, `revision_url` and `last_modified`). Cite the article read itself. A separate summary can land on a newer revision. The fields render in `format()` and also accompany the overflow outline for the same revision.

Summary, article, sections and references reads pair `revision_id` with `revision_url` when the revision is known and `WIKIPEDIA_BASE_URL` is unset. The link uses the resolved origin, for example `https://als.wikipedia.org/w/index.php?oldid=1014288` for `gsw`. This needs no extra fetch. The link identifies the reported revision. The canonical `url` can follow subsequent edits.

- **Current full reads add `info|revisions` to the existing request**, one round trip: `fullurl` → `url`, `revisions[0].revid` → `revision_id`, `revisions[0].timestamp` → `last_modified`. The timestamp is the revision's own, never `prop=info`'s `touched`, which is the page's cache-invalidation time and moves without an edit — on `Quicksort` it ran 12 days past the revision timestamp the summary reports.
- **Section reads add `revid` to `prop`** and compose `url`. `action=parse` has no URL or timestamp prop, and a second request is not worth `last_modified`, so a section read carries none. The URL is built from `parse.title` — the redirect-resolved title — with MediaWiki's own title encoding (`wfUrlencode`: `; @ $ ! * ( ) , / ~ :` literal, `'` escaped), so it is byte-identical to the `fullurl` a full read reports; unit cases pin it against live `fullurl` values for titles carrying `/`, `:`, `?`, `&`, `+`, `=`, `%`, `'`, and non-ASCII. This is not the raw title-plus-language composition rejected for the summary's `url`, which misencodes titles and guesses edition hosts: the title is the one MediaWiki resolved, and the host is the one the request already resolved through the edition registry.
- **The summary's `url` is composed the same way**, from the resolved REST title through the same encoder, so it matches the `fullurl` of a full read. REST's own `content_urls` encodes with `encodeURIComponent`, escaping the `/ , : @` that MediaWiki leaves literal and leaving the `'` it escapes. Under `WIKIPEDIA_BASE_URL` the article path is unknown, so the summary keeps REST's value as given.
- **Under `WIKIPEDIA_BASE_URL` a section read omits `url`.** A mirror's article path is not necessarily `/wiki/`, so composing one would guess; the full read's `fullurl` comes from the mirror itself and is kept.
- **Redirects report the target.** Both requests follow redirects, so `NYC` cites `New_York_City` at its revision.

### Wikitext stripping

> Superseded — see [Section reads render parser HTML, not wikitext](#section-reads-render-parser-html-not-wikitext). The wikitext pipeline below is the original design and no longer describes the implementation; it is kept for the reasoning that led there.

Section-targeted reads via `action=parse&prop=wikitext` return raw MediaWiki markup. This must be stripped before returning — agents can't use wikitext directly and the markup is noise in LLM context. The stripping pipeline:

1. `[[Link|Display]]` → `Display` (or `Link` when no pipe)
2. `[[File:...]]`, `[[Image:...]]` → removed
3. `{{Template|args}}` → removed (infoboxes, citation templates, formatting templates)
4. `<ref>...</ref>`, `<ref/>` → removed
5. `<nowiki>...</nowiki>` → inner text preserved
6. `'''bold'''`, `''italic''` → inner text preserved
7. `== Section == ` heading markers → preserved as-is (gives structure)
8. HTML comments `<!-- -->` → removed
9. Multiple blank lines → collapsed to single blank line

Implementation: use `wtf_wikipedia` (npm: `wtf-wikipedia`) for the heavy lifting — it handles the recursive template and link grammar correctly. Regex alone is insufficient for nested templates. After `wtf_wikipedia` converts to plain text, apply the heading marker preservation and blank-line normalization as a post-pass. Verify output against real section wikitext from high-traffic articles (Python, United States, World War II) during implementation.

### Section reads render parser HTML, not wikitext

Section-targeted reads call `action=parse&prop=text&section={index}` and convert the parser's HTML for that section to plain text. This replaces the wikitext pipeline above, and the `wtf_wikipedia` dependency with it.

Two properties of the wikitext approach could not be fixed in place:

- **Templates.** A stripper outside the parser has to re-implement the template grammar, and drops what it cannot expand. Inline `{{code}}`/`{{mono}}` templates stripped to empty strings, rendering "The  statement, which conditionally executes a block of code, along with   and   (a contraction of  )". The parser expands templates before this server sees the content, so the same sentence arrives whole.
- **Heading placement.** Wikitext stripping removed headings, so they were re-injected as one block at the top — asserting a structure the undifferentiated prose below did not have. HTML carries each heading inline with its own body, so document order is preserved without reconstruction.

Two alternatives were measured against the live API and rejected:

- **Slicing the full-article extract at heading _N_.** Attractive because the extract already renders both correctly, but the index space does not survive: `prop=extracts` drops sections whose body is entirely citation-template lists, heading and all. On `Barack Obama` the extract carries 46 headings against tocdata's 49 (the missing three are `Bibliography`'s `Books`, `Audiobooks`, and `Articles`), so every index from 36 up would resolve to the wrong section — silently, with plausible content. `Winston Churchill` and `Pacific Ocean` each drop one the same way. Positional counting held on the other 86 of 89 articles sampled, which is what makes the failure dangerous rather than obvious.
- **Slicing the extract but resolving the target heading through tocdata instead of by position.** Fixes the count drift for headings the extract does carry, but a section the extract omits entirely has nothing to resolve to, so indices that work today would start failing.

Keeping `action=parse&section={index}` avoids the question: the index space, the "section plus all of its subsections" scope, and the out-of-range `nosuchsection` error are all the endpoint's own behavior and are unchanged. Only the rendering moved.

These rendering conventions are deliberate:

- **Lists keep their markers and nesting, on every read path.** A `<ul>` item is a `- ` line and an `<ol>` item an `N.` line, numbered as a browser numbers it: from `start`, from the item count down in a `reversed` list, and from an item's own `value`, read by HTML's integer rules (`14a` reads 14); the marker is decimal whatever `type` says. A nested list sits two spaces deeper than the item holding it, and every other line of an item (a second paragraph, a `<br>`, a definition line, a table or code sample) sits two spaces deeper than its marker, with no blank line inside a list; a list nested past 16 levels is laid out at level 16, nothing dropped. Nesting says which entry belongs under which, and a numbered list's order is part of its meaning. `li.mw-empty-elt` items, the parser's placeholder for an empty entry, are dropped and not counted. Unbalanced HTML closes where a browser would: an item at the next item or its list's end, a list at the end of the block it sits in, and a heading or text inside a list but outside any item ends every open list, so nothing after a lost `</ul>` is swallowed into the last item. A rendered list is parked like a table or code sample, so the whitespace passes never reach its indentation.

- **Layout tables render as prose, data tables and infoboxes as rows, and clade trees as indented branches; remaining tables and figures are dropped.** The original rule dropped every `<table>`, matching what the full-article extract path does, so that both paths rendered the same article the same way. That symmetry cost real content: MediaWiki also emits `<table>` for pure layout — `{{col-begin}}` and friends wrap ordinary `<ul>`/`<p>` content in one to arrange it in columns — so `Taylor Swift` / `Discography` came back as its heading plus a hatnote, 134 bytes against 526 with the lists kept, and the same shape emptied Filmography, Bibliography, and Works sections. A user-facing content regression outranks the symmetry preference, so a table marked `role="presentation"` — the parser's own discriminator for layout, which tracks new layout templates without a hand-maintained class list — is kept and its `<tbody>`/`<tr>`/`<td>` shell rendered as block boundaries. Maintenance banners are the one exception among layout tables — the ambox family is `role="presentation"` plus `class="metadata"`, MediaWiki's marker for page furniture, so the class is what separates a table wrapping article prose from one wrapping an editor notice about the article.

  Data tables were dropped whole at first, because cell-by-cell prose loses the row and column relationship that makes them data. That made results, statistics, and "key facts" sections come back as a heading and a sentence with nothing saying a table had been there — `2024 United States presidential election` §55 returned 288 bytes and §56 226, where the rendered tables carry every candidate's and every state's totals. An omission the caller cannot see is a wrong answer, so data tables now render in a shape that keeps the relationship:
  - **`wikitable` → pipe rows.** The first non-empty row, a `| --- |` delimiter row, then the rest, one line per `<tr>` — a GFM table in `content[]` and an unambiguous grid in `structuredContent`. A `rowspan` cell repeats down every row it covers, so each row reads on its own. A `colspan` cell repeats across its columns only in a header row, where it names every column it heads (`Popular vote` over `Count` and `Percentage`); in a body row it fills its first column and leaves the rest blank, so a note spanning the table appears once. A header cell alone on its row heads no columns — it is a title or a group label (`Group A`) — so it is written once too; repeated, it filled 8 of 674 rows in a live sample with one phrase per column. A caption becomes a line above the rows; a cell's `|` is written `\|`.
  - **`infobox` → `label: value` lines.** A header cell labels the data cells beside it; a title, section header, or full-width value is a line of its own. A label's own trailing colon is dropped, so Spanish taxoboxes read `Reino: Animalia`, not `Reino:: Animalia`. Two kinds of infobox line are chrome and dropped on any tag, by whole class token: an image or map caption (`infobox-caption`, English "Seen from the Champ de Mars, 2009"), which describes a picture the text cannot carry, as a `figure` caption does; and the edit links an infobox closes with — `Module:Navbar`'s `navbar` (English "view · talk · edit", French "modifier · modifier le code · modifier Wikidata") and Spanish `wikidata-link` ("[editar datos en Wikidata]"). The token match is whole because the title a navbar sits beside is `navbar-ct-mini`. `noprint` was measured and rejected as the discriminator: inside infoboxes it also marks an age, a date's "137 years ago", and German coordinates.
  - **Class tokens decide, and the layout role outranks them.** A standalone succession box is `role="presentation" class="wikitable succession-box"` and stays layout prose. Navboxes, sidebars, and unclassed chart tables (the bar boxes beside a results table picture numbers its data table already carries) are still dropped silently, as are furniture, hidden elements, and footnote markers inside a rendered table's cells.
  - **`clade` trees → fenced, indented branches.** Each row’s `clade-label` heads only its paired `clade-leaf`, whose nested tables carry the next level. Labels on separate rows are siblings. Empty labels with nested leaves remain bare branch markers, preserving unnamed forks without invented names; terminal text appears once. The fence preserves indentation on both response surfaces. An incomplete or unsupported tree leaves `[table omitted: unparseable clade]`. Trees stay outside the selectable data-table sequence; a clade inside a data cell follows that cell’s flattening rule.
  - **A table nested in a data cell is flattened into that cell**, with each line, list item, or nested row joined by `; `, so its rows cannot leak into the outer grid. Code in a cell is flattened the same way: a row is one line and cannot hold a fence.
  - **Inline tables keep the 40,000-byte cap and a `[table omitted: N rows (table T)]` marker.** `table_index: T` with `section_index` reads only that table in complete row pages. Outer wikitables and infoboxes receive 1-based ordinals in document order; nested cell tables stay flattened and clade trees have no ordinal. A cursor binds the original title, language, section, table, revision and next source-row offset; continuation fetches `oldid`, so a concurrent edit cannot skip or repeat rows. Malformed cursors and conflicting selectors fail before upstream access. The service checks row offsets against the pinned table and never substitutes current content if the revision is unreadable. After expanding spans, the renderer drops rows whose cells all render empty. The omission marker, `table_rows`, `row_offset` and `rows_returned` count only visible rows. An older cursor pointing at a blank row resumes at the next visible row, or ends with zero rows when only blanks remain. A page is `limit` rows from `row_offset` (default 25, clamped to 500 with a notice), the header row counting as row 0, so the first page holds the header and `limit − 1` data rows; there is no byte measurement, and an oversized row is returned like any other. The cursor records the applied `limit` without comparing it with the next call's, so a walk may change its page size. The caption heads page one only. Every later page of a wikitable repeats the header row and its delimiter above its rows, uncounted in `limit` and `rows_returned`, so `content[]` stays a GFM table on every page and no line break needs encoding; an infobox has no header row, and a later infobox page is its `label: value` lines alone. `table_continued` marks pages after the first. Why a limit and not a byte cut: output size is the caller's `limit`, and a byte cut landed below what was asked and gave two page boundaries to reason about. Empty tables terminate. `truncated` continues to describe full-article outlining only.

  The current full-article path is unaffected: TextExtracts strips every table upstream in HTML mode as in plain-text mode, so a section read is the only way to reach table data. Historical full-article reads render `action=parse&oldid` HTML and omit tables over 40,000 bytes as `[table omitted: N rows — call with section_index to read]` without a section-local `(table T)` ordinal.
- **Furniture boxes and bars are dropped on any tag, but the `metadata` marker alone does not select them.** The marker was originally tested only on `<table>`, so the `{{Side box}}` family — `{{Library resources box}}`, `{{Sister project links}}`, `{{Portal}}` — reached the caller as prose, because it is a `<div>`. Applying the test to every tag instead was measured against `action=parse&prop=text` for 46 articles across 12 editions (long and short, biography, science, geography, list-heavy, math-heavy): 144 elements carry `metadata`, and 47 of them are content. French Wikipedia's `{{Article détaillé}}`, the counterpart of English Wikipedia's `{{Main}}`, is `<div class="bandeau-container bandeau-section metadata bandeau-niveau-information">`, and `fr:Paris` alone carries 46 of those against 7 maintenance banners of the same shape — so a tag-agnostic `metadata` rule deletes several times more content than furniture on that edition, silently. What the furniture has in common instead is that the marker sits on a self-contained box or bar rather than on an inline pointer, so the rule pairs `metadata` with either a container class (`side-box`, `ambox`) or `role="navigation"` (`{{Portal bar}}`, `{{Sister bar}}`, the sister-project boxes). Pairing is also what keeps `{{Listen}}`, a `side-box` *without* the marker whose captions describe a recording in the article's own voice. Two other discriminators were measured and rejected: `noprint`, which MediaWiki puts on hatnotes across the Spanish, Italian, German, and Hebrew editions (108 of them in four articles), and the class-token exemption list an "every `metadata` element except hatnotes" rule needs, which only works where an edition happens to mark its pointers `hatnote` — French Wikipedia's does not. Known remaining leak: French maintenance banners, which are not separable from French hatnotes without enumerating that edition's `bandeau-niveau-*` levels. `{{Spoken Wikipedia}}` carries neither `metadata` nor `side-box` and needs its own entry; its body is a duration, the revision date the recording was read from, and a disclaimer that later edits are not reflected, none of which is reachable as audio from plain text.
- **Hidden CS1 messages are dropped whole (`span.cs1-maint`, `span.cs1-hidden-error`), on every read path.** Citation Style 1 templates emit these editor-facing messages inside citations (`{{cite book}}: CS1 maint: ignored ISBN errors (link)`, seen in `Augustus` §59). The page hides them through TemplateStyles CSS (`.cs1-maint{display:none}`, `.cs1-hidden-error{display:none}`), not an inline `display:none`, so the hidden-element rule below never sees them and the class names are what select them. Whole class tokens match, alongside `mw-ext-cite-error`. `span.cs1-visible-error` is kept, since readers see it. Section reads, full reads, summaries, and the text of `wikipedia_get_references` entries all render through this rule.
- **Preview warnings are dropped (`div.preview-warning`).** `action=parse` renders a section as an edit preview, so templates emit editor-only notices that the saved page never shows. Settlement infoboxes emit several per lead: "Preview warning: Page using Template:Infobox settlement with deprecated parameter settlement_type".
- **Visible `div.chart` elements leave `[chart omitted]` where the chart stood.** `Module:Chart` positions bars and labels independently, so printing axis numbers and the legend as prose would lose their relationship. Sections, historical full text and individual table cells retain the marker. The current full read uses TextExtracts, which strips these charts upstream. The selector matches the whole `chart` class token, leaving `chart-cadre` alone. A chart inside discarded content or under inline `visibility:hidden` leaves no marker. Suppressing the marker keeps the source rows that table cursors count.
- **A formula renders once, as its TeX where the page has it and as linear text otherwise, and a display formula reads on a line of its own.** An inline formula stays in its sentence; one marked `mwe-math-element-block` or `<math display="block">` is set apart. Wikimedia editions now serve each formula as a visible `<math>` on both the parser and the full-article extract, with no `alttext`, no TeX `<annotation>`, and no fallback image, so those formulas are linearized from the MathML tree by `src/services/wikipedia/mathml.ts` (`e^(iπ) + 1 = 0`, `x = (−b ± √(b² − 4ac))/(2a)`). A page that still carries TeX (`alttext`, or a `mwe-math-fallback-image-*` image whose `alt` is the TeX, beside a hidden MathML twin) renders that TeX exactly once; both carriers are lifted before anything else runs. The `<math>` open tag is matched attribute by attribute because the TeX in `alttext` holds a literal `>` (`\varepsilon >0`), which ends a naive open-tag match mid-attribute and spills the rest of the formula into the text.

  The linearizer follows the renderer's own `<sup>`/`<sub>` convention, so a formula reads the way the same notation reads in prose. Decisions:
  - **Why linearize rather than drop.** `prepareInlineHtml` once replaced each `<math>` with its `alttext` and so rendered a TeX-less formula, leaf text included, as nothing: `Euler's identity` read "is the equality where" with the equality missing. A lossy rendering of the symbols beats an omission the caller cannot see. Linear text rather than reconstructed TeX: rebuilding TeX from presentation MathML is guesswork, and reading the formula from the page's wikitext costs a request and breaks on formulas a template builds.
  - **Scripts.** A script whose every character has a Unicode form becomes those characters (`b²`, `ε₀`, `ⁿ⁺¹`); primes, stars, and daggers read as written (`f′`); any other is marked `^x` or `_x`, parenthesized past one character (`e^(iπ)`, `ψ_n`), and a base that is not a single token or bracketed group is parenthesized. A script that holds only a same-position script on an empty base reads as that inner script (`f_{{}_{RE}}` reads `f_(RE)`). Under and over scripts read as sub and superscripts, except an accent over or under one character, which combines (`f̂`), and a brace, which renders nothing.
  - **Fractions and roots.** `a/b` with each part parenthesized unless it is one token, set apart by a space from an operand or opening bracket beside it (`1/2 (a + b)`, `ε₀ (∂𝐄)/(∂t)`); a fraction with no bar reads `a b`, a binomial `(n k)`; `√(…)` always; `mroot` reads `∛(…)` and `∜(…)` for indices 3 and 4, else `√[n](…)`.
  - **Operators.** Relations and infix operators take a space each side, a prefix sign binds to its operand (`−1`), a separator is followed by a space, and function application is a space (`cos x`) that a bracket absorbs (`sin(θ)`); `U+2061` is that space, and other invisible operators render nothing.
  - **Tables.** Cells are joined by a space and rows by `; `, except that a table that is the whole of a display formula puts each row on its own line (Maxwell's four equations).
  - **Never empty.** `mspace` is a space (nothing when its width is negative), `mphantom`, `annotation`, and `annotation-xml` render nothing, and any other element renders its children in order, so a formula with leaf text cannot render as nothing. Unbalanced markup closes where the input ends, and one pass with an explicit stack keeps the cost linear in the formula however deep it nests.
  - **Headings and footnotes inherit it.** A heading carrying a formula reads the same in `wikipedia_get_sections` and the read's `section_title`, and footnote and table-cell text goes through the same renderer.
  - **Template-rendered integral images (`{{oiint}}`, `{{oiiint}}`, `{{intorient}}`).** Because AMS-LaTeX lacks closed-surface and oriented contour integral commands, those templates emit `class="mw-file-element"` `<img>` tags whose `alt` carries the LaTeX command name. `prepareInlineHtml` maps the six commands that have a single Unicode code point directly to their glyphs (`\oiint` → `∯`, `\oiiint` → `∰`, `\ointclockwise` / `\varointclockwise` → `∲`, `\ointctrclockwise` / `\varointctrclockwise` → `∳`); the eight oriented double/triple commands have no single Unicode code point and remain dropped alongside other `mw-file-element` images.
- **Elements the page hides are dropped, judged from `display:none` in an inline style rather than a class list.** Tag stripping alone kept the text of markup MediaWiki never renders. Where the Math extension still serves images, it emits a screen-reader MathML twin behind `display:none` beside a fallback `<img>`, so every formula rendered twice — once as a column of one glyph per source line, then again as the `{\displaystyle …}` TeX from the twin's `<annotation>`; `{{calculator}}` gadgets are hidden until their script runs, so button labels and widget state landed mid-section. The general rule was chosen over enumerating gadget class names because the hiding is what the shapes have in common and new gadgets would each need an entry. Since the TeX lived only inside the twin, the formula is recovered from `img.mwe-math-fallback-image-*`'s `alt` before anything is dropped. Wikimedia editions now serve a visible MathML formula alone, with no twin and no image (see the formula rule above); the twin and image handling stays for a setup that still serves them, and a twin beside an image still renders once.
- **`<pre>` blocks become fenced code blocks that keep their line breaks and indentation**, on the full-article path too, whose HTML extract carries them. In a code sample indentation is syntax; an unindented Python listing reads as valid code and is not, which is worse than omitting it. The fence is what lets `content[]` carry the code unescaped (see [Upstream text is escaped at the render boundary](#upstream-text-is-escaped-at-the-render-boundary-not-in-the-payload)); without it, `Quicksort` §3's pseudocode reached markdown readers as `A\[hi\]` and `\<=`.
- **Superscripts and subscripts stay distinct from the digits beside them**, on every read path — the full-article and summary paths render their HTML through this renderer for exactly this (see [Content format](#content-format-plain-text-throughout)). Flattened, `6.02214076×10²³` read as `6.02214076×1023`. A script whose every character has a Unicode form in general-purpose fonts (digits, `+ − = ( )`, and superscript `n`/`i`) becomes those characters — `10²³`, `mol⁻¹`, `H₂O` — which read correctly raw, rendered, and to a model. Anything else is marked the way plain-text math writes it: `^` or `_`, parenthesized past one character (`e^x`, `19^(th)`, `N_A`). A bracketed or letterless superscript (`[citation needed]`, `†`, the `ⓘ` pronunciation link) is a marker, not an exponent, and keeps its text as written. A nested script renders from the inside out, so `e<sup>−t<sup>2</sup></sup>` reads `e^(−t²)` rather than `e^(−t2)`. `sup.reference` footnote markers are still dropped whole before this rule runs.

  **A script inside an `<abbr>` keeps its text joined**, the way its edition writes it in plain text. French Wikipedia wraps its ordinals and abbreviations in `<abbr>` (`{{s|XIX}}`, `{{1er}}`, `{{Mme}}`, `{{n°}}`), and marked they read `XIX^e`, `1^(er)`, `M^(me)` — noise, and in headings too. On a random draw of 150 articles across English, French, Italian, Spanish, and German plus 27 math-, science-, and table-heavy ones, those were 490 of the 662 marks the renderer wrote; with the rule, 176 marks remain, 4 of them French ordinals written without `<abbr>`, and every English mark is an exponent or an index (`e^x`, `N_A`, `t_(1/2)`). Of the 554 letter-only French superscripts in the draw, 550 sat inside `<abbr>`. The alternative rules were rejected on the same draw: joining a letter-only superscript after a digit or a Roman numeral also joins `O(2<sup>K</sup>)` and the vector space `C<sup>k</sup>`, and joining one after a letter joins `e<sup>x</sup>` — exponents a reader could no longer tell from a product.

Blocks the prose passes must not touch — a fenced sample, a rendered table, a rendered list — are parked behind a `U+FFFF`-delimited index and restored after whitespace normalization. Entity decoding refuses to produce `U+FFFF` from a numeric reference, so article text cannot rebuild a placeholder and pull a parked block into a sentence.

### The lead section is index 0, listed and named

`action=parse&prop=text&section=0` renders the lead — the text above the first heading — like any other section, so the lead is read through the same path as everything else rather than through a second mechanism. Three consequences are deliberate:

- **`wikipedia_get_sections` lists it** as `{ index: 0, number: "0", title: "Introduction", level: 1 }`, ahead of the upstream table of contents, which starts at the first heading. Without the row, the section agents most often want is the one section the table of contents never names, and the two tools disagree about whether index 0 exists. The entry is added in the handler rather than the service so `no_sections` keeps meaning "no headed sections" — upstream's own table of contents is what that judges.
- **The lead's `section_title` is fixed to `Introduction`**, the label `splitArticleIntoSections` already prints in the overflow outline. The positional `Section 0` fallback named something no other surface reports, and a template-emitted heading inside a lead must not rename it either.
- **The overflow notice names `section_index 0`**, so an agent holding only the outline can reach the `Introduction` entry it lists.

Bounds on `section_index` (`int`, `≥ 0`) live on the Zod field rather than in the handler: they advertise themselves in `inputSchema`, and a schema rejection and a handler `ctx.fail` cannot both own the same bound — the schema wins, leaving the contract entry unreachable while still reading as covered. `invalid_section` stays for the out-of-range index only upstream can judge.

### Title validation at the handler edge, covering MediaWiki's whole page-name rule

A title MediaWiki cannot name a page with is refused before any network call, by a shared `isInvalidTitle` guard alongside `isBlankTitle`, on all five title-taking tools. The upstream shapes disagree — `invalid: true` on `action=query`, `invalidtitle` on `action=parse`, 403 or 500 on REST — and `|` produces no error at all, because it separates titles in the `titles` parameter and silently returns a different article. One pre-fetch check normalizes all four.

Three decisions inside it:

- **Coverage is the whole rule, not the characters that motivated it.** `%XX`, three or more tildes, and relative paths are `invalid: true` upstream exactly as `A<B` is; excluding them would leave the same wrong answer in place for `A%41B` and `./Cat`. A bare `%`, `~~`, `_`, `+`, and a leading `:` all name real pages and are admitted.
- **`#` is admitted.** MediaWiki strips the fragment before resolving, so `Python (programming language)#History` resolves on every read path; rejecting it would be a regression. Nothing strips it server-side — passing it through is what already works.
- **The constraint is not on the Zod `title` field.** A regex admitting `#`, a bare `%`, `_`, `+`, and a leading `:` while rejecting `%XX`, `~~~`, and relative paths is unreadable, and a schema rejection carries no `data.reason` and no recovery hint — so the contract entry that would document it could never fire. A declared `invalid_title` reason (ValidationError) on all five tools carries both, and `.describe()` states the rule so it is still visible before the call. `invalid_title` rather than the existing `not_found` because the two need different recoveries: a search for the right title, versus the title being unnameable at all.

The service also recognizes the shapes for callers that reach it directly: an `invalid: true` page entry in `getArticleFull`/`getLanguages` (the entry carries no `missing` key, so a `missing !== undefined` test read it as an existing, empty article) and the `invalidtitle` code on both parse paths.

**A title that names no page is refused as `invalid_title` on every read tool, keyed on upstream's own signals rather than a prefix list.** A syntactically valid title can still name nothing: `Special:` and `Media:` titles in any edition's spelling (`Spezial:`, `特別:`, lowercase `special:`), a special page or file that does not exist, an interwiki link (`wikt:cat`, `fr:Chat`), and an `invalid` entry such as `Talk:`. Namespace names are localized, so a prefix test would miss every edition but the one it was written for; the signals are `action=parse`'s `pagecannotexist` code and, on `action=query`, a page entry with `special: true` or `invalid: true` and a `query.interwiki` entry (an interwiki title arrives with no page entry at all). Each refusal carries its own detail: a Special:/Media: title names no page and a file's description page is in `File:`, on every path; on the `action=query` paths (full read, languages, summary) an interwiki title links to another wiki, so pass the title without the prefix and the edition's code as `language`, while the parse paths refuse it through `invalidtitle` with the API's own `info`.

`wikipedia_get_summary` is the one tool whose primary request does not carry these signals, since REST answers a Special: title with 404, a Media: title with a 500 and an interwiki title with a 504, none of which says why. For a title containing `:` it therefore makes one `action=query&titles=<title>` check before REST: no `redirects` (REST follows those itself), a `missing` entry left to REST to report, one 5 s attempt with no retries. A failed check falls through to REST as before and a caller cancellation propagates; a title without `:` makes no extra request.

### Search: refusals are failures, and the window is disclosed

`WikipediaService.search` reads the `error` envelope before the payload, so an upstream refusal fails the call instead of returning `totalCount: 0` in a success envelope. The four sibling Action API call sites (`getArticleFull`, `getLanguages`, `searchNearby`, `fetchEditionIndex`) read it the same way — the envelope is what those endpoints return, and leaving them unreconciled means the next input shape that slips past a handler guard reproduces the bug on a different tool.

A successful search can carry `warnings.search.warnings` when CirrusSearch ignored an operator or applied only part of it. Include the whole string in the notice, preserving line breaks and order. The hits and totals still describe the query Wikipedia ran. Warnings from unrelated modules stay out.

- **An empty `query` and an `offset` at or past the window are refused at the handler edge**, with declared `empty_query` and `offset_too_large` reasons, before the fetch that would be refused anyway. A whitespace-only query is not in that class: `srsearch=%20` is a legitimate search that matches nothing, and rejecting it would be a regression. `offset_too_large`'s recovery says to narrow the query, not to page back — paging back is what the old end-of-results notice wrongly advised, and no offset reaches past the window.
- **A page ending at the window discloses it** through `ctx.enrich.truncated({ shown, cap: 10000 })` plus a notice naming the matches no offset reaches. The condition is `offset + shown >= 10000` with `totalCount` still higher; below the window nothing changes, so an ordinary page and a genuine last page are untouched. `truncated` and `cap` are optional enrichment fields, absent unless the window cut the page.
- **Positive integer limits are clamped with disclosure.** Search and nearby both apply 500; only over-cap calls gain `requestedLimit`, `appliedLimit`, and a clamp notice composed with other guidance. This avoids an extra retry while keeping the effective page size visible. 500 is the `srlimit` ceiling `action=paraminfo` reports for an anonymous caller. Nearby's `radius_meters` clamps the same way, to the 10,000 m geosearch maximum: `requestedRadiusMeters` appears beside `radiusMetersUsed` only on a clamped call, and the notice says to search from adjacent points to cover a wider area. All of a call's notice segments compose into one notice.
- **The spelling suggestion is surfaced, never applied.** `srinfo` already requests CirrusSearch's `suggestion` on every page, so it rides as optional enrichment whenever upstream sends one, and a zero-hit first page names it in the notice. Re-running with it server-side was rejected: it swaps the caller's query without asking, and the suggestion is sometimes partial.

### Search and nearby results carry a description and a Wikidata QID

A bare title list forced a `wikipedia_get_summary` call per result to tell same-named articles apart; each result now carries the short `description` and `wikibase_item`, the field names `wikipedia_get_summary` already uses. Both are absent when upstream has none — including an explicitly-empty short description, which the API returns as `""`.

- **Search uses a best-effort `pageids=` follow-up.** `list=search` cannot return page props, and `generator=search` drops `snippet` and `wordcount`. Running `list=search` and `generator=search` together in one request was measured and rejected: CirrusSearch runs the query twice, costing about what the follow-up does, and the two runs can rank different page sets, leaving some results bare (at 50 results, `python` and `river delta` each differ by a page). The follow-up looks the page up in chunks of 50 `pageids`, the most an anonymous caller may send (`action=paraminfo` reports 500 only with `apihighlimits`), so a 500-result page is ten lookups beside the search request. Chunks queue on a module-level pacer that holds at most 4 in flight across every call the process serves, because one hosted process answers many callers against an anonymous API; the whole lookup phase, queue time included, shares one 5 s budget and no chunk retries. Results are merged by pageid so the search ranking survives, and the lookup is skipped on an empty page. A failed chunk costs only its own results, which carry neither field; the notice then reads "Descriptions and Wikidata QIDs could not be loaded for N of M results on this page, so those results carry neither", pointing to `wikipedia_get_summary` or a re-run. The search itself never fails for it, and a caller cancellation during the lookup propagates like any other.
- **Nearby runs the same geosearch as a generator in the same request.** `list=geosearch` stays the source of the result set, its order, coordinates, and distances; `generator=geosearch` with identical parameters adds each page's props, merged by pageid. The generator alone was measured as the one-query alternative and rejected: it answers in pageid order, its `coordinates` prop rounds to eight decimals and needs `colimit=max` to report distances past the tenth page, and re-sorting by distance reorders equal-distance ties — near the Eiffel Tower at `limit: 10`, three articles tie at 365.7 m on the cap boundary, and the re-sorted generator keeps a different one than the list does. The price is the geosearch running twice upstream: ≈150 ms more at `limit: 10`, ≈300 ms more at 500.
- **Coordinates come from the article's own GeoData tag**, not Wikidata's P625, and the tool description says so. The description is what exposes a wrong tag: `Palazzo Bernardo Nani`, a Venice palace, appears 161 m from the Eiffel Tower.

At `limit: 500` — the ceiling — nearby's truncation notice drops the "raise limit" advice and points only to narrower sweeps; `truncated` is still `true` on a full page there, because no probe past the cap is possible. Likewise an empty result at the 10,000 m radius ceiling drops "increase radius_meters" and names another search point or the local-language edition, whose geotag coverage is often denser.

### Redirect targets and verified outline indices

Article, section-list, summary, and references reads expose `redirected_from` for aliases and `redirect_section` for fragment targets. The last fragment in the redirect chain is matched against TOC anchors after space/underscore normalization; an unmatched fragment remains unchanged. Section lists expose `redirect_section_index` only for a unique anchor with a numeric upstream index. Full reads remain full, and explicit section indices always win, including 0.

Overflow outlines preserve the existing byte budget, section bodies and size ordering. The lead has index 0; other entries gain indices only when their normalized headings uniquely match numeric TOC rows. TOC titles, redirect heading labels and outline matching share the article renderer’s inline script/formula normalization, so `CO<sub>2</sub>` matches `CO₂` without relaxing uniqueness or numeric-index checks. Duplicate, absent or template headings stay unindexed. Full-read fragment guidance and overflow indexing share one optional TOC request with a 5-second timeout and no retries; failure is disclosed and cancellation propagates. Ordinary below-budget and explicit-section reads add no TOC request. This keeps guidance useful without making an optional lookup a prerequisite for reading an article. That lookup (`getArticleToc`) degrades on every upstream failure, whatever the status (400, 410, 422 included), a timeout, a non-JSON body, JSON `null`, an error envelope (`invalidtitle` included), or a body of another shape (one malformed section entry degrades the whole lookup); the read then succeeds with a notice that section indices could not be verified and points to `wikipedia_get_sections`. Only caller cancellation and this server's own defects propagate.

The summary uses the same lookup. REST follows redirects without reporting the alias, so a summary asks `getArticleToc` for the redirect chain only when the REST title differs from the normalized input (fragment dropped, NFC, `_` and whitespace runs folded, trimmed, first letter as written or uppercased as a single code point), since a title that comes back unchanged cannot have been a redirect. A section target adds a notice naming `section_index: N`, or pointing to `wikipedia_get_sections` when no unique anchor matches; a failed lookup returns the summary without `redirected_from` and a notice that the redirect could not be checked. The 5 s budget includes any title conversion, with no retries on failure. The extract still covers the whole article.

### Disambiguation handling

The REST API summary endpoint returns `"type": "disambiguation"` for disambiguation pages alongside a short extract like "Python may refer to:". Preserve the upstream type in the string `page_type` field: `standard` (an article, including one whose lead yields no extract), `disambiguation`, `mainpage` (the edition's Main Page), and `no-extract` (outside the article namespace, or non-wikitext content). When the agent gets `page_type: "disambiguation"`, it should call `wikipedia_search_articles` with a more specific query.

`wikipedia_get_sections` and historical full article reads get the `disambiguation` property in the whole-page parse. Current full reads get it through `pageprops` in the existing query. The flag also appears on overflow outlines. The property can be an empty string, so its presence is what counts.

A section parse can miss the template that supplies the property. Each section or table page gets a separate best-effort lookup alongside the parse (5 s, one attempt). Current reads query `pageprops`. An explicit revision or a continuation uses a whole-page parse at that `oldid` and checks the returned `revid`. If the check fails, the read succeeds without a flag. The notice points to `wikipedia_get_summary` for a current read or `wikipedia_get_sections` with the same `revision_id` for a pinned read. Caller cancellation propagates.

### Language as a per-call parameter

Multi-language support is one parameter (`language`, default `"en"` when omitted or exactly `""`) on every tool. By default this constructs the correct base URL for each call (e.g., `https://fr.wikipedia.org/...`), so one instance serves every edition and cross-language workflows run in a single session. A single global base URL is available as an opt-in (`WIKIPEDIA_BASE_URL`) for deployments that must pin all traffic to one host — a private mirror or an alternate MediaWiki instance — at the cost of per-call language selection; it is deliberately not the default.

The sitematrix no longer lists three legacy codes that the interwiki map still routes, and `wikipedia_get_languages` hands one back (`nb` is the code langlinks reports for the Norwegian edition), so `nb` → `no`, `be-x-old` → `be-tarask`, and `egl` → `eml` are accepted as `language` on all nine tools and match their editions in `editions`. `zh-cn` and `zh-tw` are rejected as `language`: they name script variants of one edition, not editions. On the four tools that take `variant`, the `invalid_language` message for a code listed as a variant of its first subtag's edition names the call that reads it, `language: "zh"` with `variant: "zh-cn"`; the other tools keep the plain message, and so does any code the edition does not list (or when that list cannot be read).

### Script variants: a separate `variant` input

Title resolution is independent of the requested output script. Queries with `titles` ask MediaWiki to convert alternate spellings. A parse by `page` has no equivalent option. On `missingtitle` outside the non-converting English Wikipedia origin, look up a conversion once and retry only when MediaWiki reports a converted title. Use the converted alias before following redirects so the parse can still report the redirect. Conversion alone leaves `redirected_from` absent. A parse pinned by `oldid` never retries by title.

Editions with a language converter (zh, sr, uz, and others) store mixed-script text and convert it for each reader, and every read path otherwise returns the stored source, so Chinese text switches between Simplified and Traditional mid-sentence. `wikipedia_get_summary`, `wikipedia_get_article`, `wikipedia_get_sections`, and `wikipedia_get_references` take an optional `variant` that selects the script (`zh-hans`, `zh-hant`, `zh-cn`, `zh-tw`, `sr-ec`, `sr-el`, `uz-cyrl`, …). Decisions:
- **A separate input, not variant codes as `language`.** Accepting `"language": "zh-cn"` needs no new input but conflates editions with variants: `zh-yue` is an edition, `zh-hk` a variant of `zh`, and an enum of variant codes cannot say which edition accepts which.
- **Validated against the edition's own list before any read.** Upstream accepts an unknown variant, or any variant on a non-converting edition, with no warning and no conversion, so an unchecked code would read as applied. The code is matched case-insensitively against `meta=siteinfo&siprop=general` `variants` (zh 9, including bare `zh`, which is no conversion; sr 3; uz 3; en none) and sent and echoed in the list's spelling (`zh-CN` → `zh-cn`). A code outside the list fails `invalid_variant` naming the edition's codes, or saying it has none; an omitted `variant` and `""` alike are no variant and cost no request, while a whitespace-only string is a code and fails. The handler runs its checks in this order: language gates, title gates, variant check (a lookup only when a variant is passed and its edition's list is not cached), read.
- **Conversion changes text only.** `title` (the stored title, so it keeps chaining into other calls), `url`, `revision_id`, `pageid`, section indices, anchors, categories, and footnote ids stay as stored. `wikipedia_search_articles`, `wikipedia_search_nearby`, and `wikipedia_get_languages` take no `variant`: search does not convert titles or snippets under it, and the other two return stored titles that chain into other calls.
- **Cursors carry no variant.** Conversion leaves row and footnote offsets unchanged, so each table or references page converts by its own call's `variant`, and a cursor minted with or without one redeems either way.
- **The output echoes `variant`** only when one was applied, and `format()` writes a `**Variant:** <code>` line.
- **One shared module owns the four tools' handling** (`src/mcp-server/tools/utils/script-variant.ts`): the input and output fields, the pre-read check behind `invalid_variant`, and the `invalid_language` wording for a variant code, so the four contracts cannot drift.

### Relationship to wikidata-mcp-server

Wikipedia provides prose; Wikidata provides structured facts. The `wikibase_item` field in `wikipedia_get_summary`, and on each `wikipedia_search_articles` and `wikipedia_search_nearby` result, returns the Wikidata QID (e.g., `Q28865` for Python). This is the bridge — an agent can look up the summary for prose context, then use the QID to query `wikidata-mcp-server` for structured properties without a separate title-to-QID lookup.

### What was cut

- **`wikipedia_get_links`** — outgoing links from an article were in the idea doc. Deferred. The use case ("how are X and Y related?") is better served by `wikipedia_get_article` with section targeting (read the "See also" or related sections) or by Wikidata SPARQL. A raw link dump (Wikipedia articles have hundreds of outgoing links) has poor signal-to-noise for agent use.
- **Media metadata** — `wikipedia_get_media` deferred. No clear agent workflow beyond aesthetic use cases.
- **`wikipedia_random`** — see above.

---

## API Reference

### REST API (`/api/rest_v1/`)

Base: `https://{lang}.wikipedia.org/api/rest_v1/`

| Endpoint | Used by |
|:---------|:--------|
| `GET /page/summary/{title}` | `wikipedia_get_summary` (with `Accept-Language: <variant>` when a variant is passed) |

Response shape (summary):
```json
{
  "type": "standard | disambiguation | mainpage | no-extract",
  "title": "Python (programming language)",
  "pageid": 23862,
  "wikibase_item": "Q28865",
  "description": "General-purpose programming language",
  "extract": "Python is a high-level...",
  "extract_html": "<p><b>Python</b> is a high-level...</p>",
  "thumbnail": { "source": "https://...", "width": 330, "height": 330 }
}
```

Error shape: `{ "status": 404, "type": "Internal error" }` — HTTP 404 for missing pages.

### Wikimedia Analytics Pageviews REST API

Base: `https://wikimedia.org/api/rest_v1/metrics/pageviews/per-article`

| Endpoint | Used by |
|:---------|:--------|
| `GET /{project}/{access}/{agent}/{article}/{granularity}/{start}/{end}` | `wikipedia_get_pageviews` (after Action API redirect resolution to the canonical title; HTTP 404 on an existing article maps to `items: []`, `total: 0`, and a notice) |

### Action API (`/w/api.php`)

Base: `https://{lang}.wikipedia.org/w/api.php`

Requests use `format=json`. Queries with `titles` include `converttitles=true`.

| Action + params | Used by |
|:----------------|:--------|
| `action=query&list=search&srsearch={q}&srsort={sort}&srlimit={n}&sroffset={o}&srprop=snippet\|wordcount` | `wikipedia_search_articles` |
| `action=query&pageids={id\|…}&prop=description\|pageprops&ppprop=wikibase_item` | `wikipedia_search_articles` (best-effort description + QID follow-up, 50 ids per request) |
| `action=query&titles={t}&converttitles=true&prop=extracts&exintro=true&redirects=true&variant={code}` | `wikipedia_get_summary` (parallel read when `variant` is set, converting `extract` on every edition with a language converter) |
| `action=query&titles={t}&converttitles=true&prop=extracts\|info\|revisions\|pageprops&inprop=url&rvprop=ids\|timestamp&ppprop=disambiguation&redirects=true` (`&variant={code}` when passed) | `wikipedia_get_article` (current full), and the heading fallback of `wikipedia_get_sections` |
| `action=parse&oldid={revisionId}&prop=text\|revid\|tocdata\|properties&disableeditsection=true&disabletoc=true&disablelimitreport=true` (`&variant={code}` when passed) | `wikipedia_get_article` (historical full read — `prop=extracts` ignores `revids`) |
| `action=query&titles={t}&converttitles=true&prop=pageprops&ppprop=disambiguation&redirects=true` | `wikipedia_get_article` (unpinned section and table reads, best-effort disambiguation check) |
| `action=parse&oldid={revisionId}&prop=properties\|revid` | `wikipedia_get_article` (best-effort disambiguation check for pinned sections and table pages) |
| `action=query&titles={t}&converttitles=true` (no `redirects`) | `wikipedia_get_summary` (best-effort title check for `:`) and conversion lookup after a missing page parse |
| `action=query&titles={t}&converttitles=true&redirects=true` | `wikipedia_get_pageviews` (title validation and redirect resolution to canonical title before querying Wikimedia Analytics) |
| `action=query&titles={t}&converttitles=true&prop=revisions\|info&inprop=url&rvprop=ids\|timestamp\|user\|comment\|size\|flags&rvdir={dir}&rvlimit={n}&redirects=true` (`&rvstart=`, `&rvend=`, `&rvcontinue=`) | `wikipedia_get_revisions` |
| `action=query&titles={t}&converttitles=true&prop=info&inprop=url&redirects=true` | `wikipedia_get_revisions` when the requested interval contains no whole second |
| `action=query&meta=siteinfo&siprop=general` | Per-edition script variant list behind `invalid_variant` and the `invalid_language` hint for a variant code, read only when a variant is passed or `language` holds a code such as `zh-cn`; cached 24 h |
| `action=parse&page={t}&prop=tocdata\|categories\|properties\|revid&redirects=true` (`oldid={revisionId}` in place of `page` and `redirects` for historical reads; `&variant={code}` when passed) | `wikipedia_get_sections` |
| `action=parse&page={t}&prop=tocdata&redirects=true` (`&variant={code}` when passed) | Shared best-effort lookup (`getArticleToc`) for full-read redirect guidance and overflow indices, and for the summary's redirect check |
| `action=parse&page={t}&prop=text\|revid&section={index}&redirects=true` (`oldid={revisionId}` in place of `page` and `redirects` for historical reads and table continuations; `&variant={code}` when passed) | `wikipedia_get_article` (section and table reads) |
| `action=parse&page={t}&prop=text\|revid&redirects=true&disableeditsection=true&disabletoc=true&disablelimitreport=true` (no `section`; `oldid={revisionId}` in place of `page` and `redirects` for historical reads and continuations; `&variant={code}` when passed) | `wikipedia_get_references` |
| `action=query&titles={t}&converttitles=true&prop=langlinks&lllimit=500` | `wikipedia_get_languages` |
| `action=query&list=geosearch&gscoord={lat}\|{lon}&gsradius={r}&gslimit={n}&generator=geosearch&ggscoord={lat}\|{lon}&ggsradius={r}&ggslimit={n}&prop=description\|pageprops&ppprop=wikibase_item` | `wikipedia_search_nearby` |

Pagination: Action API uses `continue` objects in the response. Tools that paginate internally (langlinks) should set `lllimit=500` to minimize round-trips. Geosearch results are bounded by the `limit` parameter alone — the module has no `offset` or `continue`. Search pages with `sroffset`, bounded by CirrusSearch's 10,000-result window: `sroffset >= 10000` is refused outright, and a page crossing the window is cut at the 10,000th result rather than refused, so the window's edge is shaped exactly like the end of the result set and has to be disclosed from `totalCount` against the offset reached.

Errors: the Action API returns its refusals as a top-level `error` object inside an **HTTP 200** body, so status-code mapping never sees them. Every raw response type declares `error` and every call site reads it before the payload; skipping that check renders an upstream refusal as an empty success. The transient codes are the exception: `apiGet` classifies them once, inside the retry, before any call site sees the body (see Rate limits and resilience).

Snippet HTML: Search snippets include `<span class="searchmatch">` markup. Strip to plain text before returning. This is reflected in `wikipedia_search_articles`'s output design — snippets are always plain text in the tool response.

### Rate limits and resilience

No enforced rate limits, but:
- Every request runs under `withRetry`: a 429, a 5xx, a timeout, or a 2xx body that is not a JSON object (an HTML error page, XML, truncated JSON, plain text, an empty body, a bare `null`) is retried with exponential backoff (1 s base, ±25% jitter, 3 retries — 4 attempts). Such a body that outlasts the ladder fails as ServiceUnavailable with one fixed message, "Wikipedia <API> returned a response that is not a JSON object — likely rate-limited or under maintenance", plus the attempt count; no fragment of the body reaches the caller. A `Retry-After` of 30 s or less is waited out instead of the backoff; a longer one fails the call at once
- Transient Action API refusals arrive as an HTTP 200 `error` envelope, not a 429 or 503: `ratelimited`, `readonly`, and CirrusSearch's full-pool-counter refusals `cirrussearch-too-busy-error` and `cirrussearch-regex-too-busy-error`. `apiGet` throws these inside the retry, with `Retry-After` taken from the 200 response when present, so every Action API call site gets the backoff a 503 gets. Every other code is returned to its call site on the first response and mapped there — the contract codes (`missingtitle`, `invalidtitle`, `nosuchsection`, `cirrussearch-offset-too-large`) and any code not known to clear on retry, `cirrussearch-backend-error` included, since it also covers backend failures. An exhausted ladder surfaces the envelope's message with `(failed after 4 attempts)` appended
- Each request's whole ladder is bounded at 30 s (`deadlineMs`), each attempt's timeout shrinking to the time left. Unbounded, four 15 s attempts ran to ≈67 s and three honored 30 s `Retry-After` waits to 90 s — past a client's usual 60 s request timeout, which would report a transport timeout instead of this server's error. The backoff alone adds at most ≈8.75 s. An expired budget fails with `Timeout` and `data.reason: 'retry_deadline_exceeded'`; an honored `Retry-After` that would outlast it fails at once with the envelope's error and `data.retryAfter`
- A caller's cancellation ends a backoff as well as a request in flight
- The search description lookup, the article TOC verification (which also serves the summary's redirect check), the disambiguation page-property lookup, and the summary's `:` title check each have a 5 s budget without retries on upstream failures. The TOC budget includes any title conversion. All propagate caller cancellation; only cancellation and this server's own failures propagate from the TOC verification, since every upstream failure degrades it. The sitematrix fetch behind the edition registry retries once, with a 10 s per-attempt timeout, and never runs on a caller's signal: concurrent callers share one build, so one caller's cancellation neither aborts it nor sends the registry into its back-off for everyone else
- The script variant list behind `invalid_variant` is read only when a caller passes a variant, or a code such as `zh-cn` as `language`, from the edition's own host (the configured host under `WIKIPEDIA_BASE_URL`). It is memoized per process and persisted through storage, both keyed by the edition's base URL, so the codes of one edition and every language under an override share one entry, trusted for 24 h from the fetch. Concurrent callers share one lookup, which runs on its own deadline and never on a caller's signal, so one caller's cancellation rejects that caller alone. The whole lookup, retry included, is held to 6 s (two 3 s attempts), because the read it gates still has to finish inside a client's usual 60 s request timeout after a cold edition-index build, whose two 10 s sitematrix attempts and backoff take about 21 s. The `invalid_language` message for a variant code passed as `language` waits at most 1 s on a list nothing has cached, then gives the plain message; the lookup keeps running and caches the list for the next caller. Under `WIKIPEDIA_BASE_URL`, both `invalid_variant` and unreadable-variant-list (`ServiceUnavailable`) errors name `the configured Wikipedia host`, whose list was checked, rather than the `language` edition. The lookup never degrades, unlike the edition index: upstream answers an unknown code with the stored text, so an unchecked code would read as applied. A failure with nothing cached fails the call as ServiceUnavailable and caches nothing, with no back-off, and the next call asks again
- User-Agent is required — requests without it are deprioritized

---

## Tool Detail

### `wikipedia_search_articles`

**Description:** Full-text search across Wikipedia articles. Returns ranked results with plain-text titles, short descriptions, Wikidata QIDs, snippets (search match highlighted terms stripped to plain text), and page IDs, plus Wikipedia's spelling suggestion when it has one. Use when the exact article title is unknown or to discover multiple articles on a topic. The `pageid` values in results can be used to resolve article titles for subsequent calls.

**Input:**
- `query: string` — search query; an empty string is refused before the fetch (whitespace is a legitimate search upstream and is not)
- `limit?: number` — positive integer results per page (default 10); values above 500 are clamped with `requestedLimit`, `appliedLimit`, and a notice
- `sort?: string` — `relevance` (default), `last_edit_desc`, `create_timestamp_desc`, `incoming_links_desc`, or `title_natural_asc`; forwarded as `srsort` and echoed in enrichment. Keep query and sort when paging. CirrusSearch query operators include `incategory:"1648 treaties"` (the `query` description names `wikipedia_get_sections` as the source of category names), `morelike:Peace of Westphalia`, `intitle:Python`, `hastemplate:Infobox`, and `insource:Python`, subject to installation support
- `offset?: number` — result offset (default 0); at or past the 10,000-result search window the call is refused, since nothing past it is retrievable
- `language?: string` — Wikipedia language edition code (default `"en"`); constructs the correct base URL per call

**Output:** Array of results, each with `title`, `pageid`, `snippet` (plain text, `<span class="searchmatch">` tags stripped), `wordcount`, and — when the article has them — `description` and `wikibase_item`. Enrichment carries `effectiveQuery`, `totalCount`, `offset`, `shown`, `nextOffset` while more results remain, `suggestion` whenever upstream has a spelling correction, and — on a page that ends at the search window — `truncated`, `cap`, and a notice naming the matches no offset reaches. The notice is one string built from every applicable segment: the zero-hit first page (naming the suggestion), the end of results past offset 0, the window cut, a clamped `limit`, a failed description lookup and any CirrusSearch warnings. Its text embeds the query and the suggestion, so `content[]` renders it block-quoted and escaped while `structuredContent.notice` stays raw.

**Errors:**
- `empty_query` (ValidationError) — the query is an empty string, which Wikipedia reads as a missing parameter. Recovery: supply search terms.
- `invalid_query` (ValidationError) — CirrusSearch returns `cirrussearch-regex-syntax-error` or `cirrussearch-regex-too-complex-error`, preserved as `upstreamCode`. Recovery: correct or simplify the regex, or remove the `insource:/…/` or `intitle:/…/` operator. These refusals are not retried; the transient `cirrussearch-regex-too-busy-error` remains retryable.
- `offset_too_large` (ValidationError) — the offset is at or past the 10,000-result search window. Recovery: narrow the query rather than paging further.
- `invalid_language` (ValidationError) — unrecognized language code. Recovery: use a valid BCP 47 language code (e.g., `"fr"`, `"de"`, `"ja"`).

A search that matches nothing is a successful empty result with a notice, not an error.

**Annotations:** `readOnlyHint: true`, `openWorldHint: true`

---

### `wikipedia_get_summary`

**Description:** Fetch a Wikipedia page's REST summary, rendered from `extract_html` when available. The extract is a fragment of the lead; `wikipedia_get_article` with `section_index: 0` reads the whole lead. An existing page without an extract succeeds with metadata and an empty `extract`, plus guidance to open its canonical URL or try a lead read. Namespace pages may contain documentation rather than article prose. Empty descriptions are absent. Disambiguation pages retain `page_type: "disambiguation"`, prompting a more specific search. Redirects are followed and reported in `redirected_from`, and in `redirect_section` when the alias points into a section; the extract still covers the whole article. The REST extract arrives with formulas already removed upstream, so a formula in the lead is read through `wikipedia_get_article` with `section_index: 0`.

**Input:**
- `title: string` — article title (URL-decoded; e.g., `"Python (programming language)"`); a trailing `#fragment` is accepted, and a title that names no page is refused (`Special:` and `Media:` titles, interwiki links such as `wikt:cat`, and titles MediaWiki cannot name a page with)
- `language?: string` — language edition code (default `"en"`)
- `variant?: string` — script variant to convert to (e.g. `zh-cn`, `sr-el`), matched case-insensitively against the edition's own list; `""` means omitted. Sent to the REST summary service (`Accept-Language`) alongside a parallel Action API `prop=extracts&exintro=true&variant=…` read, so `extract` converts on every edition with a language converter while `description` converts only where Wikidata carries a variant-specific entry (such as `zh`; see Known Limitations); `title`, `url`, `revision_id`, and the other identifiers stay as stored

**Output:** `{ title, redirected_from?, redirect_section?, page_type, pageid, wikibase_item, description, extract, thumbnail_url, latitude?, longitude?, url?, revision_id?, revision_url?, last_modified?, variant? }`. `variant` echoes the variant requested, spelled as the edition lists it, and is absent when none was. `page_type` is `standard`, `disambiguation`, `mainpage`, or `no-extract`. `redirect_section` is the section's heading when the table of contents confirms it, otherwise the alias's raw fragment; a notice gives the `section_index` to read once it is confirmed. `wikibase_item` is the Wikidata QID (e.g., `Q28865`) for cross-referencing. Coordinates are present only for a geotagged article and pass directly to `wikipedia_search_nearby`. `url` identifies the current page. `revision_url` links to the REST summary’s `revision_id` and `last_modified` gives its timestamp. A converted `extract` comes from a separate Action API request, so caches can reflect different edits. Enrichment carries a `notice` when the page has no extract, when the title redirects into a section, or when the redirect could not be checked.

**Errors:**
- `not_found` (NotFound) — no article exists for the title. Recovery: use `wikipedia_search_articles` to find the correct title.
- `invalid_title` (ValidationError) — the title can name no page: it contains characters MediaWiki forbids in a page name, is a `Special:` or `Media:` title in any edition's spelling, or is an interwiki link such as `wikt:cat`. Recovery: use `wikipedia_search_articles` to find the exact title.
- `invalid_language` (ValidationError) — unrecognized language code; a code that is a script variant of an edition (`zh-cn`) names `language: "zh"` with `variant: "zh-cn"`.
- `invalid_variant` (ValidationError) — the variant is not one the edition converts to, or the edition has no script variants. Raised before any read request; the message lists the edition's codes, or says it has none. Recovery: pass a listed variant, or omit `variant`.

**Annotations:** `readOnlyHint: true`, `openWorldHint: true`

---

### `wikipedia_get_article`

**Description:** Fetch article content as clean plain text. Two code paths depending on whether `section_index` is provided. Without `section_index`: returns the full article via `action=query&prop=extracts|info|revisions|pageprops`, the HTML extract rendered to plain text — 40–100KB for major articles, with `== Section == ` markers preserved for structure. With `section_index` (from `wikipedia_get_sections`): returns that section and its subsections via `action=parse&prop=text|revid`, with the parser's HTML rendered to plain text. Prefer section targeting when the full article exceeds what is needed.

**Input:**
- `title: string` — article title; a trailing `#fragment` is accepted, and a title that names no page (`Special:` and `Media:` titles, interwiki links, characters MediaWiki forbids) is refused as `invalid_title`
- `section_index?: integer ≥ 0` — section index from `wikipedia_get_sections`; `0` reads the lead. Omit for the full article. A negative or fractional value is a schema rejection, so it never reaches upstream.
- `table_index?: integer ≥ 1` — outer data-table ordinal; requires `section_index`. Returns only the selected table.
- `cursor?: string` — previous `next_cursor`, with unchanged title, language, section and table. Carries no variant: pass `variant` on every page that should convert. Empty means omitted.
- `limit?: integer ≥ 1` — rows per page of a table read, counted from `row_offset` with the header row as row 0; requires `table_index` (without it the call fails `invalid_table` before any fetch). Default 25; a value above 500 is clamped to 500 with a notice naming both values.
- `revision_id?: integer | string` — optional positive safe integer (or decimal string) from `wikipedia_get_revisions` or a prior read. Historical full articles, sections and tables use `action=parse&oldid={id}`, omit `last_modified` and omit `url` under `WIKIPEDIA_BASE_URL`. A fresh historical read checks that the revision belongs to `title`. On a continuation the ID must match the cursor, which keeps the original redirect context without resolving the alias again.
- `language?: string` — language edition code (default `"en"`)
- `variant?: string` — script variant to convert to (e.g. `zh-cn`, `sr-el`), matched case-insensitively against the edition's own list; `""` means omitted. Converts the text, outline headings with their verified `section_index` (the table-of-contents lookup behind them uses the same variant), table pages, `section_title`, and a full read's `redirect_section` when the table of contents confirms it (a section read reports the alias's fragment as stored); `title`, `url`, `revision_id`, `pageid`, and section indices stay as stored

Selected-table reads additionally return `table_index`, `table_count`, `table_rows`, `row_offset`, `rows_returned`, and `table_continued`; `next_cursor` is present only while rows remain. `rows_returned` counts the rows the page spent against `limit`, not the header row a later wikitable page repeats. The revision is reported by the existing `revision_id`. These reads keep `content_type: "section"` and `truncated: false`.

**Output:** `{ title, pageid, content, section_title?, content_type, page_type?, truncated, original_length?, sections_suggested?, url?, revision_id?, revision_url?, last_modified?, variant? }`. `variant` is present only when one was applied, spelled as the edition lists it. `content` is plain text with superscripts kept, code samples as fenced blocks, and list items as `- ` or numbered `N.` lines indented two spaces per nesting level, the indent capped at 16 levels; sections and historical full text can also include pipe tables, `label: value` infoboxes and `[chart omitted]` markers. `content_type` is `"full_article"` or `"section"`. `page_type` is present only as `"disambiguation"`; a notice says so, or says the check could not be made. For section reads, `section_title` is included — `"Introduction"` for the lead, which carries no heading of its own. For full articles, `content` includes `== Section ==` markers. `revision_url` cites the revision where available. Only current full reads and their overflow outlines include `last_modified` (see [Article reads carry their citation fields](#article-reads-carry-their-citation-fields)).

**Errors:**
- `not_found` (NotFound) — no article exists for the title. Recovery: use `wikipedia_search_articles` to find the correct title.
- `invalid_title` (ValidationError) — the title can name no page: it contains characters MediaWiki forbids in a page name, is a `Special:` or `Media:` title in any edition's spelling, or is an interwiki link such as `wikt:cat`. Recovery: use `wikipedia_search_articles` to find the exact title.
- `invalid_section` (ValidationError) — `section_index` is out of range. Recovery: call `wikipedia_get_sections` first to obtain valid index values.
- `invalid_table` (ValidationError) — selector is out of range, or a table read lacks section/table inputs, or a `cursor` or `limit` arrives without both. Recovery: supply a section and a selector within the available count.
- `invalid_cursor` (ValidationError) — malformed, mismatched or out-of-range continuation; a cursor that does not decode to its schema reports "The table cursor is malformed. Pass the previous next_cursor unchanged." Recovery: pass the previous cursor unchanged with the same inputs, or omit it to start again.
- `invalid_revision_id` (ValidationError) — `revision_id` is not a positive safe integer or valid decimal string. Recovery: pass a positive integer `revision_id` from `wikipedia_get_revisions` or a prior read, or omit `revision_id`.
- `revision_mismatch` (ValidationError) — the requested `revision_id` belongs to a different article than `title`. Recovery: call `wikipedia_get_revisions` for this article or omit `revision_id`.
- `revision_unavailable` (ServiceUnavailable) — the requested or cursor-pinned revision no longer exists, is hidden, or cannot be read or verified. When the parse API answers `nosuchrevid` or `permissiondenied` (revision deletion), the error carries that `upstreamCode` with `retryable: false` and recovery to omit `revision_id` / `cursor`; otherwise the recovery is to retry first.
- `invalid_language` (ValidationError) — unrecognized language code; a code that is a script variant of an edition (`zh-cn`) names `language: "zh"` with `variant: "zh-cn"`.
- `invalid_variant` (ValidationError) — the variant is not one the edition converts to, or the edition has no script variants. Raised before any read request; the message lists the edition's codes, or says it has none. Recovery: pass a listed variant, or omit `variant`.

**Annotations:** `readOnlyHint: true`, `openWorldHint: true`

---

### `wikipedia_get_sections`

**Description:** Fetch the table of contents for a Wikipedia article. Returns section titles, heading levels, numbering (e.g., "2.1"), and `section_index` values. The `section_index` is the identifier for targeted section reads via `wikipedia_get_article`. Call this before `wikipedia_get_article` when the specific section to read is not known, or to enumerate article structure. Headings transcluded from another page have no `section_index` of their own and are left out, with a notice giving their count; `wikipedia_get_article` returns each inside the listed section above it.

**Input:**
- `title: string` — article title; a trailing `#fragment` is accepted, and a title that names no page (`Special:` and `Media:` titles, interwiki links, characters MediaWiki forbids) is refused as `invalid_title`
- `revision_id?: integer | string` — optional positive safe integer (or decimal string) from `wikipedia_get_revisions` or a prior read, inspecting a historical revision's section structure via `action=parse&oldid={id}` (historical reads never fall back to current full-article extracts)
- `language?: string` — language edition code (default `"en"`)
- `variant?: string` — script variant to convert to (e.g. `zh-cn`, `sr-el`), matched case-insensitively against the edition's own list; `""` means omitted. Converts section titles; every `index`, `number`, `level`, and category stays as stored

**Output:** Array of section entries: `{ index, number, title, level }`, led by the lead entry `{ index: 0, number: "0", title: "Introduction", level: 1 }`, plus optional `revision_id` (string ID of the revision read, passable to `wikipedia_get_article` or `wikipedia_get_references`) and its optional `revision_url`. `index` is the integer to pass as `section_index` in `wikipedia_get_article`, and every entry returned carries one: a heading transcluded from another page (`tocdata` `index` `T-N`) is left out, and the notice gives how many and says each is read inside the listed section above it. `level` is heading depth (2 = `==`, 3 = `===`); the lead reports 1, where the page's own title sits. `variant` is present only when one was applied, spelled as the edition lists it, and `format()` writes a `**Variant:**` line. Alongside the entries: `categories`, always present, the article's visible categories in upstream order without the namespace prefix and with spaces for underscores (pass one to `wikipedia_search_articles` as `incategory:"<name>"`, writing a `"` in a name as `\"`); and `page_type`, present only as `"disambiguation"`, with a notice. `format()` renders `**Revision ID:**`, `**Revision URL:**`, `**Page type:**`, and `**Categories (N):**` bullets, or `**Categories:** none`.

**Errors:**
- `not_found` (NotFound) — no article exists for the title. Recovery: use `wikipedia_search_articles` to find the correct title.
- `invalid_title` (ValidationError) — the title can name no page: it contains characters MediaWiki forbids in a page name, is a `Special:` or `Media:` title in any edition's spelling, or is an interwiki link such as `wikt:cat`. Recovery: use `wikipedia_search_articles` to find the exact title.
- `no_sections` (NotFound) — article exists but has no headed sections: a stub, a very short article, or a disambiguation page with no headings. Does not fire on a page whose every heading is transcluded, which returns the lead entry plus the count notice. Recovery: use `wikipedia_get_article` without `section_index` to read the full content; a headingless disambiguation page gets its own message and a hint to use `wikipedia_search_articles` to find the intended article.
- `invalid_revision_id` (ValidationError) — `revision_id` is not a positive safe integer or valid decimal string.
- `revision_mismatch` (ValidationError) — the requested `revision_id` belongs to a different article than `title`.
- `revision_unavailable` (ServiceUnavailable) — the requested `revision_id` no longer exists, is hidden, or cannot be read or verified.
- `invalid_language` (ValidationError) — unrecognized language code; a code that is a script variant of an edition (`zh-cn`) names `language: "zh"` with `variant: "zh-cn"`.
- `invalid_variant` (ValidationError) — the variant is not one the edition converts to, or the edition has no script variants. Raised before any read request; the message lists the edition's codes, or says it has none. Recovery: pass a listed variant, or omit `variant`.

**Annotations:** `readOnlyHint: true`, `openWorldHint: true`

---

### `wikipedia_search_nearby`

**Description:** Find Wikipedia articles about places near a geographic coordinate. Returns articles sorted by distance from the query point, with titles, short descriptions, Wikidata QIDs, page IDs, coordinates, and distance in meters. Useful for "what's notable near X?" research workflows. Only articles carrying their own GeoData coordinate tag are returned, and that tag — not the Wikidata item's P625 — places and measures each result.

**Input:**
- `latitude: number` — WGS 84 latitude (−90 to 90)
- `longitude: number` — WGS 84 longitude (−180 to 180)
- `radius_meters?: number` — search radius in meters (default 1000, min 10, max 10000 — the `gsradius` bounds `action=paraminfo` reports); a larger value is clamped to 10000 with a notice, and `requestedRadiusMeters` reports what was asked
- `limit?: number` — positive integer results (default 10); values above 500 are clamped with `requestedLimit`, `appliedLimit`, and a notice. Geosearch has no `offset`/`continue`, so this is the whole reachable set
- `language?: string` — language edition code (default `"en"`)

**Output:** Array of results: `{ title, pageid, latitude, longitude, distance_meters, description?, wikibase_item? }`, sorted ascending by `distance_meters`. Enrichment echoes the query point and the radius applied (`radiusMetersUsed`), carries `requestedRadiusMeters` only on a clamped call, and carries `truncated`, `shown`, and `cap`. A truncation notice advises a higher `limit` below the 500 ceiling and only narrower sweeps at it.

**Errors:**
- Coordinate ranges are advertised and enforced in the input schema (latitude −90…90, longitude −180…180); invalid values fail before the handler runs.
- `invalid_language` (ValidationError) — unrecognized language code.

No geotagged articles within the radius is a successful empty result with a notice suggesting a wider radius, not an error; at the 10,000 m ceiling the notice names another search point or the local-language edition instead.

**Annotations:** `readOnlyHint: true`, `openWorldHint: true`

---

### `wikipedia_get_languages`

**Description:** List the language editions available for a Wikipedia article. Returns language codes, the article title in each language, and the full URL. Use for cross-language research or to find a non-English article title before switching language editions. The source article's `language` parameter specifies which edition to query from.

**Input:**
- `title: string` — article title; a trailing `#fragment` is accepted, and a title that names no page (`Special:` and `Media:` titles, interwiki links, characters MediaWiki forbids) is refused as `invalid_title`
- `language?: string` — language edition to query from (default `"en"`)
- `editions?: string[]` — edition codes to keep (at least one). Matched case-insensitively against both `edition_code` and `language_code`, so either spelling of a mismatch edition finds it, and so does a legacy code (`nb` for `no`, `be-x-old` for `be-tarask`, `egl` for `eml`; `zh-cn` and `zh-tw` name script variants of one edition, not editions, and land in `unknown_editions`, or in `missing` while the edition registry is unavailable). Filtering happens locally against the single `lllimit=500` fetch — the Action API's `lllang` is single-valued, so there is no per-code request to make

**Output:** Array of language entries: `{ language_code, edition_code?, title, url }`. `edition_code` is the Wikipedia subdomain (derived from the article URL host) to pass as `language` to other tools — it can differ from `language_code` for some editions (e.g. `gsw` → `als`). `edition_code` and `url` are both omitted when the serving host cannot be established, rather than composed from `language_code`, which is not the subdomain for mismatch editions. The host is looked up by own key in the edition index, so a code such as `constructor` or `__proto__` establishes none instead of producing a fabricated URL. Redirect titles are resolved, and `source_title` reports the resolved article. The source language is not included — only other editions. Includes `total_languages`, which is always the unfiltered count. When `editions` was passed, every requested code, echoed as it was passed, lands in exactly one place: its `languages` entry; `source_editions`, when it names the queried edition itself (either spelling: `als` and `gsw` while querying `gsw`), present only when non-empty; `unknown_editions`, when it names no Wikipedia edition (`jp`, `cn`), present only when non-empty and checked only against a live or cached sitematrix index, never while the registry is unavailable; or `missing`, when the edition has no article for this title, present even when empty (while the registry is unavailable an unchecked code lands here). Unknown codes add a notice that an edition code is a Wikipedia subdomain or language code, such as `ja` (not `jp`) or `zh` (not `cn`). A request whose codes all miss is a normal response with an empty `languages`, and so is one for an article with no other editions (`languages: []`, `total_languages: 0`); `no_other_languages` fires only on an unfiltered call. `format()` marks the groups `**Queried edition (this article):**`, `**Not a Wikipedia edition:**`, and `**No article in:**`, and prints `**Every requested edition matched.**` only when `missing` and `unknown_editions` are both empty.

**Errors:**
- `not_found` (NotFound) — no article exists for the title in the specified language. Recovery: use `wikipedia_search_articles` to find the correct title.
- `invalid_title` (ValidationError) — the title can name no page: it contains characters MediaWiki forbids in a page name, is a `Special:` or `Media:` title in any edition's spelling, or is an interwiki link such as `wikt:cat`. Recovery: use `wikipedia_search_articles` to find the exact title.
- `no_other_languages` (NotFound) — article exists but has no other language editions. Recovery: the article may be too new or too regional to have been translated yet.
- `invalid_language` (ValidationError) — unrecognized language code.

**Annotations:** `readOnlyHint: true`, `openWorldHint: true`

---

### `wikipedia_get_references`

**Description:** List the footnotes an article cites — its reference lists, in document order — with each footnote's text, external links (archive copies included), and DOIs. `wikipedia_get_article` drops footnote markers and reference lists, so this is the tool for the sources behind a claim. A short citation such as "Galinsky 2012, pp. 75–76" carries `work_ids`, and `works` on the same page holds the full citations they name, each once. Pages hold `limit` whole footnotes; each page repeats the full-article parse, so read the whole list in as few pages as it allows with a `limit` up to `total_references` (at most 500 per page). `next_cursor` continues at the same revision. Bibliography and further-reading entries no footnote points to are not listed. Redirects are followed.

**Input:**
- `title: string` — article title; a trailing `#fragment` is accepted and ignored, and a title that names no page (`Special:` and `Media:` titles, interwiki links, characters MediaWiki forbids) is refused as `invalid_title`
- `cursor?: string` — previous `next_cursor`, with unchanged title and language (and matching `revision_id` if also supplied). Carries no variant: pass `variant` on every page that should convert. Empty means the first page
- `limit?: integer ≥ 1` — footnotes per page (default 25); a value above 500 is clamped to 500 with a notice. Each call's `limit` sizes its own page, so it may change between pages
- `revision_id?: integer | string` — optional positive safe integer (or decimal string) from `wikipedia_get_revisions` or a prior read, selecting a historical revision's footnotes via `action=parse&oldid={id}`. Fresh historical reads verify that the revision belongs to `title`. A continuation checks the revision against the cursor and keeps the first page’s redirect context.
- `language?: string` — language edition code (default `"en"`)
- `variant?: string` — script variant to convert to (e.g. `zh-cn`, `sr-el`), matched case-insensitively against the edition's own list; `""` means omitted. Converts footnote and citation text only; footnote ids, labels, and the count stay as stored

**Output:** `{ title, pageid?, url?, revision_id, revision_url?, redirected_from?, redirect_section?, total_references, references[], works[], next_cursor?, variant? }`. Each `references[]` entry is `{ id, group?, label?, text, urls?, dois?, work_ids? }`: `id` is the footnote anchor (`cite_note-sandre-2`), `group` the notes list (`lower-alpha`, `N`) and absent for the main list, `label` the in-text marker without brackets. Each `works[]` entry is `{ id, text, urls?, dois? }` with a `CITEREF…` id. `total_references` counts footnotes across every list on all pages; `revision_id` is the same on every page of one read. `redirected_from` and `redirect_section` (the redirect's raw fragment; the footnotes listed are still the whole article's) persist on continuation pages through the cursor. `url` is omitted under `WIKIPEDIA_BASE_URL`, as on section reads. `variant` is present only when one was applied, spelled as the edition lists it. Enrichment carries `totalCount` (the same figure as `total_references`) and a `notice` when `total_references` is 0 or `limit` was clamped.

**Errors:**
- `not_found` (NotFound) — no article exists for the title, or the title is blank. Recovery: use `wikipedia_search_articles` to find the correct title.
- `invalid_title` (ValidationError) — the title can name no page: it contains characters MediaWiki forbids in a page name, is a `Special:` or `Media:` title in any edition's spelling, or is an interwiki link such as `wikt:cat`. Recovery: use `wikipedia_search_articles` to find the exact title.
- `invalid_cursor` (ValidationError) — malformed (a cursor that does not decode to its schema reports "The references cursor is malformed. Pass the previous next_cursor unchanged."), issued for another title or language, conflicting with `revision_id`, or past the last footnote of the pinned revision. Recovery: pass the previous `next_cursor` unchanged with the same title and language, or omit it to start again.
- `invalid_revision_id` (ValidationError) — `revision_id` is not a positive safe integer or valid decimal string.
- `revision_mismatch` (ValidationError) — the requested `revision_id` belongs to a different article than `title`.
- `revision_unavailable` (ServiceUnavailable) — the requested or cursor-pinned revision no longer exists, is hidden, or cannot be read or verified. When the parse API answers `nosuchrevid` or `permissiondenied` (revision deletion), the error carries that `upstreamCode` with `retryable: false`; otherwise retry first.
- `invalid_language` (ValidationError) — unrecognized language code; a code that is a script variant of an edition (`zh-cn`) names `language: "zh"` with `variant: "zh-cn"`.
- `invalid_variant` (ValidationError) — the variant is not one the edition converts to, or the edition has no script variants. Raised before any read request; the message lists the edition's codes, or says it has none. Recovery: pass a listed variant, or omit `variant`.

**Annotations:** `readOnlyHint: true`, `openWorldHint: true`

---

### `wikipedia_get_revisions`

**Description:** List an article's revision history metadata from the MediaWiki Action API `prop=revisions|info`, with optional inclusive UTC `start`/`end` window filtering, traversal direction, and opaque cursor pagination. Redirects are followed automatically and reported via `redirected_from` and `redirect_section`. No total revision count is available upstream; callers page until `next_cursor` is absent.

**Input:**
- `title: string` — article title; a trailing `#fragment` is accepted, and a title that names no page is refused as `invalid_title`
- `start?: string` — inclusive UTC lower bound. A bare `YYYY-MM-DD` starts at `T00:00:00Z`. ISO 8601 timestamps require `Z`, `±HH:MM` or `±HHMM`. Round a nonzero fraction up to the next whole second. The resulting UTC year must fit four digits. `""` means omitted.
- `end?: string` — inclusive UTC upper bound. A bare `YYYY-MM-DD` covers the entire UTC day, including fractions of the last second. ISO 8601 timestamps require `Z`, `±HH:MM` or `±HHMM`. Check that the end is at or after `start` before rounding down to the last included second (`T23:59:59Z` for a bare day). `""` means omitted.
- `direction?: "older" | "newer"` — traversal order (`"older"` newest-first default, or `"newer"` oldest-first); mapped onto MediaWiki's `rvstart`/`rvend`
- `limit?: integer ≥ 1` — revisions per page (default 25); values above 500 are clamped with a notice; may vary between cursor pages
- `cursor?: string` — opaque `next_cursor` (`wikipedia_revisions_v1`) bound to `title` (or resolved canonical title), `language`, `start`, `end`, and `direction` (not `limit`); `""` means first page
- `language?: string` — language edition code (default `"en"`)

**Output:** `{ title, pageid?, url?, redirected_from?, redirect_section?, direction, start?, end?, revisions[], next_cursor?, language }`. Each entry in `revisions[]` is `{ revision_id, parent_id?, timestamp, user?, user_hidden?, comment?, comment_hidden?, size?, minor }`: `parent_id` is omitted on the initial revision (`parentid === 0`); revision-deleted `user` / `comment` omit the text field and set `user_hidden: true` / `comment_hidden: true`; empty edit summaries preserve `comment: ""`. Enrichment carries `notice` when `limit` was clamped or the window returned no revisions. Compare instants before rounding. Echo the rounded UTC bounds and bind cursors to them. When a valid interval contains no whole second, resolve the title without requesting revisions and explain the empty page in a notice. An inverted input still fails `invalid_date_range`.

**Errors:**
- `not_found` (NotFound) — no article exists for the title, or the title is blank.
- `invalid_title` (ValidationError) — title can name no page.
- `invalid_date_range` (ValidationError) — `start`/`end` is not a valid date or timezone-qualified ISO 8601 timestamp, `start > end`, or upstream rejected the timestamp (`badtimestamp`).
- `invalid_cursor` (ValidationError) — malformed, mismatched binding, or upstream-rejected cursor (`badcontinue`).
- `invalid_language` (ValidationError) — unrecognized language code.

**Annotations:** `readOnlyHint: true`, `openWorldHint: true`

---

### `wikipedia_get_pageviews`

**Description:** Fetch daily or monthly readership counts for a Wikipedia article from the Wikimedia Analytics Pageviews API (coverage from `2015-07-01` onward). Resolves redirects through the Wikipedia Action API before querying Analytics so aliases report the target article's traffic (`redirected_from` echoed). Gated off via `disabledTool` at startup when `WIKIPEDIA_BASE_URL` points at a non-Wikimedia host.

**Input:**
- `title: string` — article title; redirects followed automatically; unnameable titles refused as `invalid_title`
- `language?: string` — language edition code (default `"en"`)
- `start: string` — inclusive start date (`YYYY-MM-DD`, earliest `2015-07-01`)
- `end: string` — inclusive end date (`YYYY-MM-DD`, ≥ `start`)
- `granularity?: "daily" | "monthly"` — bucket size (`"daily"` default; `"monthly"` requires at least one complete calendar month, and mid-month boundaries return partial-month totals stamped `YYYY-MM-01` with a notice)
- `agent?: "user" | "all-agents" | "automated" | "spider"` — traffic agent filter (`"user"` default)
- `access?: "all-access" | "desktop" | "mobile-app" | "mobile-web"` — client access filter (`"all-access"` default)

**Output:** `{ title, redirected_from?, language, project, access, agent, granularity, start, end, total, peak?, items[] }`. `project` is `<edition>.wikipedia` derived from the resolved host (`.m.` mobile segments stripped). `items[]` preserves `{ date, views }` buckets verbatim from Analytics (upstream may omit zero-view days or return explicit `views: 0` rows); `total` is the sum (0 when empty) and `peak` is the highest-view bucket (earliest date on ties; absent when empty). An Analytics 404 on an existing article maps to `items: []`, `total: 0`, and a notice.

Publication and calendar alignment are separate. A range can cover a whole calendar month before its counts are final. Report unfinished UTC days, future dates and possible lag for yesterday without changing counts or dates. A daily row for yesterday confirms availability. A monthly total cannot establish which days were loaded. For a window starting today or later the publication notice replaces the no-views explanation.

**Errors:**
- `not_found` (NotFound) — no article exists for the title, or the title is blank.
- `invalid_title` (ValidationError) — title can name no page.
- `invalid_date_range` (ValidationError) — invalid calendar date, `start < 2015-07-01`, `start > end`, or `monthly` without a complete calendar month.
- `invalid_language` (ValidationError) — unrecognized language code.
- `pageviews_unavailable` (InvalidRequest) — `WIKIPEDIA_BASE_URL` points at a non-Wikimedia host.

**Annotations:** `readOnlyHint: true`, `openWorldHint: true`

---

## Known Limitations

- **Article size**: Full plaintext extracts for major articles are 40–100KB. `wikipedia_get_article` without `section_index` returns large payloads — the tool description prominently recommends section targeting when only part of the article is needed.
- **`prop=sections` deprecation**: The service reads its replacement, `prop=tocdata`; the fallback (parsing `== Title ==` headers from full-article text) covers an article whose `tocdata` has no rows at all, never one whose rows are all transcluded headings.
- **REST `related` endpoint**: The `/api/rest_v1/page/related/{title}` endpoint returned empty results during testing. Not used.
- **Disambiguation**: The agent must handle `page_type: "disambiguation"` as a signal to refine the query, not as an error. Surfaced via the `page_type` field in `wikipedia_get_summary` output, and as `page_type: "disambiguation"` on `wikipedia_get_article` and `wikipedia_get_sections`.
- **Search depth**: CirrusSearch serves no result past the 10,000th for a query, and offers no continuation past it. `wikipedia_search_articles` refuses an offset at or beyond the window and discloses a page that ends on it; matches beyond are reachable only by narrowing the query.
- **Summary `description` script variants**: `wikipedia_get_summary` runs a parallel Action API `prop=extracts&exintro=true&variant=…` read alongside the REST summary whenever `variant` is set, so `extract` converts reliably on every converting edition (including `sr`). `description`, however, comes from Wikidata's central description via REST `Accept-Language`: it converts only where Wikidata carries a variant-specific entry (such as `zh-cn` / `zh-tw` on `zh`), while converting editions without per-variant Wikidata descriptions (`sr`, `uz`, `ku`, `tg`, `shi`) receive Wikidata's single base-language description.
- **Summary extract length**: the REST `extract` is a truncated fragment of the lead, not the lead — between a tenth and a half of it across sampled articles, and a single sentence on some. `wikipedia_get_article` with `section_index: 0` returns the lead in full.
