// Internal shared helpers across miniapp layers (not part of the public protocol API).

// oxlint-disable typescript/no-inferrable-types -- required by isolatedDeclarations (TS9010) for exported RegExp literals
/** Strict lowercase UUIDv4 document identifier pattern. */
export const DOC_RE: RegExp =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Strict lowercase 64-character hex pattern (NIP-01 IDs, pubkeys, SHA-256 digests). */
export const HEX64_RE: RegExp = /^[0-9a-f]{64}$/;

/** Strict lowercase 128-character hex pattern (NIP-01 Schnorr signatures). */
export const HEX128_RE: RegExp = /^[0-9a-f]{128}$/;

/** Rejects control, BiDi format, and line/paragraph separator characters in display titles/names. */
export const NAME_FORBIDDEN_RE: RegExp = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

/** Rejects BiDi format and non-whitespace C0/C1 control characters in descriptions/bodies. */
export const DESC_FORBIDDEN_RE: RegExp =
  // oxlint-disable-next-line eslint/no-control-regex -- intentionally rejects C0/C1 control characters
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\p{Cf}]/u;

/** Strict `http(s)://host[:port][/]` shape check for origin strings. */
export const ORIGIN_SHAPE_RE: RegExp = /^https?:\/\/[^/?#@\\\s\p{Cc}]+\/?$/iu;

/** Reserved local/internal DNS suffixes. */
export const PRIVATE_SUFFIX_RE: RegExp = /(?:^|\.)(?:local|localhost|internal|home\.arpa|onion)$/i;
// oxlint-enable typescript/no-inferrable-types

const IPV4_QUAD_RE = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/;
const NUMERIC_HOST_RE = /^(?:\d+|0x[0-9a-f]+)$/;
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/;

/** Narrow unknown value to a non-null, non-array object. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `value` has only keys listed in `allowed`. */
export const hasOnlyKeys = (
  value: Record<string, unknown>,
  allowed: ReadonlyArray<string>,
): boolean => Object.keys(value).every((key) => allowed.includes(key));

/** Whether `value` has the exact own-key set `keys`. */
export const exactKeys = (value: Record<string, unknown>, keys: ReadonlyArray<string>): boolean => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
};

/** Lowercase hostname with any trailing DNS root dots removed. */
export const stripTrailingDots = (hostname: string): string =>
  hostname.toLowerCase().replace(/\.+$/, "");

function parseIpv4Octets(text: string): readonly [number, number, number, number] | undefined {
  const match = IPV4_QUAD_RE.exec(text);
  if (match === null) {
    return undefined;
  }
  const a = Number(match[1]);
  const b = Number(match[2]);
  const c = Number(match[3]);
  const d = Number(match[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) {
    return undefined;
  }
  return [a, b, c, d];
}

function isPrivateIpv4(octets: readonly [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0 || a === 10 || a === 127 || a >= 224) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 192 && b === 0 && (c === 0 || c === 2)) {
    return true;
  }
  return a === 198 && (b === 18 || b === 19);
}

function expandIpv6Part(part: string): string[] | undefined {
  if (part === "") {
    return [];
  }
  const tokens = part.split(":");
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? "";
    if (token.includes(".")) {
      if (i !== tokens.length - 1) {
        return undefined;
      }
      const v4 = parseIpv4Octets(token);
      if (v4 === undefined) {
        return undefined;
      }
      out.push((v4[0] * 256 + v4[1]).toString(16), (v4[2] * 256 + v4[3]).toString(16));
    } else if (HEX_GROUP_RE.test(token)) {
      out.push(token);
    } else {
      return undefined;
    }
  }
  return out;
}

function parseIpv6Groups(raw: string): number[] | undefined {
  const halves = raw.split("::");
  if (halves.length > 2) {
    return undefined;
  }
  const left = expandIpv6Part(halves[0] ?? "");
  if (left === undefined) {
    return undefined;
  }
  if (halves.length === 1) {
    return left.length === 8 ? left.map((g) => Number.parseInt(g, 16)) : undefined;
  }
  const right = expandIpv6Part(halves[1] ?? "");
  if (right === undefined || left.length + right.length >= 8) {
    return undefined;
  }
  const zeros = Array.from({ length: 8 - left.length - right.length }, () => "0");
  return [...left, ...zeros, ...right].map((g) => Number.parseInt(g, 16));
}

function isPrivateIpv6(raw: string): boolean {
  const groups = parseIpv6Groups(raw);
  if (groups === undefined) {
    return true;
  }
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0] = groups;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && (g5 === 0 || g5 === 0xffff)) {
    return true;
  }
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return true;
  }
  if (g0 === 0x0064 && g1 === 0xff9b) {
    return true;
  }
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return true;
  }
  return g0 >= 0xfc00;
}

/**
 * Default private/loopback/link-local/metadata/special-use host matcher. Normalizes trailing dots
 * and parses IPv4/IPv6 literals (including IPv4-mapped IPv6, NAT64, CGNAT, ULA, `fe80::/10`, and
 * multicast). Unparseable IP literals fail closed.
 */
export function isPrivateHostName(hostname: string): boolean {
  const clean = stripTrailingDots(hostname);
  if (clean === "" || clean === "localhost" || PRIVATE_SUFFIX_RE.test(clean)) {
    return true;
  }
  if (NUMERIC_HOST_RE.test(clean)) {
    return true;
  }
  if (IPV4_QUAD_RE.test(clean)) {
    const octets = parseIpv4Octets(clean);
    return octets === undefined ? true : isPrivateIpv4(octets);
  }
  const unbracketed = clean.startsWith("[") && clean.endsWith("]") ? clean.slice(1, -1) : clean;
  if (unbracketed.includes(":")) {
    return isPrivateIpv6(unbracketed);
  }
  return false;
}
