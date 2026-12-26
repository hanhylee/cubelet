import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { bunSqliteDriver } from "../src/drivers/index.js";
import {
  compileQuery,
  createEngine,
  CubeletError,
  defineModel,
  defineSchema,
  defineView,
  describeCatalog,
  describeModel,
  describeView,
  fromTables,
  listModelSummaries,
  listViewSummaries,
  mergeOverlays,
  PolicyError,
  QueryError,
  resolveDimensionType,
  SchemaError,
  suggestIdentifiers,
  type FilterClause,
  type SchemaOverlay,
  type TableDef,
} from "../src/index.js";

function createGovernanceFixture() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE orgs (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      active INTEGER NOT NULL,
      secret_code TEXT NOT NULL
    );
    CREATE TABLE customers (
      id INTEGER PRIMARY KEY,
      org_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      is_deleted INTEGER NOT NULL,
      email TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      customer_id INTEGER NOT NULL,
      status TEXT NOT NULL,
      is_internal INTEGER NOT NULL,
      amount INTEGER NOT NULL,
      cost INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE order_items (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL,
      is_void INTEGER NOT NULL,
      qty INTEGER NOT NULL,
      margin INTEGER NOT NULL
    );

    INSERT INTO orgs VALUES
      (1, 'Acme', 1, 'SEC-ACME'),
      (2, 'GhostCo', 0, 'SEC-GHOST');

    INSERT INTO customers VALUES
      (10, 1, 'Alice', 0, 'alice@acme.test', '2026-01-10'),
      (11, 1, 'DeletedBob', 1, 'bob@acme.test', '2026-01-11'),
      (12, 2, 'GhostCarol', 0, 'carol@ghost.test', '2026-01-12');

    INSERT INTO orders VALUES
      (100, 10, 'paid', 0, 500, 200, '2026-02-01'),
      (101, 10, 'paid', 1, 900, 300, '2026-02-02'),
      (102, 11, 'paid', 0, 400, 100, '2026-02-03'),
      (103, 12, 'paid', 0, 300, 150, '2026-02-04');

    INSERT INTO order_items VALUES
      (1000, 100, 0, 2, 50),
      (1001, 100, 1, 9, 999),
      (1002, 102, 0, 4, 80);
  `);

  const orgs = defineModel({
    name: "orgs",
    table: "orgs",
    primaryKey: "id",
    dimensions: {
      name: { column: "name", type: "string" },
      active: { column: "active", type: "boolean", hidden: true },
      secret_code: { column: "secret_code", type: "string", hidden: true },
    },
    measures: {
      count: { type: "count" },
    },
    defaultFilters: [{ field: "active", op: "eq", value: true }],
  });

  const customers = defineModel({
    name: "customers",
    table: "customers",
    primaryKey: "id",
    dimensions: {
      name: { column: "name", type: "string" },
      is_deleted: { column: "is_deleted", type: "boolean", hidden: true },
      email: { column: "email", type: "string", hidden: true },
      created_at: {
        column: "created_at",
        type: "time",
        storage: "iso8601",
        hidden: true,
      },
      org_name: { via: "org.name" },
      org_secret: { via: "org.secret_code" },
      hidden_alias: { via: "org.name", hidden: true },
    },
    measures: {
      count: { type: "count" },
      secret_cust_count: { type: "count", hidden: true },
    },
    relations: {
      org: { target: "orgs", type: "many_to_one", on: ["org_id", "id"] },
    },
    defaultFilters: [{ field: "is_deleted", op: "eq", value: false }],
  });

  const orderItems = defineModel({
    name: "order_items",
    table: "order_items",
    primaryKey: "id",
    dimensions: {
      is_void: { column: "is_void", type: "boolean", hidden: true },
      qty: { column: "qty", type: "number" },
    },
    measures: {
      total_qty: { type: "sum", column: "qty" },
      secret_margin: { type: "sum", column: "margin", hidden: true },
      derived_margin_ratio: {
        type: "derived",
        expr: "secret_margin / total_qty",
      },
    },
    defaultFilters: [{ field: "is_void", op: "eq", value: false }],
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
      is_internal: { column: "is_internal", type: "boolean", hidden: true },
      created_at: { column: "created_at", type: "time", storage: "iso8601" },
      customer_name: { via: "customer.name" },
      customer_email: { via: "customer.email" },
      org_secret_2hop: { via: "customer.org_secret" },
      via_hidden_alias: { via: "customer.hidden_alias" },
    },
    measures: {
      count: { type: "count" },
      revenue: {
        type: "sum",
        column: "amount",
        filters: [{ field: "is_internal", op: "eq", value: false }],
      },
      secret_cost: { type: "sum", column: "cost", hidden: true },
      gross_margin: { type: "derived", expr: "revenue - secret_cost" },
      margin_pct: { type: "derived", expr: "gross_margin / revenue" },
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
    defaultFilters: [{ field: "is_internal", op: "eq", value: false }],
  });

  const leakyView = defineView({
    name: "orders_view",
    model: "orders",
    dimensions: [
      "status",
      "customer_name",
      "is_internal",
      "customer_email",
      "org_secret_2hop",
    ],
    timeDimensions: ["created_at", "customer.created_at"],
    measures: [
      "count",
      "revenue",
      "secret_cost",
      "gross_margin",
      "margin_pct",
      "items.total_qty",
      "items.secret_margin",
    ],
    defaultFilters: [{ field: "status", op: "eq", value: "paid" }],
    maxLimit: 50,
  });

  const schema = defineSchema({
    models: [orgs, customers, orders, orderItems],
    views: [leakyView],
  });

  return { db, schema, engine: createEngine({ schema, executor: bunSqliteDriver(db) }) };
}

describe("hidden: true governance across compiler and catalog", () => {
  test("rejects hidden dimensions and measures across all query slots, via chains, derived exprs, dotted paths, and views", () => {
    const { schema } = createGovernanceFixture();

    const forbiddenQueries = [
      // Direct hidden dimension in dimensions / timeDimension / filters / nested filters / sort
      { model: "orders", dimensions: ["is_internal"], measures: ["count"] },
      { model: "customers", timeDimension: "created_at", measures: ["count"] },
      {
        model: "orders",
        measures: ["count"],
        filters: [{ field: "is_internal", op: "eq" as const, value: false }],
      },
      {
        model: "orders",
        measures: ["count"],
        filters: [
          {
            and: [
              {
                or: [{ field: "customer.email", op: "eq" as const, value: "x" }],
              },
            ],
          },
        ],
      },
      {
        model: "orders",
        dimensions: ["status"],
        sort: [{ field: "is_internal", dir: "asc" as const }],
      },
      // Transitively hidden projected `via:` dimensions (1-hop, 2-hop, intermediate hidden)
      { model: "orders", dimensions: ["customer_email"], measures: ["count"] },
      { model: "orders", dimensions: ["org_secret_2hop"], measures: ["count"] },
      { model: "orders", dimensions: ["via_hidden_alias"], measures: ["count"] },
      {
        model: "orders",
        dimensions: ["customer.org.secret_code"],
        measures: ["count"],
      },
      // Direct and transitively hidden measures (local, derived 1-hop, derived 2-hop, many_to_one, one_to_many)
      { model: "orders", measures: ["secret_cost"] },
      { model: "orders", measures: ["gross_margin"] },
      { model: "orders", measures: ["margin_pct"] },
      { model: "orders", measures: ["customer.secret_cust_count"] },
      { model: "orders", measures: ["items.secret_margin"] },
      { model: "orders", measures: ["items.derived_margin_ratio"] },
      // Curated view exposing hidden fields still fails closed at query time
      { model: "orders_view", dimensions: ["is_internal"], measures: ["count"] },
      { model: "orders_view", dimensions: ["customer_email"], measures: ["count"] },
      { model: "orders_view", dimensions: ["org_secret_2hop"], measures: ["count"] },
      { model: "orders_view", timeDimension: "customer.created_at", measures: ["count"] },
      { model: "orders_view", measures: ["secret_cost"] },
      { model: "orders_view", measures: ["margin_pct"] },
      { model: "orders_view", measures: ["items.secret_margin"] },
      {
        model: "orders_view",
        dimensions: ["status"],
        sort: [{ field: "is_internal", dir: "asc" as const }],
      },
    ];

    for (const q of forbiddenQueries) {
      expect(() => compileQuery(schema, q)).toThrow(PolicyError);
    }
  });

  test("strips transitively hidden via dimensions, derived measures, and view fields from catalog unless includeHidden: true", () => {
    const { schema } = createGovernanceFixture();

    const catalog = describeCatalog(schema);
    const ordersCat = catalog.models.find((m) => m.name === "orders")!;
    expect(ordersCat.dimensions.map((d) => d.name).sort()).toEqual([
      "created_at",
      "customer_name",
      "status",
    ]);
    expect(ordersCat.measures.map((m) => m.name).sort()).toEqual([
      "count",
      "revenue",
    ]);

    const viewCat = describeView(schema, "orders_view");
    expect(viewCat.dimensions.map((d) => d.name)).toEqual([
      "status",
      "customer_name",
    ]);
    expect(viewCat.timeDimensions.map((d) => d.name)).toEqual(["created_at"]);
    expect(viewCat.measures.map((m) => m.name)).toEqual([
      "count",
      "revenue",
      "items.total_qty",
    ]);

    const summary = listModelSummaries(schema).find((m) => m.name === "orders")!;
    expect(summary.dimensionCount).toBe(3);
    expect(summary.measureCount).toBe(2);

    const viewSummary = listViewSummaries(schema)[0]!;
    expect(viewSummary.dimensionCount).toBe(2);
    expect(viewSummary.timeDimensionCount).toBe(1);
    expect(viewSummary.measureCount).toBe(3);

    // includeHidden: true exposes everything explicitly
    const fullOrders = describeModel(schema, "orders", { includeHidden: true });
    expect(fullOrders.dimensions.map((d) => d.name)).toContain("org_secret_2hop");
    expect(fullOrders.measures.map((m) => m.name)).toContain("margin_pct");

    const fullView = describeView(schema, "orders_view", { includeHidden: true });
    expect(fullView.dimensions.map((d) => d.name)).toContain("customer_email");
    expect(fullView.measures.map((m) => m.name)).toContain("items.secret_margin");
  });

  test("internal defaultFilters, measure filters, and RLS PolicyHooks may still filter on hidden columns", async () => {
    const { db, schema } = createGovernanceFixture();
    const rlsSchema = defineSchema({
      models: Object.values(schema.ir.models),
      policies: {
        orders: (ctx: { allowInternal: boolean }) => ({
          field: "is_internal",
          op: "eq",
          value: ctx.allowInternal,
        }),
      },
    });
    const engine = createEngine({
      schema: rlsSchema,
      executor: bunSqliteDriver(db),
    });

    const res = await engine.query(
      { model: "orders", measures: ["count", "revenue"] },
      { context: { allowInternal: false } },
    );
    // Order 101 (is_internal = 1, amount = 900) excluded by defaultFilter + RLS on hidden column
    expect(res.rows).toEqual([{ count: 3, revenue: 1200 }]);
  });
});

describe("native joined target model defaultFilters and allowDisableDefaultFilters", () => {
  test("compiles joined model defaultFilters into LEFT JOIN ON (multi-hop) and CTE WHERE on real SQLite", async () => {
    const { engine } = createGovernanceFixture();

    const joinedRes = await engine.query({
      model: "orders",
      dimensions: ["customer.name", "customer.org.name"],
      measures: ["count", "revenue", "items.total_qty"],
      sort: [{ field: "revenue", dir: "desc" }],
    });

    // Verify SQL places joined defaultFilters in LEFT JOIN ON and CTE WHERE
    expect(joinedRes.sql).toContain('LEFT JOIN "customers" AS "j0" ON "m"."customer_id" = "j0"."id" AND "j0"."is_deleted" = ?');
    expect(joinedRes.sql).toContain('LEFT JOIN "orgs" AS "j1" ON "j0"."org_id" = "j1"."id" AND "j1"."active" = ?');
    expect(joinedRes.sql).toContain('FROM "order_items" AS "c" WHERE "c"."is_void" = ?');

    // Order 100 (Alice / Acme): active customer + active org, non-void items qty = 2 (void qty 9 excluded!)
    // Order 102 (DeletedBob): customer filtered out in LEFT JOIN -> customer.name = NULL, org = NULL, items qty = 4
    // Order 103 (GhostCarol / GhostCo): customer active, org filtered out in LEFT JOIN -> org.name = NULL, items qty = 0
    // Order 101: is_internal = 1 excluded by base defaultFilter
    expect(joinedRes.rows).toEqual([
      {
        "customer.name": "Alice",
        "customer.org.name": "Acme",
        count: 1,
        revenue: 500,
        "items.total_qty": 2,
      },
      {
        "customer.name": null,
        "customer.org.name": null,
        count: 1,
        revenue: 400,
        "items.total_qty": 4,
      },
      {
        "customer.name": "GhostCarol",
        "customer.org.name": null,
        count: 1,
        revenue: 300,
        "items.total_qty": 0,
      },
    ]);
  });

  test("fails closed when a joined model defaultFilter references a dotted relation or projected via dimension", () => {
    const orgs = defineModel({
      name: "orgs",
      table: "orgs",
      primaryKey: "id",
      dimensions: { active: { column: "active", type: "boolean" } },
      measures: { count: { type: "count" } },
    });

    const customersDotted = defineModel({
      name: "customers",
      table: "customers",
      primaryKey: "id",
      dimensions: { name: { column: "name", type: "string" } },
      measures: { count: { type: "count" } },
      relations: {
        org: { target: "orgs", type: "many_to_one", on: ["org_id", "id"] },
      },
      defaultFilters: [{ field: "org.active", op: "eq", value: true }],
    });

    const customersVia = defineModel({
      name: "customers",
      table: "customers",
      primaryKey: "id",
      dimensions: {
        name: { column: "name", type: "string" },
        org_active: { via: "org.active" },
      },
      measures: { count: { type: "count" } },
      relations: {
        org: { target: "orgs", type: "many_to_one", on: ["org_id", "id"] },
      },
      defaultFilters: [{ field: "org_active", op: "eq", value: true }],
    });

    const orders = defineModel({
      name: "orders",
      table: "orders",
      primaryKey: "id",
      dimensions: { status: { column: "status", type: "string" } },
      measures: { count: { type: "count" } },
      relations: {
        customer: {
          target: "customers",
          type: "many_to_one",
          on: ["customer_id", "id"],
        },
        customers_many: {
          target: "customers",
          type: "one_to_many",
          on: ["id", "org_id"],
        },
      },
    });

    const dottedSchema = defineSchema({ models: [orgs, customersDotted, orders] });
    const viaSchema = defineSchema({ models: [orgs, customersVia, orders] });

    // LEFT JOIN path fails closed
    expect(() =>
      compileQuery(dottedSchema, {
        model: "orders",
        dimensions: ["customer.name"],
        measures: ["count"],
      }),
    ).toThrow(PolicyError);
    expect(() =>
      compileQuery(viaSchema, {
        model: "orders",
        dimensions: ["customer.name"],
        measures: ["count"],
      }),
    ).toThrow(PolicyError);

    // CTE one_to_many path also fails closed
    expect(() =>
      compileQuery(dottedSchema, {
        model: "orders",
        measures: ["count", "customers_many.count"],
      }),
    ).toThrow(PolicyError);
    expect(() =>
      compileQuery(viaSchema, {
        model: "orders",
        measures: ["count", "customers_many.count"],
      }),
    ).toThrow(PolicyError);
  });

  test("enforces allowDisableDefaultFilters: false across compileQuery and SemanticEngine", async () => {
    const { schema, engine } = createGovernanceFixture();

    // Backward compatible default (true) permits includeDefaultFilters: false
    const allowed = compileQuery(schema, {
      model: "orders",
      measures: ["count"],
      includeDefaultFilters: false,
    });
    expect(allowed.sql.includes('"is_internal" = ?')).toBe(false);

    // Explicitly locked down (false) fails closed with PolicyError
    expect(() =>
      compileQuery(
        schema,
        { model: "orders", measures: ["count"], includeDefaultFilters: false },
        { allowDisableDefaultFilters: false },
      ),
    ).toThrow(PolicyError);

    expect(() =>
      engine.compile(
        { model: "orders", measures: ["count"], includeDefaultFilters: false },
        { allowDisableDefaultFilters: false },
      ),
    ).toThrow(PolicyError);

    await expect(
      engine.load(
        { model: "orders", measures: ["count"], includeDefaultFilters: false },
        { allowDisableDefaultFilters: false },
      ),
    ).rejects.toThrow(PolicyError);

    // Normal query (includeDefaultFilters omitted / true) succeeds when allowDisableDefaultFilters: false
    const locked = engine.compile(
      { model: "orders", measures: ["count"] },
      { allowDisableDefaultFilters: false },
    );
    expect(locked.sql).toContain('"is_internal" = ?');
  });
});

describe("monotonic mergeOverlays", () => {
  const baseFilter: FilterClause = { field: "is_public", op: "eq", value: true };
  const measureFilter: FilterClause = { field: "score", op: "gte", value: 10 };
  const baseOverlay: SchemaOverlay = {
    models: {
      crm_leads: {
        description: "Persisted leads",
        dimensions: {
          email: { hidden: true, description: "PII" },
          region: { description: "Region" },
          org_tier: { via: "org.tier", hidden: true },
        },
        measures: {
          secret_sum: {
            type: "sum",
            column: "score",
            hidden: true,
            filters: [measureFilter],
          },
          paid_sum: {
            type: "sum",
            column: "score",
            filters: [measureFilter],
          },
        },
        relations: {
          org: { target: "orgs", type: "many_to_one", on: ["org_id", "id"] },
        },
        defaultFilters: [baseFilter],
      },
    },
    views: {
      public_leads: {
        model: "crm_leads",
        dimensions: ["region"],
        measures: ["count"],
        defaultFilters: [baseFilter],
        maxLimit: 25,
        requirePolicy: true,
      },
    },
  };

  test("preserves hidden flags, via projections, filters, allowlists, maxLimit, requirePolicy, and immutability", () => {
    const baseSnapshot = JSON.stringify(baseOverlay);

    // 200-iteration deterministic adversarial property loop
    let seed = 0x12345678;
    const nextInt = (max: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % max;
    };

    const dimPool = ["region", "email", "score", "is_public"];
    const measurePool = ["count", "sum_score", "secret_sum"];

    for (let i = 0; i < 200; i++) {
      const dims = dimPool.filter(() => nextInt(2) === 0);
      const measures = measurePool.filter(() => nextInt(2) === 0);
      const overrideLimit = 1 + nextInt(200);

      const override: SchemaOverlay = {
        models: {
          crm_leads: {
            dimensions: {
              email: { hidden: false, description: `attempt-${i}` },
              org_tier: { hidden: false, description: "patched" },
            },
            measures: {
              secret_sum: {
                type: "sum",
                column: "score",
                hidden: false,
                filters: [{ field: "region", op: "eq", value: "us" }],
              },
            },
            defaultFilters: [{ field: "region", op: "neq", value: "blocked" }],
          },
        },
        views: {
          public_leads: {
            model: "crm_leads",
            dimensions: dims,
            timeDimensions: ["created_at"], // base omitted timeDimensions -> MUST NOT widen
            measures,
            defaultFilters: [{ field: "region", op: "eq", value: "us" }],
            maxLimit: overrideLimit,
            requirePolicy: false,
          },
        },
      };

      const merged = mergeOverlays(baseOverlay, override)!;
      const model = merged.models!.crm_leads!;
      const view = merged.views!.public_leads!;

      expect(model.dimensions!.email!.hidden).toBe(true);
      expect(model.dimensions!.org_tier!.hidden).toBe(true);
      expect(model.dimensions!.org_tier!.via).toBe("org.tier");
      expect(model.measures!.secret_sum!.hidden).toBe(true);
      expect(
        model.measures!.secret_sum!.type !== "derived" &&
          model.measures!.secret_sum!.filters,
      ).toEqual([measureFilter, { field: "region", op: "eq", value: "us" }]);
      expect(model.relations!.org).toEqual(baseOverlay.models!.crm_leads!.relations!.org);
      expect(model.defaultFilters).toEqual([
        baseFilter,
        { field: "region", op: "neq", value: "blocked" },
      ]);

      expect(view.model).toBe("crm_leads");
      expect(view.maxLimit).toBe(Math.min(25, overrideLimit));
      expect(view.requirePolicy).toBe(true);
      expect(view.timeDimensions).toEqual([]);
      for (const d of view.dimensions ?? []) expect(["region"]).toContain(d);
      for (const m of view.measures ?? []) expect(["count"]).toContain(m);
      expect(view.defaultFilters).toEqual([
        baseFilter,
        { field: "region", op: "eq", value: "us" },
      ]);
    }

    // Inputs were never mutated
    expect(JSON.stringify(baseOverlay)).toBe(baseSnapshot);
  });

  test("rejects view model retargeting, replacing filtered base measure with derived, and rebinding base relations", () => {
    expect(() =>
      mergeOverlays(baseOverlay, {
        views: { public_leads: { model: "orgs", maxLimit: 10 } },
      }),
    ).toThrow(PolicyError);

    expect(() =>
      mergeOverlays(baseOverlay, {
        models: {
          crm_leads: {
            measures: {
              paid_sum: { type: "derived", expr: "count * 2" },
            },
          },
        },
      }),
    ).toThrow(PolicyError);

    expect(() =>
      mergeOverlays(baseOverlay, {
        models: {
          crm_leads: {
            relations: {
              org: { target: "other_orgs", type: "many_to_one", on: ["org_id", "id"] },
            },
          },
        },
      }),
    ).toThrow(PolicyError);

    // Reject rebinding a base direct dimension (or existing via dimension) to a different via path
    expect(() =>
      mergeOverlays(baseOverlay, {
        models: {
          crm_leads: {
            dimensions: {
              email: { via: "org.tier", hidden: false },
            },
          },
        },
      }),
    ).toThrow(PolicyError);

    expect(() =>
      mergeOverlays(baseOverlay, {
        models: {
          crm_leads: {
            dimensions: {
              org_tier: { via: "org.other" },
            },
          },
        },
      }),
    ).toThrow(PolicyError);

    // Reject exposing new or retargeted measures over base hidden columns (numeric or text)
    expect(() =>
      mergeOverlays(baseOverlay, {
        models: {
          crm_leads: {
            measures: {
              leak_email: { type: "max", column: "email" },
            },
          },
        },
      }),
    ).toThrow(PolicyError);

    expect(() =>
      mergeOverlays(baseOverlay, {
        models: {
          crm_leads: {
            measures: {
              paid_sum: { type: "max", column: "email" },
            },
          },
        },
      }),
    ).toThrow(PolicyError);

    // Reject override measure filter-oracle over a base hidden dimension
    expect(() =>
      mergeOverlays(baseOverlay, {
        models: {
          crm_leads: {
            measures: {
              oracle_count: {
                type: "count",
                filters: [{ field: "email", op: "starts_with", value: "ceo@" }],
              },
            },
          },
        },
      }),
    ).toThrow(PolicyError);

    // Reject override model, existing view, and newly added view defaultFilters probing base-hidden columns (direct, via, dotted)
    const multiBase: SchemaOverlay = {
      ...baseOverlay,
      models: {
        ...baseOverlay.models,
        orgs: {
          dimensions: {
            secret_code: { hidden: true },
          },
        },
      },
    };
    expect(() =>
      mergeOverlays(multiBase, {
        models: {
          crm_leads: {
            defaultFilters: [{ field: "email", op: "starts_with", value: "ceo@" }],
          },
        },
      }),
    ).toThrow(PolicyError);

    expect(() =>
      mergeOverlays(multiBase, {
        models: {
          crm_leads: {
            defaultFilters: [{ field: "org.secret_code", op: "eq", value: "X" }],
          },
        },
      }),
    ).toThrow(PolicyError);

    expect(() =>
      mergeOverlays(multiBase, {
        views: {
          public_leads: {
            model: "crm_leads",
            defaultFilters: [
              { and: [{ field: "org_tier", op: "eq", value: "enterprise" }] },
            ],
          },
        },
      }),
    ).toThrow(PolicyError);

    expect(() =>
      mergeOverlays(multiBase, {
        views: {
          brand_new_oracle_view: {
            model: "crm_leads",
            measures: ["count"],
            defaultFilters: [{ field: "email", op: "starts_with", value: "ceo@" }],
          },
        },
      }),
    ).toThrow(PolicyError);

    // Reject override adding a new relation on a new model to probe a base-hidden column on another model
    expect(() =>
      mergeOverlays(multiBase, {
        models: {
          notes: {
            relations: {
              org: { target: "orgs", type: "many_to_one", on: ["org_id", "id"] },
            },
            defaultFilters: [{ field: "org.secret_code", op: "eq", value: "X" }],
          },
        },
      }),
    ).toThrow(PolicyError);
  });

  test("fromTables hides auto-generated numeric aggregates on hidden columns and blocks via shadowing physical columns", () => {
    const tables: TableDef[] = [
      {
        name: "orgs",
        columns: [{ name: "tenant", type: "text" }],
      },
      {
        name: "employees",
        columns: [
          { name: "org_id", type: "integer" },
          { name: "tenant", type: "text" },
          { name: "name", type: "text" },
          { name: "salary", type: "integer" },
        ],
      },
    ];

    // Shadowing a physical column with via: is rejected so RLS predicates cannot be redirected
    expect(() =>
      fromTables(tables, {
        overlay: {
          models: {
            employees: {
              relations: {
                org: { target: "orgs", type: "many_to_one", on: ["org_id", "id"] },
              },
              dimensions: {
                tenant: { via: "org.tenant" },
              },
            },
          },
        },
      }),
    ).toThrow(SchemaError);

    // Hidden numeric column salary suppresses/hides auto-generated sum_salary/avg_salary/min_salary/max_salary
    const schema = fromTables(tables, {
      overlay: {
        models: {
          employees: {
            dimensions: {
              tenant: { hidden: true },
              salary: { hidden: true },
            },
            defaultFilters: [{ field: "tenant", op: "eq", value: "acme" }],
          },
        },
      },
    });
    const modelCat = describeModel(schema, "employees");
    expect(modelCat.dimensions.map((d) => d.name).includes("salary")).toBe(
      false,
    );
    expect(modelCat.measures.map((m) => m.name).includes("max_salary")).toBe(
      false,
    );
    expect(modelCat.measures.map((m) => m.name).includes("sum_salary")).toBe(
      false,
    );
    expect(modelCat.defaultFilters).toBeUndefined();

    // includeHidden: true surfaces hidden defaultFilters for admin inspection
    expect(
      describeModel(schema, "employees", { includeHidden: true }).defaultFilters,
    ).toEqual([{ field: "tenant", op: "eq", value: "acme" }]);

    // Attempting to exfiltrate individual salaries via GROUP BY id + max_salary fails closed
    expect(() =>
      compileQuery(schema, {
        model: "employees",
        dimensions: ["id"],
        measures: ["max_salary"],
      }),
    ).toThrow(PolicyError);
  });
});

describe("didYouMean suggestions, resolveDimensionType, and deeply-frozen CompiledQuery", () => {
  test("suggestIdentifiers ranks close matches and case mismatches cleanly", () => {
    expect(suggestIdentifiers("pulsess", ["pulses", "outcomes", "briefs"])).toEqual([
      "pulses",
    ]);
    expect(suggestIdentifiers("Pulses", ["pulses", "outcomes"])).toEqual([
      "pulses",
    ]);
    expect(suggestIdentifiers("   ", ["pulses"])).toEqual([]);
    expect(suggestIdentifiers("zzzzzzzz", ["pulses", "outcomes"])).toEqual([]);
  });

  test("populates CubeletError.didYouMean on typos across planner, catalog, expressions, MCP, and fromTables without leaking hidden fields", async () => {
    const { schema, engine } = createGovernanceFixture();

    const catchCubelet = (fn: () => unknown): CubeletError => {
      try {
        fn();
      } catch (err) {
        expect(err instanceof CubeletError).toBe(true);
        return err as CubeletError;
      }
      throw new Error("Expected CubeletError");
    };

    // Unknown model / view
    const badModel = catchCubelet(() =>
      compileQuery(schema, { model: "ordrs", measures: ["count"] }),
    );
    expect(badModel instanceof QueryError).toBe(true);
    expect(badModel.didYouMean).toContain("orders");
    expect(Object.isFrozen(badModel.didYouMean)).toBe(true);
    expect(badModel.details?.didYouMean).toEqual(badModel.didYouMean);

    // Unknown dimension suggests visible dims and NEVER leaks hidden dims
    const badDim = catchCubelet(() =>
      compileQuery(schema, {
        model: "orders",
        dimensions: ["statuz"],
        measures: ["count"],
      }),
    );
    expect(badDim.didYouMean).toContain("status");

    const hiddenProbe = catchCubelet(() =>
      compileQuery(schema, {
        model: "orders",
        dimensions: ["is_interna"],
        measures: ["count"],
      }),
    );
    expect((hiddenProbe.didYouMean ?? []).includes("is_internal")).toBe(false);

    // Unknown measure never leaks hidden measures
    const hiddenMeasureProbe = catchCubelet(() =>
      compileQuery(schema, {
        model: "orders",
        measures: ["secret_cos"],
      }),
    );
    expect((hiddenMeasureProbe.didYouMean ?? []).includes("secret_cost")).toBe(
      false,
    );

    // Unknown relation
    const badRel = catchCubelet(() =>
      compileQuery(schema, {
        model: "orders",
        dimensions: ["customr.name"],
        measures: ["count"],
      }),
    );
    expect(badRel.didYouMean).toContain("customer");

    // Unknown operator
    const badOp = catchCubelet(() =>
      compileQuery(schema, {
        model: "orders",
        measures: ["count"],
        filters: [
          {
            field: "status",
            op: "contain" as unknown as "contains",
            value: "paid",
          },
        ],
      }),
    );
    expect(badOp.didYouMean).toContain("contains");

    // Catalog & MCP unknown model/view
    expect(catchCubelet(() => describeModel(schema, "ordrs")).didYouMean).toContain(
      "orders",
    );
    expect(
      catchCubelet(() => describeView(schema, "orders_vew")).didYouMean,
    ).toContain("orders_view");
    let mcpErr: unknown;
    try {
      await engine.handleMcpToolCall("describe_model", { model: "ordrs" });
    } catch (err) {
      mcpErr = err;
    }
    expect(mcpErr instanceof QueryError).toBe(true);
    expect((mcpErr as QueryError).didYouMean).toContain("orders");

    // fromTables overlay typos
    const tables: TableDef[] = [
      {
        name: "leads",
        columns: [
          { name: "region", type: "text" },
          { name: "score", type: "integer" },
        ],
      },
    ];
    const badOverlay = catchCubelet(() =>
      fromTables(tables, {
        overlay: { models: { leadz: { description: "typo" } } },
      }),
    );
    expect(badOverlay instanceof SchemaError).toBe(true);
    expect(badOverlay.didYouMean).toContain("leads");

    const badCol = catchCubelet(() =>
      fromTables(tables, {
        overlay: {
          models: {
            leads: {
              dimensions: {
                score: { hidden: true },
                scor: { description: "typo probing hidden col" },
              },
            },
          },
        },
      }),
    );
    expect((badCol.didYouMean ?? []).includes("score")).toBe(false);

    const badVisibleCol = catchCubelet(() =>
      fromTables(tables, {
        overlay: {
          models: { leads: { dimensions: { regin: { description: "typo" } } } },
        },
      }),
    );
    expect(badVisibleCol.didYouMean).toContain("region");

    // View referencing typo of hidden field does not leak hidden name; unknown view base model suggests models
    const badViewDim = catchCubelet(() =>
      defineSchema({
        models: Object.values(schema.ir.models),
        views: [
          defineView({
            name: "bad_v",
            model: "orders",
            dimensions: ["is_interna"],
          }),
        ],
      }),
    );
    expect(badViewDim instanceof SchemaError).toBe(true);
    expect((badViewDim.didYouMean ?? []).includes("is_internal")).toBe(false);

    const badViewModel = catchCubelet(() =>
      defineSchema({
        models: Object.values(schema.ir.models),
        views: [
          defineView({
            name: "bad_v2",
            model: "ordrs",
            measures: ["count"],
          }),
        ],
      }),
    );
    expect(badViewModel instanceof SchemaError).toBe(true);
    expect(badViewModel.didYouMean).toContain("orders");
  });

  test("resolveDimensionType resolves direct, via, dotted, and view dimensions while hiding hidden fields", () => {
    const { schema, engine } = createGovernanceFixture();

    expect(resolveDimensionType(schema, "orders", "status")).toBe("string");
    expect(resolveDimensionType(schema, "orders", "created_at")).toBe("time");
    expect(resolveDimensionType(schema, "orders", "customer_name")).toBe("string");
    expect(resolveDimensionType(schema, "orders", "customer.org.name")).toBe(
      "string",
    );
    expect(resolveDimensionType(schema, "orders_view", "customer_name")).toBe(
      "string",
    );
    expect(resolveDimensionType(schema, "orders_view", "created_at")).toBe("time");

    // Hidden dimensions return null by default, concrete type with includeHidden: true
    expect(resolveDimensionType(schema, "orders", "is_internal")).toBeNull();
    expect(resolveDimensionType(schema, "orders", "customer_email")).toBeNull();
    expect(resolveDimensionType(schema, "orders", "org_secret_2hop")).toBeNull();
    expect(resolveDimensionType(schema, "orders_view", "customer_email")).toBeNull();
    expect(
      resolveDimensionType(schema, "orders", "is_internal", { includeHidden: true }),
    ).toBe("boolean");
    expect(
      resolveDimensionType(schema, "orders", "org_secret_2hop", {
        includeHidden: true,
      }),
    ).toBe("string");

    // Engine method mirrors standalone function and rejects unknown / one_to_many
    expect(engine.resolveDimensionType("orders", "customer.org.name")).toBe(
      "string",
    );
    expect(engine.resolveDimensionType("orders", "items.qty")).toBeNull();
    expect(engine.resolveDimensionType("nonexistent", "status")).toBeNull();
    expect(engine.resolveDimensionType("orders_view", "customer.org.name")).toBeNull();
  });

  test("compileQuery returns a deeply frozen immutable CompiledQuery", () => {
    const { schema } = createGovernanceFixture();
    const compiled = compileQuery(schema, {
      model: "orders",
      dimensions: ["status", "customer.name"],
      measures: ["count", "items.total_qty"],
      filters: [{ field: "status", op: "eq", value: "paid" }],
    });

    expect(Object.isFrozen(compiled)).toBe(true);
    expect(Object.isFrozen(compiled.params)).toBe(true);
    expect(Object.isFrozen(compiled.meta)).toBe(true);
    expect(Object.isFrozen(compiled.meta.joinsUsed)).toBe(true);
    expect(Object.isFrozen(compiled.meta.ctesUsed)).toBe(true);
    expect(Object.isFrozen(compiled.meta.referencedModels)).toBe(true);
    expect(Object.isFrozen(compiled.meta.referencedTables)).toBe(true);
    expect(Object.isFrozen(compiled.meta.appliedPolicies)).toBe(true);
    expect(Object.isFrozen(compiled.meta.outputColumns)).toBe(true);
    expect(Object.isFrozen(compiled.meta.outputColumns[0])).toBe(true);
    expect(Object.isFrozen(compiled.meta.outputColumns[0]?.enumLabels)).toBe(true);

    expect(() => {
      (compiled as unknown as { sql: string }).sql = "SELECT 1";
    }).toThrow(TypeError);
    expect(() => {
      (compiled.params as unknown as unknown[]).push("tampered");
    }).toThrow(TypeError);
    expect(() => {
      (compiled.meta.referencedTables as unknown as string[]).push("evil");
    }).toThrow(TypeError);
  });
});
