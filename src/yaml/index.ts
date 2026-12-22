import { SemqliteError } from "../errors.js";
import { loadSchema, type LoadSchemaOptions } from "../schema/ir.js";
import type { SemanticSchema } from "../types.js";
import { parseYaml } from "./parser.js";

export { parseYaml } from "./parser.js";

/**
 * Parses a YAML semantic schema document and validates it into the same
 * canonical SchemaIR used by `defineSchema()` and `loadSchema()`.
 */
export function parseYamlSchema<TCtx = Record<string, unknown>>(
  yamlSource: string,
  options: LoadSchemaOptions<TCtx> = {},
): SemanticSchema<TCtx> {
  const raw = parseYaml(yamlSource);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new SemqliteError(
      "YAML_INVALID",
      "YAML semantic schema root must be a mapping object",
    );
  }
  return loadSchema<TCtx>(raw as Record<string, unknown>, options);
}
