export type CubeletErrorCode =
  | "SCHEMA_INVALID"
  | "QUERY_INVALID"
  | "BUDGET_EXCEEDED"
  | "POLICY_DENIED"
  | "FAN_OUT_REJECTED"
  | "YAML_INVALID"
  | "DRIZZLE_INVALID";

function normalizeSuggestions(
  didYouMean?: readonly string[],
  details?: Readonly<Record<string, unknown>>,
): readonly string[] | undefined {
  const source =
    didYouMean ??
    (Array.isArray(details?.didYouMean)
      ? (details.didYouMean as readonly unknown[])
      : undefined);
  if (!source) return undefined;
  const cleaned = source.filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  return cleaned.length > 0 ? Object.freeze([...new Set(cleaned)]) : undefined;
}

export class CubeletError extends Error {
  readonly code: CubeletErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly didYouMean?: readonly string[];

  constructor(
    code: CubeletErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
    didYouMean?: readonly string[],
  ) {
    super(message);
    this.name = "CubeletError";
    this.code = code;
    const normalized = normalizeSuggestions(didYouMean, details);
    this.didYouMean = normalized;
    this.details = normalized
      ? Object.freeze({ ...(details ?? {}), didYouMean: normalized })
      : details;
  }
}

export class SchemaError extends CubeletError {
  constructor(
    message: string,
    details?: Readonly<Record<string, unknown>>,
    didYouMean?: readonly string[],
  ) {
    super("SCHEMA_INVALID", message, details, didYouMean);
    this.name = "SchemaError";
  }
}

export class QueryError extends CubeletError {
  constructor(
    message: string,
    details?: Readonly<Record<string, unknown>>,
    didYouMean?: readonly string[],
  ) {
    super("QUERY_INVALID", message, details, didYouMean);
    this.name = "QueryError";
  }
}

export class BudgetError extends CubeletError {
  constructor(
    message: string,
    details?: Readonly<Record<string, unknown>>,
    didYouMean?: readonly string[],
  ) {
    super("BUDGET_EXCEEDED", message, details, didYouMean);
    this.name = "BudgetError";
  }
}

export class PolicyError extends CubeletError {
  constructor(
    message: string,
    details?: Readonly<Record<string, unknown>>,
    didYouMean?: readonly string[],
  ) {
    super("POLICY_DENIED", message, details, didYouMean);
    this.name = "PolicyError";
  }
}

export class FanOutError extends CubeletError {
  constructor(
    message: string,
    details?: Readonly<Record<string, unknown>>,
    didYouMean?: readonly string[],
  ) {
    super("FAN_OUT_REJECTED", message, details, didYouMean);
    this.name = "FanOutError";
  }
}
