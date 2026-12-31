import {
  DEFAULT_REQUEST_TIMEOUT_MS_INTERNAL,
  DOC_RE,
  MiniAppErrorCode,
  createDocumentId,
  encodeMessage,
  isExactHostOrigin,
  parseReply,
  reviveBytes,
  validateEventData,
  validateMethodResult,
} from "./deps.ts";
import type { MiniAppEventMessage, MiniAppProvider } from "./deps.ts";

/** Default lifetime of an outstanding RPC request, in milliseconds. */
export const DEFAULT_REQUEST_TIMEOUT_MS: number = DEFAULT_REQUEST_TIMEOUT_MS_INTERNAL;

/** Host rejection or local transport failure. A disconnect never implies a safe retry. */
export class MiniAppRpcError extends Error {
  override name = "MiniAppRpcError";
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** Minimal listener contract for `message` events. */
export type MiniAppMessageEvent = {
  readonly data: unknown;
  readonly source: unknown;
  readonly origin: string;
};

/** Minimal window contract used by `createMiniAppClient` (injectable for tests). */
export type MessageWindow = {
  readonly parent: { postMessage: (text: string, targetOrigin: string) => void };
  readonly location?: {
    readonly origin?: string;
    readonly ancestorOrigins?: {
      readonly [index: number]: string | undefined;
      readonly length: number;
    };
  };
  readonly ReactNativeWebView?: { postMessage: (text: string) => void };
  readonly addEventListener: (name: "message", fn: (event: MiniAppMessageEvent) => void) => void;
  readonly removeEventListener: (name: "message", fn: (event: MiniAppMessageEvent) => void) => void;
};

/** Options for `createMiniAppClient`. */
export type MiniAppClientOptions = {
  /** Target window object; defaults to `globalThis` at call time. */
  readonly window?: MessageWindow;
  /**
   * Allowed parent host origins, or `"*"` (default) to latch permanently on the first valid
   * `host.ready` reply. Explicit lists accept `https?://` and custom desktop schemes
   * (`app://meowl`).
   */
  readonly allowedHostOrigins?: readonly [string, ...string[]] | "*";
  /** Override the per-window lowercase UUIDv4 document identifier (primarily for tests). */
  readonly documentId?: string;
};

/** Per-request options. */
export type MiniAppRequestOptions = {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
};

/** Event subscriber callback. */
export type MiniAppEventSubscriber = (event: MiniAppEventMessage) => void;

/** Zero-dependency miniapp browser/WebView RPC client. */
export type MiniAppClient = {
  readonly documentId: string;
  readonly getHostOrigin: () => string | undefined;
  readonly request: <T = unknown>(
    provider: MiniAppProvider,
    method: string,
    params?: unknown,
    options?: MiniAppRequestOptions,
  ) => Promise<T>;
  readonly onEvent: (subscriber: MiniAppEventSubscriber) => () => void;
  readonly dispose: () => void;
};

type PendingEntry = {
  readonly provider: MiniAppProvider;
  readonly method: string;
  readonly finish: (
    reply: { result: unknown } | { error: { code: number; message: string } },
  ) => void;
};

const HTTP_ORIGIN_RE = /^https?:\/\//i;

const windowDocs = new WeakMap<MessageWindow, string>();
const docIds = new WeakMap<MessageWindow, number>();

const disconnected = (message = "Request disconnected"): MiniAppRpcError =>
  new MiniAppRpcError(MiniAppErrorCode.Disconnected, message);

/** Dispatch only to registrations present at entry and still registered at their turn. */
export function dispatch<K, T>(listeners: ReadonlyMap<K, (event: T) => void>, event: T): void {
  const snapshot = [...listeners];
  for (const [key, listener] of snapshot) {
    if (listeners.get(key) === listener) {
      listener(event);
    }
  }
}

function defaultWindow(): MessageWindow {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- runtime globalThis implements MessageWindow in browsers/WebViews
  return globalThis as unknown as MessageWindow;
}

function resolveDocumentId(target: MessageWindow, override: string | undefined): string {
  if (override !== undefined) {
    if (!DOC_RE.test(override)) {
      throw new TypeError("Expected a lowercase UUIDv4 documentId");
    }
    return override;
  }
  const existing = windowDocs.get(target);
  if (existing !== undefined) {
    return existing;
  }
  const created = createDocumentId();
  windowDocs.set(target, created);
  return created;
}

function validateAllowedOrigins(
  allowed: readonly [string, ...string[]] | "*" | undefined,
): ReadonlySet<string> | undefined {
  if (allowed === undefined || allowed === "*") {
    return undefined;
  }
  if (allowed.length === 0 || allowed.some((value) => !isExactHostOrigin(value))) {
    throw new TypeError("Expected an exact host origin");
  }
  return new Set(allowed);
}

/**
 * Connect to a web/Electron parent iframe or native WebView bridge.
 *
 * Uses `location.ancestorOrigins[0]` when present (Chromium, Electron `app://`, Safari/WKWebView,
 * Android WebView), and falls back on Firefox to HTTP(S) fanout (explicit allowlist) or a
 * secret-free `host.ready` `"*"` handshake that permanently latches on the first valid reply.
 */
export function createMiniAppClient(options: MiniAppClientOptions = {}): MiniAppClient {
  const target = options.window ?? defaultWindow();
  const { parent } = target;
  const native = target.ReactNativeWebView;
  const explicitOrigins = validateAllowedOrigins(options.allowedHostOrigins);
  const doc = resolveDocumentId(target, options.documentId);

  let latchedOrigin: string | undefined;
  let hostRejected = false;
  let closed = false;

  const isTopLevelTab = native === undefined && (parent as unknown) === target;
  if (native === undefined && !isTopLevelTab) {
    const ancestor = target.location?.ancestorOrigins?.[0];
    if (typeof ancestor === "string") {
      if (
        isExactHostOrigin(ancestor) &&
        (explicitOrigins === undefined || explicitOrigins.has(ancestor))
      ) {
        latchedOrigin = ancestor;
      } else {
        hostRejected = true;
      }
    }
  }

  const httpFanoutOrigins =
    explicitOrigins === undefined
      ? []
      : [...explicitOrigins].filter((value) => HTTP_ORIGIN_RE.test(value));

  const pending = new Map<number, PendingEntry>();
  const subscribers = new Map<symbol, MiniAppEventSubscriber>();

  const receive = (event: MiniAppMessageEvent): void => {
    const { origin, source, data } = event;
    if (native === undefined) {
      if (isTopLevelTab || hostRejected || source !== parent) {
        return;
      }
      if (latchedOrigin !== undefined) {
        if (origin !== latchedOrigin) {
          return;
        }
      } else if (explicitOrigins !== undefined) {
        if (!explicitOrigins.has(origin)) {
          return;
        }
      } else if (!isExactHostOrigin(origin)) {
        return;
      }
    } else {
      const ownOrigin = target.location?.origin;
      if (
        source !== null ||
        typeof ownOrigin !== "string" ||
        ownOrigin === "null" ||
        origin !== ownOrigin
      ) {
        return;
      }
    }

    const reply = parseReply(data);
    if (reply === undefined) {
      return;
    }

    if ("event" in reply) {
      if (reply.doc !== undefined && reply.doc !== doc) {
        return;
      }
      if (native === undefined && latchedOrigin === undefined) {
        return;
      }
      let revivedData: unknown;
      try {
        revivedData = reviveBytes(reply.data);
      } catch {
        return;
      }
      if (!validateEventData(reply.event, revivedData)) {
        return;
      }
      dispatch(subscribers, {
        ...reply,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- revived wire payload
        data: revivedData as MiniAppEventMessage["data"],
      });
      return;
    }

    if (reply.doc !== doc) {
      return;
    }
    const entry = pending.get(reply.id);
    if (entry === undefined) {
      return;
    }

    const needsLatch = native === undefined && latchedOrigin === undefined;
    if (
      needsLatch &&
      explicitOrigins === undefined &&
      (entry.provider !== "host" || entry.method !== "ready")
    ) {
      return;
    }

    if ("error" in reply) {
      if (needsLatch && explicitOrigins !== undefined) {
        latchedOrigin = origin;
      }
      entry.finish({ error: reply.error });
      return;
    }

    let revivedResult: unknown;
    try {
      revivedResult = reviveBytes(reply.result);
    } catch {
      entry.finish({
        error: { code: MiniAppErrorCode.InternalError, message: "Invalid host result" },
      });
      return;
    }

    if (needsLatch) {
      if (explicitOrigins === undefined && !validateMethodResult("host", "ready", revivedResult)) {
        entry.finish({
          error: { code: MiniAppErrorCode.InternalError, message: "Invalid host result" },
        });
        return;
      }
      latchedOrigin = origin;
    }

    entry.finish({ result: revivedResult });
  };

  target.addEventListener("message", receive);

  const sendRaw = (raw: string, provider: MiniAppProvider, method: string): void => {
    if (native !== undefined) {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- ReactNativeWebView.postMessage accepts only one argument
      native.postMessage(raw);
      return;
    }
    if (latchedOrigin !== undefined) {
      parent.postMessage(raw, latchedOrigin);
      return;
    }
    if (explicitOrigins !== undefined) {
      if (httpFanoutOrigins.length === 0) {
        throw disconnected("No reachable host origin");
      }
      for (const candidate of httpFanoutOrigins) {
        parent.postMessage(raw, candidate);
      }
      return;
    }
    if (provider !== "host" || method !== "ready") {
      throw disconnected("Host origin not yet latched; call host.ready first");
    }
    parent.postMessage(raw, "*");
  };

  async function request<T = unknown>(
    provider: MiniAppProvider,
    method: string,
    params?: unknown,
    requestOptions?: MiniAppRequestOptions,
  ): Promise<T> {
    const { signal, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = requestOptions ?? {};
    const checkActive = (): void => {
      if (closed || signal?.aborted === true) {
        throw disconnected();
      }
      if (isTopLevelTab) {
        throw disconnected("Not embedded in a host");
      }
      if (hostRejected) {
        throw disconnected("Parent host origin is not allowed");
      }
    };
    checkActive();

    const id = (docIds.get(target) ?? 0) + 1;
    docIds.set(target, id);

    let raw: string;
    try {
      raw = encodeMessage({
        qntx: 1,
        doc,
        id,
        provider,
        method,
        ...(params === undefined ? {} : { params }),
      });
    } finally {
      checkActive();
    }

    return new Promise<T>((resolve, reject) => {
      const abort = (): void => {
        finish({ error: disconnected() });
      };
      const timer = setTimeout(abort, timeoutMs);
      const finish = (
        reply: { result: unknown } | { error: { code: number; message: string } },
      ): void => {
        pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if ("error" in reply) {
          reject(new MiniAppRpcError(reply.error.code, reply.error.message));
          return;
        }
        if (validateMethodResult(provider, method, reply.result)) {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated against method schema
          resolve(reply.result as T);
        } else {
          reject(new MiniAppRpcError(MiniAppErrorCode.InternalError, "Invalid host result"));
        }
      };
      pending.set(id, { provider, method, finish });
      signal?.addEventListener("abort", abort);
      try {
        sendRaw(raw, provider, method);
      } catch (error) {
        const message = error instanceof MiniAppRpcError ? error.message : "Request disconnected";
        finish({ error: new MiniAppRpcError(MiniAppErrorCode.Disconnected, message) });
      }
    });
  }

  return {
    documentId: doc,
    getHostOrigin: () => latchedOrigin,
    request,
    onEvent(subscriber: MiniAppEventSubscriber): () => void {
      if (closed) {
        throw disconnected();
      }
      const registration = Symbol("subscription");
      subscribers.set(registration, subscriber);
      return () => {
        subscribers.delete(registration);
      };
    },
    dispose(): void {
      if (closed) {
        return;
      }
      closed = true;
      target.removeEventListener("message", receive);
      subscribers.clear();
      for (const entry of pending.values()) {
        entry.finish({ error: disconnected() });
      }
    },
  };
}
