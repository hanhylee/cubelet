import { SemqliteError } from "../errors.ts";

interface Line {
  readonly lineNo: number;
  readonly indent: number;
  readonly content: string;
}

function stripComment(raw: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      let escapes = 0;
      for (let j = i - 1; j >= 0 && raw[j] === "\\"; j--) escapes++;
      if (escapes % 2 === 0) inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t") {
        return raw.slice(0, i).trimEnd();
      }
    }
  }
  return raw.trimEnd();
}

function preprocessLines(source: string): Line[] {
  const rawLines = source.replace(/\r\n?/g, "\n").split("\n");
  const lines: Line[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const lineNo = i + 1;
    const raw = rawLines[i]!;
    if (raw.trim() === "" || raw.trim() === "---" || raw.trim() === "...") {
      continue;
    }
    if (raw.includes("\t") && /^\s*\t/.test(raw)) {
      throw new SemqliteError(
        "YAML_INVALID",
        `Line ${lineNo}: tabs are not allowed for YAML indentation`,
        { lineNo },
      );
    }
    const stripped = stripComment(raw);
    if (stripped.trim() === "") continue;
    let indent = 0;
    while (indent < stripped.length && stripped[indent] === " ") indent++;
    lines.push({
      lineNo,
      indent,
      content: stripped.slice(indent),
    });
  }
  return lines;
}

function findUnquotedColon(text: string): number {
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      let escapes = 0;
      for (let j = i - 1; j >= 0 && text[j] === "\\"; j--) escapes++;
      if (escapes % 2 === 0) inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") depth--;
      else if (ch === ":" && depth === 0) {
        const next = text[i + 1];
        if (next === undefined || next === " ") return i;
      }
    }
  }
  return -1;
}

function splitFlowItems(inner: string, lineNo: number): string[] {
  const items: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  let start = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      let escapes = 0;
      for (let j = i - 1; j >= 0 && inner[j] === "\\"; j--) escapes++;
      if (escapes % 2 === 0) inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") depth--;
      else if (ch === "," && depth === 0) {
        items.push(inner.slice(start, i).trim());
        start = i + 1;
      }
    }
  }
  if (inSingle || inDouble || depth !== 0) {
    throw new SemqliteError(
      "YAML_INVALID",
      `Line ${lineNo}: unterminated quote or bracket in flow collection`,
      { lineNo },
    );
  }
  const tail = inner.slice(start).trim();
  if (tail.length > 0) items.push(tail);
  return items;
}

function parseScalarOrFlow(raw: string, lineNo: number): unknown {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;

  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try {
      return JSON.parse(s);
    } catch {
      throw new SemqliteError(
        "YAML_INVALID",
        `Line ${lineNo}: invalid double-quoted string`,
        { lineNo },
      );
    }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }

  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (inner === "") return [];
    return splitFlowItems(inner, lineNo).map((item) =>
      parseScalarOrFlow(item, lineNo),
    );
  }

  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim();
    if (inner === "") return {};
    const obj: Record<string, unknown> = {};
    for (const entry of splitFlowItems(inner, lineNo)) {
      const colon = findUnquotedColon(entry);
      if (colon === -1) {
        throw new SemqliteError(
          "YAML_INVALID",
          `Line ${lineNo}: invalid flow map entry "${entry}"`,
          { lineNo },
        );
      }
      const key = String(parseScalarOrFlow(entry.slice(0, colon), lineNo));
      obj[key] = parseScalarOrFlow(entry.slice(colon + 1), lineNo);
    }
    return obj;
  }

  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(s)) {
    const num = Number(s);
    if (Number.isFinite(num)) return num;
  }

  return s;
}

/**
 * Clean, zero-dependency YAML 1.2 subset parser covering block mappings,
 * block sequences, flow arrays/objects, comments, and quoted scalars.
 */
export function parseYaml(source: string): unknown {
  const lines = preprocessLines(source);
  if (lines.length === 0) return {};

  let idx = 0;

  function parseBlock(minIndent: number): unknown {
    const first = lines[idx];
    if (!first || first.indent < minIndent) return null;
    if (first.content === "-" || first.content.startsWith("- ")) {
      return parseSequence(first.indent);
    }
    return parseMapping(first.indent);
  }

  function parseSequence(seqIndent: number): unknown[] {
    const arr: unknown[] = [];
    while (idx < lines.length) {
      const line = lines[idx]!;
      if (line.indent < seqIndent) break;
      if (line.indent > seqIndent) {
        throw new SemqliteError(
          "YAML_INVALID",
          `Line ${line.lineNo}: unexpected indentation in sequence`,
          { lineNo: line.lineNo },
        );
      }
      if (!(line.content === "-" || line.content.startsWith("- "))) {
        break;
      }

      const rest = line.content.slice(1).trim();
      idx++;

      if (rest === "") {
        const next = lines[idx];
        if (next && next.indent > seqIndent) {
          arr.push(parseBlock(next.indent));
        } else {
          arr.push(null);
        }
        continue;
      }

      const colon = findUnquotedColon(rest);
      if (colon !== -1 && !rest.startsWith("{") && !rest.startsWith("[")) {
        // Inline mapping starting on the `- ` line, possibly followed by sibling keys
        const itemIndent = seqIndent + 2;
        const obj: Record<string, unknown> = {};
        const key = String(parseScalarOrFlow(rest.slice(0, colon), line.lineNo));
        const valText = rest.slice(colon + 1).trim();
        if (valText === "") {
          const next = lines[idx];
          if (next && next.indent > itemIndent) {
            obj[key] = parseBlock(next.indent);
          } else {
            obj[key] = null;
          }
        } else {
          obj[key] = parseScalarOrFlow(valText, line.lineNo);
        }
        if (idx < lines.length && lines[idx]!.indent >= itemIndent) {
          const more = parseMapping(lines[idx]!.indent);
          Object.assign(obj, more);
        }
        arr.push(obj);
      } else {
        arr.push(parseScalarOrFlow(rest, line.lineNo));
      }
    }
    return arr;
  }

  function parseMapping(mapIndent: number): Record<string, unknown> {
    const obj: Record<string, unknown> = {};
    while (idx < lines.length) {
      const line = lines[idx]!;
      if (line.indent < mapIndent) break;
      if (line.indent > mapIndent) {
        throw new SemqliteError(
          "YAML_INVALID",
          `Line ${line.lineNo}: unexpected indentation in mapping`,
          { lineNo: line.lineNo },
        );
      }
      if (line.content === "-" || line.content.startsWith("- ")) break;

      const colon = findUnquotedColon(line.content);
      if (colon === -1) {
        throw new SemqliteError(
          "YAML_INVALID",
          `Line ${line.lineNo}: expected "key: value" mapping entry`,
          { lineNo: line.lineNo },
        );
      }

      const rawKey = line.content.slice(0, colon).trim();
      const key = String(parseScalarOrFlow(rawKey, line.lineNo));
      const valText = line.content.slice(colon + 1).trim();
      idx++;

      if (valText === "|" || valText === ">") {
        const blockLines: string[] = [];
        const baseLine = lines[idx];
        if (baseLine && baseLine.indent > mapIndent) {
          const blockIndent = baseLine.indent;
          while (idx < lines.length && lines[idx]!.indent >= blockIndent) {
            const cur = lines[idx]!;
            const pad = " ".repeat(cur.indent - blockIndent);
            blockLines.push(pad + cur.content);
            idx++;
          }
        }
        obj[key] = valText === "|" ? blockLines.join("\n") : blockLines.join(" ");
        continue;
      }

      if (valText === "") {
        const next = lines[idx];
        if (next && next.indent > mapIndent) {
          obj[key] = parseBlock(next.indent);
        } else {
          obj[key] = null;
        }
      } else {
        obj[key] = parseScalarOrFlow(valText, line.lineNo);
      }
    }
    return obj;
  }

  const root = parseBlock(lines[0]!.indent);
  if (idx < lines.length) {
    const leftover = lines[idx]!;
    throw new SemqliteError(
      "YAML_INVALID",
      `Line ${leftover.lineNo}: unexpected trailing content`,
      { lineNo: leftover.lineNo },
    );
  }
  return root;
}
