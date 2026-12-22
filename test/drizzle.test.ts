import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { bunSqliteDriver } from "../src/drivers/index.ts";
import { fromDrizzleTable } from "../src/drizzle/index.ts";
import { createEngine, defineSchema, SemqliteError } from "../src/index.ts";

/**
 * Matches the exact runtime Symbol shape emitted by `drizzle-orm/sqlite-core`
 * `sqliteTable(...)` (verified against drizzle-orm 0.41).
 */
function makeDrizzleLikeTable(
  tableName: string,
  columns: Record<
    string,
    {
      name: string;
      dataType: string;
      columnType: string;
      primary?: boolean;
      notNull?: boolean;
      enumValues?: readonly string[];
    }
  >,
) {
  return {
    [Symbol.for("drizzle:Name")]: tableName,
    [Symbol.for("drizzle:Columns")]: columns,
    [Symbol.for("drizzle:IsDrizzleTable")]: true,
  };
}

describe("semqlite/drizzle interop", () => {
  test("infers dimensions, enums, timestamps, and PK from a Drizzle sqliteTable", async () => {
    const invoicesTable = makeDrizzleLikeTable("invoices", {
      id: { name: "id", dataType: "number", columnType: "SQLiteInteger", primary: true },
      orgId: { name: "org_id", dataType: "string", columnType: "SQLiteText" },
      status: {
        name: "status",
        dataType: "string",
        columnType: "SQLiteText",
        enumValues: ["open", "paid", "void"],
      },
      totalCents: { name: "total_cents", dataType: "number", columnType: "SQLiteInteger" },
      isRecurring: { name: "is_recurring", dataType: "boolean", columnType: "SQLiteBoolean" },
      issuedAt: { name: "issued_at", dataType: "date", columnType: "SQLiteTimestamp" },
    });

    const invoices = fromDrizzleTable<{ orgId: string }>(invoicesTable, {
      description: "Customer invoices",
      excludeColumns: ["org_id"],
      measures: {
        revenue: { type: "sum", column: "total_cents", unit: "usd_cents" },
      },
      policy: (ctx) => ({ field: "org_id", op: "eq", value: ctx.orgId }),
    });

    expect(invoices.ir.name).toBe("invoices");
    expect(invoices.ir.primaryKey).toBe("id");
    // org_id excluded from public catalog dimensions while still usable in policy!
    expect(invoices.ir.dimensions.orgId).toBeUndefined();
    expect(invoices.ir.dimensions.status).toEqual({
      column: "status",
      type: "string",
      enum: ["open", "paid", "void"],
    });
    expect(invoices.ir.dimensions.isRecurring).toEqual({
      column: "is_recurring",
      type: "boolean",
    });
    expect(invoices.ir.dimensions.issuedAt).toEqual({
      column: "issued_at",
      type: "time",
      storage: "unix_s",
    });

    const schema = defineSchema({ models: [invoices] });
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE invoices (
        id INTEGER PRIMARY KEY,
        org_id TEXT NOT NULL,
        status TEXT NOT NULL,
        total_cents INTEGER NOT NULL,
        is_recurring INTEGER NOT NULL,
        issued_at INTEGER NOT NULL
      );
      INSERT INTO invoices VALUES
        (1, 'org_1', 'paid', 4900, 1, 1767225600),
        (2, 'org_1', 'open', 1900, 0, 1767312000),
        (3, 'org_2', 'paid', 9900, 1, 1767225600);
    `);

    const engine = createEngine({ schema, executor: bunSqliteDriver(db) });
    const res = await engine.query(
      {
        model: "invoices",
        dimensions: ["status"],
        measures: ["count", "revenue"],
        sort: [{ field: "revenue", dir: "desc" }],
      },
      { context: { orgId: "org_1" } },
    );

    expect(res.rows).toEqual([
      { status: "paid", count: 1, revenue: 4900 },
      { status: "open", count: 1, revenue: 1900 },
    ]);
    db.close();
  });

  test("rejects non-Drizzle objects with DRIZZLE_INVALID", () => {
    expect(() => fromDrizzleTable({} as never)).toThrow(SemqliteError);
  });
});
