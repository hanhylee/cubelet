# semqlite

**Zero-dependency TypeScript semantic layer and safe SQLite analytical query compiler** for AI agents, dashboards, Bun, Cloudflare D1, `better-sqlite3`, and LibSQL/Turso.

`semqlite` compiles structured JSON queries into single-statement, parameterized, fan-out-safe SQLite SQL — without running a separate semantic server like Cube.

## Why `semqlite`?

1. **No metric or join drift:** Central declarative definitions for dimensions, measures, derived ratios (`NULLIF`-guarded), time grains, default filters, and relations.
2. **Fan-out prevention by default:** Querying measures across `one_to_many` relations automatically pre-aggregates the child grain in a `WITH` CTE (including exact weighted `avg`) so parent sums are never multiplied by child rows.
3. **Cloudflare D1 & SQLite ceilings built in:** Enforces configurable bind-parameter (`<= 80`, hard cap `100`), expression-depth (`<= 64`, hard cap `100`), filter-nesting, join-hop, and row-limit budgets at compile time, automatically compressing large `in`/`not_in` lists into a single `IN (SELECT value FROM json_each(?))` parameter.
4. **Fail-closed tenant RLS:** Models with a `policy(ctx)` hook inject tenant predicates into the base scan, joined `LEFT JOIN ... ON` clauses, and pre-aggregation CTEs — refusing queries when context is missing or denied.
5. **Agent & MCP native:** Emits compact catalog JSON (units, enum labels, time grains, relations) and ready-to-mount MCP tool definitions (`list_models`, `describe_model`, `query_metrics`) with a built-in dispatcher.
6. **Logical-to-physical table mapping:** Pass `resolveTable(logicalName)` when physical SQLite tables use generated/hashed names (e.g. `t_<uuid>`).

## Quickstart (TypeScript Builder)

```ts
import { Database } from "bun:sqlite";
import { createEngine, defineModel, defineSchema } from "semqlite";
import { bunSqliteDriver } from "semqlite/drivers";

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

## Subpath Exports

| Import | Purpose | Runtime deps |
| :--- | :--- | :--- |
| `semqlite` | Core compiler, TS builder, JSON IR loader, catalog, MCP tools, `createEngine` | `0` |
| `semqlite/drivers` | `bunSqliteDriver`, `d1Driver`, `betterSqlite3Driver`, `libsqlDriver` | `0` |
| `semqlite/yaml` | `parseYamlSchema()` compiling YAML directly into the canonical JSON IR | `0` |
| `semqlite/drizzle` | `fromDrizzleTable(table, overrides)` importing Drizzle `sqliteTable` metadata | `0` (optional peer) |

## Pure Compilation (Custom Execution / Metered D1 Gateways)

If your host meters reads or routes SQL through a custom gateway, call `compileQuery()` without a driver:

```ts
import { compileQuery, loadSchema } from "semqlite";

const schema = loadSchema(jsonIR, {
  resolveTable: (logical) => physicalTableMap[logical] ?? logical,
  policies: {
    orders: (ctx: { orgId: string }) => ({ field: "org_id", op: "eq", value: ctx.orgId }),
  },
});

const { sql, params, meta } = compileQuery(schema, query, {
  context: { orgId: "org_123" },
  budgets: { maxParams: 80, maxExprDepth: 64, maxLimit: 200 },
});
```

## License

MIT
