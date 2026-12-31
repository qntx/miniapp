import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import * as fc from "fast-check";
import { describe, expect, test } from "vite-plus/test";

import { verifyEvent } from "@qntx/nostr/core";

import {
  ASSOCIATION_EVENT_KIND,
  canonicalizeJson,
  computeManifestDigest,
  FORBIDDEN_NOSTR_KINDS,
  ManifestIssueCode,
  MAX_MANIFEST_BYTES,
  sha256Hex,
  validateManifest,
} from "../src/manifest/index.ts";

const VECTOR_PATH = resolve(import.meta.dirname, "../../../vectors/manifest/validation.json");

function makeManifest(overrides: Record<string, unknown> = {}, origin = "https://app.example") {
  const base: Record<string, unknown> = {
    version: 1,
    name: "Valid App",
    description: "Safe description",
    icon: `${origin}/icon.png`,
    splashBackgroundColor: "#000000",
    entry: "/start",
    platforms: ["web"],
    requiredCapabilities: ["nostr:identity"],
    nostrKinds: [1],
    ...overrides,
  };
  const digest = computeManifestDigest(base);
  const startUrl = new URL(typeof base["entry"] === "string" ? base["entry"] : "/start", origin)
    .href;
  return {
    digest,
    json: JSON.stringify({
      ...base,
      association: {
        id: "1".repeat(64),
        pubkey: "2".repeat(64),
        created_at: 1_700_000_000,
        kind: ASSOCIATION_EVENT_KIND,
        tags: [
          ["u", origin],
          ["web", startUrl],
          ["x", digest],
        ],
        content: "",
        sig: "3".repeat(128),
      },
    }),
  };
}

function checkManifestVector(c: {
  origin: string;
  input: string;
  expectedOk: boolean;
  expectedDigest?: string;
  expectedCode?: string;
}): boolean {
  const result = validateManifest(c.input, c.origin, verifyEvent);
  if (result.ok !== c.expectedOk) {
    return false;
  }
  return result.ok
    ? result.digest === c.expectedDigest
    : result.issues.some((i) => i.code === c.expectedCode);
}

function isForbiddenRejected(kind: number): boolean {
  const m = makeManifest({ nostrKinds: [kind] });
  const res = validateManifest(m.json, "https://app.example", () => true);
  return !res.ok && res.issues.some((i) => i.code === ManifestIssueCode.ForbiddenNostrKind);
}

describe("manifest golden vectors", () => {
  test("validates all kind:27236 vectors with real @qntx/nostr verifyEvent", () => {
    const doc = JSON.parse(readFileSync(VECTOR_PATH, "utf8")) as {
      schema: number;
      cases: Array<{
        name: string;
        origin: string;
        input: string;
        expectedOk: boolean;
        expectedDigest?: string;
        expectedCode?: string;
      }>;
    };
    expect(doc.schema).toBe(1);
    expect(doc.cases.every(checkManifestVector)).toBe(true);
  });
});

describe("SHA-256 and RFC 8785 JCS", () => {
  test("pure-TS sha256Hex matches node:crypto across arbitrary byte arrays", async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 512 }), (bytes) => {
        const expected = createHash("sha256").update(bytes).digest("hex");
        expect(sha256Hex(bytes)).toBe(expected);
      }),
    );
  });

  test("canonicalizeJson sorts keys recursively by UTF-16 code units", () => {
    expect(canonicalizeJson({ b: 1, a: [{ d: true, c: -0 }] })).toBe(
      '{"a":[{"c":0,"d":true}],"b":1}',
    );
    expect(canonicalizeJson({ z: 1, a: undefined })).toBe('{"z":1}');
    expect(() => canonicalizeJson(Number.NaN)).toThrow(TypeError);
    expect(() => canonicalizeJson(Symbol("x"))).toThrow(TypeError);
    // NB-02: reject sparse arrays, non-plain objects, and excessive depth; accept null-prototype objects.
    const sparse: unknown[] = [];
    sparse[2] = 1;
    expect(() => canonicalizeJson(sparse)).toThrow(TypeError);
    expect(() => canonicalizeJson(new Date(0))).toThrow(TypeError);
    expect(() => canonicalizeJson(new Uint8Array([1, 2]))).toThrow(TypeError);
    expect(() => canonicalizeJson(new Map())).toThrow(TypeError);
    expect(() => canonicalizeJson(new Set())).toThrow(TypeError);
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto["a"] = 1;
    expect(canonicalizeJson(nullProto)).toBe('{"a":1}');
    let depth64: unknown = 1;
    for (let i = 0; i < 64; i += 1) {
      depth64 = [depth64];
    }
    expect(canonicalizeJson(depth64)).toContain("1");
    expect(() => canonicalizeJson([depth64])).toThrow(RangeError);
  });

  test("preserves top-level __proto__ in computeManifestDigest and fails validateManifest on tamper", async () => {
    const valid = makeManifest();
    const tampered = valid.json.replace(
      /\}$/,
      ',"__proto__":{"injected":true,"extraCaps":["webln"]}}',
    );
    const rawTampered = JSON.parse(tampered) as Record<string, unknown>;
    expect(computeManifestDigest(rawTampered)).not.toBe(valid.digest);
    expect(validateManifest(tampered, "https://app.example", () => true)).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([
        expect.objectContaining({ code: ManifestIssueCode.AssociationDigestMismatch }),
      ]),
    });

    await fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 32 }), (payload) => {
        const base = makeManifest();
        const withProto = base.json.replace(
          /\}$/,
          `,"__proto__":${JSON.stringify({ extra: payload })}}`,
        );
        const parsed = JSON.parse(withProto) as Record<string, unknown>;
        expect(computeManifestDigest(parsed)).not.toBe(base.digest);
      }),
      { numRuns: 25 },
    );
  });
});

describe("validateManifest", () => {
  test("accepts open future fields, ageRating, minHostVersion, and dev origin", () => {
    const dev = makeManifest(
      { ageRating: "4+", minHostVersion: "1.2.3", requiredChains: ["eip155:1"] },
      "http://localhost:5173",
    );
    const res = validateManifest(dev.json, "http://localhost:5173", () => true, {
      allowDevOrigin: true,
    });
    expect(res).toMatchObject({
      ok: true,
      digest: dev.digest,
      manifest: { ageRating: "4+", minHostVersion: "1.2.3" },
    });
  });

  test("enforces parameterized excludedHostSuffixes and blockedDomains", () => {
    const { json } = makeManifest({}, "https://sub.host.example");
    expect(
      validateManifest(json, "https://sub.host.example", () => true, {
        excludedHostSuffixes: ["host.example"],
      }).ok,
    ).toBe(false);
    expect(
      validateManifest(json, "https://sub.host.example", () => true, {
        blockedDomains: ["sub.host.example"],
      }).ok,
    ).toBe(false);
  });

  test("rejects all invalid input shapes, sizes, origins, icons, entries, kinds, and signatures", () => {
    expect(validateManifest("{}", "http://insecure.example", () => true).ok).toBe(false);
    expect(validateManifest("{}", "https://app.example:8443", () => true).ok).toBe(false);
    expect(validateManifest("{}", "https://app.example/path", () => true).ok).toBe(false);
    expect(validateManifest(123, "https://app.example", () => true).ok).toBe(false);
    expect(
      validateManifest("a".repeat(MAX_MANIFEST_BYTES + 1), "https://app.example", () => true),
    ).toMatchObject({
      ok: false,
      issues: [{ code: ManifestIssueCode.TooLarge }],
    });
    expect(validateManifest("{broken", "https://app.example", () => true)).toMatchObject({
      ok: false,
      issues: [{ code: ManifestIssueCode.InvalidJson }],
    });
    expect(validateManifest("[]", "https://app.example", () => true)).toMatchObject({
      ok: false,
      issues: [{ code: ManifestIssueCode.InvalidSchema }],
    });

    const badFields = validateManifest(
      JSON.stringify({
        version: 2,
        name: " ",
        description: "",
        icon: "http://other.example/i.png",
        splashBackgroundColor: "blue",
        entry: "https://evil.example/",
        platforms: [],
        requiredCapabilities: ["bogus"],
        nostrKinds: [4],
        minHostVersion: "bad",
        ageRating: "12\u202E",
        association: { bad: true },
      }),
      "https://app.example",
      () => true,
    );
    expect(badFields.ok).toBe(false);

    const badTypes = validateManifest(
      JSON.stringify({
        version: 1,
        name: "Ok",
        description: "Ok",
        icon: 42,
        splashBackgroundColor: "#ffffff",
        entry: 42,
        platforms: ["web"],
        requiredCapabilities: [],
        nostrKinds: [1, 1],
        association: {},
      }),
      "https://app.example",
      () => true,
    );
    expect(badTypes.ok).toBe(false);

    expect(FORBIDDEN_NOSTR_KINDS.every(isForbiddenRejected)).toBe(true);

    const valid = makeManifest();
    expect(validateManifest(valid.json, "https://app.example", () => false)).toMatchObject({
      ok: false,
      issues: [{ code: ManifestIssueCode.AssociationSignatureInvalid }],
    });
    expect(
      validateManifest(
        valid.json,
        "https://app.example",
        (() => "true") as unknown as () => boolean,
      ),
    ).toMatchObject({
      ok: false,
      issues: [{ code: ManifestIssueCode.AssociationSignatureInvalid }],
    });

    const badTags = JSON.parse(valid.json) as { association: { tags: string[][] } };
    badTags.association.tags = [
      ["u", "https://other.example"],
      ["web", "https://other.example/start"],
      ["x", "0".repeat(64)],
    ];
    const tagRes = validateManifest(JSON.stringify(badTags), "https://app.example", () => true);
    expect(tagRes.ok).toBe(false);
    expect(tagRes).toMatchObject({
      issues: expect.arrayContaining([
        expect.objectContaining({ code: ManifestIssueCode.AssociationOriginMismatch }),
        expect.objectContaining({ code: ManifestIssueCode.AssociationWebMismatch }),
        expect.objectContaining({ code: ManifestIssueCode.AssociationDigestMismatch }),
      ]),
    });

    const slashEntry = makeManifest({ entry: "//evil.example" });
    expect(validateManifest(slashEntry.json, "https://app.example", () => true).ok).toBe(false);
    const badRelEntry = makeManifest({ entry: "not-a-url" });
    expect(validateManifest(badRelEntry.json, "https://app.example", () => true).ok).toBe(false);

    // B-02: reject private suffix origins and private/loopback icon URLs unless dev same-origin.
    for (const privOrigin of [
      "https://app.local",
      "https://app.localhost",
      "https://app.internal",
      "https://app.home.arpa",
      "https://app.onion",
    ]) {
      const m = makeManifest({}, privOrigin);
      expect(validateManifest(m.json, privOrigin, () => true)).toMatchObject({
        ok: false,
        issues: expect.arrayContaining([
          expect.objectContaining({ code: ManifestIssueCode.InvalidOrigin }),
        ]),
      });
    }
    for (const badIcon of [
      "https://127.0.0.1:8080/ssrf.png",
      "https://[::ffff:127.0.0.1]/i.png",
      "https://app.local/i.png",
      "https://localhost./i.png",
    ]) {
      const m = makeManifest({ icon: badIcon });
      expect(validateManifest(m.json, "https://app.example", () => true)).toMatchObject({
        ok: false,
        issues: expect.arrayContaining([
          expect.objectContaining({ code: ManifestIssueCode.IconInvalid }),
        ]),
      });
    }
    const devIcon = makeManifest({ icon: "http://localhost:5173/i.png" }, "http://localhost:5173");
    expect(
      validateManifest(devIcon.json, "http://localhost:5173", () => true, { allowDevOrigin: true })
        .ok,
    ).toBe(true);

    // NB-04: reject association tags with extra elements.
    const extraTagEl = JSON.parse(valid.json) as { association: { tags: string[][] } };
    extraTagEl.association.tags = [
      ["u", "https://app.example", "extra"],
      ["web", "https://app.example/start", "extra"],
      ["x", valid.digest, "extra"],
    ];
    expect(
      validateManifest(JSON.stringify(extraTagEl), "https://app.example", () => true),
    ).toMatchObject({
      ok: false,
      issues: expect.arrayContaining([
        expect.objectContaining({ code: ManifestIssueCode.AssociationOriginMismatch }),
        expect.objectContaining({ code: ManifestIssueCode.AssociationWebMismatch }),
        expect.objectContaining({ code: ManifestIssueCode.AssociationDigestMismatch }),
      ]),
    });
  });
});
