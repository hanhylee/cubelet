import {
  describeCatalog,
  describeModel,
  describeView,
  listModelSummaries,
  listViewSummaries,
  type CatalogModel,
  type CatalogSnapshot,
  type CatalogSummaryItem,
  type CatalogView,
  type CatalogViewSummaryItem,
  type DescribeCatalogOptions,
} from "../catalog/describe.js";
import {
  toMcpTools,
  type McpToolDefinition,
  type ToMcpToolsOptions,
} from "../catalog/mcp.js";
import { compileQuery, type CompileOptions } from "../compiler/compile.js";
import { QueryError } from "../errors.js";
import type {
  CacheAdapter,
  CompileBudgets,
  CompiledQuery,
  CompiledQueryMeta,
  QueryExecutor,
  ResultSet,
  SemanticQuery,
  SemanticSchema,
  SqlBinding,
  SqlPrimitive,
} from "../types.js";
import { buildResultSet, computeQueryCacheKey } from "./result-set.js";

export interface CreateEngineOptions<TCtx = Record<string, unknown>> {
  readonly schema: SemanticSchema<TCtx>;
  readonly executor?: QueryExecutor;
  readonly budgets?: CompileBudgets;
  readonly cache?: CacheAdapter;
  readonly defaultCacheTtlSeconds?: number;
  readonly cacheNamespace?: string;
}

export interface LoadOptions<TCtx = Record<string, unknown>>
  extends CompileOptions<TCtx> {
  readonly cacheTtlSeconds?: number;
  readonly bypassCache?: boolean;
}

export interface QueryResult<
  TRow extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly rows: readonly TRow[];
  readonly sql: string;
  readonly params: readonly SqlBinding[];
  readonly meta: CompiledQueryMeta;
}

export interface SemanticEngine<TCtx = Record<string, unknown>> {
  readonly schema: SemanticSchema<TCtx>;
  compile(query: SemanticQuery, options?: CompileOptions<TCtx>): CompiledQuery;
  explain(query: SemanticQuery, options?: CompileOptions<TCtx>): CompiledQuery;
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    query: SemanticQuery,
    options?: CompileOptions<TCtx>,
  ): Promise<QueryResult<TRow>>;
  load<TRow extends Record<string, SqlPrimitive> = Record<string, SqlPrimitive>>(
    query: SemanticQuery,
    options?: LoadOptions<TCtx>,
  ): Promise<ResultSet<TRow>>;
  describe(options?: DescribeCatalogOptions): CatalogSnapshot;
  meta(options?: DescribeCatalogOptions): CatalogSnapshot;
  describeModel(modelName: string): CatalogModel;
  describeView(viewName: string): CatalogView;
  listModels(): readonly CatalogSummaryItem[];
  listViews(): readonly CatalogViewSummaryItem[];
  toMcpTools(options?: ToMcpToolsOptions): readonly McpToolDefinition[];
  handleMcpToolCall(
    toolName: string,
    args: Record<string, unknown>,
    options?: CompileOptions<TCtx> & { readonly prefix?: string },
  ): Promise<unknown>;
}

/**
 * High-level runtime facade combining a validated SemanticSchema, optional
 * SQLite QueryExecutor, optional tenant-isolated CacheAdapter, default
 * D1/SQLite budgets, public-safe ResultSet loading, and MCP tool dispatch.
 */
export function createEngine<TCtx = Record<string, unknown>>(
  config: CreateEngineOptions<TCtx>,
): SemanticEngine<TCtx> {
  const defaultTtl = config.defaultCacheTtlSeconds ?? 0;
  const cacheNamespace = config.cacheNamespace ?? "";

  const mergeBudgets = (
    override?: CompileBudgets,
  ): CompileBudgets | undefined => {
    if (!config.budgets && !override) return undefined;
    return { ...config.budgets, ...override };
  };

  const compile = (
    q: SemanticQuery,
    options?: CompileOptions<TCtx>,
  ): CompiledQuery =>
    compileQuery(config.schema, q, {
      context: options?.context,
      budgets: mergeBudgets(options?.budgets),
    });

  const execute = async <
    TRow extends Record<string, unknown> = Record<string, unknown>,
  >(
    q: SemanticQuery,
    options?: CompileOptions<TCtx>,
  ): Promise<QueryResult<TRow>> => {
    if (!config.executor) {
      throw new QueryError(
        "Cannot execute query: no QueryExecutor driver configured on this engine. Pass `executor` to createEngine() or use compile().",
      );
    }
    const compiled = compile(q, options);
    const rows = await config.executor.query<TRow>(
      compiled.sql,
      compiled.params,
    );
    return {
      rows,
      sql: compiled.sql,
      params: compiled.params,
      meta: compiled.meta,
    };
  };

  const load = async <
    TRow extends Record<string, SqlPrimitive> = Record<string, SqlPrimitive>,
  >(
    q: SemanticQuery,
    options?: LoadOptions<TCtx>,
  ): Promise<ResultSet<TRow>> => {
    if (!config.executor) {
      throw new QueryError(
        "Cannot load query: no QueryExecutor driver configured on this engine. Pass `executor` to createEngine() or use compile().",
      );
    }
    // Compile FIRST so RLS policies, view allowlists, pinned view filters, and
    // budgets are always enforced before any cache lookup or execution.
    const compiled = compile(q, options);
    const ttlSeconds = options?.cacheTtlSeconds ?? defaultTtl;
    const useCache =
      config.cache !== undefined && ttlSeconds > 0 && !options?.bypassCache;

    let cacheKey: string | undefined;
    if (useCache && config.cache) {
      cacheKey = await computeQueryCacheKey(compiled, cacheNamespace);
      const hit = await config.cache.get(cacheKey);
      if (hit && hit.expiresAt > Date.now()) {
        return {
          ...(hit.result as ResultSet<TRow>),
          meta: {
            ...hit.result.meta,
            cached: true,
          },
        };
      }
    }

    const rawRows = await config.executor.query<Record<string, unknown>>(
      compiled.sql,
      compiled.params,
    );
    const now = Date.now();
    const result = buildResultSet<TRow>(compiled, rawRows, {
      cached: false,
      lastRefreshTime: new Date(now).toISOString(),
    });

    if (config.cache && ttlSeconds > 0) {
      const key =
        cacheKey ?? (await computeQueryCacheKey(compiled, cacheNamespace));
      await config.cache.set(
        key,
        {
          result,
          storedAt: now,
          expiresAt: now + ttlSeconds * 1000,
        },
        ttlSeconds,
      );
    }

    return result;
  };

  const describeFn = (opts?: DescribeCatalogOptions) =>
    describeCatalog(config.schema, opts);

  return {
    schema: config.schema,
    compile,
    explain: compile,
    query: execute,
    load,
    describe: describeFn,
    meta: describeFn,
    describeModel: (name) => describeModel(config.schema, name),
    describeView: (name) => describeView(config.schema, name),
    listModels: () => listModelSummaries(config.schema),
    listViews: () => listViewSummaries(config.schema),
    toMcpTools: (opts) =>
      toMcpTools(config.schema, {
        prefix: opts?.prefix,
        budgets: mergeBudgets(opts?.budgets),
      }),
    async handleMcpToolCall(toolName, args, options) {
      const prefix = options?.prefix ?? "";
      if (toolName === `${prefix}list_models`) {
        return {
          models: listModelSummaries(config.schema),
          views: listViewSummaries(config.schema),
        };
      }
      if (toolName === `${prefix}describe_model`) {
        const targetName = args.model;
        if (typeof targetName !== "string") {
          throw new QueryError(
            'describe_model requires string argument "model"',
          );
        }
        if (config.schema.ir.models[targetName]) {
          return describeModel(config.schema, targetName);
        }
        if (config.schema.ir.views?.[targetName]) {
          return describeView(config.schema, targetName);
        }
        throw new QueryError(`Unknown model or view "${targetName}"`);
      }
      if (toolName === `${prefix}query_metrics`) {
        const result = await execute(args as unknown as SemanticQuery, options);
        return {
          rows: result.rows,
          meta: result.meta,
        };
      }
      throw new QueryError(`Unknown MCP tool "${toolName}"`);
    },
  };
}
