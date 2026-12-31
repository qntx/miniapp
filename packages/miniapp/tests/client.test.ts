import { describe, expect, test, vi } from "vite-plus/test";

import { createMiniAppClient, installMiniAppGlobals, MiniAppRpcError } from "../src/index.ts";
import { encodeMessage, MiniAppErrorCode } from "../src/protocol/index.ts";
import type { MiniAppRequest } from "../src/protocol/index.ts";
import { createMockHost } from "../src/testing/index.ts";
import type { MockHostOutcome } from "../src/testing/index.ts";

const DOC = "11111111-1111-4111-8111-111111111111";
const HEX64 = "a".repeat(64);
const HEX128 = "b".repeat(128);
const SIGNED_EVENT = {
  id: HEX64,
  pubkey: HEX64,
  created_at: 1,
  kind: 1,
  tags: [],
  content: "hi",
  sig: HEX128,
};

const firefoxHostRespond = (req: MiniAppRequest): MockHostOutcome | undefined => {
  if (req.provider === "host" && req.method === "ready") {
    return {
      result: {
        hostVersion: "1.0.0",
        protocolVersion: 1,
        platform: "web",
        capabilities: [],
        visibility: "visible",
        pubkey: null,
        host: { name: "Host B", rdns: "example.host-b" },
      },
    };
  }
  if (req.provider === "host" && req.method === "setBackHandler") {
    return { result: { enabled: true } };
  }
  return undefined;
};

const nativeRespond = (req: MiniAppRequest): MockHostOutcome | undefined =>
  req.provider === "nostr" && req.method === "getPublicKey"
    ? undefined
    : { error: { code: -32010, message: "pending" } };

const miscRespond = (req: MiniAppRequest): MockHostOutcome | undefined => {
  if (req.method === "echoBytes") {
    return { result: { sig: new Uint8Array([1, 2, 3]) } };
  }
  if (req.method === "badResult") {
    return { result: 123 };
  }
  return undefined;
};

function makeGlobalsResponder(
  seen: Array<{ provider: string; method: string; params: unknown }>,
): (req: MiniAppRequest) => MockHostOutcome | undefined {
  return (req) => {
    seen.push({ provider: req.provider, method: req.method, params: req.params });
    if (req.provider === "nostr") {
      if (req.method === "getPublicKey") {
        return { result: HEX64 };
      }
      if (req.method === "signEvent") {
        return { result: SIGNED_EVENT };
      }
      return { result: "ok" };
    }
    if (req.provider === "webln") {
      if (req.method === "enable") {
        return { result: true };
      }
      if (req.method === "getInfo") {
        return { result: { node: { alias: "Custom Host" } } };
      }
      if (req.method === "sendPayment") {
        return { result: { preimage: HEX64 } };
      }
      return { result: { paymentRequest: "lnbc100n1" } };
    }
    return undefined;
  };
}

describe("createMiniAppClient", () => {
  test("latches via location.ancestorOrigins[0] for Electron custom schemes (app://meowl)", async () => {
    const mock = createMockHost({
      origin: "app://meowl",
      host: { name: "Desktop Host", rdns: "xyz.meowl.desktop" },
    });
    const client = createMiniAppClient({
      window: mock.window,
      allowedHostOrigins: ["https://host.example", "app://meowl"],
      documentId: DOC,
    });
    expect(client.getHostOrigin()).toBe("app://meowl");
    const ready = await client.request("host", "ready", { sdkVersion: "0.1.0" });
    expect(ready).toMatchObject({ host: { name: "Desktop Host", rdns: "xyz.meowl.desktop" } });
    expect(mock.sentMessages[0]?.targetOrigin).toBe("app://meowl");
    client.dispose();
  });

  test("rejects disallowed ancestorOrigins without posting", async () => {
    const mock = createMockHost({ origin: "https://evil.example" });
    const client = createMiniAppClient({
      window: mock.window,
      allowedHostOrigins: ["https://host.example"],
      documentId: DOC,
    });
    await expect(client.request("host", "ready", { sdkVersion: "0.1.0" })).rejects.toMatchObject({
      code: MiniAppErrorCode.Disconnected,
    });
    expect(mock.sentMessages).toHaveLength(0);
    client.dispose();
  });

  test("Firefox explicit allowlist fans out only to https?:// entries and latches on first valid reply", async () => {
    const mock = createMockHost({
      origin: "https://host-b.example",
      exposeAncestorOrigins: false,
      respond: firefoxHostRespond,
    });
    const client = createMiniAppClient({
      window: mock.window,
      allowedHostOrigins: ["app://meowl", "https://host-a.example", "https://host-b.example"],
      documentId: DOC,
    });
    expect(client.getHostOrigin()).toBeUndefined();
    await client.request("host", "ready", { sdkVersion: "0.1.0" });
    expect(mock.sentMessages.map((m) => m.targetOrigin)).toStrictEqual([
      "https://host-a.example",
      "https://host-b.example",
    ]);
    expect(client.getHostOrigin()).toBe("https://host-b.example");
    await client.request("host", "setBackHandler", { enabled: true });
    expect(mock.sentMessages[2]?.targetOrigin).toBe("https://host-b.example");
    client.dispose();
  });

  test("Firefox explicit custom-scheme-only allowlist fails closed cleanly", async () => {
    const mock = createMockHost({ origin: "app://meowl", exposeAncestorOrigins: false });
    const client = createMiniAppClient({
      window: mock.window,
      allowedHostOrigins: ["app://meowl"],
      documentId: DOC,
    });
    await expect(client.request("host", "ready", { sdkVersion: "0.1.0" })).rejects.toMatchObject({
      code: MiniAppErrorCode.Disconnected,
    });
    client.dispose();
  });

  test("default '*' mode permits only host.ready handshake before latching permanently", async () => {
    const mock = createMockHost({
      origin: "https://any-host.example",
      exposeAncestorOrigins: false,
    });
    const client = createMiniAppClient({ window: mock.window, documentId: DOC });
    await expect(client.request("nostr", "getPublicKey")).rejects.toMatchObject({
      code: MiniAppErrorCode.Disconnected,
    });
    await client.request("host", "ready", { sdkVersion: "0.1.0" });
    expect(mock.sentMessages[0]?.targetOrigin).toBe("*");
    expect(client.getHostOrigin()).toBe("https://any-host.example");

    const received: unknown[] = [];
    const unsub = client.onEvent((e) => {
      received.push(e);
    });
    mock.deliver(encodeMessage({ qntx: 1, doc: DOC, event: "host:back", data: {} }), {
      origin: "https://evil.example",
    });
    mock.deliver(encodeMessage({ qntx: 1, doc: DOC, event: "host:back", data: {} }), {
      origin: "https://any-host.example",
    });
    expect(received).toHaveLength(1);
    unsub();
    client.dispose();
  });

  test("rejects non-embedded top-level tabs immediately", async () => {
    const mock = createMockHost({ topLevel: true });
    const client = createMiniAppClient({ window: mock.window, documentId: DOC });
    await expect(client.request("host", "ready", { sdkVersion: "0.1.0" })).rejects.toMatchObject({
      code: MiniAppErrorCode.Disconnected,
      message: "Not embedded in a host",
    });
    expect(mock.sentMessages).toHaveLength(0);
    client.dispose();
  });

  test("enforces strict native receive check (source === null && origin === location.origin)", async () => {
    const mock = createMockHost({
      native: true,
      appOrigin: "https://miniapp.example",
      respond: nativeRespond,
    });
    const client = createMiniAppClient({ window: mock.window, documentId: DOC });
    const promise = client.request<string>("nostr", "getPublicKey");

    mock.deliver(encodeMessage({ qntx: 1, doc: DOC, id: 1, result: HEX64 }), {
      origin: "https://miniapp.example",
      source: {},
    });
    mock.deliver(encodeMessage({ qntx: 1, doc: DOC, id: 1, result: HEX64 }), {
      origin: "https://other.example",
      source: null,
    });
    mock.deliver(
      encodeMessage({
        qntx: 1,
        doc: "22222222-2222-4222-8222-222222222222",
        id: 1,
        result: HEX64,
      }),
      { origin: "https://miniapp.example", source: null },
    );
    mock.deliver(encodeMessage({ qntx: 1, doc: DOC, id: 1, result: HEX64 }), {
      origin: "https://miniapp.example",
      source: null,
    });
    await expect(promise).resolves.toBe(HEX64);

    await expect(client.request("webln", "sendPayment", "lnbc1test")).rejects.toMatchObject({
      code: MiniAppErrorCode.PaymentPending,
      message: "pending",
    });
    client.dispose();
  });

  test("validates options, revives bytes, handles timeout/abort/dispose/invalid result", async () => {
    const mock = createMockHost({ respond: miscRespond });
    expect(() =>
      createMiniAppClient({
        window: mock.window,
        allowedHostOrigins: ["https://host.example/path"],
      }),
    ).toThrow(TypeError);
    expect(() => createMiniAppClient({ window: mock.window, documentId: "not-a-uuid" })).toThrow(
      TypeError,
    );

    const client = createMiniAppClient({ window: mock.window, documentId: DOC });
    const bytesRes = await client.request<{ sig: Uint8Array }>("solana", "echoBytes");
    expect(bytesRes.sig).toStrictEqual(new Uint8Array([1, 2, 3]));

    await expect(client.request("nostr", "badResult")).rejects.toBeInstanceOf(MiniAppRpcError);

    const ac = new AbortController();
    const aborted = client.request("nostr", "getPublicKey", undefined, { signal: ac.signal });
    ac.abort();
    await expect(aborted).rejects.toMatchObject({ code: MiniAppErrorCode.Disconnected });

    vi.useFakeTimers();
    try {
      const timed = client.request("nostr", "getPublicKey", undefined, { timeoutMs: 100 });
      vi.advanceTimersByTime(100);
      await expect(timed).rejects.toMatchObject({ code: MiniAppErrorCode.Disconnected });
    } finally {
      vi.useRealTimers();
    }

    const inflight = client.request("nostr", "getPublicKey");
    client.dispose();
    client.dispose();
    await expect(inflight).rejects.toMatchObject({ code: MiniAppErrorCode.Disconnected });
    expect(() => client.onEvent(() => undefined)).toThrow(MiniAppRpcError);
  });
});

describe("installMiniAppGlobals", () => {
  test("installs aligned window.nostr (no NIP-04) and window.webln globals", async () => {
    const seen: Array<{ provider: string; method: string; params: unknown }> = [];
    const mock = createMockHost({ respond: makeGlobalsResponder(seen) });
    const client = createMiniAppClient({ window: mock.window, documentId: DOC });
    const target: { nostr?: Record<string, unknown>; webln?: Record<string, unknown> } = {};
    const uninstall = installMiniAppGlobals(client, target);

    expect(Object.hasOwn(target.nostr as object, "nip04")).toBe(false);
    expect(() => installMiniAppGlobals(client, target)).toThrow(TypeError);

    const g = target as unknown as {
      nostr: {
        getPublicKey: () => Promise<string>;
        signEvent: (e: unknown) => Promise<unknown>;
        nip44: {
          encrypt: (p: string, t: string) => Promise<string>;
          decrypt: (p: string, c: string) => Promise<string>;
        };
      };
      webln: {
        enable: () => Promise<void>;
        getInfo: () => Promise<{ node: { alias: string } }>;
        sendPayment: (pr: string) => Promise<{ preimage: string }>;
        makeInvoice: (args: {
          defaultAmount: string;
          defaultMemo: string;
        }) => Promise<{ paymentRequest: string }>;
      };
    };

    await expect(g.nostr.getPublicKey()).resolves.toBe(HEX64);
    await expect(
      g.nostr.signEvent({ kind: 1, created_at: 1, tags: [], content: "hi" }),
    ).resolves.toStrictEqual(SIGNED_EVENT);
    await expect(g.nostr.nip44.encrypt(HEX64, "secret")).resolves.toBe("ok");
    await expect(g.nostr.nip44.decrypt(HEX64, "cipher")).resolves.toBe("ok");
    await expect(g.webln.enable()).resolves.toBeUndefined();
    await expect(g.webln.getInfo()).resolves.toStrictEqual({ node: { alias: "Custom Host" } });
    await expect(g.webln.sendPayment("lnbc1test")).resolves.toStrictEqual({ preimage: HEX64 });
    await expect(
      g.webln.makeInvoice({ defaultAmount: "500", defaultMemo: "Tip" }),
    ).resolves.toStrictEqual({
      paymentRequest: "lnbc100n1",
    });

    expect(seen).toStrictEqual([
      { provider: "nostr", method: "getPublicKey", params: undefined },
      {
        provider: "nostr",
        method: "signEvent",
        params: { kind: 1, created_at: 1, tags: [], content: "hi" },
      },
      { provider: "nostr", method: "nip44.encrypt", params: [HEX64, "secret"] },
      { provider: "nostr", method: "nip44.decrypt", params: [HEX64, "cipher"] },
      { provider: "webln", method: "enable", params: undefined },
      { provider: "webln", method: "getInfo", params: undefined },
      { provider: "webln", method: "sendPayment", params: "lnbc1test" },
      {
        provider: "webln",
        method: "makeInvoice",
        params: { defaultAmount: "500", defaultMemo: "Tip" },
      },
    ]);

    uninstall();
    uninstall();
    expect(target.nostr).toBeUndefined();
    expect(target.webln).toBeUndefined();

    const locked: Record<string, unknown> = {};
    Object.defineProperty(locked, "nostr", { value: 1, configurable: false });
    expect(() => installMiniAppGlobals(client, locked)).toThrow(TypeError);

    const existing: Record<string, unknown> = { nostr: "orig" };
    const undoExisting = installMiniAppGlobals(client, existing);
    expect(existing["nostr"]).not.toBe("orig");
    undoExisting();
    expect(existing["nostr"]).toBe("orig");

    client.dispose();
  });

  test("handles pre-latch drops, invalid events, send throws, and post-latch origin mismatch", async () => {
    const throwingWindow = {
      parent: {
        postMessage: () => {
          throw new Error("boom");
        },
      },
      location: { origin: "https://app.example", ancestorOrigins: ["https://host.example"] },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    const throwingClient = createMiniAppClient({ window: throwingWindow, documentId: DOC });
    await expect(
      throwingClient.request("host", "ready", { sdkVersion: "0.1.0" }),
    ).rejects.toMatchObject({ code: MiniAppErrorCode.Disconnected });
    throwingClient.dispose();

    const mock = createMockHost({
      origin: "https://host.example",
      exposeAncestorOrigins: false,
    });
    const client = createMiniAppClient({ window: mock.window, documentId: DOC });
    const events: unknown[] = [];
    client.onEvent((ev) => {
      events.push(ev);
    });
    mock.deliver(encodeMessage({ qntx: 1, doc: DOC, event: "host:back", data: {} }));
    expect(events).toHaveLength(0);
    mock.deliver("not-json");
    await client.request("host", "ready", { sdkVersion: "0.1.0" });
    mock.deliver(
      encodeMessage({
        qntx: 1,
        doc: "99999999-9999-4999-8999-999999999999",
        event: "host:back",
        data: {},
      }),
    );
    mock.deliver(
      encodeMessage({
        qntx: 1,
        doc: DOC,
        event: "host:visibilityChanged",
        data: { visibility: "bogus" },
      }),
    );
    expect(events).toHaveLength(0);
    mock.deliver(encodeMessage({ qntx: 1, doc: DOC, event: "host:back", data: {} }), {
      source: {},
    });
    expect(events).toHaveLength(0);
    client.dispose();

    const mockDesktop = createMockHost({ origin: "https://host.example" });
    const desktopClient = createMiniAppClient({
      window: mockDesktop.window,
      allowedHostOrigins: ["https://host.example"],
      documentId: DOC,
    });
    mockDesktop.deliver(encodeMessage({ qntx: 1, doc: DOC, id: 1, result: true }), {
      origin: "https://other.example",
    });
    desktopClient.dispose();
  });

  test("rejects deeply nested replies without hanging and drops deeply nested events (B-06)", async () => {
    const mock = createMockHost({
      origin: "https://host.example",
      respond: () => undefined,
    });
    const client = createMiniAppClient({ window: mock.window, documentId: DOC });
    const events: unknown[] = [];
    client.onEvent((ev) => {
      events.push(ev);
    });
    const deepJson = `${"[".repeat(70)}1${"]".repeat(70)}`;
    mock.deliver(`{"qntx":1,"doc":"${DOC}","event":"standard:events","data":${deepJson}}`);
    expect(events).toHaveLength(0);

    const pending = client.request("solana", "deepCall");
    mock.deliver(`{"qntx":1,"doc":"${DOC}","id":1,"result":${deepJson}}`);
    await expect(pending).rejects.toMatchObject({
      code: MiniAppErrorCode.InternalError,
      message: "Invalid host result",
    });
    client.dispose();
  });

  test("Firefox '*' mode latches only after valid host.ready success reply (NB-03)", async () => {
    const mock = createMockHost({
      origin: "https://host.example",
      exposeAncestorOrigins: false,
      respond: () => undefined,
    });
    const client = createMiniAppClient({ window: mock.window, documentId: DOC });

    const r1 = client.request("host", "ready", { sdkVersion: "0.1.0" });
    mock.deliver(
      encodeMessage({
        qntx: 1,
        doc: DOC,
        id: 1,
        error: { code: MiniAppErrorCode.InternalError, message: "not a host" },
      }),
      { origin: "https://not-host.example" },
    );
    await expect(r1).rejects.toMatchObject({ code: MiniAppErrorCode.InternalError });
    expect(client.getHostOrigin()).toBeUndefined();

    const r2 = client.request("host", "ready", { sdkVersion: "0.1.0" });
    mock.deliver(encodeMessage({ qntx: 1, doc: DOC, id: 2, result: { bad: true } }), {
      origin: "https://not-host.example",
    });
    await expect(r2).rejects.toMatchObject({ code: MiniAppErrorCode.InternalError });
    expect(client.getHostOrigin()).toBeUndefined();

    const deepJson = `${"[".repeat(70)}1${"]".repeat(70)}`;
    const r3 = client.request("host", "ready", { sdkVersion: "0.1.0" });
    mock.deliver(`{"qntx":1,"doc":"${DOC}","id":3,"result":${deepJson}}`, {
      origin: "https://not-host.example",
    });
    await expect(r3).rejects.toMatchObject({ code: MiniAppErrorCode.InternalError });
    expect(client.getHostOrigin()).toBeUndefined();

    await expect(client.request("nostr", "getPublicKey")).rejects.toMatchObject({
      code: MiniAppErrorCode.Disconnected,
    });

    const r4 = client.request("host", "ready", { sdkVersion: "0.1.0" });
    mock.deliver(
      encodeMessage({
        qntx: 1,
        doc: DOC,
        id: 5,
        result: {
          hostVersion: "1.0.0",
          protocolVersion: 1,
          platform: "web",
          capabilities: [],
          visibility: "visible",
          pubkey: null,
          host: { name: "Real Host", rdns: "org.real" },
        },
      }),
      { origin: "https://real-host.example" },
    );
    await expect(r4).resolves.toMatchObject({ host: { name: "Real Host" } });
    expect(client.getHostOrigin()).toBe("https://real-host.example");
    client.dispose();
  });
});
