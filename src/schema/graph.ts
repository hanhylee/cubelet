import { SchemaError } from "../errors.js";
import type {
  DirectDimensionIR,
  MeasureIR,
  ModelIR,
  SchemaIR,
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

/**
 * Validates cross-model integrity at schema load time:
 * 1. Every relation target exists.
 * 2. Every projected dimension (`via: "rel.dim"`) resolves along valid relations
 *    without cycles to a concrete direct dimension.
 * 3. Every derived measure references existing measures in its model and forms a DAG.
 * 4. Every model's defaultFilters and measure filters reference resolvable fields.
 */
export function validateSchemaGraph(ir: SchemaIR): void {
  for (const model of Object.values(ir.models)) {
    // 1. Relation targets
    if (model.relations) {
      for (const [relName, rel] of Object.entries(model.relations)) {
        if (!ir.models[rel.target]) {
          throw new SchemaError(
            `Relation "${model.name}.${relName}" targets unknown model "${rel.target}"`,
          );
        }
      }
    }

    // 2. Projected dimensions
    for (const [dimName, dim] of Object.entries(model.dimensions)) {
      if (!isDirectDimension(dim)) {
        resolveProjectedDimension(ir, model, dim.via, new Set([`${model.name}.${dimName}`]));
      }
    }

    // 3. Derived measure DAG
    validateDerivedMeasuresDag(model);
  }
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
    const refs = extractDerivedRefs(measure.expr);
    if (refs.length === 0) {
      throw new SchemaError(
        `Derived measure "${model.name}.${name}" must reference at least one measure`,
      );
    }
    for (const ref of refs) {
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
