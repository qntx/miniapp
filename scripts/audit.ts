/// <reference types="node" />
/**
 * Runs `bun audit` against the root `bun.lock`. Accepted advisories are listed explicitly with
 * date, reason, removal condition, and an enforced UTC expiry timestamp.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** Accepted advisory entry with enforced UTC expiry timestamp. */
export type IgnoredAdvisory = {
  readonly id: string;
  readonly expiresUtc: string;
};

/** Currently accepted dev-only advisories pending `bunfig.toml` cooldown expiry. */
export const IGNORED_ADVISORIES: ReadonlyArray<IgnoredAdvisory> = [
  // GHSA-69rp-mmxg-f33g (@isaacs/nonrecursive-glob-match <= 1.1.10, minimatch <= 11.0.22; accepted
  // 2027-01-01): dev-only via @microsoft/api-extractor > minimatch; fixed releases (1.1.11,
  // 11.0.23) published 2026-12-25 are inside the 7-day bunfig.toml cooldown. Remove after
  // 2027-01-02 by bumping/overriding minimatch >= 11.0.25.
  { id: "GHSA-69rp-mmxg-f33g", expiresUtc: "2027-01-03T00:00:00Z" },
  // GHSA-p9q2-3w37-w9wr (minimatch < 11.0.25; accepted 2027-01-01): dev-only via
  // @microsoft/api-extractor > minimatch; fixed release (11.0.25) published 2026-12-25 is inside
  // the 7-day bunfig.toml cooldown. Remove after 2027-01-02 by overriding minimatch >= 11.0.25.
  { id: "GHSA-p9q2-3w37-w9wr", expiresUtc: "2027-01-03T00:00:00Z" },
];

/** Return ignored advisories whose UTC expiry is missing/invalid or has passed. */
export function findExpiredAdvisories(
  advisories: ReadonlyArray<IgnoredAdvisory>,
  nowMs: number = Date.now(),
): IgnoredAdvisory[] {
  return advisories.filter((entry) => {
    const expiresMs = Date.parse(entry.expiresUtc);
    return Number.isNaN(expiresMs) || nowMs >= expiresMs;
  });
}

if (import.meta.main) {
  const expired = findExpiredAdvisories(IGNORED_ADVISORIES);
  if (expired.length > 0) {
    for (const entry of expired) {
      console.error(`audit: ignored advisory ${entry.id} expired (expiresUtc=${entry.expiresUtc})`);
    }
    process.exitCode = 1;
  } else {
    const root = fileURLToPath(new URL("..", import.meta.url));
    const { status } = spawnSync(
      "bun",
      ["audit", ...IGNORED_ADVISORIES.flatMap((entry) => ["--ignore", entry.id])],
      { cwd: root, stdio: "inherit" },
    );
    process.exitCode = status === 0 ? 0 : 1;
  }
}
