import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { bunSqliteDriver } from "../src/drivers/index.ts";
import {
  createEngine,
  defineModel,
  defineSchema,
  type SemanticSchema,
} from "../src/index.ts";

interface Ctx {
  orgId: string;
}

let db: Database;
let schema: SemanticSchema<Ctx>;

beforeAll(() => {
  db = new Database(":memory:");
  db.exec(`
    CREATE TABLE customers (
      id INTEGER PRIMARY KEY,
      org_id TEXT NOT NULL,
      country TEXT NOT NULL,
      tier TEXT NOT NULL,
      note TEXT
    );
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      org_id TEXT NOT NULL,
      customer_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      created_iso TEXT NOT NULL,
      created_unix_s INTEGER NOT NULL,
      created_unix_ms INTEGER NOT NULL,
      is_gift INTEGER NOT NULL DEFAULT 0
    );

    INSERT INTO customers (id, org_id, country, tier, note) VALUES
      (1, 'org_1', 'US', 'pro', 'vip_50%'),
      (2, 'org_1', 'CA', 'starter', NULL),
      (3, 'org_1', 'GB', 'pro', 'enterprise_account');

    INSERT INTO orders (id, org_id, customer_id, status, amount_cents, created_iso, created_unix_s, created_unix_ms, is_gift) VALUES
      (10, 'org_1', 1, 'paid',     10000, '2026-01-07T14:25:00Z', 1767795900, 1767795900000, 0),
      (11, 'org_1', 1, 'paid',     20000, '2026-01-08T09:10:00Z', 1767863400, 1767863400000, 1),
      (12, 'org_1', 2, 'refunded',  5000, '2026-02-15T18:00:00Z', 1771178400, 1771178400000, 0),
      (13, 'org_1', 3, 'paid',     30000, '2026-04-02T11:30:00Z', 1775129400, 1775129400000, 0),
      (14, 'org_1', 3, 'draft',    99999, '2026-04-03T11:30:00Z', 1775215800, 1775215800000, 0);
  `);

  const customers = defineModel({
    name: "customers",
    table: "customers",
    primaryKey: "id",
    dimensions: {
      country: { column: "country", type: "string" },
      tier: { column: "tier", type: "string" },
      note: { column: "note", type: "string" },
    },
    measures: {
      customerCount: { type: "count" },
    },
    policy: (ctx: Ctx) => ({ field: "org_id", op: "eq", value: ctx.orgId }),
  });

  const orders = defineModel({
    name: "orders",
    table: "orders",
    primaryKey: "id",
    dimensions: {
      status: { column: "status", type: "string", enum: ["paid", "refunded", "draft"] },
      customerId: { column: "customer_id", type: "number" },
      isGift: { column: "is_gift", type: "boolean" },
      createdAt: { column: "created_iso", type: "time", storage: "iso8601" },
      createdAtUnixS: { column: "created_unix_s", type: "time", storage: "unix_s" },
      createdAtUnixMs: { column: "created_unix_ms", type: "time", storage: "unix_ms" },
      country: { via: "customer.country" },
    },
    measures: {
      orderCount: { type: "count" },
      uniqueCustomers: { type: "count_distinct", column: "customer_id" },
      revenue: { type: "sum", column: "amount_cents", unit: "usd_cents" },
      paidRevenue: {
        type: "sum",
        column: "amount_cents",
        unit: "usd_cents",
        filters: [{ field: "status", op: "eq", value: "paid" }],
      },
      paidCount: {
        type: "count",
        filters: [{ field: "status", op: "eq", value: "paid" }],
      },
      avgOrder: { type: "avg", column: "amount_cents" },
      minOrder: { type: "min", column: "amount_cents" },
      maxOrder: { type: "max", column: "amount_cents" },
      paidShare: { type: "derived", expr: "paidRevenue / revenue", unit: "ratio" },
      paidAov: { type: "derived", expr: "paidRevenue / paidCount", unit: "usd_cents" },
    },
    relations: {
      customer: {
        target: "customers",
        type: "many_to_one",
        on: ["customer_id", "id"],
      },
    },
    defaultFilters: [{ field: "status", op: "neq", value: "draft" }],
    policy: (ctx: Ctx) => ({ field: "org_id", op: "eq", value: ctx.orgId }),
  });

  schema = defineSchema<Ctx>({ models: [customers, orders] });
});

afterAll(() => {
  db.close();
});

describe("SQLite compiler and real bun:sqlite execution", () => {
  test("aggregates base, filtered, and derived measures with joined RLS + defaultFilters", async () => {
    const engine = createEngine({ schema, executor: bunSqliteDriver(db) });
    const res = await engine.query(
      {
        model: "orders",
        dimensions: ["customer.tier"],
        measures: [
          "orderCount",
          "uniqueCustomers",
          "revenue",
          "paidRevenue",
          "paidAov",
          "paidShare",
        ],
        sort: [{ field: "revenue", dir: "desc" }],
      },
      { context: { orgId: "org_1" } },
    );

    // Draft order (id 14, 99999) is excluded by defaultFilters!
    expect(res.rows).toEqual([
      {
        "customer.tier": "pro",
        orderCount: 3,
        uniqueCustomers: 2,
        revenue: 60000,
        paidRevenue: 60000,
        paidAov: 20000,
        paidShare: 1,
      },
      {
        "customer.tier": "starter",
        orderCount: 1,
        uniqueCustomers: 1,
        revenue: 5000,
        paidRevenue: null,
        paidAov: null, // divide-by-zero guarded by NULLIF(..., 0)
        paidShare: null,
      },
    ]);
  });

  test("supports includeDefaultFilters: false", async () => {
    const engine = createEngine({ schema, executor: bunSqliteDriver(db) });
    const res = await engine.query(
      {
        model: "orders",
        measures: ["orderCount", "revenue"],
        includeDefaultFilters: false,
      },
      { context: { orgId: "org_1" } },
    );
    expect(res.rows).toEqual([{ orderCount: 5, revenue: 164999 }]);
  });

  test("buckets iso8601, unix_s, and unix_ms timestamps identically across week/month/quarter", async () => {
    const engine = createEngine({ schema, executor: bunSqliteDriver(db) });

    const isoWeek = await engine.query(
      {
        model: "orders",
        timeDimension: "createdAt",
        timeGrain: "week",
        measures: ["orderCount", "revenue"],
        sort: [{ field: "createdAt__week", dir: "asc" }],
      },
      { context: { orgId: "org_1" } },
    );

    const unixSWeek = await engine.query(
      {
        model: "orders",
        timeDimension: "createdAtUnixS",
        timeGrain: "week",
        measures: ["orderCount", "revenue"],
        sort: [{ field: "createdAtUnixS__week", dir: "asc" }],
      },
      { context: { orgId: "org_1" } },
    );

    const unixMsQuarter = await engine.query(
      {
        model: "orders",
        timeDimension: "createdAtUnixMs",
        timeGrain: "quarter",
        measures: ["revenue"],
        sort: [{ field: "createdAtUnixMs__quarter", dir: "asc" }],
      },
      { context: { orgId: "org_1" } },
    );

    // 2026-01-07 (Wed) & 2026-01-08 (Thu) both bucket to Monday 2026-01-05
    expect(isoWeek.rows).toEqual([
      { createdAt__week: "2026-01-05", orderCount: 2, revenue: 30000 },
      { createdAt__week: "2026-02-09", orderCount: 1, revenue: 5000 },
      { createdAt__week: "2026-03-30", orderCount: 1, revenue: 30000 },
    ]);
    expect(unixSWeek.rows.map((r) => r.revenue)).toEqual([30000, 5000, 30000]);
    expect(unixMsQuarter.rows).toEqual([
      { createdAtUnixMs__quarter: "2026-Q1", revenue: 35000 },
      { createdAtUnixMs__quarter: "2026-Q2", revenue: 30000 },
    ]);
  });

  test("handles LIKE escaping, boolean bindings, between, is_null, projected via:, and nested or/and", async () => {
    const engine = createEngine({ schema, executor: bunSqliteDriver(db) });

    // LIKE escaping: "50%" should match literal "vip_50%", NOT arbitrary strings
    const escaped = await engine.query(
      {
        model: "orders",
        dimensions: ["country"],
        measures: ["revenue"],
        filters: [{ field: "customer.note", op: "contains", value: "50%" }],
      },
      { context: { orgId: "org_1" } },
    );
    expect(escaped.rows).toEqual([{ country: "US", revenue: 30000 }]);

    // Nested OR + boolean + is_null + between
    const nested = await engine.query(
      {
        model: "orders",
        measures: ["orderCount", "revenue"],
        filters: [
          {
            or: [
              { field: "isGift", op: "eq", value: true },
              { field: "customer.note", op: "is_null" },
            ],
          },
          {
            field: "createdAt",
            op: "between",
            value: ["2026-01-01", "2026-03-01"],
          },
        ],
      },
      { context: { orgId: "org_1" } },
    );
    expect(nested.rows).toEqual([{ orderCount: 2, revenue: 25000 }]);
  });
});
