import { dispatch } from "../client/index.ts";
import type { MessageWindow, MiniAppMessageEvent } from "../client/index.ts";
import {
  encodeMessage,
  MINIAPP_PROTOCOL_VERSION,
  MiniAppErrorCode,
  MiniAppPlatform,
  MiniAppVisibility,
  parseRequest,
  validateTypedRequest,
} from "../protocol/index.ts";
import type { HostInfo, MiniAppRequest } from "../protocol/index.ts";

/** Outcome returned by a mock host responder (return `undefined` to reply asynchronously later). */
export type MockHostOutcome =
  | { readonly result: unknown }
  | { readonly error: { readonly code: number; readonly message: string } };

/** Options for `createMockHost`. */
export type MockHostOptions = {
  /** Host origin (used for `postMessage` target matching and `event.origin`). */
  readonly origin?: string;
  /** Miniapp origin exposed as `window.location.origin` (used in native mode). */
  readonly appOrigin?: string;
  /** Simulate React Native WebView bridge (`source === null` + `origin === appOrigin`). */
  readonly native?: boolean;
  /** Expose `location.ancestorOrigins = [origin]` (set `false` to simulate Firefox). */
  readonly exposeAncestorOrigins?: boolean;
  /** Simulate a non-embedded top-level browser tab (`window.parent === window`). */
  readonly topLevel?: boolean;
  /** Dynamic host metadata returned in default `host.ready` replies. */
  readonly host?: HostInfo;
  /** Custom request handler; return `undefined` to simulate pending async delivery. */
  readonly respond?: (request: MiniAppRequest) => MockHostOutcome | undefined;
};

/** In-memory `postMessage` peer for testing `createMiniAppClient` without a browser. */
export type MockHost = {
  readonly window: MessageWindow;
  readonly deliver: (
    data: unknown,
    sender?: { readonly origin?: string; readonly source?: unknown },
  ) => void;
  readonly sentMessages: ReadonlyArray<{ readonly data: string; readonly targetOrigin: string }>;
};

const DEFAULT_HOST_ORIGIN = "https://host.example";
const DEFAULT_APP_ORIGIN = "https://miniapp.example";
const DEFAULT_HOST_INFO: HostInfo = { name: "Mock Host", rdns: "example.mock-host" };

function defaultRespond(host: HostInfo, request: MiniAppRequest): MockHostOutcome {
  if (request.provider === "host" && request.method === "ready") {
    return {
      result: {
        hostVersion: "1.0.0",
        protocolVersion: MINIAPP_PROTOCOL_VERSION,
        platform: MiniAppPlatform.Web,
        capabilities: [],
        visibility: MiniAppVisibility.Visible,
        pubkey: null,
        host,
      },
    };
  }
  return { error: { code: MiniAppErrorCode.UnsupportedMethod, message: "Unsupported method" } };
}

/** Create an in-memory v1 host speaking `{ qntx: 1, doc, id, provider, method, params? }`. */
export function createMockHost(options: MockHostOptions = {}): MockHost {
  const origin = options.origin ?? DEFAULT_HOST_ORIGIN;
  const appOrigin = options.appOrigin ?? DEFAULT_APP_ORIGIN;
  const native = options.native === true;
  const exposeAncestorOrigins = options.exposeAncestorOrigins ?? !native;
  const topLevel = options.topLevel === true;
  const hostInfo = options.host ?? DEFAULT_HOST_INFO;
  const respond = options.respond ?? ((req) => defaultRespond(hostInfo, req));

  const listeners = new Map<
    (event: MiniAppMessageEvent) => void,
    (event: MiniAppMessageEvent) => void
  >();
  const sentMessages: Array<{ readonly data: string; readonly targetOrigin: string }> = [];

  const receive = (raw: string): void => {
    const request = parseRequest(raw);
    if (request === undefined) {
      return;
    }
    const validity = validateTypedRequest(request);
    let outcome: MockHostOutcome | undefined;
    if (validity === "ok") {
      outcome = respond(request);
    } else {
      const code =
        validity === "unsupported-method"
          ? MiniAppErrorCode.UnsupportedMethod
          : validity === "method-not-found"
            ? MiniAppErrorCode.MethodNotFound
            : MiniAppErrorCode.InvalidParams;
      outcome = {
        error: {
          code,
          message: validity === "invalid-params" ? "Invalid parameters" : "Unsupported method",
        },
      };
    }
    if (outcome !== undefined) {
      const encoded =
        "error" in outcome
          ? encodeMessage({
              qntx: MINIAPP_PROTOCOL_VERSION,
              doc: request.doc,
              id: request.id,
              error: outcome.error,
            })
          : encodeMessage({
              qntx: MINIAPP_PROTOCOL_VERSION,
              doc: request.doc,
              id: request.id,
              result: outcome.result,
            });
      deliver(encoded);
    }
  };

  const parentObj = {
    postMessage(raw: string, targetOrigin: string): void {
      sentMessages.push({ data: raw, targetOrigin });
      if (targetOrigin === origin || targetOrigin === "*") {
        receive(raw);
      }
    },
  };

  const deliver = (
    data: unknown,
    sender: { readonly origin?: string; readonly source?: unknown } = {},
  ): void => {
    const defaultOrigin = native ? appOrigin : origin;
    const defaultSource: unknown = native ? null : parentObj;
    dispatch(listeners, {
      data,
      origin: sender.origin ?? defaultOrigin,
      source: "source" in sender ? sender.source : defaultSource,
    });
  };

  const baseWindow: MessageWindow = {
    parent: parentObj,
    location: {
      origin: appOrigin,
      ...(exposeAncestorOrigins ? { ancestorOrigins: [origin] } : {}),
    },
    ...(native
      ? {
          ReactNativeWebView: {
            postMessage(raw: string): void {
              sentMessages.push({ data: raw, targetOrigin: appOrigin });
              receive(raw);
            },
          },
        }
      : {}),
    addEventListener(_name, fn): void {
      if (!listeners.has(fn)) {
        listeners.set(fn, (event) => {
          fn(event);
        });
      }
    },
    removeEventListener(_name, fn): void {
      listeners.delete(fn);
    },
  };

  const mockWindow: MessageWindow = topLevel ? { ...baseWindow } : baseWindow;
  if (topLevel) {
    Object.defineProperty(mockWindow, "parent", { value: mockWindow, enumerable: true });
  }

  return {
    window: mockWindow,
    deliver,
    sentMessages,
  };
}
