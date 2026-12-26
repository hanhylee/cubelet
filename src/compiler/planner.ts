import { BudgetError, FanOutError, PolicyError, QueryError } from "../errors.js";
import {
  isDimensionHidden,
  isDirectDimension,
  isMeasureHidden,
  resolveProjectedDimension,
  visibleDimensionNames,
  visibleMeasureNames,
} from "../schema/graph.js";
import {
  ALLOW_ALL_POLICY,
  type BaseMeasureIR,
  type CompiledOutputColumn,
  type DirectDimensionIR,
  type FilterClause,
  type MeasureIR,
  type ModelIR,
  type RelationIR,
  type ResolvedBudgets,
  type SchemaIR,
  type SemanticQuery,
  type SemanticSchema,
  type SqlBinding,
  type TimeGrain,
  type ViewIR,
} from "../types.js";
import {
  allocateSafeIdent,
  assertSafeIdentifier,
  assertSafeModelName,
  formatColumnTitle,
  quoteAlias,
  quoteIdent,
  quoteTableIdent,
} from "../utils/identifiers.js";
import { suggestIdentifiers } from "../utils/suggest.js";
import { compileTimeBucket } from "../utils/time.js";
import {
  checkExprDepth,
  compileDerivedExpression,
  compileFilterClause,
  type ResolvedFieldExpr,
} from "./expressions.js";

export interface JoinNode {
  readonly pathKey: string;
  readonly alias: string;
  readonly parentAlias: string;
  readonly relation: RelationIR;
  readonly targetModel: ModelIR;
  readonly physicalTable: string;
}

export interface CteMeasureItem {
  readonly measureName: string;
  readonly measure: BaseMeasureIR;
  /** For `avg` across one_to_many, we emit both _sum and _cnt in the CTE for exact weighted average. */
  readonly mode: "single" | "avg_pair";
  readonly colAlias: string;
  readonly cntAlias?: string;
}

export interface CtePlan {
  readonly pathKey: string;
  readonly cteName: string;
  readonly parentAlias: string;
  readonly relation: RelationIR;
  readonly targetModel: ModelIR;
  readonly physicalTable: string;
  readonly items: Map<string, CteMeasureItem>;
}

export interface QueryPlan {
  readonly baseModel: ModelIR;
  readonly viewName?: string;
  readonly basePhysicalTable: string;
  readonly ctes: readonly { sql: string; params: SqlBinding[]; name: string }[];
  readonly joins: readonly {
    sql: string;
    params: SqlBinding[];
    pathKey: string;
  }[];
  readonly selectExprs: readonly { sql: string; alias: string }[];
  readonly selectParams: readonly SqlBinding[];
  readonly whereClauses: readonly string[];
  readonly whereParams: readonly SqlBinding[];
  readonly groupByPositions: readonly number[];
  readonly orderByClauses: readonly string[];
  readonly limit: number;
  readonly offset: number;
  readonly maxExprDepth: number;
  readonly appliedPolicies: readonly string[];
  readonly referencedModels: readonly string[];
  readonly referencedTables: readonly string[];
  readonly tableScans: number;
  readonly fanOutStrategy: "none" | "pre_aggregate";
  readonly outputColumns: readonly CompiledOutputColumn[];
}

export function resolvePhysicalTable<TCtx>(
  schema: SemanticSchema<TCtx>,
  model: ModelIR,
): string {
  const resolved = schema.resolveTable
    ? schema.resolveTable(model.name, model.table)
    : model.table;
  assertSafeModelName(
    resolved,
    `resolved physical table for model "${model.name}"`,
  );
  return resolved;
}

function evaluateNamedPolicy<TCtx>(
  schema: SemanticSchema<TCtx>,
  targetName: string,
  requirePolicy: boolean,
  ctx: TCtx | undefined,
  appliedPolicies: Set<string>,
): FilterClause[] {
  const hook = schema.policies[targetName];
  if (!hook) {
    if (requirePolicy) {
      throw new PolicyError(
        `Model or view "${targetName}" requires a policy hook (requirePolicy: true)`,
        { model: targetName },
      );
    }
    return [];
  }
  if (ctx === undefined) {
    throw new PolicyError(
      `Model or view "${targetName}" requires a tenant/security context to execute`,
      { model: targetName },
    );
  }
  const res = hook(ctx);
  if (res === ALLOW_ALL_POLICY) {
    appliedPolicies.add(targetName);
    return [];
  }
  if (res === null || res === undefined) {
    throw new PolicyError(
      `Policy for "${targetName}" denied query (returned null/undefined)`,
      { model: targetName },
    );
  }
  const list = Array.isArray(res) ? res : [res];
  if (list.length === 0) {
    throw new PolicyError(
      `Policy for "${targetName}" denied query (returned empty filter list)`,
      { model: targetName },
    );
  }
  appliedPolicies.add(targetName);
  return [...list];
}

function evaluateModelPolicy<TCtx>(
  schema: SemanticSchema<TCtx>,
  model: ModelIR,
  ctx: TCtx | undefined,
  appliedPolicies: Set<string>,
): FilterClause[] {
  return evaluateNamedPolicy(
    schema,
    model.name,
    Boolean(model.requirePolicy),
    ctx,
    appliedPolicies,
  );
}

function assertViewFiltersAllowed(
  clauses: readonly FilterClause[],
  allowedDims: ReadonlySet<string>,
  visibleDims: readonly string[],
  viewName: string,
): void {
  for (const clause of clauses) {
    if ("and" in clause) {
      assertViewFiltersAllowed(clause.and, allowedDims, visibleDims, viewName);
    } else if ("or" in clause) {
      assertViewFiltersAllowed(clause.or, allowedDims, visibleDims, viewName);
    } else if (!allowedDims.has(clause.field)) {
      throw new QueryError(
        `Filter field "${clause.field}" is not exposed by view "${viewName}"`,
        { view: viewName, field: clause.field },
        suggestIdentifiers(clause.field, visibleDims),
      );
    }
  }
}

function validateViewQueryAccess(
  ir: SchemaIR,
  baseModel: ModelIR,
  view: ViewIR,
  query: SemanticQuery,
): void {
  const allowedTimeDims = new Set(view.timeDimensions ?? []);
  const allowedDims = new Set([...(view.dimensions ?? []), ...allowedTimeDims]);
  const allowedMeasures = new Set(view.measures ?? []);

  const visibleTimeDims = (view.timeDimensions ?? []).filter(
    (d) => !isDimensionHidden(ir, baseModel, d),
  );
  const visibleDims = [...allowedDims].filter(
    (d) => !isDimensionHidden(ir, baseModel, d),
  );
  const visibleMeasures = (view.measures ?? []).filter(
    (m) => !isMeasureHidden(ir, baseModel, m),
  );

  for (const dim of query.dimensions ?? []) {
    if (!allowedDims.has(dim)) {
      throw new QueryError(
        `Dimension "${dim}" is not exposed by view "${view.name}"`,
        { view: view.name, dimension: dim },
        suggestIdentifiers(dim, visibleDims),
      );
    }
  }
  if (
    query.timeDimension !== undefined &&
    !allowedTimeDims.has(query.timeDimension)
  ) {
    throw new QueryError(
      `timeDimension "${query.timeDimension}" is not exposed by view "${view.name}"`,
      { view: view.name, timeDimension: query.timeDimension },
      suggestIdentifiers(query.timeDimension, visibleTimeDims),
    );
  }
  for (const measure of query.measures ?? []) {
    if (!allowedMeasures.has(measure)) {
      throw new QueryError(
        `Measure "${measure}" is not exposed by view "${view.name}"`,
        { view: view.name, measure },
        suggestIdentifiers(measure, visibleMeasures),
      );
    }
  }
  if (query.filters) {
    assertViewFiltersAllowed(query.filters, allowedDims, visibleDims, view.name);
  }
  const bucketedTimeAlias =
    query.timeDimension && query.timeGrain
      ? `${query.timeDimension}__${query.timeGrain}`
      : undefined;
  const visibleSortFields = [
    ...visibleDims,
    ...visibleMeasures,
    ...(bucketedTimeAlias ? [bucketedTimeAlias] : []),
  ];
  for (const s of query.sort ?? []) {
    if (
      !allowedDims.has(s.field) &&
      !allowedMeasures.has(s.field) &&
      s.field !== bucketedTimeAlias
    ) {
      throw new QueryError(
        `Sort field "${s.field}" is not exposed by view "${view.name}"`,
        { view: view.name, field: s.field },
        suggestIdentifiers(s.field, visibleSortFields),
      );
    }
  }
}

export function buildQueryPlan<TCtx>(
  schema: SemanticSchema<TCtx>,
  query: SemanticQuery,
  budgets: ResolvedBudgets,
  ctx?: TCtx,
  options: { readonly allowDisableDefaultFilters?: boolean } = {},
): QueryPlan {
  if (
    query.includeDefaultFilters === false &&
    options.allowDisableDefaultFilters === false
  ) {
    throw new PolicyError(
      `Disabling defaultFilters (includeDefaultFilters: false) is not permitted`,
      { model: query.model },
    );
  }

  let activeView: ViewIR | undefined;
  let resolvedBaseModel: ModelIR | undefined = schema.ir.models[query.model];
  if (!resolvedBaseModel) {
    activeView = schema.ir.views?.[query.model];
    if (activeView) {
      resolvedBaseModel = schema.ir.models[activeView.model];
    }
  }
  if (!resolvedBaseModel) {
    throw new QueryError(
      `Unknown model or view "${query.model}"`,
      { model: query.model },
      suggestIdentifiers(query.model, [
        ...Object.keys(schema.ir.models),
        ...Object.keys(schema.ir.views ?? {}),
      ]),
    );
  }
  const baseModel: ModelIR = resolvedBaseModel;
  if (activeView) {
    validateViewQueryAccess(schema.ir, baseModel, activeView, query);
  }

  const baseAlias = "m";
  const basePhysicalTable = resolvePhysicalTable(schema, baseModel);
  const includeDefaults = query.includeDefaultFilters !== false;

  const appliedPolicies = new Set<string>();
  const grainJoins = new Map<string, JoinNode>();
  const ctePlans = new Map<string, CtePlan>();
  const usedCteNames = new Set<string>();
  const usedCteNamesLower = new Set<string>([basePhysicalTable.toLowerCase()]);
  let joinCounter = 0;
  let maxDepth = 1;

  function bumpDepth(d: number): void {
    checkExprDepth(d, budgets);
    if (d > maxDepth) maxDepth = d;
  }

  const requestedDims = query.dimensions ?? [];
  const requestedMeasures = query.measures ?? [];
  const hasTimeDim = query.timeDimension !== undefined;
  const hasMeasures = requestedMeasures.length > 0;

  if (requestedDims.length === 0 && !hasTimeDim && !hasMeasures) {
    throw new QueryError(
      "Query must select at least one dimension, timeDimension, or measure",
    );
  }

  if (query.timeGrain !== undefined && !hasTimeDim) {
    throw new QueryError('Cannot specify "timeGrain" without "timeDimension"');
  }

  // Resolve a chain of grain-preserving relations (many_to_one / one_to_one)
  function ensureGrainJoinChain(
    relPath: readonly string[],
    allowOneToMany = false,
  ): { alias: string; model: ModelIR } {
    if (relPath.length > budgets.maxJoinHops) {
      throw new BudgetError(
        `Join path "${relPath.join(".")}" exceeds maxJoinHops (${budgets.maxJoinHops})`,
        { path: relPath.join("."), maxJoinHops: budgets.maxJoinHops },
      );
    }
    let currentAlias = baseAlias;
    let currentModel = baseModel;
    const prefix: string[] = [];

    for (const relName of relPath) {
      const rel = currentModel.relations?.[relName];
      if (!rel) {
        throw new QueryError(
          `Unknown relation "${relName}" on model "${currentModel.name}"`,
          { model: currentModel.name, relation: relName },
          suggestIdentifiers(relName, Object.keys(currentModel.relations ?? {})),
        );
      }
      if (rel.type === "one_to_many" && !allowOneToMany) {
        throw new FanOutError(
          `Cannot join dimension or filter across one_to_many relation "${currentModel.name}.${relName}" without fanning out "${baseModel.name}". Query from "${rel.target}" instead.`,
          { relation: `${currentModel.name}.${relName}`, target: rel.target },
        );
      }
      prefix.push(relName);
      const pathKey = prefix.join(".");
      const existing = grainJoins.get(pathKey);
      if (existing) {
        currentAlias = existing.alias;
        currentModel = existing.targetModel;
      } else {
        const targetModel = schema.ir.models[rel.target];
        if (!targetModel) {
          throw new QueryError(`Relation target "${rel.target}" not found`);
        }
        const alias = `j${joinCounter++}`;
        const physicalTable = resolvePhysicalTable(schema, targetModel);
        usedCteNamesLower.add(physicalTable.toLowerCase());
        grainJoins.set(pathKey, {
          pathKey,
          alias,
          parentAlias: currentAlias,
          relation: rel,
          targetModel,
          physicalTable,
        });
        currentAlias = alias;
        currentModel = targetModel;
      }
    }
    return { alias: currentAlias, model: currentModel };
  }

  // Resolve a dimension reference (local, projected via, or dotted path)
  function resolveDimensionRef(
    ref: string,
    opts: { allowRawBaseColumn?: boolean; allowHidden?: boolean } = {},
  ): {
    tableAlias: string;
    model: ModelIR;
    dimName: string;
    dim: DirectDimensionIR;
  } {
    const assertVisible = (targetModel: ModelIR, dimRef: string) => {
      if (
        !opts.allowHidden &&
        isDimensionHidden(schema.ir, targetModel, dimRef)
      ) {
        throw new PolicyError(
          `Dimension "${ref}" is hidden and cannot be queried`,
          { model: targetModel.name, dimension: ref },
        );
      }
    };

    // 1. Direct or projected local dimension on baseModel
    if (!ref.includes(".")) {
      const local = baseModel.dimensions[ref];
      if (local) {
        assertVisible(baseModel, ref);
        if (isDirectDimension(local)) {
          return {
            tableAlias: baseAlias,
            model: baseModel,
            dimName: ref,
            dim: local,
          };
        }
        const projected = resolveProjectedDimension(
          schema.ir,
          baseModel,
          local.via,
        );
        const joined = ensureGrainJoinChain(projected.relationPath, false);
        return {
          tableAlias: joined.alias,
          model: projected.targetModel,
          dimName: projected.targetDimName,
          dim: projected.dimension,
        };
      }
      if (opts.allowRawBaseColumn) {
        assertSafeIdentifier(ref, `policy column on "${baseModel.name}"`);
        return {
          tableAlias: baseAlias,
          model: baseModel,
          dimName: ref,
          dim: { column: ref, type: "string" },
        };
      }
      throw new QueryError(
        `Unknown dimension "${ref}" on model "${baseModel.name}"`,
        { model: baseModel.name, dimension: ref },
        suggestIdentifiers(ref, visibleDimensionNames(schema.ir, baseModel)),
      );
    }

    // 2. Dotted path: rel1.rel2.dim
    const parts = ref.split(".");
    const relPath = parts.slice(0, -1);
    const dimName = parts[parts.length - 1]!;
    const joined = ensureGrainJoinChain(relPath, false);
    const targetDim = joined.model.dimensions[dimName];
    if (!targetDim) {
      throw new QueryError(
        `Unknown dimension "${dimName}" on joined model "${joined.model.name}" (via "${ref}")`,
        { ref, model: joined.model.name, dimension: dimName },
        suggestIdentifiers(
          dimName,
          visibleDimensionNames(schema.ir, joined.model),
        ),
      );
    }
    assertVisible(joined.model, dimName);
    if (isDirectDimension(targetDim)) {
      return {
        tableAlias: joined.alias,
        model: joined.model,
        dimName,
        dim: targetDim,
      };
    }
    const nested = resolveProjectedDimension(
      schema.ir,
      joined.model,
      targetDim.via,
    );
    const fullJoined = ensureGrainJoinChain(
      [...relPath, ...nested.relationPath],
      false,
    );
    return {
      tableAlias: fullJoined.alias,
      model: nested.targetModel,
      dimName: nested.targetDimName,
      dim: nested.dimension,
    };
  }

  // Helper to resolve a local column on a specific model alias (used for measure filters & policies)
  function resolveLocalModelField(
    model: ModelIR,
    alias: string,
    field: string,
    allowRawColumn: boolean,
  ): ResolvedFieldExpr {
    const dim = model.dimensions[field];
    if (dim) {
      if (!isDirectDimension(dim)) {
        throw new QueryError(
          `Filter field "${field}" inside "${model.name}" cannot traverse projected relation "${dim.via}"`,
          { model: model.name, field, via: dim.via },
        );
      }
      return {
        sql: `${quoteIdent(alias)}.${quoteIdent(dim.column)}`,
        type: dim.type,
        depth: 1,
      };
    }
    if (allowRawColumn) {
      assertSafeIdentifier(field, `policy column on "${model.name}"`);
      return {
        sql: `${quoteIdent(alias)}.${quoteIdent(field)}`,
        depth: 1,
      };
    }
    throw new QueryError(
      `Unknown dimension "${field}" on model "${model.name}"`,
      { model: model.name, field },
      suggestIdentifiers(field, visibleDimensionNames(schema.ir, model)),
    );
  }

  // Fail-closed resolver for defaultFilters evaluated inside a joined model's ON or CTE WHERE scope
  function resolveJoinedDefaultFilterField(
    model: ModelIR,
    alias: string,
    field: string,
  ): ResolvedFieldExpr {
    if (field.includes(".")) {
      throw new PolicyError(
        `Cannot join model "${model.name}" because its defaultFilters reference related field "${field}"`,
        { model: model.name, field },
      );
    }
    const dim = model.dimensions[field];
    if (!dim) {
      throw new QueryError(
        `Unknown dimension "${field}" in defaultFilters of model "${model.name}"`,
        { model: model.name, field },
        suggestIdentifiers(field, visibleDimensionNames(schema.ir, model)),
      );
    }
    if (!isDirectDimension(dim)) {
      throw new PolicyError(
        `Cannot join model "${model.name}" because its defaultFilters reference projected dimension "${field}" (via "${dim.via}")`,
        { model: model.name, field, via: dim.via },
      );
    }
    return {
      sql: `${quoteIdent(alias)}.${quoteIdent(dim.column)}`,
      type: dim.type,
      depth: 1,
    };
  }

  // Compile a base measure SQL expression on a given table alias
  function compileBaseMeasureSql(
    model: ModelIR,
    alias: string,
    measure: BaseMeasureIR,
    paramsSink: SqlBinding[],
  ): { sql: string; depth: number } {
    const colSql = measure.column
      ? `${quoteIdent(alias)}.${quoteIdent(measure.column)}`
      : `${quoteIdent(alias)}.${quoteIdent(model.primaryKey)}`;

    let conditionSql: string | undefined;
    let condDepth = 0;

    if (measure.filters && measure.filters.length > 0) {
      const parts: string[] = [];
      for (const f of measure.filters) {
        const compiled = compileFilterClause(f, {
          budgets,
          params: paramsSink,
          resolveField: (fld) => resolveLocalModelField(model, alias, fld, false),
        });
        parts.push(compiled.sql);
        condDepth = Math.max(condDepth, compiled.exprDepth);
      }
      conditionSql = parts.join(" AND ");
      condDepth += parts.length;
    }

    switch (measure.type) {
      case "count": {
        if (conditionSql) {
          const expr = measure.column
            ? `COUNT(CASE WHEN ${conditionSql} THEN ${colSql} END)`
            : `COUNT(CASE WHEN ${conditionSql} THEN 1 END)`;
          return { sql: expr, depth: condDepth + 3 };
        }
        return {
          sql: measure.column ? `COUNT(${colSql})` : `COUNT(${quoteIdent(alias)}.${quoteIdent(model.primaryKey)})`,
          depth: 2,
        };
      }
      case "count_distinct": {
        if (conditionSql) {
          return {
            sql: `COUNT(DISTINCT CASE WHEN ${conditionSql} THEN ${colSql} END)`,
            depth: condDepth + 3,
          };
        }
        return { sql: `COUNT(DISTINCT ${colSql})`, depth: 2 };
      }
      case "sum":
      case "avg":
      case "min":
      case "max": {
        const fn = measure.type.toUpperCase();
        if (conditionSql) {
          return {
            sql: `${fn}(CASE WHEN ${conditionSql} THEN ${colSql} END)`,
            depth: condDepth + 3,
          };
        }
        return { sql: `${fn}(${colSql})`, depth: 2 };
      }
      default: {
        const exhaustive: never = measure.type;
        throw new QueryError(`Unsupported measure type "${String(exhaustive)}"`);
      }
    }
  }

  // Register a one_to_many CTE measure and return the outer-query aggregation SQL
  function planOneToManyMeasure(
    relPath: readonly string[],
    measureName: string,
  ): { sql: string; depth: number; unit?: string } {
    if (budgets.fanOutPolicy === "strict") {
      throw new FanOutError(
        `Fan-out policy "strict" forbids querying measure "${relPath.join(".")}.${measureName}" across a one_to_many relation`,
        { path: `${relPath.join(".")}.${measureName}` },
      );
    }
    if (relPath.length > budgets.maxJoinHops) {
      throw new BudgetError(
        `Join path "${relPath.join(".")}" exceeds maxJoinHops (${budgets.maxJoinHops})`,
      );
    }

    // Walk prefix (all hops before the final one_to_many must be grain-preserving)
    const parentPath = relPath.slice(0, -1);
    const parent =
      parentPath.length > 0
        ? ensureGrainJoinChain(parentPath, false)
        : { alias: baseAlias, model: baseModel };

    const lastRelName = relPath[relPath.length - 1]!;
    const rel = parent.model.relations?.[lastRelName];
    if (!rel) {
      throw new QueryError(
        `Unknown relation "${lastRelName}" on model "${parent.model.name}"`,
        { model: parent.model.name, relation: lastRelName },
        suggestIdentifiers(
          lastRelName,
          Object.keys(parent.model.relations ?? {}),
        ),
      );
    }
    const targetModel = schema.ir.models[rel.target];
    if (!targetModel) {
      throw new QueryError(`Unknown target model "${rel.target}"`);
    }

    const measure = targetModel.measures[measureName];
    if (!measure) {
      throw new QueryError(
        `Unknown measure "${measureName}" on model "${targetModel.name}"`,
        { model: targetModel.name, measure: measureName },
        suggestIdentifiers(
          measureName,
          visibleMeasureNames(schema.ir, targetModel),
        ),
      );
    }
    if (isMeasureHidden(schema.ir, targetModel, measureName)) {
      throw new PolicyError(
        `Measure "${relPath.join(".")}.${measureName}" is hidden and cannot be queried`,
        {
          model: targetModel.name,
          measure: `${relPath.join(".")}.${measureName}`,
        },
      );
    }

    const pathKey = relPath.join(".");
    let cte = ctePlans.get(pathKey);
    if (!cte) {
      const physicalTable = resolvePhysicalTable(schema, targetModel);
      usedCteNamesLower.add(physicalTable.toLowerCase());
      const candidate = `_cte_${pathKey.replace(/[^A-Za-z0-9_]/g, "_")}`;
      let cteName: string;
      if (
        candidate.length <= 64 &&
        !usedCteNamesLower.has(candidate.toLowerCase())
      ) {
        cteName = candidate;
        usedCteNames.add(cteName);
        usedCteNamesLower.add(cteName.toLowerCase());
      } else {
        // Allocate until both exact and case-insensitive SQLite identifier sets are free
        let attempt = 0;
        for (;;) {
          const next = allocateSafeIdent(
            candidate,
            attempt === 0 ? pathKey : `${pathKey}#${attempt}`,
            usedCteNames,
          );
          if (!usedCteNamesLower.has(next.toLowerCase())) {
            cteName = next;
            usedCteNamesLower.add(cteName.toLowerCase());
            break;
          }
          attempt++;
        }
      }
      cte = {
        pathKey,
        cteName,
        parentAlias: parent.alias,
        relation: rel,
        targetModel,
        physicalTable,
        items: new Map(),
      };
      ctePlans.set(pathKey, cte);
    }

    const resolveCteMeasure = (
      mName: string,
      mDef: MeasureIR,
    ): { sql: string; depth: number } => {
      if (mDef.type === "derived") {
        return compileDerivedExpression(
          mDef.expr,
          (ref) => {
            const sub = targetModel.measures[ref];
            if (!sub) {
              throw new QueryError(
                `Derived measure "${targetModel.name}.${mName}" references unknown measure "${ref}"`,
              );
            }
            return resolveCteMeasure(ref, sub);
          },
          budgets,
        );
      }
      if (mDef.type === "count_distinct") {
        throw new FanOutError(
          `Cannot pre-aggregate "count_distinct" measure "${targetModel.name}.${mName}" across one_to_many relation "${pathKey}" (distinct values may overlap across parent rows). Query "${targetModel.name}" directly instead.`,
          { measure: `${pathKey}.${mName}` },
        );
      }

      let item = cte.items.get(mName);
      if (!item) {
        const colIdx = cte.items.size;
        if (mDef.type === "avg") {
          item = {
            measureName: mName,
            measure: mDef,
            mode: "avg_pair",
            colAlias: `_m${colIdx}_sum`,
            cntAlias: `_m${colIdx}_cnt`,
          };
        } else {
          item = {
            measureName: mName,
            measure: mDef,
            mode: "single",
            colAlias: `_m${colIdx}`,
          };
        }
        cte.items.set(mName, item);
      }

      const cteRef = quoteIdent(cte.cteName);
      if (item.mode === "avg_pair") {
        const sRef = `${cteRef}.${quoteIdent(item.colAlias)}`;
        const cRef = `${cteRef}.${quoteIdent(item.cntAlias!)}`;
        return {
          sql: `(CAST(SUM(${sRef}) AS REAL) / NULLIF(SUM(${cRef}), 0))`,
          depth: 4,
        };
      }

      const refCol = `${cteRef}.${quoteIdent(item.colAlias)}`;
      switch (mDef.type) {
        case "count":
        case "sum":
          return { sql: `COALESCE(SUM(${refCol}), 0)`, depth: 3 };
        case "min":
          return { sql: `MIN(${refCol})`, depth: 2 };
        case "max":
          return { sql: `MAX(${refCol})`, depth: 2 };
        default: {
          throw new FanOutError(
            `Unsupported one_to_many aggregation "${mDef.type}" on "${pathKey}.${mName}"`,
          );
        }
      }
    };

    const compiled = resolveCteMeasure(measureName, measure);
    return {
      sql: compiled.sql,
      depth: compiled.depth,
      unit: measure.unit,
    };
  }

  // -------------------------------------------------------------------------
  // 1. Resolve SELECT columns (timeDimension, dimensions, measures)
  // -------------------------------------------------------------------------
  const selectExprs: { sql: string; alias: string }[] = [];
  const outputColumns: CompiledOutputColumn[] = [];
  const outputAliasMap = new Map<string, string>(); // ref/alias -> output alias
  const groupByPositions: number[] = [];
  const selectParams: SqlBinding[] = [];

  // 1a. Optional timeDimension
  if (hasTimeDim && query.timeDimension) {
    const resolved = resolveDimensionRef(query.timeDimension);
    if (resolved.dim.type !== "time") {
      throw new QueryError(
        `timeDimension "${query.timeDimension}" is of type "${resolved.dim.type}", expected "time"`,
      );
    }
    const colSql = `${quoteIdent(resolved.tableAlias)}.${quoteIdent(resolved.dim.column)}`;
    const grain: TimeGrain | undefined = query.timeGrain;
    if (grain && resolved.dim.grains && !resolved.dim.grains.includes(grain)) {
      throw new QueryError(
        `Time grain "${grain}" is not allowed for "${query.timeDimension}" (allowed: ${resolved.dim.grains.join(", ")})`,
      );
    }
    let exprSql = colSql;
    let exprDepth = 1;
    let alias = query.timeDimension;
    if (grain) {
      const bucket = compileTimeBucket(
        colSql,
        resolved.dim.storage ?? "iso8601",
        grain,
      );
      exprSql = bucket.sql;
      exprDepth = bucket.depth;
      alias = `${query.timeDimension}__${grain}`;
    }
    bumpDepth(exprDepth);
    selectExprs.push({ sql: exprSql, alias });
    outputColumns.push({
      alias,
      kind: "time_dimension",
      ref: query.timeDimension,
      valueType: "time",
      title: formatColumnTitle(alias, grain),
      ...(grain ? { grain } : {}),
      ...(resolved.dim.enumLabels
        ? { enumLabels: resolved.dim.enumLabels }
        : {}),
    });
    outputAliasMap.set(alias, alias);
    outputAliasMap.set(query.timeDimension, alias);
    groupByPositions.push(selectExprs.length);
  }

  // 1b. Dimensions
  const seenAliases = new Set(selectExprs.map((s) => s.alias));
  for (const dimRef of requestedDims) {
    if (seenAliases.has(dimRef)) {
      throw new QueryError(`Duplicate dimension "${dimRef}" in query`);
    }
    const resolved = resolveDimensionRef(dimRef);
    const colSql = `${quoteIdent(resolved.tableAlias)}.${quoteIdent(resolved.dim.column)}`;
    bumpDepth(1);
    selectExprs.push({ sql: colSql, alias: dimRef });
    outputColumns.push({
      alias: dimRef,
      kind: "dimension",
      ref: dimRef,
      valueType: resolved.dim.type,
      title: formatColumnTitle(dimRef),
      ...(resolved.dim.enumLabels
        ? { enumLabels: resolved.dim.enumLabels }
        : {}),
    });
    outputAliasMap.set(dimRef, dimRef);
    seenAliases.add(dimRef);
    groupByPositions.push(selectExprs.length);
  }

  // 1c. Measures (local, grain-preserving joined, or one_to_many CTE pre-aggregated)
  const compileModelMeasure = (
    model: ModelIR,
    alias: string,
    mName: string,
    enforceHidden = true,
  ): { sql: string; depth: number; unit?: string } => {
    const mDef = model.measures[mName];
    if (!mDef) {
      throw new QueryError(
        `Unknown measure "${mName}" on model "${model.name}"`,
        { model: model.name, measure: mName },
        suggestIdentifiers(mName, visibleMeasureNames(schema.ir, model)),
      );
    }
    if (enforceHidden && isMeasureHidden(schema.ir, model, mName)) {
      throw new PolicyError(
        `Measure "${mName}" on model "${model.name}" is hidden and cannot be queried`,
        { model: model.name, measure: mName },
      );
    }
    if (mDef.type === "derived") {
      const compiled = compileDerivedExpression(
        mDef.expr,
        (ref) => compileModelMeasure(model, alias, ref, enforceHidden),
        budgets,
      );
      return { sql: compiled.sql, depth: compiled.depth, unit: mDef.unit };
    }
    const compiled = compileBaseMeasureSql(model, alias, mDef, selectParams);
    return { sql: compiled.sql, depth: compiled.depth, unit: mDef.unit };
  };

  for (const measureRef of requestedMeasures) {
    if (seenAliases.has(measureRef)) {
      throw new QueryError(`Duplicate select field "${measureRef}" in query`);
    }
    if (!measureRef.includes(".")) {
      const compiled = compileModelMeasure(baseModel, baseAlias, measureRef);
      bumpDepth(compiled.depth);
      selectExprs.push({ sql: compiled.sql, alias: measureRef });
      outputColumns.push({
        alias: measureRef,
        kind: "measure",
        ref: measureRef,
        valueType: "number",
        title: formatColumnTitle(measureRef),
        ...(compiled.unit ? { unit: compiled.unit } : {}),
      });
      outputAliasMap.set(measureRef, measureRef);
      seenAliases.add(measureRef);
    } else {
      const parts = measureRef.split(".");
      const relPath = parts.slice(0, -1);
      const mName = parts[parts.length - 1]!;

      // Inspect relation path to see whether the final hop (or any hop) is one_to_many
      let cur = baseModel;
      let oneToManyIdx = -1;
      for (let i = 0; i < relPath.length; i++) {
        const rName = relPath[i]!;
        const r = cur.relations?.[rName];
        if (!r) {
          throw new QueryError(
            `Unknown relation "${rName}" on model "${cur.name}" (in measure "${measureRef}")`,
            { model: cur.name, relation: rName, measure: measureRef },
            suggestIdentifiers(rName, Object.keys(cur.relations ?? {})),
          );
        }
        if (r.type === "one_to_many") {
          if (oneToManyIdx !== -1 || i !== relPath.length - 1) {
            throw new FanOutError(
              `Multi-hop traversal past a one_to_many relation ("${measureRef}") is not supported in v1`,
            );
          }
          oneToManyIdx = i;
        }
        const next = schema.ir.models[r.target];
        if (!next) {
          throw new QueryError(`Unknown target model "${r.target}"`);
        }
        cur = next;
      }

      if (oneToManyIdx !== -1) {
        const compiled = planOneToManyMeasure(relPath, mName);
        bumpDepth(compiled.depth);
        selectExprs.push({ sql: compiled.sql, alias: measureRef });
        outputColumns.push({
          alias: measureRef,
          kind: "measure",
          ref: measureRef,
          valueType: "number",
          title: formatColumnTitle(measureRef),
          ...(compiled.unit ? { unit: compiled.unit } : {}),
        });
        outputAliasMap.set(measureRef, measureRef);
        seenAliases.add(measureRef);
      } else {
        const joined = ensureGrainJoinChain(relPath, false);
        const compiled = compileModelMeasure(joined.model, joined.alias, mName);
        bumpDepth(compiled.depth);
        selectExprs.push({ sql: compiled.sql, alias: measureRef });
        outputColumns.push({
          alias: measureRef,
          kind: "measure",
          ref: measureRef,
          valueType: "number",
          title: formatColumnTitle(measureRef),
          ...(compiled.unit ? { unit: compiled.unit } : {}),
        });
        outputAliasMap.set(measureRef, measureRef);
        seenAliases.add(measureRef);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 2. Compile WHERE filters (base RLS policy + defaultFilters + query filters)
  // -------------------------------------------------------------------------
  const whereClauses: string[] = [];
  const whereParams: SqlBinding[] = [];

  const basePolicyClauses = evaluateModelPolicy(
    schema,
    baseModel,
    ctx,
    appliedPolicies,
  );
  const viewPolicyClauses = activeView
    ? evaluateNamedPolicy(
        schema,
        activeView.name,
        Boolean(activeView.requirePolicy),
        ctx,
        appliedPolicies,
      )
    : [];
  for (const clause of [...basePolicyClauses, ...viewPolicyClauses]) {
    const compiled = compileFilterClause(clause, {
      budgets,
      params: whereParams,
      resolveField: (fld) => {
        const r = resolveDimensionRef(fld, {
          allowRawBaseColumn: true,
          allowHidden: true,
        });
        return {
          sql: `${quoteIdent(r.tableAlias)}.${quoteIdent(r.dim.column)}`,
          type: r.dim.type,
          depth: 1,
        };
      },
    });
    bumpDepth(compiled.exprDepth);
    whereClauses.push(compiled.sql);
  }

  // View pinned defaultFilters are ALWAYS applied even when includeDefaultFilters === false
  if (activeView?.defaultFilters) {
    for (const clause of activeView.defaultFilters) {
      const compiled = compileFilterClause(clause, {
        budgets,
        params: whereParams,
        resolveField: (fld) => {
          const r = resolveDimensionRef(fld, { allowHidden: true });
          return {
            sql: `${quoteIdent(r.tableAlias)}.${quoteIdent(r.dim.column)}`,
            type: r.dim.type,
            depth: 1,
          };
        },
      });
      bumpDepth(compiled.exprDepth);
      whereClauses.push(compiled.sql);
    }
  }

  if (includeDefaults && baseModel.defaultFilters) {
    for (const clause of baseModel.defaultFilters) {
      const compiled = compileFilterClause(clause, {
        budgets,
        params: whereParams,
        resolveField: (fld) => {
          const r = resolveDimensionRef(fld, { allowHidden: true });
          return {
            sql: `${quoteIdent(r.tableAlias)}.${quoteIdent(r.dim.column)}`,
            type: r.dim.type,
            depth: 1,
          };
        },
      });
      bumpDepth(compiled.exprDepth);
      whereClauses.push(compiled.sql);
    }
  }

  if (query.filters) {
    for (const clause of query.filters) {
      const compiled = compileFilterClause(clause, {
        budgets,
        params: whereParams,
        resolveField: (fld) => {
          const r = resolveDimensionRef(fld);
          return {
            sql: `${quoteIdent(r.tableAlias)}.${quoteIdent(r.dim.column)}`,
            type: r.dim.type,
            depth: 1,
          };
        },
      });
      bumpDepth(compiled.exprDepth);
      whereClauses.push(compiled.sql);
    }
  }

  // -------------------------------------------------------------------------
  // 2b. Resolve ORDER BY BEFORE compiling JOINs so unselected joined sort
  //     dimensions register their grainJoins, RLS policies, and table counts!
  // -------------------------------------------------------------------------
  const orderByClauses: string[] = [];
  if (query.sort) {
    for (const s of query.sort) {
      if (s.dir !== "asc" && s.dir !== "desc") {
        throw new QueryError(`Invalid sort direction "${String(s.dir)}"`);
      }
      const dirSql = s.dir.toUpperCase();
      const outputAlias = outputAliasMap.get(s.field);
      if (outputAlias) {
        orderByClauses.push(`${quoteAlias(outputAlias)} ${dirSql}`);
      } else if (!hasMeasures) {
        // Non-aggregated detail query may sort by any valid (and view-allowed) dimension
        const r = resolveDimensionRef(s.field);
        orderByClauses.push(
          `${quoteIdent(r.tableAlias)}.${quoteIdent(r.dim.column)} ${dirSql}`,
        );
      } else {
        throw new QueryError(
          `Sort field "${s.field}" must be present in the query's selected dimensions, timeDimension, or measures`,
          { field: s.field },
          suggestIdentifiers(s.field, [...outputAliasMap.keys()]),
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // 3. Compile CTEs for one_to_many pre-aggregations (with RLS inside CTEs!)
  // -------------------------------------------------------------------------
  const compiledCtes: { sql: string; params: SqlBinding[]; name: string }[] = [];
  for (const cte of ctePlans.values()) {
    const cteParams: SqlBinding[] = [];
    const tAlias = "c";
    const joinKeyCol = `${quoteIdent(tAlias)}.${quoteIdent(cte.relation.on[1])}`;
    const cteSelects: string[] = [`${joinKeyCol} AS "_jk"`];

    for (const item of cte.items.values()) {
      if (item.mode === "avg_pair") {
        const sumPart = compileBaseMeasureSql(
          cte.targetModel,
          tAlias,
          { ...item.measure, type: "sum" },
          cteParams,
        );
        const cntPart = compileBaseMeasureSql(
          cte.targetModel,
          tAlias,
          { ...item.measure, type: "count" },
          cteParams,
        );
        bumpDepth(Math.max(sumPart.depth, cntPart.depth));
        cteSelects.push(`${sumPart.sql} AS ${quoteIdent(item.colAlias)}`);
        cteSelects.push(`${cntPart.sql} AS ${quoteIdent(item.cntAlias!)}`);
      } else {
        const part = compileBaseMeasureSql(
          cte.targetModel,
          tAlias,
          item.measure,
          cteParams,
        );
        bumpDepth(part.depth);
        cteSelects.push(`${part.sql} AS ${quoteIdent(item.colAlias)}`);
      }
    }

    const cteWheres: string[] = [];
    const ctePolicies = evaluateModelPolicy(
      schema,
      cte.targetModel,
      ctx,
      appliedPolicies,
    );
    for (const clause of ctePolicies) {
      const compiled = compileFilterClause(clause, {
        budgets,
        params: cteParams,
        resolveField: (fld) =>
          resolveLocalModelField(cte.targetModel, tAlias, fld, true),
      });
      bumpDepth(compiled.exprDepth);
      cteWheres.push(compiled.sql);
    }
    if (includeDefaults && cte.targetModel.defaultFilters) {
      for (const clause of cte.targetModel.defaultFilters) {
        const compiled = compileFilterClause(clause, {
          budgets,
          params: cteParams,
          resolveField: (fld) =>
            resolveJoinedDefaultFilterField(cte.targetModel, tAlias, fld),
        });
        bumpDepth(compiled.exprDepth);
        cteWheres.push(compiled.sql);
      }
    }

    const whereSql =
      cteWheres.length > 0 ? ` WHERE ${cteWheres.join(" AND ")}` : "";
    const cteSql = `${quoteIdent(cte.cteName)} AS (SELECT ${cteSelects.join(", ")} FROM ${quoteTableIdent(cte.physicalTable)} AS ${quoteIdent(tAlias)}${whereSql} GROUP BY ${joinKeyCol})`;
    compiledCtes.push({ sql: cteSql, params: cteParams, name: cte.cteName });
  }

  // -------------------------------------------------------------------------
  // 4. Compile JOIN clauses (grain-preserving LEFT JOINs + CTE LEFT JOINs)
  // -------------------------------------------------------------------------
  const compiledJoins: { sql: string; params: SqlBinding[]; pathKey: string }[] = [];
  for (const j of grainJoins.values()) {
    const joinParams: SqlBinding[] = [];
    const onClauses = [
      `${quoteIdent(j.parentAlias)}.${quoteIdent(j.relation.on[0])} = ${quoteIdent(j.alias)}.${quoteIdent(j.relation.on[1])}`,
    ];
    const targetPolicies = evaluateModelPolicy(
      schema,
      j.targetModel,
      ctx,
      appliedPolicies,
    );
    for (const clause of targetPolicies) {
      const compiled = compileFilterClause(clause, {
        budgets,
        params: joinParams,
        resolveField: (fld) =>
          resolveLocalModelField(j.targetModel, j.alias, fld, true),
      });
      bumpDepth(compiled.exprDepth);
      onClauses.push(compiled.sql);
    }
    if (includeDefaults && j.targetModel.defaultFilters) {
      for (const clause of j.targetModel.defaultFilters) {
        const compiled = compileFilterClause(clause, {
          budgets,
          params: joinParams,
          resolveField: (fld) =>
            resolveJoinedDefaultFilterField(j.targetModel, j.alias, fld),
        });
        bumpDepth(compiled.exprDepth);
        onClauses.push(compiled.sql);
      }
    }
    compiledJoins.push({
      sql: `LEFT JOIN ${quoteTableIdent(j.physicalTable)} AS ${quoteIdent(j.alias)} ON ${onClauses.join(" AND ")}`,
      params: joinParams,
      pathKey: j.pathKey,
    });
  }

  for (const cte of ctePlans.values()) {
    compiledJoins.push({
      sql: `LEFT JOIN ${quoteIdent(cte.cteName)} ON ${quoteIdent(cte.parentAlias)}.${quoteIdent(cte.relation.on[0])} = ${quoteIdent(cte.cteName)}."_jk"`,
      params: [],
      pathKey: cte.pathKey,
    });
  }

  // -------------------------------------------------------------------------
  // 5. Validate LIMIT and OFFSET
  // -------------------------------------------------------------------------
  const effectiveMaxLimit =
    activeView?.maxLimit !== undefined
      ? Math.min(budgets.maxLimit, activeView.maxLimit)
      : budgets.maxLimit;
  const limit =
    query.limit ?? Math.min(budgets.defaultLimit, effectiveMaxLimit);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new QueryError(
      `Query limit must be a positive integer, got ${String(limit)}`,
    );
  }
  if (limit > effectiveMaxLimit) {
    throw new BudgetError(
      `Query limit (${limit}) exceeds maxLimit (${effectiveMaxLimit})`,
      { limit, maxLimit: effectiveMaxLimit },
    );
  }

  const offset = query.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new QueryError(
      `Query offset must be a non-negative integer, got ${String(offset)}`,
    );
  }

  const referencedModelsSet = new Set<string>([baseModel.name]);
  const referencedTablesSet = new Set<string>([basePhysicalTable]);
  for (const j of grainJoins.values()) {
    referencedModelsSet.add(j.targetModel.name);
    referencedTablesSet.add(j.physicalTable);
  }
  for (const cte of ctePlans.values()) {
    referencedModelsSet.add(cte.targetModel.name);
    referencedTablesSet.add(cte.physicalTable);
  }

  return {
    baseModel,
    ...(activeView ? { viewName: activeView.name } : {}),
    basePhysicalTable,
    ctes: compiledCtes,
    joins: compiledJoins,
    selectExprs,
    selectParams,
    whereClauses,
    whereParams,
    groupByPositions: hasMeasures ? groupByPositions : [],
    orderByClauses,
    limit,
    offset,
    maxExprDepth: maxDepth + whereClauses.length,
    appliedPolicies: [...appliedPolicies],
    referencedModels: [...referencedModelsSet],
    referencedTables: [...referencedTablesSet],
    tableScans: 1 + grainJoins.size + ctePlans.size,
    fanOutStrategy: compiledCtes.length > 0 ? "pre_aggregate" : "none",
    outputColumns,
  };
}
