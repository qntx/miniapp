/// <reference types="node" />
/**
 * Bundle each universal entry minified as a browser ESM (zero externals) and enforce its gzip
 * budget. Also verifies `index` never pulls `host`, `manifest`, `testing`, `validate`, or `cli`.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

type BunBuildMetafile = {
  inputs: Record<
    string,
    { imports?: ReadonlyArray<{ path: string; original?: string; external?: boolean }> }
  >;
};
type BunBuildOutput = {
  success: boolean;
  logs: ReadonlyArray<{ toString: () => string }>;
  metafile?: BunBuildMetafile;
  outputs: ReadonlyArray<{ kind: string; text: () => Promise<string> }>;
};
declare const Bun: {
  build: (options: {
    entrypoints: string[];
    target: "browser";
    format: "esm";
    minify: boolean;
    metafile: boolean;
  }) => Promise<BunBuildOutput>;
};

const root = fileURLToPath(new URL("..", import.meta.url));

// Each budget is the gzip size measured on the latest build rounded up to the next 1024 B.
const ENTRIES = [
  { name: "index", entry: "src/index.ts", budget: 5120 },
  { name: "protocol", entry: "src/protocol/index.ts", budget: 6144 },
  { name: "manifest", entry: "src/manifest/index.ts", budget: 6144 },
  { name: "host", entry: "src/host/index.ts", budget: 12288 },
  { name: "testing", entry: "src/testing/index.ts", budget: 5120 },
] as const;

const FORBIDDEN_ROOT_INPUT = /(^|\/)src\/(host|manifest|testing|validate)\/|(^|\/)src\/cli\.ts$/;

const measure = async (
  name: string,
  entry: string,
): Promise<{ bytes: number; inputs: ReadonlyArray<string> }> => {
  writeFileSync(resolve(root, ".size-check", `${name}.ts`), `export * from "../${entry}";\n`);
  const result = await Bun.build({
    entrypoints: [resolve(root, ".size-check", `${name}.ts`)],
    target: "browser",
    format: "esm",
    minify: true,
    metafile: true,
  });
  if (!result.success) {
    for (const log of result.logs) {
      console.error(String(log));
    }
    throw new Error(`size-check: bundle failed for ${entry}`);
  }
  const texts = await Promise.all(result.outputs.map(async (output) => output.text()));
  const bytes = texts.reduce((sum, text) => sum + gzipSync(Buffer.from(text)).length, 0);
  if (result.metafile === undefined) {
    throw new Error(`size-check: no metafile for ${entry}`);
  }
  const inputs = new Set<string>();
  for (const [key, input] of Object.entries(result.metafile.inputs)) {
    inputs.add(key);
    for (const specifier of input.imports ?? []) {
      const spec = specifier.original ?? specifier.path;
      inputs.add(spec.startsWith(".") ? normalize(join(dirname(key), spec)) : spec);
    }
  }
  return { bytes, inputs: [...inputs] };
};

async function main(): Promise<number> {
  let failed = false;
  const dir = resolve(root, ".size-check");
  mkdirSync(dir, { recursive: true });
  writeFileSync(resolve(dir, "package.json"), "{}\n");
  try {
    for (const { name, entry, budget } of ENTRIES) {
      const { bytes, inputs } = await measure(name, entry);
      console.log(`size-check ${name}: ${String(bytes)} B gzipped (budget ${String(budget)} B)`);
      if (bytes > budget) {
        console.error(`size-check ${name}: budget exceeded`);
        failed = true;
      }
      if (name === "index") {
        for (const input of inputs) {
          if (FORBIDDEN_ROOT_INPUT.test(input)) {
            console.error(`size-check ${name}: bundle pulls forbidden layer (${input})`);
            failed = true;
          }
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return failed ? 1 : 0;
}

process.exitCode = await main();
