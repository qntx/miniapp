import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, test } from "vite-plus/test";

import { runCli, signManifest, validateManifestFile } from "../src/validate/index.ts";

const SYNTHETIC_SK = createHash("sha256").update("qntx-miniapp-cli-test-key").digest("hex");

const BASE_MANIFEST = {
  version: 1,
  name: "CLI Test App",
  description: "Testing validate and sign CLI",
  icon: "https://app.example/icon.png",
  splashBackgroundColor: "#112233",
  entry: "/start",
  platforms: ["web"],
  requiredCapabilities: ["nostr:identity"],
  nostrKinds: [1],
  futureField: { nested: [1, 2, 3] },
};

describe("validate and sign CLI", () => {
  test("signs with @qntx/nostr/core, preserves unknown future fields, and validates from disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "miniapp-validate-"));
    try {
      const unsignedPath = join(dir, "miniapp.json");
      writeFileSync(unsignedPath, JSON.stringify(BASE_MANIFEST, null, 2));

      const signed = await signManifest(JSON.stringify(BASE_MANIFEST), "https://app.example", {
        secretKeyHex: SYNTHETIC_SK,
        createdAt: 1_700_000_000,
      });
      const parsed = JSON.parse(signed) as Record<string, unknown>;
      expect(parsed["futureField"]).toStrictEqual({ nested: [1, 2, 3] });

      const out: string[] = [];
      const err: string[] = [];
      const io = {
        stdout: (line: string) => {
          out.push(line);
        },
        stderr: (line: string) => {
          err.push(line);
        },
      };

      // Sign missing env var fails cleanly
      await expect(
        runCli(["sign", unsignedPath, "--origin", "https://app.example"], io, { env: {} }),
      ).resolves.toBe(1);

      // Sign in-place via env var
      const signCode = await runCli(
        [
          "sign",
          unsignedPath,
          "--origin",
          "https://app.example",
          "--secret-key-env",
          "TEST_SK",
          "--write",
        ],
        io,
        { env: { TEST_SK: SYNTHETIC_SK } },
      );
      expect(signCode).toBe(0);
      expect(out.at(-1)).toContain("SIGNED");

      // Validate from disk
      const validated = await validateManifestFile(unsignedPath, "https://app.example");
      expect(validated.ok).toBe(true);

      const valCode = await runCli(
        ["validate", unsignedPath, "--origin", "https://app.example"],
        io,
      );
      expect(valCode).toBe(0);
      expect(out.at(-1)).toContain("OK https://app.example");

      // Bad origin fails validation with exit 1
      await expect(
        runCli(["validate", unsignedPath, "--origin", "https://other.example"], io),
      ).resolves.toBe(1);
      expect(err.join("\n")).toContain("ERROR association-origin-mismatch");

      // Directory instead of file fails with exit 1
      await expect(runCli(["validate", dir, "--origin", "https://app.example"], io)).resolves.toBe(
        1,
      );

      const bigPath = join(dir, "big.json");
      writeFileSync(bigPath, "a".repeat(70_000));
      const bigResult = await validateManifestFile(bigPath, "https://app.example");
      expect(bigResult.ok).toBe(false);

      const binPath = join(dir, "bin.json");
      writeFileSync(binPath, new Uint8Array([0xff, 0xfe]));
      const binResult = await validateManifestFile(binPath, "https://app.example");
      expect(binResult.ok).toBe(false);

      // Usage errors exit 2
      await expect(runCli([], io)).resolves.toBe(2);
      await expect(runCli(["validate"], io)).resolves.toBe(2);
      await expect(
        runCli(["validate", unsignedPath, "--origin", "https://app.example", "--bad"], io),
      ).resolves.toBe(2);
      await expect(runCli(["sign", unsignedPath], io)).resolves.toBe(2);
      await expect(runCli(["sign", unsignedPath, "--origin", "--bad"], io)).resolves.toBe(2);
      await expect(
        runCli(["sign", unsignedPath, "--origin", "https://app.example", "--secret-key-env"], io),
      ).resolves.toBe(2);
      await expect(
        runCli(["sign", unsignedPath, "--origin", "https://app.example", "--unknown"], io),
      ).resolves.toBe(2);
      await expect(
        runCli(["sign", join(dir, "missing.json"), "--origin", "https://app.example"], io, {
          env: { NOSTR_SECRET_KEY: SYNTHETIC_SK },
        }),
      ).resolves.toBe(1);
      await expect(
        runCli(["sign", bigPath, "--origin", "https://app.example"], io, {
          env: { NOSTR_SECRET_KEY: SYNTHETIC_SK },
        }),
      ).resolves.toBe(1);
      await expect(
        runCli(
          ["sign", unsignedPath, "--origin", "http://localhost:3000", "--allow-dev-origin"],
          io,
          { env: { NOSTR_SECRET_KEY: SYNTHETIC_SK } },
        ),
      ).resolves.toBe(0);
      await expect(
        runCli(["sign", unsignedPath, "--origin", "http://localhost:3000"], io, {
          env: { NOSTR_SECRET_KEY: SYNTHETIC_SK },
        }),
      ).resolves.toBe(1);

      // Direct signManifest error paths
      await expect(signManifest("{}", "not-a-url", { secretKeyHex: SYNTHETIC_SK })).rejects.toThrow(
        TypeError,
      );
      await expect(
        signManifest("[]", "https://app.example", { secretKeyHex: SYNTHETIC_SK }),
      ).rejects.toThrow(TypeError);
      await expect(
        signManifest(JSON.stringify({ entry: "//evil" }), "https://app.example", {
          secretKeyHex: SYNTHETIC_SK,
        }),
      ).rejects.toThrow(TypeError);
      await expect(
        signManifest(JSON.stringify({ entry: "https://other.example" }), "https://app.example", {
          secretKeyHex: SYNTHETIC_SK,
        }),
      ).rejects.toThrow(TypeError);
      await expect(
        signManifest(JSON.stringify(BASE_MANIFEST), "https://app.example", {}),
      ).rejects.toThrow("Provide signEvent or secretKeyHex");
      await expect(
        signManifest(JSON.stringify(BASE_MANIFEST), "https://app.example", { secretKeyHex: "bad" }),
      ).rejects.toThrow("64-character hex");

      // B-01: signManifest preserves top-level __proto__ in JCS digest and catches tampering.
      const withProtoJson = JSON.stringify(BASE_MANIFEST).replace(
        /\}$/,
        ',"__proto__":{"role":"v1"}}',
      );
      const signedProto = await signManifest(withProtoJson, "https://app.example", {
        secretKeyHex: SYNTHETIC_SK,
        createdAt: 1_700_000_000,
      });
      const protoFile = join(dir, "proto.json");
      writeFileSync(protoFile, signedProto);
      const protoValidated = await validateManifestFile(protoFile, "https://app.example");
      expect(protoValidated.ok).toBe(true);
      expect(signedProto).toContain('"__proto__"');
      const tamperedProtoFile = join(dir, "proto-tampered.json");
      writeFileSync(tamperedProtoFile, signedProto.replace('"role": "v1"', '"role": "evil"'));
      const tamperedProtoRes = await validateManifestFile(tamperedProtoFile, "https://app.example");
      expect(tamperedProtoRes.ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("built dist/cli.mjs carries Node shebang and executes cleanly under node", () => {
    const cliPath = resolve(import.meta.dirname, "../dist/cli.mjs");
    const [firstLine] = readFileSync(cliPath, "utf8").split("\n");
    expect(firstLine).toBe("#!/usr/bin/env node");

    const dir = mkdtempSync(join(tmpdir(), "miniapp-node-cli-"));
    try {
      const file = join(dir, "miniapp.json");
      writeFileSync(file, JSON.stringify(BASE_MANIFEST));
      const signed = execFileSync(
        "node",
        [
          cliPath,
          "sign",
          file,
          "--origin",
          "https://app.example",
          "--secret-key-env",
          "MINIAPP_SK",
        ],
        { encoding: "utf8", env: { ...process.env, MINIAPP_SK: SYNTHETIC_SK } },
      );
      writeFileSync(file, signed);
      const output = execFileSync(
        "node",
        [cliPath, "validate", file, "--origin", "https://app.example"],
        { encoding: "utf8" },
      );
      expect(output).toContain("OK https://app.example");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
