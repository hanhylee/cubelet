import { PolicyError } from "../errors.js";
import type {
  DimensionOverlay,
  FilterClause,
  MeasureIR,
  ModelOverlay,
  RelationIR,
  SchemaOverlay,
  ViewIR,
} from "../types.js";

type ViewOverlayEntry = Omit<ViewIR, "name"> | ViewIR;

function mergeDimensionOverlay(
  modelName: string,
  dimName: string,
  base: DimensionOverlay | undefined,
  override: DimensionOverlay,
): DimensionOverlay {
  if (!base) return { ...override };
  if (override.via !== undefined && base.via !== override.via) {
    throw new PolicyError(
      `Overlay cannot rebind dimension "${modelName}.${dimName}" to via "${override.via}"`,
      { model: modelName, dimension: dimName, via: override.via },
    );
  }
  const hidden = base.hidden === true ? true : override.hidden;
  const description = override.description ?? base.description;
  const via = base.via;
  if (via !== undefined) {
    return {
      via,
      ...(description !== undefined ? { description } : {}),
      ...(hidden !== undefined ? { hidden } : {}),
    };
  }
  return {
    ...base,
    ...override,
    ...(description !== undefined ? { description } : {}),
    ...(hidden !== undefined ? { hidden } : {}),
  };
}

function findHiddenFilterField(
  clauses: readonly FilterClause[] | undefined,
  baseDimensions: Readonly<Record<string, DimensionOverlay>> | undefined,
): string | null {
  if (!clauses || !baseDimensions) return null;
  for (const clause of clauses) {
    if ("and" in clause) {
      const hit = findHiddenFilterField(clause.and, baseDimensions);
      if (hit) return hit;
    } else if ("or" in clause) {
      const hit = findHiddenFilterField(clause.or, baseDimensions);
      if (hit) return hit;
    } else if (baseDimensions[clause.field]?.hidden === true) {
      return clause.field;
    }
  }
  return null;
}

function mergeMeasureOverlay(
  modelName: string,
  measureName: string,
  base: MeasureIR | undefined,
  override: MeasureIR,
  baseDimensions: Readonly<Record<string, DimensionOverlay>> | undefined,
): MeasureIR {
  const hidden = base?.hidden === true ? true : override.hidden;
  if (override.type !== "derived" && hidden !== true) {
    if (
      override.column !== undefined &&
      baseDimensions?.[override.column]?.hidden === true
    ) {
      const baseAuthorizedColumn =
        base !== undefined &&
        base.type !== "derived" &&
        base.hidden !== true &&
        base.column === override.column;
      if (!baseAuthorizedColumn) {
        throw new PolicyError(
          `Overlay measure "${modelName}.${measureName}" cannot aggregate hidden column "${override.column}"`,
          { model: modelName, measure: measureName, column: override.column },
        );
      }
    }
    const hiddenFilterField = findHiddenFilterField(
      override.filters,
      baseDimensions,
    );
    if (hiddenFilterField !== null) {
      throw new PolicyError(
        `Overlay measure "${modelName}.${measureName}" cannot filter on hidden dimension "${hiddenFilterField}"`,
        { model: modelName, measure: measureName, field: hiddenFilterField },
      );
    }
  }
  if (!base) return { ...override };
  if (base.type !== "derived" && override.type !== "derived") {
    const filters =
      base.filters?.length || override.filters?.length
        ? [...(base.filters ?? []), ...(override.filters ?? [])]
        : undefined;
    return {
      ...override,
      ...(filters ? { filters } : {}),
      ...(hidden !== undefined ? { hidden } : {}),
    };
  }
  if (base.type !== "derived" && base.filters?.length && override.type === "derived") {
    throw new PolicyError(
      `Overlay cannot replace filtered base measure "${modelName}.${measureName}" with a derived measure`,
      { model: modelName, measure: measureName },
    );
  }
  return {
    ...override,
    ...(hidden !== undefined ? { hidden } : {}),
  };
}

function mergeRelationOverlay(
  modelName: string,
  relName: string,
  base: RelationIR | undefined,
  override: RelationIR,
): RelationIR {
  if (!base) return { ...override, on: [override.on[0], override.on[1]] };
  if (
    override.target !== base.target ||
    override.type !== base.type ||
    override.on[0] !== base.on[0] ||
    override.on[1] !== base.on[1]
  ) {
    throw new PolicyError(
      `Overlay cannot redefine relation "${modelName}.${relName}" target or join keys`,
      { model: modelName, relation: relName },
    );
  }
  const description = override.description ?? base.description;
  return {
    target: base.target,
    type: base.type,
    on: [base.on[0], base.on[1]],
    ...(description !== undefined ? { description } : {}),
  };
}

function mergeRecord<T>(
  base: Readonly<Record<string, T>> | undefined,
  override: Readonly<Record<string, T>> | undefined,
  combine: (key: string, b: T | undefined, o: T) => T,
): Record<string, T> | undefined {
  if (!base && !override) return undefined;
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(base ?? {})) {
    out[k] = v;
  }
  for (const [k, v] of Object.entries(override ?? {})) {
    out[k] = combine(k, base?.[k], v);
  }
  return out;
}

function mergeModelOverlay(
  modelName: string,
  base: ModelOverlay | undefined,
  override: ModelOverlay,
): ModelOverlay {
  if (!base) return { ...override };
  const dimensions = mergeRecord(
    base.dimensions,
    override.dimensions,
    (k, b, o) => mergeDimensionOverlay(modelName, k, b, o),
  );
  const measures = mergeRecord(base.measures, override.measures, (k, b, o) =>
    mergeMeasureOverlay(modelName, k, b, o, base.dimensions),
  );
  const relations = mergeRecord(base.relations, override.relations, (k, b, o) =>
    mergeRelationOverlay(modelName, k, b, o),
  );
  const defaultFilters =
    base.defaultFilters?.length || override.defaultFilters?.length
      ? [...(base.defaultFilters ?? []), ...(override.defaultFilters ?? [])]
      : undefined;
  const description = override.description ?? base.description;
  const grain = override.grain ?? base.grain;
  return {
    ...(description !== undefined ? { description } : {}),
    ...(grain !== undefined ? { grain } : {}),
    ...(dimensions ? { dimensions } : {}),
    ...(measures ? { measures } : {}),
    ...(relations ? { relations } : {}),
    ...(defaultFilters ? { defaultFilters } : {}),
  };
}

function narrowAllowlist(
  base: readonly string[] | undefined,
  override: readonly string[] | undefined,
): string[] | undefined {
  if (override === undefined) return base ? [...base] : undefined;
  if (!base) return [];
  const allowed = new Set(base);
  return [...new Set(override.filter((field) => allowed.has(field)))];
}

function mergeViewOverlay(
  viewName: string,
  base: ViewOverlayEntry | undefined,
  override: ViewOverlayEntry,
): ViewOverlayEntry {
  if (!base) return { ...override };
  if (override.model !== base.model) {
    throw new PolicyError(
      `Overlay cannot retarget view "${viewName}" from model "${base.model}" to "${override.model}"`,
      { view: viewName, baseModel: base.model, overrideModel: override.model },
    );
  }
  const dimensions = narrowAllowlist(base.dimensions, override.dimensions);
  const measures = narrowAllowlist(base.measures, override.measures);
  const timeDimensions = narrowAllowlist(
    base.timeDimensions,
    override.timeDimensions,
  );
  const defaultFilters =
    base.defaultFilters?.length || override.defaultFilters?.length
      ? [...(base.defaultFilters ?? []), ...(override.defaultFilters ?? [])]
      : undefined;
  const maxLimit =
    base.maxLimit !== undefined && override.maxLimit !== undefined
      ? Math.min(base.maxLimit, override.maxLimit)
      : (base.maxLimit ?? override.maxLimit);
  const requirePolicy =
    base.requirePolicy === true ? true : override.requirePolicy;
  const description = override.description ?? base.description;
  const name =
    "name" in base && base.name !== undefined
      ? base.name
      : "name" in override && override.name !== undefined
        ? override.name
        : undefined;

  return {
    ...(name !== undefined ? { name } : {}),
    model: base.model,
    ...(description !== undefined ? { description } : {}),
    ...(dimensions !== undefined ? { dimensions } : {}),
    ...(measures !== undefined ? { measures } : {}),
    ...(timeDimensions !== undefined ? { timeDimensions } : {}),
    ...(defaultFilters ? { defaultFilters } : {}),
    ...(maxLimit !== undefined ? { maxLimit } : {}),
    ...(requirePolicy !== undefined ? { requirePolicy } : {}),
  };
}

/**
 * Monotonically merges a persisted/base SchemaOverlay with an inline/override
 * SchemaOverlay without mutating either input:
 * - Never unhides a dimension or measure marked `hidden: true` in `base`.
 * - AND-appends model `defaultFilters`, view `defaultFilters`, and base-measure `filters`.
 * - Rejects replacing a filtered base measure with a derived measure or rebinding base relations.
 * - Narrows view `dimensions`, `measures`, and `timeDimensions` allowlists via set intersection (never widening an omitted allowlist).
 * - Takes `Math.min(base.maxLimit, override.maxLimit)` and preserves `requirePolicy: true`.
 * - Rejects retargeting a view to a different base model with `PolicyError`.
 */
export function mergeOverlays(
  base: SchemaOverlay | undefined,
  override: SchemaOverlay | undefined,
): SchemaOverlay | undefined {
  if (!base) return override;
  if (!override) return base;
  const models = mergeRecord(base.models, override.models, (k, b, o) =>
    mergeModelOverlay(k, b, o),
  );
  const views = mergeRecord(base.views, override.views, (k, b, o) =>
    mergeViewOverlay(k, b, o),
  );
  return {
    ...(models ? { models } : {}),
    ...(views ? { views } : {}),
  };
}
