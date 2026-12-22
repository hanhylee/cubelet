import {
  describeCatalog,
  describeModel,
  listModelSummaries,
  type CatalogModel,
  type CatalogSnapshot,
  type CatalogSummaryItem,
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
  CompileBudgets,
  CompiledQuery,
  CompiledQueryMeta,
  QueryExecutor,
  SemanticQuery,
  SemanticSchema,
  SqlBinding,
} from "../types.js";

export interface CreateEngineOptions<TCtx = Record<string, unknown>> {
  readonly schema: SemanticSchema<TCtx>;
  readonly executor?: QueryExecutor;
  readonly budgets?: CompileBudgets;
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
  describe(options?: DescribeCatalogOptions): CatalogSnapshot;
  describeModel(modelName: string): CatalogModel;
  listModels(): readonly CatalogSummaryItem[];
  toMcpTools(options?: ToMcpToolsOptions): readonly McpToolDefinition[];
  handleMcpToolCall(
    toolName: string,
    args: Record<string, unknown>,
    options?: CompileOptions<TCtx> & { readonly prefix?: string },
  ): Promise<unknown>;
}

/**
 * High-level runtime facade combining a validated SemanticSchema, optional
 * SQLite QueryExecutor, default D1/SQLite budgets, and MCP tool dispatch.
 */
export function createEngine<TCtx = Record<string, unknown>>(
  config: CreateEngineOptions<TCtx>,
): SemanticEngine<TCtx> {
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

  return {
    schema: config.schema,
    compile,
    explain: compile,
    query: execute,
    describe: (opts) => describeCatalog(config.schema, opts),
    describeModel: (name) => describeModel(config.schema, name),
    listModels: () => listModelSummaries(config.schema),
    toMcpTools: (opts) =>
      toMcpTools(config.schema, {
        prefix: opts?.prefix,
        budgets: mergeBudgets(opts?.budgets),
      }),
    async handleMcpToolCall(toolName, args, options) {
      const prefix = options?.prefix ?? "";
      if (toolName === `${prefix}list_models`) {
        return { models: listModelSummaries(config.schema) };
      }
      if (toolName === `${prefix}describe_model`) {
        const modelName = args.model;
        if (typeof modelName !== "string") {
          throw new QueryError('describe_model requires string argument "model"');
        }
        return describeModel(config.schema, modelName);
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
