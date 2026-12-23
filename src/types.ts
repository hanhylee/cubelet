export type SqlPrimitive = string | number | boolean | null;
export type SqlBinding = string | number | null;

export type DimensionType = "string" | "number" | "boolean" | "time";
export type TimeStorage = "iso8601" | "unix_s" | "unix_ms";
export type TimeGrain = "hour" | "day" | "week" | "month" | "quarter" | "year";

export const TIME_GRAINS: readonly TimeGrain[] = [
  "hour",
  "day",
  "week",
  "month",
  "quarter",
  "year",
] as const;

export const TIME_STORAGES: readonly TimeStorage[] = [
  "iso8601",
  "unix_s",
  "unix_ms",
] as const;

export const DIMENSION_TYPES: readonly DimensionType[] = [
  "string",
  "number",
  "boolean",
  "time",
] as const;

export const FILTER_OPERATORS = [
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "not_in",
  "contains",
  "starts_with",
  "is_null",
  "is_not_null",
  "between",
] as const;

export type FilterOperator = (typeof FILTER_OPERATORS)[number];

export interface FilterPredicate {
  readonly field: string;
  readonly op: FilterOperator;
  readonly value?: SqlPrimitive | readonly SqlPrimitive[];
}

export interface FilterAndGroup {
  readonly and: readonly FilterClause[];
}

export interface FilterOrGroup {
  readonly or: readonly FilterClause[];
}

export type FilterClause = FilterPredicate | FilterAndGroup | FilterOrGroup;

export interface DirectDimensionIR {
  readonly column: string;
  readonly type: DimensionType;
  readonly description?: string;
  readonly enum?: readonly string[];
  readonly enumLabels?: Readonly<Record<string, string>>;
  readonly storage?: TimeStorage;
  readonly grains?: readonly TimeGrain[];
  readonly hidden?: boolean;
}

export interface ProjectedDimensionIR {
  readonly via: string;
  readonly description?: string;
  readonly hidden?: boolean;
}

export type DimensionIR = DirectDimensionIR | ProjectedDimensionIR;

export type BaseMeasureType =
  | "count"
  | "count_distinct"
  | "sum"
  | "avg"
  | "min"
  | "max";

export const BASE_MEASURE_TYPES: readonly BaseMeasureType[] = [
  "count",
  "count_distinct",
  "sum",
  "avg",
  "min",
  "max",
] as const;

export interface BaseMeasureIR {
  readonly type: BaseMeasureType;
  readonly column?: string;
  readonly description?: string;
  readonly unit?: string;
  readonly filters?: readonly FilterClause[];
  readonly hidden?: boolean;
}

export interface DerivedMeasureIR {
  readonly type: "derived";
  readonly expr: string;
  readonly description?: string;
  readonly unit?: string;
  readonly hidden?: boolean;
}

export type MeasureIR = BaseMeasureIR | DerivedMeasureIR;

export type RelationType = "many_to_one" | "one_to_one" | "one_to_many";

export const RELATION_TYPES: readonly RelationType[] = [
  "many_to_one",
  "one_to_one",
  "one_to_many",
] as const;

export interface RelationIR {
  readonly target: string;
  readonly type: RelationType;
  readonly on: readonly [localColumn: string, targetColumn: string];
  readonly description?: string;
}

export interface ModelIR {
  readonly name: string;
  readonly table: string;
  readonly primaryKey: string;
  readonly grain?: string;
  readonly description?: string;
  readonly dimensions: Readonly<Record<string, DimensionIR>>;
  readonly measures: Readonly<Record<string, MeasureIR>>;
  readonly relations?: Readonly<Record<string, RelationIR>>;
  readonly defaultFilters?: readonly FilterClause[];
  readonly requirePolicy?: boolean;
}

export interface ViewIR {
  readonly name: string;
  readonly model: string;
  readonly description?: string;
  readonly dimensions?: readonly string[];
  readonly measures?: readonly string[];
  readonly timeDimensions?: readonly string[];
  readonly defaultFilters?: readonly FilterClause[];
  readonly maxLimit?: number;
  readonly requirePolicy?: boolean;
}

export interface SchemaIR {
  readonly version: 1;
  readonly models: Readonly<Record<string, ModelIR>>;
  readonly views?: Readonly<Record<string, ViewIR>>;
}

export const ALLOW_ALL_POLICY: unique symbol = Symbol("cubelet.allowAllPolicy");

export type PolicyResult =
  | FilterClause
  | readonly FilterClause[]
  | typeof ALLOW_ALL_POLICY
  | null
  | undefined;

export type PolicyHook<TCtx = Record<string, unknown>> = (
  ctx: TCtx,
) => PolicyResult;

export type ResolveTableHook = (
  logicalModelName: string,
  declaredTable: string,
) => string;

export interface ModelWithHooks<TCtx = Record<string, unknown>> {
  readonly ir: ModelIR;
  readonly policy?: PolicyHook<TCtx>;
}

export interface ViewWithHooks<TCtx = Record<string, unknown>> {
  readonly ir: ViewIR;
  readonly policy?: PolicyHook<TCtx>;
}

export interface SemanticSchema<TCtx = Record<string, unknown>> {
  readonly ir: SchemaIR;
  readonly policies: Readonly<Record<string, PolicyHook<TCtx>>>;
  readonly resolveTable?: ResolveTableHook;
}

export interface SortSpec {
  readonly field: string;
  readonly dir: "asc" | "desc";
}

export interface SemanticQuery {
  readonly model: string;
  readonly dimensions?: readonly string[];
  readonly measures?: readonly string[];
  readonly timeDimension?: string;
  readonly timeGrain?: TimeGrain;
  readonly filters?: readonly FilterClause[];
  readonly sort?: readonly SortSpec[];
  readonly limit?: number;
  readonly offset?: number;
  readonly includeDefaultFilters?: boolean;
}

export type FanOutPolicy = "pre_aggregate" | "strict";

export interface CompileBudgets {
  /** Max bind parameters allowed in compiled SQL (default 80; D1 hard cap is 100). */
  readonly maxParams?: number;
  /** Max estimated SQLite expression AST depth (default 64; D1 hard cap is 100). */
  readonly maxExprDepth?: number;
  /** Max filter boolean nesting depth (default 4). */
  readonly maxFilterDepth?: number;
  /** Max relation join hops from base model (default 3). */
  readonly maxJoinHops?: number;
  /** Optional opt-in ceiling on distinct physical tables & total table scans (unlimited when omitted). */
  readonly maxTables?: number;
  /** Default row limit when omitted (default 200). */
  readonly defaultLimit?: number;
  /** Hard row limit ceiling (default 1000). */
  readonly maxLimit?: number;
  /** Rewrite IN/NOT IN arrays larger than this to json_each(?) (default 4). */
  readonly inJsonEachThreshold?: number;
  /** Strategy when querying measures across one_to_many joins (default "pre_aggregate"). */
  readonly fanOutPolicy?: FanOutPolicy;
}

export interface ResolvedBudgets {
  readonly maxParams: number;
  readonly maxExprDepth: number;
  readonly maxFilterDepth: number;
  readonly maxJoinHops: number;
  readonly maxTables?: number;
  readonly defaultLimit: number;
  readonly maxLimit: number;
  readonly inJsonEachThreshold: number;
  readonly fanOutPolicy: FanOutPolicy;
}

export const DEFAULT_BUDGETS: ResolvedBudgets = {
  maxParams: 80,
  maxExprDepth: 64,
  maxFilterDepth: 4,
  maxJoinHops: 3,
  defaultLimit: 200,
  maxLimit: 1000,
  inJsonEachThreshold: 4,
  fanOutPolicy: "pre_aggregate",
};

export interface CompiledOutputColumn {
  readonly alias: string;
  readonly kind: "dimension" | "time_dimension" | "measure";
  readonly ref: string;
  readonly valueType: DimensionType | "number";
  readonly title: string;
  readonly unit?: string;
  readonly grain?: TimeGrain;
  readonly enumLabels?: Readonly<Record<string, string>>;
}

export interface CompiledQueryMeta {
  readonly model: string;
  readonly view?: string;
  readonly paramCount: number;
  readonly estimatedExprDepth: number;
  readonly joinsUsed: readonly string[];
  readonly ctesUsed: readonly string[];
  readonly referencedModels: readonly string[];
  readonly referencedTables: readonly string[];
  readonly tableScans: number;
  readonly fanOutStrategy: "none" | "pre_aggregate";
  readonly appliedPolicies: readonly string[];
  readonly limit: number;
  readonly offset: number;
  readonly outputColumns: readonly CompiledOutputColumn[];
}

export interface CompiledQuery {
  readonly sql: string;
  readonly params: readonly SqlBinding[];
  readonly meta: CompiledQueryMeta;
}

export interface QueryExecutor {
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params: readonly SqlBinding[],
  ): Promise<TRow[]>;
}

export type TableColumnType =
  | "string"
  | "text"
  | "number"
  | "integer"
  | "real"
  | "boolean"
  | "time"
  | "timestamp"
  | "json"
  | "blob";

export interface TableColumnDef {
  readonly name: string;
  readonly type: TableColumnType;
  readonly storage?: TimeStorage;
  readonly description?: string;
}

export interface TableDef {
  readonly name: string;
  readonly physicalTable?: string;
  readonly primaryKey?: string;
  readonly columns: readonly TableColumnDef[];
}

export interface DimensionOverlay {
  readonly description?: string;
  readonly enum?: readonly string[];
  readonly enumLabels?: Readonly<Record<string, string>>;
  readonly grains?: readonly TimeGrain[];
  readonly hidden?: boolean;
  readonly via?: string;
}

export interface ModelOverlay {
  readonly description?: string;
  readonly grain?: string;
  readonly dimensions?: Readonly<Record<string, DimensionOverlay>>;
  readonly measures?: Readonly<Record<string, MeasureIR>>;
  readonly relations?: Readonly<Record<string, RelationIR>>;
  readonly defaultFilters?: readonly FilterClause[];
}

export interface SchemaOverlay {
  readonly models?: Readonly<Record<string, ModelOverlay>>;
  readonly views?: Readonly<Record<string, Omit<ViewIR, "name"> | ViewIR>>;
}

export interface ResultColumnAnnotation {
  readonly alias: string;
  readonly kind: "dimension" | "time_dimension" | "measure";
  readonly ref: string;
  readonly type: DimensionType | "number";
  readonly title: string;
  readonly unit?: string;
  readonly grain?: TimeGrain;
  readonly enumLabels?: Readonly<Record<string, string>>;
}

export interface ResultSetMeta {
  readonly model: string;
  readonly view?: string;
  readonly rowCount: number;
  readonly limit: number;
  readonly offset: number;
  readonly hitLimit: boolean;
  readonly cached: boolean;
  readonly lastRefreshTime: string;
  readonly fanOutStrategy: "none" | "pre_aggregate";
  readonly referencedModels: readonly string[];
}

export interface ResultSet<
  TRow extends Record<string, SqlPrimitive> = Record<string, SqlPrimitive>,
> {
  readonly data: readonly TRow[];
  readonly annotation: Readonly<Record<string, ResultColumnAnnotation>>;
  readonly columns: readonly ResultColumnAnnotation[];
  readonly meta: ResultSetMeta;
}

export interface CacheEntry {
  readonly result: ResultSet;
  readonly storedAt: number;
  readonly expiresAt: number;
}

export interface CacheAdapter {
  get(key: string): Promise<CacheEntry | null> | CacheEntry | null;
  set(
    key: string,
    entry: CacheEntry,
    ttlSeconds: number,
  ): Promise<void> | void;
}

export interface ChartSeries {
  readonly key: string;
  readonly ref: string;
  readonly title: string;
  readonly unit?: string;
  readonly values: readonly (number | null)[];
}
