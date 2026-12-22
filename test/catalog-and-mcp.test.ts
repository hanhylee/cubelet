import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { bunSqliteDriver } from "../src/drivers/index.ts";
import {
  createEngine,
  defineModel,
  defineSchema,
} from "../src/index.ts";

describe("agent catalog, MCP tool dispatch, and logical-to-physical resolveTable", () => {
  test("describes models cleanly, hides hidden fields, and wires MCP tools end-to-end", async () => {
    const db = new Database(":memory:");
    // Simulate Nosta's managed physical tables (`t_<uuid>`) mapped from logical names!
    db.exec(`
      CREATE TABLE t_a1b2c3d4 (
        id INTEGER PRIMARY KEY,
        date TEXT NOT NULL,
        run_id TEXT NOT NULL,
        status TEXT NOT NULL,
        gsc_clicks INTEGER NOT NULL,
        internal_secret TEXT
      );
      CREATE TABLE t_e5f60708 (
        id INTEGER PRIMARY KEY,
        run_id TEXT NOT NULL,
        degraded INTEGER NOT NULL
      );

      INSERT INTO t_e5f60708 VALUES (1, 'r1', 0), (2, 'r2', 1);
      INSERT INTO t_a1b2c3d4 VALUES
        (1, '2026-05-01', 'r1', 'ok', 120, 'hidden-val'),
        (2, '2026-05-02', 'r2', 'ok', 80,  'hidden-val');
    `);

    const physicalMap: Record<string, string> = {
      outcomes: "t_a1b2c3d4",
      pulses: "t_e5f60708",
    };

    const pulses = defineModel({
      name: "pulses",
      table: "pulses",
      primaryKey: "id",
      description: "Daily collection pulse health",
      dimensions: {
        runId: { column: "run_id", type: "string" },
        degraded: { column: "degraded", type: "boolean" },
      },
      measures: {
        pulseCount: { type: "count" },
      },
    });

    const outcomes = defineModel({
      name: "outcomes",
      table: "outcomes",
      primaryKey: "id",
      description: "Daily growth outcomes",
      grain: "one row per run",
      dimensions: {
        date: { column: "date", type: "time", storage: "iso8601", grains: ["day", "week"] },
        status: {
          column: "status",
          type: "string",
          enum: ["ok", "failed"],
          enumLabels: { ok: "Succeeded", failed: "Failed" },
        },
        secret: { column: "internal_secret", type: "string", hidden: true },
        degraded: { via: "pulse.degraded" },
      },
      measures: {
        runs: { type: "count" },
        clicks: { type: "sum", column: "gsc_clicks", unit: "clicks" },
      },
      relations: {
        pulse: { target: "pulses", type: "many_to_one", on: ["run_id", "run_id"] },
      },
    });

    const schema = defineSchema({
      models: [pulses, outcomes],
      resolveTable: (logical) => physicalMap[logical] ?? logical,
    });

    const engine = createEngine({ schema, executor: bunSqliteDriver(db) });

    // 1. Compact catalog omits hidden fields and resolves projected `via:` dimension metadata
    const catalog = engine.describe();
    const outModel = catalog.models.find((m) => m.name === "outcomes")!;
    expect(outModel.dimensions.map((d) => d.name)).toEqual([
      "date",
      "status",
      "degraded",
    ]);
    expect(outModel.dimensions.find((d) => d.name === "degraded")?.type).toBe(
      "boolean",
    );
    expect(outModel.measures.find((m) => m.name === "clicks")?.unit).toBe(
      "clicks",
    );

    // 2. MCP tools schema
    const tools = engine.toMcpTools({ prefix: "analytics_" });
    expect(tools.map((t) => t.name)).toEqual([
      "analytics_list_models",
      "analytics_describe_model",
      "analytics_query_metrics",
    ]);

    // 3. End-to-end MCP tool dispatch against physical `t_<uuid>` tables
    const listRes = (await engine.handleMcpToolCall(
      "analytics_list_models",
      {},
      { prefix: "analytics_" },
    )) as { models: { name: string }[] };
    expect(listRes.models.map((m) => m.name)).toEqual(["pulses", "outcomes"]);

    const queryRes = (await engine.handleMcpToolCall(
      "analytics_query_metrics",
      {
        model: "outcomes",
        dimensions: ["degraded"],
        measures: ["clicks", "runs"],
        sort: [{ field: "clicks", dir: "desc" }],
      },
      { prefix: "analytics_" },
    )) as { rows: Record<string, unknown>[]; meta: { joinsUsed: string[] } };

    expect(queryRes.rows).toEqual([
      { degraded: 0, clicks: 120, runs: 1 },
      { degraded: 1, clicks: 80, runs: 1 },
    ]);
    expect(queryRes.meta.joinsUsed).toEqual(["pulse"]);

    // Verify compiled SQL hits the physical hashed table names
    const explained = engine.explain({
      model: "outcomes",
      dimensions: ["degraded"],
      measures: ["clicks"],
    });
    expect(explained.sql).toContain('FROM "t_a1b2c3d4"');
    expect(explained.sql).toContain('LEFT JOIN "t_e5f60708"');

    db.close();
  });
});
