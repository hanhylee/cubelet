import type { QueryExecutor, SqlBinding } from "../types.ts";

export interface D1ResultLike<T = unknown> {
  readonly results?: T[];
  readonly success?: boolean;
  readonly error?: string;
}

export interface D1PreparedStatementLike {
  bind(...values: SqlBinding[]): D1PreparedStatementLike;
  all<T = unknown>(): Promise<D1ResultLike<T>>;
}

export interface D1DatabaseLike {
  prepare(sql: string): D1PreparedStatementLike;
}

/**
 * Thin driver adapter for Cloudflare Workers D1 (`env.DB`).
 */
export function d1Driver(db: D1DatabaseLike): QueryExecutor {
  return {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: readonly SqlBinding[],
    ): Promise<TRow[]> {
      const stmt = db.prepare(sql);
      const bound = params.length > 0 ? stmt.bind(...params) : stmt;
      const result = await bound.all<TRow>();
      if (result.success === false) {
        throw new Error(result.error ?? "Cloudflare D1 query failed");
      }
      return result.results ?? [];
    },
  };
}
