# cubelet

[![npm version](https://img.shields.io/npm/v/cubelet.svg)](https://www.npmjs.com/package/cubelet)
[![CI](https://github.com/hanhylee/cubelet/actions/workflows/ci.yml/badge.svg)](https://github.com/hanhylee/cubelet/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/cubelet.svg)](./LICENSE)
[![dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](./package.json)

**Zero-dependency TypeScript semantic layer and safe SQLite analytical query compiler** for AI agents, dashboards, Bun, Cloudflare D1, `better-sqlite3`, and LibSQL/Turso.

`cubelet` compiles structured JSON queries into single-statement, parameterized, fan-out-safe SQLite SQL — without running a separate semantic server like Cube.

## Install

```bash
npm install cubelet
# or
bun add cubelet
# or
pnpm add cubelet
```

Requires Node.js `>=20`, Bun, or Cloudflare Workers/D1. Zero runtime dependencies.

## Why `cubelet`?

1. **No metric or join drift:** Central declarative definitions for dimensions, measures, derived ratios (`NULLIF`-guarded), time grains, default filters, and relations.
2. **Fan-out prevention by default:** Querying measures across `one_to_many` relations automatically pre-aggregates the child grain in a `WITH` CTE (including exact weighted `avg`) so parent sums are never multiplied by child rows.
3. **Cloudflare D1 & SQLite ceilings built in:** Enforces configurable bind-parameter (`<= 80`, hard cap `100`), expression-depth (`<= 64`, hard cap `100`), filter-nesting, join-hop, and row-limit budgets at compile time, automatically compressing large `in`/`not_in` lists into a single `IN (SELECT value FROM json_each(?))` parameter.
4. **Fail-closed tenant RLS & governance:** Models with a `policy(ctx)` hook inject tenant predicates into the base scan, joined `LEFT JOIN ... ON` clauses, and pre-aggregation CTEs — refusing queries when context is missing or denied. `hidden: true` fields are blocked transitively across query slots and catalog snapshots, joined `defaultFilters` are compiled natively into `LEFT JOIN ... ON` and CTE `WHERE`, `allowDisableDefaultFilters: false` locks down `includeDefaultFilters: false`, and `mergeOverlays(base, override)` merges overlays monotonically without weakening governance.
5. **Agent & MCP native:** Emits compact catalog JSON (units, enum labels, time grains, relations), `resolveDimensionType()`, structured `CubeletError.didYouMean` typo recovery (`suggestIdentifiers()`), and ready-to-mount MCP tool definitions (`list_models`, `describe_model`, `query_metrics`) with a built-in dispatcher.
6. **Logical-to-physical table mapping:** Pass `resolveTable(logicalName)` when physical SQLite tables use generated/hashed names (e.g. `t_<uuid>`).

## Quickstart (TypeScript Builder)

```ts
import { Database } from "bun:sqlite";
import { createEngine, defineModel, defineSchema } from "cubelet";
import { bunSqliteDriver } from "cubelet/drivers";

const customers = defineModel({
  name: "customers",
  table: "customers",
  primaryKey: "id",
  dimensions: {
    country: { column: "country", type: "string", enum: ["US", "CA", "GB"] },
    tier: { column: "tier", type: "string" },
  },
  measures: {
    customerCount: { type: "count" },
  },
  policy: (ctx: { orgId: string }) => ({ field: "org_id", op: "eq", value: ctx.orgId }),
});

const orders = defineModel({
  name: "orders",
  table: "orders",
  primaryKey: "id",
  dimensions: {
    status: { column: "status", type: "string", enum: ["paid", "refunded"] },
    createdAt: {
      column: "created_at",
      type: "time",
      storage: "iso8601", // or "unix_s" | "unix_ms"
      grains: ["day", "week", "month", "quarter"],
    },
    country: { via: "customer.country" },
  },
  measures: {
    orderCount: { type: "count" },
    revenue: { type: "sum", column: "amount_cents", unit: "usd_cents" },
    aov: { type: "derived", expr: "revenue / orderCount", unit: "usd_cents" },
  },
  relations: {
    customer: { target: "customers", type: "many_to_one", on: ["customer_id", "id"] },
  },
  policy: (ctx: { orgId: string }) => ({ field: "org_id", op: "eq", value: ctx.orgId }),
});

const schema = defineSchema({ models: [customers, orders] });
const engine = createEngine({ schema, executor: bunSqliteDriver(new Database("app.db")) });

const { rows, meta } = await engine.query(
  {
    model: "orders",
    dimensions: ["customer.tier"],
    timeDimension: "createdAt",
    timeGrain: "week",
    measures: ["revenue", "orderCount", "aov"],
    filters: [{ field: "country", op: "in", value: ["US", "CA"] }],
    sort: [{ field: "revenue", dir: "desc" }],
    limit: 100,
  },
  { context: { orgId: "org_123" } },
);
```

## 3-Tool MCP Integration for AI Agents

Mount `list_models`, `describe_model`, and `query_metrics` directly onto any MCP server — compact JSON schemas (~879 tokens for 3 models) with tenant context enforced at dispatch time:

```ts
// 1. Register tool schemas with your MCP server
const tools = engine.toMcpTools({ prefix: "analytics_" });
// -> ["analytics_list_models", "analytics_describe_model", "analytics_query_metrics"]

// 2. Dispatch incoming MCP tool calls with authenticated tenant context
const result = await engine.handleMcpToolCall(
  "analytics_query_metrics",
  {
    model: "orders",
    dimensions: ["customer.tier"],
    measures: ["revenue", "orderCount", "aov"],
    sort: [{ field: "revenue", dir: "desc" }],
  },
  { prefix: "analytics_", context: { orgId: "org_123" } },
);
```

## Subpath Exports

| Import | Purpose | Runtime deps |
| :--- | :--- | :---: |
| `cubelet` | Core compiler (deep-frozen `CompiledQuery`), TS builder, `fromTables`, monotonic `mergeOverlays`, curated `views`, JSON IR loader, catalog, `resolveDimensionType`, `suggestIdentifiers`, MCP tools, `createEngine` (`load`/`meta`/`CacheAdapter`) | `0` |
| `cubelet/client` | Browser-safe `ResultSet` pivot helpers (`tablePivot`, `chartPivot`, `series`) and pure runtime validators (`validateSemanticQuery`, `validateResultSet`) | `0` |
| `cubelet/drivers` | `bunSqliteDriver`, `d1Driver`, `betterSqlite3Driver`, `libsqlDriver` | `0` |
| `cubelet/yaml` | `parseYamlSchema()` compiling YAML directly into the canonical JSON IR | `0` |
| `cubelet/drizzle` | `fromDrizzleTable(table, overrides)` importing Drizzle `sqliteTable` metadata | `0` (optional peer) |

## Drivers (`cubelet/drivers`)

Swap the executor to run the exact same semantic models on any SQLite runtime:

```ts
import {
  betterSqlite3Driver,
  bunSqliteDriver,
  d1Driver,
  libsqlDriver,
} from "cubelet/drivers";

// Cloudflare Workers / D1
const d1Engine = createEngine({ schema, executor: d1Driver(env.DB) });

// Node.js better-sqlite3
const nodeEngine = createEngine({ schema, executor: betterSqlite3Driver(sqlite) });

// Turso / LibSQL
const tursoEngine = createEngine({ schema, executor: libsqlDriver(libsqlClient) });

// Bun
const bunEngine = createEngine({ schema, executor: bunSqliteDriver(new Database("app.db")) });
```

## Drizzle & YAML Interop

Import existing Drizzle `sqliteTable` definitions without duplicating columns or enums:

```ts
import { defineSchema } from "cubelet";
import { fromDrizzleTable } from "cubelet/drizzle";
import { invoicesTable } from "./db/schema";

const invoices = fromDrizzleTable<{ orgId: string }>(invoicesTable, {
  excludeColumns: ["org_id"],
  measures: {
    revenue: { type: "sum", column: "total_cents", unit: "usd_cents" },
  },
  policy: (ctx) => ({ field: "org_id", op: "eq", value: ctx.orgId }),
});

const schema = defineSchema({ models: [invoices] });
```

Or define schemas declaratively in YAML with zero external parser dependencies:

```ts
import { parseYamlSchema } from "cubelet/yaml";

const schema = parseYamlSchema(`
version: 1
models:
  orders:
    table: orders
    primaryKey: id
    dimensions:
      status: { column: status, type: string, enum: [paid, refunded] }
    measures:
      orderCount: { type: count }
      revenue: { type: sum, column: amount_cents, unit: usd_cents }
`);
```

## Dynamic Tables, Curated Views, Public-Safe `ResultSet`, and Caching

For dynamic table inventories, audience-safe views, tenant-isolated caching, and browser-safe chart/table pivoting:

```ts
import { createEngine, createMemoryCache, fromTables } from "cubelet";
import { chartPivot, tablePivot } from "cubelet/client";
import { bunSqliteDriver } from "cubelet/drivers";

const schema = fromTables(
  [
    {
      name: "order-items",
      physicalTable: "t_a1b2c3d4",
      columns: [
        { name: "amount_cents", type: "integer" },
        { name: "paid", type: "boolean" },
        { name: "created_at", type: "timestamp" },
      ],
    },
  ],
  {
    overlay: {
      views: {
        public_sales: {
          model: "order-items",
          timeDimensions: ["created_at"],
          dimensions: ["paid"],
          measures: ["count", "sum_amount_cents"],
          defaultFilters: [{ field: "paid", op: "eq", value: true }],
          maxLimit: 50,
        },
      },
    },
  },
);

const engine = createEngine({
  schema,
  executor: bunSqliteDriver(db),
  cache: createMemoryCache(),
  defaultCacheTtlSeconds: 60,
  budgets: { maxTables: 4, maxLimit: 200 },
});

const resultSet = await engine.load({
  model: "public_sales",
  timeDimension: "created_at",
  timeGrain: "week",
  measures: ["sum_amount_cents"],
  sort: [{ field: "created_at__week", dir: "asc" }],
});

const chart = chartPivot(resultSet);
const table = tablePivot(resultSet);
```

## Pure Compilation (Custom Execution / Metered D1 Gateways)

If your host meters reads or routes SQL through a custom gateway, call `compileQuery()` without a driver:

```ts
import { compileQuery, loadSchema } from "cubelet";

const schema = loadSchema(jsonIR, {
  resolveTable: (logical) => physicalTableMap[logical] ?? logical,
  policies: {
    orders: (ctx: { orgId: string }) => ({ field: "org_id", op: "eq", value: ctx.orgId }),
  },
});

const { sql, params, meta } = compileQuery(schema, query, {
  context: { orgId: "org_123" },
  allowDisableDefaultFilters: false,
  budgets: { maxParams: 80, maxExprDepth: 64, maxLimit: 200 },
});
```

## Monotonic Overlay Governance & Typo Recovery

Safely layer an ad-hoc/inline overlay over a persisted base overlay without letting callers unhide fields, drop filters, raise `maxLimit`, widen view allowlists, or retarget views:

```ts
import { fromTables, mergeOverlays, resolveDimensionType } from "cubelet";

const effectiveOverlay = mergeOverlays(persistedOverlay, inlineOverlay);
const schema = fromTables(tables, { overlay: effectiveOverlay });
const dimType = resolveDimensionType(schema, "public_sales", "created_at"); // "time"
```

Unknown model, view, dimension, measure, relation, and operator errors automatically populate `error.didYouMean` (excluding `hidden: true` identifiers) so agents recover in a single turn.

## Benchmarks (`bun run bench`)

Measured locally on Bun 1.4.4 (`bun:sqlite`, 1,000 customers · 10,000 orders · 30,000 order_items · 4 tenants):

| Benchmark | p50 | p95 | Throughput | Notes |
| :--- | ---: | ---: | ---: | :--- |
| Compile: join + timeGrain + derived | `0.004 ms` | `0.011 ms` | `161k/s` | Pure TS, 0 I/O |
| Compile: CTE fan-out + 45-item `IN` + RLS | `0.007 ms` | `0.012 ms` | `113k/s` | `json_each(?)` + CTE |
| Exec (indexed): hand-written SQL baseline | `1.298 ms` | `1.412 ms` | `761/s` | 3 bind params |
| Exec (indexed): `cubelet` compile + run | `1.299 ms` | `1.416 ms` | `759/s` | `+0.08%` overhead |
| Exec (indexed): naive `LEFT JOIN` | `2.542 ms` | `2.760 ms` | `390/s` | **3× inflated revenue** |
| Exec (indexed): `cubelet` CTE fan-out | `3.035 ms` | `3.231 ms` | `327/s` | **Exact revenue + RLS** |
| Exec (indexed): 45-item `IN (?,?..)` | `0.857 ms` | `0.927 ms` | `1,156/s` | 48 params (48% D1 cap) |
| Exec (indexed): 45-item `json_each(?)` | `0.883 ms` | `0.960 ms` | `1,120/s` | 4 params (4% D1 cap) |

- **Agent context footprint (3 models):** compact `describe()` catalog = `2,028 B` (~507 tokens); full 3-tool MCP schema = `3,516 B` (~879 tokens).

## Comparison vs. Alternatives (2026-12-22)

Package sizes and direct dependency counts measured from `registry.npmjs.org` (`latest`) and local `dist/` build:

| Tool | Direct Deps | Unpacked Size | Embeds in Workers/D1 | Fan-Out Guard | D1 Ceilings | Built-in MCP Catalog | Best Fit |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **`cubelet`** (`1.0.3`) | **0** | **199 KB** (`46 KB` gzipped) | Yes (native) | Pre-agg CTE | Yes (`json_each` + depth/param caps) | Yes | Embedded SQLite/D1/Turso analytics & AI agents |
| **`@verybigthings/semantic-layer`** (`3.0.1`) | 8 | 4,690 KB | Partial | Manual SQL | No | No | Multi-DB TS code-first SQL generation |
| **`@malloydata/malloy`** (`0.0.443`) | 10 | 4,271 KB | Partial | Nested queries | No | AST only | Rich Malloy DSL across DuckDB/BigQuery/Postgres |
| **`@cubejs-backend`** (`1.8.46`) | 25+ | 3,935 KB+ (+ Rust store) | No (server) | Symmetric agg / Cube Store | No | Meta / AI API | Dedicated warehouse BI + heavy pre-agg caching |
| **`drizzle-orm`** (`0.45.4`) | 0 | 10,272 KB | Yes | No (ORM) | No | No | App CRUD & migrations (pairs via `cubelet/drizzle`) |
| **`kysely`** (`0.29.10`) | 0 | 1,742 KB | Yes | No (query builder) | No | No | Typed SQL building without semantic metrics |

*Where heavier tools still win:* if you need cross-warehouse BI (Snowflake, BigQuery, Postgres) or materialized Parquet pre-aggregation caching across terabytes, use **Cube** or **Malloy**. `cubelet` is purpose-built for zero-infra SQLite/D1/Turso apps and AI agents.

## Try Locally

```bash
git clone https://github.com/hanhylee/cubelet.git
cd cubelet
bun run example   # runs in-memory SQLite fan-out + RLS + MCP demo
bun run verify    # typecheck + full test suite + ESM build
bun run bench     # reproduces the benchmark table above
```

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) and [CHANGELOG.md](./CHANGELOG.md).

## License

MIT
