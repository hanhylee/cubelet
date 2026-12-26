import { BudgetError } from "../errors.js";
import {
  DEFAULT_BUDGETS,
  type CompileBudgets,
  type CompiledQuery,
  type ResolvedBudgets,
  type SemanticQuery,
  type SemanticSchema,
  type SqlBinding,
} from "../types.js";
import { quoteAlias, quoteTableIdent } from "../utils/identifiers.js";
import { buildQueryPlan } from "./planner.js";

export interface CompileOptions<TCtx = Record<string, unknown>> {
  readonly context?: TCtx;
  readonly budgets?: CompileBudgets;
  /**
   * When `false`, queries with `includeDefaultFilters: false` fail closed with
   * `PolicyError`. Defaults to `true` for backward compatibility.
   */
  readonly allowDisableDefaultFilters?: boolean;
}

const D1_HARD_PARAM_CEILING = 100;
const D1_HARD_EXPR_DEPTH_CEILING = 100;

export function resolveBudgets(overrides?: CompileBudgets): ResolvedBudgets {
  const maxTables = overrides?.maxTables;
  if (
    maxTables !== undefined &&
    (!Number.isInteger(maxTables) || maxTables < 1)
  ) {
    throw new BudgetError(
      `budgets.maxTables (${String(maxTables)}) must be a positive integer`,
    );
  }

  const merged: ResolvedBudgets = {
    maxParams: overrides?.maxParams ?? DEFAULT_BUDGETS.maxParams,
    maxExprDepth: overrides?.maxExprDepth ?? DEFAULT_BUDGETS.maxExprDepth,
    maxFilterDepth: overrides?.maxFilterDepth ?? DEFAULT_BUDGETS.maxFilterDepth,
    maxJoinHops: overrides?.maxJoinHops ?? DEFAULT_BUDGETS.maxJoinHops,
    ...(maxTables !== undefined ? { maxTables } : {}),
    defaultLimit: overrides?.defaultLimit ?? DEFAULT_BUDGETS.defaultLimit,
    maxLimit: overrides?.maxLimit ?? DEFAULT_BUDGETS.maxLimit,
    inJsonEachThreshold:
      overrides?.inJsonEachThreshold ?? DEFAULT_BUDGETS.inJsonEachThreshold,
    fanOutPolicy: overrides?.fanOutPolicy ?? DEFAULT_BUDGETS.fanOutPolicy,
  };

  if (merged.maxParams < 1 || merged.maxParams > D1_HARD_PARAM_CEILING) {
    throw new BudgetError(
      `budgets.maxParams (${merged.maxParams}) must be between 1 and ${D1_HARD_PARAM_CEILING}`,
    );
  }
  if (
    merged.maxExprDepth < 4 ||
    merged.maxExprDepth > D1_HARD_EXPR_DEPTH_CEILING
  ) {
    throw new BudgetError(
      `budgets.maxExprDepth (${merged.maxExprDepth}) must be between 4 and ${D1_HARD_EXPR_DEPTH_CEILING}`,
    );
  }
  return merged;
}

/**
 * Pure compiler: transforms a SemanticQuery against a validated SemanticSchema
 * into a single, read-only, parameterized SQLite SQL statement with D1 safety
 * budgets enforced before any database call occurs.
 */
export function compileQuery<TCtx = Record<string, unknown>>(
  schema: SemanticSchema<TCtx>,
  query: SemanticQuery,
  options: CompileOptions<TCtx> = {},
): CompiledQuery {
  const budgets = resolveBudgets(options.budgets);
  const plan = buildQueryPlan(schema, query, budgets, options.context, {
    allowDisableDefaultFilters: options.allowDisableDefaultFilters,
  });

  if (
    budgets.maxTables !== undefined &&
    (plan.referencedTables.length > budgets.maxTables ||
      plan.tableScans > budgets.maxTables)
  ) {
    throw new BudgetError(
      `Compiled query references ${plan.referencedTables.length} tables (${plan.tableScans} scans), exceeding budgets.maxTables (${budgets.maxTables})`,
      {
        referencedTables: plan.referencedTables,
        tableScans: plan.tableScans,
        maxTables: budgets.maxTables,
      },
    );
  }

  const params: SqlBinding[] = [];
  const clauses: string[] = [];

  if (plan.ctes.length > 0) {
    clauses.push(`WITH ${plan.ctes.map((c) => c.sql).join(", ")}`);
    for (const c of plan.ctes) {
      params.push(...c.params);
    }
  }

  // Push bind params in exact SQL left-to-right positional order:
  // 1. WITH CTEs -> 2. SELECT (filtered measures) -> 3. JOIN ON (joined RLS) -> 4. WHERE
  const selectSql = plan.selectExprs
    .map((s) => `${s.sql} AS ${quoteAlias(s.alias)}`)
    .join(", ");
  clauses.push(`SELECT ${selectSql}`);
  params.push(...plan.selectParams);
  clauses.push(`FROM ${quoteTableIdent(plan.basePhysicalTable)} AS "m"`);

  for (const j of plan.joins) {
    clauses.push(j.sql);
    params.push(...j.params);
  }

  if (plan.whereClauses.length > 0) {
    clauses.push(`WHERE ${plan.whereClauses.join(" AND ")}`);
  }
  params.push(...plan.whereParams);

  if (plan.groupByPositions.length > 0) {
    clauses.push(`GROUP BY ${plan.groupByPositions.join(", ")}`);
  }

  if (plan.orderByClauses.length > 0) {
    clauses.push(`ORDER BY ${plan.orderByClauses.join(", ")}`);
  }

  if (plan.offset > 0) {
    clauses.push(`LIMIT ${plan.limit} OFFSET ${plan.offset}`);
  } else {
    clauses.push(`LIMIT ${plan.limit}`);
  }

  if (params.length > budgets.maxParams) {
    throw new BudgetError(
      `Compiled query uses ${params.length} bind parameters, exceeding budget (${budgets.maxParams})`,
      { paramCount: params.length, maxParams: budgets.maxParams },
    );
  }

  if (plan.maxExprDepth > budgets.maxExprDepth) {
    throw new BudgetError(
      `Compiled query expression depth (${plan.maxExprDepth}) exceeds budget (${budgets.maxExprDepth})`,
      {
        estimatedExprDepth: plan.maxExprDepth,
        maxExprDepth: budgets.maxExprDepth,
      },
    );
  }

  const frozenParams = Object.freeze([...params]);
  const frozenOutputColumns = Object.freeze(
    plan.outputColumns.map((col) =>
      Object.freeze({
        ...col,
        ...(col.enumLabels
          ? { enumLabels: Object.freeze({ ...col.enumLabels }) }
          : {}),
      }),
    ),
  );
  const frozenMeta = Object.freeze({
    model: plan.baseModel.name,
    ...(plan.viewName ? { view: plan.viewName } : {}),
    paramCount: frozenParams.length,
    estimatedExprDepth: plan.maxExprDepth,
    joinsUsed: Object.freeze(plan.joins.map((j) => j.pathKey)),
    ctesUsed: Object.freeze(plan.ctes.map((c) => c.name)),
    referencedModels: Object.freeze([...plan.referencedModels]),
    referencedTables: Object.freeze([...plan.referencedTables]),
    tableScans: plan.tableScans,
    fanOutStrategy: plan.fanOutStrategy,
    appliedPolicies: Object.freeze([...plan.appliedPolicies]),
    limit: plan.limit,
    offset: plan.offset,
    outputColumns: frozenOutputColumns,
  });

  return Object.freeze({
    sql: clauses.join(" "),
    params: frozenParams,
    meta: frozenMeta,
  });
}
