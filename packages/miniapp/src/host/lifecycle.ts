import { MINIAPP_PROTOCOL_VERSION, MiniAppVisibility } from "../protocol/index.ts";
import type { MiniAppEventMessage, MiniAppPlatform } from "../protocol/index.ts";
import { resolveMiniAppLaunchUrl } from "./manifest-loader.ts";
import type { ManifestLoader, ManifestLoadResult, VerifiedMiniApp } from "./manifest-loader.ts";

/** Duration before the splash overlay automatically clears (10 seconds). */
export const MINIAPP_SPLASH_TIMEOUT_MS = 10_000;

/** Duration before a minimized miniapp expires and closes (15 minutes). */
export const MINIAPP_MINIMIZE_EXPIRY_MS: number = 15 * 60 * 1000;

/** Injected timer/clock interface for deterministic state-machine testing. */
export type MiniAppClock = {
  readonly now: () => number;
  readonly setTimeout: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
};

/** Reason a miniapp cannot be launched. */
export type MiniAppUnavailableReason =
  | "invalid-origin"
  | "invalid-manifest"
  | "network-error"
  | "outdated-host"
  | "blocked"
  | "login-required"
  | "old-webview";

/** Single-instance lifecycle state snapshot. */
export type MiniAppState =
  | { readonly status: "idle" }
  | {
      readonly status: "loading";
      readonly instanceId: number;
      readonly host: string;
      readonly origin: string;
    }
  | {
      readonly status: "running";
      readonly instanceId: number;
      readonly site: VerifiedMiniApp;
      readonly launchUrl: string;
      readonly visibility: MiniAppVisibility;
      readonly splashVisible: boolean;
      readonly backHandlerEnabled: boolean;
      readonly disconnected: boolean;
    }
  | {
      readonly status: "unavailable";
      readonly host: string;
      readonly reason: MiniAppUnavailableReason;
    };

/** Dependencies for `createMiniAppLifecycle`. */
export type MiniAppLifecycleDeps = {
  readonly loader: ManifestLoader;
  readonly allowDevOrigin?: boolean;
  readonly platform?: MiniAppPlatform;
  readonly hostVersion?: string;
  readonly clock?: MiniAppClock;
  readonly onNotify?: (event: MiniAppEventMessage, origin: string, instanceId: number) => void;
  readonly onDeveloperKeyRotated?: (
    origin: string,
    previousPubkey: string,
    nextPubkey: string,
    instanceId: number,
  ) => void;
  readonly onDispose?: (instanceId: number) => void;
  readonly onExpire?: (instanceId: number) => void;
};

/** Single-instance lifecycle controller. */
export type MiniAppLifecycle = {
  readonly getSnapshot: () => MiniAppState;
  readonly subscribe: (listener: () => void) => () => void;
  readonly open: (host: string, path?: string) => void;
  readonly markReady: (instanceId: number, backHandler?: boolean) => void;
  readonly setBackHandler: (instanceId: number, enabled: boolean) => void;
  readonly minimize: () => void;
  readonly restore: () => void;
  readonly handleBack: () => "dispatched" | "closed" | "ignored";
  readonly markDisconnected: (instanceId: number) => void;
  readonly close: () => void;
};

const IDLE_STATE: MiniAppState = /* @__PURE__ */ Object.freeze({ status: "idle" });
const DEV_HOST_RE = /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i;
const SEMVER_PARTS_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function parseSemver(version: string):
  | {
      readonly major: number;
      readonly minor: number;
      readonly patch: number;
      readonly hasPrerelease: boolean;
    }
  | undefined {
  const match = SEMVER_PARTS_RE.exec(version);
  if (match === null) {
    return undefined;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    hasPrerelease: match[4] !== undefined,
  };
}

function isHostCompatible(
  site: VerifiedMiniApp,
  platform: MiniAppPlatform | undefined,
  hostVersion: string | undefined,
): boolean {
  if (platform !== undefined && !site.platforms.includes(platform)) {
    return false;
  }
  if (site.minHostVersion === undefined || hostVersion === undefined) {
    return true;
  }
  const actual = parseSemver(hostVersion);
  const required = parseSemver(site.minHostVersion);
  if (actual === undefined || required === undefined) {
    return false;
  }
  if (actual.major !== required.major) {
    return actual.major > required.major;
  }
  if (actual.minor !== required.minor) {
    return actual.minor > required.minor;
  }
  if (actual.patch !== required.patch) {
    return actual.patch > required.patch;
  }
  return !actual.hasPrerelease;
}

const defaultClock: MiniAppClock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- handle originated from globalThis.setTimeout
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

function candidateOrigin(host: string, allowDevOrigin: boolean): string {
  const trimmed = host.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  const scheme = allowDevOrigin && DEV_HOST_RE.test(trimmed) ? "http" : "https";
  return `${scheme}://${trimmed}`;
}

/**
 * Single-instance host lifecycle controller owning splash timeout (10 s), minimized expiry (15
 * min), v1 `host:*` event emission, and deterministic teardown before mounting new instances.
 */
export function createMiniAppLifecycle(deps: MiniAppLifecycleDeps): MiniAppLifecycle {
  const allowDevOrigin = deps.allowDevOrigin === true;
  const clock = deps.clock ?? defaultClock;
  let state: MiniAppState = IDLE_STATE;
  let nextInstanceId = 1;
  let splashTimer: unknown;
  let minimizeTimer: unknown;
  const subscribers = new Set<() => void>();

  function emit(): void {
    for (const listener of subscribers) {
      if (subscribers.has(listener)) {
        listener();
      }
    }
  }

  function setState(next: MiniAppState): void {
    state = next;
    emit();
  }

  function clearSplashTimer(): void {
    if (splashTimer !== undefined) {
      clock.clearTimeout(splashTimer);
      splashTimer = undefined;
    }
  }

  function clearMinimizeTimer(): void {
    if (minimizeTimer !== undefined) {
      clock.clearTimeout(minimizeTimer);
      minimizeTimer = undefined;
    }
  }

  function clearTimers(): void {
    clearSplashTimer();
    clearMinimizeTimer();
  }

  function teardownActive(): void {
    clearTimers();
    deps.loader.cancel();
    if (state.status === "running" || state.status === "loading") {
      deps.onDispose?.(state.instanceId);
    }
  }

  function startSplashTimer(instanceId: number): void {
    clearSplashTimer();
    splashTimer = clock.setTimeout(() => {
      splashTimer = undefined;
      if (state.status === "running" && state.instanceId === instanceId && state.splashVisible) {
        setState({ ...state, splashVisible: false });
      }
    }, MINIAPP_SPLASH_TIMEOUT_MS);
  }

  function close(): void {
    if (state.status === "idle") {
      return;
    }
    teardownActive();
    setState(IDLE_STATE);
  }

  async function applyBackgroundRefresh(
    host: string,
    instanceId: number,
    refresh: Promise<ManifestLoadResult>,
  ): Promise<void> {
    const result = await refresh;
    if (state.status !== "running" || state.instanceId !== instanceId) {
      return;
    }
    if (result.status === "verified") {
      if (result.developerPubkey !== state.site.developerPubkey) {
        const previousPubkey = state.site.developerPubkey;
        clearTimers();
        deps.onDispose?.(instanceId);
        setState(IDLE_STATE);
        deps.onDeveloperKeyRotated?.(
          result.origin,
          previousPubkey,
          result.developerPubkey,
          instanceId,
        );
        return;
      }
      if (!isHostCompatible(result, deps.platform, deps.hostVersion)) {
        clearTimers();
        deps.onDispose?.(instanceId);
        setState({ status: "unavailable", host, reason: "outdated-host" });
        return;
      }
      setState({ ...state, site: result });
      return;
    }
    if (result.status === "invalid-manifest" || result.status === "invalid-origin") {
      clearTimers();
      deps.onDispose?.(instanceId);
      setState({ status: "unavailable", host, reason: result.status });
    }
  }

  async function applyColdRefresh(
    host: string,
    path: string | undefined,
    instanceId: number,
    refresh: Promise<ManifestLoadResult>,
  ): Promise<void> {
    const result = await refresh;
    if (state.status !== "loading" || state.instanceId !== instanceId) {
      return;
    }
    if (result.status === "superseded") {
      return;
    }
    if (result.status === "verified") {
      if (!isHostCompatible(result, deps.platform, deps.hostVersion)) {
        setState({ status: "unavailable", host, reason: "outdated-host" });
        return;
      }
      setState({
        status: "running",
        instanceId,
        site: result,
        launchUrl: resolveMiniAppLaunchUrl(result, path),
        visibility: MiniAppVisibility.Visible,
        splashVisible: true,
        backHandlerEnabled: false,
        disconnected: false,
      });
      startSplashTimer(instanceId);
      return;
    }
    setState({ status: "unavailable", host, reason: result.status });
  }

  function open(host: string, path?: string): void {
    teardownActive();
    const instanceId = nextInstanceId++;
    const origin = candidateOrigin(host, allowDevOrigin);
    const launch = deps.loader.open(origin);
    if (
      launch.cached !== undefined &&
      isHostCompatible(launch.cached, deps.platform, deps.hostVersion)
    ) {
      const site = launch.cached;
      setState({
        status: "running",
        instanceId,
        site,
        launchUrl: resolveMiniAppLaunchUrl(site, path),
        visibility: MiniAppVisibility.Visible,
        splashVisible: true,
        backHandlerEnabled: false,
        disconnected: false,
      });
      startSplashTimer(instanceId);
      void applyBackgroundRefresh(host, instanceId, launch.refresh);
      return;
    }
    setState({ status: "loading", instanceId, host, origin });
    void applyColdRefresh(host, path, instanceId, launch.refresh);
  }

  function markReady(instanceId: number, backHandler?: boolean): void {
    if (state.status !== "running" || state.instanceId !== instanceId) {
      return;
    }
    clearSplashTimer();
    setState({
      ...state,
      splashVisible: false,
      backHandlerEnabled: backHandler === true,
    });
  }

  function setBackHandler(instanceId: number, enabled: boolean): void {
    if (
      state.status !== "running" ||
      state.instanceId !== instanceId ||
      state.backHandlerEnabled === enabled
    ) {
      return;
    }
    setState({ ...state, backHandlerEnabled: enabled });
  }

  function minimize(): void {
    if (state.status !== "running" || state.visibility === MiniAppVisibility.Minimized) {
      return;
    }
    const { instanceId, site } = state;
    setState({ ...state, visibility: MiniAppVisibility.Minimized });
    deps.onNotify?.(
      {
        qntx: MINIAPP_PROTOCOL_VERSION,
        event: "host:visibilityChanged",
        data: { visibility: MiniAppVisibility.Minimized },
      },
      site.origin,
      instanceId,
    );
    clearMinimizeTimer();
    minimizeTimer = clock.setTimeout(() => {
      minimizeTimer = undefined;
      if (
        state.status === "running" &&
        state.instanceId === instanceId &&
        state.visibility === MiniAppVisibility.Minimized
      ) {
        close();
        deps.onExpire?.(instanceId);
      }
    }, MINIAPP_MINIMIZE_EXPIRY_MS);
  }

  function restore(): void {
    if (state.status !== "running" || state.visibility === MiniAppVisibility.Visible) {
      return;
    }
    clearMinimizeTimer();
    const { instanceId, site } = state;
    setState({ ...state, visibility: MiniAppVisibility.Visible });
    deps.onNotify?.(
      {
        qntx: MINIAPP_PROTOCOL_VERSION,
        event: "host:visibilityChanged",
        data: { visibility: MiniAppVisibility.Visible },
      },
      site.origin,
      instanceId,
    );
  }

  function markDisconnected(instanceId: number): void {
    if (state.status !== "running" || state.instanceId !== instanceId || state.disconnected) {
      return;
    }
    setState({ ...state, disconnected: true });
  }

  function handleBack(): "dispatched" | "closed" | "ignored" {
    if (state.status !== "running" || state.visibility !== MiniAppVisibility.Visible) {
      return "ignored";
    }
    if (!state.backHandlerEnabled || state.disconnected) {
      close();
      return "closed";
    }
    const { instanceId, site } = state;
    deps.onNotify?.(
      {
        qntx: MINIAPP_PROTOCOL_VERSION,
        event: "host:back",
        data: {},
      },
      site.origin,
      instanceId,
    );
    return "dispatched";
  }

  return {
    getSnapshot: () => state,
    subscribe(listener) {
      subscribers.add(listener);
      return () => {
        subscribers.delete(listener);
      };
    },
    open,
    markReady,
    setBackHandler,
    minimize,
    restore,
    handleBack,
    markDisconnected,
    close,
  };
}
