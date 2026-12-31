/// <reference types="node" />
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SLEEP_PATTERNS: ReadonlyArray<RegExp> = [
  /\bBun\.sleep\s*\(/,
  /\btimers\/promises\b/,
  /\bnew\s+Promise\s*\([^)]*setTimeout\b/,
];
const ALLOW_PATTERN = /\/\/ real-time: \S/;

/** Flag real-time sleeps in `packages/miniapp/tests` unless explicitly justified. */
export function checkTestSleeps(path: string, text: string): string[] {
  const errors: string[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!SLEEP_PATTERNS.some((pattern) => pattern.test(line))) {
      continue;
    }
    if (ALLOW_PATTERN.test(line) || (i > 0 && ALLOW_PATTERN.test(lines[i - 1] ?? ""))) {
      continue;
    }
    errors.push(
      `${path}:${String(i + 1)}: sleep in a test — use an injected clock/fake timers or justify with \`// real-time: <reason>\``,
    );
  }
  return errors;
}

function collectTsFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTsFiles(path, out);
    } else if (entry.name.endsWith(".ts")) {
      out.push(path);
    }
  }
}

if (import.meta.main) {
  const testsDir = "packages/miniapp/tests";
  const files: string[] = [];
  if (existsSync(testsDir)) {
    collectTsFiles(testsDir, files);
  }
  const errors: string[] = [];
  for (const path of files) {
    errors.push(...checkTestSleeps(path, readFileSync(path, "utf8")));
  }
  for (const error of errors) {
    console.error(`check-test-sleeps: ${error}`);
  }
  if (errors.length > 0) {
    process.exitCode = 1;
  }
}
