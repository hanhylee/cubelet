import type { QueryExecutor, SqlBinding } from "../types.ts";

export interface BunSqliteStatementLike {
  all(...params: SqlBinding[]): unknown[];
}

export interface BunSqliteDatabaseLike {
  query(sql: string): BunSqliteStatementLike;
}

/**
 * Thin driver adapter for `bun:sqlite` (`new Database(...)`).
 */
export function bunSqliteDriver(db: BunSqliteDatabaseLike): QueryExecutor {
  return {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: readonly SqlBinding[],
    ): Promise<TRow[]> {
      return db.query(sql).all(...params) as TRow[];
    },
  };
}
