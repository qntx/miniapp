import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, test } from "vite-plus/test";

import {
  buildNativeDeliveryScript,
  classifyMiniAppNavigation,
  classifySignKind,
  createManifestLoader,
  createMiniAppSession,
  isAllowedMiniAppSubframeUrl,
  isFresh,
  MINIAPP_IFRAME_ALLOW,
  parseMiniAppOrigin,
  resolveMiniAppLaunchUrl,
  validateNip98Request,
} from "../src/host/index.ts";
import type {
  ManifestFetchResult,
  MiniAppRouteOutcome,
  MiniAppRouterContext,
} from "../src/host/index.ts";
import {
  ASSOCIATION_EVENT_KIND,
  computeManifestDigest,
  FORBIDDEN_NOSTR_KINDS,
} from "../src/manifest/index.ts";
import { encodeMessage, MiniAppErrorCode, parseReply } from "../src/protocol/index.ts";

const DOC_1 = "11111111-1111-4111-8111-111111111111";
const DOC_2 = "22222222-2222-4222-8222-222222222222";
const POLICY_VECTOR = resolve(import.meta.dirname, "../../../vectors/host/policy.json");
const JS_SCHEME_URL = ["java", "script:alert(1)"].join("");

function signedManifestBytes(origin = "https://app.example"): Uint8Array {
  const base = {
    version: 1,
    name: "Host Test App",
    description: "Desc",
    icon: `${origin}/icon.png`,
    splashBackgroundColor: "#000000",
    entry: "/start",
    platforms: ["web"],
    requiredCapabilities: ["nostr:identity"],
    nostrKinds: [1, 30078],
  };
  const digest = computeManifestDigest(base);
  const json = JSON.stringify({
    ...base,
    association: {
      id: "1".repeat(64),
      pubkey: "2".repeat(64),
      created_at: 1_700_000_000,
      kind: ASSOCIATION_EVENT_KIND,
      tags: [
        ["u", origin],
        ["web", `${origin}/start`],
        ["x", digest],
      ],
      content: "",
      sig: "3".repeat(128),
    },
  });
  return new TextEncoder().encode(json);
}

const flushMicrotasks = async (): Promise<void> => {
  await new Promise<void>((resolve) => {
    queueMicrotask(resolve);
  });
  await new Promise<void>((resolve) => {
    queueMicrotask(resolve);
  });
};

const makeLoaderFetch = (
  getMode: () => "ok" | "error" | "refused" | "throw",
  urls: string[],
): ((url: string) => Promise<ManifestFetchResult>) => {
  return async (url) => {
    urls.push(url);
    const mode = getMode();
    if (mode === "throw") {
      return Promise.reject(new Error("boom"));
    }
    if (mode === "refused") {
      return Promise.resolve({ kind: "refused" });
    }
    if (mode === "error") {
      return Promise.resolve({ kind: "error" });
    }
    return Promise.resolve({ kind: "ok", bytes: signedManifestBytes() });
  };
};

const edgeLoaderFetch = async (url: string): Promise<ManifestFetchResult> => {
  if (url.includes("big.")) {
    return Promise.resolve({ kind: "ok", bytes: new Uint8Array(70_000) });
  }
  if (url.includes("utf8.")) {
    return Promise.resolve({ kind: "ok", bytes: new Uint8Array([0xff, 0xfe]) });
  }
  const origin = url.replace("/.well-known/miniapp.json", "");
  return Promise.resolve({ kind: "ok", bytes: signedManifestBytes(origin) });
};

const makeDeferredRouter = (
  capture: (resolver: (v: { result: string }) => void) => void,
): ((ctx: MiniAppRouterContext) => MiniAppRouteOutcome | Promise<MiniAppRouteOutcome>) => {
  return ({ request }): MiniAppRouteOutcome | Promise<MiniAppRouteOutcome> => {
    if (request.method === "deferred") {
      return new Promise<MiniAppRouteOutcome>((resolve) => {
        capture(resolve);
      });
    }
    return { result: "ok" };
  };
};

const makeEdgeRouter = (
  getMode: () => "throw-custom" | "throw-plain" | "reject" | "error-return",
): ((ctx: MiniAppRouterContext) => MiniAppRouteOutcome | Promise<MiniAppRouteOutcome>) => {
  return ({ request }): MiniAppRouteOutcome | Promise<MiniAppRouteOutcome> => {
    if (request.method === "errReturn") {
      return { error: { code: -32010, message: "pending" } };
    }
    const mode = getMode();
    if (mode === "throw-custom") {
      throw { code: 4001, message: "nope" };
    }
    if (mode === "throw-plain") {
      throw new Error("plain");
    }
    if (mode === "reject") {
      return Promise.reject(new Error("async boom"));
    }
    return { result: true };
  };
};

const makeThrowingPost = (shouldThrow: () => boolean): (() => void) => {
  return () => {
    if (shouldThrow()) {
      throw new Error("dead bridge");
    }
  };
};

const makeBgFetch = (getMode: () => "ok" | "bad"): (() => Promise<ManifestFetchResult>) => {
  return async () =>
    Promise.resolve(
      getMode() === "ok" ? { kind: "ok", bytes: signedManifestBytes() } : { kind: "refused" },
    );
};

const matchesSignVector = (c: {
  kind: number;
  tags: string[][];
  reserved?: string[];
  expected: string;
}): boolean =>
  classifySignKind(
    { nostrKinds: [c.kind] },
    c.kind,
    c.tags,
    c.reserved === undefined ? {} : { reservedAppDataPrefixes: c.reserved },
  ) === c.expected;

const matchesNip98Vector = (n: {
  params: unknown;
  origin: string;
  ok: boolean;
  code?: number;
}): boolean => {
  const res = validateNip98Request(n.params, n.origin);
  return res.ok === n.ok && (res.ok || res.code === n.code);
};

describe("host policy golden vectors", () => {
  test("matches FORBIDDEN_NOSTR_KINDS, classifySignKind, subframe URLs, and NIP-98 vectors", () => {
    const doc = JSON.parse(readFileSync(POLICY_VECTOR, "utf8")) as {
      forbiddenKinds: number[];
      classifySignKind: Array<{
        kind: number;
        tags: string[][];
        reserved?: string[];
        expected: string;
      }>;
      subframeUrls: Array<{ url: string; allowDev: boolean; allowed: boolean }>;
      nip98: Array<{
        name: string;
        params: unknown;
        origin: string;
        ok: boolean;
        code?: number;
      }>;
    };
    expect([...FORBIDDEN_NOSTR_KINDS]).toStrictEqual(doc.forbiddenKinds);
    expect(doc.classifySignKind.every(matchesSignVector)).toBe(true);
    expect(
      doc.forbiddenKinds.every((k) => classifySignKind({ nostrKinds: [k] }, k, []) === "refuse"),
    ).toBe(true);
    expect(classifySignKind({ nostrKinds: [1] }, 7, [])).toBe("refuse");
    expect(classifySignKind({ nostrKinds: [1] }, 1, [], { extraForbiddenKinds: [1] })).toBe(
      "refuse",
    );
    expect(
      doc.subframeUrls.every((s) => isAllowedMiniAppSubframeUrl(s.url, s.allowDev) === s.allowed),
    ).toBe(true);
    expect(doc.nip98.every(matchesNip98Vector)).toBe(true);
  });
});

describe("origin, delivery script, and manifest loader", () => {
  test("origin helpers support injected PSL and private host callbacks", () => {
    expect(
      parseMiniAppOrigin("https://app.example", {
        isRegistrableDomain: (host) => host === "app.example",
      }),
    ).toBe("https://app.example");
    expect(
      parseMiniAppOrigin("https://co.uk", { isRegistrableDomain: () => false }),
    ).toBeUndefined();
    expect(
      parseMiniAppOrigin("https://host.example", { excludedHostSuffixes: ["host.example"] }),
    ).toBeUndefined();
    expect(parseMiniAppOrigin("http://localhost:3000", { allowDevOrigin: true })).toBe(
      "http://localhost:3000",
    );
    expect(parseMiniAppOrigin("https://127.0.0.1")).toBeUndefined();

    expect(classifyMiniAppNavigation("https://app.example", "nostr:npub1qqqqqq")).toStrictEqual({
      kind: "nostr",
      uri: "nostr:npub1qqqqqq",
    });
    expect(
      classifyMiniAppNavigation("https://app.example", "https://app.example/next"),
    ).toStrictEqual({
      kind: "same-origin",
      url: "https://app.example/next",
    });
    expect(
      classifyMiniAppNavigation("https://app.example", "https://external.example/page"),
    ).toStrictEqual({ kind: "external", url: "https://external.example/page" });
    expect(classifyMiniAppNavigation("https://app.example", JS_SCHEME_URL)).toStrictEqual({
      kind: "blocked",
    });
  });

  test("native delivery script escapes U+2028/U+2029 and checks location.origin", () => {
    const script = buildNativeDeliveryScript('{"a":"\u2028\u2029"}', "https://app.example");
    expect(script).toContain(String.raw`\u2028`);
    expect(script).toContain(String.raw`\u2029`);
    expect(script).toContain("window.location.origin===");
    expect(script).toContain('new MessageEvent("message"');
    expect(MINIAPP_IFRAME_ALLOW).toContain("autoplay 'none'");
    expect(MINIAPP_IFRAME_ALLOW).toContain("encrypted-media 'none'");
    expect(MINIAPP_IFRAME_ALLOW).toContain("gamepad 'none'");
    expect(MINIAPP_IFRAME_ALLOW).toContain("web-share 'none'");
  });

  test("createManifestLoader caches, refreshes, invalidates, and resolves launch URLs", async () => {
    let nowMs = 1000;
    const urls: string[] = [];
    let mode: "ok" | "error" | "refused" | "throw" = "ok";
    const loader = createManifestLoader({
      now: () => nowMs,
      verifyEvent: () => true,
      fetchManifest: makeLoaderFetch(() => mode, urls),
    });

    const first = loader.open("https://app.example");
    expect(first.cached).toBeUndefined();
    const res1 = await first.refresh;
    expect(res1.status).toBe("verified");
    expect(urls[0]).toBe("https://app.example/.well-known/miniapp.json");
    const verified = res1 as Extract<typeof res1, { status: "verified" }>;
    expect(isFresh(verified, nowMs)).toBe(true);
    expect(resolveMiniAppLaunchUrl(verified, "/custom")).toBe("https://app.example/custom");
    expect(resolveMiniAppLaunchUrl(verified, "//evil.example")).toBe("https://app.example/start");

    mode = "error";
    const second = loader.open("https://app.example");
    expect(second.cached?.status).toBe("verified");
    const secondRes = await second.refresh;
    expect(secondRes.status).toBe("verified");

    mode = "refused";
    const thirdRes = await loader.open("https://app.example").refresh;
    expect(thirdRes.status).toBe("invalid-manifest");

    nowMs += 4_000_000;
    mode = "throw";
    const fourth = loader.open("https://app.example");
    expect(fourth.cached).toBeUndefined();
    const fourthRes = await fourth.refresh;
    expect(fourthRes.status).toBe("network-error");
    const badOriginRes = await loader.open("http://bad.example").refresh;
    expect(badOriginRes.status).toBe("invalid-origin");
  });
});

describe("createMiniAppSession", () => {
  test("enforces main-frame origin gating, doc replay/reload, rate limit -32005, and router", async () => {
    let nowMs = 0;
    const posted: string[] = [];
    const reloaded: string[] = [];
    let resolveDeferred: ((v: { result: string }) => void) | undefined;

    const loader = createManifestLoader({
      now: () => nowMs,
      verifyEvent: () => true,
      fetchManifest: async (): Promise<ManifestFetchResult> =>
        Promise.resolve({ kind: "ok", bytes: signedManifestBytes() }),
    });

    const session = createMiniAppSession({
      loader,
      hostVersion: "1.0.0",
      host: { name: "Test Host", rdns: "org.test.host" },
      platform: "web",
      rateLimitPerMinute: 4,
      clock: {
        now: () => nowMs,
        setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
        clearTimeout: (h) => {
          globalThis.clearTimeout(h as ReturnType<typeof setTimeout>);
        },
      },
      postMessage: (encoded) => {
        posted.push(encoded);
      },
      onDocumentReload: (_origin, _instanceId, prevDoc) => {
        reloaded.push(prevDoc);
      },
      onRequest: makeDeferredRouter((fn) => {
        resolveDeferred = fn;
      }),
    });

    session.open("app.example");
    await flushMicrotasks();
    expect(session.getSnapshot().status).toBe("running");

    const readyRaw = encodeMessage({
      qntx: 1,
      doc: DOC_1,
      id: 1,
      provider: "host",
      method: "ready",
      params: { sdkVersion: "0.1.0", backHandler: true },
    });
    expect(
      session.receiveMessage(readyRaw, { origin: "https://app.example", isMainFrame: false }),
    ).toBeUndefined();
    expect(
      session.receiveMessage(readyRaw, { origin: "https://evil.example", isMainFrame: true }),
    ).toBeUndefined();

    const readyReply = parseReply(
      session.receiveMessage(readyRaw, { origin: "https://app.example", isMainFrame: true }),
    );
    expect(readyReply).toMatchObject({
      result: { host: { name: "Test Host", rdns: "org.test.host" } },
    });

    expect(
      session.receiveMessage(readyRaw, { origin: "https://app.example", isMainFrame: true }),
    ).toBeUndefined();

    const defRaw = encodeMessage({
      qntx: 1,
      doc: DOC_1,
      id: 2,
      provider: "nostr",
      method: "getPublicKey",
    });
    session.receiveMessage(
      encodeMessage({ qntx: 1, doc: DOC_1, id: 2, provider: "eip1193", method: "deferred" }),
      { origin: "https://app.example", isMainFrame: true },
    );

    session.receiveMessage(
      encodeMessage({
        qntx: 1,
        doc: DOC_2,
        id: 1,
        provider: "host",
        method: "setBackHandler",
        params: { enabled: true },
      }),
      { origin: "https://app.example", isMainFrame: true },
    );
    expect(reloaded).toStrictEqual([DOC_1]);
    expect(session.getCurrentDocumentId()).toBe(DOC_2);

    resolveDeferred?.({ result: "stale" });
    await Promise.resolve();
    expect(posted).toHaveLength(0);

    const limited = parseReply(
      session.receiveMessage(defRaw.replace(DOC_1, "33333333-3333-4333-8333-333333333333"), {
        origin: "https://app.example",
        isMainFrame: true,
      }),
    );
    expect(limited).toMatchObject({ error: { code: MiniAppErrorCode.RateLimited } });

    nowMs = 61_000;
    expect(
      session.receiveMessage(
        encodeMessage({
          qntx: 1,
          doc: DOC_1,
          id: 99,
          provider: "host",
          method: "setBackHandler",
          params: { enabled: false },
        }),
        { origin: "https://app.example", isMainFrame: true },
      ),
    ).toBeUndefined();

    session.emitAccountChanged(null);
    expect(posted.length).toBeGreaterThanOrEqual(1);
    session.navigated("https://other.example/");
    expect(session.getCurrentDocumentId()).toBeUndefined();
    expect(session.handleBack()).toBe("dispatched");
    session.close();
  });

  test("covers lifecycle edge cases, router error shapes, retired-doc cap, and broken postMessage", async () => {
    expect(
      classifySignKind({ nostrKinds: [30078] }, 30078, [["p", "x"], ["d"]], {
        reservedAppDataPrefixes: [""],
      }),
    ).toBe("ask-once");
    expect(
      classifySignKind({ nostrKinds: [30078] }, 30078, [["d", "app/x"]], {
        reservedAppDataPrefixes: [],
      }),
    ).toBe("ask-once");
    expect(
      parseMiniAppOrigin("https://blocked.example", { blockedDomains: ["blocked.example"] }),
    ).toBeUndefined();
    expect(parseMiniAppOrigin("bad")).toBeUndefined();
    expect(parseMiniAppOrigin("https://user:pass@app.example")).toBeUndefined();
    expect(
      classifyMiniAppNavigation("https://app.example", "http://external.example"),
    ).toStrictEqual({ kind: "blocked" });
    expect(classifyMiniAppNavigation("https://app.example", "not a url")).toStrictEqual({
      kind: "blocked",
    });
    expect(
      isAllowedMiniAppSubframeUrl("https://private.example", {
        isPrivateHost: (h) => h === "private.example",
      }),
    ).toBe(false);
    expect(isAllowedMiniAppSubframeUrl("not-a-url")).toBe(false);
    expect(validateNip98Request(null, "https://app.example").ok).toBe(false);
    expect(
      validateNip98Request({ url: "ftp://app.example", method: "GET" }, "https://app.example").ok,
    ).toBe(false);
    expect(
      validateNip98Request({ url: "https://app.example", method: "TRACE" }, "https://app.example")
        .ok,
    ).toBe(false);

    const loader = createManifestLoader({
      verifyEvent: () => true,
      fetchManifest: edgeLoaderFetch,
    });
    await Promise.all(
      Array.from(
        { length: 34 },
        async (_, idx) => loader.open(`https://app${String(idx)}.example`).refresh,
      ),
    );
    const bigRes = await loader.open("https://big.example").refresh;
    expect(bigRes.status).toBe("invalid-manifest");
    const utf8Res = await loader.open("https://utf8.example").refresh;
    expect(utf8Res.status).toBe("invalid-manifest");
    const okRes = (await loader.open("https://app.example").refresh) as Extract<
      Awaited<ReturnType<typeof loader.open>["refresh"]>,
      { status: "verified" }
    >;
    expect(resolveMiniAppLaunchUrl(okRes, "https://evil.example/x")).toBe(
      "https://app.example/start",
    );
    expect(resolveMiniAppLaunchUrl(okRes, undefined)).toBe("https://app.example/start");
    expect(isFresh(okRes, okRes.verifiedAt + 4_000_000)).toBe(false);

    let failPost = false;
    let routeMode: "throw-custom" | "throw-plain" | "reject" | "error-return" = "error-return";
    const s = createMiniAppSession({
      loader,
      hostVersion: "1.0.0",
      host: { name: "Host", rdns: "org.host" },
      platform: "web",
      allowDevOrigin: true,
      rateLimitPerMinute: 500,
      postMessage: makeThrowingPost(() => failPost),
      onRequest: makeEdgeRouter(() => routeMode),
    });
    const notifications: string[] = [];
    const unsub = s.subscribe(() => {
      notifications.push(s.getSnapshot().status);
    });
    s.open("app.example");
    await flushMicrotasks();
    expect(s.getSnapshot().status).toBe("running");

    expect(
      parseReply(
        s.receiveMessage(
          encodeMessage({ qntx: 1, doc: DOC_1, id: 1, provider: "webln", method: "bogus" }),
          { origin: "https://app.example", isMainFrame: true },
        ),
      ),
    ).toMatchObject({ error: { code: MiniAppErrorCode.UnsupportedMethod } });
    expect(
      parseReply(
        s.receiveMessage(
          encodeMessage({ qntx: 1, doc: DOC_1, id: 2, provider: "host", method: "bogus" }),
          { origin: "https://app.example", isMainFrame: true },
        ),
      ),
    ).toMatchObject({ error: { code: MiniAppErrorCode.MethodNotFound } });
    expect(
      parseReply(
        s.receiveMessage(
          encodeMessage({
            qntx: 1,
            doc: DOC_1,
            id: 3,
            provider: "host",
            method: "openUrl",
            params: { url: "http://x.example" },
          }),
          { origin: "https://app.example", isMainFrame: true },
        ),
      ),
    ).toMatchObject({ error: { code: MiniAppErrorCode.InvalidParams } });
    expect(
      parseReply(
        s.receiveMessage(
          encodeMessage({ qntx: 1, doc: DOC_1, id: 4, provider: "eip1193", method: "errReturn" }),
          { origin: "https://app.example", isMainFrame: true },
        ),
      ),
    ).toMatchObject({ error: { code: -32010 } });

    routeMode = "throw-custom";
    expect(
      parseReply(
        s.receiveMessage(
          encodeMessage({ qntx: 1, doc: DOC_1, id: 5, provider: "eip1193", method: "x" }),
          { origin: "https://app.example", isMainFrame: true },
        ),
      ),
    ).toMatchObject({ error: { code: 4001 } });

    routeMode = "throw-plain";
    expect(
      parseReply(
        s.receiveMessage(
          encodeMessage({ qntx: 1, doc: DOC_1, id: 6, provider: "eip1193", method: "y" }),
          { origin: "https://app.example", isMainFrame: true },
        ),
      ),
    ).toMatchObject({ error: { code: MiniAppErrorCode.InternalError } });

    routeMode = "reject";
    s.receiveMessage(
      encodeMessage({ qntx: 1, doc: DOC_1, id: 7, provider: "eip1193", method: "z" }),
      { origin: "https://app.example", isMainFrame: true },
    );
    await Promise.resolve();

    for (let i = 0; i < 67; i += 1) {
      const hex = i.toString(16).padStart(12, "0");
      const d = `00000000-0000-4000-8000-${hex}`;
      s.receiveMessage(
        encodeMessage({
          qntx: 1,
          doc: d,
          id: 1,
          provider: "host",
          method: "setBackHandler",
          params: { enabled: true },
        }),
        { origin: "https://app.example", isMainFrame: true },
      );
    }

    failPost = true;
    expect(s.handleBack()).toBe("closed");
    expect(s.getSnapshot().status).toBe("idle");
    expect(notifications.length).toBeGreaterThan(0);
    unsub();

    let modeBg: "ok" | "bad" = "ok";
    const bgLoader = createManifestLoader({
      verifyEvent: () => true,
      fetchManifest: makeBgFetch(() => modeBg),
    });
    const s2 = createMiniAppSession({
      loader: bgLoader,
      hostVersion: "1.0.0",
      host: { name: "Host", rdns: "org.host" },
      platform: "web",
      postMessage: () => undefined,
    });
    await bgLoader.open("https://app.example").refresh;
    modeBg = "bad";
    s2.open("app.example");
    await flushMicrotasks();
    expect(s2.getSnapshot().status).toBe("unavailable");

    modeBg = "ok";
    await bgLoader.open("https://app.example").refresh;
    s2.open("app.example");
    await Promise.resolve();
    expect(
      parseReply(
        s2.receiveMessage(
          encodeMessage({ qntx: 1, doc: DOC_1, id: 1, provider: "nostr", method: "getPublicKey" }),
          { origin: "https://app.example", isMainFrame: true },
        ),
      ),
    ).toMatchObject({ error: { code: MiniAppErrorCode.UnsupportedMethod } });

    const s3 = createMiniAppSession({
      loader: bgLoader,
      hostVersion: "1.0.0",
      host: { name: "Host", rdns: "org.host" },
      platform: "web",
      postMessage: () => {
        throw new Error("gone");
      },
    });
    s3.open("app.example");
    await Promise.resolve();
    s3.emitAccountChanged(null);
    expect(s3.getSnapshot()).toMatchObject({ status: "running", disconnected: true });
    s3.close();
    s3.close();
  });
});
