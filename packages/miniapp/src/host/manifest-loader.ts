import { MAX_MANIFEST_BYTES, validateManifest } from "../manifest/index.ts";
import type { ManifestOptions } from "../manifest/index.ts";
import { MINIAPP_MANIFEST_PATH, parseUrl } from "../protocol/index.ts";
import type { MiniAppCapability, MiniAppPlatform, SignedNostrEvent } from "../protocol/index.ts";
import { classifyMiniAppNavigation, parseMiniAppOrigin } from "./origin.ts";
import type { ParseMiniAppOriginOptions } from "./origin.ts";

const MANIFEST_CACHE_TTL_MS = 3_600_000;
const MANIFEST_CACHE_MAX_ENTRIES = 32;
const LAUNCH_PATH_RE = /^\/(?!\/)[^\\\p{Cc}]*$/u;
const MAX_LAUNCH_PATH_LENGTH = 512;

/** Verified miniapp manifest snapshot cached by the host loader. */
export type VerifiedMiniApp = {
  readonly status: "verified";
  readonly verifiedAt: number;
  readonly origin: string;
  readonly startUrl: string;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly splashBackgroundColor: string;
  readonly platforms: ReadonlyArray<MiniAppPlatform>;
  readonly requiredCapabilities: ReadonlyArray<MiniAppCapability>;
  readonly nostrKinds: ReadonlyArray<number>;
  readonly minHostVersion?: string;
  readonly ageRating?: string;
  readonly developerPubkey: string;
};

/** Outcome of loading and verifying a miniapp manifest. */
export type ManifestLoadResult =
  | VerifiedMiniApp
  | { readonly status: "invalid-origin" | "invalid-manifest" | "network-error" | "superseded" };

/** Launch handle returned synchronously by `ManifestLoader.open`. */
export type ManifestLaunch = {
  readonly cached: VerifiedMiniApp | undefined;
  readonly refresh: Promise<ManifestLoadResult>;
};

/** Bounded per-origin manifest loader with abort/supersede semantics. */
export type ManifestLoader = {
  readonly open: (rawOrigin: string) => ManifestLaunch;
  readonly cancel: () => void;
};

/** Host-provided bounded fetch response for `createManifestLoader`. */
export type ManifestFetchResult =
  | { readonly kind: "ok"; readonly bytes: Uint8Array }
  | { readonly kind: "refused" }
  | { readonly kind: "error" };

/** Dependencies for `createManifestLoader`. */
export type ManifestLoaderOptions = ParseMiniAppOriginOptions &
  ManifestOptions & {
    readonly fetchManifest: (
      url: string,
      opts: { readonly signal: AbortSignal; readonly maxBytes: number },
    ) => Promise<ManifestFetchResult>;
    readonly verifyEvent: (event: SignedNostrEvent) => boolean;
    readonly manifestPath?: string;
    readonly now?: () => number;
  };

/** Whether a cached verified manifest is still within the 1-hour freshness window. */
export function isFresh(site: VerifiedMiniApp, now: number): boolean {
  const age = now - site.verifiedAt;
  return age >= 0 && age < MANIFEST_CACHE_TTL_MS;
}

/** Resolve an optional relative launch `?path=` strictly within the verified miniapp origin. */
export function resolveMiniAppLaunchUrl(site: VerifiedMiniApp, path?: string): string {
  if (path === undefined || path.length > MAX_LAUNCH_PATH_LENGTH || !LAUNCH_PATH_RE.test(path)) {
    return site.startUrl;
  }
  const candidate = parseUrl(path, site.origin);
  if (candidate === undefined) {
    return site.startUrl;
  }
  const classified = classifyMiniAppNavigation(site.origin, candidate.href);
  return classified.kind === "same-origin" ? classified.url : site.startUrl;
}

/** Bounded LRU-like per-origin manifest loader. Opening or cancelling supersedes prior refreshes. */
export function createManifestLoader(options: ManifestLoaderOptions): ManifestLoader {
  const now = options.now ?? Date.now;
  const manifestPath = options.manifestPath ?? MINIAPP_MANIFEST_PATH;
  const cache = new Map<string, VerifiedMiniApp>();
  let pending: AbortController | undefined;

  function cancel(): void {
    pending?.abort();
    pending = undefined;
  }

  function fresh(origin: string): VerifiedMiniApp | undefined {
    const entry = cache.get(origin);
    if (entry === undefined) {
      return undefined;
    }
    if (!isFresh(entry, now())) {
      cache.delete(origin);
      return undefined;
    }
    return entry;
  }

  function remember(entry: VerifiedMiniApp): VerifiedMiniApp {
    cache.delete(entry.origin);
    cache.set(entry.origin, entry);
    if (cache.size > MANIFEST_CACHE_MAX_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) {
        cache.delete(oldest);
      }
    }
    return entry;
  }

  function invalidate(origin: string): ManifestLoadResult {
    cache.delete(origin);
    return { status: "invalid-manifest" };
  }

  async function refresh(origin: string, signal: AbortSignal): Promise<ManifestLoadResult> {
    let fetched: ManifestFetchResult;
    try {
      fetched = await options.fetchManifest(`${origin}${manifestPath}`, {
        signal,
        maxBytes: MAX_MANIFEST_BYTES,
      });
    } catch {
      if (signal.aborted) {
        return { status: "superseded" };
      }
      return fresh(origin) ?? { status: "network-error" };
    } finally {
      if (!signal.aborted) {
        pending = undefined;
      }
    }

    if (signal.aborted) {
      return { status: "superseded" };
    }
    if (fetched.kind === "refused") {
      return invalidate(origin);
    }
    if (fetched.kind === "error") {
      return fresh(origin) ?? { status: "network-error" };
    }
    if (fetched.bytes.byteLength > MAX_MANIFEST_BYTES) {
      return invalidate(origin);
    }

    try {
      const body = new TextDecoder("utf-8", { fatal: true }).decode(fetched.bytes);
      const result = validateManifest(body, origin, options.verifyEvent, options);
      if (
        !result.ok ||
        classifyMiniAppNavigation(origin, result.startUrl, options).kind !== "same-origin"
      ) {
        return invalidate(origin);
      }
      const { manifest } = result;
      return remember(
        Object.freeze({
          status: "verified",
          verifiedAt: now(),
          origin,
          startUrl: result.startUrl,
          name: manifest.name,
          description: manifest.description,
          icon: manifest.icon,
          splashBackgroundColor: manifest.splashBackgroundColor,
          platforms: Object.freeze([...manifest.platforms]),
          requiredCapabilities: Object.freeze([...manifest.requiredCapabilities]),
          nostrKinds: Object.freeze([...manifest.nostrKinds]),
          ...(manifest.minHostVersion === undefined
            ? {}
            : { minHostVersion: manifest.minHostVersion }),
          ...(manifest.ageRating === undefined ? {} : { ageRating: manifest.ageRating }),
          developerPubkey: manifest.association.pubkey,
        }),
      );
    } catch {
      return invalidate(origin);
    }
  }

  function open(rawOrigin: string): ManifestLaunch {
    cancel();
    const origin = parseMiniAppOrigin(rawOrigin, options);
    if (origin === undefined) {
      return { cached: undefined, refresh: Promise.resolve({ status: "invalid-origin" }) };
    }
    const controller = new AbortController();
    pending = controller;
    return { cached: fresh(origin), refresh: refresh(origin, controller.signal) };
  }

  return { open, cancel };
}
