---
name: wikipedia-guide
description: Gates and identifier chains for the wikipedia_* tools. Covers switching language editions without reusing titles, disambiguation pages, section numbers versus section_index, coverage that differs by edition, and the checks to run before calling something absent or sourced. Use when a wikipedia_* task crosses editions, reads past the summary, quotes a section, or has to cite or conclude absence.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.6"
---

## Scope

Wikipedia prose in every language edition: full-text search, summaries, current and historical section and full-article reads, geotagged articles near a coordinate, an article's interlanguage links, the footnotes it cites, edit history, and Wikimedia Analytics pageview counts and most-viewed rankings. Keyless and read-only.

Each call reads one edition. No tool searches several editions at once, and none covers Wikidata statements or other Wikimedia projects. For structured facts, or to turn a QID into titles, hand the `wikibase_item` QID to a Wikidata tool. `wikipedia_get_pageviews` and `wikipedia_get_most_viewed` are unavailable when `WIKIPEDIA_BASE_URL` points at a non-Wikimedia host.

## Identifiers

| Identifier | Where it comes from | What to know |
|:--|:--|:--|
| Title | Search results, the resolved `title` of any read, `languages[].title` from wikipedia_get_languages, or a Wikipedia article URL | Belongs to one edition. The same spelling can name a different subject elsewhere: `Gift` is the present article on en (Q184303) and the poison article on de (Q40867). All seven title-taking read tools accept `*.wikipedia.org` article URLs (`https://`, `http://`, `//`, or schemeless `<edition>.wikipedia.org/`, desktop or `.m.` mobile; `/wiki/<title>`, `/<variant>/<title>`, `/w/index.php?title=<title>`), deriving `language`, optional `variant`, and `?oldid=` automatically (conflicting explicit inputs fail; `?oldid=` is ignored with a notice on summary, languages, revisions, and pageviews). Plain titles such as `Wikipedia.org` and `AC/DC` pass through untouched, and URL and plain-title forms are equivalent for cursor continuation |
| Edition (`language`) | `edition_code` from wikipedia_get_languages | Simple English is `simple`. Canonical-origin aliases (`als`/`gsw`, `no`/`nb`, `be-tarask`/`be-x-old`, `zh-yue`/`yue`) match each other when paired with a URL |
| Script `variant` | The edition's own list: `zh-hans`, `zh-hant`, `zh-cn`, `zh-tw` on zh, `sr-ec` and `sr-el` on sr, `uz-latn` and `uz-cyrl` on uz, or the codes an `invalid_variant` error lists. On wikipedia_get_summary, wikipedia_get_article, wikipedia_get_sections, and wikipedia_get_references | Converts the returned text only; on wikipedia_get_summary, `extract` converts on every converting edition while `description` converts only where Wikidata carries a variant-specific entry (such as `zh`). `title` stays the stored one (`臺灣` under `zh-cn`), so it keeps chaining into other calls. Pass the edition as `language` and the script here: `language: "zh-cn"` fails. A variant-path URL (e.g. `/zh-cn/…`) supplies `variant` automatically and must match if `variant` is also given. A cursor doesn't carry it, so pass it on every page. An edition without a converter, such as en, accepts none |
| `section_index` | `index` from wikipedia_get_sections, or the `(section_index: N)` labels on an outlined full read | Match the printed `number` to its `index` within the same revision. On `Seine` at revision `1384649318`, index 10 is section number "6". On an outlined full read, pass `full_text: true` instead if you need the full text in one call |
| `revision_id` | wikipedia_get_revisions, wikipedia_get_summary, wikipedia_get_article, wikipedia_get_sections or wikipedia_get_references | Pass to wikipedia_get_article, wikipedia_get_sections or wikipedia_get_references to read a historical revision (or pass a `?oldid=` URL; both must match if supplied). It must belong to the requested article (`revision_mismatch` otherwise). Historical article reads omit `last_modified` |
| QID (`wikibase_item`) | wikipedia_get_summary, search results, and nearby results, each when present | Compare it across editions (`Seine` is Q1471 on en, fr, and simple). A title or query treats a QID as text. For example, `Q42` as an English title leads to a disambiguation page with QID Q28309063 |
| Coordinates | `latitude`/`longitude` on wikipedia_get_summary | Geotags belong to each edition's article. `Seine` has them on en but not on fr |

## Gates

**Never carry a title across editions.** Get the target edition's title from wikipedia_get_languages. If you found it by searching that edition instead, check that its `wikibase_item` matches the source article's before treating it as the same subject.

**Check `page_type` before reading an ambiguous title in depth.** A `disambiguation` result lists possible subjects. For example, `Mercury` has sections for Companies, Computing, Film and television, and more. Summaries name the page type. Article and section reads flag disambiguation pages only. If a notice says the check failed, use wikipedia_get_summary for the current page or wikipedia_get_sections with the same `revision_id` for a pinned read. To pick the intended article, use either route below.
- Read the disambiguation page's sections. Each candidate is a line starting with `- `, title first ("- Mercury Drug, a Philippine pharmacy chain").
- Or search. On en, the disambiguation page's own result carries the description "Topics referred to by the same term", and the other results' descriptions separate the candidates.

Confirm your pick with wikipedia_get_summary.

**Match section numbers to indices.** When a user or a source names "section 6" or "§4.1", find the row whose `number` matches in wikipedia_get_sections and pass that row’s `index`. If the number is missing, check the revision and the notice about transcluded headings. They have no `index` of their own. On `New Glenn` at revision `1389444271`, read 6.1 (index 15) to get the contents of the omitted 6.1.1 heading.

**Run these checks before reporting something absent:**
- *From Wikipedia:* title-taking tools already fall back once to MediaWiki's near-match lookup for letter-case, hyphen, and diacritic mismatches (reporting the match in `notice`), so a `not_found` means neither an exact title nor a near-match exists — search next. Then search the edition of the subject's own language, because coverage differs by edition. `Place de la Mairie (Rennes)` has a fr article but no en one, and an en search for it returns only other pages, such as `Rennes` and `Hôtel de Ville, Rennes`.
- *From a language edition:* wikipedia_get_languages puts the queried edition in `source_editions` when requested (`Python (programming language)` on en with `editions: ["en"]` gives `source_editions: ["en"]`). A code in `unknown_editions` names no Wikipedia edition. Correct it (`jp` → `ja`) and ask again. `missing` means no link was found. If the edition registry is unavailable, unchecked codes can land there too. Verify the code and search the target edition before concluding the article is absent.
- *From an article:* current and historical full reads render the same parser HTML as section reads (poems, fenced code, multi-column lists, infoboxes, wikitables, non-furniture unclassed tables, clade trees, ancestry/tree charts, inline icons, and `[chart omitted]` markers). Outer wikitables and infoboxes over 40,000 bytes are omitted (`[table omitted: N rows — call with section_index to read]` on full reads; `[table omitted: N rows (table T)]` on section reads) — read the section with `table_index` to inspect them. Reference lists are always omitted; call wikipedia_get_references for sources. Visible `Module:Chart` (`div.chart`), EasyTimeline (`div.timeline-wrapper`), and Extension:Chart (`<wiki-chart>`) graphics render as `[chart omitted]` across both section and full reads (including inside table cells, keeping sibling captions such as `div.thumbcaption`). Open `revision_url` to inspect the chart before reporting a value.
- *Near a point:* geotags differ by edition. Within 500 m of central Rennes, fr returns more than twice as many geotagged articles as en. Search the local edition before calling an area thin. When wikipedia_search_nearby hits its 500-result ceiling or you need keyword filtering, switch to wikipedia_search_articles with `nearcoord:<radius>m,<lat>,<lon>` (relevance-ordered without distances, paging up to 10,000 results), or sweep narrower radii for distance-ordered coverage.

**Check `warnings` on wikipedia_get_article for disputed or flagged content.** Recognized English Wikipedia content-warning banners (`ambox-speedy`, `ambox-delete`, `ambox-content`, `ambox-move`, with `Multiple issues` unwrapped; excluding `ambox-style`, `ambox-notice`, and `ambox-protection`) surface in the optional `warnings` array across full, historical, outline, section, and table reads (omitted when empty). Absence of `warnings` does not mean the text is verified, non-English banner classes are not parsed, and reading a non-lead section does not carry article-level banners — read `section_index: 0` for those.

**Check `pending_review` on current reads for unreviewed edits on FlaggedRevs editions.** On FlaggedRevs editions (such as `de`, `ru`, `pl`, and protected `en` pages), current reads from wikipedia_get_article, wikipedia_get_sections, and wikipedia_get_references return optional `pending_review` when the returned revision includes unreviewed edits newer than the latest reviewed revision (historical reads omit it). Pass `pending_review.reviewed_revision_id` as `revision_id` to read the reviewed text, and expect wikipedia_get_summary to lag wikipedia_get_article while edits are pending because the summary service serves the newest reviewed revision.

**Don't attribute a claim to a source until you have matched it.** Section and full reads drop the reference markers, and a "References" section reads as its heading alone. wikipedia_get_references lists the footnotes the article cites, with citation text, `urls`, and `dois`, in pages of `limit` whole footnotes (25 by default, at most 500): follow `next_cursor` with the same title and language until it is absent, or pass a `limit` up to `total_references` (at most 500) to read the list in as few pages as it allows. Cite sub-references (markers such as `31.1` or `a.1`) appear in document order as their own entries carrying `parent` (the enclosing source's text, links, DOIs, `work_ids`, and when cited directly `id` and `label`), inherit their list's `group`, and resolve `parent.work_ids` into `works` on the same page even across page boundaries or when the parent has no standalone `id`. A short citation such as "Galinsky 2012, pp. 75–76" carries `work_ids`, and `works` on that page holds the full citation. Bibliography entries no footnote points to are not listed, so read that section with wikipedia_get_article. The tool doesn't say which passage cites which source, so match the claim to an entry by its content, and check that its `revision_id` equals the revision of the text you quoted.

**Don't report `totalCount` as the number of articles on a topic.** It counts full-text matches: a search for `Mercury` reports tens of thousands.

**Read pageview boundaries carefully.** wikipedia_get_pageviews covers `2015-07-01` onward and tracks counts per title, excluding redirects and former titles. By default (`follow_redirects: true`), it resolves redirects and near-matches before querying Analytics and checks for page moves on or after `start`; check `notice` for a move warning (and check wikipedia_get_revisions edit comments for earlier titles), and pass `follow_redirects: false` to fetch views recorded under a former or missing title verbatim (which skips both redirect resolution and near-match lookup). Missing dates and even `total: 0` on an empty series do not establish that an article was absent. Analytics may omit zero-view days or return `views: 0`. For monthly totals, request at least one full calendar month. Mid-month bounds produce partial buckets dated `YYYY-MM-01`. Choose months that have ended and check `notice` for publication lag. Today is still in progress in UTC, and yesterday may still be loading. wikipedia_get_most_viewed covers the same dataset for a single UTC day or completed month (omitting the date tries yesterday UTC and steps back up to two days on 404, while explicit unpublished days or an incomplete current month fail `invalid_date_range`) and returns up to 1,000 unfiltered entries with no `agent` filter upstream — expect `Main Page`, `Special:` pages (rejected as `invalid_title` by read tools), non-article namespaces, bot-inflated entries, fewer than 1,000 entries on mobile filters or smaller editions, and tied ranks.

## Workflows

### Reading another edition's article

1. Call wikipedia_get_languages with the source title and `editions` set to the target code. Take the target `title` and `edition_code` from it.
2. Call wikipedia_get_sections, then wikipedia_get_article with a `section_index`, both in that edition. Headings come back in that edition's language, except the lead entry, which is always "Introduction".
3. Cite `revision_url` from the read you quote. The edition code can differ from the host (`gsw` uses `als.wikipedia.org`). A fixed `WIKIPEDIA_BASE_URL` disables generated permalinks.

If the target code comes back under `missing`, search the target edition before you report that it has no article. Then apply the QID check to any match.

### Checking a claim against an article

Find the section with wikipedia_get_sections and read it. If the article has no section on the topic, read the lead (section 0) or narrow with search. Quote the text and cite that read’s `revision_url` when present. The canonical `url` follows the current page. To check the source behind it, follow the matching gate above with wikipedia_get_references. If no entry clearly supports the claim, say so rather than picking the nearest one.

### Narrowing a search

Operators combine with AND in one query:
- `intitle:bridge incategory:"Bridges in Paris"` matches only titles containing "bridge" in that category. wikipedia_get_sections returns an article's `categories`; pass one as `incategory:"<name>"`.
- `linksto:"Title"` finds articles that link to a given page.
- `nearcoord:<radius>m,<lat>,<lon>` finds geotagged articles near a coordinate, ordered by relevance (without distances), paging up to 10,000 results and combinable with keywords — also suggested by wikipedia_search_nearby's capped notice.
- `prefix:` matches the start of a title, but punctuation is matched loosely: `prefix:Seine-` returns Seine-Saint-Denis and Seine-Maritime, and also "Seine fishing".
- Quote an exact phrase, and put `-` before a term to exclude it: adding `-Paris` to `"flood of 1910"` drops the matches that mention Paris.

`deepcat:` includes subcategories, so a match can be several topics away from the starting category. For example, `deepcat:"Rivers of France"` can reach biographies. Check `notice` for CirrusSearch warnings about partial category trees or ignored filters such as malformed `nearcoord:` coordinates. Use `incategory:"Rivers of France"` for direct members, or narrow the tree and try again.

### Tracing edit history and bisecting a passage

1. Call wikipedia_get_revisions, optionally narrowed by a UTC window. Edits have whole-second timestamps, so a valid subsecond interval can contain no possible edit time. To count edits per UTC day or month without fetching individual rows, pass `count_by` (`"day"` or `"month"` — up to 20 timestamp requests / 10,000 edits per call, emitting `next_cursor` at a clean UTC period boundary or mid-period with a notice when one period exceeds the cap). Each revision's optional `tags` array carries open wiki-defined MediaWiki change tags (such as `mw-reverted`, `mw-undo`, `mw-rollback`, `mw-manual-revert`, omitted when empty and preserved on revision-deleted rows); absence of `mw-reverted` does not prove an edit survived, especially on pre-2020 revisions.
2. Inspect candidate revisions by passing `revision_id` to wikipedia_get_sections — section indices can shift across edits — then wikipedia_get_article or wikipedia_get_references.
3. Narrow the date window until adjacent `parent_id` → `revision_id` entries bracket when the passage or citation entered.
