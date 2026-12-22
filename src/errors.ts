export type SemqliteErrorCode =
  | "SCHEMA_INVALID"
  | "QUERY_INVALID"
  | "BUDGET_EXCEEDED"
  | "POLICY_DENIED"
  | "FAN_OUT_REJECTED"
  | "YAML_INVALID"
  | "DRIZZLE_INVALID";

export class SemqliteError extends Error {
  readonly code: SemqliteErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: SemqliteErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "SemqliteError";
    this.code = code;
    this.details = details;
  }
}

export class SchemaError extends SemqliteError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super("SCHEMA_INVALID", message, details);
    this.name = "SchemaError";
  }
}

export class QueryError extends SemqliteError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super("QUERY_INVALID", message, details);
    this.name = "QueryError";
  }
}

export class BudgetError extends SemqliteError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super("BUDGET_EXCEEDED", message, details);
    this.name = "BudgetError";
  }
}

export class PolicyError extends SemqliteError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super("POLICY_DENIED", message, details);
    this.name = "PolicyError";
  }
}

export class FanOutError extends SemqliteError {
  constructor(message: string, details?: Readonly<Record<string, unknown>>) {
    super("FAN_OUT_REJECTED", message, details);
    this.name = "FanOutError";
  }
}
