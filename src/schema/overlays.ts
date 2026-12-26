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
type ModelOverlayMap = Readonly<Record<string, ModelOverlay>> | undefined;

function isFieldHiddenInBase(
  baseModels: ModelOverlayMap,
  overrideModels: ModelOverlayMap,
  startModelName: string,
  fieldRef: string,
  seen: Set<string> = new Set(),
): boolean {
  let currentName = startModelName;
  let dimName = fieldRef;
  if (fieldRef.includes(".")) {
    const parts = fieldRef.split(".");
    for (let i = 0; i < parts.length - 1; i++) {
      const relName = parts[i]!;
      const rel =
        baseModels?.[currentName]?.relations?.[relName] ??
        overrideModels?.[currentName]?.relations?.[relName];
      if (!rel) return false;
      currentName = rel.target;
    }
    dimName = parts[parts.length - 1]!;
  }
  const baseDim = baseModels?.[currentName]?.dimensions?.[dimName];
  if (baseDim?.hidden === true) return true;
  const via =
    baseDim?.via ?? overrideModels?.[currentName]?.dimensions?.[dimName]?.via;
  if (!via) return false;
  const key = `${currentName}.${dimName}`;
  if (seen.has(key)) return false;
  const nextSeen = new Set(seen);
  nextSeen.add(key);
  return isFieldHiddenInBase(
    baseModels,
    overrideModels,
    currentName,
    via,
    nextSeen,
  );
}

function findHiddenFilterField(
  clauses: readonly FilterClause[] | undefined,
  baseModels: ModelOverlayMap,
  overrideModels: ModelOverlayMap,
  modelName: string,
): string | null {
  if (!clauses || !baseModels) return null;
  for (const clause of clauses) {
    if ("and" in clause) {
      const hit = findHiddenFilterField(
        clause.and,
        baseModels,
        overrideModels,
        modelName,
      );
      if (hit) return hit;
    } else if ("or" in clause) {
      const hit = findHiddenFilterField(
        clause.or,
        baseModels,
        overrideModels,
        modelName,
      );
      if (hit) return hit;
    } else if (
      isFieldHiddenInBase(baseModels, overrideModels, modelName, clause.field)
    ) {
      return clause.field;
    }
  }
  return null;
}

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

function mergeMeasureOverlay(
  modelName: string,
  measureName: string,
  base: MeasureIR | undefined,
  override: MeasureIR,
  baseModels: ModelOverlayMap,
  overrideModels: ModelOverlayMap,
): MeasureIR {
  const hidden = base?.hidden === true ? true : override.hidden;
  const baseDimensions = baseModels?.[modelName]?.dimensions;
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
      baseModels,
      overrideModels,
      modelName,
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
  if (
    base.type !== "derived" &&
    base.filters?.length &&
    override.type === "derived"
  ) {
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
  baseModels: ModelOverlayMap,
  overrideModels: ModelOverlayMap,
): ModelOverlay {
  const hiddenDefaultField = findHiddenFilterField(
    override.defaultFilters,
    baseModels,
    overrideModels,
    modelName,
  );
  if (hiddenDefaultField !== null) {
    throw new PolicyError(
      `Overlay model "${modelName}" defaultFilters cannot filter on hidden dimension "${hiddenDefaultField}"`,
      { model: modelName, field: hiddenDefaultField },
    );
  }
  if (!base) return { ...override };
  const dimensions = mergeRecord(
    base.dimensions,
    override.dimensions,
    (k, b, o) => mergeDimensionOverlay(modelName, k, b, o),
  );
  const measures = mergeRecord(base.measures, override.measures, (k, b, o) =>
    mergeMeasureOverlay(modelName, k, b, o, baseModels, overrideModels),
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
  baseModels: ModelOverlayMap,
  overrideModels: ModelOverlayMap,
): ViewOverlayEntry {
  const targetModel = base ? base.model : override.model;
  if (base && override.model !== base.model) {
    throw new PolicyError(
      `Overlay cannot retarget view "${viewName}" from model "${base.model}" to "${override.model}"`,
      { view: viewName, baseModel: base.model, overrideModel: override.model },
    );
  }
  const hiddenDefaultField = findHiddenFilterField(
    override.defaultFilters,
    baseModels,
    overrideModels,
    targetModel,
  );
  if (hiddenDefaultField !== null) {
    throw new PolicyError(
      `Overlay view "${viewName}" defaultFilters cannot filter on hidden dimension "${hiddenDefaultField}"`,
      { view: viewName, model: targetModel, field: hiddenDefaultField },
    );
  }
  if (!base) return { ...override };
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
 * - Rejects rebinding base dimensions via `via:`, rebinding base relations, or
 *   aggregating/filtering on `base`-hidden dimensions in override measures or `defaultFilters`.
 * - AND-appends model `defaultFilters`, view `defaultFilters`, and base-measure `filters`.
 * - Rejects replacing a filtered base measure with a derived measure.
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
    mergeModelOverlay(k, b, o, base.models, override.models),
  );
  const views = mergeRecord(base.views, override.views, (k, b, o) =>
    mergeViewOverlay(k, b, o, base.models, override.models),
  );
  return {
    ...(models ? { models } : {}),
    ...(views ? { views } : {}),
  };
}
