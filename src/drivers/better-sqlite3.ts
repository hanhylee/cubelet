import type { QueryExecutor, SqlBinding } from "../types.ts";

export interface BetterSqlite3StatementLike {
  all(...params: SqlBinding[]): unknown[];
}

export interface BetterSqlite3DatabaseLike {
  prepare(sql: string): BetterSqlite3StatementLike;
}

/**
 * Thin driver adapter for Node `better-sqlite3`.
 */
export function betterSqlite3Driver(
  db: BetterSqlite3DatabaseLike,
): QueryExecutor {
  return {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: readonly SqlBinding[],
    ): Promise<TRow[]> {
      return db.prepare(sql).all(...params) as TRow[];
    },
  };
}
