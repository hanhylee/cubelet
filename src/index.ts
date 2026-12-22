export {
  ALLOW_ALL_POLICY,
  BASE_MEASURE_TYPES,
  DEFAULT_BUDGETS,
  DIMENSION_TYPES,
  FILTER_OPERATORS,
  RELATION_TYPES,
  TIME_GRAINS,
  TIME_STORAGES,
  type BaseMeasureIR,
  type BaseMeasureType,
  type CompileBudgets,
  type CompiledOutputColumn,
  type CompiledQuery,
  type CompiledQueryMeta,
  type DerivedMeasureIR,
  type DimensionIR,
  type DimensionType,
  type DirectDimensionIR,
  type FanOutPolicy,
  type FilterAndGroup,
  type FilterClause,
  type FilterOperator,
  type FilterOrGroup,
  type FilterPredicate,
  type MeasureIR,
  type ModelIR,
  type ModelWithHooks,
  type PolicyHook,
  type PolicyResult,
  type ProjectedDimensionIR,
  type QueryExecutor,
  type RelationIR,
  type RelationType,
  type ResolvedBudgets,
  type ResolveTableHook,
  type SchemaIR,
  type SemanticQuery,
  type SemanticSchema,
  type SortSpec,
  type SqlBinding,
  type SqlPrimitive,
  type TimeGrain,
  type TimeStorage,
} from "./types.ts";

export {
  BudgetError,
  FanOutError,
  PolicyError,
  QueryError,
  SchemaError,
  SemqliteError,
  type SemqliteErrorCode,
} from "./errors.ts";

export {
  defineModel,
  defineSchema,
  type DefineModelInput,
  type DefineSchemaOptions,
  type TypedModel,
} from "./schema/builder.ts";

export {
  loadSchema,
  serializeSchema,
  validateModelIR,
  validateSchemaIR,
  type LoadSchemaOptions,
} from "./schema/ir.ts";

export {
  compileQuery,
  resolveBudgets,
  type CompileOptions,
} from "./compiler/compile.ts";

export {
  describeCatalog,
  describeModel,
  listModelSummaries,
  type CatalogDimension,
  type CatalogMeasure,
  type CatalogModel,
  type CatalogRelation,
  type CatalogSnapshot,
  type CatalogSummaryItem,
  type DescribeCatalogOptions,
} from "./catalog/describe.ts";

export {
  toMcpTools,
  type McpToolDefinition,
  type ToMcpToolsOptions,
} from "./catalog/mcp.ts";

export {
  createEngine,
  type CreateEngineOptions,
  type QueryResult,
  type SemanticEngine,
} from "./runtime/engine.ts";
