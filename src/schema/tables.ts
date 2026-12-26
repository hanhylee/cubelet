import { SchemaError } from "../errors.js";
import type {
  DimensionIR,
  DimensionType,
  MeasureIR,
  ModelIR,
  ModelOverlay,
  PolicyHook,
  ResolveTableHook,
  SchemaOverlay,
  SemanticSchema,
  TableColumnDef,
  TableDef,
  ViewIR,
} from "../types.js";
import {
  allocateSafeIdent,
  assertSafeIdentifier,
  assertSafeModelName,
} from "../utils/identifiers.js";
import { suggestIdentifiers } from "../utils/suggest.js";
import { defineSchema } from "./builder.js";

export interface FromTablesOptions<TCtx = Record<string, unknown>> {
  readonly overlay?: SchemaOverlay;
  readonly policies?: Readonly<Record<string, PolicyHook<TCtx>>>;
  readonly resolveTable?: ResolveTableHook;
}

const NUMERIC_COLUMN_TYPES = new Set(["number", "integer", "real"]);
const SKIPPED_COLUMN_TYPES = new Set(["json", "blob"]);

function mapColumnType(col: TableColumnDef): DimensionType | null {
  switch (col.type) {
    case "string":
    case "text":
      return "string";
    case "number":
    case "integer":
    case "real":
      return "number";
    case "boolean":
      return "boolean";
    case "time":
    case "timestamp":
      return "time";
    case "json":
    case "blob":
      return null;
    default: {
      const exhaustive: never = col.type;
      throw new SchemaError(
        `Unsupported column type "${String(exhaustive)}" on column "${col.name}"`,
      );
    }
  }
}

function buildValidColumns(table: TableDef): Set<string> {
  const pk = table.primaryKey ?? "id";
  assertSafeIdentifier(pk, `primaryKey on table "${table.name}"`);
  const valid = new Set<string>([pk]);
  for (const col of table.columns) {
    assertSafeIdentifier(col.name, `column name on table "${table.name}"`);
    if (SKIPPED_COLUMN_TYPES.has(col.type)) {
      if (col.name === pk) {
        throw new SchemaError(
          `Primary key column "${pk}" on table "${table.name}" cannot have unsupported type "${col.type}"`,
        );
      }
      continue;
    }
    valid.add(col.name);
  }
  return valid;
}

function visibleTableCols(
  modelName: string,
  cols: ReadonlySet<string>,
  fullOverlay: SchemaOverlay | undefined,
): string[] {
  const dimPatches = fullOverlay?.models?.[modelName]?.dimensions;
  if (!dimPatches) return [...cols];
  return [...cols].filter((c) => dimPatches[c]?.hidden !== true);
}

function validateOverlayForModel(
  modelName: string,
  overlay: ModelOverlay,
  colsByTable: ReadonlyMap<string, ReadonlySet<string>>,
  fullOverlay: SchemaOverlay | undefined,
): void {
  const localCols = colsByTable.get(modelName);
  if (!localCols) {
    throw new SchemaError(
      `Unknown overlay model "${modelName}"`,
      { model: modelName },
      suggestIdentifiers(modelName, [...colsByTable.keys()]),
    );
  }
  if (overlay.relations) {
    for (const [relName, rel] of Object.entries(overlay.relations)) {
      const targetCols = colsByTable.get(rel.target);
      if (!targetCols) {
        throw new SchemaError(
          `Overlay relation "${modelName}.${relName}" targets unknown model "${rel.target}"`,
          { model: modelName, relation: relName, target: rel.target },
          suggestIdentifiers(rel.target, [...colsByTable.keys()]),
        );
      }
      if (!localCols.has(rel.on[0])) {
        throw new SchemaError(
          `Overlay relation "${modelName}.${relName}" references unknown or unsupported local column "${rel.on[0]}"`,
          { model: modelName, relation: relName, column: rel.on[0] },
          suggestIdentifiers(
            rel.on[0],
            visibleTableCols(modelName, localCols, fullOverlay),
          ),
        );
      }
      if (!targetCols.has(rel.on[1])) {
        throw new SchemaError(
          `Overlay relation "${modelName}.${relName}" references unknown or unsupported target column "${rel.on[1]}" on "${rel.target}"`,
          {
            model: modelName,
            relation: relName,
            target: rel.target,
            column: rel.on[1],
          },
          suggestIdentifiers(
            rel.on[1],
            visibleTableCols(rel.target, targetCols, fullOverlay),
          ),
        );
      }
    }
  }
  if (overlay.measures) {
    for (const [mName, mDef] of Object.entries(overlay.measures)) {
      if (mDef.type !== "derived" && mDef.column !== undefined) {
        if (!localCols.has(mDef.column)) {
          throw new SchemaError(
            `Overlay measure "${modelName}.${mName}" references unknown or unsupported column "${mDef.column}"`,
            { model: modelName, measure: mName, column: mDef.column },
            suggestIdentifiers(
              mDef.column,
              visibleTableCols(modelName, localCols, fullOverlay),
            ),
          );
        }
      }
    }
  }
}

function buildModelFromTable(
  table: TableDef,
  overlay: ModelOverlay | undefined,
): ModelIR {
  const pk = table.primaryKey ?? "id";
  const dimensions: Record<string, DimensionIR> = {
    [pk]: { column: pk, type: "number" },
  };
  const numericCols: string[] = [];

  for (const col of table.columns) {
    const mapped = mapColumnType(col);
    if (!mapped) continue;
    dimensions[col.name] = {
      column: col.name,
      type: mapped,
      ...(col.description ? { description: col.description } : {}),
      ...(mapped === "time" ? { storage: col.storage ?? "iso8601" } : {}),
    };
    if (NUMERIC_COLUMN_TYPES.has(col.type)) {
      numericCols.push(col.name);
    }
  }

  // Apply dimension overlays (enrich existing columns or add projected `via:` dimensions)
  if (overlay?.dimensions) {
    for (const [dimName, dimPatch] of Object.entries(overlay.dimensions)) {
      assertSafeIdentifier(
        dimName,
        `overlay dimension "${dimName}" on model "${table.name}"`,
      );
      if (dimPatch.via !== undefined) {
        const existing = dimensions[dimName];
        if (existing && "column" in existing) {
          throw new SchemaError(
            `Overlay projected dimension "${table.name}.${dimName}" cannot shadow physical column "${dimName}"`,
            { model: table.name, dimension: dimName, via: dimPatch.via },
          );
        }
        dimensions[dimName] = {
          via: dimPatch.via,
          ...(dimPatch.description ? { description: dimPatch.description } : {}),
          ...(dimPatch.hidden !== undefined ? { hidden: dimPatch.hidden } : {}),
        };
        continue;
      }
      const existing = dimensions[dimName];
      if (!existing || !("column" in existing)) {
        const visibleCandidates = Object.keys(dimensions).filter(
          (k) =>
            dimensions[k]?.hidden !== true &&
            overlay.dimensions?.[k]?.hidden !== true,
        );
        throw new SchemaError(
          `Overlay dimension "${table.name}.${dimName}" does not match an existing non-json column`,
          { model: table.name, dimension: dimName },
          suggestIdentifiers(dimName, visibleCandidates),
        );
      }
      dimensions[dimName] = {
        ...existing,
        ...(dimPatch.description !== undefined
          ? { description: dimPatch.description }
          : {}),
        ...(dimPatch.enum !== undefined ? { enum: dimPatch.enum } : {}),
        ...(dimPatch.enumLabels !== undefined
          ? { enumLabels: dimPatch.enumLabels }
          : {}),
        ...(dimPatch.grains !== undefined ? { grains: dimPatch.grains } : {}),
        ...(dimPatch.hidden !== undefined ? { hidden: dimPatch.hidden } : {}),
      };
    }
  }

  const measures: Record<string, MeasureIR> = {};
  const dimensionNames = new Set(Object.keys(dimensions));
  const reservedNames = new Set<string>(dimensionNames);
  const overlayMeasureNames = new Set<string>();

  if (overlay?.measures) {
    for (const [mName, mDef] of Object.entries(overlay.measures)) {
      assertSafeIdentifier(
        mName,
        `overlay measure "${mName}" on model "${table.name}"`,
      );
      if (dimensionNames.has(mName)) {
        throw new SchemaError(
          `Overlay measure "${table.name}.${mName}" collides with dimension "${mName}"`,
        );
      }
      measures[mName] = mDef;
      reservedNames.add(mName);
      overlayMeasureNames.add(mName);
    }
  }

  // Auto-generate baseline count measure unless overridden by overlay
  if (!overlayMeasureNames.has("count")) {
    const countName = allocateSafeIdent(
      "count",
      `${table.name}:count`,
      reservedNames,
    );
    measures[countName] = { type: "count" };
  }

  // Auto-generate baseline sum/avg/min/max for every numeric column.
  // Aggregates over hidden numeric columns inherit `hidden: true` so grouping by PK cannot leak values.
  const aggs = ["sum", "avg", "min", "max"] as const;
  for (const colName of numericCols) {
    const colHidden = dimensions[colName]?.hidden === true;
    for (const agg of aggs) {
      const rawBase = `${agg}_${colName}`;
      if (overlayMeasureNames.has(rawBase)) continue;
      const allocated = allocateSafeIdent(
        rawBase,
        `${table.name}:${agg}:${colName}`,
        reservedNames,
      );
      measures[allocated] = {
        type: agg,
        column: colName,
        ...(colHidden ? { hidden: true } : {}),
      };
    }
  }

  return {
    name: table.name,
    table: table.name,
    primaryKey: pk,
    ...(overlay?.description ? { description: overlay.description } : {}),
    ...(overlay?.grain ? { grain: overlay.grain } : {}),
    dimensions,
    measures,
    ...(overlay?.relations ? { relations: overlay.relations } : {}),
    ...(overlay?.defaultFilters
      ? { defaultFilters: overlay.defaultFilters }
      : {}),
  };
}

/**
 * Generic dynamic-table schema builder: converts runtime table/column
 * inventories and optional declarative overlays/views into a validated
 * SemanticSchema with collision-safe <=63-char measures and resolveTable wiring.
 */
export function fromTables<TCtx = Record<string, unknown>>(
  tables: readonly TableDef[],
  options: FromTablesOptions<TCtx> = {},
): SemanticSchema<TCtx> {
  const overlay = options.overlay;
  const physicalByLogical = new Map<string, string>();
  const colsByTable = new Map<string, Set<string>>();

  for (const table of tables) {
    assertSafeModelName(table.name, "table name");
    if (colsByTable.has(table.name)) {
      throw new SchemaError(`Duplicate table name "${table.name}"`);
    }
    if (table.physicalTable !== undefined) {
      assertSafeModelName(
        table.physicalTable,
        `physicalTable for "${table.name}"`,
      );
      physicalByLogical.set(table.name, table.physicalTable);
    }
    colsByTable.set(table.name, buildValidColumns(table));
  }

  const hasOverlayModels =
    overlay?.models !== undefined && Object.keys(overlay.models).length > 0;
  const hasOverlayViews =
    overlay?.views !== undefined && Object.keys(overlay.views).length > 0;

  if (tables.length === 0) {
    if (hasOverlayModels || hasOverlayViews) {
      throw new SchemaError(
        "Overlay cannot reference models or views when no tables exist",
      );
    }
    if (options.policies && Object.keys(options.policies).length > 0) {
      throw new SchemaError(
        "Policies cannot be registered when no tables exist",
      );
    }
    return defineSchema<TCtx>({
      models: [],
      allowEmpty: true,
      resolveTable: options.resolveTable,
    });
  }

  if (overlay?.models) {
    for (const [modelName, modelOverlay] of Object.entries(overlay.models)) {
      validateOverlayForModel(modelName, modelOverlay, colsByTable, overlay);
    }
  }

  const models: ModelIR[] = tables.map((t) =>
    buildModelFromTable(t, overlay?.models?.[t.name]),
  );

  const views: ViewIR[] = [];
  if (overlay?.views) {
    for (const [viewName, rawView] of Object.entries(overlay.views)) {
      if ("name" in rawView && rawView.name !== undefined && rawView.name !== viewName) {
        throw new SchemaError(
          `Overlay view key "${viewName}" does not match view.name "${rawView.name}"`,
        );
      }
      views.push({ ...rawView, name: viewName });
    }
  }

  const resolveTable: ResolveTableHook | undefined =
    physicalByLogical.size > 0 || options.resolveTable
      ? (logical, declared) => {
          const mapped = physicalByLogical.get(logical);
          if (mapped !== undefined) return mapped;
          return options.resolveTable
            ? options.resolveTable(logical, declared)
            : declared;
        }
      : undefined;

  return defineSchema<TCtx>({
    models,
    views,
    policies: options.policies,
    resolveTable,
  });
}
