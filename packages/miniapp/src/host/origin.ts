import { isDottedHostname, parseUrl } from "../protocol/index.ts";

/** Options for host-side miniapp origin validation (no bundled `tldts` dependency). */
export type ParseMiniAppOriginOptions = {
  /** Allow `http://localhost[:port]` and `http://127.0.0.1[:port]` for local development. */
  readonly allowDevOrigin?: boolean;
  /** Hostnames and subdomains reserved by the host (never mountable as miniapps). */
  readonly excludedHostSuffixes?: ReadonlyArray<string>;
  /** Blocked domains or subdomains (e.g. phishing blocklist). */
  readonly blockedDomains?: ReadonlyArray<string>;
  /** Optional Public Suffix List callback (e.g. backed by `tldts` in the consuming host). */
  readonly isRegistrableDomain?: (hostname: string) => boolean;
  /** Optional private/internal hostname check (IPv4/IPv6/local domains). */
  readonly isPrivateHost?: (hostname: string) => boolean;
};

/** Options for navigation and subframe checks. */
export type SubframeUrlOptions = {
  readonly allowDevOrigin?: boolean;
  readonly isPrivateHost?: (hostname: string) => boolean;
};

/** Navigation target classification returned by `classifyMiniAppNavigation`. */
export type MiniAppNavigationDecision =
  | { readonly kind: "nostr"; readonly uri: string }
  | { readonly kind: "same-origin"; readonly url: string }
  | { readonly kind: "external"; readonly url: string }
  | { readonly kind: "blocked" };

const ORIGIN_SHAPE_RE = /^https?:\/\/[^/?#@\\\s\p{Cc}]+\/?$/iu;
const DEV_ORIGIN_RE = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\/?$/i;
const DEFAULT_PRIVATE_HOST_RE =
  /^(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|0\.0\.0\.0|\[::1?\]|\[fc[0-9a-f]{2}:.*\]|\[fd[0-9a-f]{2}:.*\]|\[fe80:.*\])$|(?:^|\.)(?:local|localhost|internal|home\.arpa|onion)$/i;
const NOSTR_URI_RE = /^nostr:(?:npub|nprofile|note|nevent|naddr)1[02-9ac-hj-np-z]{6,}$/i;

const defaultIsPrivateHost = (hostname: string): boolean => DEFAULT_PRIVATE_HOST_RE.test(hostname);

function matchesSuffix(hostname: string, list: ReadonlyArray<string> | undefined): boolean {
  if (list === undefined || list.length === 0) {
    return false;
  }
  const lower = hostname.toLowerCase();
  return list.some((entry) => {
    const suffix = entry.toLowerCase().replace(/^\.+/, "");
    return suffix !== "" && (lower === suffix || lower.endsWith(`.${suffix}`));
  });
}

function canonicalHttpUrl(raw: string): URL | undefined {
  if (raw === "" || /[\s\p{Cc}\\]/u.test(raw)) {
    return undefined;
  }
  const url = parseUrl(raw);
  if (url === undefined || (url.protocol !== "https:" && url.protocol !== "http:")) {
    return undefined;
  }
  if (url.username !== "" || url.password !== "") {
    return undefined;
  }
  return url;
}

/** Validate and return a canonical miniapp site origin, or `undefined`. */
export function parseMiniAppOrigin(
  raw: string,
  options?: ParseMiniAppOriginOptions,
): string | undefined {
  if (!ORIGIN_SHAPE_RE.test(raw)) {
    return undefined;
  }
  const url = canonicalHttpUrl(raw);
  if (url === undefined) {
    return undefined;
  }
  if (options?.allowDevOrigin === true && DEV_ORIGIN_RE.test(raw)) {
    return url.origin;
  }
  const isPrivateHost = options?.isPrivateHost ?? defaultIsPrivateHost;
  if (
    url.protocol !== "https:" ||
    url.port !== "" ||
    !isDottedHostname(url.hostname) ||
    isPrivateHost(url.hostname) ||
    matchesSuffix(url.hostname, options?.excludedHostSuffixes) ||
    matchesSuffix(url.hostname, options?.blockedDomains)
  ) {
    return undefined;
  }
  if (options?.isRegistrableDomain !== undefined && !options.isRegistrableDomain(url.hostname)) {
    return undefined;
  }
  return url.origin;
}

/** Classify an absolute navigation target before the container commits navigation. */
export function classifyMiniAppNavigation(
  origin: string,
  target: string,
  options?: SubframeUrlOptions,
): MiniAppNavigationDecision {
  if (NOSTR_URI_RE.test(target)) {
    return { kind: "nostr", uri: target };
  }
  const url = canonicalHttpUrl(target);
  if (url === undefined) {
    return { kind: "blocked" };
  }
  if (url.origin === origin) {
    return { kind: "same-origin", url: url.href };
  }
  const isPrivateHost = options?.isPrivateHost ?? defaultIsPrivateHost;
  if (url.protocol === "https:" && !isPrivateHost(url.hostname)) {
    return { kind: "external", url: url.href };
  }
  return { kind: "blocked" };
}

/**
 * Whether a nested miniapp subframe may load `target`: `about:blank`, `about:srcdoc` (required by
 * `<iframe srcdoc>` on iOS WKWebView), non-private `https:`, or dev loopback when opted in.
 */
export function isAllowedMiniAppSubframeUrl(
  target: string,
  options?: boolean | SubframeUrlOptions,
): boolean {
  if (target === "about:blank" || target === "about:srcdoc") {
    return true;
  }
  const allowDevOrigin = typeof options === "boolean" ? options : options?.allowDevOrigin === true;
  const isPrivateHost =
    typeof options === "object"
      ? (options.isPrivateHost ?? defaultIsPrivateHost)
      : defaultIsPrivateHost;
  const url = canonicalHttpUrl(target);
  if (url === undefined) {
    return false;
  }
  if (url.protocol === "https:") {
    return !isPrivateHost(url.hostname);
  }
  return (
    allowDevOrigin &&
    url.protocol === "http:" &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost")
  );
}
