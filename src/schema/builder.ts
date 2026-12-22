import { SchemaError } from "../errors.js";
import type {
  DimensionIR,
  FilterClause,
  MeasureIR,
  ModelIR,
  ModelWithHooks,
  PolicyHook,
  RelationIR,
  ResolveTableHook,
  SchemaIR,
  SemanticSchema,
} from "../types.js";
import { validateModelIR, validateSchemaIR } from "./ir.js";

export interface DefineModelInput<
  TName extends string = string,
  TDims extends Record<string, DimensionIR> = Record<string, DimensionIR>,
  TMeasures extends Record<string, MeasureIR> = Record<string, MeasureIR>,
  TRels extends Record<string, RelationIR> = Record<string, RelationIR>,
  TCtx = Record<string, unknown>,
> {
  readonly name: TName;
  readonly table: string;
  readonly primaryKey: string;
  readonly grain?: string;
  readonly description?: string;
  readonly dimensions: TDims;
  readonly measures: TMeasures;
  readonly relations?: TRels;
  readonly defaultFilters?: readonly FilterClause[];
  readonly requirePolicy?: boolean;
  readonly policy?: PolicyHook<TCtx>;
}

export interface TypedModel<
  TName extends string = string,
  TDims extends Record<string, DimensionIR> = Record<string, DimensionIR>,
  TMeasures extends Record<string, MeasureIR> = Record<string, MeasureIR>,
  TRels extends Record<string, RelationIR> = Record<string, RelationIR>,
  TCtx = Record<string, unknown>,
> extends ModelWithHooks<TCtx> {
  readonly ir: ModelIR & {
    readonly name: TName;
    readonly dimensions: TDims;
    readonly measures: TMeasures;
    readonly relations?: TRels;
  };
}

/**
 * Type-safe model builder that validates into the canonical ModelIR while
 * preserving runtime tenant policy hooks outside the serializable IR.
 */
export function defineModel<
  const TName extends string,
  const TDims extends Record<string, DimensionIR>,
  const TMeasures extends Record<string, MeasureIR>,
  const TRels extends Record<string, RelationIR> = Record<string, never>,
  TCtx = Record<string, unknown>,
>(
  input: DefineModelInput<TName, TDims, TMeasures, TRels, TCtx>,
): TypedModel<TName, TDims, TMeasures, TRels, TCtx> {
  const { policy, ...rawIR } = input;
  const ir = validateModelIR({
    ...rawIR,
    requirePolicy: rawIR.requirePolicy ?? (policy !== undefined ? true : undefined),
  });
  return {
    ir: ir as ModelIR & {
      readonly name: TName;
      readonly dimensions: TDims;
      readonly measures: TMeasures;
      readonly relations?: TRels;
    },
    policy,
  };
}

export interface DefineSchemaOptions<TCtx = Record<string, unknown>> {
  readonly models: readonly (ModelWithHooks<TCtx> | ModelIR)[];
  readonly policies?: Readonly<Record<string, PolicyHook<TCtx>>>;
  readonly resolveTable?: ResolveTableHook;
}

/**
 * Compiles one or more models (from `defineModel`, `fromDrizzleTable`, or raw
 * ModelIR) into an immutable, graph-validated SemanticSchema.
 */
export function defineSchema<TCtx = Record<string, unknown>>(
  options: DefineSchemaOptions<TCtx>,
): SemanticSchema<TCtx> {
  const modelsMap: Record<string, ModelIR> = {};
  const policies: Record<string, PolicyHook<TCtx>> = {};

  for (const entry of options.models) {
    const modelIR = "ir" in entry ? entry.ir : validateModelIR(entry);
    if (modelsMap[modelIR.name]) {
      throw new SchemaError(`Duplicate model name "${modelIR.name}" in schema`);
    }
    modelsMap[modelIR.name] = modelIR;
    if ("ir" in entry && entry.policy) {
      policies[modelIR.name] = entry.policy;
    }
  }

  if (options.policies) {
    for (const [modelName, hook] of Object.entries(options.policies)) {
      if (!modelsMap[modelName]) {
        throw new SchemaError(
          `Policy registered for unknown model "${modelName}"`,
        );
      }
      policies[modelName] = hook;
    }
  }

  const ir: SchemaIR = validateSchemaIR({
    version: 1,
    models: modelsMap,
  });

  return {
    ir,
    policies,
    resolveTable: options.resolveTable,
  };
}
