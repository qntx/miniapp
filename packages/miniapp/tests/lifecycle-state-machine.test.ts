import * as fc from "fast-check";
import { describe, expect, test } from "vite-plus/test";

import {
  createManifestLoader,
  createMiniAppSession,
  MINIAPP_MINIMIZE_EXPIRY_MS,
  MINIAPP_SPLASH_TIMEOUT_MS,
} from "../src/host/index.ts";
import type { ManifestFetchResult, MiniAppClock } from "../src/host/index.ts";
import { ASSOCIATION_EVENT_KIND, computeManifestDigest } from "../src/manifest/index.ts";
import { encodeMessage } from "../src/protocol/index.ts";

class FakeClock implements MiniAppClock {
  time = 0;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; cb: () => void }>();

  now = (): number => this.time;
  setTimeout = (cb: () => void, ms: number): number => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.time + ms, cb });
    return id;
  };
  clearTimeout = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };
  advance(ms: number): void {
    const target = this.time + ms;
    while (true) {
      let nextKey: number | undefined;
      let nextAt = target + 1;
      for (const [key, entry] of this.timers) {
        if (entry.at <= target && entry.at < nextAt) {
          nextAt = entry.at;
          nextKey = key;
        }
      }
      if (nextKey === undefined) {
        break;
      }
      const entry = this.timers.get(nextKey);
      this.timers.delete(nextKey);
      if (entry !== undefined) {
        this.time = entry.at;
        entry.cb();
      }
    }
    this.time = target;
  }
}

function makeBytes(origin: string): Uint8Array {
  const base = {
    version: 1,
    name: "SM App",
    description: "State machine test",
    icon: `${origin}/i.png`,
    splashBackgroundColor: "#000000",
    entry: "/start",
    platforms: ["web"],
    requiredCapabilities: [],
    nostrKinds: [1],
  };
  const digest = computeManifestDigest(base);
  return new TextEncoder().encode(
    JSON.stringify({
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
    }),
  );
}

const flushMicrotasks = async (): Promise<void> => {
  await new Promise<void>((resolve) => {
    queueMicrotask(resolve);
  });
  await new Promise<void>((resolve) => {
    queueMicrotask(resolve);
  });
};

type Model = {
  status: "idle" | "loading" | "running";
  visibility: "visible" | "minimized";
  splashVisible: boolean;
  backHandlerEnabled: boolean;
  disconnected: boolean;
  instanceId: number;
  doc: string | undefined;
  retiredDocs: string[];
  idCounter: number;
  cachedReady: boolean;
};

type Real = {
  clock: FakeClock;
  session: ReturnType<typeof createMiniAppSession>;
  resolvePending: (() => void) | undefined;
};

const DOC_1 = "11111111-1111-4111-8111-111111111111";
const DOC_2 = "22222222-2222-4222-8222-222222222222";

function resetToIdle(m: Model): void {
  m.status = "idle";
  m.visibility = "visible";
  m.splashVisible = false;
  m.backHandlerEnabled = false;
  m.disconnected = false;
  m.doc = undefined;
  m.retiredDocs = [];
  m.idCounter = 0;
}

function retireCurrentDoc(m: Model): void {
  if (m.doc !== undefined) {
    m.retiredDocs.push(m.doc);
    m.backHandlerEnabled = false;
  }
  m.doc = undefined;
  m.idCounter = 0;
}

function assertSynced(m: Model, r: Real): void {
  const snap = r.session.getSnapshot();
  if (snap.status !== m.status) {
    throw new Error(`status mismatch: ${snap.status} !== ${m.status}`);
  }
  if (
    snap.status === "running" &&
    (snap.visibility !== m.visibility ||
      snap.splashVisible !== m.splashVisible ||
      snap.backHandlerEnabled !== m.backHandlerEnabled ||
      snap.disconnected !== m.disconnected)
  ) {
    throw new Error(`running state mismatch: ${JSON.stringify(snap)} vs ${JSON.stringify(m)}`);
  }
  if (r.session.getCurrentDocumentId() !== m.doc) {
    throw new Error(
      `doc mismatch: ${String(r.session.getCurrentDocumentId())} !== ${String(m.doc)}`,
    );
  }
}

function buildCommands(): fc.Arbitrary<fc.AsyncCommand<Model, Real>> {
  const openCmd: fc.Arbitrary<fc.AsyncCommand<Model, Real>> = fc.constant({
    check: (m: Readonly<Model>) => m.status === "idle",
    async run(m: Model, r: Real) {
      r.resolvePending = undefined;
      r.session.open("app.example");
      m.instanceId += 1;
      m.doc = undefined;
      m.retiredDocs = [];
      m.idCounter = 0;
      m.visibility = "visible";
      m.backHandlerEnabled = false;
      m.disconnected = false;
      if (m.cachedReady) {
        m.status = "running";
        m.splashVisible = true;
        await flushMicrotasks();
      } else {
        m.status = "loading";
        m.splashVisible = false;
      }
      assertSynced(m, r);
    },
    toString: () => "open",
  });
  const completeLoadCmd: fc.Arbitrary<fc.AsyncCommand<Model, Real>> = fc.constant({
    check: (m: Readonly<Model>) => m.status === "loading",
    async run(m: Model, r: Real) {
      const resolver = r.resolvePending;
      r.resolvePending = undefined;
      resolver?.();
      await flushMicrotasks();
      m.cachedReady = true;
      m.status = "running";
      m.visibility = "visible";
      m.splashVisible = true;
      m.backHandlerEnabled = false;
      m.disconnected = false;
      m.doc = undefined;
      m.retiredDocs = [];
      m.idCounter = 0;
      assertSynced(m, r);
    },
    toString: () => "completeLoad",
  });
  return fc.oneof(
    { weight: 2, arbitrary: openCmd },
    { weight: 4, arbitrary: completeLoadCmd },
    fc.tuple(fc.constantFrom(DOC_1, DOC_2), fc.boolean()).map(([doc, backHandler]) => ({
      check: (m: Readonly<Model>) =>
        m.status === "running" && !m.disconnected && !m.retiredDocs.includes(doc),
      async run(m: Model, r: Real) {
        await Promise.resolve();
        if (doc !== m.doc) {
          retireCurrentDoc(m);
          m.doc = doc;
        }
        m.idCounter += 1;
        r.session.receiveMessage(
          encodeMessage({
            qntx: 1,
            doc,
            id: m.idCounter,
            provider: "host",
            method: "ready",
            params: { sdkVersion: "0.1.0", backHandler },
          }),
          { origin: "https://app.example", isMainFrame: true },
        );
        m.splashVisible = false;
        m.backHandlerEnabled = backHandler;
        assertSynced(m, r);
      },
      toString: () => `ready(${doc.slice(0, 4)},${String(backHandler)})`,
    })),
    fc.tuple(fc.constantFrom(DOC_1, DOC_2), fc.boolean()).map(([doc, enabled]) => ({
      check: (m: Readonly<Model>) =>
        m.status === "running" && !m.disconnected && !m.retiredDocs.includes(doc),
      async run(m: Model, r: Real) {
        await Promise.resolve();
        if (doc !== m.doc) {
          retireCurrentDoc(m);
          m.doc = doc;
        }
        m.idCounter += 1;
        r.session.receiveMessage(
          encodeMessage({
            qntx: 1,
            doc,
            id: m.idCounter,
            provider: "host",
            method: "setBackHandler",
            params: { enabled },
          }),
          { origin: "https://app.example", isMainFrame: true },
        );
        m.backHandlerEnabled = enabled;
        assertSynced(m, r);
      },
      toString: () => `setBackHandler(${doc.slice(0, 4)},${String(enabled)})`,
    })),
    fc.constant({
      check: () => true,
      async run(m: Model, r: Real) {
        await Promise.resolve();
        r.session.navigated("https://app.example/next");
        assertSynced(m, r);
      },
      toString: () => "navigateSameOrigin",
    }),
    fc.constant({
      check: () => true,
      async run(m: Model, r: Real) {
        await Promise.resolve();
        r.session.navigated("https://other.example/");
        if (m.status === "running") {
          retireCurrentDoc(m);
          m.backHandlerEnabled = false;
          m.disconnected = true;
        }
        assertSynced(m, r);
      },
      toString: () => "navigateOffOrigin",
    }),
    fc.constant({
      check: () => true,
      async run(m: Model, r: Real) {
        await Promise.resolve();
        const reply = r.session.receiveMessage(
          encodeMessage({
            qntx: 1,
            doc: DOC_1,
            id: 9999,
            provider: "host",
            method: "setBackHandler",
            params: { enabled: true },
          }),
          { origin: "https://evil.example", isMainFrame: false },
        );
        if (reply !== undefined) {
          throw new Error("cross-origin subframe received a reply");
        }
        assertSynced(m, r);
      },
      toString: () => "subframe",
    }),
    fc.constant({
      check: () => true,
      async run(m: Model, r: Real) {
        await Promise.resolve();
        r.session.minimize();
        if (m.status === "running") {
          m.visibility = "minimized";
        }
        assertSynced(m, r);
      },
      toString: () => "minimize",
    }),
    fc.constant({
      check: () => true,
      async run(m: Model, r: Real) {
        await Promise.resolve();
        r.session.restore();
        if (m.status === "running") {
          m.visibility = "visible";
        }
        assertSynced(m, r);
      },
      toString: () => "restore",
    }),
    fc.constant({
      check: () => true,
      async run(m: Model, r: Real) {
        await Promise.resolve();
        r.clock.advance(MINIAPP_SPLASH_TIMEOUT_MS);
        if (m.status === "running") {
          m.splashVisible = false;
        }
        assertSynced(m, r);
      },
      toString: () => "advanceSplash",
    }),
    fc.constant({
      check: () => true,
      async run(m: Model, r: Real) {
        await Promise.resolve();
        r.clock.advance(MINIAPP_MINIMIZE_EXPIRY_MS);
        if (m.status === "running") {
          m.splashVisible = false;
          if (m.visibility === "minimized") {
            resetToIdle(m);
          }
        }
        assertSynced(m, r);
      },
      toString: () => "advanceExpire",
    }),
    fc.constant({
      check: () => true,
      async run(m: Model, r: Real) {
        await Promise.resolve();
        const snap = r.session.getSnapshot();
        if (snap.status === "running") {
          r.session.markDisconnected(snap.instanceId);
          m.disconnected = true;
        }
        assertSynced(m, r);
      },
      toString: () => "disconnect",
    }),
    fc.constant({
      check: () => true,
      async run(m: Model, r: Real) {
        await Promise.resolve();
        const outcome = r.session.handleBack();
        if (m.status !== "running" || m.visibility !== "visible") {
          if (outcome !== "ignored") {
            throw new Error(`expected ignored, got ${outcome}`);
          }
        } else if (!m.backHandlerEnabled || m.disconnected) {
          if (outcome !== "closed") {
            throw new Error(`expected closed, got ${outcome}`);
          }
          resetToIdle(m);
        } else if (outcome !== "dispatched") {
          throw new Error(`expected dispatched, got ${outcome}`);
        }
        assertSynced(m, r);
      },
      toString: () => "back",
    }),
    fc.constant({
      check: () => true,
      async run(m: Model, r: Real) {
        await Promise.resolve();
        r.resolvePending?.();
        r.resolvePending = undefined;
        r.session.close();
        resetToIdle(m);
        assertSynced(m, r);
      },
      toString: () => "close",
    }),
  );
}

function makeFetchManifest(
  model: Model,
  real: Real,
): (_url: string, opts: { readonly signal: AbortSignal }) => Promise<ManifestFetchResult> {
  return async (_url, opts) => {
    if (model.cachedReady) {
      return Promise.resolve({ kind: "ok", bytes: makeBytes("https://app.example") });
    }
    return new Promise<ManifestFetchResult>((resolve) => {
      const finish = (): void => {
        opts.signal.removeEventListener("abort", onAbort);
        resolve({ kind: "ok", bytes: makeBytes("https://app.example") });
      };
      const onAbort = (): void => {
        if (real.resolvePending === finish) {
          real.resolvePending = undefined;
        }
        resolve({ kind: "error" });
      };
      real.resolvePending = finish;
      opts.signal.addEventListener("abort", onAbort);
    });
  };
}

describe("V3 fast-check lifecycle/session state machine", () => {
  test("maintains invariants across cold start, doc reload, setBackHandler, off-origin nav, timers, and close", async () => {
    const cmds = buildCommands();
    let runs = 0;
    await fc.assert(
      fc.property(fc.commands([cmds], { maxCommands: 40 }), async (commands) => {
        runs += 1;
        const clock = new FakeClock();
        const model: Model = {
          status: "idle",
          visibility: "visible",
          splashVisible: false,
          backHandlerEnabled: false,
          disconnected: false,
          instanceId: 0,
          doc: undefined,
          retiredDocs: [],
          idCounter: 0,
          cachedReady: false,
        };
        const real: Real = {
          clock,
          session: undefined as unknown as ReturnType<typeof createMiniAppSession>,
          resolvePending: undefined,
        };
        const loader = createManifestLoader({
          now: clock.now,
          verifyEvent: () => true,
          fetchManifest: makeFetchManifest(model, real),
        });
        real.session = createMiniAppSession({
          loader,
          hostVersion: "1.0.0",
          host: { name: "Host", rdns: "org.host" },
          platform: "web",
          clock,
          postMessage: () => undefined,
        });
        await fc.asyncModelRun(() => ({ model, real }), commands);
      }),
      { numRuns: 50 },
    );
    expect(runs).toBe(50);
  });
});
