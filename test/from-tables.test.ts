import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { bunSqliteDriver } from "../src/drivers/index.js";
import {
  compileQuery,
  createEngine,
  fromTables,
  QueryError,
  SchemaError,
} from "../src/index.js";

describe("fromTables dynamic table builder, hyphenated names, and bounded measures", () => {
  test("executes direct and resolved hyphenated SQLite tables alongside underscored siblings", async () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE "order-items" (
        id INTEGER PRIMARY KEY,
        order_id INTEGER NOT NULL,
        qty INTEGER NOT NULL,
        raw_meta TEXT
      );
      CREATE TABLE t_f0e1d2c3 (
        id INTEGER PRIMARY KEY,
        customer_name TEXT NOT NULL,
        active INTEGER NOT NULL,
        blob_payload BLOB
      );
      CREATE TABLE "order_items" (
        id INTEGER PRIMARY KEY,
        qty INTEGER NOT NULL
      );

      INSERT INTO t_f0e1d2c3 VALUES (1, 'Acme', 1, NULL), (2, 'Beta', 0, NULL);
      INSERT INTO "order-items" VALUES (10, 1, 3, '{"a":1}'), (11, 1, 7, '{"a":2}');
      INSERT INTO "order_items" VALUES (20, 99);
    `);

    const schema = fromTables(
      [
        {
          name: "orders",
          physicalTable: "t_f0e1d2c3",
          columns: [
            { name: "customer_name", type: "text" },
            { name: "active", type: "boolean" },
            { name: "blob_payload", type: "blob" },
          ],
        },
        {
          name: "order-items",
          columns: [
            { name: "order_id", type: "integer" },
            { name: "qty", type: "integer" },
            { name: "raw_meta", type: "json" },
          ],
        },
        {
          name: "order_items",
          columns: [{ name: "qty", type: "integer" }],
        },
      ],
      {
        overlay: {
          models: {
            orders: {
              relations: {
                items: {
                  target: "order-items",
                  type: "one_to_many",
                  on: ["id", "order_id"],
                },
              },
            },
          },
        },
      },
    );

    const engine = createEngine({ schema, executor: bunSqliteDriver(db) });

    // 1. Catalog omits json & blob columns and preserves both order-items and order_items
    const catalog = engine.meta();
    expect(catalog.models.map((m) => m.name)).toEqual([
      "orders",
      "order-items",
      "order_items",
    ]);
    const hyphenModel = catalog.models.find((m) => m.name === "order-items")!;
    expect(hyphenModel.dimensions.map((d) => d.name).includes("raw_meta")).toBe(
      false,
    );
    const ordersModel = catalog.models.find((m) => m.name === "orders")!;
    expect(
      ordersModel.dimensions.map((d) => d.name).includes("blob_payload"),
    ).toBe(false);

    // 2. Direct hyphenated base table execution
    const directRes = await engine.load({
      model: "order-items",
      measures: ["count", "sum_qty"],
    });
    expect(directRes.data).toEqual([{ count: 2, sum_qty: 10 }]);

    // 3. Resolved physical base table joined to direct hyphenated one_to_many table
    const joinedRes = await engine.load({
      model: "orders",
      dimensions: ["customer_name", "active"],
      measures: ["count", "items.sum_qty", "items.count"],
      sort: [{ field: "customer_name", dir: "asc" }],
    });
    expect(joinedRes.data).toEqual([
      {
        customer_name: "Acme",
        active: true,
        count: 1,
        "items.sum_qty": 10,
        "items.count": 2,
      },
      {
        customer_name: "Beta",
        active: false,
        count: 1,
        "items.sum_qty": 0,
        "items.count": 0,
      },
    ]);

    db.close();
  });

  test("handles 59-63 char numeric columns including avg across one_to_many CTE without identifier overflow", async () => {
    const db = new Database(":memory:");
    const col59 = `c_${"a".repeat(57)}`;
    const col60 = `c_${"b".repeat(58)}`;
    const col61 = `c_${"c".repeat(59)}`;
    const col62 = `c_${"d".repeat(60)}`;
    const col63a = `c_${"e".repeat(60)}1`;
    const col63b = `c_${"e".repeat(60)}2`;

    db.exec(`
      CREATE TABLE parents (id INTEGER PRIMARY KEY, label TEXT NOT NULL);
      CREATE TABLE children (
        id INTEGER PRIMARY KEY,
        parent_id INTEGER NOT NULL,
        ${col59} REAL NOT NULL,
        ${col60} REAL NOT NULL,
        ${col61} REAL NOT NULL,
        ${col62} REAL NOT NULL,
        ${col63a} REAL NOT NULL,
        ${col63b} REAL NOT NULL
      );
      INSERT INTO parents VALUES (1, 'P1');
      INSERT INTO children VALUES
        (1, 1, 10, 20, 30, 40, 50, 100),
        (2, 1, 30, 40, 50, 60, 70, 200);
    `);

    const schema = fromTables(
      [
        {
          name: "parents",
          columns: [{ name: "label", type: "text" }],
        },
        {
          name: "children",
          columns: [
            { name: "parent_id", type: "integer" },
            { name: col59, type: "real" },
            { name: col60, type: "real" },
            { name: col61, type: "real" },
            { name: col62, type: "real" },
            { name: col63a, type: "real" },
            { name: col63b, type: "real" },
          ],
        },
      ],
      {
        overlay: {
          models: {
            parents: {
              relations: {
                kids: {
                  target: "children",
                  type: "one_to_many",
                  on: ["id", "parent_id"],
                },
              },
            },
          },
        },
      },
    );

    const childMeasures = Object.keys(schema.ir.models.children!.measures);
    for (const mName of childMeasures) {
      expect(mName.length <= 63).toBe(true);
    }

    // Find the two avg measures for colliding 63-char prefixes
    const avg63Measures = childMeasures.filter((m) =>
      m.startsWith(`avg_${"c_e".slice(0, 3)}`),
    );
    expect(avg63Measures.length).toBe(2);

    const engine = createEngine({ schema, executor: bunSqliteDriver(db) });
    const res = await engine.load({
      model: "parents",
      dimensions: ["label"],
      measures: [
        `kids.${avg63Measures[0]}`,
        `kids.${avg63Measures[1]}`,
      ],
    });
    expect(res.data).toEqual([
      {
        label: "P1",
        [`kids.${avg63Measures[0]}`]: 60,
        [`kids.${avg63Measures[1]}`]: 150,
      },
    ]);

    // Verify internal CTE aliases stay short (_m0_sum / _m0_cnt)
    const compiled = engine.compile({
      model: "parents",
      dimensions: ["label"],
      measures: [`kids.${avg63Measures[0]}`],
    });
    expect(compiled.sql).toContain('"_m0_sum"');
    expect(compiled.sql).toContain('"_m0_cnt"');

    db.close();
  });

  test("avoids dimension/measure collisions (count, sum_amount) and supports camelCase overlay overrides", async () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE metrics (
        id INTEGER PRIMARY KEY,
        count TEXT NOT NULL,
        sum_amount TEXT NOT NULL,
        amount INTEGER NOT NULL,
        amountCents INTEGER NOT NULL
      );
      INSERT INTO metrics VALUES (1, 'bucket_a', 'tag_1', 15, 1500), (2, 'bucket_a', 'tag_1', 25, 2500);
    `);

    const schema = fromTables(
      [
        {
          name: "metrics",
          columns: [
            { name: "count", type: "string" },
            { name: "sum_amount", type: "string" },
            { name: "amount", type: "integer" },
            { name: "amountCents", type: "integer" },
          ],
        },
      ],
      {
        overlay: {
          models: {
            metrics: {
              measures: {
                sum_amountCents: {
                  type: "sum",
                  column: "amountCents",
                  unit: "usd_cents",
                  description: "Total cents",
                },
              },
            },
          },
        },
      },
    );

    const measureNames = Object.keys(schema.ir.models.metrics!.measures);
    const autoCount = measureNames.find((m) => m.startsWith("count_"))!;
    const autoSumAmount = measureNames.find((m) =>
      m.startsWith("sum_amount_"),
    )!;
    expect(typeof autoCount).toBe("string");
    expect(typeof autoSumAmount).toBe("string");
    expect(schema.ir.models.metrics!.measures.sum_amountCents?.unit).toBe(
      "usd_cents",
    );

    // Selecting both conflicting dimensions AND auto-generated measures works cleanly
    const engine = createEngine({ schema, executor: bunSqliteDriver(db) });
    const res = await engine.load({
      model: "metrics",
      dimensions: ["count", "sum_amount"],
      measures: [autoCount, autoSumAmount, "sum_amountCents"],
    });
    expect(res.data).toEqual([
      {
        count: "bucket_a",
        sum_amount: "tag_1",
        [autoCount]: 2,
        [autoSumAmount]: 40,
        sum_amountCents: 4000,
      },
    ]);

    // Overlay measure colliding with a dimension name is rejected fail-closed
    expect(() =>
      fromTables(
        [
          {
            name: "metrics",
            columns: [{ name: "status", type: "string" }],
          },
        ],
        {
          overlay: {
            models: {
              metrics: {
                measures: {
                  status: { type: "count" },
                },
              },
            },
          },
        },
      ),
    ).toThrow(SchemaError);

    db.close();
  });

  test("validates overlays pre-compilation and supports empty catalog cleanly", () => {
    const emptySchema = fromTables([]);
    expect(emptySchema.ir).toEqual({ version: 1, models: {}, views: {} });
    const engine = createEngine({ schema: emptySchema });
    const emptyMeta = engine.meta();
    expect(emptyMeta.version).toBe(1);
    expect(emptyMeta.models).toEqual([]);
    expect(emptyMeta.views).toEqual([]);
    expect(emptyMeta.operators.length > 0).toBe(true);
    expect(emptyMeta.timeGrains.length > 0).toBe(true);
    expect(() =>
      compileQuery(emptySchema, { model: "anything", measures: ["count"] }),
    ).toThrow(QueryError);

    // Non-empty overlay on 0 tables rejected
    expect(() =>
      fromTables([], {
        overlay: {
          models: { ghost: { description: "nope" } },
        },
      }),
    ).toThrow(SchemaError);

    // Overlay referencing json column rejected
    expect(() =>
      fromTables(
        [
          {
            name: "events",
            columns: [{ name: "payload", type: "json" }],
          },
        ],
        {
          overlay: {
            models: {
              events: {
                measures: {
                  bad: { type: "count_distinct", column: "payload" },
                },
              },
            },
          },
        },
      ),
    ).toThrow(SchemaError);
    // Primary key column explicitly declared as json/blob is rejected fail-closed
    expect(() =>
      fromTables([
        {
          name: "bad_pk",
          columns: [{ name: "id", type: "blob" }],
        },
      ]),
    ).toThrow(SchemaError);

    expect(() =>
      fromTables([
        {
          name: "bad_pk_json",
          primaryKey: "pk",
          columns: [{ name: "pk", type: "json" }],
        },
      ]),
    ).toThrow(SchemaError);
  });
});
