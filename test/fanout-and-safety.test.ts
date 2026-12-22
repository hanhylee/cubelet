import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { bunSqliteDriver } from "../src/drivers/index.ts";
import {
  BudgetError,
  compileQuery,
  createEngine,
  defineModel,
  defineSchema,
  FanOutError,
  PolicyError,
  QueryError,
  type SemanticSchema,
} from "../src/index.ts";

interface TenantCtx {
  orgId: string;
}

let db: Database;
let schema: SemanticSchema<TenantCtx>;

beforeAll(() => {
  db = new Database(":memory:");
  db.exec(`
    CREATE TABLE customers (
      id INTEGER PRIMARY KEY,
      org_id TEXT NOT NULL,
      country TEXT NOT NULL
    );
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      org_id TEXT NOT NULL,
      customer_id INTEGER NOT NULL,
      amount_cents INTEGER NOT NULL
    );
    CREATE TABLE order_items (
      id INTEGER PRIMARY KEY,
      org_id TEXT NOT NULL,
      order_id INTEGER NOT NULL,
      qty INTEGER NOT NULL,
      unit_price_cents INTEGER NOT NULL
    );

    -- org_a: 2 orders ($100 + $50 = $150), with 3 + 2 = 5 line items (9 total units)
    INSERT INTO customers VALUES (1, 'org_a', 'US'), (2, 'org_b', 'US');
    INSERT INTO orders VALUES
      (100, 'org_a', 1, 10000),
      (101, 'org_a', 1,  5000),
      (200, 'org_b', 2, 99900);

    INSERT INTO order_items VALUES
      (1, 'org_a', 100, 2, 2000),
      (2, 'org_a', 100, 1, 4000),
      (3, 'org_a', 100, 2, 1000),
      (4, 'org_a', 101, 3, 1000),
      (5, 'org_a', 101, 1, 2000),
      -- Malicious/cross-tenant item pointing at org_a's order 100!
      (6, 'org_b', 100, 99, 9999),
      (7, 'org_b', 200, 10, 5000);
  `);

  const customers = defineModel({
    name: "customers",
    table: "customers",
    primaryKey: "id",
    dimensions: { country: { column: "country", type: "string" } },
    measures: { count: { type: "count" } },
    policy: (ctx: TenantCtx) => ({ field: "org_id", op: "eq", value: ctx.orgId }),
  });

  const orderItems = defineModel({
    name: "order_items",
    table: "order_items",
    primaryKey: "id",
    dimensions: {
      orderId: { column: "order_id", type: "number" },
      qty: { column: "qty", type: "number" },
    },
    measures: {
      itemCount: { type: "count" },
      unitsSold: { type: "sum", column: "qty" },
      avgUnitPrice: { type: "avg", column: "unit_price_cents", unit: "usd_cents" },
      distinctPrices: { type: "count_distinct", column: "unit_price_cents" },
    },
    policy: (ctx: TenantCtx) => ({ field: "org_id", op: "eq", value: ctx.orgId }),
  });

  const orders = defineModel({
    name: "orders",
    table: "orders",
    primaryKey: "id",
    dimensions: {
      country: { via: "customer.country" },
    },
    measures: {
      orderCount: { type: "count" },
      revenue: { type: "sum", column: "amount_cents", unit: "usd_cents" },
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
    policy: (ctx: TenantCtx) => ({ field: "org_id", op: "eq", value: ctx.orgId }),
  });

  schema = defineSchema<TenantCtx>({ models: [customers, orders, orderItems] });
});

afterAll(() => {
  db.close();
});

describe("fan-out prevention, D1 ceilings, and tenant RLS", () => {
  test("pre-aggregated CTE prevents join-multiplied revenue AND enforces RLS inside CTE", async () => {
    // Prove raw naive SQLite join gets it wrong ($400 instead of $150):
    const naive = db
      .query(
        `SELECT SUM(o.amount_cents) AS rev FROM orders o LEFT JOIN order_items i ON o.id = i.order_id WHERE o.org_id = 'org_a' AND i.org_id = 'org_a'`,
      )
      .get() as { rev: number };
    expect(naive.rev).toBe(40000); // 3 * 10000 + 2 * 5000 = 40000 (inflated!)

    // Now execute via semqlite:
    const engine = createEngine({ schema, executor: bunSqliteDriver(db) });
    const res = await engine.query(
      {
        model: "orders",
        dimensions: ["country"],
        measures: ["orderCount", "revenue", "items.unitsSold", "items.avgUnitPrice"],
      },
      { context: { orgId: "org_a" } },
    );

    expect(res.meta.fanOutStrategy).toBe("pre_aggregate");
    expect(res.meta.ctesUsed).toEqual(["_cte_items"]);
    expect([...res.meta.appliedPolicies].sort()).toEqual([
      "customers",
      "order_items",
      "orders",
    ]);

    // Exact revenue = 15000 (NOT 40000), exact units = 9 (NOT 108 from org_b item 6!),
    // exact weighted average across all 5 org_a line items = (2000+4000+1000+1000+2000)/5 = 2000
    expect(res.rows).toEqual([
      {
        country: "US",
        orderCount: 2,
        revenue: 15000,
        "items.unitsSold": 9,
        "items.avgUnitPrice": 2000,
      },
    ]);
  });

  test("strict fanOutPolicy rejects one_to_many measure queries", () => {
    expect(() =>
      compileQuery(
        schema,
        { model: "orders", measures: ["revenue", "items.unitsSold"] },
        { context: { orgId: "org_a" }, budgets: { fanOutPolicy: "strict" } },
      ),
    ).toThrow(FanOutError);
  });

  test("rejects count_distinct across one_to_many and rejects dimensions across one_to_many", () => {
    expect(() =>
      compileQuery(
        schema,
        { model: "orders", measures: ["items.distinctPrices"] },
        { context: { orgId: "org_a" } },
      ),
    ).toThrow(FanOutError);

    expect(() =>
      compileQuery(
        schema,
        { model: "orders", dimensions: ["items.qty"], measures: ["revenue"] },
        { context: { orgId: "org_a" } },
      ),
    ).toThrow(FanOutError);
  });

  test("compresses large IN allowlists to 1 json_each(?) param and runs on SQLite", async () => {
    const engine = createEngine({ schema, executor: bunSqliteDriver(db) });
    const manyCountries = Array.from({ length: 25 }, (_, i) =>
      i === 0 ? "US" : `C${i}`,
    );

    const res = await engine.query(
      {
        model: "orders",
        measures: ["revenue"],
        filters: [{ field: "country", op: "in", value: manyCountries }],
      },
      { context: { orgId: "org_a" } },
    );

    expect(res.sql).toContain("IN (SELECT value FROM json_each(?))");
    // 2 RLS params (customers, orders) + 1 json_each param = 3 total params (not 27!)
    expect(res.meta.paramCount).toBe(3);
    expect(res.rows).toEqual([{ revenue: 15000 }]);
  });

  test("enforces D1 param, filter depth, and limit budgets at compile time", () => {
    expect(() =>
      compileQuery(
        schema,
        { model: "orders", measures: ["revenue"], limit: 5000 },
        { context: { orgId: "org_a" } },
      ),
    ).toThrow(BudgetError);

    expect(() =>
      compileQuery(
        schema,
        { model: "orders", measures: ["revenue"] },
        { context: { orgId: "org_a" }, budgets: { maxParams: 101 } },
      ),
    ).toThrow(BudgetError);

    expect(() =>
      compileQuery(
        schema,
        {
          model: "orders",
          measures: ["revenue"],
          filters: [
            {
              and: [
                {
                  or: [
                    {
                      and: [
                        {
                          or: [{ field: "country", op: "eq", value: "US" }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
        { context: { orgId: "org_a" }, budgets: { maxFilterDepth: 3 } },
      ),
    ).toThrow(BudgetError);
  });

  test("tenant RLS fails closed on missing context or null policy return", () => {
    expect(() =>
      compileQuery(schema, { model: "orders", measures: ["revenue"] }),
    ).toThrow(PolicyError);

    const denySchema = defineSchema<{ orgId?: string }>({
      models: [
        defineModel({
          name: "orders",
          table: "orders",
          primaryKey: "id",
          dimensions: {},
          measures: { c: { type: "count" } },
          policy: (ctx) =>
            ctx.orgId ? { field: "org_id", op: "eq", value: ctx.orgId } : null,
        }),
      ],
    });
    expect(() =>
      compileQuery(
        denySchema,
        { model: "orders", measures: ["c"] },
        { context: {} },
      ),
    ).toThrow(PolicyError);
  });

  test("blocks SQL injection in fields, models, and parameterizes filter values", async () => {
    const engine = createEngine({ schema, executor: bunSqliteDriver(db) });

    expect(() =>
      engine.compile(
        { model: "orders; DROP TABLE orders", measures: ["revenue"] },
        { context: { orgId: "org_a" } },
      ),
    ).toThrow(QueryError);

    expect(() =>
      engine.compile(
        {
          model: "orders",
          measures: ["revenue"],
          filters: [{ field: "1=1; DROP TABLE orders--", op: "eq", value: "x" }],
        },
        { context: { orgId: "org_a" } },
      ),
    ).toThrow(QueryError);

    // Injection payload in value is safely bound as a literal parameter
    const safe = await engine.query(
      {
        model: "orders",
        measures: ["revenue"],
        filters: [
          { field: "country", op: "eq", value: "' OR 1=1; DROP TABLE orders; --" },
        ],
      },
      { context: { orgId: "org_a" } },
    );
    expect(safe.rows).toEqual([{ revenue: null }]);
    // Table is completely intact
    const intact = db.query("SELECT COUNT(*) AS c FROM orders").get() as {
      c: number;
    };
    expect(intact.c).toBe(3);
  });
});
