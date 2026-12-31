// Pure-TS FIPS 180-4 SHA-256 and RFC 8785 JCS canonicalization (zero deps, Hermes V1-safe).

const K: ReadonlyArray<number> = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const rotr = (value: number, bits: number): number =>
  // oxlint-disable-next-line eslint/no-bitwise -- SHA-256 bit rotation
  (value >>> bits) | (value << (32 - bits));

const u32Hex = (value: number): string =>
  // oxlint-disable-next-line eslint/no-bitwise -- unsigned 32-bit conversion
  (value >>> 0).toString(16).padStart(8, "0");

/** Pure synchronous SHA-256 digest returning 64-character lowercase hex. */
export function sha256Hex(bytes: Uint8Array): string {
  // oxlint-disable eslint/no-bitwise -- FIPS 180-4 SHA-256 compression uses bitwise ops
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x1_00_00_00_00), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + (K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return (
    u32Hex(h0) +
    u32Hex(h1) +
    u32Hex(h2) +
    u32Hex(h3) +
    u32Hex(h4) +
    u32Hex(h5) +
    u32Hex(h6) +
    u32Hex(h7)
  );
  // oxlint-enable eslint/no-bitwise
}

const MAX_JSON_DEPTH = 64;
const utf16Compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function canonicalizeJsonInner(value: unknown, depth: number): string {
  if (depth > MAX_JSON_DEPTH) {
    throw new RangeError("Maximum JSON nesting depth exceeded");
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Non-finite numbers are not valid in RFC 8785 JSON");
    }
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value)) {
        throw new TypeError("Sparse arrays are not valid in RFC 8785 JSON");
      }
      parts.push(canonicalizeJsonInner(value[i], depth + 1));
    }
    return `[${parts.join(",")}]`;
  }
  if (typeof value === "object") {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== null && proto !== Object.prototype) {
      throw new TypeError("Non-plain objects are not valid in RFC 8785 JSON");
    }
    const entries = new Map<string, unknown>(Object.entries(value));
    const keys = [...entries.keys()].sort(utf16Compare);
    const parts: string[] = [];
    for (const key of keys) {
      const entry = entries.get(key);
      if (entry === undefined) {
        continue;
      }
      parts.push(`${JSON.stringify(key)}:${canonicalizeJsonInner(entry, depth + 1)}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new TypeError(`Unsupported JSON value type: ${typeof value}`);
}

/**
 * Serialize a JSON value according to RFC 8785 (JSON Canonicalization Scheme). Keys are sorted
 * lexicographically by UTF-16 code units; non-finite numbers, sparse arrays, and non-plain objects
 * throw `TypeError`; nesting beyond depth 64 throws `RangeError`.
 */
export function canonicalizeJson(value: unknown): string {
  return canonicalizeJsonInner(value, 0);
}

/**
 * Compute the RFC 8785 JCS SHA-256 digest of a raw manifest object with `"association"` removed
 * (before stripping unknown future fields). Uses `Object.fromEntries` so own `"__proto__"` keys are
 * preserved rather than invoking `Object.prototype.__proto__`.
 */
export function computeManifestDigest(rawManifest: Record<string, unknown>): string {
  const withoutAssociation = Object.fromEntries(
    Object.entries(rawManifest).filter(([key]) => key !== "association"),
  );
  const canonical = canonicalizeJson(withoutAssociation);
  return sha256Hex(new TextEncoder().encode(canonical));
}
