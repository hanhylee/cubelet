import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import {
  chartPivot,
  series,
  tablePivot,
  validateResultSet,
  validateSemanticQuery,
} from "../src/client/index.js";
import { bunSqliteDriver } from "../src/drivers/index.js";
import {
  buildResultSet,
  createEngine,
  createMemoryCache,
  decodeResultRows,
  defineModel,
  defineSchema,
  QueryError,
  type QueryExecutor,
} from "../src/index.js";

describe("ResultSet, engine.load, tenant-isolated CacheAdapter, and browser-safe cubelet/client", () => {
  test("engine.load strips SQL/params, decodes LEFT JOIN booleans, and isolates tenant caches", async () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE accounts (
        id INTEGER PRIMARY KEY,
        org_id TEXT NOT NULL,
        active INTEGER NOT NULL
      );
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        org_id TEXT NOT NULL,
        account_id INTEGER,
        paid INTEGER NOT NULL,
        status TEXT NOT NULL,
        amount INTEGER,
        created_at TEXT NOT NULL
      );
      INSERT INTO accounts VALUES (1, 'org_a', 1), (2, 'org_b', 0);
      INSERT INTO orders VALUES
        (10, 'org_a', 1, 1, 'ok', 100, '2026-05-04T00:00:00Z'),
        (11, 'org_a', NULL, 0, 'pending', NULL, '2026-05-11T00:00:00Z'),
        (20, 'org_b', 2, 1, 'ok', 999, '2026-05-04T00:00:00Z');
    `);

    const accounts = defineModel({
      name: "accounts",
      table: "accounts",
      primaryKey: "id",
      dimensions: {
        active: { column: "active", type: "boolean" },
      },
      measures: { count: { type: "count" } },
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
        paid: { column: "paid", type: "boolean" },
        status: {
          column: "status",
          type: "string",
          enum: ["ok", "pending"],
          enumLabels: { ok: "Completed", pending: "Pending Review" },
        },
        createdAt: {
          column: "created_at",
          type: "time",
          storage: "iso8601",
          grains: ["day", "week"],
        },
      },
      measures: {
        count: { type: "count" },
        totalAmount: { type: "sum", column: "amount", unit: "usd" },
      },
      relations: {
        account: {
          target: "accounts",
          type: "many_to_one",
          on: ["account_id", "id"],
        },
      },
      policy: (ctx: { orgId: string }) => ({
        field: "org_id",
        op: "eq",
        value: ctx.orgId,
      }),
    });

    const schema = defineSchema({ models: [accounts, orders] });
    const baseDriver = bunSqliteDriver(db);
    let execCount = 0;
    const countingDriver: QueryExecutor = {
      async query(sql, params) {
        execCount++;
        return baseDriver.query(sql, params);
      },
    };

    const cache = createMemoryCache({ maxEntries: 16 });
    const engine = createEngine({
      schema,
      executor: countingDriver,
      cache,
      defaultCacheTtlSeconds: 60,
      cacheNamespace: "test-ns",
    });

    const q = {
      model: "orders",
      timeDimension: "createdAt",
      timeGrain: "week" as const,
      dimensions: ["paid", "account.active", "status"],
      measures: ["count", "totalAmount"],
      sort: [{ field: "createdAt__week", dir: "asc" as const }],
    };

    // 1. First load for org_a -> miss
    const resA1 = await engine.load(q, { context: { orgId: "org_a" } });
    expect(execCount).toBe(1);
    expect("sql" in resA1).toBe(false);
    expect("params" in resA1).toBe(false);
    expect(resA1.meta.cached).toBe(false);
    expect(resA1.meta.rowCount).toBe(2);
    expect(resA1.meta.hitLimit).toBe(false);
    expect(resA1.data).toEqual([
      {
        createdAt__week: "2026-05-04",
        paid: true,
        "account.active": true,
        status: "ok",
        count: 1,
        totalAmount: 100,
      },
      {
        createdAt__week: "2026-05-11",
        paid: false,
        "account.active": null,
        status: "pending",
        count: 1,
        totalAmount: null,
      },
    ]);

    // 2. Second load for org_a -> cache hit (0 extra driver executions)
    const resA2 = await engine.load(q, { context: { orgId: "org_a" } });
    expect(execCount).toBe(1);
    expect(resA2.meta.cached).toBe(true);
    expect(resA2.data).toEqual(resA1.data);

    // 3. Load for org_b -> distinct SHA-256 key, zero cross-tenant leakage
    const resB = await engine.load(q, { context: { orgId: "org_b" } });
    expect(execCount).toBe(2);
    expect(resB.meta.cached).toBe(false);
    expect(resB.data).toEqual([
      {
        createdAt__week: "2026-05-04",
        paid: true,
        "account.active": false,
        status: "ok",
        count: 1,
        totalAmount: 999,
      },
    ]);

    // 4. bypassCache forces fresh execution
    const resA3 = await engine.load(q, {
      context: { orgId: "org_a" },
      bypassCache: true,
    });
    expect(execCount).toBe(3);
    expect(resA3.meta.cached).toBe(false);

    // 5. Client pivots: grouped timestamps + null aggregate preservation + enum labels
    const tbl = tablePivot(resA1, { resolveEnumLabels: true });
    expect(tbl.rows[0]!.status).toBe("Completed");
    expect(tbl.rows[1]!.status).toBe("Pending Review");

    const chart = chartPivot(resA1);
    expect(chart.xAxisKey).toBe("createdAt__week");
    expect(chart.categories).toEqual(["2026-05-04", "2026-05-11"]);
    expect(chart.series.find((s) => s.key === "totalAmount")?.values).toEqual([
      100,
      null,
    ]);

    // 6. Measure-only KPI query -> xAxisKey: null, categories: ["Total"]
    const kpi = await engine.load(
      { model: "orders", measures: ["count", "totalAmount"] },
      { context: { orgId: "org_a" } },
    );
    const kpiChart = chartPivot(kpi);
    expect(kpiChart.xAxisKey).toBeNull();
    expect(kpiChart.xAxisTitle).toBeNull();
    expect(kpiChart.categories).toEqual(["Total"]);
    expect(kpiChart.series.map((s) => [s.key, s.values])).toEqual([
      ["count", [2]],
      ["totalAmount", [100]],
    ]);

    // 7. Zero-row result preserves columns & annotation and sets hitLimit: false
    const emptyRes = await engine.load(
      {
        model: "orders",
        dimensions: ["status"],
        measures: ["count"],
        filters: [{ field: "status", op: "eq", value: "nonexistent" }],
      },
      { context: { orgId: "org_a" } },
    );
    expect(emptyRes.data).toEqual([]);
    expect(emptyRes.meta.rowCount).toBe(0);
    expect(emptyRes.meta.hitLimit).toBe(false);
    expect(emptyRes.columns.map((c) => c.alias)).toEqual(["status", "count"]);
    expect(chartPivot(emptyRes)).toEqual({
      xAxisKey: "status",
      xAxisTitle: "Status",
      categories: [],
      series: [{ key: "count", ref: "count", title: "Count", values: [] }],
    });

    // 8. Pure runtime validators round-trip & reject malformed queries and ResultSets
    expect(validateSemanticQuery(q).model).toBe("orders");
    expect(validateResultSet(resA1).meta.rowCount).toBe(2);
    expect(() =>
      validateSemanticQuery({ model: "orders", limit: 99999 }),
    ).toThrow(QueryError);
    // Reject missing selection & orphan timeGrain
    expect(() =>
      validateSemanticQuery({ model: "orders", timeGrain: "day" }),
    ).toThrow(QueryError);
    expect(() => validateSemanticQuery({ model: "orders" })).toThrow(QueryError);
    // Reject invalid filter operator operand shapes
    expect(() =>
      validateSemanticQuery({
        model: "orders",
        measures: ["count"],
        filters: [{ field: "status", op: "in", value: "ok" }],
      }),
    ).toThrow(QueryError);
    expect(() =>
      validateSemanticQuery({
        model: "orders",
        measures: ["count"],
        filters: [{ field: "status", op: "between", value: [1] }],
      }),
    ).toThrow(QueryError);
    expect(() =>
      validateSemanticQuery({
        model: "orders",
        measures: ["count"],
        filters: [{ field: "status", op: "is_null", value: true }],
      }),
    ).toThrow(QueryError);
    expect(() =>
      validateSemanticQuery({
        model: "orders",
        measures: ["count"],
        filters: [{ field: "status", op: "contains", value: 123 }],
      }),
    ).toThrow(QueryError);
    // Reject invalid ResultSet metadata (bad grain, non-string enumLabels)
    expect(() => validateResultSet({ bad: true })).toThrow(QueryError);
    expect(() =>
      validateResultSet({
        ...resA1,
        columns: [{ ...resA1.columns[0]!, grain: "century" }],
      }),
    ).toThrow(QueryError);
    expect(() =>
      validateResultSet({
        ...resA1,
        columns: [
          { ...resA1.columns[0]!, enumLabels: { ok: { nested: true } } },
        ],
      }),
    ).toThrow(QueryError);

    // 9. decodeResultRows normalizes missing keys to null and rejects non-finite numbers
    const compiled = engine.compile(
      { model: "orders", dimensions: ["paid"], measures: ["totalAmount"] },
      { context: { orgId: "org_a" } },
    );
    const built = buildResultSet(compiled, [{ paid: 1 }]);
    expect(built.data).toEqual([{ paid: true, totalAmount: null }]);
    expect(() =>
      decodeResultRows([{ paid: 1, totalAmount: Number.NaN }], compiled.meta.outputColumns),
    ).toThrow(QueryError);
    expect(series(built)[0]!.values).toEqual([null]);

    db.close();
  });

  test("packed cubelet/client export bundles cleanly for an isolated browser consumer with zero driver or Node/Bun imports", async () => {
    const repoRoot = resolve(import.meta.dir, "..");
    const distClient = resolve(repoRoot, "dist", "client", "index.js");

    // Read-only when dist/ already exists; build only if absent
    if (!existsSync(distClient)) {
      const buildRun = Bun.spawnSync(["bun", "run", "scripts/build.ts"], {
        cwd: repoRoot,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(buildRun.exitCode).toBe(0);
    }

    // Exercise real package.json "exports": { "./client": ... } resolution in an isolated temp dir
    const probe = Bun.spawnSync(
      [
        "bun",
        "-e",
        `
        import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
        import { tmpdir } from "node:os";
        import { join } from "node:path";
        const dir = mkdtempSync(join(tmpdir(), "cubelet-client-consumer-"));
        try {
          mkdirSync(join(dir, "node_modules"), { recursive: true });
          symlinkSync(${JSON.stringify(repoRoot)}, join(dir, "node_modules", "cubelet"), "dir");
          const entry = join(dir, "app.ts");
          writeFileSync(entry, 'import { chartPivot, tablePivot, series, validateSemanticQuery, validateResultSet } from "cubelet/client"; export { chartPivot, tablePivot, series, validateSemanticQuery, validateResultSet };');
          const res = await Bun.build({ entrypoints: [entry], target: "browser", format: "esm" });
          if (!res.success) process.exit(2);
          const code = await res.outputs[0].text();
          for (const forbidden of ["bun:sqlite", "better-sqlite3", "@libsql/client", "drizzle-orm", "node:"]) {
            if (code.includes(forbidden)) { console.error("FORBIDDEN:", forbidden); process.exit(3); }
          }
          if (!code.includes("chartPivot") || !code.includes("tablePivot")) process.exit(4);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
        `,
      ],
      { cwd: repoRoot, stdout: "pipe", stderr: "pipe" },
    );
    expect(probe.exitCode).toBe(0);
  });
});
