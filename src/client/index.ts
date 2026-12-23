import { QueryError } from "../errors.js";
import {
  DIMENSION_TYPES,
  FILTER_OPERATORS,
  TIME_GRAINS,
  type ChartSeries,
  type DimensionType,
  type FilterClause,
  type FilterOperator,
  type ResultColumnAnnotation,
  type ResultSet,
  type ResultSetMeta,
  type SemanticQuery,
  type SortSpec,
  type SqlPrimitive,
  type TimeGrain,
} from "../types.js";

export type {
  BaseMeasureIR,
  BaseMeasureType,
  CatalogDimension,
  CatalogMeasure,
  CatalogModel,
  CatalogRelation,
  CatalogSnapshot,
  CatalogSummaryItem,
  CatalogView,
  CatalogViewSummaryItem,
  ChartSeries,
  DerivedMeasureIR,
  DimensionIR,
  DimensionOverlay,
  DimensionType,
  DirectDimensionIR,
  FilterAndGroup,
  FilterClause,
  FilterOperator,
  FilterOrGroup,
  FilterPredicate,
  MeasureIR,
  ModelIR,
  ModelOverlay,
  ProjectedDimensionIR,
  RelationIR,
  RelationType,
  ResultColumnAnnotation,
  ResultSet,
  ResultSetMeta,
  SchemaIR,
  SchemaOverlay,
  SemanticQuery,
  SortSpec,
  SqlPrimitive,
  TableColumnDef,
  TableColumnType,
  TableDef,
  TimeGrain,
  TimeStorage,
  ViewIR,
} from "./wire-types.js";

export interface TablePivotOptions {
  readonly resolveEnumLabels?: boolean;
}

export interface TablePivotResult {
  readonly columns: readonly ResultColumnAnnotation[];
  readonly rows: readonly Record<string, SqlPrimitive>[];
}

function resolveCellDisplay(
  value: SqlPrimitive,
  col: ResultColumnAnnotation,
  resolveEnumLabels: boolean,
): SqlPrimitive {
  if (!resolveEnumLabels || value === null || !col.enumLabels) {
    return value;
  }
  const key = String(value);
  return Object.prototype.hasOwnProperty.call(col.enumLabels, key)
    ? col.enumLabels[key]!
    : value;
}

/**
 * Formats a Cubelet ResultSet into a clean table payload (`columns` + `rows`),
 * preserving column metadata on zero-row results and optionally resolving enumLabels.
 */
export function tablePivot(
  resultSet: ResultSet,
  options: TablePivotOptions = {},
): TablePivotResult {
  const resolveEnum = options.resolveEnumLabels ?? false;
  if (!resolveEnum) {
    return {
      columns: resultSet.columns,
      rows: resultSet.data,
    };
  }
  const rows = resultSet.data.map((row) => {
    const mapped: Record<string, SqlPrimitive> = {};
    for (const col of resultSet.columns) {
      mapped[col.alias] = resolveCellDisplay(row[col.alias] ?? null, col, true);
    }
    return mapped;
  });
  return {
    columns: resultSet.columns,
    rows,
  };
}

export interface SeriesOptions {
  readonly measures?: readonly string[];
}

/**
 * Extracts numeric measure series from a ResultSet indexed by output column alias,
 * preserving null aggregates without coercing null to 0.
 */
export function series(
  resultSet: ResultSet,
  options: SeriesOptions = {},
): readonly ChartSeries[] {
  const selectedCols: ResultColumnAnnotation[] = options.measures
    ? options.measures.map((alias) => {
        const col = resultSet.annotation[alias];
        if (!col) {
          throw new QueryError(
            `Unknown series column "${alias}" in ResultSet`,
            { alias },
          );
        }
        return col;
      })
    : resultSet.columns.filter((c) => c.kind === "measure");

  return selectedCols.map((col) => {
    const values: (number | null)[] = resultSet.data.map((row, idx) => {
      const raw = row[col.alias];
      if (raw === undefined || raw === null) return null;
      if (typeof raw === "number" && Number.isFinite(raw)) return raw;
      throw new QueryError(
        `Non-numeric value at row ${idx} for series "${col.alias}"`,
        { alias: col.alias, rowIndex: idx },
      );
    });
    return {
      key: col.alias,
      ref: col.ref,
      title: col.title,
      ...(col.unit !== undefined ? { unit: col.unit } : {}),
      values,
    };
  });
}

export interface ChartPivotOptions {
  readonly xAxis?: string;
  readonly series?: readonly string[];
  readonly resolveEnumLabels?: boolean;
}

export interface ChartPivotResult {
  readonly xAxisKey: string | null;
  readonly xAxisTitle: string | null;
  readonly categories: readonly string[];
  readonly series: readonly ChartSeries[];
}

/**
 * Pivots a Cubelet ResultSet into ready-to-plot chart categories and numeric series.
 * Auto-selects the first time_dimension, else first dimension, or null for
 * measure-only KPI queries (`categories: ["Total"]` when non-empty, `[]` when empty).
 */
export function chartPivot(
  resultSet: ResultSet,
  options: ChartPivotOptions = {},
): ChartPivotResult {
  let xCol: ResultColumnAnnotation | undefined;
  if (options.xAxis !== undefined) {
    xCol = resultSet.annotation[options.xAxis];
    if (!xCol) {
      throw new QueryError(
        `Unknown xAxis column "${options.xAxis}" in ResultSet`,
        { xAxis: options.xAxis },
      );
    }
  } else {
    xCol =
      resultSet.columns.find((c) => c.kind === "time_dimension") ??
      resultSet.columns.find((c) => c.kind === "dimension");
  }

  const chartSeries = series(resultSet, { measures: options.series });

  if (!xCol) {
    return {
      xAxisKey: null,
      xAxisTitle: null,
      categories: resultSet.data.length > 0 ? ["Total"] : [],
      series: chartSeries,
    };
  }

  const resolveEnum = options.resolveEnumLabels ?? false;
  const categories = resultSet.data.map((row) => {
    const raw = row[xCol.alias] ?? null;
    if (raw === null) return "(null)";
    const resolved = resolveCellDisplay(raw, xCol, resolveEnum);
    return resolved === null ? "(null)" : String(resolved);
  });

  return {
    xAxisKey: xCol.alias,
    xAxisTitle: xCol.title,
    categories,
    series: chartSeries,
  };
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function isSqlPrimitive(val: unknown): val is SqlPrimitive {
  if (val === null || typeof val === "string" || typeof val === "boolean") {
    return true;
  }
  return typeof val === "number" && Number.isFinite(val);
}

const MODEL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;
const FIELD_REF_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;

export interface ValidateQueryLimits {
  readonly maxFilterDepth?: number;
  readonly maxLimit?: number;
  readonly maxOffset?: number;
}

function validateFilterClauseRuntime(
  raw: unknown,
  path: string,
  depth: number,
  maxDepth: number,
): FilterClause {
  if (depth > maxDepth) {
    throw new QueryError(
      `Filter nesting depth (${depth}) exceeds maximum (${maxDepth}) at ${path}`,
    );
  }
  if (!isRecord(raw)) {
    throw new QueryError(`Filter at ${path} must be an object`);
  }
  if ("and" in raw) {
    if (!Array.isArray(raw.and) || raw.and.length === 0) {
      throw new QueryError(`Filter "${path}.and" must be a non-empty array`);
    }
    return {
      and: raw.and.map((c, i) =>
        validateFilterClauseRuntime(c, `${path}.and[${i}]`, depth + 1, maxDepth),
      ),
    };
  }
  if ("or" in raw) {
    if (!Array.isArray(raw.or) || raw.or.length === 0) {
      throw new QueryError(`Filter "${path}.or" must be a non-empty array`);
    }
    return {
      or: raw.or.map((c, i) =>
        validateFilterClauseRuntime(c, `${path}.or[${i}]`, depth + 1, maxDepth),
      ),
    };
  }
  if (typeof raw.field !== "string" || !FIELD_REF_RE.test(raw.field)) {
    throw new QueryError(`Filter at ${path} has invalid field`);
  }
  if (
    typeof raw.op !== "string" ||
    !(FILTER_OPERATORS as readonly string[]).includes(raw.op)
  ) {
    throw new QueryError(`Filter at ${path} has invalid operator`);
  }
  const op = raw.op as FilterOperator;
  const val = raw.value;
  if (op === "is_null" || op === "is_not_null") {
    if (val !== undefined) {
      throw new QueryError(`Filter "${op}" at ${path} must not specify a value`);
    }
    return { field: raw.field, op };
  }
  if (op === "in" || op === "not_in") {
    if (!Array.isArray(val) || val.length === 0 || !val.every(isSqlPrimitive)) {
      throw new QueryError(
        `Filter "${op}" at ${path} requires a non-empty array of finite scalars`,
      );
    }
    return { field: raw.field, op, value: [...val] };
  }
  if (op === "between") {
    if (
      !Array.isArray(val) ||
      val.length !== 2 ||
      !(
        (typeof val[0] === "string" ||
          (typeof val[0] === "number" && Number.isFinite(val[0]))) &&
        (typeof val[1] === "string" ||
          (typeof val[1] === "number" && Number.isFinite(val[1])))
      )
    ) {
      throw new QueryError(
        `Filter "between" at ${path} requires a [min, max] tuple of finite numbers or strings`,
      );
    }
    return { field: raw.field, op, value: [val[0], val[1]] };
  }
  if (op === "contains" || op === "starts_with") {
    if (typeof val !== "string") {
      throw new QueryError(
        `Filter "${op}" at ${path} requires a string value`,
      );
    }
    return { field: raw.field, op, value: val };
  }
  if (op === "gt" || op === "gte" || op === "lt" || op === "lte") {
    if (
      typeof val !== "string" &&
      !(typeof val === "number" && Number.isFinite(val))
    ) {
      throw new QueryError(
        `Filter "${op}" at ${path} requires a finite number or string value`,
      );
    }
    return { field: raw.field, op, value: val };
  }
  // eq / neq
  if (val === undefined || Array.isArray(val) || !isSqlPrimitive(val)) {
    throw new QueryError(
      `Filter "${op}" at ${path} requires a finite scalar value`,
    );
  }
  return { field: raw.field, op, value: val };
}

/**
 * Pure zero-dependency runtime validator for untrusted SemanticQuery payloads.
 */
export function validateSemanticQuery(
  raw: unknown,
  limits: ValidateQueryLimits = {},
): SemanticQuery {
  if (!isRecord(raw)) {
    throw new QueryError("SemanticQuery must be an object");
  }
  if (typeof raw.model !== "string" || !MODEL_NAME_RE.test(raw.model)) {
    throw new QueryError('SemanticQuery requires a valid "model" string');
  }
  const maxFilterDepth = limits.maxFilterDepth ?? 4;
  const maxLimit = limits.maxLimit ?? 1000;
  const maxOffset = limits.maxOffset ?? 100_000;

  const parseStringList = (val: unknown, label: string): string[] | undefined => {
    if (val === undefined) return undefined;
    if (!Array.isArray(val)) {
      throw new QueryError(`SemanticQuery "${label}" must be an array`);
    }
    const out: string[] = [];
    for (const item of val) {
      if (typeof item !== "string" || !FIELD_REF_RE.test(item)) {
        throw new QueryError(`Invalid ${label} entry "${String(item)}"`);
      }
      out.push(item);
    }
    return out;
  };

  const dimensions = parseStringList(raw.dimensions, "dimensions");
  const measures = parseStringList(raw.measures, "measures");

  let timeDimension: string | undefined;
  if (raw.timeDimension !== undefined) {
    if (
      typeof raw.timeDimension !== "string" ||
      !FIELD_REF_RE.test(raw.timeDimension)
    ) {
      throw new QueryError('Invalid "timeDimension" field reference');
    }
    timeDimension = raw.timeDimension;
  }

  let timeGrain: TimeGrain | undefined;
  if (raw.timeGrain !== undefined) {
    if (
      typeof raw.timeGrain !== "string" ||
      !(TIME_GRAINS as readonly string[]).includes(raw.timeGrain)
    ) {
      throw new QueryError(`Invalid "timeGrain" value "${String(raw.timeGrain)}"`);
    }
    timeGrain = raw.timeGrain as TimeGrain;
  }

  let filters: FilterClause[] | undefined;
  if (raw.filters !== undefined) {
    if (!Array.isArray(raw.filters)) {
      throw new QueryError('SemanticQuery "filters" must be an array');
    }
    filters = raw.filters.map((f, i) =>
      validateFilterClauseRuntime(f, `filters[${i}]`, 1, maxFilterDepth),
    );
  }

  let sort: SortSpec[] | undefined;
  if (raw.sort !== undefined) {
    if (!Array.isArray(raw.sort)) {
      throw new QueryError('SemanticQuery "sort" must be an array');
    }
    sort = raw.sort.map((s, i) => {
      if (!isRecord(s)) {
        throw new QueryError(`sort[${i}] must be an object`);
      }
      if (typeof s.field !== "string" || !FIELD_REF_RE.test(s.field)) {
        throw new QueryError(`sort[${i}].field is invalid`);
      }
      if (s.dir !== "asc" && s.dir !== "desc") {
        throw new QueryError(`sort[${i}].dir must be "asc" or "desc"`);
      }
      return { field: s.field, dir: s.dir };
    });
  }

  let limit: number | undefined;
  if (raw.limit !== undefined) {
    if (
      typeof raw.limit !== "number" ||
      !Number.isInteger(raw.limit) ||
      raw.limit < 1 ||
      raw.limit > maxLimit
    ) {
      throw new QueryError(`SemanticQuery "limit" must be an integer 1..${maxLimit}`);
    }
    limit = raw.limit;
  }

  let offset: number | undefined;
  if (raw.offset !== undefined) {
    if (
      typeof raw.offset !== "number" ||
      !Number.isInteger(raw.offset) ||
      raw.offset < 0 ||
      raw.offset > maxOffset
    ) {
      throw new QueryError(
        `SemanticQuery "offset" must be an integer 0..${maxOffset}`,
      );
    }
    offset = raw.offset;
  }

  let includeDefaultFilters: boolean | undefined;
  if (raw.includeDefaultFilters !== undefined) {
    if (typeof raw.includeDefaultFilters !== "boolean") {
      throw new QueryError('SemanticQuery "includeDefaultFilters" must be boolean');
    }
    includeDefaultFilters = raw.includeDefaultFilters;
  }

  if (
    (dimensions?.length ?? 0) === 0 &&
    (measures?.length ?? 0) === 0 &&
    timeDimension === undefined
  ) {
    throw new QueryError(
      "SemanticQuery must select at least one dimension, timeDimension, or measure",
    );
  }
  if (timeGrain !== undefined && timeDimension === undefined) {
    throw new QueryError(
      'SemanticQuery cannot specify "timeGrain" without "timeDimension"',
    );
  }

  return {
    model: raw.model,
    ...(dimensions !== undefined ? { dimensions } : {}),
    ...(measures !== undefined ? { measures } : {}),
    ...(timeDimension !== undefined ? { timeDimension } : {}),
    ...(timeGrain !== undefined ? { timeGrain } : {}),
    ...(filters !== undefined ? { filters } : {}),
    ...(sort !== undefined ? { sort } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(offset !== undefined ? { offset } : {}),
    ...(includeDefaultFilters !== undefined ? { includeDefaultFilters } : {}),
  };
}

/**
 * Pure zero-dependency runtime validator for untrusted ResultSet payloads
 * (e.g. received over HTTP, cache, or static artifact snapshots).
 */
export function validateResultSet(raw: unknown): ResultSet {
  if (!isRecord(raw)) {
    throw new QueryError("ResultSet must be an object");
  }
  if (!Array.isArray(raw.columns)) {
    throw new QueryError('ResultSet "columns" must be an array');
  }
  if (!isRecord(raw.annotation)) {
    throw new QueryError('ResultSet "annotation" must be an object');
  }
  if (!Array.isArray(raw.data)) {
    throw new QueryError('ResultSet "data" must be an array');
  }
  if (!isRecord(raw.meta)) {
    throw new QueryError('ResultSet "meta" must be an object');
  }

  const validTypes = new Set<string>([...DIMENSION_TYPES, "number"]);
  const columns: ResultColumnAnnotation[] = raw.columns.map((c, i) => {
    if (!isRecord(c)) {
      throw new QueryError(`ResultSet.columns[${i}] must be an object`);
    }
    if (typeof c.alias !== "string" || c.alias.length === 0) {
      throw new QueryError(`ResultSet.columns[${i}].alias must be a string`);
    }
    if (
      c.kind !== "dimension" &&
      c.kind !== "time_dimension" &&
      c.kind !== "measure"
    ) {
      throw new QueryError(`ResultSet.columns[${i}].kind is invalid`);
    }
    if (typeof c.ref !== "string" || c.ref.length === 0) {
      throw new QueryError(`ResultSet.columns[${i}].ref must be a string`);
    }
    if (typeof c.type !== "string" || !validTypes.has(c.type)) {
      throw new QueryError(`ResultSet.columns[${i}].type is invalid`);
    }
    if (typeof c.title !== "string") {
      throw new QueryError(`ResultSet.columns[${i}].title must be a string`);
    }
    if (c.unit !== undefined && typeof c.unit !== "string") {
      throw new QueryError(`ResultSet.columns[${i}].unit must be a string`);
    }
    let grain: TimeGrain | undefined;
    if (c.grain !== undefined) {
      if (
        typeof c.grain !== "string" ||
        !(TIME_GRAINS as readonly string[]).includes(c.grain)
      ) {
        throw new QueryError(
          `ResultSet.columns[${i}].grain "${String(c.grain)}" is invalid`,
        );
      }
      grain = c.grain as TimeGrain;
    }
    let enumLabels: Record<string, string> | undefined;
    if (c.enumLabels !== undefined) {
      if (!isRecord(c.enumLabels)) {
        throw new QueryError(
          `ResultSet.columns[${i}].enumLabels must be an object`,
        );
      }
      enumLabels = {};
      for (const [k, v] of Object.entries(c.enumLabels)) {
        if (typeof v !== "string") {
          throw new QueryError(
            `ResultSet.columns[${i}].enumLabels["${k}"] must be a string`,
          );
        }
        enumLabels[k] = v;
      }
    }
    return {
      alias: c.alias,
      kind: c.kind,
      ref: c.ref,
      type: c.type as DimensionType | "number",
      title: c.title,
      ...(typeof c.unit === "string" ? { unit: c.unit } : {}),
      ...(grain !== undefined ? { grain } : {}),
      ...(enumLabels !== undefined ? { enumLabels } : {}),
    };
  });

  const annotation: Record<string, ResultColumnAnnotation> = {};
  for (const col of columns) {
    annotation[col.alias] = col;
  }

  const data: Record<string, SqlPrimitive>[] = raw.data.map((row, idx) => {
    if (!isRecord(row)) {
      throw new QueryError(`ResultSet.data[${idx}] must be an object`);
    }
    const cleanRow: Record<string, SqlPrimitive> = {};
    for (const col of columns) {
      const val = row[col.alias] ?? null;
      if (!isSqlPrimitive(val)) {
        throw new QueryError(
          `ResultSet.data[${idx}]["${col.alias}"] is not a finite scalar`,
        );
      }
      cleanRow[col.alias] = val;
    }
    return cleanRow;
  });

  const m = raw.meta;
  if (typeof m.model !== "string" || m.model.length === 0) {
    throw new QueryError("ResultSet.meta.model must be a non-empty string");
  }
  if (
    typeof m.rowCount !== "number" ||
    !Number.isInteger(m.rowCount) ||
    m.rowCount < 0
  ) {
    throw new QueryError("ResultSet.meta.rowCount must be a non-negative integer");
  }
  if (
    typeof m.limit !== "number" ||
    !Number.isInteger(m.limit) ||
    m.limit < 1
  ) {
    throw new QueryError("ResultSet.meta.limit must be a positive integer");
  }
  if (
    typeof m.offset !== "number" ||
    !Number.isInteger(m.offset) ||
    m.offset < 0
  ) {
    throw new QueryError("ResultSet.meta.offset must be a non-negative integer");
  }
  if (typeof m.hitLimit !== "boolean" || typeof m.cached !== "boolean") {
    throw new QueryError("ResultSet.meta.hitLimit and cached must be booleans");
  }
  if (typeof m.lastRefreshTime !== "string") {
    throw new QueryError("ResultSet.meta.lastRefreshTime must be a string");
  }
  if (m.fanOutStrategy !== "none" && m.fanOutStrategy !== "pre_aggregate") {
    throw new QueryError("ResultSet.meta.fanOutStrategy is invalid");
  }
  if (
    !Array.isArray(m.referencedModels) ||
    !m.referencedModels.every((x) => typeof x === "string")
  ) {
    throw new QueryError("ResultSet.meta.referencedModels must be a string array");
  }

  const meta: ResultSetMeta = {
    model: m.model,
    ...(typeof m.view === "string" ? { view: m.view } : {}),
    rowCount: m.rowCount,
    limit: m.limit,
    offset: m.offset,
    hitLimit: m.hitLimit,
    cached: m.cached,
    lastRefreshTime: m.lastRefreshTime,
    fanOutStrategy: m.fanOutStrategy,
    referencedModels: [...m.referencedModels],
  };

  return { data, annotation, columns, meta };
}
