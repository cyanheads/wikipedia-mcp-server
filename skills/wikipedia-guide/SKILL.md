---
name: wikipedia-guide
description: Gates and identifier chains for the wikipedia_* tools. Covers switching language editions without reusing titles, disambiguation pages, section numbers versus section_index, coverage that differs by edition, and the checks to run before calling something absent or sourced. Use when a wikipedia_* task crosses editions, reads past the summary, quotes a section, or has to cite or conclude absence.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.2"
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
| `section_index` | `index` from wikipedia_get_sections, or the `(section_index: N)` labels on an outlined full read | Not the `number` column. On `Seine`, index 10 is section number "6" |
| `revision_id` | wikipedia_get_revisions, or any read tool | Pass to wikipedia_get_article, wikipedia_get_sections, or wikipedia_get_references to read a historical revision. Must belong to the requested article (`revision_mismatch` otherwise); historical article reads omit `last_modified` |
| QID (`wikibase_item`) | wikipedia_get_summary, search results, and nearby results, each when present | The same across editions (`Seine` is Q1471 on en, fr, and simple). Output only: as a title it fails `not_found`, and as a query it matches nothing |
| Coordinates | `latitude`/`longitude` on wikipedia_get_summary | Geotags belong to each edition's article. `Seine` has them on en but not on fr |

## Gates

**Never carry a title across editions.** Get the target edition's title from wikipedia_get_languages. If you found it by searching that edition instead, check that its `wikibase_item` matches the source article's before treating it as the same subject.

**Check `page_type` before reading an ambiguous title in depth.** wikipedia_get_summary, wikipedia_get_sections, and wikipedia_get_article report `page_type: "disambiguation"` on a disambiguation page and omit the field otherwise, but the page still reads like an article: `Mercury` returns dozens of "sections" (Companies, Computing, Film and television …). A read whose notice says the page type could not be checked is unflagged, not cleared: call wikipedia_get_summary. To pick the intended article:
- Read the disambiguation page's sections. Each candidate is a line starting with `- `, title first ("- Mercury Drug, a Philippine pharmacy chain").
- Or search. On en, the disambiguation page's own result carries the description "Topics referred to by the same term", and the other results' descriptions separate the candidates.

Confirm your pick with wikipedia_get_summary.

**Treat "section N" as a number, not an index.** When a user or a source names "section 6" or "§4.1", find the row whose `number` matches in wikipedia_get_sections and pass that row's `index`. A number the list lacks is a heading transcluded from another page, which has no `index` of its own and is left out with a count notice: it is read through the listed row above it. On `New Glenn`, "6.1.1" is missing and its text sits inside the row for 6.1 (index 15).

**Run these checks before reporting something absent:**
- *From Wikipedia:* a `not_found` on a guessed title only means that title doesn't exist, so search next. Then search the edition of the subject's own language, because coverage differs by edition. `Place de la Mairie (Rennes)` has a fr article but no en one, and an en search for it returns only other pages, such as `Rennes` and `Hôtel de Ville, Rennes`.
- *From a language edition:* wikipedia_get_languages lists the queried edition itself under `source_editions` when you include it in `editions` (`Python (programming language)` on en with `editions: ["en"]` gives `source_editions: ["en"]`), never under `missing`, and the queried edition is never in `languages`. A code under `unknown_editions` names no Wikipedia edition (`jp` for `ja`), so it says nothing about the article: correct it and ask again. Only `missing` means the edition has no article for the title.
- *From an article:* a full read leaves out infoboxes, data tables, and some lists. On `Seine`, the full read has no infobox (its length and basin size are only in section 0), and the "In art" section read lists 27 artists where the full read lists none. Read the section before saying the article doesn't state something, and read section 0 for the infobox.
- *Near a point:* geotags differ by edition. Within 500 m of central Rennes, fr returns more than twice as many geotagged articles as en. Search the local edition before calling an area thin.

**Don't attribute a claim to a source until you have matched it.** Section and full reads drop the reference markers, and a "References" section reads as its heading alone. wikipedia_get_references lists the footnotes the article cites, with citation text, `urls`, and `dois`, in pages of `limit` whole footnotes (25 by default, at most 500): follow `next_cursor` with the same title and language until it is absent, or pass a `limit` up to `total_references` (at most 500) to read the list in as few pages as it allows. A short citation such as "Galinsky 2012, pp. 75–76" carries `work_ids`, and `works` on that page holds the full citation. Bibliography entries no footnote points to are not listed, so read that section with wikipedia_get_article. The tool doesn't say which passage cites which source, so match the claim to an entry by its content, and check that its `revision_id` equals the revision of the text you quoted.

**Don't report `totalCount` as the number of articles on a topic.** It counts full-text matches: a search for `Mercury` reports tens of thousands.

**Read pageview boundaries carefully.** wikipedia_get_pageviews covers `2015-07-01` onward and resolves redirects to the canonical title before querying Analytics (unavailable when `WIKIPEDIA_BASE_URL` targets a non-Wikimedia host). Upstream may omit zero-view days or emit `views: 0`, so missing dates or an empty result (`total: 0`) do not mean the article is absent. Monthly buckets require at least one complete calendar month, and mid-month bounds return partial-month totals stamped `YYYY-MM-01` — align to the first and last days of a month for complete counts.

## Workflows

### Reading another edition's article

1. Call wikipedia_get_languages with the source title and `editions` set to the target code. Take the target `title` and `edition_code` from it.
2. Call wikipedia_get_sections, then wikipedia_get_article with a `section_index`, both in that edition. Headings come back in that edition's language, except the lead entry, which is always "Introduction".
3. Cite the edition you read. The permalink host is that edition's, never en's.

If the target code comes back under `missing`, search the target edition before you report that it has no article. Then apply the QID check to any match.

### Checking a claim against an article

Find the section with wikipedia_get_sections and read it. If the article has no section on the topic, read the lead (section 0) or narrow with search. Quote the text and cite the permalink of that read. To check the source behind it, follow the matching gate above with wikipedia_get_references. If no entry clearly supports the claim, say so rather than picking the nearest one.

### Narrowing a search

Operators combine with AND in one query:
- `intitle:bridge incategory:"Bridges in Paris"` matches only titles containing "bridge" in that category. wikipedia_get_sections returns an article's `categories`; pass one as `incategory:"<name>"`.
- `prefix:` matches the start of a title, but punctuation is matched loosely: `prefix:Seine-` returns Seine-Saint-Denis and Seine-Maritime, and also "Seine fishing".
- Quote an exact phrase, and put `-` before a term to exclude it: adding `-Paris` to `"flood of 1910"` drops the matches that mention Paris.

`deepcat:` searches a category together with its subcategories, and it works on a small tree: `deepcat:"Bridges in Paris"` returns Paris bridges, led by Pont Neuf. On a large tree it fails silently and gives no notice: `deepcat:"Rivers of France"` returned tens of thousands of matches led by "Karl Marx". If the top results don't fit the operator, drop it. `incategory:` on the same category returns its rivers, led by the Rhine, Seine, and Rhône.

### Tracing edit history and bisecting a passage

1. Call wikipedia_get_revisions, optionally narrowed by a UTC window. Upstream reports no total edit count, so follow `next_cursor` until it is absent when counting edits in a window.
2. Inspect candidate revisions by passing `revision_id` to wikipedia_get_sections — section indices can shift across edits — then wikipedia_get_article or wikipedia_get_references.
3. Narrow the date window until adjacent `parent_id` → `revision_id` entries bracket when the passage or citation entered.
