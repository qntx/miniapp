import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import * as fc from "fast-check";
import { describe, expect, test } from "vite-plus/test";

import {
  createDocumentId,
  encodeMessage,
  EVENTS,
  isDottedHostname,
  isExactHostOrigin,
  isPublicHttpsUrl,
  isSignedNostrEvent,
  isUnsignedNostrEvent,
  MAX_MESSAGE_BYTES,
  MINIAPP_MANIFEST_PATH,
  MINIAPP_PROTOCOL_VERSION,
  MiniAppErrorCode,
  parseReply,
  parseRequest,
  parseUrl,
  PROVIDERS,
  reviveBytes,
  utf8ByteLength,
  validateEventData,
  validateMethodParams,
  validateMethodResult,
  validateTypedRequest,
} from "../src/protocol/index.ts";

const DOC = "11111111-1111-4111-8111-111111111111";
const HEX64 = "a".repeat(64);
const HEX128 = "b".repeat(128);
const VECTOR_DIR = resolve(import.meta.dirname, "../../../vectors/protocol");

const readJson = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(resolve(VECTOR_DIR, name), "utf8")) as Record<string, unknown>;

function checkEnvelopeCase(c: Record<string, unknown>): boolean {
  if (c["kind"] === "request") {
    return (parseRequest(c["raw"]) !== undefined) === c["valid"];
  }
  if (c["kind"] === "reply") {
    return (parseReply(c["raw"]) !== undefined) === c["valid"];
  }
  if (c["kind"] === "bytes") {
    const revived = reviveBytes(c["encoded"]);
    if (!(revived instanceof Uint8Array)) {
      return false;
    }
    const hex = Array.from(revived, (b) => b.toString(16).padStart(2, "0")).join("");
    return hex === c["expectedHex"];
  }
  return JSON.stringify(reviveBytes(c["encoded"])) === JSON.stringify(c["encoded"]);
}

function checkMethodCase(item: Record<string, unknown>): boolean {
  const req = {
    qntx: 1 as const,
    doc: DOC,
    id: 1,
    provider: item["provider"] as (typeof PROVIDERS)[number],
    method: item["method"] as string,
    ...(item["params"] === undefined ? {} : { params: item["params"] as never }),
  };
  return validateTypedRequest(req) === item["expected"];
}

describe("protocol vectors", () => {
  test("envelope vectors", () => {
    const doc = readJson("envelope.json");
    expect(doc["schema"]).toBe(1);
    const cases = doc["cases"] as Array<Record<string, unknown>>;
    expect(cases.every(checkEnvelopeCase)).toBe(true);
  });

  test("methods and origins vectors", () => {
    const doc = readJson("methods.json");
    const origins = doc["origins"] as Array<{ value: string; valid: boolean }>;
    expect(origins.every((item) => isExactHostOrigin(item.value) === item.valid)).toBe(true);

    const methods = doc["methods"] as Array<Record<string, unknown>>;
    expect(methods.every(checkMethodCase)).toBe(true);
  });

  test("error code vectors", () => {
    const doc = readJson("errors.json");
    const codes = doc["codes"] as Array<{ name: keyof typeof MiniAppErrorCode; code: number }>;
    expect(codes.every((item) => MiniAppErrorCode[item.name] === item.code)).toBe(true);

    const openWireCases = doc["openWireCases"] as Array<{ code: number; valid: boolean }>;
    expect(
      openWireCases.every((item) => {
        const raw = JSON.stringify({
          qntx: 1,
          doc: DOC,
          id: 1,
          error: { code: item.code, message: "e" },
        });
        return (parseReply(raw) !== undefined) === item.valid;
      }),
    ).toBe(true);
  });
});

describe("protocol constants, envelope, and codecs", () => {
  test("exports neutral v1 constants", () => {
    expect(MINIAPP_PROTOCOL_VERSION).toBe(1);
    expect(MINIAPP_MANIFEST_PATH).toBe("/.well-known/miniapp.json");
    expect(MAX_MESSAGE_BYTES).toBe(131_072);
    expect(PROVIDERS).toStrictEqual([
      "host",
      "nostr",
      "webln",
      "eip1193",
      "solana",
      "bitcoin",
      "tron",
    ]);
    expect(EVENTS).toStrictEqual([
      "host:back",
      "host:visibilityChanged",
      "host:accountChanged",
      "connect",
      "accountsChanged",
      "chainChanged",
      "disconnect",
      "standard:events",
      "bitcoin:events",
      "tron",
    ]);
  });

  test("enforces 128 KiB UTF-8 boundary including multibyte emoji", () => {
    const overhead = encodeMessage({
      qntx: 1,
      doc: DOC,
      id: 1,
      provider: "nostr",
      method: "signEvent",
      params: { kind: 1, created_at: 1, tags: [], content: "" },
    }).length;
    const exact = "a".repeat(MAX_MESSAGE_BYTES - overhead);
    const encoded = encodeMessage({
      qntx: 1,
      doc: DOC,
      id: 1,
      provider: "nostr",
      method: "signEvent",
      params: { kind: 1, created_at: 1, tags: [], content: exact },
    });
    expect(utf8ByteLength(encoded)).toBe(MAX_MESSAGE_BYTES);
    expect(parseRequest(encoded)).toBeDefined();

    const overByOne = `${exact}a`;
    expect(() =>
      encodeMessage({
        qntx: 1,
        doc: DOC,
        id: 1,
        provider: "nostr",
        method: "signEvent",
        params: { kind: 1, created_at: 1, tags: [], content: overByOne },
      }),
    ).toThrow(RangeError);

    const emojiPayload = JSON.stringify({
      qntx: 1,
      doc: DOC,
      id: 1,
      provider: "host",
      method: "composeNote",
      params: { content: "😀".repeat(33_000) },
    });
    expect(emojiPayload.length).toBeLessThan(MAX_MESSAGE_BYTES);
    expect(utf8ByteLength(emojiPayload)).toBeGreaterThan(MAX_MESSAGE_BYTES);
    expect(parseRequest(emojiPayload)).toBeUndefined();
  });

  test("round-trips bytes and normalizes undefined results to null", () => {
    const raw = encodeMessage({
      qntx: 1,
      doc: DOC,
      id: 7,
      provider: "bitcoin",
      method: "signPsbt",
      params: { psbt: new Uint8Array([0, 15, 255]), nested: [{ raw: new Uint8Array([1, 2]) }] },
    });
    const parsed = parseRequest(raw);
    expect(parsed).toBeDefined();
    expect(reviveBytes(parsed?.params)).toStrictEqual({
      psbt: new Uint8Array([0, 15, 255]),
      nested: [{ raw: new Uint8Array([1, 2]) }],
    });

    const res = encodeMessage({ qntx: 1, doc: DOC, id: 7 });
    expect(parseReply(res)).toStrictEqual({ qntx: 1, doc: DOC, id: 7, result: null });
    expect(reviveBytes("plain")).toBe("plain");

    // B-06: cap reviveBytes nesting depth at 64.
    let nested64: unknown = "leaf";
    for (let i = 0; i < 64; i += 1) {
      nested64 = [nested64];
    }
    expect(reviveBytes(nested64)).toBeDefined();
    expect(() => reviveBytes([nested64])).toThrow("Maximum wire nesting depth exceeded");
    let nestedObj64: unknown = "leaf";
    for (let i = 0; i < 64; i += 1) {
      nestedObj64 = { a: nestedObj64 };
    }
    expect(reviveBytes(nestedObj64)).toBeDefined();
    expect(() => reviveBytes({ a: nestedObj64 })).toThrow("Maximum wire nesting depth exceeded");
    const deep15k = JSON.parse(`${"[".repeat(15_000)}1${"]".repeat(15_000)}`) as unknown;
    expect(() => reviveBytes(deep15k)).toThrow("Maximum wire nesting depth exceeded");
  });

  test("rejects malformed requests and replies", () => {
    expect(parseRequest(123)).toBeUndefined();
    expect(parseRequest("{not-json")).toBeUndefined();
    expect(parseRequest("[]")).toBeUndefined();
    expect(
      parseRequest(JSON.stringify({ qntx: 1, doc: DOC, id: 1, provider: "host", method: "" })),
    ).toBeUndefined();
    expect(parseReply(null)).toBeUndefined();
    expect(parseReply("{bad")).toBeUndefined();
    expect(parseReply(JSON.stringify({ qntx: 2, doc: DOC, id: 1, result: true }))).toBeUndefined();
    expect(parseReply(JSON.stringify({ qntx: 1, doc: DOC, id: 1 }))).toBeUndefined();
    expect(
      parseReply(JSON.stringify({ qntx: 1, doc: DOC, id: 1, result: true, extra: 1 })),
    ).toBeUndefined();
    expect(
      parseReply(JSON.stringify({ qntx: 1, doc: "bad", id: 1, error: { code: 1, message: "x" } })),
    ).toBeUndefined();
    expect(
      parseReply(JSON.stringify({ qntx: 1, doc: DOC, id: 1, error: { code: 1 } })),
    ).toBeUndefined();
    expect(parseReply(JSON.stringify({ qntx: 1, event: "unknown", data: {} }))).toBeUndefined();
    expect(
      parseReply(JSON.stringify({ qntx: 1, doc: "bad", event: "host:back", data: {} })),
    ).toBeUndefined();
    expect(
      parseReply(JSON.stringify({ qntx: 1, doc: DOC, event: "host:back", data: {} })),
    ).toBeDefined();
    expect(() =>
      encodeMessage({ qntx: 1, doc: "bad", id: 1, error: { code: 1, message: "x" } }),
    ).toThrow(RangeError);
  });

  test("createDocumentId produces lowercase UUIDv4 with randomUUID and getRandomValues fallback", () => {
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(createDocumentId()).toMatch(uuidRe);

    const origCrypto = globalThis.crypto;
    try {
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        value: {
          getRandomValues<T extends ArrayBufferView>(arr: T): T {
            const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
            view.fill(0xab);
            return arr;
          },
        },
      });
      expect(createDocumentId()).toMatch(uuidRe);

      Object.defineProperty(globalThis, "crypto", { configurable: true, value: undefined });
      expect(() => createDocumentId()).toThrow("Secure random generator unavailable");
    } finally {
      Object.defineProperty(globalThis, "crypto", { configurable: true, value: origCrypto });
    }
  });

  test("url helpers and method/event validators cover all branches", () => {
    expect(parseUrl("https://app.example/a?b=1")?.pathname).toBe("/a");
    expect(parseUrl("/rel", "https://app.example")?.href).toBe("https://app.example/rel");
    expect(parseUrl("not a url")).toBeUndefined();
    expect(isDottedHostname("127.0.0.1")).toBe(false);
    expect(isDottedHostname("localhost")).toBe(false);
    expect(isDottedHostname("a.b.example")).toBe(true);
    expect(isPublicHttpsUrl("")).toBe(false);
    expect(isPublicHttpsUrl("https://app.example/x")).toBe(true);
    expect(isPublicHttpsUrl("https://app.local/x")).toBe(false);
    expect(isPublicHttpsUrl("https://user:pass@app.example")).toBe(false);

    // NB-01: reject non-host schemes and malformed custom-scheme hosts.
    const jsOrigin = ["java", "script://host.example"].join("");
    for (const badOrigin of [
      jsOrigin,
      "data://host.example",
      "blob://host.example",
      "file://localhost",
      "ws://host.example:80",
      "wss://host.example",
      "ftp://host.example",
      "about://blank",
      "mailto://a.b",
      "tel://123",
      "app://999.999.999.999",
      "app://127.0.0.1",
      "app://a..b",
      "app://.meowl",
      "app://meowl.",
    ]) {
      expect(isExactHostOrigin(badOrigin)).toBe(false);
    }
    for (const goodOrigin of ["app://meowl", "tauri://localhost", "app://sub.meowl.xyz:8080"]) {
      expect(isExactHostOrigin(goodOrigin)).toBe(true);
    }

    expect(
      isUnsignedNostrEvent({ kind: 1, created_at: 1, tags: [["p", HEX64]], content: "ok" }),
    ).toBe(true);
    expect(isUnsignedNostrEvent({ kind: -1, created_at: 1, tags: [], content: "" })).toBe(false);
    expect(isUnsignedNostrEvent({ kind: 1, created_at: -1, tags: [], content: "" })).toBe(false);
    expect(isUnsignedNostrEvent({ kind: 1, created_at: 1, tags: [], content: 123 })).toBe(false);
    expect(
      isUnsignedNostrEvent({ kind: 1, created_at: 1, tags: [], content: "", pubkey: "bad" }),
    ).toBe(false);
    expect(isUnsignedNostrEvent({ kind: 1, created_at: 1, tags: [[123]], content: "" })).toBe(
      false,
    );
    expect(
      isUnsignedNostrEvent({
        kind: 1,
        created_at: 1,
        tags: Array.from({ length: 65 }, () => []),
        content: "",
      }),
    ).toBe(false);
    expect(
      isUnsignedNostrEvent({
        kind: 1,
        created_at: 1,
        tags: [Array.from({ length: 33 }, () => "x")],
        content: "",
      }),
    ).toBe(false);
    expect(isUnsignedNostrEvent(null)).toBe(false);

    const signed = {
      id: HEX64,
      pubkey: HEX64,
      created_at: 1,
      kind: 1,
      tags: [],
      content: "ok",
      sig: HEX128,
    };
    expect(isSignedNostrEvent(signed)).toBe(true);
    expect(isSignedNostrEvent({ ...signed, extra: true })).toBe(false);

    expect(validateMethodParams("host", "setBackHandler", { enabled: true })).toBe(true);
    expect(validateMethodParams("host", "openUrl", { url: "https://example.com" })).toBe(true);
    expect(validateMethodParams("host", "openUrl", { url: "http://example.com" })).toBe(false);
    expect(validateMethodParams("host", "share", { path: "/p", text: "hi" })).toBe(true);
    expect(validateMethodParams("host", "composeNote", { content: "hi" })).toBe(true);
    expect(validateMethodParams("host", "viewProfile", { target: HEX64 })).toBe(true);
    expect(validateMethodParams("host", "viewProfile", { target: "npub1qqqqqq" })).toBe(true);
    expect(validateMethodParams("host", "viewProfile", { target: "Npub1qqqqqq" })).toBe(false);
    expect(validateMethodParams("host", "viewProfile", { target: 123 })).toBe(false);
    expect(validateMethodParams("host", "viewEvent", { target: "note1qqqqqq" })).toBe(true);
    expect(
      validateMethodParams("host", "requestNotification", { title: "Alert", body: "Msg" }),
    ).toBe(true);
    expect(validateMethodParams("host", "requestNotification", { title: "" })).toBe(false);
    expect(validateMethodParams("host", "requestNotification", { title: "   " })).toBe(false);
    expect(validateMethodParams("host", "requestNotification", { title: "Hi\u202E" })).toBe(false);
    expect(
      validateMethodParams("host", "requestNotification", { title: "Hi", body: "x\u202E" }),
    ).toBe(false);
    expect(
      validateMethodParams("host", "requestNotification", { title: "Hi", body: "Line 1\nLine 2" }),
    ).toBe(true);
    expect(validateMethodParams("host", "bogus", {})).toBe(false);

    // NB-04: reject uppercase hex in NIP-01 fields.
    const UPPER64 = "A".repeat(64);
    const UPPER128 = "B".repeat(128);
    expect(isSignedNostrEvent({ ...signed, id: UPPER64 })).toBe(false);
    expect(isSignedNostrEvent({ ...signed, pubkey: UPPER64 })).toBe(false);
    expect(isSignedNostrEvent({ ...signed, sig: UPPER128 })).toBe(false);
    expect(
      isUnsignedNostrEvent({ kind: 1, created_at: 1, tags: [], content: "", pubkey: UPPER64 }),
    ).toBe(false);
    expect(validateMethodParams("nostr", "nip44.encrypt", [UPPER64, "hi"])).toBe(false);
    expect(validateMethodResult("nostr", "getPublicKey", UPPER64)).toBe(false);
    expect(validateEventData("host:accountChanged", { pubkey: UPPER64 })).toBe(false);
    expect(validateMethodParams("host", "viewProfile", { target: UPPER64 })).toBe(false);

    expect(
      validateMethodResult("host", "ready", {
        hostVersion: "1.0.0",
        protocolVersion: 1,
        platform: "web",
        capabilities: ["nostr:identity"],
        visibility: "visible",
        pubkey: null,
        host: { name: "Demo", rdns: "org.demo", icon: "https://demo.example/i.png" },
      }),
    ).toBe(true);
    expect(validateMethodResult("host", "ready", { bad: true })).toBe(false);
    expect(
      validateMethodResult("host", "ready", {
        hostVersion: "1.0.0",
        protocolVersion: 1,
        platform: "web",
        capabilities: [],
        visibility: "visible",
        pubkey: null,
        host: { name: "", rdns: "org.demo" },
      }),
    ).toBe(false);
    expect(
      validateMethodResult("host", "ready", {
        hostVersion: "1.0.0",
        protocolVersion: 1,
        platform: "web",
        capabilities: [],
        visibility: "visible",
        pubkey: null,
        host: { name: "A", rdns: "" },
      }),
    ).toBe(false);
    expect(validateMethodResult("host", "setBackHandler", { enabled: false })).toBe(true);
    expect(validateMethodResult("host", "openUrl", { opened: true })).toBe(true);
    expect(validateMethodResult("host", "share", { shared: true })).toBe(true);
    expect(validateMethodResult("host", "composeNote", { status: "cancelled" })).toBe(true);
    expect(validateMethodResult("host", "composeNote", { status: "posted", eventId: HEX64 })).toBe(
      true,
    );
    expect(validateMethodResult("host", "requestNotification", { sent: true })).toBe(true);
    expect(validateMethodResult("host", "bogus", true)).toBe(false);

    expect(
      validateMethodParams("nostr", "nip98Auth", { url: "https://a.example", method: "POST" }),
    ).toBe(true);
    expect(
      validateMethodParams("nostr", "publishEvent", {
        kind: 1,
        created_at: 1,
        tags: [],
        content: "x",
      }),
    ).toBe(true);
    expect(validateMethodResult("nostr", "getPublicKey", HEX64)).toBe(true);
    expect(validateMethodResult("nostr", "nip98Auth", { token: "Nostr x", event: signed })).toBe(
      true,
    );
    expect(validateMethodResult("nostr", "signEvent", signed)).toBe(true);
    expect(
      validateMethodResult("nostr", "publishEvent", {
        event: signed,
        acceptedRelays: ["wss://r.example"],
      }),
    ).toBe(true);
    expect(validateMethodResult("nostr", "nip44.encrypt", "cipher")).toBe(true);
    expect(validateMethodResult("nostr", "nip04.encrypt", "cipher")).toBe(false);

    expect(validateMethodParams("webln", "enable", undefined)).toBe(true);
    expect(
      validateMethodParams("webln", "makeInvoice", {
        amount: 100,
        minimumAmount: "10",
        maximumAmount: 500,
      }),
    ).toBe(true);
    expect(validateMethodParams("webln", "makeInvoice", { amount: "bad" })).toBe(false);
    expect(validateMethodParams("webln", "makeInvoice", {})).toBe(false);
    expect(validateMethodParams("webln", "lnurl", "lnurl1test")).toBe(true);
    expect(validateMethodParams("webln", "bogus", undefined)).toBe(false);
    expect(validateMethodResult("webln", "enable", null)).toBe(true);
    expect(validateMethodResult("webln", "enable", true)).toBe(true);
    expect(
      validateMethodResult("webln", "getInfo", {
        node: { alias: "Any Host" },
        methods: ["getInfo"],
      }),
    ).toBe(true);
    expect(validateMethodResult("webln", "getInfo", { node: { alias: 123 } })).toBe(false);
    expect(validateMethodResult("webln", "sendPayment", { preimage: HEX64 })).toBe(true);
    expect(validateMethodResult("webln", "makeInvoice", { paymentRequest: "lnbc1" })).toBe(true);
    expect(validateMethodResult("webln", "getBalance", { balance: 42, currency: "sats" })).toBe(
      true,
    );
    expect(validateMethodResult("webln", "bogus", true)).toBe(false);

    expect(validateMethodParams("eip1193", "eth_chainId", [])).toBe(true);
    expect(validateMethodResult("eip1193", "eth_chainId", "0x1")).toBe(true);

    expect(validateEventData("host:back", {})).toBe(true);
    expect(validateEventData("host:back", null)).toBe(true);
    expect(validateEventData("host:visibilityChanged", { visibility: "minimized" })).toBe(true);
    expect(validateEventData("host:accountChanged", { pubkey: HEX64 })).toBe(true);
    expect(validateEventData("host:accountChanged", { pubkey: null })).toBe(true);
    expect(validateEventData("chainChanged", "0x1")).toBe(true);
  });

  test("utf8ByteLength handles lone surrogates and astral code points", async () => {
    expect(utf8ByteLength("\uD800")).toBe(3);
    expect(utf8ByteLength("😀")).toBe(4);
    await fc.assert(
      fc.property(fc.string(), (text) => {
        expect(utf8ByteLength(text)).toBe(new TextEncoder().encode(text).length);
      }),
    );
  });
});
