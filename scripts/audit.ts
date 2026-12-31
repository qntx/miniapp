/// <reference types="node" />
/**
 * Runs `bun audit` against the root `bun.lock`. Accepted advisories (if ever required) are listed
 * explicitly with date, reason, and removal condition.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const IGNORED_ADVISORIES: ReadonlyArray<string> = [
  // GHSA-69rp-mmxg-f33g (@isaacs/nonrecursive-glob-match <= 1.1.10, minimatch <= 11.0.22; accepted
  // 2027-01-01): dev-only via @microsoft/api-extractor > minimatch; fixed releases (1.1.11,
  // 11.0.23) published 2026-12-25 are inside the 7-day bunfig.toml cooldown. Remove after
  // 2027-01-02 by bumping/overriding minimatch >= 11.0.25.
  "GHSA-69rp-mmxg-f33g",
  // GHSA-p9q2-3w37-w9wr (minimatch < 11.0.25; accepted 2027-01-01): dev-only via
  // @microsoft/api-extractor > minimatch; fixed release (11.0.25) published 2026-12-25 is inside
  // the 7-day bunfig.toml cooldown. Remove after 2027-01-02 by overriding minimatch >= 11.0.25.
  "GHSA-p9q2-3w37-w9wr",
];

if (import.meta.main) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const { status } = spawnSync(
    "bun",
    ["audit", ...IGNORED_ADVISORIES.flatMap((id) => ["--ignore", id])],
    { cwd: root, stdio: "inherit" },
  );
  process.exitCode = status === 0 ? 0 : 1;
}
