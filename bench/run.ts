import { Database } from "bun:sqlite";
import { bunSqliteDriver } from "../src/drivers/index.ts";
import {
  compileQuery,
  createEngine,
  defineModel,
  defineSchema,
  type SemanticQuery,
} from "../src/index.ts";

interface BenchResult {
  name: string;
  category: string;
  iterations: number;
  p50Ms: number;
  p95Ms: number;
  meanMs: number;
  opsPerSec: number;
  extra: string;
}

function measure(
  name: string,
  category: string,
  iterations: number,
  fn: () => void,
  extra = "",
  warmup = 20,
): BenchResult {
  for (let i = 0; i < warmup; i++) fn();
  const samples = new Array<number>(iterations);
  const tAll0 = performance.now();
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    fn();
    samples[i] = performance.now() - t0;
  }
  const totalMs = performance.now() - tAll0;
  samples.sort((a, b) => a - b);
  const p50Ms = samples[Math.floor(iterations * 0.5)]!;
  const p95Ms = samples[Math.floor(iterations * 0.95)]!;
  const meanMs = totalMs / iterations;
  return {
    name,
    category,
    iterations,
    p50Ms,
    p95Ms,
    meanMs,
    opsPerSec: Math.round(1000 / meanMs),
    extra,
  };
}

// ---------------------------------------------------------------------------
// Seed a realistic 10k-order / 30k-item / 1k-customer multi-tenant SQLite DB
// ---------------------------------------------------------------------------
const db = new Database(":memory:");
db.exec(`
  PRAGMA journal_mode = MEMORY;
  PRAGMA synchronous = OFF;

  CREATE TABLE customers (
    id INTEGER PRIMARY KEY,
    org_id TEXT NOT NULL,
    country TEXT NOT NULL,
    tier TEXT NOT NULL
  );
  CREATE TABLE orders (
    id INTEGER PRIMARY KEY,
    org_id TEXT NOT NULL,
    customer_id INTEGER NOT NULL,
    status TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE order_items (
    id INTEGER PRIMARY KEY,
    org_id TEXT NOT NULL,
    order_id INTEGER NOT NULL,
    qty INTEGER NOT NULL,
    unit_price_cents INTEGER NOT NULL
  );
`);

const countries = [
  "US", "CA", "GB", "DE", "FR", "JP", "AU", "BR", "IN", "NL",
  "SE", "SG", "KR", "ES", "IT", "MX", "PL", "CH", "IE", "NZ",
  "DK", "NO", "FI", "BE", "AT", "PT", "CZ", "IL", "AE", "ZA",
  "AR", "CL", "CO", "TW", "TH", "VN", "PH", "ID", "MY", "HK",
  "RO", "HU", "GR", "TR", "UA", "EG", "NG", "KE", "SA", "QA",
];
const tiers = ["free", "starter", "pro", "enterprise"];
const statuses = ["paid", "paid", "paid", "refunded", "draft"];
const orgs = ["org_1", "org_2", "org_3", "org_4"];

db.exec("BEGIN");
const insCust = db.prepare(
  "INSERT INTO customers (id, org_id, country, tier) VALUES (?, ?, ?, ?)",
);
for (let i = 1; i <= 1_000; i++) {
  insCust.run(
    i,
    orgs[i % orgs.length]!,
    countries[i % countries.length]!,
    tiers[i % tiers.length]!,
  );
}

const insOrder = db.prepare(
  "INSERT INTO orders (id, org_id, customer_id, status, amount_cents, created_at) VALUES (?, ?, ?, ?, ?, ?)",
);
const insItem = db.prepare(
  "INSERT INTO order_items (id, org_id, order_id, qty, unit_price_cents) VALUES (?, ?, ?, ?, ?)",
);

let itemId = 1;
const baseDayMs = Date.UTC(2026, 0, 1);
for (let i = 1; i <= 10_000; i++) {
  const custId = ((i - 1) % 1_000) + 1;
  const org = orgs[custId % orgs.length]!;
  const dayOffset = i % 180;
  const iso = new Date(baseDayMs + dayOffset * 86_400_000)
    .toISOString()
    .slice(0, 19) + "Z";
  const amount = ((i % 20) + 1) * 500;
  insOrder.run(i, org, custId, statuses[i % statuses.length]!, amount, iso);
  for (let k = 0; k < 3; k++) {
    insItem.run(itemId++, org, i, (k % 3) + 1, 1000 + k * 250);
  }
}
db.exec("COMMIT");

const createIndexes = () => {
  db.exec(`
    CREATE INDEX idx_customers_org ON customers (org_id, id);
    CREATE INDEX idx_orders_org_status_date ON orders (org_id, status, created_at);
    CREATE INDEX idx_orders_org_cust ON orders (org_id, customer_id);
    CREATE INDEX idx_items_org_order ON order_items (org_id, order_id);
  `);
};

interface Ctx {
  orgId: string;
}

const schema = defineSchema<Ctx>({
  models: [
    defineModel({
      name: "customers",
      table: "customers",
      primaryKey: "id",
      description: "Customer accounts",
      dimensions: {
        country: { column: "country", type: "string", enum: countries },
        tier: { column: "tier", type: "string", enum: tiers },
      },
      measures: { accounts: { type: "count" } },
      policy: (ctx: Ctx) => ({ field: "org_id", op: "eq", value: ctx.orgId }),
    }),
    defineModel({
      name: "order_items",
      table: "order_items",
      primaryKey: "id",
      description: "Order line items",
      dimensions: {
        orderId: { column: "order_id", type: "number" },
        qty: { column: "qty", type: "number" },
      },
      measures: {
        unitsSold: { type: "sum", column: "qty" },
        avgUnitPrice: {
          type: "avg",
          column: "unit_price_cents",
          unit: "usd_cents",
        },
      },
      policy: (ctx: Ctx) => ({ field: "org_id", op: "eq", value: ctx.orgId }),
    }),
    defineModel({
      name: "orders",
      table: "orders",
      primaryKey: "id",
      description: "Customer orders",
      grain: "one row per order",
      dimensions: {
        status: { column: "status", type: "string", enum: ["paid", "refunded", "draft"] },
        createdAt: {
          column: "created_at",
          type: "time",
          storage: "iso8601",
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
        customer: {
          target: "customers",
          type: "many_to_one",
          on: ["customer_id", "id"],
        },
        items: {
          target: "order_items",
          type: "one_to_many",
          on: ["id", "order_id"],
        },
      },
      defaultFilters: [{ field: "status", op: "neq", value: "draft" }],
      policy: (ctx: Ctx) => ({ field: "org_id", op: "eq", value: ctx.orgId }),
    }),
  ],
});

const ctx: Ctx = { orgId: "org_1" };
const simpleQuery: SemanticQuery = {
  model: "orders",
  dimensions: ["customer.tier"],
  timeDimension: "createdAt",
  timeGrain: "month",
  measures: ["orderCount", "revenue", "aov"],
  sort: [{ field: "revenue", dir: "desc" }],
  limit: 100,
};

const fanoutQuery: SemanticQuery = {
  model: "orders",
  dimensions: ["customer.tier"],
  measures: ["orderCount", "revenue", "items.unitsSold", "items.avgUnitPrice"],
  sort: [{ field: "revenue", dir: "desc" }],
  limit: 100,
};

const in50Query: SemanticQuery = {
  model: "orders",
  dimensions: ["customer.tier"],
  measures: ["revenue"],
  filters: [{ field: "country", op: "in", value: countries.slice(0, 45) }],
};

const results: BenchResult[] = [];

// 1. Pure compilation latency
results.push(
  measure(
    "compile: join + timeGrain + derived",
    "compile",
    5_000,
    () => {
      compileQuery(schema, simpleQuery, { context: ctx });
    },
    "0 DB I/O",
  ),
);

results.push(
  measure(
    "compile: CTE fan-out + 45-item IN + RLS",
    "compile",
    5_000,
    () => {
      compileQuery(
        schema,
        { ...fanoutQuery, filters: in50Query.filters },
        { context: ctx },
      );
    },
    "json_each(?) + CTE",
  ),
);

// 2. Execution BEFORE indexes vs AFTER indexes (10k orders, 30k items)
const compiledSimple = compileQuery(schema, simpleQuery, { context: ctx });
const compiledFanout = compileQuery(schema, fanoutQuery, { context: ctx });
const compiledIn50 = compileQuery(schema, in50Query, { context: ctx });
const flatIn50 = compileQuery(schema, in50Query, {
  context: ctx,
  budgets: { inJsonEachThreshold: 100 },
});

const rawHandWrittenSimpleSql = `
  SELECT
    strftime('%Y-%m-01', m.created_at) AS createdAt__month,
    j0.tier AS "customer.tier",
    COUNT(m.id) AS orderCount,
    SUM(m.amount_cents) AS revenue,
    CAST(SUM(m.amount_cents) AS REAL) / NULLIF(COUNT(m.id), 0) AS aov
  FROM orders m
  LEFT JOIN customers j0 ON m.customer_id = j0.id AND j0.org_id = ?
  WHERE m.org_id = ? AND m.status != ?
  GROUP BY 1, 2
  ORDER BY revenue DESC
  LIMIT 100
`;

const naiveFanoutSql = `
  SELECT
    j0.tier AS "customer.tier",
    COUNT(m.id) AS orderCount,
    SUM(m.amount_cents) AS revenue,
    SUM(i.qty) AS unitsSold
  FROM orders m
  LEFT JOIN customers j0 ON m.customer_id = j0.id AND j0.org_id = ?
  LEFT JOIN order_items i ON m.id = i.order_id AND i.org_id = ?
  WHERE m.org_id = ? AND m.status != ?
  GROUP BY 1
  ORDER BY revenue DESC
  LIMIT 100
`;

// Verify correctness difference first
const exactRows = db
  .query(compiledFanout.sql)
  .all(...compiledFanout.params) as Record<string, number>[];
const naiveRows = db
  .query(naiveFanoutSql)
  .all("org_1", "org_1", "org_1", "draft") as Record<string, number>[];
const exactTotalRev = exactRows.reduce((acc, r) => acc + (r.revenue ?? 0), 0);
const naiveTotalRev = naiveRows.reduce((acc, r) => acc + (r.revenue ?? 0), 0);

// Unindexed execution
results.push(
  measure(
    "exec (no idx): semqlite join + month",
    "exec_unindexed",
    150,
    () => {
      db.query(compiledSimple.sql).all(...compiledSimple.params);
    },
    `${compiledSimple.meta.paramCount} params`,
  ),
);
results.push(
  measure(
    "exec (no idx): semqlite CTE fan-out",
    "exec_unindexed",
    80,
    () => {
      db.query(compiledFanout.sql).all(...compiledFanout.params);
    },
    `exact rev=${exactTotalRev}`,
  ),
);

// Add standard multi-tenant composite indexes
createIndexes();

results.push(
  measure(
    "exec (indexed): hand-written SQL baseline",
    "exec_indexed",
    300,
    () => {
      db.query(rawHandWrittenSimpleSql).all("org_1", "org_1", "draft");
    },
    "3 params",
  ),
);
results.push(
  measure(
    "exec (indexed): semqlite compiled + run",
    "exec_indexed",
    300,
    () => {
      const c = compileQuery(schema, simpleQuery, { context: ctx });
      db.query(c.sql).all(...c.params);
    },
    `${compiledSimple.meta.paramCount} params`,
  ),
);
results.push(
  measure(
    "exec (indexed): naive JOIN (3x wrong rev!)",
    "exec_fanout",
    150,
    () => {
      db.query(naiveFanoutSql).all("org_1", "org_1", "org_1", "draft");
    },
    `WRONG rev=${naiveTotalRev} (3x)`,
  ),
);
results.push(
  measure(
    "exec (indexed): semqlite CTE (exact rev)",
    "exec_fanout",
    150,
    () => {
      db.query(compiledFanout.sql).all(...compiledFanout.params);
    },
    `EXACT rev=${exactTotalRev}`,
  ),
);
results.push(
  measure(
    "exec (indexed): 45-item IN flat (?,?..)",
    "exec_in_list",
    300,
    () => {
      db.query(flatIn50.sql).all(...flatIn50.params);
    },
    `${flatIn50.meta.paramCount} params (48% D1 cap)`,
  ),
);
results.push(
  measure(
    "exec (indexed): 45-item IN json_each(?)",
    "exec_in_list",
    300,
    () => {
      db.query(compiledIn50.sql).all(...compiledIn50.params);
    },
    `${compiledIn50.meta.paramCount} params (4% D1 cap)`,
  ),
);

// 3. Catalog footprint & MCP overhead
const engine = createEngine({ schema, executor: bunSqliteDriver(db) });
const catalogJson = JSON.stringify(engine.describe());
const mcpJson = JSON.stringify(engine.toMcpTools());

const output = {
  dataset: {
    customers: 1_000,
    orders: 10_000,
    order_items: 30_000,
    tenants: 4,
    runtime: `Bun ${Bun.version} (bun:sqlite)`,
  },
  accuracy: {
    exactRevenueCents: exactTotalRev,
    naiveJoinRevenueCents: naiveTotalRev,
    inflationFactor: Number((naiveTotalRev / exactTotalRev).toFixed(2)),
  },
  catalogFootprint: {
    catalogBytes: catalogJson.length,
    estimatedCatalogTokens: Math.ceil(catalogJson.length / 4),
    mcpToolsBytes: mcpJson.length,
    estimatedMcpTokens: Math.ceil(mcpJson.length / 4),
  },
  benchmarks: results.map((r) => ({
    ...r,
    p50Ms: Number(r.p50Ms.toFixed(3)),
    p95Ms: Number(r.p95Ms.toFixed(3)),
    meanMs: Number(r.meanMs.toFixed(3)),
  })),
};

if (process.argv.includes("--json")) {
  console.log(JSON.stringify(output, null, 2));
} else {
  console.log(`\nsemqlite Benchmark — ${output.dataset.runtime}`);
  console.log(
    `Dataset: ${output.dataset.customers.toLocaleString()} customers · ${output.dataset.orders.toLocaleString()} orders · ${output.dataset.order_items.toLocaleString()} order_items (${output.dataset.tenants} orgs)\n`,
  );
  console.log(
    "Benchmark".padEnd(44) +
      "p50 (ms)".padStart(10) +
      "p95 (ms)".padStart(10) +
      "ops/s".padStart(10) +
      "  Notes",
  );
  console.log("-".repeat(94));
  for (const b of output.benchmarks) {
    console.log(
      b.name.padEnd(44) +
        b.p50Ms.toFixed(3).padStart(10) +
        b.p95Ms.toFixed(3).padStart(10) +
        String(b.opsPerSec).padStart(10) +
        `  ${b.extra}`,
    );
  }
  console.log(
    `\nFan-out accuracy: semqlite=${exactTotalRev} vs naive JOIN=${naiveTotalRev} (${output.accuracy.inflationFactor}x inflation prevented)`,
  );
  console.log(
    `Agent catalog: ${output.catalogFootprint.catalogBytes} bytes (~${output.catalogFootprint.estimatedCatalogTokens} tokens) · MCP 3-tool schema: ${output.catalogFootprint.mcpToolsBytes} bytes (~${output.catalogFootprint.estimatedMcpTokens} tokens)\n`,
  );
}

db.close();
