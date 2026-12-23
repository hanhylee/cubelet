import { Database } from "bun:sqlite";
import { bunSqliteDriver } from "../src/drivers/index.ts";
import { createEngine, defineModel, defineSchema } from "../src/index.ts";

// 1. Create an in-memory SQLite database with two tenants and a one-to-many order -> items relation.
const db = new Database(":memory:");
db.exec(`
  CREATE TABLE customers (
    id INTEGER PRIMARY KEY,
    org_id TEXT NOT NULL,
    tier TEXT NOT NULL
  );
  CREATE TABLE orders (
    id INTEGER PRIMARY KEY,
    org_id TEXT NOT NULL,
    customer_id INTEGER NOT NULL,
    amount_cents INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE order_items (
    id INTEGER PRIMARY KEY,
    org_id TEXT NOT NULL,
    order_id INTEGER NOT NULL,
    quantity INTEGER NOT NULL
  );

  INSERT INTO customers VALUES
    (1, 'org_acme', 'pro'),
    (2, 'org_acme', 'enterprise'),
    (3, 'org_other', 'enterprise');

  INSERT INTO orders VALUES
    (10, 'org_acme', 1, 5000, '2026-12-01'),
    (11, 'org_acme', 2, 12000, '2026-12-02'),
    (12, 'org_other', 3, 99900, '2026-12-02');

  -- Order 10 has 3 line items; order 11 has 2 line items.
  -- A naive LEFT JOIN would inflate order 10's revenue 3x ($150 instead of $50).
  INSERT INTO order_items VALUES
    (1, 'org_acme', 10, 1),
    (2, 'org_acme', 10, 2),
    (3, 'org_acme', 10, 1),
    (4, 'org_acme', 11, 3),
    (5, 'org_acme', 11, 2),
    (6, 'org_other', 12, 10);
`);

// 2. Define semantic models with fail-closed tenant RLS.
type TenantCtx = { orgId: string };
const tenantPolicy = (ctx: TenantCtx) => ({
  field: "org_id",
  op: "eq" as const,
  value: ctx.orgId,
});

const customers = defineModel({
  name: "customers",
  table: "customers",
  primaryKey: "id",
  dimensions: {
    tier: { column: "tier", type: "string", enum: ["pro", "enterprise"] },
  },
  measures: {
    customerCount: { type: "count" },
  },
  policy: tenantPolicy,
});

const orderItems = defineModel({
  name: "orderItems",
  table: "order_items",
  primaryKey: "id",
  dimensions: {},
  measures: {
    unitsSold: { type: "sum", column: "quantity" },
  },
  policy: tenantPolicy,
});

const orders = defineModel({
  name: "orders",
  table: "orders",
  primaryKey: "id",
  dimensions: {
    createdAt: {
      column: "created_at",
      type: "time",
      storage: "iso8601",
      grains: ["day", "week", "month"],
    },
    tier: { via: "customer.tier" },
  },
  measures: {
    orderCount: { type: "count" },
    revenue: { type: "sum", column: "amount_cents", unit: "usd_cents" },
    aov: { type: "derived", expr: "revenue / orderCount", unit: "usd_cents" },
  },
  relations: {
    customer: { target: "customers", type: "many_to_one", on: ["customer_id", "id"] },
    items: { target: "orderItems", type: "one_to_many", on: ["id", "order_id"] },
  },
  policy: tenantPolicy,
});

const schema = defineSchema({ models: [customers, orders, orderItems] });
const engine = createEngine({ schema, executor: bunSqliteDriver(db) });

// 3. Query across a one_to_many join — cubelet pre-aggregates order_items in a CTE
//    so revenue is exact ($50 + $120) and org_other's $999 order is excluded by RLS.
const query = {
  model: "orders",
  dimensions: ["tier"],
  measures: ["revenue", "orderCount", "items.unitsSold"],
  sort: [{ field: "revenue", dir: "desc" as const }],
};

const explained = engine.explain(query, { context: { orgId: "org_acme" } });
console.log("=== Compiled SQL (CTE fan-out guard + tenant RLS) ===");
console.log(explained.sql);
console.log("Params:", explained.params);

const res = await engine.query(query, { context: { orgId: "org_acme" } });
console.log("\n=== Query Results (org_acme only, exact revenue) ===");
console.log(JSON.stringify(res.rows, null, 2));

// 4. Inspect and dispatch the built-in 3-tool MCP interface.
const tools = engine.toMcpTools();
console.log(
  "\n=== MCP Tools ===",
  tools.map((t) => t.name),
);

const mcpResult = await engine.handleMcpToolCall(
  "query_metrics",
  {
    model: "orders",
    measures: ["revenue", "orderCount", "aov"],
  },
  { context: { orgId: "org_acme" } },
);
console.log("\n=== MCP query_metrics Result ===");
console.log(JSON.stringify(mcpResult, null, 2));

db.close();
