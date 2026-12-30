# wikipedia-mcp-server - Directory Structure

Generated on: 2026-12-30 08:50:44

```text
wikipedia-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── wikipedia-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── index.ts
│   │       │   ├── wikipedia-compare-revisions.tool.ts
│   │       │   ├── wikipedia-get-article.tool.ts
│   │       │   ├── wikipedia-get-languages.tool.ts
│   │       │   ├── wikipedia-get-most-viewed.tool.ts
│   │       │   ├── wikipedia-get-pageviews.tool.ts
│   │       │   ├── wikipedia-get-references.tool.ts
│   │       │   ├── wikipedia-get-revisions.tool.ts
│   │       │   ├── wikipedia-get-sections.tool.ts
│   │       │   ├── wikipedia-get-summary.tool.ts
│   │       │   ├── wikipedia-search-articles.tool.ts
│   │       │   └── wikipedia-search-nearby.tool.ts
│   │       └── utils/
│   │           ├── escape-markdown.ts
│   │           ├── language-input.ts
│   │           ├── revision-id.ts
│   │           ├── script-variant.ts
│   │           └── title-url.ts
│   ├── services/
│   │   └── wikipedia/
│   │       ├── content-warnings.ts
│   │       ├── inline-style.ts
│   │       ├── mathml.ts
│   │       ├── pageviews.ts
│   │       ├── revision-comparison.ts
│   │       ├── revisions.ts
│   │       ├── search-query.ts
│   │       ├── text-blocks.ts
│   │       ├── text-characters.ts
│   │       ├── types.ts
│   │       └── wikipedia-service.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── fixtures/
│   │   ├── formulas/
│   │   │   ├── euler-identity-extract.json
│   │   │   ├── euler-identity-s0.json
│   │   │   ├── formulas.json
│   │   │   └── inline-formatting.json
│   │   ├── lists/
│   │   │   ├── late-show-top-ten-list-s2.json
│   │   │   ├── mercury-summary.json
│   │   │   ├── messiah-handel-s14.json
│   │   │   ├── multiple-sclerosis-s22.json
│   │   │   ├── outline-of-geography-extract.json
│   │   │   ├── outline-of-geography-s8.json
│   │   │   ├── tree-traversal-s10.json
│   │   │   ├── tree-traversal-s3.json
│   │   │   ├── twelve-step-program-s3.json
│   │   │   └── world-heritage-site-s6.json
│   │   ├── references/
│   │   │   ├── anne-hathaway.json
│   │   │   ├── augustus.json
│   │   │   ├── barack-obama.json
│   │   │   ├── districts-of-algeria.json
│   │   │   ├── fr-seine.json
│   │   │   ├── seine.json
│   │   │   └── simple-seine.json
│   │   └── tables/
│   │       ├── noprint-and-portals.json
│   │       └── unclassed-and-icons.json
│   ├── helpers/
│   │   ├── commonmark.ts
│   │   ├── cpu-growth.ts
│   │   ├── list-fixtures.ts
│   │   ├── wikipedia-service-mock.ts
│   │   └── zh-variants.ts
│   ├── mcp-server/
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── wikipedia-compare-revisions.tool.test.ts
│   │       │   ├── wikipedia-get-article.tool.test.ts
│   │       │   ├── wikipedia-get-languages.tool.test.ts
│   │       │   ├── wikipedia-get-most-viewed.tool.test.ts
│   │       │   ├── wikipedia-get-pageviews.tool.test.ts
│   │       │   ├── wikipedia-get-references.tool.test.ts
│   │       │   ├── wikipedia-get-revisions.tool.test.ts
│   │       │   ├── wikipedia-get-sections.tool.test.ts
│   │       │   ├── wikipedia-get-summary.tool.test.ts
│   │       │   ├── wikipedia-read-search-contracts.tool.test.ts
│   │       │   ├── wikipedia-search-articles.tool.test.ts
│   │       │   └── wikipedia-search-nearby.tool.test.ts
│   │       └── utils/
│   │           ├── escape-markdown.test.ts
│   │           ├── script-variant.test.ts
│   │           └── title-url.test.ts
│   ├── prompts/
│   ├── resources/
│   ├── scripts/
│   │   └── agent-doc-entry.test.ts
│   ├── services/
│   │   └── wikipedia/
│   │       ├── content-warnings.test.ts
│   │       ├── historical-revisions.test.ts
│   │       ├── inline-style.test.ts
│   │       ├── mathml.test.ts
│   │       ├── near-match-title.test.ts
│   │       ├── pageviews.test.ts
│   │       ├── revision-comparison.test.ts
│   │       ├── revisions.test.ts
│   │       ├── search-query.test.ts
│   │       ├── text-blocks.test.ts
│   │       ├── text-characters.test.ts
│   │       ├── title-conversion.test.ts
│   │       └── wikipedia-service.test.ts
│   └── tools/
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
