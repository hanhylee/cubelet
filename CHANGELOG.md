# Changelog

All notable changes to `cubelet` are documented in this file.

## [1.0.3] - 2026-12-23

- Add npm package metadata (`repository`, `homepage`, `bugs`, `author`).
- Add `README.md` install guide, 3-tool MCP integration snippet, driver examples (D1, Turso/LibSQL, `better-sqlite3`, Bun), Drizzle/YAML snippets, and badges.
- Add runnable `examples/quickstart.ts` demonstrating CTE fan-out prevention, tenant RLS, and MCP dispatch.
- Add `--require-types` / `prepublishOnly` guard in `scripts/build.ts` so npm publishes always emit `.d.ts` declarations.
- Add GitHub Actions CI workflow verifying Bun typecheck/tests/build, the quickstart example, and Node.js ESM exports.

## [1.0.2] - 2026-12-22

- Add `fromTables` dynamic table builder with hyphenated table name support and bounded measures.
- Add curated `views` with allowlists, non-removable default filters, inherited + view RLS, and opt-in `budgets.maxTables`.
- Add `engine.load()` returning public-safe `ResultSet`, tenant-isolated `CacheAdapter` (`createMemoryCache`), and browser-safe `cubelet/client` (`tablePivot`, `chartPivot`, `series`, runtime validators).

## [1.0.1] - 2026-12-22

- Rename package to `cubelet` and publish to npm.

## [1.0.0] - 2026-12-22

- Initial release: zero-dependency TypeScript semantic layer and SQLite analytical query compiler with CTE fan-out guards, Cloudflare D1 parameter/expression budgets (`json_each` compression), fail-closed tenant RLS, `cubelet/drivers`, `cubelet/drizzle`, `cubelet/yaml`, and 3-tool MCP catalog/dispatcher.
