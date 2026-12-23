import { SchemaError } from "../errors.js";
import type { TimeGrain } from "../types.js";

/**
 * Strict safe SQLite column/dimension/measure/relation identifier format:
 * ASCII letter or underscore followed by letters, digits, or underscores, up to 64 characters.
 */
export const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/**
 * Safe logical model, view, and SQLite table name format:
 * allows hyphens (e.g. "order-items") safely quoted via double quotes in SQLite.
 */
export const SAFE_MODEL_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/;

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

export function assertSafeModelName(
  value: unknown,
  label: string,
): asserts value is string {
  if (typeof value !== "string" || !SAFE_MODEL_NAME_RE.test(value)) {
    throw new SchemaError(
      `Invalid ${label} "${String(value)}": must match ${SAFE_MODEL_NAME_RE.source}`,
      { label, value },
    );
  }
}

export function quoteIdent(ident: string): string {
  assertSafeIdentifier(ident, "SQL identifier");
  return `"${ident}"`;
}

export function quoteTableIdent(ident: string): string {
  assertSafeModelName(ident, "SQL table identifier");
  return `"${ident}"`;
}

/**
 * Quotes an output alias (may contain dots like "customer.country", hyphens,
 * or double underscores like "createdAt__week"). Rejects quotes or control chars.
 */
const SAFE_ALIAS_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;

export function quoteAlias(alias: string): string {
  if (!SAFE_ALIAS_RE.test(alias)) {
    throw new SchemaError(`Invalid output alias "${alias}"`, { alias });
  }
  return `"${alias}"`;
}

function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

const MAX_ALLOCATED_IDENT_LENGTH = 63;

/**
 * Deterministically allocates a collision-free identifier matching SAFE_IDENT_RE
 * (length <= 63) while preserving ASCII case for clean camelCase overrides.
 */
export function allocateSafeIdent(
  rawBase: string,
  salt: string,
  used: Set<string>,
): string {
  const sanitized =
    rawBase
      .replace(/[^A-Za-z0-9_]/g, "_")
      .replace(/^[^A-Za-z_]/, "m_") || "m";

  if (
    sanitized.length <= MAX_ALLOCATED_IDENT_LENGTH &&
    SAFE_IDENT_RE.test(sanitized) &&
    !used.has(sanitized)
  ) {
    used.add(sanitized);
    return sanitized;
  }

  const hash = fnv1a32Hex(salt);
  for (let attempt = 0; ; attempt++) {
    const suffix = attempt === 0 ? `_${hash}` : `_${hash}_${attempt}`;
    const prefixMax = Math.max(1, MAX_ALLOCATED_IDENT_LENGTH - suffix.length);
    const candidate = `${sanitized.slice(0, prefixMax)}${suffix}`;
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
}

function humanizeSegment(seg: string): string {
  return seg
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

/**
 * Deterministically derives a clean display title from an output alias and
 * optional time grain (e.g. "orders.sum_amount" -> "Orders Sum Amount",
 * "createdAt__week" -> "Created At (week)").
 */
export function formatColumnTitle(alias: string, grain?: TimeGrain): string {
  let base = alias;
  if (grain && base.endsWith(`__${grain}`)) {
    base = base.slice(0, -(grain.length + 2));
  }
  const formatted = base
    .split(".")
    .map(humanizeSegment)
    .filter(Boolean)
    .join(" ");
  const title = formatted || alias;
  return grain ? `${title} (${grain})` : title;
}
