import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  betterSqlite3Driver,
  bunSqliteDriver,
  d1Driver,
  libsqlDriver,
  type BetterSqlite3DatabaseLike,
  type D1DatabaseLike,
  type LibSqlClientLike,
} from "../src/drivers/index.ts";
import { createEngine, defineModel, defineSchema } from "../src/index.ts";

const simpleSchema = defineSchema({
  models: [
    defineModel({
      name: "events",
      table: "events",
      primaryKey: "id",
      dimensions: { kind: { column: "kind", type: "string" } },
      measures: { total: { type: "count" } },
    }),
  ],
});

describe("SQLite driver adapters", () => {
  test("bunSqliteDriver executes live queries", async () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE events (id INTEGER PRIMARY KEY, kind TEXT); INSERT INTO events VALUES (1,'click'),(2,'click');`);
    const engine = createEngine({
      schema: simpleSchema,
      executor: bunSqliteDriver(db),
    });
    const res = await engine.query({
      model: "events",
      dimensions: ["kind"],
      measures: ["total"],
    });
    expect(res.rows).toEqual([{ kind: "click", total: 2 }]);
    db.close();
  });

  test("d1Driver binds params and unwraps results", async () => {
    const seen: { sql: string; params: unknown[] }[] = [];
    const mockD1: D1DatabaseLike = {
      prepare(sql) {
        let bound: unknown[] = [];
        return {
          bind(...values) {
            bound = values;
            return this;
          },
          async all<T>() {
            seen.push({ sql, params: bound });
            return {
              success: true,
              results: [{ kind: "signup", total: 7 } as T],
            };
          },
        };
      },
    };

    const engine = createEngine({
      schema: simpleSchema,
      executor: d1Driver(mockD1),
    });
    const res = await engine.query({
      model: "events",
      dimensions: ["kind"],
      measures: ["total"],
      filters: [{ field: "kind", op: "eq", value: "signup" }],
    });
    expect(res.rows).toEqual([{ kind: "signup", total: 7 }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.params).toEqual(["signup"]);
  });

  test("d1Driver throws when D1 reports success: false", async () => {
    const failingD1: D1DatabaseLike = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async all() {
            return { success: false, error: "D1_ERROR: too many SQL variables" };
          },
        };
      },
    };
    const driver = d1Driver(failingD1);
    await expect(driver.query("SELECT 1", [])).rejects.toThrow(
      "D1_ERROR: too many SQL variables",
    );
  });

  test("betterSqlite3Driver calls prepare().all(...params)", async () => {
    const mockBetter: BetterSqlite3DatabaseLike = {
      prepare(_sql) {
        return {
          all(...params) {
            return [{ kind: params[0], total: 3 }];
          },
        };
      },
    };
    const engine = createEngine({
      schema: simpleSchema,
      executor: betterSqlite3Driver(mockBetter),
    });
    const res = await engine.query({
      model: "events",
      dimensions: ["kind"],
      measures: ["total"],
      filters: [{ field: "kind", op: "eq", value: "view" }],
    });
    expect(res.rows).toEqual([{ kind: "view", total: 3 }]);
  });

  test("libsqlDriver normalizes tuple rows and object rows via columns", async () => {
    const mockLibSql: LibSqlClientLike = {
      async execute(_stmt) {
        return {
          columns: ["kind", "total"],
          rows: [
            ["click", 4],
            { kind: "view", total: 9 },
          ],
        };
      },
    };
    const engine = createEngine({
      schema: simpleSchema,
      executor: libsqlDriver(mockLibSql),
    });
    const res = await engine.query({
      model: "events",
      dimensions: ["kind"],
      measures: ["total"],
    });
    expect(res.rows).toEqual([
      { kind: "click", total: 4 },
      { kind: "view", total: 9 },
    ]);
  });
});
