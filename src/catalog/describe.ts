import { QueryError } from "../errors.js";
import {
  isDirectDimension,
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

export interface CatalogSummaryItem {
  readonly name: string;
  readonly description?: string;
  readonly grain?: string;
  readonly dimensionCount: number;
  readonly measureCount: number;
  readonly relations: readonly string[];
}

export interface CatalogSnapshot {
  readonly version: 1;
  readonly operators: readonly string[];
  readonly timeGrains: readonly TimeGrain[];
  readonly models: readonly CatalogModel[];
}

export interface DescribeCatalogOptions {
  readonly models?: readonly string[];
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

/**
 * Produces a compact, token-efficient catalog JSON snapshot for AI agents
 * and developer tooling.
 */
export function describeCatalog<TCtx>(
  schema: SemanticSchema<TCtx>,
  options: DescribeCatalogOptions = {},
): CatalogSnapshot {
  const includeHidden = options.includeHidden ?? false;
  const targetNames = options.models ?? Object.keys(schema.ir.models);
  const models: CatalogModel[] = [];

  for (const name of targetNames) {
    const model = schema.ir.models[name];
    if (!model) {
      throw new QueryError(`Unknown model "${name}" in catalog request`);
    }
    models.push(buildCatalogModel(schema, model, includeHidden));
  }

  return {
    version: 1,
    operators: FILTER_OPERATORS,
    timeGrains: TIME_GRAINS,
    models,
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
      ? Object.entries(m.relations).map(([k, r]) => `${k} -> ${r.target} (${r.type})`)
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
