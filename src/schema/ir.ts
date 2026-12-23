import { SchemaError } from "../errors.js";
import {
  BASE_MEASURE_TYPES,
  DIMENSION_TYPES,
  FILTER_OPERATORS,
  RELATION_TYPES,
  TIME_GRAINS,
  TIME_STORAGES,
  type DimensionIR,
  type FilterClause,
  type MeasureIR,
  type ModelIR,
  type PolicyHook,
  type RelationIR,
  type ResolveTableHook,
  type SchemaIR,
  type SemanticSchema,
  type ViewIR,
} from "../types.js";
import {
  assertSafeIdentifier,
  assertSafeModelName,
} from "../utils/identifiers.js";
import { validateSchemaGraph } from "./graph.js";

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function validateFilterClause(
  raw: unknown,
  path: string,
  depth = 0,
): FilterClause {
  if (depth > 8) {
    throw new SchemaError(`Filter nesting exceeds limit at ${path}`);
  }
  if (!isRecord(raw)) {
    throw new SchemaError(`Filter at ${path} must be an object`);
  }
  if ("and" in raw) {
    if (!Array.isArray(raw.and) || raw.and.length === 0) {
      throw new SchemaError(`"and" filter at ${path} must be a non-empty array`);
    }
    return {
      and: raw.and.map((item, idx) =>
        validateFilterClause(item, `${path}.and[${idx}]`, depth + 1),
      ),
    };
  }
  if ("or" in raw) {
    if (!Array.isArray(raw.or) || raw.or.length === 0) {
      throw new SchemaError(`"or" filter at ${path} must be a non-empty array`);
    }
    return {
      or: raw.or.map((item, idx) =>
        validateFilterClause(item, `${path}.or[${idx}]`, depth + 1),
      ),
    };
  }
  if (typeof raw.field !== "string" || raw.field.length === 0) {
    throw new SchemaError(
      `Filter at ${path} requires a non-empty "field" string`,
    );
  }
  if (
    typeof raw.op !== "string" ||
    !(FILTER_OPERATORS as readonly string[]).includes(raw.op)
  ) {
    throw new SchemaError(
      `Filter at ${path} has invalid operator "${String(raw.op)}"`,
    );
  }
  return {
    field: raw.field,
    op: raw.op as FilterClause extends { op: infer O } ? O : never,
    ...("value" in raw ? { value: raw.value as never } : {}),
  };
}

function validateDimension(
  modelName: string,
  dimName: string,
  raw: unknown,
): DimensionIR {
  assertSafeIdentifier(dimName, `dimension name in model "${modelName}"`);
  if (!isRecord(raw)) {
    throw new SchemaError(
      `Dimension "${modelName}.${dimName}" must be an object`,
    );
  }
  if ("via" in raw && raw.via !== undefined) {
    if (typeof raw.via !== "string" || !raw.via.includes(".")) {
      throw new SchemaError(
        `Projected dimension "${modelName}.${dimName}" must have "via" in "<relation>.<dimension>" form`,
      );
    }
    return {
      via: raw.via,
      ...(typeof raw.description === "string"
        ? { description: raw.description }
        : {}),
      ...(typeof raw.hidden === "boolean" ? { hidden: raw.hidden } : {}),
    };
  }

  assertSafeIdentifier(
    raw.column,
    `column for dimension "${modelName}.${dimName}"`,
  );
  if (
    typeof raw.type !== "string" ||
    !(DIMENSION_TYPES as readonly string[]).includes(raw.type)
  ) {
    throw new SchemaError(
      `Dimension "${modelName}.${dimName}" has invalid type "${String(raw.type)}"`,
    );
  }
  const type = raw.type as (typeof DIMENSION_TYPES)[number];
  let storage: (typeof TIME_STORAGES)[number] | undefined;
  let grains: (typeof TIME_GRAINS)[number][] | undefined;

  if (type === "time") {
    if (raw.storage !== undefined) {
      if (
        typeof raw.storage !== "string" ||
        !(TIME_STORAGES as readonly string[]).includes(raw.storage)
      ) {
        throw new SchemaError(
          `Time dimension "${modelName}.${dimName}" has invalid storage "${String(raw.storage)}"`,
        );
      }
      storage = raw.storage as (typeof TIME_STORAGES)[number];
    } else {
      storage = "iso8601";
    }
    if (raw.grains !== undefined) {
      if (!Array.isArray(raw.grains) || raw.grains.length === 0) {
        throw new SchemaError(
          `Time dimension "${modelName}.${dimName}" grains must be a non-empty array`,
        );
      }
      for (const g of raw.grains) {
        if (
          typeof g !== "string" ||
          !(TIME_GRAINS as readonly string[]).includes(g)
        ) {
          throw new SchemaError(
            `Time dimension "${modelName}.${dimName}" has invalid grain "${String(g)}"`,
          );
        }
      }
      grains = [...(raw.grains as (typeof TIME_GRAINS)[number][])];
    }
  }

  let enumValues: string[] | undefined;
  if (raw.enum !== undefined) {
    if (
      !Array.isArray(raw.enum) ||
      !raw.enum.every((v) => typeof v === "string")
    ) {
      throw new SchemaError(
        `Dimension "${modelName}.${dimName}" enum must be an array of strings`,
      );
    }
    enumValues = [...raw.enum];
  }

  let enumLabels: Record<string, string> | undefined;
  if (raw.enumLabels !== undefined) {
    if (!isRecord(raw.enumLabels)) {
      throw new SchemaError(
        `Dimension "${modelName}.${dimName}" enumLabels must be an object`,
      );
    }
    enumLabels = {};
    for (const [k, v] of Object.entries(raw.enumLabels)) {
      if (typeof v !== "string") {
        throw new SchemaError(
          `Dimension "${modelName}.${dimName}" enumLabels["${k}"] must be a string`,
        );
      }
      enumLabels[k] = v;
    }
  }

  return {
    column: raw.column,
    type,
    ...(typeof raw.description === "string"
      ? { description: raw.description }
      : {}),
    ...(enumValues ? { enum: enumValues } : {}),
    ...(enumLabels ? { enumLabels } : {}),
    ...(storage ? { storage } : {}),
    ...(grains ? { grains } : {}),
    ...(typeof raw.hidden === "boolean" ? { hidden: raw.hidden } : {}),
  };
}

function validateMeasure(
  modelName: string,
  measureName: string,
  raw: unknown,
): MeasureIR {
  assertSafeIdentifier(measureName, `measure name in model "${modelName}"`);
  if (!isRecord(raw)) {
    throw new SchemaError(
      `Measure "${modelName}.${measureName}" must be an object`,
    );
  }
  if (raw.type === "derived") {
    if (typeof raw.expr !== "string" || raw.expr.trim().length === 0) {
      throw new SchemaError(
        `Derived measure "${modelName}.${measureName}" requires a non-empty "expr" string`,
      );
    }
    return {
      type: "derived",
      expr: raw.expr.trim(),
      ...(typeof raw.description === "string"
        ? { description: raw.description }
        : {}),
      ...(typeof raw.unit === "string" ? { unit: raw.unit } : {}),
      ...(typeof raw.hidden === "boolean" ? { hidden: raw.hidden } : {}),
    };
  }

  if (
    typeof raw.type !== "string" ||
    !(BASE_MEASURE_TYPES as readonly string[]).includes(raw.type)
  ) {
    throw new SchemaError(
      `Measure "${modelName}.${measureName}" has invalid type "${String(raw.type)}"`,
    );
  }
  const type = raw.type as (typeof BASE_MEASURE_TYPES)[number];
  if (type !== "count") {
    assertSafeIdentifier(
      raw.column,
      `column for ${type} measure "${modelName}.${measureName}"`,
    );
  } else if (raw.column !== undefined) {
    assertSafeIdentifier(
      raw.column,
      `column for count measure "${modelName}.${measureName}"`,
    );
  }

  let filters: FilterClause[] | undefined;
  if (raw.filters !== undefined) {
    if (!Array.isArray(raw.filters)) {
      throw new SchemaError(
        `Measure "${modelName}.${measureName}" filters must be an array`,
      );
    }
    filters = raw.filters.map((f, i) =>
      validateFilterClause(f, `${modelName}.${measureName}.filters[${i}]`),
    );
  }

  return {
    type,
    ...(typeof raw.column === "string" ? { column: raw.column } : {}),
    ...(typeof raw.description === "string"
      ? { description: raw.description }
      : {}),
    ...(typeof raw.unit === "string" ? { unit: raw.unit } : {}),
    ...(filters && filters.length > 0 ? { filters } : {}),
    ...(typeof raw.hidden === "boolean" ? { hidden: raw.hidden } : {}),
  };
}

function validateRelation(
  modelName: string,
  relName: string,
  raw: unknown,
): RelationIR {
  assertSafeIdentifier(relName, `relation name in model "${modelName}"`);
  if (!isRecord(raw)) {
    throw new SchemaError(
      `Relation "${modelName}.${relName}" must be an object`,
    );
  }
  assertSafeModelName(
    raw.target,
    `target model for relation "${modelName}.${relName}"`,
  );
  if (
    typeof raw.type !== "string" ||
    !(RELATION_TYPES as readonly string[]).includes(raw.type)
  ) {
    throw new SchemaError(
      `Relation "${modelName}.${relName}" has invalid type "${String(raw.type)}"`,
    );
  }
  if (!Array.isArray(raw.on) || raw.on.length !== 2) {
    throw new SchemaError(
      `Relation "${modelName}.${relName}" must declare "on: [localColumn, targetColumn]"`,
    );
  }
  assertSafeIdentifier(
    raw.on[0],
    `local join column for relation "${modelName}.${relName}"`,
  );
  assertSafeIdentifier(
    raw.on[1],
    `target join column for relation "${modelName}.${relName}"`,
  );
  return {
    target: raw.target,
    type: raw.type as (typeof RELATION_TYPES)[number],
    on: [raw.on[0], raw.on[1]],
    ...(typeof raw.description === "string"
      ? { description: raw.description }
      : {}),
  };
}

export function validateModelIR(raw: unknown): ModelIR {
  if (!isRecord(raw)) {
    throw new SchemaError("Model definition must be an object");
  }
  assertSafeModelName(raw.name, "model name");
  assertSafeModelName(raw.table, `table name for model "${raw.name}"`);
  assertSafeIdentifier(raw.primaryKey, `primaryKey for model "${raw.name}"`);

  if (!isRecord(raw.dimensions)) {
    throw new SchemaError(`Model "${raw.name}" must define a "dimensions" map`);
  }
  if (!isRecord(raw.measures)) {
    throw new SchemaError(`Model "${raw.name}" must define a "measures" map`);
  }

  const dimensions: Record<string, DimensionIR> = {};
  for (const [k, v] of Object.entries(raw.dimensions)) {
    dimensions[k] = validateDimension(raw.name, k, v);
  }

  const measures: Record<string, MeasureIR> = {};
  for (const [k, v] of Object.entries(raw.measures)) {
    measures[k] = validateMeasure(raw.name, k, v);
  }

  let relations: Record<string, RelationIR> | undefined;
  if (raw.relations !== undefined) {
    if (!isRecord(raw.relations)) {
      throw new SchemaError(`Model "${raw.name}" relations must be an object`);
    }
    relations = {};
    for (const [k, v] of Object.entries(raw.relations)) {
      relations[k] = validateRelation(raw.name, k, v);
    }
  }

  let defaultFilters: FilterClause[] | undefined;
  if (raw.defaultFilters !== undefined) {
    if (!Array.isArray(raw.defaultFilters)) {
      throw new SchemaError(
        `Model "${raw.name}" defaultFilters must be an array`,
      );
    }
    defaultFilters = raw.defaultFilters.map((f, i) =>
      validateFilterClause(f, `${raw.name}.defaultFilters[${i}]`),
    );
  }

  return {
    name: raw.name,
    table: raw.table,
    primaryKey: raw.primaryKey,
    ...(typeof raw.grain === "string" ? { grain: raw.grain } : {}),
    ...(typeof raw.description === "string"
      ? { description: raw.description }
      : {}),
    dimensions,
    measures,
    ...(relations && Object.keys(relations).length > 0 ? { relations } : {}),
    ...(defaultFilters && defaultFilters.length > 0 ? { defaultFilters } : {}),
    ...(typeof raw.requirePolicy === "boolean"
      ? { requirePolicy: raw.requirePolicy }
      : {}),
  };
}

function validateFieldRefList(
  raw: unknown,
  label: string,
): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new SchemaError(`${label} must be an array of field references`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new SchemaError(`${label} entries must be non-empty strings`);
    }
    const parts = entry.split(".");
    for (const part of parts) {
      assertSafeIdentifier(part, `field segment in ${label}`);
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      out.push(entry);
    }
  }
  return out;
}

export function validateViewIR(raw: unknown): ViewIR {
  if (!isRecord(raw)) {
    throw new SchemaError("View definition must be an object");
  }
  assertSafeModelName(raw.name, "view name");
  assertSafeModelName(raw.model, `base model for view "${raw.name}"`);

  const dimensions =
    validateFieldRefList(raw.dimensions, `view "${raw.name}" dimensions`) ?? [];
  const measures =
    validateFieldRefList(raw.measures, `view "${raw.name}" measures`) ?? [];
  const timeDimensions =
    validateFieldRefList(
      raw.timeDimensions,
      `view "${raw.name}" timeDimensions`,
    ) ?? [];

  if (
    dimensions.length === 0 &&
    measures.length === 0 &&
    timeDimensions.length === 0
  ) {
    throw new SchemaError(
      `View "${raw.name}" must expose at least one dimension, timeDimension, or measure`,
    );
  }

  let defaultFilters: FilterClause[] | undefined;
  if (raw.defaultFilters !== undefined) {
    if (!Array.isArray(raw.defaultFilters)) {
      throw new SchemaError(
        `View "${raw.name}" defaultFilters must be an array`,
      );
    }
    defaultFilters = raw.defaultFilters.map((f, i) =>
      validateFilterClause(f, `views.${raw.name}.defaultFilters[${i}]`),
    );
  }

  let maxLimit: number | undefined;
  if (raw.maxLimit !== undefined) {
    if (
      typeof raw.maxLimit !== "number" ||
      !Number.isInteger(raw.maxLimit) ||
      raw.maxLimit < 1
    ) {
      throw new SchemaError(
        `View "${raw.name}" maxLimit must be a positive integer`,
      );
    }
    maxLimit = raw.maxLimit;
  }

  return {
    name: raw.name,
    model: raw.model,
    ...(typeof raw.description === "string"
      ? { description: raw.description }
      : {}),
    ...(dimensions.length > 0 ? { dimensions } : {}),
    ...(measures.length > 0 ? { measures } : {}),
    ...(timeDimensions.length > 0 ? { timeDimensions } : {}),
    ...(defaultFilters && defaultFilters.length > 0 ? { defaultFilters } : {}),
    ...(maxLimit !== undefined ? { maxLimit } : {}),
    ...(typeof raw.requirePolicy === "boolean"
      ? { requirePolicy: raw.requirePolicy }
      : {}),
  };
}

export interface ValidateSchemaOptions {
  readonly allowEmpty?: boolean;
}

export function validateSchemaIR(
  raw: unknown,
  options: ValidateSchemaOptions = {},
): SchemaIR {
  if (!isRecord(raw)) {
    throw new SchemaError("Schema must be an object");
  }
  const version = raw.version ?? 1;
  if (version !== 1) {
    throw new SchemaError(
      `Unsupported schema version "${String(version)}"; expected 1`,
    );
  }
  if (!isRecord(raw.models)) {
    throw new SchemaError('Schema must define a "models" object');
  }
  const models: Record<string, ModelIR> = {};
  for (const [key, modelRaw] of Object.entries(raw.models)) {
    const withName =
      isRecord(modelRaw) && modelRaw.name === undefined
        ? { ...modelRaw, name: key }
        : modelRaw;
    const validated = validateModelIR(withName);
    if (validated.name !== key) {
      throw new SchemaError(
        `Model key "${key}" does not match model.name "${validated.name}"`,
      );
    }
    models[key] = validated;
  }
  if (!options.allowEmpty && Object.keys(models).length === 0) {
    throw new SchemaError("Schema must contain at least one model");
  }

  let views: Record<string, ViewIR> | undefined;
  if (raw.views !== undefined) {
    if (!isRecord(raw.views)) {
      throw new SchemaError('Schema "views" must be an object');
    }
    const parsedViews: Record<string, ViewIR> = {};
    for (const [key, viewRaw] of Object.entries(raw.views)) {
      const withName =
        isRecord(viewRaw) && viewRaw.name === undefined
          ? { ...viewRaw, name: key }
          : viewRaw;
      const validated = validateViewIR(withName);
      if (validated.name !== key) {
        throw new SchemaError(
          `View key "${key}" does not match view.name "${validated.name}"`,
        );
      }
      if (models[validated.name]) {
        throw new SchemaError(
          `View name "${validated.name}" collides with existing model "${validated.name}"`,
        );
      }
      parsedViews[key] = validated;
    }
    if (Object.keys(parsedViews).length > 0) {
      views = parsedViews;
    }
  }

  const ir: SchemaIR = {
    version: 1,
    models,
    ...(views
      ? { views }
      : options.allowEmpty && Object.keys(models).length === 0
        ? { views: {} }
        : {}),
  };
  validateSchemaGraph(ir);
  return ir;
}

export interface LoadSchemaOptions<TCtx = Record<string, unknown>> {
  readonly policies?: Readonly<Record<string, PolicyHook<TCtx>>>;
  readonly resolveTable?: ResolveTableHook;
  readonly allowEmpty?: boolean;
}

/**
 * Loads and validates a canonical JSON IR (or already-parsed object) into an
 * executable SemanticSchema, optionally attaching runtime RLS policies (for
 * models or curated views) and a logical-to-physical table resolver.
 */
export function loadSchema<TCtx = Record<string, unknown>>(
  input: string | SchemaIR | Record<string, unknown>,
  options: LoadSchemaOptions<TCtx> = {},
): SemanticSchema<TCtx> {
  let parsed: unknown;
  if (typeof input === "string") {
    try {
      parsed = JSON.parse(input);
    } catch (err) {
      throw new SchemaError(
        `Invalid schema JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else {
    parsed = input;
  }
  const ir = validateSchemaIR(parsed, { allowEmpty: options.allowEmpty });
  const policies: Record<string, PolicyHook<TCtx>> = {};
  if (options.policies) {
    for (const [targetName, hook] of Object.entries(options.policies)) {
      if (!ir.models[targetName] && !ir.views?.[targetName]) {
        throw new SchemaError(
          `Policy registered for unknown model or view "${targetName}"`,
        );
      }
      policies[targetName] = hook;
    }
  }
  return {
    ir,
    policies,
    resolveTable: options.resolveTable,
  };
}

export function serializeSchema(
  schema: SemanticSchema<never> | SemanticSchema<any>,
): string {
  return JSON.stringify(schema.ir, null, 2);
}
