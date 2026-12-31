import { describe, expect, test } from "vite-plus/test";

import { findExpiredAdvisories, IGNORED_ADVISORIES } from "./audit.ts";

describe("scripts/audit expiry enforcement", () => {
  test("fails closed on expired or invalid UTC timestamps and passes before expiry", () => {
    const validEntry = { id: "GHSA-test-1", expiresUtc: "2027-01-03T00:00:00Z" };
    const invalidEntry = { id: "GHSA-test-2", expiresUtc: "invalid-date" };
    const entries = [validEntry, invalidEntry];
    expect(findExpiredAdvisories(entries, Date.parse("2027-01-02T23:59:59Z"))).toStrictEqual([
      invalidEntry,
    ]);
    expect(findExpiredAdvisories(entries, Date.parse("2027-01-03T00:00:00Z"))).toStrictEqual(
      entries,
    );
    expect(findExpiredAdvisories([validEntry], Date.parse("2027-01-02T23:59:59Z"))).toStrictEqual(
      [],
    );
    expect(IGNORED_ADVISORIES.length).toBeGreaterThan(0);
    expect(IGNORED_ADVISORIES.every((entry) => Number.isFinite(Date.parse(entry.expiresUtc)))).toBe(
      true,
    );
  });
});
