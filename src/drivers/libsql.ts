import type { QueryExecutor, SqlBinding } from "../types.js";

export interface LibSqlResultSetLike {
  readonly columns: readonly string[];
  readonly rows: readonly (Record<string, unknown> | readonly unknown[])[];
}

export interface LibSqlClientLike {
  execute(stmt: {
    sql: string;
    args: SqlBinding[];
  }): Promise<LibSqlResultSetLike>;
}

/**
 * Thin driver adapter for `@libsql/client` (Turso / LibSQL).
 */
export function libsqlDriver(client: LibSqlClientLike): QueryExecutor {
  return {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: readonly SqlBinding[],
    ): Promise<TRow[]> {
      const res = await client.execute({ sql, args: [...params] });
      return res.rows.map((row) => {
        const out: Record<string, unknown> = {};
        if (Array.isArray(row)) {
          for (let i = 0; i < res.columns.length; i++) {
            out[res.columns[i]!] = row[i];
          }
        } else {
          for (const col of res.columns) {
            out[col] = (row as Record<string, unknown>)[col];
          }
        }
        return out as TRow;
      });
    },
  };
}
