import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { bunSqliteDriver } from "../src/drivers/index.ts";
import { createEngine, SemqliteError } from "../src/index.ts";
import { parseYaml, parseYamlSchema } from "../src/yaml/index.ts";

const SAMPLE_YAML = `
# Canonical Semqlite YAML schema
version: 1
models:
  customers:
    table: customers
    primaryKey: id
    description: >
      Paying customer accounts
      grouped by plan tier.
    dimensions:
      tier:
        column: tier
        type: string
        enum: [free, pro, enterprise]
    measures:
      accounts:
        type: count

  orders:
    table: orders
    primaryKey: id
    grain: one row per order
    dimensions:
      status:
        column: status
        type: string
        enum: ["paid", "refunded"]
      createdAt:
        column: created_at
        type: time
        storage: iso8601
        grains: [day, week, month]
      tier:
        via: customer.tier
    measures:
      orderCount:
        type: count
      revenue:
        type: sum
        column: amount_cents
        unit: usd_cents
      aov:
        type: derived
        expr: "revenue / orderCount"
        unit: usd_cents
    relations:
      customer:
        target: customers
        type: many_to_one
        on: [customer_id, id]
    defaultFilters:
      - field: status
        op: eq
        value: paid
`;

describe("semqlite/yaml zero-dependency YAML loader", () => {
  test("parses multi-model YAML into canonical IR and executes against bun:sqlite", async () => {
    const schema = parseYamlSchema(SAMPLE_YAML);
    expect(schema.ir.models.customers?.description).toBe(
      "Paying customer accounts grouped by plan tier.",
    );

    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE customers (id INTEGER PRIMARY KEY, tier TEXT NOT NULL);
      CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL, status TEXT NOT NULL, amount_cents INTEGER NOT NULL, created_at TEXT NOT NULL);
      INSERT INTO customers VALUES (1, 'pro'), (2, 'enterprise');
      INSERT INTO orders VALUES
        (1, 1, 'paid', 2000, '2026-06-01'),
        (2, 1, 'refunded', 5000, '2026-06-02'),
        (3, 2, 'paid', 8000, '2026-06-03');
    `);

    const engine = createEngine({ schema, executor: bunSqliteDriver(db) });
    const res = await engine.query({
      model: "orders",
      dimensions: ["tier"],
      measures: ["orderCount", "revenue", "aov"],
      sort: [{ field: "revenue", dir: "desc" }],
    });

    expect(res.rows).toEqual([
      { tier: "enterprise", orderCount: 1, revenue: 8000, aov: 8000 },
      { tier: "pro", orderCount: 1, revenue: 2000, aov: 2000 },
    ]);
    db.close();
  });

  test("parses flow maps, comments, booleans, numbers, and rejects tabs", () => {
    const parsed = parseYaml(`
      flag: true # inline comment
      ratio: 0.75
      empty: null
      inline: { field: "a:b", op: eq, value: "hash # inside" }
    `) as Record<string, unknown>;

    expect(parsed.flag).toBe(true);
    expect(parsed.ratio).toBe(0.75);
    expect(parsed.empty).toBeNull();
    expect(parsed.inline).toEqual({
      field: "a:b",
      op: "eq",
      value: "hash # inside",
    });

    expect(() => parseYaml("models:\n\tbad: 1")).toThrow(SemqliteError);
  });
});
