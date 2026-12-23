import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { bunSqliteDriver } from "../src/drivers/index.js";
import {
  BudgetError,
  compileQuery,
  createEngine,
  defineModel,
  defineSchema,
  defineView,
  loadSchema,
  PolicyError,
  QueryError,
  SchemaError,
  serializeSchema,
} from "../src/index.js";

function buildFixture() {
  const db = new Database(":memory:");
  db.exec(`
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
      created_at TEXT NOT NULL,
      secret_note TEXT
    );
    INSERT INTO customers VALUES
      (1, 'org_a', 'US', 'pro'),
      (2, 'org_b', 'CA', 'free');
    INSERT INTO orders VALUES
      (10, 'org_a', 1, 'paid', 5000, '2026-05-04T10:00:00Z', 'top-secret'),
      (11, 'org_a', 1, 'refunded', 2000, '2026-05-05T10:00:00Z', 'top-secret'),
      (12, 'org_a', 1, 'paid', 3000, '2026-05-12T10:00:00Z', 'top-secret'),
      (20, 'org_b', 2, 'paid', 9900, '2026-05-04T10:00:00Z', 'other-tenant');
  `);

  const customers = defineModel({
    name: "customers",
    table: "customers",
    primaryKey: "id",
    dimensions: {
      country: { column: "country", type: "string" },
      tier: { column: "tier", type: "string" },
    },
    measures: {
      count: { type: "count" },
    },
    policy: (ctx: { orgId: string }) => ({
      field: "org_id",
      op: "eq",
      value: ctx.orgId,
    }),
  });

  const orders = defineModel({
    name: "orders",
    table: "orders",
    primaryKey: "id",
    dimensions: {
      status: {
        column: "status",
        type: "string",
        enum: ["paid", "refunded"],
        enumLabels: { paid: "Paid", refunded: "Refunded" },
      },
      createdAt: {
        column: "created_at",
        type: "time",
        storage: "iso8601",
        grains: ["day", "week", "month"],
      },
      secretNote: { column: "secret_note", type: "string" },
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
    },
    policy: (ctx: { orgId: string }) => ({
      field: "org_id",
      op: "eq",
      value: ctx.orgId,
    }),
  });

  const paidOrdersView = defineView({
    name: "paid_orders_view",
    model: "orders",
    description: "Curated paid orders only",
    dimensions: ["customer.country"],
    timeDimensions: ["createdAt"],
    measures: ["orderCount", "revenue"],
    defaultFilters: [{ field: "status", op: "eq", value: "paid" }],
    maxLimit: 20,
    policy: (ctx: { orgId: string; allowedCountry?: string }) =>
      ctx.allowedCountry
        ? { field: "customer.country", op: "eq", value: ctx.allowedCountry }
        : { field: "org_id", op: "eq", value: ctx.orgId },
  });

  const schema = defineSchema({
    models: [customers, orders],
    views: [paidOrdersView],
  });

  return { db, schema };
}

describe("curated views, view RLS, limits, CTE naming, and opt-in maxTables", () => {
  test("enforces view allowlists, bucketed timeDimension sort, non-removable filters, and inherited + view RLS", async () => {
    const { db, schema } = buildFixture();
    const engine = createEngine({ schema, executor: bunSqliteDriver(db) });

    // 1. Valid view query with bucketed timeDimension__timeGrain sort + includeDefaultFilters: false
    const res = await engine.load(
      {
        model: "paid_orders_view",
        timeDimension: "createdAt",
        timeGrain: "week",
        dimensions: ["customer.country"],
        measures: ["revenue", "orderCount"],
        sort: [{ field: "createdAt__week", dir: "asc" }],
        includeDefaultFilters: false,
      },
      { context: { orgId: "org_a" } },
    );

    // Refunded order (2000) MUST still be excluded despite includeDefaultFilters: false,
    // and org_b (9900) MUST be excluded by inherited base-model RLS!
    expect(res.meta.model).toBe("orders");
    expect(res.meta.view).toBe("paid_orders_view");
    expect(res.meta.limit).toBe(20); // omitted limit clamped to view.maxLimit (20 < defaultLimit 200)
    expect(res.data).toEqual([
      {
        createdAt__week: "2026-05-04",
        "customer.country": "US",
        revenue: 5000,
        orderCount: 1,
      },
      {
        createdAt__week: "2026-05-11",
        "customer.country": "US",
        revenue: 3000,
        orderCount: 1,
      },
    ]);

    // 2. Explicit limit above view.maxLimit rejects with BudgetError
    expect(() =>
      engine.compile(
        {
          model: "paid_orders_view",
          measures: ["revenue"],
          limit: 21,
        },
        { context: { orgId: "org_a" } },
      ),
    ).toThrow(BudgetError);

    // 3. Rejects unexposed dimension, unexposed measure, unexposed nested filter, and unexposed detail sort
    expect(() =>
      engine.compile(
        { model: "paid_orders_view", dimensions: ["secretNote"] },
        { context: { orgId: "org_a" } },
      ),
    ).toThrow(QueryError);

    expect(() =>
      engine.compile(
        {
          model: "paid_orders_view",
          measures: ["revenue"],
          filters: [
            {
              and: [{ field: "secretNote", op: "eq", value: "top-secret" }],
            },
          ],
        },
        { context: { orgId: "org_a" } },
      ),
    ).toThrow(QueryError);

    expect(() =>
      engine.compile(
        {
          model: "paid_orders_view",
          dimensions: ["customer.country"],
          sort: [{ field: "secretNote", dir: "asc" }],
        },
        { context: { orgId: "org_a" } },
      ),
    ).toThrow(QueryError);

    // 4. Fails closed without security context (inherited model RLS + view policy)
    expect(() =>
      engine.compile({ model: "paid_orders_view", measures: ["revenue"] }),
    ).toThrow(PolicyError);

    // 5. Catalog, MCP list_models/describe_model, and JSON IR round-trip include views
    const catalog = engine.meta();
    expect(catalog.views.map((v) => v.name)).toEqual(["paid_orders_view"]);
    expect(catalog.views[0]!.policyProtected).toBe(true);
    expect(catalog.views[0]!.maxLimit).toBe(20);

    const mcpList = (await engine.handleMcpToolCall("list_models", {})) as {
      models: { name: string }[];
      views: { name: string }[];
    };
    expect(mcpList.views.map((v) => v.name)).toEqual(["paid_orders_view"]);

    const mcpViewDesc = (await engine.handleMcpToolCall("describe_model", {
      model: "paid_orders_view",
    })) as { name: string; model: string };
    expect(mcpViewDesc.name).toBe("paid_orders_view");
    expect(mcpViewDesc.model).toBe("orders");

    // loadSchema accepts view keys in options.policies
    const reloaded = loadSchema(serializeSchema(schema), {
      policies: {
        orders: (ctx: { orgId: string }) => ({
          field: "org_id",
          op: "eq",
          value: ctx.orgId,
        }),
        customers: (ctx: { orgId: string }) => ({
          field: "org_id",
          op: "eq",
          value: ctx.orgId,
        }),
        paid_orders_view: (ctx: { orgId: string }) => ({
          field: "org_id",
          op: "eq",
          value: ctx.orgId,
        }),
      },
    });
    expect(reloaded.ir.views?.paid_orders_view?.model).toBe("orders");

    db.close();
  });

  test("rejects empty views and name collisions with models", () => {
    const m = defineModel({
      name: "orders",
      table: "orders",
      primaryKey: "id",
      dimensions: { status: { column: "status", type: "string" } },
      measures: { count: { type: "count" } },
    });

    expect(() =>
      defineView({ name: "empty_view", model: "orders" }),
    ).toThrow(SchemaError);

    expect(() =>
      defineSchema({
        models: [m],
        views: [
          defineView({ name: "orders", model: "orders", measures: ["count"] }),
        ],
      }),
    ).toThrow(SchemaError);
  });

  test("enforces opt-in budgets.maxTables, stays unlimited when omitted, and prevents a_b vs a.b CTE collisions", () => {
    // Build 9 sibling models joined from base (proves omitted maxTables preserves 1.0.x parity)
    const siblings = Array.from({ length: 9 }, (_, i) =>
      defineModel({
        name: `dim_${i}`,
        table: `dim_${i}`,
        primaryKey: "id",
        dimensions: { label: { column: "label", type: "string" } },
        measures: { count: { type: "count" } },
      }),
    );

    const aModel = defineModel({
      name: "mid_a",
      table: "mid_a",
      primaryKey: "id",
      dimensions: { id: { column: "id", type: "number" } },
      measures: { count: { type: "count" } },
      relations: {
        b: { target: "leaf_items", type: "one_to_many", on: ["id", "a_id"] },
      },
    });
    const leafItems = defineModel({
      name: "leaf_items",
      table: "leaf_items",
      primaryKey: "id",
      dimensions: { id: { column: "id", type: "number" } },
      measures: { count: { type: "count" } },
    });

    const relations: Record<
      string,
      { target: string; type: "many_to_one" | "one_to_many"; on: [string, string] }
    > = {
      a: { target: "mid_a", type: "many_to_one", on: ["a_id", "id"] },
      a_b: { target: "leaf_items", type: "one_to_many", on: ["id", "root_id"] },
    };
    for (let i = 0; i < 9; i++) {
      relations[`r${i}`] = {
        target: `dim_${i}`,
        type: "many_to_one",
        on: [`d${i}_id`, "id"],
      };
    }

    const root = defineModel({
      name: "root",
      table: "root",
      primaryKey: "id",
      dimensions: { id: { column: "id", type: "number" } },
      measures: { count: { type: "count" } },
      relations,
    });

    const schema = defineSchema({ models: [root, aModel, leafItems, ...siblings] });

    // 1. Omitted maxTables permits 10 table scans (1 base + 9 sibling joins)
    const wide = compileQuery(schema, {
      model: "root",
      dimensions: Array.from({ length: 9 }, (_, i) => `r${i}.label`),
      measures: ["count"],
    });
    expect(wide.meta.tableScans).toBe(10);
    expect(wide.meta.referencedTables.length).toBe(10);

    // 2. Explicit budgets.maxTables rejects queries exceeding ceiling
    expect(() =>
      compileQuery(
        schema,
        {
          model: "root",
          dimensions: ["r0.label", "r1.label"],
          measures: ["count"],
        },
        { budgets: { maxTables: 2 } },
      ),
    ).toThrow(BudgetError);

    // 3. Distinct paths "a_b" and "a.b" produce two distinct valid CTE names
    const colliding = compileQuery(schema, {
      model: "root",
      dimensions: ["id"],
      measures: ["a_b.count", "a.b.count"],
    });
    expect(colliding.meta.ctesUsed.length).toBe(2);
    expect(new Set(colliding.meta.ctesUsed).size).toBe(2);
    for (const cteName of colliding.meta.ctesUsed) {
      expect(cteName.length <= 64).toBe(true);
    }
  });

  test("sorts by unselected joined dimension on a view with its LEFT JOIN & RLS emitted, and avoids CTE shadowing physical tables", async () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE parents (id INTEGER PRIMARY KEY, c_id INTEGER NOT NULL);
      CREATE TABLE lookup (id INTEGER PRIMARY KEY, rank INTEGER NOT NULL);
      CREATE TABLE _cte_items (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL, amt INTEGER NOT NULL);
      INSERT INTO lookup VALUES (1, 20), (2, 10);
      INSERT INTO parents VALUES (100, 1), (200, 2);
      INSERT INTO _cte_items VALUES (1, 100, 50), (2, 200, 75);
    `);

    const lookup = defineModel({
      name: "lookup",
      table: "lookup",
      primaryKey: "id",
      dimensions: { rank: { column: "rank", type: "number" } },
      measures: { count: { type: "count" } },
    });
    const cteItems = defineModel({
      name: "cte_items",
      table: "_cte_items",
      primaryKey: "id",
      dimensions: { id: { column: "id", type: "number" } },
      measures: { sumAmt: { type: "sum", column: "amt" } },
    });
    const parents = defineModel({
      name: "parents",
      table: "parents",
      primaryKey: "id",
      dimensions: { id: { column: "id", type: "number" } },
      measures: { count: { type: "count" } },
      relations: {
        lkp: { target: "lookup", type: "many_to_one", on: ["c_id", "id"] },
        items: {
          target: "cte_items",
          type: "one_to_many",
          on: ["id", "parent_id"],
        },
      },
    });
    const parentView = defineView({
      name: "parent_view",
      model: "parents",
      dimensions: ["id", "lkp.rank"],
      measures: ["items.sumAmt"],
    });

    const schema = defineSchema({
      models: [lookup, cteItems, parents],
      views: [parentView],
    });
    const engine = createEngine({ schema, executor: bunSqliteDriver(db) });

    // 1. Detail query selecting only `id` while sorting by unselected joined `lkp.rank`
    const sorted = await engine.load({
      model: "parent_view",
      dimensions: ["id"],
      sort: [{ field: "lkp.rank", dir: "asc" }],
    });
    expect(sorted.data).toEqual([{ id: 200 }, { id: 100 }]);
    expect(sorted.meta.referencedModels).toEqual(["parents", "lookup"]);

    // Verify maxTables counts the sort-introduced join
    expect(() =>
      engine.compile(
        {
          model: "parent_view",
          dimensions: ["id"],
          sort: [{ field: "lkp.rank", dir: "asc" }],
        },
        { budgets: { maxTables: 1 } },
      ),
    ).toThrow(BudgetError);

    // 2. Relation `items` targeting physical table `_cte_items` does NOT shadow `_cte_items`
    const cteRes = await engine.load({
      model: "parent_view",
      dimensions: ["id"],
      measures: ["items.sumAmt"],
      sort: [{ field: "id", dir: "asc" }],
    });
    expect(cteRes.data).toEqual([
      { id: 100, "items.sumAmt": 50 },
      { id: 200, "items.sumAmt": 75 },
    ]);

    db.close();
  });
});
