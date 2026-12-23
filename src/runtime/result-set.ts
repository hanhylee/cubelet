import { QueryError } from "../errors.js";
import type {
  CacheAdapter,
  CacheEntry,
  CompiledOutputColumn,
  CompiledQuery,
  ResultColumnAnnotation,
  ResultSet,
  SqlPrimitive,
} from "../types.js";
import { canonicalJson, sha256Hex } from "../utils/hash.js";

function toScalar(
  value: unknown,
  col: CompiledOutputColumn,
): SqlPrimitive {
  if (value === undefined || value === null) return null;
  if (col.valueType === "boolean") {
    if (typeof value === "boolean") return value;
    if (value === 0 || value === 1) return value === 1;
    throw new QueryError(
      `Invalid boolean value for output column "${col.alias}"`,
      { alias: col.alias, value },
    );
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new QueryError(
        `Non-finite numeric value for output column "${col.alias}"`,
        { alias: col.alias },
      );
    }
    return value;
  }
  throw new QueryError(
    `Unsupported non-scalar value type "${typeof value}" for output column "${col.alias}"`,
    { alias: col.alias },
  );
}

/**
 * Validates and normalizes raw SQLite executor rows into strict finite
 * SqlPrimitive records, decoding SQLite 0/1 boolean columns while preserving
 * LEFT JOIN nulls and normalizing missing keys to null.
 */
export function decodeResultRows<
  TRow extends Record<string, SqlPrimitive> = Record<string, SqlPrimitive>,
>(
  rawRows: readonly Record<string, unknown>[],
  outputColumns: readonly CompiledOutputColumn[],
): TRow[] {
  const out: TRow[] = [];
  for (let i = 0; i < rawRows.length; i++) {
    const raw = rawRows[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new QueryError(`Result row at index ${i} must be an object`);
    }
    const decoded: Record<string, SqlPrimitive> = {};
    for (const col of outputColumns) {
      decoded[col.alias] = toScalar(raw[col.alias], col);
    }
    out.push(decoded as TRow);
  }
  return out;
}

export interface BuildResultSetOptions {
  readonly cached?: boolean;
  readonly lastRefreshTime?: string;
}

/**
 * Builds a public-safe, self-describing Cube-style ResultSet from any
 * CompiledQuery and raw SQLite rows (never exposing SQL or bind params).
 */
export function buildResultSet<
  TRow extends Record<string, SqlPrimitive> = Record<string, SqlPrimitive>,
>(
  compiled: CompiledQuery,
  rawRows: readonly Record<string, unknown>[],
  options: BuildResultSetOptions = {},
): ResultSet<TRow> {
  const data = decodeResultRows<TRow>(rawRows, compiled.meta.outputColumns);
  const columns: ResultColumnAnnotation[] = [];
  const annotation: Record<string, ResultColumnAnnotation> = {};

  for (const col of compiled.meta.outputColumns) {
    const entry: ResultColumnAnnotation = {
      alias: col.alias,
      kind: col.kind,
      ref: col.ref,
      type: col.valueType,
      title: col.title,
      ...(col.unit !== undefined ? { unit: col.unit } : {}),
      ...(col.grain !== undefined ? { grain: col.grain } : {}),
      ...(col.enumLabels !== undefined ? { enumLabels: col.enumLabels } : {}),
    };
    columns.push(entry);
    annotation[col.alias] = entry;
  }

  return {
    data,
    annotation,
    columns,
    meta: {
      model: compiled.meta.model,
      ...(compiled.meta.view ? { view: compiled.meta.view } : {}),
      rowCount: data.length,
      limit: compiled.meta.limit,
      offset: compiled.meta.offset,
      hitLimit: data.length >= compiled.meta.limit,
      cached: options.cached ?? false,
      lastRefreshTime: options.lastRefreshTime ?? new Date().toISOString(),
      fanOutStrategy: compiled.meta.fanOutStrategy,
      referencedModels: compiled.meta.referencedModels,
    },
  };
}

/**
 * Computes a deterministic, tenant-isolated SHA-256 cache key over the
 * compiled SQL, bind parameters (including injected RLS policy values and
 * pinned view filters), target model/view, and output columns.
 */
export async function computeQueryCacheKey(
  compiled: CompiledQuery,
  namespace = "",
): Promise<string> {
  const payload = canonicalJson({
    namespace,
    model: compiled.meta.model,
    view: compiled.meta.view ?? null,
    sql: compiled.sql,
    params: compiled.params,
    outputColumns: compiled.meta.outputColumns,
  });
  return sha256Hex(payload);
}

export interface MemoryCacheOptions {
  readonly maxEntries?: number;
}

/**
 * Bounded LRU in-memory CacheAdapter for zero-setup caching in single-instance
 * services, edge workers, and tests.
 */
export function createMemoryCache(
  options: MemoryCacheOptions = {},
): CacheAdapter {
  const maxEntries = Math.max(1, options.maxEntries ?? 256);
  const store = new Map<string, CacheEntry>();

  return {
    get(key: string): CacheEntry | null {
      const entry = store.get(key);
      if (!entry) return null;
      if (entry.expiresAt <= Date.now()) {
        store.delete(key);
        return null;
      }
      // Refresh LRU recency
      store.delete(key);
      store.set(key, entry);
      return entry;
    },
    set(key: string, entry: CacheEntry, ttlSeconds: number): void {
      if (ttlSeconds <= 0) return;
      if (store.has(key)) {
        store.delete(key);
      } else if (store.size >= maxEntries) {
        const oldest = store.keys().next().value;
        if (oldest !== undefined) store.delete(oldest);
      }
      store.set(key, entry);
    },
  };
}
