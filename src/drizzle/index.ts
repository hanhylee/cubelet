import { SemqliteError } from "../errors.ts";
import { defineModel, type TypedModel } from "../schema/builder.ts";
import type {
  DimensionIR,
  DimensionType,
  FilterClause,
  MeasureIR,
  PolicyHook,
  RelationIR,
  TimeStorage,
} from "../types.ts";

const DRIZZLE_NAME_SYM = Symbol.for("drizzle:Name");
const DRIZZLE_COLUMNS_SYM = Symbol.for("drizzle:Columns");

export interface DrizzleColumnLike {
  readonly name: string;
  readonly dataType?: string;
  readonly columnType?: string;
  readonly primary?: boolean;
  readonly notNull?: boolean;
  readonly enumValues?: readonly string[];
}

export interface DrizzleSQLiteTableLike {
  readonly [key: symbol]: unknown;
}

export interface FromDrizzleOverrides<TCtx = Record<string, unknown>> {
  /** Override the logical model name (defaults to the Drizzle table name). */
  readonly name?: string;
  /** Override primaryKey if not marked `.primaryKey()` in Drizzle. */
  readonly primaryKey?: string;
  readonly grain?: string;
  readonly description?: string;
  /** Omit sensitive/internal columns (e.g. ["org_id", "password_hash"]) from public dimensions. */
  readonly excludeColumns?: readonly string[];
  /** Override or add dimensions (merges on top of auto-inferred Drizzle columns). */
  readonly dimensions?: Readonly<Record<string, DimensionIR>>;
  /** Override or add measures (merges on top of default `{ count: { type: "count" } }`). */
  readonly measures?: Readonly<Record<string, MeasureIR>>;
  readonly relations?: Readonly<Record<string, RelationIR>>;
  readonly defaultFilters?: readonly FilterClause[];
  readonly requirePolicy?: boolean;
  readonly policy?: PolicyHook<TCtx>;
}

function inferDimensionFromDrizzleColumn(col: DrizzleColumnLike): {
  type: DimensionType;
  storage?: TimeStorage;
} {
  const ct = (col.columnType ?? "").toLowerCase();
  const dt = (col.dataType ?? "").toLowerCase();

  if (ct.includes("timestamp") || dt === "date") {
    if (ct.includes("ms")) return { type: "time", storage: "unix_ms" };
    if (ct.includes("integer") || dt === "date") {
      return { type: "time", storage: "unix_s" };
    }
    return { type: "time", storage: "iso8601" };
  }
  if (ct.includes("boolean") || dt === "boolean") {
    return { type: "boolean" };
  }
  if (
    dt === "number" ||
    dt === "bigint" ||
    ct.includes("integer") ||
    ct.includes("real") ||
    ct.includes("numeric")
  ) {
    return { type: "number" };
  }
  return { type: "string" };
}

/**
 * Converts a Drizzle `sqliteTable(...)` definition into a validated Semqlite
 * model without importing `drizzle-orm` at runtime.
 */
export function fromDrizzleTable<TCtx = Record<string, unknown>>(
  table: DrizzleSQLiteTableLike,
  overrides: FromDrizzleOverrides<TCtx> = {},
): TypedModel<
  string,
  Record<string, DimensionIR>,
  Record<string, MeasureIR>,
  Record<string, RelationIR>,
  TCtx
> {
  if (!table || typeof table !== "object") {
    throw new SemqliteError(
      "DRIZZLE_INVALID",
      "fromDrizzleTable() expects a Drizzle sqliteTable object",
    );
  }

  const record = table as Record<symbol, unknown>;
  const tableName = record[DRIZZLE_NAME_SYM];
  const rawColumns = record[DRIZZLE_COLUMNS_SYM];

  if (typeof tableName !== "string" || !tableName) {
    throw new SemqliteError(
      "DRIZZLE_INVALID",
      'Object is missing Drizzle table name metadata (Symbol.for("drizzle:Name"))',
    );
  }
  if (!rawColumns || typeof rawColumns !== "object") {
    throw new SemqliteError(
      "DRIZZLE_INVALID",
      'Object is missing Drizzle column metadata (Symbol.for("drizzle:Columns"))',
    );
  }

  const excluded = new Set(overrides.excludeColumns ?? []);
  const inferredDims: Record<string, DimensionIR> = {};
  let detectedPk: string | undefined;

  for (const [propKey, colRaw] of Object.entries(
    rawColumns as Record<string, DrizzleColumnLike>,
  )) {
    if (!colRaw || typeof colRaw.name !== "string") continue;
    if (colRaw.primary && !detectedPk) {
      detectedPk = colRaw.name;
    }
    if (excluded.has(propKey) || excluded.has(colRaw.name)) {
      continue;
    }
    const inferred = inferDimensionFromDrizzleColumn(colRaw);
    inferredDims[propKey] = {
      column: colRaw.name,
      type: inferred.type,
      ...(inferred.storage ? { storage: inferred.storage } : {}),
      ...(colRaw.enumValues && colRaw.enumValues.length > 0
        ? { enum: [...colRaw.enumValues] }
        : {}),
    };
  }

  const primaryKey = overrides.primaryKey ?? detectedPk;
  if (!primaryKey) {
    throw new SemqliteError(
      "DRIZZLE_INVALID",
      `Could not detect a primaryKey on Drizzle table "${tableName}". Pass overrides.primaryKey explicitly.`,
    );
  }

  const dimensions: Record<string, DimensionIR> = {
    ...inferredDims,
    ...(overrides.dimensions ?? {}),
  };

  const measures: Record<string, MeasureIR> = {
    count: { type: "count" },
    ...(overrides.measures ?? {}),
  };

  return defineModel({
    name: overrides.name ?? tableName,
    table: tableName,
    primaryKey,
    ...(overrides.grain ? { grain: overrides.grain } : {}),
    ...(overrides.description ? { description: overrides.description } : {}),
    dimensions,
    measures,
    ...(overrides.relations ? { relations: overrides.relations } : {}),
    ...(overrides.defaultFilters
      ? { defaultFilters: overrides.defaultFilters }
      : {}),
    ...(overrides.requirePolicy !== undefined
      ? { requirePolicy: overrides.requirePolicy }
      : {}),
    ...(overrides.policy ? { policy: overrides.policy } : {}),
  });
}
