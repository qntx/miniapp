import {
  ASSOCIATION_EVENT_KIND,
  computeManifestDigest,
  validateManifest,
} from "../manifest/index.ts";
import type { ManifestOptions } from "../manifest/index.ts";
import { parseUrl } from "../protocol/index.ts";
import type { SignedNostrEvent, UnsignedNostrEvent } from "../protocol/index.ts";
import { loadDefaultVerifyEvent } from "./validate.ts";

/** Options for `signManifest`. */
export type SignManifestOptions = ManifestOptions & {
  /** Override signing (defaults to dynamically importing `@qntx/nostr/core` `finalizeEvent`). */
  readonly signEvent?: (event: UnsignedNostrEvent) => SignedNostrEvent;
  /** Override verification (defaults to dynamically importing `@qntx/nostr/core` `verifyEvent`). */
  readonly verifyEvent?: (event: SignedNostrEvent) => boolean;
  /** 32-byte hex secret key used when `signEvent` is omitted. */
  readonly secretKeyHex?: string;
  /** Override `created_at` Unix timestamp in seconds (for deterministic signing/tests). */
  readonly createdAt?: number;
};

type NostrCoreModule = {
  finalizeEvent: (event: UnsignedNostrEvent, secretKey: Uint8Array) => SignedNostrEvent;
  hexToBytes: (hex: string) => Uint8Array;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

async function loadSigner(
  secretKeyHex: string,
): Promise<(event: UnsignedNostrEvent) => SignedNostrEvent> {
  if (!/^[0-9a-f]{64}$/i.test(secretKeyHex)) {
    throw new Error("Secret key must be a 64-character hex string");
  }
  let nostr: NostrCoreModule;
  try {
    nostr = await import("@qntx/nostr/core");
  } catch {
    throw new Error(
      "Optional peer dependency @qntx/nostr is required for manifest signing. Install @qntx/nostr@^0.19.3 or pass a custom signEvent.",
    );
  }
  const secretKey = nostr.hexToBytes(secretKeyHex);
  return (event) => nostr.finalizeEvent(event, secretKey);
}

/**
 * Sign a raw manifest JSON document with an ephemeral `kind:27236` association event binding `["u",
 * origin]`, `["web", startUrl]`, and `["x", "<rfc8785-jcs-sha256>"]` computed over the raw object
 * minus `"association"` (preserving all unknown future fields).
 */
export async function signManifest(
  input: string,
  origin: string,
  options: SignManifestOptions,
): Promise<string> {
  const site = parseUrl(origin);
  if (site === undefined) {
    throw new TypeError("Invalid origin URL");
  }
  const raw: unknown = JSON.parse(input);
  if (!isRecord(raw)) {
    throw new TypeError("Manifest must be a JSON object");
  }
  const { entry } = raw;
  if (typeof entry !== "string" || /[\\\p{Cc}]/u.test(entry) || entry.startsWith("//")) {
    throw new TypeError("Manifest entry must be a valid same-origin path or URL");
  }
  const start = parseUrl(entry, site);
  if (start === undefined || start.origin !== site.origin || start.protocol !== site.protocol) {
    throw new TypeError("Manifest entry origin does not match site origin");
  }

  const unsignedManifest: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key !== "association") {
      unsignedManifest[key] = value;
    }
  }
  const digest = computeManifestDigest(unsignedManifest);
  const signEvent =
    options.signEvent ??
    (options.secretKeyHex === undefined ? undefined : await loadSigner(options.secretKeyHex));
  if (signEvent === undefined) {
    throw new Error("Provide signEvent or secretKeyHex to sign a manifest");
  }

  const association = signEvent({
    kind: ASSOCIATION_EVENT_KIND,
    created_at: options.createdAt ?? Math.floor(Date.now() / 1000),
    tags: [
      ["u", site.origin],
      ["web", start.href],
      ["x", digest],
    ],
    content: "",
  });

  const signedJson = `${JSON.stringify({ ...unsignedManifest, association }, null, 2)}\n`;
  const verifyEvent = options.verifyEvent ?? (await loadDefaultVerifyEvent());
  const verified = validateManifest(signedJson, site.origin, verifyEvent, options);
  if (!verified.ok) {
    const [first] = verified.issues;
    throw new Error(
      `Signed manifest failed validation: ${first === undefined ? "unknown error" : `${first.code} ${first.path}: ${first.reason}`}`,
    );
  }
  return signedJson;
}
