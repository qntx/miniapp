import { defineConfig } from "vite-plus";
import type { UserConfig } from "vite-plus";

/**
 * Normalize pack exports: keep `{ types, import, default }` for library subpaths and drop `./cli`
 * so the Node binary entry is exposed solely via `package.json#bin` (preserving a clean tree in CI
 * under `require-clean-tree: true`).
 */
export function applyPackExports(pkgExports: Record<string, unknown>): Record<string, unknown> {
  delete pkgExports["./cli"];
  for (const [key, value] of Object.entries(pkgExports)) {
    if (typeof value !== "string" || !value.endsWith(".mjs")) {
      continue;
    }
    pkgExports[key] = {
      types: value.replace(/\.mjs$/, ".d.mts"),
      import: value,
      default: value,
    };
  }
  return pkgExports;
}

const config: UserConfig = defineConfig({
  pack: {
    entry: {
      index: "src/index.ts",
      protocol: "src/protocol/index.ts",
      manifest: "src/manifest/index.ts",
      host: "src/host/index.ts",
      testing: "src/testing/index.ts",
      validate: "src/validate/index.ts",
      cli: "src/cli.ts",
    },
    deps: {
      onlyBundle: [],
    },
    dts: {
      generator: "tsgo",
    },
    sourcemap: true,
    exports: {
      bin: {
        "qntx-miniapp": "./src/cli.ts",
      },
      customExports: applyPackExports,
    },
  },
  test: {
    include: ["tests/**/*.test.ts"],
    testTimeout: 5000,
    coverage: {
      provider: "v8",
      reporter: ["text", "text-summary"],
      include: ["src/**/*.ts"],
      exclude: ["src/cli.ts"],
      thresholds: { lines: 95, branches: 90, functions: 95, statements: 95 },
    },
  },
});

export default config;
