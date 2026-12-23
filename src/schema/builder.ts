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
  ViewIR,
  ViewWithHooks,
} from "../types.js";
import { validateModelIR, validateSchemaIR, validateViewIR } from "./ir.js";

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
    requirePolicy:
      rawIR.requirePolicy ?? (policy !== undefined ? true : undefined),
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

export interface DefineViewInput<
  TName extends string = string,
  TCtx = Record<string, unknown>,
> {
  readonly name: TName;
  readonly model: string;
  readonly description?: string;
  readonly dimensions?: readonly string[];
  readonly measures?: readonly string[];
  readonly timeDimensions?: readonly string[];
  readonly defaultFilters?: readonly FilterClause[];
  readonly maxLimit?: number;
  readonly requirePolicy?: boolean;
  readonly policy?: PolicyHook<TCtx>;
}

export interface TypedView<
  TName extends string = string,
  TCtx = Record<string, unknown>,
> extends ViewWithHooks<TCtx> {
  readonly ir: ViewIR & { readonly name: TName };
}

/**
 * Curated audience-safe view builder exposing an allowlisted subset of
 * dimensions/measures and non-removable pinned filters over a base model.
 */
export function defineView<
  const TName extends string,
  TCtx = Record<string, unknown>,
>(input: DefineViewInput<TName, TCtx>): TypedView<TName, TCtx> {
  const { policy, ...rawIR } = input;
  const ir = validateViewIR({
    ...rawIR,
    requirePolicy:
      rawIR.requirePolicy ?? (policy !== undefined ? true : undefined),
  });
  return {
    ir: ir as ViewIR & { readonly name: TName },
    policy,
  };
}

export interface DefineSchemaOptions<TCtx = Record<string, unknown>> {
  readonly models: readonly (ModelWithHooks<TCtx> | ModelIR)[];
  readonly views?: readonly (ViewWithHooks<TCtx> | ViewIR)[];
  readonly policies?: Readonly<Record<string, PolicyHook<TCtx>>>;
  readonly resolveTable?: ResolveTableHook;
  readonly allowEmpty?: boolean;
}

/**
 * Compiles one or more models and optional curated views into an immutable,
 * graph-validated SemanticSchema.
 */
export function defineSchema<TCtx = Record<string, unknown>>(
  options: DefineSchemaOptions<TCtx>,
): SemanticSchema<TCtx> {
  const modelsMap: Record<string, ModelIR> = {};
  const viewsMap: Record<string, ViewIR> = {};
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

  for (const entry of options.views ?? []) {
    const viewIR = "ir" in entry ? entry.ir : validateViewIR(entry);
    if (viewsMap[viewIR.name]) {
      throw new SchemaError(`Duplicate view name "${viewIR.name}" in schema`);
    }
    if (modelsMap[viewIR.name]) {
      throw new SchemaError(
        `View name "${viewIR.name}" collides with model "${viewIR.name}"`,
      );
    }
    viewsMap[viewIR.name] = viewIR;
    if ("ir" in entry && entry.policy) {
      policies[viewIR.name] = entry.policy;
    }
  }

  if (options.policies) {
    for (const [targetName, hook] of Object.entries(options.policies)) {
      if (!modelsMap[targetName] && !viewsMap[targetName]) {
        throw new SchemaError(
          `Policy registered for unknown model or view "${targetName}"`,
        );
      }
      policies[targetName] = hook;
    }
  }

  const ir: SchemaIR = validateSchemaIR(
    {
      version: 1,
      models: modelsMap,
      ...(Object.keys(viewsMap).length > 0 ? { views: viewsMap } : {}),
    },
    { allowEmpty: options.allowEmpty },
  );

  return {
    ir,
    policies,
    resolveTable: options.resolveTable,
  };
}
