import {
  DEFAULT_BUDGETS,
  FILTER_OPERATORS,
  TIME_GRAINS,
  type CompileBudgets,
  type SemanticSchema,
} from "../types.js";

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface ToMcpToolsOptions {
  /** Optional prefix for generated tool names (e.g. "metrics_" -> "metrics_query"). */
  readonly prefix?: string;
  readonly budgets?: CompileBudgets;
}

/**
 * Generates strict JSON Schema MCP tool definitions (`list_models`,
 * `describe_model`, `query_metrics`) dynamically bound to the schema's active models.
 */
export function toMcpTools<TCtx>(
  schema: SemanticSchema<TCtx>,
  options: ToMcpToolsOptions = {},
): readonly McpToolDefinition[] {
  const prefix = options.prefix ?? "";
  const targetNames = [
    ...Object.keys(schema.ir.models),
    ...Object.keys(schema.ir.views ?? {}),
  ];
  const maxLimit = options.budgets?.maxLimit ?? DEFAULT_BUDGETS.maxLimit;
  const defaultLimit =
    options.budgets?.defaultLimit ?? DEFAULT_BUDGETS.defaultLimit;

  const filterPredicateSchema = {
    type: "object",
    additionalProperties: false,
    required: ["field", "op"],
    properties: {
      field: {
        type: "string",
        description:
          'Dimension name or dotted relation path (e.g. "status" or "customer.country").',
      },
      op: {
        type: "string",
        enum: [...FILTER_OPERATORS],
      },
      value: {
        description:
          "Scalar value, [min, max] tuple for between, or array of scalars for in/not_in. Omit for is_null/is_not_null.",
      },
    },
  };

  const filterClauseSchema = {
    oneOf: [
      filterPredicateSchema,
      {
        type: "object",
        additionalProperties: false,
        required: ["and"],
        properties: {
          and: { type: "array", minItems: 1, items: filterPredicateSchema },
        },
      },
      {
        type: "object",
        additionalProperties: false,
        required: ["or"],
        properties: {
          or: { type: "array", minItems: 1, items: filterPredicateSchema },
        },
      },
    ],
  };

  return [
    {
      name: `${prefix}list_models`,
      description:
        "List available semantic models and curated views, descriptions, grains, relations, and measure/dimension counts.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
    },
    {
      name: `${prefix}describe_model`,
      description:
        "Inspect one semantic model's dimensions, allowed enums, time grains, measures (with units), and relations before querying.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["model"],
        properties: {
          model: {
            type: "string",
            enum: targetNames,
            description: "Logical semantic model or curated view name.",
          },
        },
      },
    },
    {
      name: `${prefix}query_metrics`,
      description:
        "Run a safe, parameterized analytical query against a semantic model. Compiles to read-only SQLite SQL with automatic fan-out protection.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["model"],
        properties: {
          model: {
            type: "string",
            enum: targetNames,
          },
          dimensions: {
            type: "array",
            items: { type: "string" },
            description:
              'Grouping dimensions (e.g. ["status", "customer.tier"]).',
          },
          measures: {
            type: "array",
            items: { type: "string" },
            description:
              'Aggregated measures (e.g. ["revenue", "orderCount", "items.unitsSold"]).',
          },
          timeDimension: {
            type: "string",
            description: "Time dimension to bucket or group by.",
          },
          timeGrain: {
            type: "string",
            enum: [...TIME_GRAINS],
            description: "Time bucket granularity (requires timeDimension).",
          },
          filters: {
            type: "array",
            items: filterClauseSchema,
          },
          sort: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["field", "dir"],
              properties: {
                field: { type: "string" },
                dir: { type: "string", enum: ["asc", "desc"] },
              },
            },
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: maxLimit,
            default: defaultLimit,
          },
          offset: {
            type: "integer",
            minimum: 0,
            default: 0,
          },
        },
      },
    },
  ];
}
