import { QueryError } from "../errors.js";
import type { TimeGrain, TimeStorage } from "../types.js";

/**
 * Compiles a SQLite expression that truncates a timestamp column to the requested
 * time grain without relying on any SQLite extensions.
 *
 * Returns both the SQL expression and its estimated SQLite expression depth.
 */
export function compileTimeBucket(
  columnExpr: string,
  storage: TimeStorage,
  grain: TimeGrain,
): { sql: string; depth: number } {
  const normalized = normalizeTimestampExpr(columnExpr, storage);

  switch (grain) {
    case "hour":
      return {
        sql: `strftime('%Y-%m-%dT%H:00:00Z', ${normalized.sql})`,
        depth: normalized.depth + 2,
      };
    case "day":
      return {
        sql: `strftime('%Y-%m-%d', ${normalized.sql})`,
        depth: normalized.depth + 2,
      };
    case "week":
      // ISO week start (Monday): advance to upcoming Sunday ('weekday 0'), then back 6 days.
      return {
        sql: `date(${normalized.sql}, 'weekday 0', '-6 days')`,
        depth: normalized.depth + 2,
      };
    case "month":
      return {
        sql: `strftime('%Y-%m-01', ${normalized.sql})`,
        depth: normalized.depth + 2,
      };
    case "quarter":
      return {
        sql: `strftime('%Y', ${normalized.sql}) || '-Q' || ((CAST(strftime('%m', ${normalized.sql}) AS INTEGER) + 2) / 3)`,
        depth: normalized.depth + 6,
      };
    case "year":
      return {
        sql: `strftime('%Y', ${normalized.sql})`,
        depth: normalized.depth + 2,
      };
    default: {
      const exhaustive: never = grain;
      throw new QueryError(`Unsupported time grain "${String(exhaustive)}"`);
    }
  }
}

function normalizeTimestampExpr(
  columnExpr: string,
  storage: TimeStorage,
): { sql: string; depth: number } {
  switch (storage) {
    case "iso8601":
      return { sql: columnExpr, depth: 1 };
    case "unix_s":
      return { sql: `datetime(${columnExpr}, 'unixepoch')`, depth: 2 };
    case "unix_ms":
      return {
        sql: `datetime(CAST(${columnExpr} AS REAL) / 1000.0, 'unixepoch')`,
        depth: 4,
      };
    default: {
      const exhaustive: never = storage;
      throw new QueryError(
        `Unsupported time storage "${String(exhaustive)}"`,
      );
    }
  }
}
