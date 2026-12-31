/** Protocol version carried by every v1 wire envelope and ready response. */
export const MINIAPP_PROTOCOL_VERSION = 1 as const;

/** Well-known path where miniapps serve their signed manifest JSON. */
export const MINIAPP_MANIFEST_PATH = "/.well-known/miniapp.json" as const;

/** Maximum UTF-8 size of a wire request envelope, in bytes (128 KiB). */
export const MAX_MESSAGE_BYTES = 131_072;

/** Provider namespaces routed over the v1 wire protocol. */
export const PROVIDERS = [
  "host",
  "nostr",
  "webln",
  "eip1193",
  "solana",
  "bitcoin",
  "tron",
] as const;

/** Provider union derived from `PROVIDERS`. */
export type MiniAppProvider = (typeof PROVIDERS)[number];

/** Unsolicited event names emitted from host to miniapp. */
export const EVENTS = [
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
] as const;

/** Event name union derived from `EVENTS`. */
export type MiniAppEventName = (typeof EVENTS)[number];

/** Standard JSON-RPC, EIP-1193, EIP-1474, and miniapp error codes. */
export const MiniAppErrorCode = {
  UserRejected: 4001,
  Unauthorized: 4100,
  UnsupportedMethod: 4200,
  Disconnected: 4900,
  ChainDisconnected: 4901,
  UnrecognizedChain: 4902,
  RequestPending: -32002,
  RateLimited: -32005,
  PaymentPending: -32010,
  InvalidRequest: -32600,
  MethodNotFound: -32601,
  InvalidParams: -32602,
  InternalError: -32603,
} as const;

/** Known error code union (wire replies accept any safe integer). */
export type MiniAppErrorCode = (typeof MiniAppErrorCode)[keyof typeof MiniAppErrorCode];

/** Host platforms declared by manifests and returned by `host.ready`. */
export const MiniAppPlatform = {
  Web: "web",
  Ios: "ios",
  Android: "android",
  Desktop: "desktop",
} as const;

/** Host platform union. */
export type MiniAppPlatform = (typeof MiniAppPlatform)[keyof typeof MiniAppPlatform];

/** Current visibility state of a mounted miniapp. */
export const MiniAppVisibility = {
  Visible: "visible",
  Minimized: "minimized",
} as const;

/** Visibility union. */
export type MiniAppVisibility = (typeof MiniAppVisibility)[keyof typeof MiniAppVisibility];

/** Capabilities a miniapp can declare and receive from the host. */
export const MiniAppCapability = {
  Identity: "nostr:identity",
  Sign: "nostr:sign",
  Encrypt: "nostr:encrypt",
  Webln: "webln",
  Notifications: "notifications",
} as const;

/** Capability union. */
export type MiniAppCapability = (typeof MiniAppCapability)[keyof typeof MiniAppCapability];

/** HTTP methods accepted by `nostr.nip98Auth`. */
export const HttpMethod = {
  Get: "GET",
  Post: "POST",
  Put: "PUT",
  Patch: "PATCH",
  Delete: "DELETE",
  Head: "HEAD",
  Options: "OPTIONS",
} as const;

/** HTTP method union. */
export type HttpMethod = (typeof HttpMethod)[keyof typeof HttpMethod];

/** Structural unsigned Nostr event (no `@qntx/nostr` runtime dependency). */
export type UnsignedNostrEvent = {
  readonly kind: number;
  readonly created_at: number;
  readonly tags: ReadonlyArray<ReadonlyArray<string>>;
  readonly content: string;
  readonly pubkey?: string;
};

/** Structural signed Nostr event (authenticity requires cryptographic verification). */
export type SignedNostrEvent = {
  readonly id: string;
  readonly pubkey: string;
  readonly created_at: number;
  readonly kind: number;
  readonly tags: ReadonlyArray<ReadonlyArray<string>>;
  readonly content: string;
  readonly sig: string;
};

/** Dynamic host identity returned in `host.ready`. */
export type HostInfo = {
  readonly name: string;
  readonly rdns: string;
  readonly icon?: string;
};

/** Standard WebLN `makeInvoice` request arguments (`joule-labs/webln` compatible). */
export type RequestInvoiceArgs = {
  readonly amount?: number | string;
  readonly defaultAmount?: number | string;
  readonly minimumAmount?: number | string;
  readonly maximumAmount?: number | string;
  readonly defaultMemo?: string;
};

/** Standard WebLN `getInfo` response payload. */
export type WeblnInfo = {
  readonly node: {
    readonly alias: string;
    readonly pubkey?: string;
    readonly color?: string;
  };
  readonly methods?: ReadonlyArray<string>;
};
