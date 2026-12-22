import { SchemaError } from "../errors.js";

/**
 * Strict safe SQLite identifier format: ASCII letter or underscore followed by
 * letters, digits, or underscores, up to 64 characters.
 */
export const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export function assertSafeIdentifier(
  value: unknown,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || !SAFE_IDENT_RE.test(value)) {
    throw new SchemaError(
      `Invalid ${label} "${String(value)}": must match ${SAFE_IDENT_RE.source}`,
      { label, value },
    );
  }
}

export function quoteIdent(ident: string): string {
  assertSafeIdentifier(ident, "SQL identifier");
  return `"${ident}"`;
}

/**
 * Quotes an output alias (may contain dots like "customer.country" or double
 * underscores like "createdAt__week"). Rejects quotes, control chars, or empty strings.
 */
const SAFE_ALIAS_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;

export function quoteAlias(alias: string): string {
  if (!SAFE_ALIAS_RE.test(alias)) {
    throw new SchemaError(`Invalid output alias "${alias}"`, { alias });
  }
  return `"${alias}"`;
}
