import { QueryError } from "../errors.js";
import {
  isDirectDimension,
  resolveDimensionMeta,
  resolveMeasureMeta,
  resolveProjectedDimension,
} from "../schema/graph.js";
import {
  FILTER_OPERATORS,
  TIME_GRAINS,
  type DimensionType,
  type FilterClause,
  type MeasureIR,
  type ModelIR,
  type RelationType,
  type SemanticSchema,
  type TimeGrain,
  type ViewIR,
} from "../types.js";

export interface CatalogDimension {
  readonly name: string;
  readonly type: DimensionType;
  readonly description?: string;
  readonly via?: string;
  readonly enum?: readonly string[];
  readonly enumLabels?: Readonly<Record<string, string>>;
  readonly grains?: readonly TimeGrain[];
}

export interface CatalogMeasure {
  readonly name: string;
  readonly type: MeasureIR["type"];
  readonly unit?: string;
  readonly description?: string;
  readonly expr?: string;
}

export interface CatalogRelation {
  readonly name: string;
  readonly target: string;
  readonly type: RelationType;
  readonly description?: string;
}

export interface CatalogModel {
  readonly name: string;
  readonly description?: string;
  readonly grain?: string;
  readonly primaryKey: string;
  readonly policyProtected: boolean;
  readonly dimensions: readonly CatalogDimension[];
  readonly measures: readonly CatalogMeasure[];
  readonly relations: readonly CatalogRelation[];
  readonly defaultFilters?: readonly FilterClause[];
}

export interface CatalogView {
  readonly name: string;
  readonly model: string;
  readonly description?: string;
  readonly policyProtected: boolean;
  readonly dimensions: readonly CatalogDimension[];
  readonly timeDimensions: readonly CatalogDimension[];
  readonly measures: readonly CatalogMeasure[];
  readonly maxLimit?: number;
  readonly defaultFilters?: readonly FilterClause[];
}

export interface CatalogSummaryItem {
  readonly name: string;
  readonly description?: string;
  readonly grain?: string;
  readonly dimensionCount: number;
  readonly measureCount: number;
  readonly relations: readonly string[];
}

export interface CatalogViewSummaryItem {
  readonly name: string;
  readonly model: string;
  readonly description?: string;
  readonly dimensionCount: number;
  readonly timeDimensionCount: number;
  readonly measureCount: number;
  readonly maxLimit?: number;
}

export interface CatalogSnapshot {
  readonly version: 1;
  readonly operators: readonly string[];
  readonly timeGrains: readonly TimeGrain[];
  readonly models: readonly CatalogModel[];
  readonly views: readonly CatalogView[];
}

export interface DescribeCatalogOptions {
  readonly models?: readonly string[];
  readonly views?: readonly string[];
  readonly includeHidden?: boolean;
}

function buildCatalogModel<TCtx>(
  schema: SemanticSchema<TCtx>,
  model: ModelIR,
  includeHidden: boolean,
): CatalogModel {
  const dimensions: CatalogDimension[] = [];
  for (const [name, dim] of Object.entries(model.dimensions)) {
    if (dim.hidden && !includeHidden) continue;
    if (isDirectDimension(dim)) {
      dimensions.push({
        name,
        type: dim.type,
        ...(dim.description ? { description: dim.description } : {}),
        ...(dim.enum ? { enum: dim.enum } : {}),
        ...(dim.enumLabels ? { enumLabels: dim.enumLabels } : {}),
        ...(dim.type === "time"
          ? { grains: dim.grains ?? TIME_GRAINS }
          : {}),
      });
    } else {
      const resolved = resolveProjectedDimension(schema.ir, model, dim.via);
      dimensions.push({
        name,
        type: resolved.dimension.type,
        via: dim.via,
        ...(dim.description ?? resolved.dimension.description
          ? { description: dim.description ?? resolved.dimension.description }
          : {}),
        ...(resolved.dimension.enum ? { enum: resolved.dimension.enum } : {}),
        ...(resolved.dimension.enumLabels
          ? { enumLabels: resolved.dimension.enumLabels }
          : {}),
        ...(resolved.dimension.type === "time"
          ? { grains: resolved.dimension.grains ?? TIME_GRAINS }
          : {}),
      });
    }
  }

  const measures: CatalogMeasure[] = [];
  for (const [name, m] of Object.entries(model.measures)) {
    if (m.hidden && !includeHidden) continue;
    measures.push({
      name,
      type: m.type,
      ...(m.unit ? { unit: m.unit } : {}),
      ...(m.description ? { description: m.description } : {}),
      ...(m.type === "derived" ? { expr: m.expr } : {}),
    });
  }

  const relations: CatalogRelation[] = [];
  if (model.relations) {
    for (const [name, rel] of Object.entries(model.relations)) {
      relations.push({
        name,
        target: rel.target,
        type: rel.type,
        ...(rel.description ? { description: rel.description } : {}),
      });
    }
  }

  return {
    name: model.name,
    ...(model.description ? { description: model.description } : {}),
    ...(model.grain ? { grain: model.grain } : {}),
    primaryKey: model.primaryKey,
    policyProtected: Boolean(
      model.requirePolicy || schema.policies[model.name],
    ),
    dimensions,
    measures,
    relations,
    ...(model.defaultFilters && model.defaultFilters.length > 0
      ? { defaultFilters: model.defaultFilters }
      : {}),
  };
}

function buildCatalogView<TCtx>(
  schema: SemanticSchema<TCtx>,
  view: ViewIR,
): CatalogView {
  const baseModel = schema.ir.models[view.model];
  if (!baseModel) {
    throw new QueryError(
      `View "${view.name}" references unknown base model "${view.model}"`,
    );
  }

  const mapDim = (ref: string): CatalogDimension => {
    const resolved = resolveDimensionMeta(
      schema.ir,
      baseModel,
      ref,
      `View "${view.name}"`,
    );
    return {
      name: ref,
      type: resolved.dimension.type,
      ...(resolved.description ? { description: resolved.description } : {}),
      ...(resolved.via ? { via: resolved.via } : {}),
      ...(resolved.dimension.enum ? { enum: resolved.dimension.enum } : {}),
      ...(resolved.dimension.enumLabels
        ? { enumLabels: resolved.dimension.enumLabels }
        : {}),
      ...(resolved.dimension.type === "time"
        ? { grains: resolved.dimension.grains ?? TIME_GRAINS }
        : {}),
    };
  };

  const dimensions = (view.dimensions ?? []).map(mapDim);
  const timeDimensions = (view.timeDimensions ?? []).map(mapDim);
  const measures: CatalogMeasure[] = (view.measures ?? []).map((ref) => {
    const m = resolveMeasureMeta(
      schema.ir,
      baseModel,
      ref,
      `View "${view.name}"`,
    );
    return {
      name: ref,
      type: m.type,
      ...(m.unit ? { unit: m.unit } : {}),
      ...(m.description ? { description: m.description } : {}),
      ...(m.type === "derived" ? { expr: m.expr } : {}),
    };
  });

  return {
    name: view.name,
    model: view.model,
    ...(view.description ? { description: view.description } : {}),
    policyProtected: Boolean(
      view.requirePolicy ||
        schema.policies[view.name] ||
        baseModel.requirePolicy ||
        schema.policies[baseModel.name],
    ),
    dimensions,
    timeDimensions,
    measures,
    ...(view.maxLimit !== undefined ? { maxLimit: view.maxLimit } : {}),
    ...(view.defaultFilters && view.defaultFilters.length > 0
      ? { defaultFilters: view.defaultFilters }
      : {}),
  };
}

/**
 * Produces a compact, token-efficient catalog JSON snapshot for AI agents
 * and developer tooling, covering both models and curated views.
 */
export function describeCatalog<TCtx>(
  schema: SemanticSchema<TCtx>,
  options: DescribeCatalogOptions = {},
): CatalogSnapshot {
  const includeHidden = options.includeHidden ?? false;
  const targetModelNames = options.models ?? Object.keys(schema.ir.models);
  const models: CatalogModel[] = [];

  for (const name of targetModelNames) {
    const model = schema.ir.models[name];
    if (!model) {
      throw new QueryError(`Unknown model "${name}" in catalog request`);
    }
    models.push(buildCatalogModel(schema, model, includeHidden));
  }

  const allViews = schema.ir.views ?? {};
  const targetViewNames = options.views ?? Object.keys(allViews);
  const views: CatalogView[] = [];
  for (const name of targetViewNames) {
    const view = allViews[name];
    if (!view) {
      throw new QueryError(`Unknown view "${name}" in catalog request`);
    }
    views.push(buildCatalogView(schema, view));
  }

  return {
    version: 1,
    operators: FILTER_OPERATORS,
    timeGrains: TIME_GRAINS,
    models,
    views,
  };
}

export function describeModel<TCtx>(
  schema: SemanticSchema<TCtx>,
  modelName: string,
  options: { readonly includeHidden?: boolean } = {},
): CatalogModel {
  const model = schema.ir.models[modelName];
  if (!model) {
    throw new QueryError(`Unknown model "${modelName}"`);
  }
  return buildCatalogModel(schema, model, options.includeHidden ?? false);
}

export function describeView<TCtx>(
  schema: SemanticSchema<TCtx>,
  viewName: string,
): CatalogView {
  const view = schema.ir.views?.[viewName];
  if (!view) {
    throw new QueryError(`Unknown view "${viewName}"`);
  }
  return buildCatalogView(schema, view);
}

export function listModelSummaries<TCtx>(
  schema: SemanticSchema<TCtx>,
  options: { readonly includeHidden?: boolean } = {},
): readonly CatalogSummaryItem[] {
  const includeHidden = options.includeHidden ?? false;
  return Object.values(schema.ir.models).map((m) => {
    const dimCount = Object.values(m.dimensions).filter(
      (d) => includeHidden || !d.hidden,
    ).length;
    const measureCount = Object.values(m.measures).filter(
      (ms) => includeHidden || !ms.hidden,
    ).length;
    const relations = m.relations
      ? Object.entries(m.relations).map(
          ([k, r]) => `${k} -> ${r.target} (${r.type})`,
        )
      : [];
    return {
      name: m.name,
      ...(m.description ? { description: m.description } : {}),
      ...(m.grain ? { grain: m.grain } : {}),
      dimensionCount: dimCount,
      measureCount: measureCount,
      relations,
    };
  });
}

export function listViewSummaries<TCtx>(
  schema: SemanticSchema<TCtx>,
): readonly CatalogViewSummaryItem[] {
  return Object.values(schema.ir.views ?? {}).map((v) => ({
    name: v.name,
    model: v.model,
    ...(v.description ? { description: v.description } : {}),
    dimensionCount: (v.dimensions ?? []).length,
    timeDimensionCount: (v.timeDimensions ?? []).length,
    measureCount: (v.measures ?? []).length,
    ...(v.maxLimit !== undefined ? { maxLimit: v.maxLimit } : {}),
  }));
}
