# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-12-30

Compare the wikitext of two Wikipedia revisions or see what changed in a single edit.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-12-29

Add wikipedia_get_most_viewed, UTC edit-count aggregation, FlaggedRevs pending-review metadata, and search last_edited timestamps, plus HTML rendering and CirrusSearch query fixes on mcp-ts-core 0.13.29

## [0.5.3](changelog/0.5.x/0.5.3.md) — 2026-12-23

Unified action=parse full reads, content warnings, article URL inputs, Cite sub-references, and revision tags

## [0.5.2](changelog/0.5.x/0.5.2.md) — 2026-12-22

Unclassed tables, inline icons, near-match, and full-text reads

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-12-15

Link to the Wikipedia revision behind a read and keep redirect context across table and footnote pages.

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-12-05

Add wikipedia_get_revisions, wikipedia_get_pageviews, historical revision_id reads, opt-in usage reports, and Serbian summary variant conversion alongside renderer and configuration fixes.

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-11-27 · ⚠️ Breaking

Four read tools take a script variant on zh, sr, and uz editions; table and footnote pages are sized by a caller limit; formulas the page serves as MathML read as linear text; wikipedia_get_sections no longer fails on pages with transcluded headings.

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-11-11

Lists keep their markers and nesting, get_languages classifies the editions you ask for, get_sections and get_article flag disambiguation pages, and search_articles returns up to 500 results per page.

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-10-29

Adds wikipedia_get_references for an article's footnotes and publishes the wikipedia-guide agent skill; URLs in content[] render as CommonMark links.

## [0.2.8](changelog/0.2.x/0.2.8.md) — 2026-10-24

Read omitted table rows and preserve scientific article structure.

## [0.2.7](changelog/0.2.x/0.2.7.md) — 2026-10-24

Read existing pages without summaries and follow verified section navigation.

## [0.2.6](changelog/0.2.x/0.2.6.md) — 2026-10-08

Framework 0.13.6 → 0.13.14: numeric strings and null optionals in tool arguments are repaired instead of rejected, error results carry a request ID and no longer expose stack traces or request context, and the server.json HTTP entry selects the HTTP transport.

## [0.2.5](changelog/0.2.x/0.2.5.md) — 2026-09-22

Transient Action API refusals arriving as an HTTP 200 error envelope now retry with the same backoff a 503 gets, honoring Retry-After and bounded at 30s per request

## [0.2.4](changelog/0.2.x/0.2.4.md) — 2026-09-22

wikipedia_get_article and wikipedia_get_summary keep superscripts and subscripts distinct, render code samples as fenced blocks and data tables as rows, and add citation fields (url, revision_id, last_modified)

## [0.2.3](changelog/0.2.x/0.2.3.md) — 2026-09-22

wikipedia_search_articles and wikipedia_search_nearby results gain short descriptions and Wikidata QIDs; search surfaces spelling suggestions; nearby's cap notice and coordinate-source description are corrected at the 500 ceiling

## [0.2.2](changelog/0.2.x/0.2.2.md) — 2026-09-17 · 🛡️ Security

Fix content[] rendering to escape upstream markdown/HTML (security); wikipedia_get_summary returns coordinates, URL, and revision; wikipedia_get_languages adds an editions filter

## [0.2.1](changelog/0.2.x/0.2.1.md) — 2026-09-17

Fix wikipedia_get_article/get_sections lead-section (section_index 0) handling; wikipedia_search_articles rejects invalid input and discloses its result window; four tools reject MediaWiki-illegal titles; adopt mcp-ts-core 0.13.3

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-09-17 · ⚠️ Breaking

Breaking: wikipedia_search renamed to wikipedia_search_articles; fix wikipedia_get_sections titles carrying raw tocdata markup; adopt mcp-ts-core 0.13.2

## [0.1.17](changelog/0.1.x/0.1.17.md) — 2026-08-25

Adopt mcp-ts-core 0.12.3's MCP SDK v2 migration (strict tool inputs, outputSchema error envelope, JSON Schema 2020-12); settle MCP_SESSION_MODE on stateless; bump Bun to 1.4.0

## [0.1.16](changelog/0.1.x/0.1.16.md) — 2026-07-29

Section-targeted reads no longer render sister-project, library-resource, portal-bar, and spoken-article boxes as prose

## [0.1.15](changelog/0.1.x/0.1.15.md) — 2026-07-29

Section-targeted reads now render the parser's HTML instead of wikitext, fixing hoisted headings, dropped inline templates, emptied layout-table sections, and duplicated math formulas; drops the wtf_wikipedia dependency

## [0.1.14](changelog/0.1.x/0.1.14.md) — 2026-07-29

Replace the hardcoded 227-code edition allowlist with a live sitematrix registry, fixing wrong-host langlinks, unresolved redirects in get_languages, and simple.wikipedia.org rejection; raise search_nearby limits to upstream bounds

## [0.1.13](changelog/0.1.x/0.1.13.md) — 2026-07-16

Add wikipedia_search offset pagination and wikipedia_get_article overflow-outline (WIKIPEDIA_ARTICLE_OVERFLOW_BYTES); fix pageid field wording that implied page IDs are tool inputs

## [0.1.12](changelog/0.1.x/0.1.12.md) — 2026-07-16

Resolve redirects in get_article/get_sections like get_summary; migrate get_sections to prop=tocdata; reject blank titles with typed not_found across four tools

## [0.1.11](changelog/0.1.x/0.1.11.md) — 2026-07-16

Wire WIKIPEDIA_BASE_URL as an optional single-instance override; add edition_code to wikipedia_get_languages; populate invalid_language data.reason for nonexistent editions; adopt mcp-ts-core ^0.10.14

## [0.1.10](changelog/0.1.x/0.1.10.md) — 2026-06-20

Adopt mcp-ts-core ^0.10.9; sync framework devcheck scripts and vendored skills — plugin-manifest packaging lint and a floating-dependency-specifier guard

## [0.1.9](changelog/0.1.x/0.1.9.md) — 2026-06-12

Adopt mcp-ts-core ^0.10.6; truncation disclosure in wikipedia_search_nearby; MCPB bundle cleaner and packaging-lint guards; explicit createApp identity; Docker healthcheck

## [0.1.8](changelog/0.1.x/0.1.8.md) — 2026-06-04

Fix invalid_section contract not populated when section_index exceeds article section count

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-06-02

mcp-ts-core ^0.9.16 → ^0.9.21: per-request log context fix, fetchWithTimeout secret-stripping, withRetry fail-fast on non-retryable errors; skill sync (api-mirror, orchestrations, 8 updated); release:github script; README client-config key renamed to package name

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-05-30

enrichment on wikipedia_search and wikipedia_search_nearby: query/filter echoes, result totals, and empty-result guidance in a typed enrichment block reaching both structuredContent and content[]; mcp-ts-core ^0.9.13 → ^0.9.16

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-05-28

mcp-ts-core ^0.9.9 → ^0.9.13: HTTP body cap, session-init gate, quieter auth-error logs, GET /mcp keywords; error code corrections; dep refresh

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-05-24

Drop tsx, align all scripts to bun-native execution; add funding block

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-05-24

Field-test fixes: not_found propagation, invalid section_index guard, negative/float input validation, tool-description improvements, service simplification.

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-05-24

Fix npm package scope to @cyanheads/wikipedia-mcp-server.

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-05-24

Launch release — full implementation of 6 Wikipedia tools, 41 tests, field-test fixes, and pre-launch polish.

## [0.1.0](changelog/0.1.x/0.1.0.md) — 2026-05-24

Initial release — 6 tools for Wikipedia search, summaries, article reading, section targeting, geo search, and language links.
