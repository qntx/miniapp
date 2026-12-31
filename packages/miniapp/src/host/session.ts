import {
  MINIAPP_PROTOCOL_VERSION,
  MiniAppErrorCode,
  encodeMessage,
  parseRequest,
  parseUrl,
  validateTypedRequest,
} from "../protocol/index.ts";
import type {
  HostInfo,
  MiniAppCapability,
  MiniAppEventMessage,
  MiniAppPlatform,
  MiniAppRequest,
} from "../protocol/index.ts";
import { createMiniAppLifecycle } from "./lifecycle.ts";
import type { MiniAppClock, MiniAppLifecycle, MiniAppState } from "./lifecycle.ts";
import type { ManifestLoader } from "./manifest-loader.ts";

const DEFAULT_RATE_LIMIT_PER_MINUTE = 120;
const RATE_WINDOW_MS = 60_000;
const RETIRED_DOCS_CAP = 64;

/** Trusted sender metadata observed by the host container (never supplied by the guest). */
export type MiniAppSender = {
  readonly origin: string;
  readonly isMainFrame: boolean;
};

/** Context passed to the extensible host RPC router. */
export type MiniAppRouterContext = {
  readonly request: MiniAppRequest;
  readonly state: Extract<MiniAppState, { readonly status: "running" }>;
  readonly origin: string;
  readonly instanceId: number;
  readonly doc: string;
};

/** Error return value for custom host routers. */
export type MiniAppRouteError = { readonly code: number; readonly message: string };

/** Result returned by a custom host RPC router. */
export type MiniAppRouteOutcome =
  | { readonly result: unknown }
  | { readonly error: MiniAppRouteError };

/** Dependencies for `createMiniAppSession`. */
export type MiniAppSessionDeps = {
  readonly loader: ManifestLoader;
  readonly hostVersion: string;
  readonly host: HostInfo;
  readonly platform: MiniAppPlatform;
  readonly capabilities?: ReadonlyArray<MiniAppCapability>;
  // oxlint-disable-next-line typescript/no-restricted-types -- JSON wire uses null for guest pubkey
  readonly pubkey?: string | null;
  readonly allowDevOrigin?: boolean;
  readonly clock?: MiniAppClock;
  readonly rateLimitPerMinute?: number;
  readonly postMessage: (encoded: string, targetOrigin: string, instanceId: number) => void;
  readonly onRequest?: (
    context: MiniAppRouterContext,
  ) => MiniAppRouteOutcome | Promise<MiniAppRouteOutcome>;
  readonly onDocumentReload?: (origin: string, instanceId: number, previousDoc: string) => void;
  readonly onDeveloperKeyRotated?: (
    origin: string,
    previousPubkey: string,
    nextPubkey: string,
    instanceId: number,
  ) => void;
  readonly onDispose?: (instanceId: number) => void;
  readonly onExpire?: (instanceId: number) => void;
};

/** Host session combining single-instance lifecycle with origin, main-frame, doc, and rate gating. */
export type MiniAppSession = MiniAppLifecycle & {
  readonly receiveMessage: (raw: unknown, sender: MiniAppSender) => string | undefined;
  readonly navigated: (url: string) => void;
  // oxlint-disable-next-line typescript/no-restricted-types -- JSON wire uses null for guest pubkey
  readonly emitAccountChanged: (pubkey: string | null) => void;
  readonly getCurrentDocumentId: () => string | undefined;
};

function asErrorOutcome(error: unknown): MiniAppRouteError {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "number" &&
    Number.isSafeInteger(error.code) &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return { code: error.code, message: error.message };
  }
  return { code: MiniAppErrorCode.InternalError, message: "Internal error" };
}

/**
 * Host session implementing the unified v1 wire protocol acceptance pipeline:
 *
 * 1. Running, connected, `isMainFrame === true`, exact `sender.origin === state.site.origin`.
 * 2. Strict `parseRequest` (128 KiB UTF-8 cap, exact keys, UUIDv4 `doc`, safe-int `id >= 1`).
 * 3. Per-session rate limit (`-32005 RateLimited`) checked BEFORE any document state update.
 * 4. Retired `doc` rejection (`RETIRED_DOCS_CAP = 64`), reload invalidation on new `doc`, and strictly
 *    increasing `id` (`highWater`) within each document.
 * 5. Built-in `host.ready` and `host.setBackHandler`, plus extensible `onRequest` router.
 */
export function createMiniAppSession(deps: MiniAppSessionDeps): MiniAppSession {
  const now = deps.clock?.now ?? (() => Date.now());
  const rateLimit = deps.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MINUTE;
  let backDispatchFailed = false;
  let currentDoc: string | undefined;
  let highWater = 0;
  let retiredDocs: string[] = [];
  let hitTimestamps: number[] = [];

  const resetAllState = (): void => {
    currentDoc = undefined;
    highWater = 0;
    retiredDocs = [];
    hitTimestamps = [];
  };

  const isRateLimited = (): boolean => {
    const current = now();
    const cutoff = current - RATE_WINDOW_MS;
    hitTimestamps = hitTimestamps.filter((ts) => ts > cutoff);
    if (hitTimestamps.length >= rateLimit) {
      return true;
    }
    hitTimestamps.push(current);
    return false;
  };

  const emitEvent = (
    event: MiniAppEventMessage,
    targetOrigin: string,
    instanceId: number,
  ): void => {
    const withDoc: MiniAppEventMessage =
      currentDoc === undefined ? event : { ...event, doc: currentDoc };
    deps.postMessage(encodeMessage(withDoc), targetOrigin, instanceId);
  };

  const lifecycle = createMiniAppLifecycle({
    loader: deps.loader,
    platform: deps.platform,
    hostVersion: deps.hostVersion,
    ...(deps.allowDevOrigin === undefined ? {} : { allowDevOrigin: deps.allowDevOrigin }),
    ...(deps.clock === undefined ? {} : { clock: deps.clock }),
    ...(deps.onDeveloperKeyRotated === undefined
      ? {}
      : { onDeveloperKeyRotated: deps.onDeveloperKeyRotated }),
    onDispose(instanceId) {
      resetAllState();
      deps.onDispose?.(instanceId);
    },
    ...(deps.onExpire === undefined ? {} : { onExpire: deps.onExpire }),
    onNotify(event, targetOrigin, instanceId) {
      try {
        emitEvent(event, targetOrigin, instanceId);
      } catch {
        if (event.event === "host:back") {
          backDispatchFailed = true;
        }
        lifecycle.markDisconnected(instanceId);
      }
    },
  });

  const resetDocumentState = (
    notifyReload: boolean,
    origin?: string,
    instanceId?: number,
  ): void => {
    const previous = currentDoc;
    if (previous !== undefined) {
      retiredDocs.push(previous);
      if (retiredDocs.length > RETIRED_DOCS_CAP) {
        retiredDocs.shift();
      }
      if (instanceId !== undefined) {
        lifecycle.setBackHandler(instanceId, false);
      }
      if (notifyReload && origin !== undefined && instanceId !== undefined) {
        deps.onDocumentReload?.(origin, instanceId, previous);
      }
    }
    currentDoc = undefined;
    highWater = 0;
  };

  const deliverReply = (
    encoded: string,
    targetOrigin: string,
    instanceId: number,
    doc: string,
  ): void => {
    const latest = lifecycle.getSnapshot();
    if (
      latest.status !== "running" ||
      latest.disconnected ||
      latest.instanceId !== instanceId ||
      currentDoc !== doc
    ) {
      return;
    }
    try {
      deps.postMessage(encoded, targetOrigin, instanceId);
    } catch {
      lifecycle.markDisconnected(instanceId);
    }
  };

  function receiveMessage(raw: unknown, sender: MiniAppSender): string | undefined {
    const state = lifecycle.getSnapshot();
    if (
      state.status !== "running" ||
      state.disconnected ||
      !sender.isMainFrame ||
      sender.origin !== state.site.origin
    ) {
      return undefined;
    }
    const request = parseRequest(raw);
    if (request === undefined) {
      return undefined;
    }
    const { doc, id, provider, method, params } = request;

    // Check rate limit before document switching so doc-id churn cannot bypass the cap.
    if (isRateLimited()) {
      return encodeMessage({
        qntx: MINIAPP_PROTOCOL_VERSION,
        doc,
        id,
        error: { code: MiniAppErrorCode.RateLimited, message: "Rate limit exceeded" },
      });
    }

    if (retiredDocs.includes(doc)) {
      return undefined;
    }
    if (doc !== currentDoc) {
      resetDocumentState(true, state.site.origin, state.instanceId);
      currentDoc = doc;
      highWater = 0;
    }
    if (id <= highWater) {
      return undefined;
    }
    highWater = id;

    const validity = validateTypedRequest(request);
    if (validity !== "ok") {
      const code =
        validity === "unsupported-method"
          ? MiniAppErrorCode.UnsupportedMethod
          : validity === "method-not-found"
            ? MiniAppErrorCode.MethodNotFound
            : MiniAppErrorCode.InvalidParams;
      const message = validity === "invalid-params" ? "Invalid parameters" : "Unsupported method";
      return encodeMessage({
        qntx: MINIAPP_PROTOCOL_VERSION,
        doc,
        id,
        error: { code, message },
      });
    }

    if (provider === "host" && method === "ready") {
      const backHandler =
        typeof params === "object" &&
        params !== null &&
        !Array.isArray(params) &&
        "backHandler" in params &&
        typeof params["backHandler"] === "boolean"
          ? params["backHandler"]
          : undefined;
      lifecycle.markReady(state.instanceId, backHandler);
      const updated = lifecycle.getSnapshot();
      const visibility = updated.status === "running" ? updated.visibility : state.visibility;
      return encodeMessage({
        qntx: MINIAPP_PROTOCOL_VERSION,
        doc,
        id,
        result: {
          hostVersion: deps.hostVersion,
          protocolVersion: MINIAPP_PROTOCOL_VERSION,
          platform: deps.platform,
          capabilities: deps.capabilities ?? [],
          visibility,
          pubkey: deps.pubkey ?? null,
          host: deps.host,
        },
      });
    }

    if (provider === "host" && method === "setBackHandler") {
      const enabled =
        typeof params === "object" &&
        params !== null &&
        !Array.isArray(params) &&
        "enabled" in params &&
        params["enabled"] === true;
      lifecycle.setBackHandler(state.instanceId, enabled);
      return encodeMessage({
        qntx: MINIAPP_PROTOCOL_VERSION,
        doc,
        id,
        result: { enabled },
      });
    }

    if (deps.onRequest === undefined) {
      return encodeMessage({
        qntx: MINIAPP_PROTOCOL_VERSION,
        doc,
        id,
        error: { code: MiniAppErrorCode.UnsupportedMethod, message: "Unsupported method" },
      });
    }

    let routed: MiniAppRouteOutcome | Promise<MiniAppRouteOutcome>;
    try {
      routed = deps.onRequest({
        request,
        state,
        origin: state.site.origin,
        instanceId: state.instanceId,
        doc,
      });
    } catch (error) {
      return encodeMessage({
        qntx: MINIAPP_PROTOCOL_VERSION,
        doc,
        id,
        error: asErrorOutcome(error),
      });
    }

    if (routed instanceof Promise) {
      const { instanceId } = state;
      const targetOrigin = state.site.origin;
      void (async (): Promise<void> => {
        try {
          const outcome = await routed;
          const encoded =
            "error" in outcome
              ? encodeMessage({ qntx: MINIAPP_PROTOCOL_VERSION, doc, id, error: outcome.error })
              : encodeMessage({ qntx: MINIAPP_PROTOCOL_VERSION, doc, id, result: outcome.result });
          deliverReply(encoded, targetOrigin, instanceId, doc);
        } catch (error: unknown) {
          const encoded = encodeMessage({
            qntx: MINIAPP_PROTOCOL_VERSION,
            doc,
            id,
            error: asErrorOutcome(error),
          });
          deliverReply(encoded, targetOrigin, instanceId, doc);
        }
      })();
      return undefined;
    }

    return "error" in routed
      ? encodeMessage({ qntx: MINIAPP_PROTOCOL_VERSION, doc, id, error: routed.error })
      : encodeMessage({ qntx: MINIAPP_PROTOCOL_VERSION, doc, id, result: routed.result });
  }

  function navigated(url: string): void {
    const state = lifecycle.getSnapshot();
    if (state.status !== "running") {
      return;
    }
    const nextOrigin = parseUrl(url)?.origin;
    if (nextOrigin !== state.site.origin) {
      resetDocumentState(true, state.site.origin, state.instanceId);
      lifecycle.setBackHandler(state.instanceId, false);
      lifecycle.markDisconnected(state.instanceId);
    }
  }

  // oxlint-disable-next-line typescript/no-restricted-types -- JSON wire uses null for guest pubkey
  function emitAccountChanged(pubkey: string | null): void {
    const state = lifecycle.getSnapshot();
    if (state.status !== "running" || state.disconnected) {
      return;
    }
    try {
      emitEvent(
        { qntx: MINIAPP_PROTOCOL_VERSION, event: "host:accountChanged", data: { pubkey } },
        state.site.origin,
        state.instanceId,
      );
    } catch {
      lifecycle.markDisconnected(state.instanceId);
    }
  }

  function handleBack(): "dispatched" | "closed" | "ignored" {
    backDispatchFailed = false;
    const outcome = lifecycle.handleBack();
    if (backDispatchFailed) {
      backDispatchFailed = false;
      lifecycle.close();
      return "closed";
    }
    return outcome;
  }

  return {
    ...lifecycle,
    handleBack,
    receiveMessage,
    navigated,
    emitAccountChanged,
    getCurrentDocumentId: () => currentDoc,
  };
}
