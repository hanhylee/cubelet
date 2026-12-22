export type CubeletErrorCode =
  | "SCHEMA_INVALID"
  | "QUERY_INVALID"
  | "BUDGET_EXCEEDED"
  | "POLICY_DENIED"
  | "FAN_OUT_REJECTED"
  | "YAML_INVALID"
  | "DRIZZLE_INVALID";

export class CubeletError extends Error {
  readonly code: CubeletErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: CubeletErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "CubeletError";
    this.code = code;
    this.details = details;
  }
}

export class SchemaError extends CubeletError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super("SCHEMA_INVALID", message, details);
    this.name = "SchemaError";
  }
}

export class QueryError extends CubeletError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super("QUERY_INVALID", message, details);
    this.name = "QueryError";
  }
}

export class BudgetError extends CubeletError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super("BUDGET_EXCEEDED", message, details);
    this.name = "BudgetError";
  }
}

export class PolicyError extends CubeletError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super("POLICY_DENIED", message, details);
    this.name = "PolicyError";
  }
}

export class FanOutError extends CubeletError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super("FAN_OUT_REJECTED", message, details);
    this.name = "FanOutError";
  }
}
