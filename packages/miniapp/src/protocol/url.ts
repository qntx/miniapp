const CUSTOM_ORIGIN_RE = /^[a-z][a-z\d+.-]*:\/\/[a-z\d](?:[a-z\d.-]*[a-z\d])?(?::([1-9]\d{0,4}))?$/;
const IPV4_RE = /^(?:\d+\.){3}\d+$/;
const DNS_LABEL_RE = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i;
const PRIVATE_SUFFIX_RE = /(?:^|\.)(?:local|localhost|internal|home\.arpa|onion)$/i;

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

/** Whether `value` is a canonical public HTTPS URL without credentials or local suffixes. */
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
    !PRIVATE_SUFFIX_RE.test(url.hostname)
  );
}

/**
 * Validate an exact serialized host origin across all runtimes.
 *
 * `https?://` origins are checked via `new URL(value).origin === value`. Custom standard-style
 * desktop schemes such as `app://meowl` or `tauri://localhost` are validated syntactically because
 * browsers outside Electron serialize non-special schemes as `"null"`.
 */
export function isExactHostOrigin(value: string): boolean {
  if (value === "" || value === "null") {
    return false;
  }
  if (/^https?:\/\//i.test(value)) {
    return parseUrl(value)?.origin === value;
  }
  const match = CUSTOM_ORIGIN_RE.exec(value);
  if (match === null) {
    return false;
  }
  const [, port] = match;
  if (port !== undefined) {
    const parsed = Number(port);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) {
      return false;
    }
  }
  return true;
}
