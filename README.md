<div align="center">
  <h1>@cyanheads/wikipedia-mcp-server</h1>
  <p><b>Search Wikipedia articles, read summaries, full text, sections, and historical revisions, list cited references, filter edit history and compare revisions, fetch pageviews and most-viewed rankings, find nearby pages, and list language editions via MCP. STDIO or Streamable HTTP.</b>
  <div>11 Tools</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.6.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/wikipedia-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/wikipedia-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/wikipedia-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/wikipedia-mcp-server/releases/latest/download/wikipedia-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22wikipedia-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fwikipedia-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://wikipedia.caseyjhand.com/mcp](https://wikipedia.caseyjhand.com/mcp)

</div>

---

## Overview

Wikipedia in any language edition. Search articles, read summaries or just the sections you need (current or historical), list the footnotes an article cites, filter edit history and compare the wikitext of two revisions, fetch Wikimedia Analytics pageview counts and most-viewed rankings, find geotagged pages near a coordinate, and list an article's language editions. Ships the `wikipedia-guide` agent skill (`skill://wikipedia-guide/SKILL.md`), which MCP clients read for the gates that span tools: switching editions, disambiguation pages, section numbers versus `section_index`, historical revisions, pageview boundaries, and what to check before reporting something absent.

### Tools

| Tool | Description |
|:---|:---|
| `wikipedia_search_articles` | Full-text search across Wikipedia, returning ranked results with short descriptions, Wikidata QIDs, plain-text snippets, matching section and redirect titles, last-edited timestamps (`last_edited`), and page IDs, plus Wikipedia's spelling suggestion. |
| `wikipedia_get_summary` | Short summary for any article — plain text, Wikidata QID, description, thumbnail URL, page type, canonical URL, revision, and coordinates. |
| `wikipedia_get_article` | Full article or a targeted section (current or historical via `revision_id`) as clean plain text, with section markers preserved, external links, canonical URL, and revision ID. |
| `wikipedia_get_sections` | Table of contents (current or historical via `revision_id`) with `section_index` values for targeted section reads, visible categories, and `revision_id`. |
| `wikipedia_search_nearby` | Geotagged Wikipedia articles within a radius of a WGS 84 coordinate, sorted by distance, with short descriptions and Wikidata QIDs. |
| `wikipedia_get_languages` | All language editions available for an article, with titles and URLs, or just the editions you ask for. |
| `wikipedia_get_references` | The footnotes an article cites (current or historical via `revision_id`), in document order, with each footnote's text, external links (archive copies included), and DOIs, plus the full citations that short citations point to. |
| `wikipedia_get_revisions` | Revision history metadata or per-day/per-month UTC edit counts (`count_by`) for an article, with editor, change tag and UTC date filters, traversal direction, and cursor pagination. |
| `wikipedia_compare_revisions` | See the wikitext changed by one edit or compare two revisions of the same article, one page of unified diff hunks at a time. |
| `wikipedia_get_pageviews` | Daily or monthly readership counts from the Wikimedia Analytics Pageviews API (from `2015-07-01` onward), with redirect resolution, summed total, and peak period. |
| `wikipedia_get_most_viewed` | Most-viewed pages on a Wikipedia language edition for a UTC day or completed month from the Wikimedia Analytics Pageviews API (from `2015-07-01` / `2015-07` onward). |

## Capability reference

### `wikipedia_search_articles` <sub>tool</sub>

- Free-text `query` (an empty one fails with `empty_query`), positive integer `limit` (default 10, clamped to 500), and `offset` paging, passing back enrichment `nextOffset`. Only a clamped call carries `requestedLimit`, `appliedLimit`, and a clamp notice. Wikipedia serves no result past the 10,000th: an `offset` at or beyond it fails with `offset_too_large`, and a page ending on that window carries enrichment `truncated`
- CirrusSearch operators include `incategory:"1648 treaties"` (`wikipedia_get_sections` returns an article's category names), `morelike:Peace of Westphalia`, `intitle:Python`, `hastemplate:Infobox`, `insource:Python`, `linksto:"Title"`, and `nearcoord:<radius>m,<lat>,<lon>` (relevance-ordered without distances, paging up to 10,000 results, combinable with keywords; support depends on the installation). `sort` defaults to `relevance`; alternatives are `last_edit_desc` (orders by `last_edited`), `create_timestamp_desc` (no matching result field — MediaWiki search omits creation dates), `incoming_links_desc`, and `title_natural_asc`. Enrichment echoes `sort`; keep it and `query` unchanged when paging
- Check `notice` before treating a result set as complete. It includes CirrusSearch warnings in order, including a partial `deepcat:` expansion or an ignored `nearcoord:` filter. Results, totals and paging reflect the search Wikipedia actually ran
- Each result carries a plain-text snippet, page ID, word count, optional `last_edited` (ISO 8601 UTC from the search index — may briefly lag very recent edits; omitted when absent upstream), and — when the article has them — its short `description` and Wikidata QID (`wikibase_item`); enrichment `suggestion` carries Wikipedia's spelling correction (`einstien` → `einstein`). A page whose descriptions and QIDs could not all be loaded returns those results without either field, with a `notice`; `wikipedia_get_summary` returns both for any one title
- `matched_section` and `matched_redirect` are independent hints from the search index. Look up the heading with `wikipedia_get_sections` to get its `index`. The spelling can differ, a transcluded heading may have no index, and the snippet can come from elsewhere
- Invalid or over-complex `insource:/…/` and `intitle:/…/` regexes, over-long queries (`cirrussearch-query-too-long` and `cirrussearch-query-too-long-with-exemptions` — over 300 characters, hinting to shorten to 300 characters or fewer), and overly complex queries (`cirrussearch-query-too-complex-error`, hinting to simplify or reduce wildcards) all fail once with `invalid_query` and `upstreamCode`. A busy regex search remains retryable

---

### `wikipedia_get_summary` <sub>tool</sub>

- Takes a `title` (or a Wikipedia article URL — `?oldid=` is ignored with a notice because this tool reads the current page, and a `/<variant>/` path supplies `variant`); returns the REST summary extract — a fragment from the start of the lead (`wikipedia_get_article` with `section_index: 0` reads the whole lead) — plus the short description, thumbnail URL, Wikidata QID (`wikibase_item`), and, for a geotagged article, `latitude` / `longitude` to pass straight to `wikipedia_search_nearby`
- `page_type` discriminates `standard` / `disambiguation` / `mainpage` (the edition's Main Page) / `no-extract` (outside the article namespace, or non-wikitext content); on `disambiguation`, re-query with `wikipedia_search_articles`. `url` opens the current page. `revision_url` links to the REST summary’s `revision_id` when available. `last_modified` gives its timestamp. On FlaggedRevs editions (such as `de`, `ru`, `pl`, and protected `en` pages), the summary service returns the newest reviewed revision rather than pending edits, so its `extract`, `revision_id`, and `last_modified` can lag `wikipedia_get_article`. With `variant`, the converted extract comes from a separate request and can reflect a different edit
- Redirects are followed and reported in `redirected_from`, and in `redirect_section` when the alias points into a section, with a notice naming the `section_index` to read once the table of contents confirms the heading (otherwise pointing to `wikipedia_get_sections`); the extract still covers the whole article. The redirect lookup is best-effort: when it fails the summary returns without the fields and a notice says so. If no exact title matches, falls back once to Wikipedia's near-match title lookup (ignoring case, hyphen, and diacritic differences) and reports the match in `notice`
- An existing page without a summary extract succeeds with metadata, an empty `extract`, and guidance to open the canonical URL or try `section_index: 0`. Namespace pages may contain documentation rather than article prose. An empty description is absent; a missing title still fails with `not_found`
- The REST extract arrives with formulas already removed upstream; read a formula in the lead with `wikipedia_get_article` and `section_index: 0`
- Optional `variant` selects a script variant on an edition with a language converter (`zh-cn`, `zh-hant`, `sr-el`, `uz-cyrl`, …), matched case-insensitively against the edition's own list; `""` means omitted. `extract` converts on every converting edition; `description` converts only where Wikidata carries a variant-specific entry (such as `zh`). The output echoes `variant`, while `title`, `url`, `revision_id`, and the other identifiers stay as stored so `title` still chains into other calls. A code the edition does not list, or any code on an edition without a converter such as `en`, fails with `invalid_variant`; `language: "zh-cn"` fails `invalid_language` with a message naming `language: "zh"` and `variant: "zh-cn"`

---

### `wikipedia_get_article` <sub>tool</sub>

- Without `section_index`: the full article via `action=parse&prop=text|revid|tocdata|properties` with `== Section ==` markers, or a section outline (`truncated: true`) when it exceeds `WIKIPEDIA_ARTICLE_OVERFLOW_BYTES` (default 80,000 bytes) and `full_text` is false. Pass `full_text: true` on a current or historical full read to lift the outline budget and return the full rendered text in one call. Current full reads render the same parser HTML as section and historical reads — poems, fenced code, multi-column lists, infoboxes, wikitables, non-furniture unclassed tables, clade trees, ancestry and family tree charts, inline icons, and `[chart omitted]` markers — under the 40,000-byte outer-table cap; reference lists still require `wikipedia_get_references`. With a `section_index` from `wikipedia_get_sections` (`0` is the lead): that section plus its nested subsections
- Outline entries and fragment redirects reuse `parse.tocdata` directly from the full parse with no extra `getArticleToc` request, giving verified `section_index` values where available (including `0` for the lead); ambiguous or unindexed headings retain the section-list fallback
- Redirects expose `redirected_from` and, for a section target, `redirect_section`. A full read remains full and includes targeted-read guidance; an explicit `section_index`, including 0, takes precedence
- `page_type: "disambiguation"` flags a disambiguation page on full, outline, section and table reads. Full and outline reads get it with the text. Section and table reads check page properties separately, at the pinned revision when given `revision_id` or a cursor. If the check fails, the notice points to `wikipedia_get_summary` for a current read or `wikipedia_get_sections` with the same `revision_id` for a pinned read
- Recognized English Wikipedia content-warning banners (`ambox-speedy`, `ambox-delete`, `ambox-content`, `ambox-move`, with `Multiple issues` unwrapped; excluding `ambox-style`, `ambox-notice`, and `ambox-protection`) surface in the optional `warnings` array (`{ type, text, date?, section? }`, omitted when empty, rendered as `**Warnings:**` above `content`) across full, historical, outline, section, and table reads. Recognition covers English banner classes only (absence does not mean the text is verified); read `section_index: 0` for article-level banners when reading another section. On FlaggedRevs editions (such as `de`, `ru`, `pl`, and protected `en` pages), current reads (full, outline, section, and table) also return optional `pending_review` (`{ since, reviewed_revision_id, reviewed_revision_url? }`) when the returned revision includes unreviewed edits newer than the latest reviewed revision; pass `pending_review.reviewed_revision_id` as `revision_id` to read the reviewed text (table continuations carry the page-1 snapshot; historical reads omit it)
- List items render as `- ` or numbered `N.` lines (an `<ol>`'s `start`, `reversed`, and item `value` honored), indented two spaces per nesting level up to 16 levels
- `url` opens the current page and `revision_url` identifies the `revision_id` read. Current full reads (outlines included) preserve `last_modified` and mirror `fullurl` via a best-effort single-attempt pinned `revids` lookup (omitted if unavailable or mismatched). With `WIKIPEDIA_BASE_URL` set, section and historical reads omit `url` (a current full read keeps the mirror's `fullurl` when that lookup succeeds) and all reads omit `revision_url`
- Optional `revision_id` (positive integer or decimal string, from `wikipedia_get_revisions`, a prior read, or a `?oldid=` article URL) reads a historical revision for full articles, sections, and tables; historical reads omit `last_modified` and fail `invalid_revision_id`, `revision_mismatch` (when the revision belongs to another article), `revision_unavailable` (missing, hidden, or unreadable), or `invalid_cursor` when paired with a `cursor` pinned to a different revision
- Full and section reads render wikitables as pipe-delimited rows, infoboxes as `label: value` lines, and non-furniture unclassed tables (match boxes, tournament draws, census tables) inline as pipe rows; outer unclassed tables holding nested tables are read through as layout. Named furniture is dropped — navboxes (`navbox`, `navbox-container`, `navbox-inner`, `navbox-subgroup`, `vertical-navbox`, `navigatie`, `navigatie-tabel`, `navbox2`, `navbox2-inner`, `navbox2-subgroup`, `navileiste`, `CdA`), sidebars, message boxes (`ambox`, `mbox`, `fmbox` without requiring `metadata`), tag-agnostic `sistersitebox`, `portalbox`, `bandeau-portail`, and `itwiki-template-occhiello`, non-`listen` `div.side-box` (keeping `{{Listen}}`), non-`dablink`/non-layout/non-data `table.noprint` (keeping Hungarian `table.dablink.noprint` hatnotes, `role="presentation"` succession boxes, and ordinary `wikitable`/`infobox` data), `tr.noprint.plainlinks` sister-project rows and flat single-`Template:`-link `tr.noprint` footer rows (preserving chronology/season rows), `table.metadata`, `div.barbox`, and recognized portal lists, stub notices, authority links and sister-project panels (including Polish `infobox noprint plainlinks` tables) — while hatnotes (`div.hauptartikel`/`div.sieheauch` with `role="navigation"`, non-English `noprint` hatnotes) and `span.noprint` ages and coordinates stay intact. Outer wikitables and infoboxes over 40,000 rendered bytes leave `[table omitted: N rows (table T)]` on section reads or `[table omitted: N rows — call with section_index to read]` on full reads (unclassed tables and tables nested inside an outer unclassed layout wrapper carry no `table_index` or omission marker). Pass `table_index: T` with the section, then follow `next_cursor` as `cursor` with the same inputs. Pages retain the first page’s revision and redirect fields
- A nested infobox or medal record keeps its row breaks inside a single outer row. A wikitable cell stays on one line. Horizontal rules and block elements separate adjacent values. Struck text carries literal `~~…~~` marks and inline quotations retain their quotes
- `external_links` lists the distinct `{ text, url }` pairs in the returned text, in document order. Table pages include links only from the rows and captions shown. Outlines and reads with no links omit the field. Use `wikipedia_get_references` for footnotes
- A category read returns the description. When page metadata identifies a category, `notice` gives searches for its articles and subcategories. For example, use `incategory:"Treaties"` and `Category: incategory:"Treaties"` in the same edition
- A table page holds `limit` visible rows (default 25, clamped to 500 with a notice). `limit` without `table_index` fails `invalid_table`. The caption appears on page one. A wikitable’s first visible row counts as row 0 and repeats with its delimiter on later pages without using up the limit. Each page repeats the section parse, so request up to `table_rows` rows at a time (maximum 500). You can change `limit` between pages
- Small inline icons (`<= 30px` `<img>` tags with non-empty `alt` text) render as bare `alt` when alone in a cell or line (e.g. `Yes`/`No`, chess pieces) and `(alt)` beside other text (e.g. winner ticks, match cards, flags) across full reads, sections, table pages, and `wikipedia_get_references` footnotes; headings, TOC lines, and `<pre>` blocks omit icon `alt` text to preserve heading/TOC parity
- Phylogenetic clade trees render as fenced, indented branches, pairing each row’s label with its leaf and preserving unnamed forks (an unparseable tree leaves `[table omitted: unparseable clade]`). Ancestry charts (`table.ahnentafel`, or leaf unclassed non-`wikitable`/non-`infobox`/non-`clade`/non-`role="presentation"` tables with at least three distinct positive `N. <name>` cells and at least one `rowspan > 1` cell) render once per numbered ancestor in ascending order, preserving missing-ancestor gaps, captions, and unnumbered cells. Family tree charts (`table.tree-chart`) render `[tree chart: connecting lines omitted]` followed by each box once in document order (no text deduplication, `<br>` joined with spaces). None of these receives a `table_index` or 40,000-byte omission marker
- Full and section reads mark visible `Module:Chart` (`div.chart`), EasyTimeline (`div.timeline-wrapper`), and Extension:Chart (`<wiki-chart>`) graphics as `[chart omitted]` (including inside table cells, preserving sibling captions such as `div.thumbcaption`, while leaving Kartographer maps, image maps, and figures untouched). Inspect `revision_url` for the chart itself
- Optional `variant` (or a `/<variant>/` Wikipedia article URL) selects a script variant on an edition with a language converter (`zh-cn`, `zh-hant`, `sr-el`, `uz-cyrl`, …), matched case-insensitively against the edition's own list; `""` means omitted. It converts the text, outline headings (with their verified `section_index`), table pages, `section_title`, and a full read's `redirect_section` when the table of contents confirms it (a section read reports the alias's fragment as stored), and the output echoes `variant` when one was applied. `title`, `url`, `revision_id`, `pageid`, and section indices stay as stored. A cursor carries no variant, so pass `variant` on every page that should convert. A code the edition does not list, or any code on an edition without a converter such as `en`, fails with `invalid_variant` before any read; `language: "zh-cn"` fails `invalid_language` with a message naming `language: "zh"` and `variant: "zh-cn"`

---

### `wikipedia_get_sections` <sub>tool</sub>

- Takes a `title` (or a Wikipedia article URL — `?oldid=` supplies `revision_id` and `/<variant>/` supplies `variant`) and optional `revision_id` (positive integer or decimal string); returns section titles, heading levels, hierarchical numbering (e.g. `"2.1"`), the `section_index` to pass to `wikipedia_get_article`, and the `revision_id` read with its `revision_url` when available — the first entry is the lead (`index: 0`, titled `Introduction`). Historical reads fail `invalid_revision_id`, `revision_mismatch`, or `revision_unavailable`
- Heading titles use the article renderer’s script, formula, whitespace and single-pass entity normalization, so `CO₂` stays identical across the section list, article reads and verified outline entries
- Returns `categories`, the article's visible categories in upstream order, without the namespace prefix; pass one to `wikipedia_search_articles` as `incategory:"<name>"`. `page_type: "disambiguation"` appears only on a disambiguation page, with a notice. On FlaggedRevs editions, current reads also return optional `pending_review` (`{ since, reviewed_revision_id, reviewed_revision_url? }`) when unreviewed edits are newer than the latest reviewed revision; pass `reviewed_revision_id` as `revision_id` to inspect the reviewed revision
- Headings transcluded from another page have no `section_index` of their own and are left out, with a notice giving their count; `wikipedia_get_article` returns each inside the listed section above it, so every `index` returned is one it accepts
- Fails with `no_sections` on a stub, a very short article, or a disambiguation page with no headings — read a stub with `wikipedia_get_article`, and search for the intended article from a disambiguation page. A page whose every heading is transcluded still succeeds, with the lead entry and the notice
- Redirect aliases expose `redirected_from` and optional `redirect_section`; `redirect_section_index` appears only when a unique anchor matches a real numeric TOC index
- Optional `variant` selects a script variant on an edition with a language converter (`zh-cn`, `zh-hant`, `sr-el`, `uz-cyrl`, …), matched case-insensitively against the edition's own list; `""` means omitted. It converts section titles, and the output echoes `variant` when one was applied; every `index`, `number`, `level`, and category stays as stored. A code the edition does not list, or any code on an edition without a converter such as `en`, fails with `invalid_variant`; `language: "zh-cn"` fails `invalid_language` with a message naming `language: "zh"` and `variant: "zh-cn"`

---

### `wikipedia_search_nearby` <sub>tool</sub>

- `latitude` −90…90 / `longitude` −180…180 (WGS 84), `radius_meters` 10–10,000 (default 1000; a larger value is clamped to 10,000, with `requestedRadiusMeters` beside `radiusMetersUsed` and a notice to search from adjacent points), and positive integer `limit` (default 10, clamped to 500), with no pagination past `limit`; enrichment `truncated` flags more matches than `limit` allowed, and its notice points to `wikipedia_search_articles` with `nearcoord:<radius>m,<lat>,<lon>` (relevance-ordered without distances, paging up to 10,000 results, combinable with keywords) or narrower radii for distance-ordered coverage. Only a clamped call carries `requestedLimit`, `appliedLimit`, and a clamp notice
- Returns articles sorted by `distance_meters`, with coordinates, short `description`, and Wikidata QID (`wikibase_item`). Each is placed by the article's own GeoData coordinate tag, not its Wikidata item's coordinate, so a mistagged article appears where the tag puts it

---

### `wikipedia_get_languages` <sub>tool</sub>

- Takes a `title` (or a Wikipedia article URL — `?oldid=` is ignored with a notice because this tool reads the current page); returns each edition's `language_code`, `edition_code`, article title, and URL, plus `source_title`, the resolved title. Pass `edition_code` — not `language_code` — as `language` on other tools; the two can differ (`gsw` vs `als`)
- `editions` narrows the list to the codes asked for, and `total_languages` stays the unfiltered count. Every code lands in one place: its `languages` entry; `source_editions` when it names the queried edition (`als` and `gsw` alike); `unknown_editions` when it names no Wikipedia edition (`jp` for `ja`; never reported while the edition registry is unavailable); or `missing` when the edition has no article. Legacy codes `nb`, `be-x-old`, and `egl` match their editions (`no`, `be-tarask`, `eml`)
- Fails with `no_other_languages` when an unfiltered call finds no translations; with `editions` given, an article with none succeeds with `languages: []`

---

### `wikipedia_get_references` <sub>tool</sub>

- Takes a `title` (or a Wikipedia article URL — `?oldid=` supplies `revision_id` and `/<variant>/` supplies `variant`); returns `references[]` in document order across every reference list and nested Cite sub-reference list (`ol.mw-subreference-list`, markers such as `31.1` or `a.1`), each with `id`, `label` (the in-text marker), `group` (a notes list such as `lower-alpha`, absent for the main list; sub-references inherit `data-mw-group`), `text`, `urls` (archive copies included), and `dois` (from `doi.org` links, percent-decoded). Sub-references carry optional `parent` (`{ id?, label?, text, urls?, dois?, work_ids? }`); a parent `<li>` without an `id` is omitted as a standalone entry and carried on its sub-references. `total_references` counts all emitted footnotes and sub-references across every page. `wikipedia_get_article` drops footnote markers and reference lists. Redirects expose `redirected_from` and, for a section target, `redirect_section`
- A short citation such as "Galinsky 2012, pp. 75–76" carries `work_ids`, and `works` on the same page holds the full citations they (and any `parent.work_ids`, even across page boundaries or for un-ID'd parents) name, each once. Bibliography and further-reading entries no footnote points to are not listed — read those sections with `wikipedia_get_article`
- Each page holds `limit` whole footnotes (default 25, clamped to 500 with a notice); each page repeats the full-article parse, so read the whole list in as few pages as it allows with a `limit` up to `total_references` (at most 500 per page), which enrichment `totalCount` repeats. Follow `next_cursor` as `cursor` with the same `title` and `language`; a `limit` that differs from the one that issued a cursor is accepted. Optional `revision_id` (positive integer or decimal string) reads a historical revision's footnotes, failing `invalid_revision_id`, `revision_mismatch`, `revision_unavailable`, or `invalid_cursor` when conflicting with `cursor`. Pages include `revision_url` when available. On FlaggedRevs editions, current reads also return optional `pending_review` (`{ since, reviewed_revision_id, reviewed_revision_url? }`, persisted on continuations via the cursor and omitted on historical reads); pass `reviewed_revision_id` as `revision_id` for the reviewed revision's footnotes. Continuations retain the first page’s `revision_id` and redirect fields. A cursor past the last footnote fails `invalid_cursor`, and an unreadable pinned revision fails `revision_unavailable`. An article with no footnotes returns an empty list with a `notice`, not an error
- Optional `variant` selects a script variant on an edition with a language converter (`zh-cn`, `zh-hant`, `sr-el`, `uz-cyrl`, …), matched case-insensitively against the edition's own list; `""` means omitted. It converts footnote and citation text only, and the output echoes `variant` when one was applied; footnote ids, labels, and the count stay as stored. A cursor carries no variant, so pass `variant` on every page that should convert. A code the edition does not list, or any code on an edition without a converter such as `en`, fails with `invalid_variant`; `language: "zh-cn"` fails `invalid_language` with a message naming `language: "zh"` and `variant: "zh-cn"`

---

### `wikipedia_get_revisions` <sub>tool</sub>

- Takes `title` (or a Wikipedia article URL — `?oldid=` is ignored with a notice because this tool lists revision history), optional inclusive UTC `start` / `end` bounds (bare `YYYY-MM-DD` expands to `T00:00:00Z` / `T23:59:59Z`; ISO 8601 timestamps require `Z` or an offset in `±HH:MM` or `±HHMM` form), `direction` (`"older"` newest-first default, or `"newer"` oldest-first), `limit` (default 25, clamped to 500 with a notice; ignored without a clamp notice when `count_by` is set), optional `count_by` (`"day"` or `"month"`; `""` means unset), and `cursor` (`next_cursor` bound to `title`, `language`, `start`, `end`, `direction`, `user`, `tag`, and `count_by`; `limit` may vary between pages)
- Pass `user` for one editor, `tag` for one change tag such as `mw-reverted`, or both for their intersection. Both history rows and `count_by` use the filters and echo them. `total_edits` counts matching edits on the returned page. Use the spelling from `tags[]` and keep the editor’s case after the first letter. Invalid editor names can fail with `invalid_user`
- Edits have one-second precision. A bare end date includes the entire UTC day. The server compares the supplied instants before rounding `start` up and `end` down to whole seconds. Rounded UTC years must fit four digits. The response and cursor use these rounded bounds. A valid interval containing no whole second returns an empty page with a precision notice
- Returns `revisions[]` (`revision_id`, optional `parent_id` omitted on the initial revision, `timestamp`, `user` or `user_hidden: true`, `comment` — `""` when empty — or `comment_hidden: true`, `size`, `minor`, and optional `tags` from `rvprop=…|tags` with zero extra requests), canonical `url`, and redirect fields (`redirected_from`, `redirect_section`). `tags` carries open wiki-defined MediaWiki change tags (including `mw-reverted`, `mw-undo`, `mw-rollback`, `mw-manual-revert`), is omitted when empty or absent, and is preserved on revision-deleted rows; absence of `mw-reverted` does not prove an edit survived, especially on pre-2020 revisions. Set `count_by` to `"day"` or `"month"` to aggregate UTC edit counts instead of full revision rows: returns `count_by`, `total_edits`, UTC `counts[]` (`{ date, edits }` in `direction` order, omitting zero-edit periods), and `revisions: []`, paging up to 20 timestamp requests (10,000 edits) per call and emitting `next_cursor` at a clean UTC period boundary (or via `rvcontinue` with a partial-period notice when a single period exceeds the cap)
- Fails `invalid_date_range` on malformed or inverted bounds, `invalid_cursor` on malformed, mismatched, or upstream-rejected cursors, `not_found`, `invalid_title`, or `invalid_language`; an empty date window succeeds with `revisions: []` and a notice

---

### `wikipedia_compare_revisions` <sub>tool</sub>

- Pass `title` and `to_revision_id` from `wikipedia_get_revisions` to see one edit. Supply `from_revision_id` to compare an ordered pair on the same page. A URL’s `oldid` must agree with the explicit target
- `changes[]` contains unified wikitext hunks with `from_line`, `to_line` and `diff`. A link destination or template parameter can change even when the rendered article reads the same. `total_changes` counts hunks. Pass `next_cursor` as `cursor` with the same article, edition and revisions for the next page (`limit` defaults to 25 and clamps at 500)
- The first edit compares against empty text and omits `from`. Identical content returns an empty list with a notice. A different page fails with `revision_mismatch`, and a missing or hidden revision fails with `revision_unavailable`

---

### `wikipedia_get_pageviews` <sub>tool</sub>

- Takes `title` (or a Wikipedia article URL — `?oldid=` is ignored with a notice because pageviews cover the requested date range), inclusive `start` / `end` (`YYYY-MM-DD`, earliest `2015-07-01`), `granularity` (`"daily"` default, or `"monthly"` requiring at least one full calendar month — mid-month bounds return partial-month totals stamped `YYYY-MM-01` with a notice), `access` (`"all-access"` default, `"desktop"`, `"mobile-app"`, `"mobile-web"`), `agent` (`"user"` default, `"all-agents"`, `"automated"`, `"spider"`), and `follow_redirects` (`true` default)
- Wikimedia Analytics records views per title, excluding redirects and former titles. With `follow_redirects: true`, redirects resolve to the canonical title (`redirected_from` reported) and a concurrent best-effort move-log check emits a `notice` if the alias was moved to that target on or after `start`, pointing to `follow_redirects: false` for pre-move views (check `wikipedia_get_revisions` edit comments to discover earlier titles). With `follow_redirects: false`, the title is normalized and script-converted without following redirects or running near-match fallback, and Analytics is queried even if the page no longer exists (with a missing-page `notice`). Returns `project`, `total`, `peak` (earliest date on ties; absent when empty), and verbatim `items[]` (`{ date, views }` — upstream may omit zero-view days or emit `views: 0`; no recorded views returns `items: []`, `total: 0`, and a notice)
- Check `notice` for incomplete days and months. Today in UTC is unfinished, future dates have no counts yet, and yesterday may still be loading. A daily row confirms that day’s count is available. For complete monthly counts, request whole months that have ended and check for publication lag
- Unavailable when `WIKIPEDIA_BASE_URL` points at a non-Wikimedia host (disabled at startup; direct calls fail `pageviews_unavailable`). Also fails `invalid_date_range`, `not_found`, `invalid_title`, or `invalid_language`

---

### `wikipedia_get_most_viewed` <sub>tool</sub>

- Takes optional `date` (`YYYY-MM-DD` UTC day from `2015-07-01` or completed `YYYY-MM` month from `2015-07`), `language` (default `"en"`), `access` (`"all-access"` default, `"desktop"`, `"mobile-app"`, `"mobile-web"` — no `agent` filter upstream), `limit` (default 25, clamped above 1,000 with a notice), and `offset` (default 0; follow `nextOffset` while `offset + articles.length < total`; an offset at or past `total` returns `articles: []` with a notice)
- Omitting `date` or passing `""` queries yesterday UTC and steps back up to two days on 404 (reported in `notice`), failing retryable `ServiceUnavailable` if all three days return 404. An explicit future date, today UTC before publication, an incomplete current month, or any explicit 404 fails `invalid_date_range`
- Returns `project`, `language`, `date`, `access`, `total`, optional `nextOffset`, and verbatim `articles[]` (`{ rank, title, views }`, underscores converted to spaces). Upstream returns up to 1,000 entries unfiltered — including `Main Page`, `Special:` pages (rejected as `invalid_title` by read tools), non-article namespaces, and bot-inflated entries — and may return fewer than 1,000 entries or tied ranks on mobile filters and smaller editions
- Unavailable when `WIKIPEDIA_BASE_URL` points at a non-Wikimedia host (disabled at startup; direct calls fail `pageviews_unavailable`). Also fails `invalid_date_range` or `invalid_language`

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Wikipedia-specific:

- Triple API integration — MediaWiki REST API (`/api/rest_v1/`) for summaries, Action API (`/w/api.php`) for search, current and historical articles/sections/references, revision history, geo search, and language links, and Wikimedia Analytics Pageviews API (`wikimedia.org`) for per-article readership counts and most-viewed rankings
- Retry and backoff on every required request, including the transient refusals (search too busy, rate-limited, read-only) the Action API returns inside an HTTP 200 body, with an upstream `Retry-After` honored and each request's retries bounded at 30 s. The best-effort description lookup on search results gets one short attempt; `User-Agent` header per Wikimedia API policy
- Every read path renders HTML through one renderer to the same plain-text shape — `== Heading ==` markers, list items as `- ` / `N.` lines kept at their nesting, superscripts kept, code fenced: full articles (current and historical) and individual sections from the parser's HTML, summaries from the REST `extract_html`. Parser HTML carries poems, fenced code, multi-column lists, wikitables, infoboxes, non-furniture unclassed tables, clade trees, ancestry (`ahnentafel`) and family tree (`tree-chart`) charts, `<= 30px` inline icon `alt` text, and `[chart omitted]` markers for visible `Module:Chart`, EasyTimeline, and Extension:Chart graphics. Footnote markers, reference lists, page furniture, and hidden Citation Style 1 maintenance messages (`CS1 maint: …`) are dropped on every path; `wikipedia_get_references` returns footnotes and Cite sub-references
- Every tool takes a `language` edition code (omitting it or passing `""` selects `en`, or the edition from an article URL). All eight title-taking read tools accept `*.wikipedia.org` article URLs (`https://`, `http://`, `//`, or schemeless `<edition>.wikipedia.org/`, desktop and `.m.` mobile; `/wiki/<title>`, `/<variant>/<title>`, `/w/index.php?title=<title>`), deriving `language`, optional `variant`, and `?oldid=` automatically while rejecting conflicting explicit inputs (with canonical-origin alias equivalence for `als`/`gsw`, `no`/`nb`, `be-tarask`/`be-x-old`, and `zh-yue`/`yue`; `?oldid=` is ignored with a tool-accurate notice on summary, languages, history and pageviews, and must match `to_revision_id` on comparisons). Plain titles such as `Wikipedia.org` and `AC/DC` pass through untouched, URL and plain-title forms are equivalent for cursor continuation, and fixed-host `WIKIPEDIA_BASE_URL` deployments validate the configured host, port, and base path. Title reads follow redirects, resolve alternate script spellings (`電磁感應` → `电磁感应`) on converting editions without adding redirect fields, and fall back once to MediaWiki's `nearmatch` lookup on letter-case, hyphen, or diacritic misses (reporting the matched title in `notice`; skipped on `wikipedia_get_pageviews` with `follow_redirects: false`)
- Language validation against a live edition registry built from the MediaWiki `action=sitematrix` endpoint (cached 24h) — catches structurally valid but nonexistent editions before they cause timeouts

Agent-friendly output:

- `page_type` on summaries discriminates `standard` / `disambiguation` / `mainpage` / `no-extract` — no string parsing needed — and article and section reads flag a disambiguation page the same way
- Summary, article, sections and references reads include a `revision_url` for the reported `revision_id`, unless `WIKIPEDIA_BASE_URL` is set. The link uses the resolved edition host, including `als.wikipedia.org` for `gsw`
- `wikibase_item` (Wikidata QID) on summaries and on search and nearby results enables direct cross-referencing with wikidata-mcp-server
- Article text, snippets, and titles are backslash-escaped on the way into the markdown `content[]` render, so an article that writes about markup or markdown syntax reads as itself instead of being interpreted by the client; `structuredContent` carries the same text unescaped. Fenced code blocks and table-row delimiters pass through unescaped, while table cells stay escaped. A nested list is fenced in `content[]` so its indentation survives a markdown read, and a notice that quotes a title or query is block-quoted and escaped there, raw in `structuredContent`
- `section_index` on table-of-contents entries links directly to the targeted-read parameter on `wikipedia_get_article`, index 0 included
- Titles MediaWiki cannot name a page with — `< > [ ] { }`, the `|` multi-title separator, percent escapes, magic tildes, relative paths — are refused before any request, with `invalid_title`; a trailing `#fragment` is accepted and resolves normally. Titles that name no page are refused with `invalid_title` on every read tool: `Special:` and `Media:` titles in any edition's spelling, special pages and files that do not exist, interwiki links such as `wikt:cat` or `fr:Chat`, and invalid entries such as `Talk:`
- Recovery hints on every error type — callers get actionable next steps (e.g., "use `wikipedia_search_articles` to find the correct title")

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http wikipedia-mcp-server https://wikipedia.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add wikipedia-mcp-server -- npx -y @cyanheads/wikipedia-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "wikipedia-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/wikipedia-mcp-server"]
    }
  }
}
```

No API key is required — Wikipedia's API is public. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---------|:------------|:--------|
| `WIKIPEDIA_USER_AGENT` | User-Agent header sent with every Wikimedia API request, built at runtime from the running server version. Customize for your deployment. | `wikipedia-mcp-server/<version> (https://github.com/cyanheads/wikipedia-mcp-server)` |
| `WIKIPEDIA_BASE_URL` | Optional single-instance override. Unset (default): compose per-language hosts, `language` selects the edition per call. Set to a full base URL (e.g. a private MediaWiki mirror): route every call at that one fixed host — `language` no longer varies it, and non-Wikimedia hosts disable `wikipedia_get_pageviews` and `wikipedia_get_most_viewed`. | *(unset)* |
| `WIKIPEDIA_ARTICLE_OVERFLOW_BYTES` | Byte budget above which a full-article read (`wikipedia_get_article` without `section_index`, unless `full_text` is `true`) returns a section outline instead of the full text. Tuned for this domain — ordinary articles stay whole; only genuine mega-articles (World War II ~86 KB, United States ~139 KB) outline. Section-targeted reads and `full_text: true` reads are unaffected. | `80000` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | Port for HTTP server. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto` (which resolves to `stateful`). Unset, the server runs `stateless`. | `stateless` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (RFC 5424). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). A relative path resolves against the application root, which for an installed server is the server package's own directory. | `<app-root>/logs` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). A secret inside a free-form value is not redacted. | `false` |
| `OTEL_ENABLED` | Enable OpenTelemetry instrumentation (spans, metrics, completion logs). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/wikipedia-mcp-server.git
  cd wikipedia-mcp-server && bun install
  cp .env.example .env   # optional: customize WIKIPEDIA_USER_AGENT or logging
  ```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http   # listens at http://localhost:3010/mcp (MCP_HTTP_PORT)
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker build -t wikipedia-mcp-server .
docker run --rm -p 3010:3010 wikipedia-mcp-server
```

The Dockerfile defaults to HTTP transport, stateless session mode, and logs to `/var/log/wikipedia-mcp-server`. To run the published image over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/wikipedia-mcp-server:latest"]`. OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:----------|:--------|
| `src/index.ts` | `createApp()` entry point — registers tools and inits the Wikipedia service. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`) — one file per tool. |
| `src/services/wikipedia` | WikipediaService — REST API, Action API, and Wikimedia Analytics Pageviews client with retry/backoff and language validation. |
| `skills/` | The published `wikipedia-guide` agent skill, served over MCP and shipped in the package. |
| `tests/` | Unit and integration tests mirroring `src/`. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools in `src/mcp-server/tools/definitions/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
