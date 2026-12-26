# Changelog

All notable changes to `cubelet` are documented in this file.

## [1.0.4] - 2026-12-26

- Enforce `hidden: true` across both the query compiler (`PolicyError` on direct, `via:`, dotted, derived-measure, and view query slots while keeping internal `defaultFilters`, measure filters, and RLS `PolicyHook`s permitted) and catalog (`describeCatalog`, `describeModel`, `describeView`, `listModelSummaries`, `listViewSummaries` strip transitively hidden fields unless `includeHidden: true`).
- Compile joined target model `defaultFilters` natively into `LEFT JOIN ... ON` clauses and `one_to_many` pre-aggregation CTE `WHERE` clauses, failing closed with `PolicyError` if a joined model's `defaultFilters` traverse another relation or `via:` projection.
- Add `allowDisableDefaultFilters?: boolean` to `CompileOptions` (default `true`; rejects `includeDefaultFilters: false` with `PolicyError` when `false`).
- Add monotonic `mergeOverlays(base, override)` helper (`hidden: true` preservation, AND-appended filters, view allowlist narrowing, `Math.min` `maxLimit`, and rejection of view retargeting, filtered-measure replacement, and relation rebinding).
- Add structured `didYouMean?: readonly string[]` suggestions on `CubeletError` (auto-populated on unknown models, views, dimensions, measures, relations, and operators without leaking hidden fields) and export `suggestIdentifiers()`.
- Export `resolveDimensionType(schema, modelOrView, fieldRef, options?)` and expose `engine.resolveDimensionType(...)`.
- Deep-freeze `CompiledQuery` (`sql`, `params`, `meta`, `outputColumns`, and `enumLabels`) so compiled plans are immutable after compilation.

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
