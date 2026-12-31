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

type Model = {
  status: "idle" | "running";
  visibility: "visible" | "minimized";
  splashVisible: boolean;
  backHandlerEnabled: boolean;
  disconnected: boolean;
  instanceId: number;
  doc: string | undefined;
  idCounter: number;
};

type Real = {
  clock: FakeClock;
  session: ReturnType<typeof createMiniAppSession>;
  cachedReady: boolean;
};

const DOC = "11111111-1111-4111-8111-111111111111";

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
}

function buildCommands(): fc.Arbitrary<fc.Command<Model, Real>> {
  return fc.oneof(
    fc.constant({
      check: () => true,
      run(m: Model, r: Real) {
        r.session.open("app.example");
        if (r.cachedReady) {
          m.status = "running";
          m.visibility = "visible";
          m.splashVisible = true;
          m.backHandlerEnabled = false;
          m.disconnected = false;
          m.instanceId += 1;
          m.doc = undefined;
          m.idCounter = 0;
        }
        assertSynced(m, r);
      },
      toString: () => "open",
    }),
    fc.boolean().map((backHandler) => ({
      check: (m: Readonly<Model>) => m.status === "running" && !m.disconnected,
      run(m: Model, r: Real) {
        m.idCounter += 1;
        r.session.receiveMessage(
          encodeMessage({
            qntx: 1,
            doc: DOC,
            id: m.idCounter,
            provider: "host",
            method: "ready",
            params: { sdkVersion: "0.1.0", backHandler },
          }),
          { origin: "https://app.example", isMainFrame: true },
        );
        m.splashVisible = false;
        if (backHandler) {
          m.backHandlerEnabled = true;
        }
        m.doc = DOC;
        assertSynced(m, r);
      },
      toString: () => `ready(${String(backHandler)})`,
    })),
    fc.constant({
      check: () => true,
      run(m: Model, r: Real) {
        const reply = r.session.receiveMessage(
          encodeMessage({
            qntx: 1,
            doc: DOC,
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
      run(m: Model, r: Real) {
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
      run(m: Model, r: Real) {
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
      run(m: Model, r: Real) {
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
      run(m: Model, r: Real) {
        r.clock.advance(MINIAPP_MINIMIZE_EXPIRY_MS);
        if (m.status === "running") {
          m.splashVisible = false;
          if (m.visibility === "minimized") {
            m.status = "idle";
            m.visibility = "visible";
            m.backHandlerEnabled = false;
            m.disconnected = false;
            m.doc = undefined;
            m.idCounter = 0;
          }
        }
        assertSynced(m, r);
      },
      toString: () => "advanceExpire",
    }),
    fc.constant({
      check: () => true,
      run(m: Model, r: Real) {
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
      run(m: Model, r: Real) {
        const outcome = r.session.handleBack();
        if (m.status !== "running" || m.visibility !== "visible") {
          if (outcome !== "ignored") {
            throw new Error(`expected ignored, got ${outcome}`);
          }
        } else if (!m.backHandlerEnabled || m.disconnected) {
          if (outcome !== "closed") {
            throw new Error(`expected closed, got ${outcome}`);
          }
          m.status = "idle";
          m.visibility = "visible";
          m.splashVisible = false;
          m.backHandlerEnabled = false;
          m.disconnected = false;
          m.doc = undefined;
          m.idCounter = 0;
        } else if (outcome !== "dispatched") {
          throw new Error(`expected dispatched, got ${outcome}`);
        }
        assertSynced(m, r);
      },
      toString: () => "back",
    }),
    fc.constant({
      check: () => true,
      run(m: Model, r: Real) {
        r.session.close();
        m.status = "idle";
        m.visibility = "visible";
        m.splashVisible = false;
        m.backHandlerEnabled = false;
        m.disconnected = false;
        m.doc = undefined;
        m.idCounter = 0;
        assertSynced(m, r);
      },
      toString: () => "close",
    }),
  );
}

describe("V3 fast-check lifecycle/session state machine", () => {
  test("maintains invariants across arbitrary sequences of open, ready, minimize, restore, timers, disconnect, subframe, and close", async () => {
    const cmds = buildCommands();
    let runs = 0;
    await fc.assert(
      fc.property(fc.commands([cmds], { maxCommands: 40 }), async (commands) => {
        runs += 1;
        const clock = new FakeClock();
        const loader = createManifestLoader({
          now: clock.now,
          verifyEvent: () => true,
          fetchManifest: async (): Promise<ManifestFetchResult> =>
            Promise.resolve({ kind: "ok", bytes: makeBytes("https://app.example") }),
        });
        const session = createMiniAppSession({
          loader,
          hostVersion: "1.0.0",
          host: { name: "Host", rdns: "org.host" },
          platform: "web",
          clock,
          postMessage: () => undefined,
        });
        await loader.open("https://app.example").refresh;
        const model: Model = {
          status: "idle",
          visibility: "visible",
          splashVisible: false,
          backHandlerEnabled: false,
          disconnected: false,
          instanceId: 0,
          doc: undefined,
          idCounter: 0,
        };
        fc.modelRun(() => ({ model, real: { clock, session, cachedReady: true } }), commands);
      }),
      { numRuns: 50 },
    );
    expect(runs).toBe(50);
  });
});
