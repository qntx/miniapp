import { constants } from "node:fs";
import { open } from "node:fs/promises";

import { ManifestIssueCode, MAX_MANIFEST_BYTES, validateManifest } from "../manifest/index.ts";
import type { ManifestOptions, ManifestValidationResult } from "../manifest/index.ts";
import type { SignedNostrEvent } from "../protocol/index.ts";

class FileTypeError extends Error {
  override name = "FileTypeError";
}

/** Options for `validateManifestFile`. */
export type ValidateManifestFileOptions = ManifestOptions & {
  /** Override cryptographic verifier; defaults to dynamically importing `@qntx/nostr/core`. */
  readonly verifyEvent?: (event: SignedNostrEvent) => boolean;
};

/** Dynamically load `@qntx/nostr/core`'s `verifyEvent` (keeps universal subpaths zero-dep). */
export async function loadDefaultVerifyEvent(): Promise<(event: SignedNostrEvent) => boolean> {
  try {
    const nostr = (await import("@qntx/nostr/core")) as {
      verifyEvent: (event: SignedNostrEvent) => boolean;
    };
    return nostr.verifyEvent;
  } catch {
    throw new Error(
      "Optional peer dependency @qntx/nostr is required for signature verification. Install @qntx/nostr@^0.19.3 or pass a custom verifyEvent.",
    );
  }
}

/** Read a regular file bounded to `MAX_MANIFEST_BYTES + 1` bytes without blocking on FIFOs. */
export async function readBoundedManifestFile(path: string): Promise<
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false;
      readonly code: typeof ManifestIssueCode.TooLarge | typeof ManifestIssueCode.InvalidJson;
      readonly reason: string;
    }
> {
  // oxlint-disable-next-line eslint/no-bitwise -- open nonblocking so FIFOs cannot stall before stat
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile()) {
      throw new FileTypeError("Expected a regular file");
    }
    const bytes = new Uint8Array(MAX_MANIFEST_BYTES + 1);
    let size = 0;
    while (size < bytes.length) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- short reads determine the next offset
      const { bytesRead } = await file.read(bytes, size, bytes.length - size);
      if (bytesRead === 0) {
        break;
      }
      size += bytesRead;
    }
    if (size > MAX_MANIFEST_BYTES) {
      return {
        ok: false,
        code: ManifestIssueCode.TooLarge,
        reason: "Manifest exceeds 65536 bytes",
      };
    }
    try {
      return {
        ok: true,
        text: new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)),
      };
    } catch {
      return { ok: false, code: ManifestIssueCode.InvalidJson, reason: "Expected UTF-8 text" };
    }
  } finally {
    await file.close();
  }
}

/** Validate a manifest JSON file from disk against `origin`. */
export async function validateManifestFile(
  path: string,
  origin: string,
  opts?: ValidateManifestFileOptions,
): Promise<ManifestValidationResult> {
  const read = await readBoundedManifestFile(path);
  if (!read.ok) {
    return { ok: false, issues: [{ code: read.code, path: "", reason: read.reason }] };
  }
  const verifyEvent = opts?.verifyEvent ?? (await loadDefaultVerifyEvent());
  return validateManifest(read.text, origin, verifyEvent, opts);
}

export { FileTypeError };
