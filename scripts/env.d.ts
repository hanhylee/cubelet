// Minimal ambient declarations for local Bun test/build scripts (excluded from dist & npm package).

declare module "bun:test" {
  export function describe(name: string, fn: () => void): void;
  export function test(name: string, fn: () => void | Promise<void>): void;
  export function beforeAll(fn: () => void | Promise<void>): void;
  export function afterAll(fn: () => void | Promise<void>): void;
  export interface Matchers<T> {
    toBe(expected: unknown): void;
    toEqual(expected: unknown): void;
    toContain(expected: unknown): void;
    toHaveLength(expected: number): void;
    toBeNull(): void;
    toBeUndefined(): void;
    toThrow(expected?: unknown): void;
    rejects: { toThrow(expected?: unknown): Promise<void> };
  }
  export function expect<T>(actual: T): Matchers<T>;
}

declare module "bun:sqlite" {
  export class Statement {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
  }
  export class Database {
    constructor(filename?: string);
    exec(sql: string): void;
    query(sql: string): Statement;
    close(): void;
  }
}

declare module "node:fs" {
  export function existsSync(path: string): boolean;
  export function rmSync(
    path: string,
    options?: { recursive?: boolean; force?: boolean },
  ): void;
}

declare module "node:path" {
  export function resolve(...paths: string[]): string;
}

interface ImportMeta {
  readonly dir: string;
}

declare const console: {
  log(...args: unknown[]): void;
  error(...args: unknown[]): void;
};

declare const process: {
  readonly argv: readonly string[];
  readonly env: Record<string, string | undefined>;
  exit(code?: number): never;
};

declare class TextDecoder {
  decode(input?: Uint8Array): string;
}

declare const Bun: {
  build(options: Record<string, unknown>): Promise<{
    success: boolean;
    logs: unknown[];
    outputs: unknown[];
  }>;
  which(bin: string): string | null;
  spawnSync(
    cmd: string[],
    options?: { cwd?: string; stdout?: string; stderr?: string },
  ): { exitCode: number; stdout: Uint8Array; stderr: Uint8Array };
};
