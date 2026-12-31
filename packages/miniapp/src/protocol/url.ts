import { isPrivateHostName } from "./internal.ts";

const CUSTOM_ORIGIN_RE = /^[a-z][a-z\d+.-]*:\/\/([a-z\d.-]+)(?::([1-9]\d{0,4}))?$/;
const DISALLOWED_HOST_SCHEME_RE = /^(?:ws|wss|ftp|file|blob|data|javascript|about|mailto|tel):/i;
const IPV4_RE = /^(?:\d+\.){3}\d+$/;
const ALL_DIGITS_RE = /^\d+$/;
const DNS_LABEL_RE = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i;

/** Parse a URL without ES2024 `URL.parse` (safe on Hermes V1 and iOS < 18). */
export function parseUrl(input: string, base?: string | URL): URL | undefined {
  try {
    return base === undefined ? new URL(input) : new URL(input, base);
  } catch {
    return undefined;
  }
}

/** Dotted DNS syntax for a canonical hostname (excludes IPv4 literals and bare labels). */
export function isDottedHostname(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > 253 || !hostname.includes(".")) {
    return false;
  }
  if (IPV4_RE.test(hostname)) {
    return false;
  }
  return hostname.split(".").every((label) => DNS_LABEL_RE.test(label));
}

/** Whether `value` is a canonical public HTTPS URL without credentials or private/local hosts. */
export function isPublicHttpsUrl(value: string): boolean {
  if (value.length === 0 || value.length > 2048) {
    return false;
  }
  const url = parseUrl(value);
  return (
    url !== undefined &&
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    isDottedHostname(url.hostname) &&
    !isPrivateHostName(url.hostname)
  );
}

/**
 * Validate an exact serialized host origin across all runtimes.
 *
 * `https?://` origins are checked via `new URL(value).origin === value`. Non-host schemes (`ws:`,
 * `wss:`, `ftp:`, `file:`, `blob:`, `data:`, `javascript:`, `about:`, `mailto:`, `tel:`) are
 * rejected. Custom standard-style desktop schemes such as `app://meowl` or `tauri://localhost`
 * require `"localhost"` or valid DNS labels (excluding numeric IPv4 octets and empty labels).
 */
export function isExactHostOrigin(value: string): boolean {
  if (value === "" || value === "null" || DISALLOWED_HOST_SCHEME_RE.test(value)) {
    return false;
  }
  if (/^https?:\/\//i.test(value)) {
    return parseUrl(value)?.origin === value;
  }
  const match = CUSTOM_ORIGIN_RE.exec(value);
  if (match === null) {
    return false;
  }
  const [, host = "", port] = match;
  if (host.length === 0 || host.length > 253) {
    return false;
  }
  if (host !== "localhost") {
    const labels = host.split(".");
    const last = labels.at(-1) ?? "";
    if (ALL_DIGITS_RE.test(last) || !labels.every((label) => DNS_LABEL_RE.test(label))) {
      return false;
    }
  }
  if (port !== undefined) {
    const parsed = Number(port);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
      return false;
    }
  }
  return true;
}
