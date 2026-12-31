import {
  classifySignKind,
  isAllowedMiniAppSubframeUrl,
  validateNip98Request,
} from "../../src/host/index.ts";
import { createMiniAppClient, installMiniAppGlobals } from "../../src/index.ts";
import {
  ASSOCIATION_EVENT_KIND,
  canonicalizeJson,
  computeManifestDigest,
  sha256Hex,
  validateManifest,
} from "../../src/manifest/index.ts";
import {
  encodeMessage,
  isExactHostOrigin,
  MINIAPP_MANIFEST_PATH,
  parseRequest,
  parseUrl,
  reviveBytes,
} from "../../src/protocol/index.ts";
import { createMockHost } from "../../src/testing/index.ts";

function assert(condition: boolean, message: string): void {
  if (!condition) {
    throw new Error(message);
  }
}

/** Exercise every universal subpath inside bare Hermes V1 and under the pure-JS UTF-8 shim. */
export function runSmoke(): void {
  assert(MINIAPP_MANIFEST_PATH === "/.well-known/miniapp.json", "manifest path mismatch");
  // Bare Hermes CLI lacks RN's URL polyfill: verify parseUrl fails closed without throwing.
  const parsedUrl = parseUrl("https://app.example/path");
  assert(
    typeof globalThis.URL === "function"
      ? parsedUrl?.origin === "https://app.example"
      : parsedUrl === undefined,
    "parseUrl mismatch",
  );
  assert(isExactHostOrigin("app://meowl"), "custom scheme origin failed");
  assert(!isExactHostOrigin("null"), "null origin should fail");

  const doc = "11111111-1111-4111-8111-111111111111";
  const encoded = encodeMessage({
    qntx: 1,
    doc,
    id: 1,
    provider: "solana",
    method: "signMessage",
    params: { bytes: new Uint8Array([0xde, 0xad, 0xbe, 0xef]) },
  });
  const parsed = parseRequest(encoded);
  assert(parsed !== undefined && parsed.id === 1, "parseRequest failed");
  const revived = reviveBytes(parsed?.params) as { bytes: Uint8Array };
  assert(
    revived.bytes instanceof Uint8Array && revived.bytes[0] === 0xde && revived.bytes[3] === 0xef,
    "reviveBytes failed",
  );

  // Exercises TextEncoder + TextDecoder + FIPS 180-4 SHA-256 + RFC 8785 JCS.
  assert(
    sha256Hex(new TextEncoder().encode("abc")) ===
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    "sha256 mismatch",
  );
  assert(canonicalizeJson({ b: 1, a: 2 }) === '{"a":2,"b":1}', "JCS mismatch");
  assert(
    new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array([0x6f, 0x6b])) === "ok",
    "decoder failed",
  );

  const rawManifest = {
    version: 1,
    name: "Smoke App",
    description: "Hermes V1 test",
    icon: "https://app.example/icon.png",
    splashBackgroundColor: "#000000",
    entry: "/start",
    platforms: ["web"],
    requiredCapabilities: ["nostr:identity"],
    nostrKinds: [1, 30078],
    futureField: { nested: true },
  };
  const digest = computeManifestDigest(rawManifest);
  assert(digest.length === 64, "digest length mismatch");
  assert(!validateManifest("{}", "not-an-origin", () => true).ok, "invalid origin");

  if (typeof globalThis.URL === "function") {
    const fullManifest = JSON.stringify({
      ...rawManifest,
      association: {
        id: "0".repeat(64),
        pubkey: "1".repeat(64),
        created_at: 1_700_000_000,
        kind: ASSOCIATION_EVENT_KIND,
        tags: [
          ["u", "https://app.example"],
          ["web", "https://app.example/start"],
          ["x", digest],
        ],
        content: "",
        sig: "2".repeat(128),
      },
    });
    const validated = validateManifest(fullManifest, "https://app.example", () => true);
    assert(validated.ok && validated.digest === digest, "validateManifest failed");
    assert(
      validateNip98Request(
        { url: "https://app.example/auth", method: "POST" },
        "https://app.example",
      ).ok,
      "NIP-98 bodyless POST rejected",
    );
  }

  assert(
    classifySignKind({ nostrKinds: [30078] }, 30078, [["d", "app/state"]]) === "ask-once",
    "classifySignKind 30078 failed",
  );
  assert(isAllowedMiniAppSubframeUrl("about:srcdoc"), "about:srcdoc rejected");

  const mock = createMockHost({ origin: "app://meowl" });
  const client = createMiniAppClient({
    window: mock.window,
    allowedHostOrigins: ["app://meowl"],
    documentId: doc,
  });
  const target: { nostr?: Record<string, unknown>; webln?: Record<string, unknown> } = {};
  const uninstall = installMiniAppGlobals(client, target);
  assert(target.nostr !== undefined && !("nip04" in target.nostr), "nip04 leaked");
  assert(target.webln !== undefined, "webln missing");
  uninstall();
  client.dispose();
}
