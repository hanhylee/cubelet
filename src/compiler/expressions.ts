import { BudgetError, QueryError } from "../errors.js";
import {
  FILTER_OPERATORS,
  type DimensionType,
  type FilterClause,
  type FilterPredicate,
  type ResolvedBudgets,
  type SqlBinding,
  type SqlPrimitive,
} from "../types.js";
import { suggestIdentifiers } from "../utils/suggest.js";

export interface ResolvedFieldExpr {
  readonly sql: string;
  readonly type?: DimensionType;
  readonly depth: number;
}

export interface FilterCompileContext {
  readonly budgets: ResolvedBudgets;
  readonly params: SqlBinding[];
  readonly resolveField: (field: string) => ResolvedFieldExpr;
}

export function coerceSqlBinding(
  value: unknown,
  dimType?: DimensionType,
  fieldLabel = "value",
): SqlBinding {
  if (value === null) return null;
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new QueryError(`Filter "${fieldLabel}" value must be a finite number`);
    }
    return value;
  }
  if (typeof value === "string") {
    if (dimType === "boolean") {
      if (value === "true" || value === "1") return 1;
      if (value === "false" || value === "0") return 0;
    }
    return value;
  }
  throw new QueryError(
    `Filter "${fieldLabel}" received unsupported value type "${typeof value}"`,
  );
}

function pushParam(
  params: SqlBinding[],
  val: SqlBinding,
  budgets: ResolvedBudgets,
): void {
  if (params.length >= budgets.maxParams) {
    throw new BudgetError(
      `Query exceeds maximum bind parameter budget (${budgets.maxParams})`,
      { maxParams: budgets.maxParams, paramCount: params.length + 1 },
    );
  }
  params.push(val);
}

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

function isFilterAnd(clause: FilterClause): clause is { readonly and: readonly FilterClause[] } {
  return "and" in clause;
}

function isFilterOr(clause: FilterClause): clause is { readonly or: readonly FilterClause[] } {
  return "or" in clause;
}

export function compileFilterClause(
  clause: FilterClause,
  ctx: FilterCompileContext,
  depth = 1,
): { sql: string; exprDepth: number } {
  if (depth > ctx.budgets.maxFilterDepth) {
    throw new BudgetError(
      `Filter nesting depth (${depth}) exceeds maxFilterDepth (${ctx.budgets.maxFilterDepth})`,
      { depth, maxFilterDepth: ctx.budgets.maxFilterDepth },
    );
  }

  if (isFilterAnd(clause)) {
    if (clause.and.length === 0) {
      throw new QueryError('Filter "and" group cannot be empty');
    }
    let maxChildDepth = 0;
    const parts: string[] = [];
    for (const child of clause.and) {
      const compiled = compileFilterClause(child, ctx, depth + 1);
      parts.push(compiled.sql);
      if (compiled.exprDepth > maxChildDepth) maxChildDepth = compiled.exprDepth;
    }
    // Left-associative AND chain depth in SQLite grows with number of terms.
    const combinedDepth = maxChildDepth + parts.length;
    checkExprDepth(combinedDepth, ctx.budgets);
    return {
      sql: parts.length === 1 ? parts[0]! : `(${parts.join(" AND ")})`,
      exprDepth: combinedDepth,
    };
  }

  if (isFilterOr(clause)) {
    if (clause.or.length === 0) {
      throw new QueryError('Filter "or" group cannot be empty');
    }
    let maxChildDepth = 0;
    const parts: string[] = [];
    for (const child of clause.or) {
      const compiled = compileFilterClause(child, ctx, depth + 1);
      parts.push(compiled.sql);
      if (compiled.exprDepth > maxChildDepth) maxChildDepth = compiled.exprDepth;
    }
    const combinedDepth = maxChildDepth + parts.length;
    checkExprDepth(combinedDepth, ctx.budgets);
    return {
      sql: parts.length === 1 ? parts[0]! : `(${parts.join(" OR ")})`,
      exprDepth: combinedDepth,
    };
  }

  return compilePredicate(clause, ctx);
}

function compilePredicate(
  pred: FilterPredicate,
  ctx: FilterCompileContext,
): { sql: string; exprDepth: number } {
  const field = ctx.resolveField(pred.field);
  const colSql = field.sql;

  switch (pred.op) {
    case "is_null":
      return { sql: `${colSql} IS NULL`, exprDepth: field.depth + 1 };
    case "is_not_null":
      return { sql: `${colSql} IS NOT NULL`, exprDepth: field.depth + 1 };

    case "eq":
    case "neq": {
      if (pred.value === undefined) {
        throw new QueryError(`Filter "${pred.field}" with "${pred.op}" requires a value`);
      }
      if (Array.isArray(pred.value)) {
        throw new QueryError(
          `Filter "${pred.field}" with "${pred.op}" expects a scalar value, not an array`,
        );
      }
      const bound = coerceSqlBinding(pred.value, field.type, pred.field);
      if (bound === null) {
        return {
          sql: pred.op === "eq" ? `${colSql} IS NULL` : `${colSql} IS NOT NULL`,
          exprDepth: field.depth + 1,
        };
      }
      pushParam(ctx.params, bound, ctx.budgets);
      const opSql = pred.op === "eq" ? "=" : "!=";
      return { sql: `${colSql} ${opSql} ?`, exprDepth: field.depth + 2 };
    }

    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (pred.value === undefined || pred.value === null || Array.isArray(pred.value)) {
        throw new QueryError(
          `Filter "${pred.field}" with "${pred.op}" requires a non-null scalar value`,
        );
      }
      const bound = coerceSqlBinding(pred.value, field.type, pred.field);
      pushParam(ctx.params, bound, ctx.budgets);
      const opMap = { gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;
      return {
        sql: `${colSql} ${opMap[pred.op]} ?`,
        exprDepth: field.depth + 2,
      };
    }

    case "between": {
      if (!Array.isArray(pred.value) || pred.value.length !== 2) {
        throw new QueryError(
          `Filter "${pred.field}" with "between" requires a 2-element [min, max] array`,
        );
      }
      const lo = coerceSqlBinding(pred.value[0], field.type, `${pred.field}[0]`);
      const hi = coerceSqlBinding(pred.value[1], field.type, `${pred.field}[1]`);
      if (lo === null || hi === null) {
        throw new QueryError(
          `Filter "${pred.field}" with "between" does not accept null bounds`,
        );
      }
      pushParam(ctx.params, lo, ctx.budgets);
      pushParam(ctx.params, hi, ctx.budgets);
      return {
        sql: `(${colSql} >= ? AND ${colSql} <= ?)`,
        exprDepth: field.depth + 3,
      };
    }

    case "contains":
    case "starts_with": {
      if (typeof pred.value !== "string") {
        throw new QueryError(
          `Filter "${pred.field}" with "${pred.op}" requires a string value`,
        );
      }
      const escaped = escapeLike(pred.value);
      const pattern = pred.op === "contains" ? `%${escaped}%` : `${escaped}%`;
      pushParam(ctx.params, pattern, ctx.budgets);
      return {
        sql: `${colSql} LIKE ? ESCAPE '\\'`,
        exprDepth: field.depth + 3,
      };
    }

    case "in":
    case "not_in": {
      if (!Array.isArray(pred.value)) {
        throw new QueryError(
          `Filter "${pred.field}" with "${pred.op}" requires an array of values`,
        );
      }
      if (pred.value.length === 0) {
        return {
          sql: pred.op === "in" ? "0 = 1" : "1 = 1",
          exprDepth: 2,
        };
      }
      const boundList: SqlBinding[] = [];
      for (const item of pred.value as readonly SqlPrimitive[]) {
        const b = coerceSqlBinding(item, field.type, pred.field);
        if (b === null) {
          throw new QueryError(
            `Filter "${pred.field}" with "${pred.op}" does not accept null entries; use is_null/is_not_null`,
          );
        }
        boundList.push(b);
      }
      const kw = pred.op === "in" ? "IN" : "NOT IN";
      if (boundList.length > ctx.budgets.inJsonEachThreshold) {
        // Compress large IN allowlists into a single JSON bind param via SQLite's built-in json_each().
        pushParam(ctx.params, JSON.stringify(boundList), ctx.budgets);
        return {
          sql: `${colSql} ${kw} (SELECT value FROM json_each(?))`,
          exprDepth: field.depth + 4,
        };
      }
      for (const b of boundList) {
        pushParam(ctx.params, b, ctx.budgets);
      }
      const placeholders = boundList.map(() => "?").join(", ");
      return {
        sql: `${colSql} ${kw} (${placeholders})`,
        exprDepth: field.depth + 2,
      };
    }

    default: {
      const exhaustive: never = pred.op;
      const op = String(exhaustive);
      throw new QueryError(
        `Unsupported filter operator "${op}"`,
        { field: pred.field, op },
        suggestIdentifiers(op, FILTER_OPERATORS),
      );
    }
  }
}

export function checkExprDepth(depth: number, budgets: ResolvedBudgets): void {
  if (depth > budgets.maxExprDepth) {
    throw new BudgetError(
      `Compiled SQLite expression depth (${depth}) exceeds budget (${budgets.maxExprDepth})`,
      { depth, maxExprDepth: budgets.maxExprDepth },
    );
  }
}

// ---------------------------------------------------------------------------
// Safe arithmetic parser for derived measures: identifiers, numbers, + - * / ()
// ---------------------------------------------------------------------------

type MathToken =
  | { kind: "num"; value: string }
  | { kind: "ident"; value: string }
  | { kind: "op"; value: "+" | "-" | "*" | "/" }
  | { kind: "lparen" }
  | { kind: "rparen" };

function tokenizeMath(expr: string): MathToken[] {
  const tokens: MathToken[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      tokens.push({ kind: "op", value: ch });
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" });
      i++;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      const start = i;
      let sawDot = false;
      while (i < expr.length) {
        const c = expr[i]!;
        if (c >= "0" && c <= "9") {
          i++;
        } else if (c === "." && !sawDot) {
          sawDot = true;
          i++;
        } else {
          break;
        }
      }
      tokens.push({ kind: "num", value: expr.slice(start, i) });
      continue;
    }
    if (
      (ch >= "A" && ch <= "Z") ||
      (ch >= "a" && ch <= "z") ||
      ch === "_"
    ) {
      const start = i;
      while (i < expr.length) {
        const c = expr[i]!;
        if (
          (c >= "A" && c <= "Z") ||
          (c >= "a" && c <= "z") ||
          (c >= "0" && c <= "9") ||
          c === "_"
        ) {
          i++;
        } else {
          break;
        }
      }
      tokens.push({ kind: "ident", value: expr.slice(start, i) });
      continue;
    }
    throw new QueryError(
      `Illegal character "${ch}" in derived measure expression "${expr}"`,
    );
  }
  return tokens;
}

export function compileDerivedExpression(
  expr: string,
  resolveMeasure: (name: string) => { sql: string; depth: number },
  budgets: ResolvedBudgets,
): { sql: string; depth: number } {
  const tokens = tokenizeMath(expr);
  let pos = 0;

  function peek(): MathToken | undefined {
    return tokens[pos];
  }

  function parseAddSub(): { sql: string; depth: number } {
    let left = parseMulDiv();
    while (true) {
      const tok = peek();
      if (tok && tok.kind === "op" && (tok.value === "+" || tok.value === "-")) {
        pos++;
        const right = parseMulDiv();
        const depth = Math.max(left.depth, right.depth) + 1;
        checkExprDepth(depth, budgets);
        left = { sql: `(${left.sql} ${tok.value} ${right.sql})`, depth };
      } else {
        break;
      }
    }
    return left;
  }

  function parseMulDiv(): { sql: string; depth: number } {
    let left = parseUnary();
    while (true) {
      const tok = peek();
      if (tok && tok.kind === "op" && (tok.value === "*" || tok.value === "/")) {
        pos++;
        const right = parseUnary();
        const depth = Math.max(left.depth, right.depth) + (tok.value === "/" ? 3 : 1);
        checkExprDepth(depth, budgets);
        if (tok.value === "/") {
          left = {
            sql: `(CAST(${left.sql} AS REAL) / NULLIF(${right.sql}, 0))`,
            depth,
          };
        } else {
          left = { sql: `(${left.sql} * ${right.sql})`, depth };
        }
      } else {
        break;
      }
    }
    return left;
  }

  function parseUnary(): { sql: string; depth: number } {
    const tok = peek();
    if (tok && tok.kind === "op" && tok.value === "-") {
      pos++;
      const inner = parseUnary();
      const depth = inner.depth + 1;
      checkExprDepth(depth, budgets);
      return { sql: `(-${inner.sql})`, depth };
    }
    return parsePrimary();
  }

  function parsePrimary(): { sql: string; depth: number } {
    const tok = peek();
    if (!tok) {
      throw new QueryError(
        `Unexpected end of derived measure expression "${expr}"`,
      );
    }
    if (tok.kind === "num") {
      pos++;
      return { sql: tok.value, depth: 1 };
    }
    if (tok.kind === "ident") {
      pos++;
      return resolveMeasure(tok.value);
    }
    if (tok.kind === "lparen") {
      pos++;
      const inner = parseAddSub();
      const close = peek();
      if (!close || close.kind !== "rparen") {
        throw new QueryError(
          `Missing closing parenthesis in derived measure expression "${expr}"`,
        );
      }
      pos++;
      return { sql: `(${inner.sql})`, depth: inner.depth + 1 };
    }
    throw new QueryError(
      `Unexpected token in derived measure expression "${expr}"`,
    );
  }

  const out = parseAddSub();
  if (pos !== tokens.length) {
    throw new QueryError(
      `Trailing unexpected tokens in derived measure expression "${expr}"`,
    );
  }
  return out;
}
