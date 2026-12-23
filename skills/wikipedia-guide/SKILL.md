---
name: wikipedia-guide
description: Gates and identifier chains for the wikipedia_* tools. Covers switching language editions without reusing titles, disambiguation pages, section numbers versus section_index, coverage that differs by edition, and the checks to run before calling something absent or sourced. Use when a wikipedia_* task crosses editions, reads past the summary, quotes a section, or has to cite or conclude absence.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.4"
---

## Scope

Wikipedia prose in every language edition: full-text search, summaries, current and historical section and full-article reads, geotagged articles near a coordinate, an article's interlanguage links, the footnotes it cites, edit history, and Wikimedia Analytics pageview counts. Keyless and read-only.

Each call reads one edition. No tool searches several editions at once, and none covers Wikidata statements or other Wikimedia projects. For structured facts, or to turn a QID into titles, hand the `wikibase_item` QID to a Wikidata tool. `wikipedia_get_pageviews` is unavailable when `WIKIPEDIA_BASE_URL` points at a non-Wikimedia host.

## Identifiers

| Identifier | Where it comes from | What to know |
|:--|:--|:--|
| Title | Search results, the resolved `title` of any read, `languages[].title` from wikipedia_get_languages | Belongs to one edition. The same spelling can name a different subject elsewhere: `Gift` is the present article on en (Q184303) and the poison article on de (Q40867) |
| Edition (`language`) | `edition_code` from wikipedia_get_languages | Simple English is `simple` |
| Script `variant` | The edition's own list: `zh-hans`, `zh-hant`, `zh-cn`, `zh-tw` on zh, `sr-ec` and `sr-el` on sr, `uz-latn` and `uz-cyrl` on uz, or the codes an `invalid_variant` error lists. On wikipedia_get_summary, wikipedia_get_article, wikipedia_get_sections, and wikipedia_get_references | Converts the returned text only; on wikipedia_get_summary, `extract` converts on every converting edition while `description` converts only where Wikidata carries a variant-specific entry (such as `zh`). `title` stays the stored one (`臺灣` under `zh-cn`), so it keeps chaining into other calls. Pass the edition as `language` and the script here: `language: "zh-cn"` fails. A cursor doesn't carry it, so pass it on every page. An edition without a converter, such as en, accepts none |
| `section_index` | `index` from wikipedia_get_sections, or the `(section_index: N)` labels on an outlined full read | Match the printed `number` to its `index` within the same revision. On `Seine` at revision `1384649318`, index 10 is section number "6". On an outlined full read, pass `full_text: true` instead if you need the full text in one call |
| `revision_id` | wikipedia_get_revisions, wikipedia_get_summary, wikipedia_get_article, wikipedia_get_sections or wikipedia_get_references | Pass to wikipedia_get_article, wikipedia_get_sections or wikipedia_get_references to read a historical revision. It must belong to the requested article (`revision_mismatch` otherwise). Historical article reads omit `last_modified` |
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
- *From an article:* current full reads omit infoboxes, data tables, `Module:Chart` graphics, reference lists, and some lists, and name any leaf sections left empty in `notice`. Read the relevant section (starting with section 0 for an infobox such as the one that gives the length and basin size of `Seine`), or call wikipedia_get_references for sources. Sections and historical full text mark a visible `div.chart` with `[chart omitted]`. Open the cited revision to inspect the chart before reporting a value.
- *Near a point:* geotags differ by edition. Within 500 m of central Rennes, fr returns more than twice as many geotagged articles as en. Search the local edition before calling an area thin.

**Don't attribute a claim to a source until you have matched it.** Section and full reads drop the reference markers, and a "References" section reads as its heading alone. wikipedia_get_references lists the footnotes the article cites, with citation text, `urls`, and `dois`, in pages of `limit` whole footnotes (25 by default, at most 500): follow `next_cursor` with the same title and language until it is absent, or pass a `limit` up to `total_references` (at most 500) to read the list in as few pages as it allows. A short citation such as "Galinsky 2012, pp. 75–76" carries `work_ids`, and `works` on that page holds the full citation. Bibliography entries no footnote points to are not listed, so read that section with wikipedia_get_article. The tool doesn't say which passage cites which source, so match the claim to an entry by its content, and check that its `revision_id` equals the revision of the text you quoted.

**Don't report `totalCount` as the number of articles on a topic.** It counts full-text matches: a search for `Mercury` reports tens of thousands.

**Read pageview boundaries carefully.** wikipedia_get_pageviews covers `2015-07-01` onward and tracks counts per title, excluding redirects and former titles. By default (`follow_redirects: true`), it resolves redirects and near-matches before querying Analytics and checks for page moves on or after `start`; check `notice` for a move warning (and check wikipedia_get_revisions edit comments for earlier titles), and pass `follow_redirects: false` to fetch views recorded under a former or missing title verbatim (which skips both redirect resolution and near-match lookup). Missing dates and even `total: 0` on an empty series do not establish that an article was absent. Analytics may omit zero-view days or return `views: 0`. For monthly totals, request at least one full calendar month. Mid-month bounds produce partial buckets dated `YYYY-MM-01`. Choose months that have ended and check `notice` for publication lag. Today is still in progress in UTC, and yesterday may still be loading.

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
- `prefix:` matches the start of a title, but punctuation is matched loosely: `prefix:Seine-` returns Seine-Saint-Denis and Seine-Maritime, and also "Seine fishing".
- Quote an exact phrase, and put `-` before a term to exclude it: adding `-Paris` to `"flood of 1910"` drops the matches that mention Paris.

`deepcat:` includes subcategories, so a match can be several topics away from the starting category. For example, `deepcat:"Rivers of France"` can reach biographies. Check `notice` for CirrusSearch warnings about partial category trees or ignored filters such as malformed `nearcoord:` coordinates. Use `incategory:"Rivers of France"` for direct members, or narrow the tree and try again.

### Tracing edit history and bisecting a passage

1. Call wikipedia_get_revisions, optionally narrowed by a UTC window. Edits have whole-second timestamps, so a valid subsecond interval can contain no possible edit time. Upstream reports no total edit count, so follow `next_cursor` until it is absent when counting edits in a window.
2. Inspect candidate revisions by passing `revision_id` to wikipedia_get_sections — section indices can shift across edits — then wikipedia_get_article or wikipedia_get_references.
3. Narrow the date window until adjacent `parent_id` → `revision_id` entries bracket when the passage or citation entered.
