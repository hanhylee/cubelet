import { SchemaError } from "../errors.js";
import type {
  DirectDimensionIR,
  FilterClause,
  MeasureIR,
  ModelIR,
  SchemaIR,
  ViewIR,
} from "../types.js";

const DERIVED_IDENT_RE = /[A-Za-z_][A-Za-z0-9_]*/g;

export function extractDerivedRefs(expr: string): string[] {
  const refs = new Set<string>();
  for (const match of expr.matchAll(DERIVED_IDENT_RE)) {
    if (match[0]) refs.add(match[0]);
  }
  return [...refs];
}

export function isDirectDimension(
  dim: ModelIR["dimensions"][string],
): dim is DirectDimensionIR {
  return "column" in dim;
}

export interface ResolvedProjection {
  readonly relationPath: readonly string[];
  readonly targetModel: ModelIR;
  readonly targetDimName: string;
  readonly dimension: DirectDimensionIR;
}

export function resolveProjectedDimension(
  ir: SchemaIR,
  startModel: ModelIR,
  via: string,
  seen: Set<string> = new Set(),
): ResolvedProjection {
  const parts = via.split(".");
  if (parts.length < 2) {
    throw new SchemaError(
      `Invalid projection path "${via}" on model "${startModel.name}"`,
    );
  }
  let current = startModel;
  const relPath: string[] = [];

  for (let i = 0; i < parts.length - 1; i++) {
    const relName = parts[i]!;
    const rel = current.relations?.[relName];
    if (!rel) {
      throw new SchemaError(
        `Projection "${via}" references unknown relation "${relName}" on model "${current.name}"`,
      );
    }
    const next = ir.models[rel.target];
    if (!next) {
      throw new SchemaError(
        `Relation "${current.name}.${relName}" targets unknown model "${rel.target}"`,
      );
    }
    relPath.push(relName);
    current = next;
  }

  const finalDimName = parts[parts.length - 1]!;
  const dim = current.dimensions[finalDimName];
  if (!dim) {
    throw new SchemaError(
      `Projection "${via}" references unknown dimension "${finalDimName}" on model "${current.name}"`,
    );
  }

  if (isDirectDimension(dim)) {
    return {
      relationPath: relPath,
      targetModel: current,
      targetDimName: finalDimName,
      dimension: dim,
    };
  }

  const key = `${current.name}.${finalDimName}`;
  if (seen.has(key)) {
    throw new SchemaError(
      `Circular projected dimension detected involving "${key}"`,
    );
  }
  seen.add(key);
  const nested = resolveProjectedDimension(ir, current, dim.via, seen);
  return {
    relationPath: [...relPath, ...nested.relationPath],
    targetModel: nested.targetModel,
    targetDimName: nested.targetDimName,
    dimension: nested.dimension,
  };
}

export interface ResolvedDimensionMeta {
  readonly dimension: DirectDimensionIR;
  readonly description?: string;
  readonly via?: string;
}

export function resolveDimensionMeta(
  ir: SchemaIR,
  baseModel: ModelIR,
  ref: string,
  contextLabel: string,
): ResolvedDimensionMeta {
  if (!ref.includes(".")) {
    const local = baseModel.dimensions[ref];
    if (!local) {
      throw new SchemaError(
        `${contextLabel} references unknown dimension "${ref}" on model "${baseModel.name}"`,
      );
    }
    if (isDirectDimension(local)) {
      return { dimension: local, description: local.description };
    }
    const proj = resolveProjectedDimension(ir, baseModel, local.via);
    return {
      dimension: proj.dimension,
      description: local.description ?? proj.dimension.description,
      via: local.via,
    };
  }

  const parts = ref.split(".");
  let current = baseModel;
  for (let i = 0; i < parts.length - 1; i++) {
    const relName = parts[i]!;
    const rel = current.relations?.[relName];
    if (!rel) {
      throw new SchemaError(
        `${contextLabel} references unknown relation "${relName}" on model "${current.name}" (in "${ref}")`,
      );
    }
    if (rel.type === "one_to_many") {
      throw new SchemaError(
        `${contextLabel} cannot reference dimension "${ref}" across one_to_many relation "${current.name}.${relName}"`,
      );
    }
    const next = ir.models[rel.target];
    if (!next) {
      throw new SchemaError(
        `${contextLabel} relation "${current.name}.${relName}" targets unknown model "${rel.target}"`,
      );
    }
    current = next;
  }

  const dimName = parts[parts.length - 1]!;
  const dim = current.dimensions[dimName];
  if (!dim) {
    throw new SchemaError(
      `${contextLabel} references unknown dimension "${dimName}" on model "${current.name}" (in "${ref}")`,
    );
  }
  if (isDirectDimension(dim)) {
    return { dimension: dim, description: dim.description };
  }
  const proj = resolveProjectedDimension(ir, current, dim.via);
  return {
    dimension: proj.dimension,
    description: dim.description ?? proj.dimension.description,
    via: dim.via,
  };
}

export function resolveMeasureMeta(
  ir: SchemaIR,
  baseModel: ModelIR,
  ref: string,
  contextLabel: string,
): MeasureIR {
  if (!ref.includes(".")) {
    const local = baseModel.measures[ref];
    if (!local) {
      throw new SchemaError(
        `${contextLabel} references unknown measure "${ref}" on model "${baseModel.name}"`,
      );
    }
    return local;
  }

  const parts = ref.split(".");
  let current = baseModel;
  let sawOneToMany = false;
  for (let i = 0; i < parts.length - 1; i++) {
    const relName = parts[i]!;
    const rel = current.relations?.[relName];
    if (!rel) {
      throw new SchemaError(
        `${contextLabel} references unknown relation "${relName}" on model "${current.name}" (in "${ref}")`,
      );
    }
    if (rel.type === "one_to_many") {
      if (sawOneToMany || i !== parts.length - 2) {
        throw new SchemaError(
          `${contextLabel} cannot traverse past one_to_many relation in "${ref}"`,
        );
      }
      sawOneToMany = true;
    }
    const next = ir.models[rel.target];
    if (!next) {
      throw new SchemaError(
        `${contextLabel} relation "${current.name}.${relName}" targets unknown model "${rel.target}"`,
      );
    }
    current = next;
  }

  const measureName = parts[parts.length - 1]!;
  const measure = current.measures[measureName];
  if (!measure) {
    throw new SchemaError(
      `${contextLabel} references unknown measure "${measureName}" on model "${current.name}" (in "${ref}")`,
    );
  }
  return measure;
}

function validateFilterFields(
  ir: SchemaIR,
  baseModel: ModelIR,
  clause: FilterClause,
  contextLabel: string,
): void {
  if ("and" in clause) {
    for (const child of clause.and) {
      validateFilterFields(ir, baseModel, child, contextLabel);
    }
    return;
  }
  if ("or" in clause) {
    for (const child of clause.or) {
      validateFilterFields(ir, baseModel, child, contextLabel);
    }
    return;
  }
  resolveDimensionMeta(ir, baseModel, clause.field, contextLabel);
}

function validateViewGraph(ir: SchemaIR, view: ViewIR): void {
  const baseModel = ir.models[view.model];
  if (!baseModel) {
    throw new SchemaError(
      `View "${view.name}" references unknown base model "${view.model}"`,
    );
  }

  for (const dimRef of view.dimensions ?? []) {
    resolveDimensionMeta(ir, baseModel, dimRef, `View "${view.name}" dimension`);
  }

  for (const timeRef of view.timeDimensions ?? []) {
    const resolved = resolveDimensionMeta(
      ir,
      baseModel,
      timeRef,
      `View "${view.name}" timeDimension`,
    );
    if (resolved.dimension.type !== "time") {
      throw new SchemaError(
        `View "${view.name}" timeDimension "${timeRef}" has type "${resolved.dimension.type}", expected "time"`,
      );
    }
  }

  for (const measureRef of view.measures ?? []) {
    resolveMeasureMeta(ir, baseModel, measureRef, `View "${view.name}" measure`);
  }

  for (const filter of view.defaultFilters ?? []) {
    validateFilterFields(
      ir,
      baseModel,
      filter,
      `View "${view.name}" defaultFilter`,
    );
  }
}

/**
 * Validates cross-model and curated-view integrity at schema load time:
 * 1. Every relation target exists.
 * 2. Every projected dimension (`via: "rel.dim"`) resolves along valid relations
 *    without cycles to a concrete direct dimension.
 * 3. Every derived measure references existing measures in its model and forms a DAG.
 * 4. Every view references an existing base model and resolvable dimensions/measures/filters.
 */
export function validateSchemaGraph(ir: SchemaIR): void {
  for (const model of Object.values(ir.models)) {
    if (model.relations) {
      for (const [relName, rel] of Object.entries(model.relations)) {
        if (!ir.models[rel.target]) {
          throw new SchemaError(
            `Relation "${model.name}.${relName}" targets unknown model "${rel.target}"`,
          );
        }
      }
    }

    for (const [dimName, dim] of Object.entries(model.dimensions)) {
      if (!isDirectDimension(dim)) {
        resolveProjectedDimension(
          ir,
          model,
          dim.via,
          new Set([`${model.name}.${dimName}`]),
        );
      }
    }

    validateDerivedMeasuresDag(model);
  }

  if (ir.views) {
    for (const view of Object.values(ir.views)) {
      validateViewGraph(ir, view);
    }
  }
}

function validateDerivedMeasuresDag(model: ModelIR): void {
  const visiting = new Set<string>();
  const visited = new Set<string>();

  function visit(name: string, measure: MeasureIR): void {
    if (visited.has(name)) return;
    if (visiting.has(name)) {
      throw new SchemaError(
        `Circular derived measure dependency detected at "${model.name}.${name}"`,
      );
    }
    if (measure.type !== "derived") {
      visited.add(name);
      return;
    }
    visiting.add(name);
    for (const ref of extractDerivedRefs(measure.expr)) {
      const target = model.measures[ref];
      if (!target) {
        throw new SchemaError(
          `Derived measure "${model.name}.${name}" references unknown measure "${ref}"`,
        );
      }
      visit(ref, target);
    }
    visiting.delete(name);
    visited.add(name);
  }

  for (const [name, measure] of Object.entries(model.measures)) {
    visit(name, measure);
  }
}
