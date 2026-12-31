import { defineConfig } from "bumpp";

// `execute` refreshes bun.lock via sync-versions — bumpp spawns `execute`
// without a shell, so the string must stay a single command with no shell
// operators.
const config: ReturnType<typeof defineConfig> = defineConfig({
  files: ["packages/miniapp/package.json"],
  execute: "bun scripts/sync-versions.ts",
  all: true,
  commit: true,
  pr: true,
  push: true,
});

export default config;
