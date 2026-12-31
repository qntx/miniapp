/// <reference types="node" />
/**
 * Decides whether the `audit` job in `ci.yml` audits a pull request. Writes `audit=true|false` to
 * `$GITHUB_OUTPUT` when set.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const INPUTS = new Set([
  "bun.lock",
  "bunfig.toml",
  "scripts/audit.ts",
  "scripts/audit-scope.ts",
  ".github/workflows/ci.yml",
]);

/** Return changed paths that can affect dependency audit results. */
export const auditInputs = (paths: ReadonlyArray<string>): string[] =>
  paths.filter(
    (path) => INPUTS.has(path) || path === "package.json" || path.endsWith("/package.json"),
  );

if (import.meta.main) {
  const { 2: base } = process.argv;
  if (base === undefined) {
    process.stderr.write("usage: bun scripts/audit-scope.ts <base>\n");
    process.exitCode = 2;
  } else {
    const changed = execFileSync("git", ["diff", "--name-only", "--no-renames", base, "HEAD"], {
      encoding: "utf8",
    })
      .split("\n")
      .filter((path) => path !== "");
    const inputs = auditInputs(changed);
    process.stdout.write(
      inputs.length > 0
        ? `Auditing: this change touches ${inputs.join(", ")}.\n`
        : "Skipping audit: no dependency or audit input changed.\n",
    );
    const output = process.env["GITHUB_OUTPUT"];
    if (output !== undefined) {
      appendFileSync(output, `audit=${String(inputs.length > 0)}\n`);
    }
  }
}
