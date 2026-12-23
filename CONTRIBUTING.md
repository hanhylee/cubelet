# Contributing to `cubelet`

Thanks for your interest in contributing to `cubelet`!

## Guiding Principles

- **Zero runtime dependencies:** Do not add runtime packages to `dependencies`. Optional peer interop (like `drizzle-orm`) stays behind a dedicated subpath export.
- **SQLite & Cloudflare D1 safety first:** Any compiler change must preserve parameterization, fail-closed tenant RLS, fan-out protection, and compile-time D1 parameter/depth budgets.
- **Browser-safe client boundary:** Keep `src/client/` free of Node, Bun, and SQLite driver imports.

## Local Development

```bash
bun run verify    # typecheck (bun check) + test suite + ESM build
bun run example   # run examples/quickstart.ts against in-memory SQLite
bun run bench     # run local compiler & SQLite execution benchmarks
```

To also emit `.d.ts` files locally, make sure `tsc` (TypeScript) is on your `PATH` and run:

```bash
bun run scripts/build.ts --require-types
```

## Opening a Pull Request

1. Branch off `main` with a focused change and unit tests in `test/`.
2. Run `bun run verify` and `bun run example` and make sure everything passes cleanly.
3. Open a pull request describing the motivation, behavior change, and any edge cases covered.
