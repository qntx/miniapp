import {
  HttpMethod,
  MINIAPP_PROTOCOL_VERSION,
  MiniAppCapability,
  MiniAppPlatform,
  MiniAppVisibility,
} from "./constants.ts";
import type {
  HostInfo,
  MiniAppEventName,
  MiniAppProvider,
  RequestInvoiceArgs,
  SignedNostrEvent,
  UnsignedNostrEvent,
  WeblnInfo,
} from "./constants.ts";
import type { MiniAppRequest } from "./envelope.ts";
import { isPublicHttpsUrl, parseUrl } from "./url.ts";

/** Known host provider method names. */
export const HOST_METHODS = [
  "ready",
  "setBackHandler",
  "openUrl",
  "share",
  "composeNote",
  "viewProfile",
  "viewEvent",
  "requestNotification",
] as const;

/** Host method union. */
export type HostMethod = (typeof HOST_METHODS)[number];

/** Known Nostr provider method names (NIP-04 intentionally removed). */
export const NOSTR_METHODS = [
  "getPublicKey",
  "nip98Auth",
  "signEvent",
  "publishEvent",
  "nip44.encrypt",
  "nip44.decrypt",
] as const;

/** Nostr method union. */
export type NostrMethod = (typeof NOSTR_METHODS)[number];

/** Known WebLN provider method names. */
export const WEBLN_METHODS = [
  "enable",
  "getInfo",
  "sendPayment",
  "makeInvoice",
  "lnurl",
  "getBalance",
] as const;

/** WebLN method union. */
export type WeblnMethod = (typeof WEBLN_METHODS)[number];

/** `host.ready` request parameters. */
export type ReadyParams = {
  readonly sdkVersion: string;
  readonly backHandler?: boolean;
};

/** `host.ready` response payload. */
export type ReadyResult = {
  readonly hostVersion: string;
  readonly protocolVersion: typeof MINIAPP_PROTOCOL_VERSION;
  readonly platform: MiniAppPlatform;
  readonly capabilities: ReadonlyArray<MiniAppCapability>;
  readonly visibility: MiniAppVisibility;
  // oxlint-disable-next-line typescript/no-restricted-types -- JSON wire carries null
  readonly pubkey: string | null;
  readonly host: HostInfo;
};

const HEX64_RE = /^[a-f\d]{64}$/i;
const HEX128_RE = /^[a-f\d]{128}$/i;
const PATH_RE = /^\/(?!\/)[^\\\p{Cc}]*$/u;
const NPUB_RE = /^(?:npub|nprofile)1[02-9ac-hj-np-z]{6,}$/i;
const NEVENT_RE = /^(?:note|nevent|naddr)1[02-9ac-hj-np-z]{6,}$/i;
const MAX_TAGS = 64;
const MAX_TAG_ITEMS = 32;
const MAX_TAG_ITEM_LENGTH = 1024;
const MAX_CONTENT_LENGTH = 128 * 1024;
const MAX_MEMO_LENGTH = 640;

const PLATFORMS: ReadonlyArray<unknown> = Object.values(MiniAppPlatform);
const VISIBILITIES: ReadonlyArray<unknown> = Object.values(MiniAppVisibility);
const CAPABILITIES: ReadonlyArray<unknown> = Object.values(MiniAppCapability);
const HTTP_METHODS: ReadonlyArray<unknown> = Object.values(HttpMethod);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const hasOnlyKeys = (value: Record<string, unknown>, allowed: ReadonlyArray<string>): boolean =>
  Object.keys(value).every((key) => allowed.includes(key));

const exactKeys = (value: Record<string, unknown>, keys: ReadonlyArray<string>): boolean => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
};

const isOptionalPath = (value: unknown): boolean =>
  value === undefined || (typeof value === "string" && value.length <= 512 && PATH_RE.test(value));

const isOptionalBool = (value: unknown): boolean =>
  value === undefined || typeof value === "boolean";

const isOptionalString = (value: unknown, maxLen: number): boolean =>
  value === undefined || (typeof value === "string" && value.length <= maxLen);

const isHex64 = (value: unknown): value is string =>
  typeof value === "string" && HEX64_RE.test(value);

const isHex128 = (value: unknown): value is string =>
  typeof value === "string" && HEX128_RE.test(value);

const isHostInfo = (value: unknown): value is HostInfo => {
  if (!isRecord(value) || !hasOnlyKeys(value, ["name", "rdns", "icon"])) {
    return false;
  }
  if (
    typeof value["name"] !== "string" ||
    value["name"].length === 0 ||
    value["name"].length > 128
  ) {
    return false;
  }
  if (
    typeof value["rdns"] !== "string" ||
    value["rdns"].length === 0 ||
    value["rdns"].length > 255
  ) {
    return false;
  }
  return value["icon"] === undefined || typeof value["icon"] === "string";
};

const isBech32OrHexTarget = (value: unknown, pattern: RegExp): boolean => {
  if (!isRecord(value) || !exactKeys(value, ["target"])) {
    return false;
  }
  const { target } = value;
  if (typeof target !== "string") {
    return false;
  }
  if (HEX64_RE.test(target)) {
    return true;
  }
  return (
    target.length <= 5000 &&
    pattern.test(target) &&
    (target === target.toLowerCase() || target === target.toUpperCase())
  );
};

const isStringTags = (
  value: unknown,
  bounded: boolean,
): value is ReadonlyArray<ReadonlyArray<string>> => {
  if (!Array.isArray(value) || (bounded && value.length > MAX_TAGS)) {
    return false;
  }
  for (const tag of value) {
    if (!Array.isArray(tag) || (bounded && tag.length > MAX_TAG_ITEMS)) {
      return false;
    }
    for (const item of tag) {
      if (typeof item !== "string" || (bounded && item.length > MAX_TAG_ITEM_LENGTH)) {
        return false;
      }
    }
  }
  return true;
};

/** Validate an unsigned Nostr event shape (aligned with `qntx/wallet` NIP-07 bounds). */
export function isUnsignedNostrEvent(value: unknown): value is UnsignedNostrEvent {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, ["kind", "created_at", "tags", "content", "pubkey"])
  ) {
    return false;
  }
  const { kind } = value;
  const createdAt = value["created_at"];
  const { content } = value;
  const { pubkey } = value;
  if (typeof kind !== "number" || !Number.isSafeInteger(kind) || kind < 0 || kind > 65_535) {
    return false;
  }
  if (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt) || createdAt < 0) {
    return false;
  }
  if (typeof content !== "string" || content.length > MAX_CONTENT_LENGTH) {
    return false;
  }
  if (pubkey !== undefined && !isHex64(pubkey)) {
    return false;
  }
  return isStringTags(value["tags"], true);
}

/** Validate an exact 7-key signed Nostr event shape (authenticity requires cryptographic check). */
export function isSignedNostrEvent(value: unknown): value is SignedNostrEvent {
  if (
    !isRecord(value) ||
    !exactKeys(value, ["id", "pubkey", "created_at", "kind", "tags", "content", "sig"])
  ) {
    return false;
  }
  const { kind } = value;
  const createdAt = value["created_at"];
  return (
    isHex64(value["id"]) &&
    isHex64(value["pubkey"]) &&
    isHex128(value["sig"]) &&
    typeof kind === "number" &&
    Number.isSafeInteger(kind) &&
    kind >= 0 &&
    kind <= 65_535 &&
    typeof createdAt === "number" &&
    Number.isSafeInteger(createdAt) &&
    createdAt >= 0 &&
    typeof value["content"] === "string" &&
    isStringTags(value["tags"], false)
  );
}

const isInvoiceAmount = (value: unknown): boolean => {
  if (value === undefined) {
    return true;
  }
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0;
  }
  return false;
};

const isRequestInvoiceArgs = (value: unknown): value is RequestInvoiceArgs => {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      "amount",
      "defaultAmount",
      "minimumAmount",
      "maximumAmount",
      "defaultMemo",
    ])
  ) {
    return false;
  }
  if (
    !isInvoiceAmount(value["amount"]) ||
    !isInvoiceAmount(value["defaultAmount"]) ||
    !isInvoiceAmount(value["minimumAmount"]) ||
    !isInvoiceAmount(value["maximumAmount"])
  ) {
    return false;
  }
  if (value["amount"] === undefined && value["defaultAmount"] === undefined) {
    return false;
  }
  return isOptionalString(value["defaultMemo"], MAX_MEMO_LENGTH);
};

const isPeerText = (value: unknown): boolean =>
  Array.isArray(value) && value.length === 2 && isHex64(value[0]) && typeof value[1] === "string";

const isWeblnInfo = (value: unknown): value is WeblnInfo => {
  if (!isRecord(value) || !hasOnlyKeys(value, ["node", "methods"])) {
    return false;
  }
  const { node } = value;
  if (
    !isRecord(node) ||
    !hasOnlyKeys(node, ["alias", "pubkey", "color"]) ||
    typeof node["alias"] !== "string" ||
    (node["pubkey"] !== undefined && typeof node["pubkey"] !== "string") ||
    (node["color"] !== undefined && typeof node["color"] !== "string")
  ) {
    return false;
  }
  const { methods } = value;
  return (
    methods === undefined ||
    (Array.isArray(methods) && methods.every((item) => typeof item === "string"))
  );
};

const isReadyResult = (value: unknown): value is ReadyResult => {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      "hostVersion",
      "protocolVersion",
      "platform",
      "capabilities",
      "visibility",
      "pubkey",
      "host",
    ])
  ) {
    return false;
  }
  const caps = value["capabilities"];
  const { pubkey } = value;
  return (
    typeof value["hostVersion"] === "string" &&
    value["protocolVersion"] === MINIAPP_PROTOCOL_VERSION &&
    PLATFORMS.includes(value["platform"]) &&
    Array.isArray(caps) &&
    caps.every((cap) => CAPABILITIES.includes(cap)) &&
    VISIBILITIES.includes(value["visibility"]) &&
    (pubkey === null || isHex64(pubkey)) &&
    isHostInfo(value["host"])
  );
};

function validateHostParams(method: string, params: unknown): boolean {
  switch (method) {
    case "ready":
      return (
        isRecord(params) &&
        hasOnlyKeys(params, ["sdkVersion", "backHandler"]) &&
        typeof params["sdkVersion"] === "string" &&
        isOptionalBool(params["backHandler"])
      );
    case "setBackHandler":
      return (
        isRecord(params) && exactKeys(params, ["enabled"]) && typeof params["enabled"] === "boolean"
      );
    case "openUrl":
      return (
        isRecord(params) &&
        exactKeys(params, ["url"]) &&
        typeof params["url"] === "string" &&
        isPublicHttpsUrl(params["url"])
      );
    case "share":
      return (
        isRecord(params) &&
        hasOnlyKeys(params, ["path", "text"]) &&
        isOptionalPath(params["path"]) &&
        isOptionalString(params["text"], 500)
      );
    case "composeNote":
      return (
        isRecord(params) &&
        hasOnlyKeys(params, ["content", "path"]) &&
        typeof params["content"] === "string" &&
        params["content"].length <= 10_000 &&
        isOptionalPath(params["path"])
      );
    case "viewProfile":
      return isBech32OrHexTarget(params, NPUB_RE);
    case "viewEvent":
      return isBech32OrHexTarget(params, NEVENT_RE);
    case "requestNotification":
      return (
        isRecord(params) &&
        hasOnlyKeys(params, ["title", "body", "path"]) &&
        typeof params["title"] === "string" &&
        params["title"].length > 0 &&
        params["title"].length <= 80 &&
        isOptionalString(params["body"], 240) &&
        isOptionalPath(params["path"])
      );
    default:
      return false;
  }
}

function validateNostrParams(method: string, params: unknown): boolean {
  switch (method) {
    case "getPublicKey":
      return params === undefined;
    case "nip98Auth":
      return (
        isRecord(params) &&
        hasOnlyKeys(params, ["url", "method", "payload"]) &&
        typeof params["url"] === "string" &&
        parseUrl(params["url"]) !== undefined &&
        HTTP_METHODS.includes(params["method"]) &&
        (params["payload"] === undefined || typeof params["payload"] === "string")
      );
    case "signEvent":
    case "publishEvent":
      return isUnsignedNostrEvent(params);
    case "nip44.encrypt":
    case "nip44.decrypt":
      return isPeerText(params);
    default:
      return false;
  }
}

function validateWeblnParams(method: string, params: unknown): boolean {
  switch (method) {
    case "enable":
    case "getInfo":
    case "getBalance":
      return params === undefined;
    case "sendPayment":
    case "lnurl":
      return typeof params === "string" && params.length > 0;
    case "makeInvoice":
      return isRequestInvoiceArgs(params);
    default:
      return false;
  }
}

/**
 * Validate `params` for a `(provider, method)` pair. Wallet providers pass through to engine
 * handlers.
 */
export function validateMethodParams(
  provider: MiniAppProvider,
  method: string,
  params: unknown,
): boolean {
  let valid = false;
  switch (provider) {
    case "host":
      valid = validateHostParams(method, params);
      break;
    case "nostr":
      valid = validateNostrParams(method, params);
      break;
    case "webln":
      valid = validateWeblnParams(method, params);
      break;
    case "eip1193":
    case "solana":
    case "bitcoin":
    case "tron":
      valid = true;
      break;
  }
  return valid;
}

/** Validate a decoded host result for a `(provider, method)` pair. */
export function validateMethodResult(
  provider: MiniAppProvider,
  method: string,
  result: unknown,
): boolean {
  if (provider === "host") {
    switch (method) {
      case "ready":
        return isReadyResult(result);
      case "setBackHandler":
        return (
          isRecord(result) &&
          exactKeys(result, ["enabled"]) &&
          typeof result["enabled"] === "boolean"
        );
      case "openUrl":
      case "viewProfile":
      case "viewEvent":
        return isRecord(result) && exactKeys(result, ["opened"]) && result["opened"] === true;
      case "share":
        return (
          isRecord(result) && exactKeys(result, ["shared"]) && typeof result["shared"] === "boolean"
        );
      case "composeNote":
        return (
          isRecord(result) &&
          ((exactKeys(result, ["status"]) && result["status"] === "cancelled") ||
            (exactKeys(result, ["status", "eventId"]) &&
              result["status"] === "posted" &&
              typeof result["eventId"] === "string"))
        );
      case "requestNotification":
        return isRecord(result) && exactKeys(result, ["sent"]) && result["sent"] === true;
      default:
        return false;
    }
  }
  if (provider === "nostr") {
    switch (method) {
      case "getPublicKey":
        return isHex64(result);
      case "nip98Auth":
        return (
          isRecord(result) &&
          exactKeys(result, ["token", "event"]) &&
          typeof result["token"] === "string" &&
          isSignedNostrEvent(result["event"])
        );
      case "signEvent":
        return isSignedNostrEvent(result);
      case "publishEvent":
        return (
          isRecord(result) &&
          exactKeys(result, ["event", "acceptedRelays"]) &&
          isSignedNostrEvent(result["event"]) &&
          Array.isArray(result["acceptedRelays"]) &&
          result["acceptedRelays"].length > 0 &&
          result["acceptedRelays"].every((relay) => typeof relay === "string")
        );
      case "nip44.encrypt":
      case "nip44.decrypt":
        return typeof result === "string";
      default:
        return false;
    }
  }
  if (provider === "webln") {
    switch (method) {
      case "enable":
        return result === null || result === true;
      case "getInfo":
        return isWeblnInfo(result);
      case "sendPayment":
      case "lnurl":
        return (
          isRecord(result) &&
          exactKeys(result, ["preimage"]) &&
          typeof result["preimage"] === "string"
        );
      case "makeInvoice":
        return (
          isRecord(result) &&
          exactKeys(result, ["paymentRequest"]) &&
          typeof result["paymentRequest"] === "string"
        );
      case "getBalance":
        return (
          isRecord(result) &&
          exactKeys(result, ["balance", "currency"]) &&
          typeof result["balance"] === "number" &&
          Number.isFinite(result["balance"]) &&
          typeof result["currency"] === "string"
        );
      default:
        return false;
    }
  }
  return true;
}

/** Validate an unsolicited event payload for `host:*` events; wallet events pass through. */
export function validateEventData(event: MiniAppEventName, data: unknown): boolean {
  let valid = false;
  switch (event) {
    case "host:back":
      valid = data === null || (isRecord(data) && Object.keys(data).length === 0);
      break;
    case "host:visibilityChanged":
      valid =
        isRecord(data) &&
        exactKeys(data, ["visibility"]) &&
        VISIBILITIES.includes(data["visibility"]);
      break;
    case "host:accountChanged":
      valid =
        isRecord(data) &&
        exactKeys(data, ["pubkey"]) &&
        (data["pubkey"] === null || isHex64(data["pubkey"]));
      break;
    case "connect":
    case "accountsChanged":
    case "chainChanged":
    case "disconnect":
    case "standard:events":
    case "bitcoin:events":
    case "tron":
      valid = true;
      break;
  }
  return valid;
}

/** Whether `method` belongs to the known v1 method list for `provider`. */
export function isKnownMethod(provider: MiniAppProvider, method: string): boolean {
  let known = false;
  switch (provider) {
    case "host":
      known = (HOST_METHODS as ReadonlyArray<string>).includes(method);
      break;
    case "nostr":
      known = (NOSTR_METHODS as ReadonlyArray<string>).includes(method);
      break;
    case "webln":
      known = (WEBLN_METHODS as ReadonlyArray<string>).includes(method);
      break;
    case "eip1193":
    case "solana":
    case "bitcoin":
    case "tron":
      known = true;
      break;
  }
  return known;
}

/** Check a parsed wire request against known methods and parameter schemas. */
export function validateTypedRequest(
  request: MiniAppRequest,
): "ok" | "unsupported-method" | "method-not-found" | "invalid-params" {
  if (!isKnownMethod(request.provider, request.method)) {
    return request.provider === "webln" ? "unsupported-method" : "method-not-found";
  }
  return validateMethodParams(request.provider, request.method, request.params)
    ? "ok"
    : "invalid-params";
}
