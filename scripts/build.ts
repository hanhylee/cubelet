import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const distDir = resolve(root, "dist");

rmSync(distDir, { recursive: true, force: true });

const entrypoints = [
  "src/index.ts",
  "src/drivers/index.ts",
  "src/drizzle/index.ts",
  "src/yaml/index.ts",
  "src/client/index.ts",
].map((p) => resolve(root, p));

const result = await Bun.build({
  entrypoints,
  outdir: distDir,
  root: resolve(root, "src"),
  format: "esm",
  target: "browser",
  splitting: true,
  sourcemap: "none",
  external: ["bun:sqlite", "better-sqlite3", "@libsql/client", "drizzle-orm"],
});

if (!result.success) {
  for (const log of result.logs) {
    console.error(log);
  }
  process.exit(1);
}

const tscCandidates = [
  resolve(root, "node_modules/.bin/tsc"),
  Bun.which("tsc") ?? "",
].filter(Boolean);

const tscBin = tscCandidates.find((p) => existsSync(p));
if (tscBin) {
  const emit = Bun.spawnSync([tscBin, "-p", resolve(root, "tsconfig.build.json")], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (emit.exitCode !== 0) {
    console.error(new TextDecoder().decode(emit.stderr || emit.stdout));
    process.exit(emit.exitCode);
  }
  console.log(`Built ${result.outputs.length} ESM bundles + .d.ts declarations into dist/`);
} else {
  console.log(
    `Built ${result.outputs.length} ESM bundles into dist/ (install typescript to emit .d.ts)`,
  );
}
