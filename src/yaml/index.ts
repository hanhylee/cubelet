import { SemqliteError } from "../errors.ts";
import { loadSchema, type LoadSchemaOptions } from "../schema/ir.ts";
import type { SemanticSchema } from "../types.ts";
import { parseYaml } from "./parser.ts";

export { parseYaml } from "./parser.ts";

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
