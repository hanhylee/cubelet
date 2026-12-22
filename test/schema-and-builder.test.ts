import { describe, expect, test } from "bun:test";
import {
  defineModel,
  defineSchema,
  loadSchema,
  SchemaError,
  serializeSchema,
} from "../src/index.ts";

describe("schema builder and canonical JSON IR", () => {
  test("round-trips defineModel/defineSchema through JSON IR cleanly", () => {
    const customers = defineModel({
      name: "customers",
      table: "customers",
      primaryKey: "id",
      description: "Customer accounts",
      dimensions: {
        country: { column: "country", type: "string", enum: ["US", "CA", "GB"] },
        tier: { column: "tier", type: "string" },
      },
      measures: {
        customerCount: { type: "count" },
      },
    });

    const orders = defineModel({
      name: "orders",
      table: "orders",
      primaryKey: "id",
      grain: "one row per order",
      dimensions: {
        status: { column: "status", type: "string", enum: ["paid", "refunded"] },
        createdAt: {
          column: "created_at",
          type: "time",
          storage: "iso8601",
          grains: ["day", "week", "month"],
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
      },
      defaultFilters: [{ field: "status", op: "neq", value: "draft" }],
    });

    const schema = defineSchema({ models: [customers, orders] });
    const serialized = serializeSchema(schema);
    const reloaded = loadSchema(serialized);

    expect(reloaded.ir).toEqual(schema.ir);
    expect(reloaded.ir.version).toBe(1);
    expect(Object.keys(reloaded.ir.models)).toEqual(["customers", "orders"]);
  });

  test("rejects unknown relation targets", () => {
    const orders = defineModel({
      name: "orders",
      table: "orders",
      primaryKey: "id",
      dimensions: { id: { column: "id", type: "number" } },
      measures: { count: { type: "count" } },
      relations: {
        ghost: { target: "missing_table", type: "many_to_one", on: ["g_id", "id"] },
      },
    });
    expect(() => defineSchema({ models: [orders] })).toThrow(SchemaError);
  });

  test("rejects circular derived measures", () => {
    const bad = defineModel({
      name: "metrics",
      table: "metrics",
      primaryKey: "id",
      dimensions: {},
      measures: {
        a: { type: "derived", expr: "b + 1" },
        b: { type: "derived", expr: "a * 2" },
      },
    });
    expect(() => defineSchema({ models: [bad] })).toThrow(SchemaError);
  });

  test("rejects circular projected dimensions", () => {
    const m1 = defineModel({
      name: "m1",
      table: "m1",
      primaryKey: "id",
      dimensions: { x: { via: "r2.y" } },
      measures: { c: { type: "count" } },
      relations: { r2: { target: "m2", type: "many_to_one", on: ["m2_id", "id"] } },
    });
    const m2 = defineModel({
      name: "m2",
      table: "m2",
      primaryKey: "id",
      dimensions: { y: { via: "r1.x" } },
      measures: { c: { type: "count" } },
      relations: { r1: { target: "m1", type: "many_to_one", on: ["m1_id", "id"] } },
    });
    expect(() => defineSchema({ models: [m1, m2] })).toThrow(SchemaError);
  });

  test("rejects unsafe SQL identifiers", () => {
    expect(() =>
      defineModel({
        name: "orders",
        table: "orders; DROP TABLE users",
        primaryKey: "id",
        dimensions: {},
        measures: { c: { type: "count" } },
      }),
    ).toThrow(SchemaError);
  });
});
