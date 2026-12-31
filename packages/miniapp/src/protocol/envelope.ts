import { EVENTS, MAX_MESSAGE_BYTES, MINIAPP_PROTOCOL_VERSION, PROVIDERS } from "./constants.ts";
import type { MiniAppEventName, MiniAppProvider } from "./constants.ts";

/** Any value representable on the JSON wire. */
export type MiniAppJson =
  // oxlint-disable-next-line typescript/no-restricted-types -- JSON wire payloads carry null
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<MiniAppJson>
  | { readonly [key: string]: MiniAppJson };

/** Wire request envelope (v1). */
export type MiniAppRequest = {
  readonly qntx: 1;
  readonly doc: string;
  readonly id: number;
  readonly provider: MiniAppProvider;
  readonly method: string;
  readonly params?: MiniAppJson;
};

/** Wire success reply envelope (v1). */
export type MiniAppResultReply = {
  readonly qntx: 1;
  readonly doc: string;
  readonly id: number;
  readonly result: MiniAppJson;
};

/** Wire error reply envelope (v1). `code` accepts any safe integer. */
export type MiniAppErrorReply = {
  readonly qntx: 1;
  readonly doc: string;
  readonly id: number;
  readonly error: { readonly code: number; readonly message: string };
};

/** Unsolicited host-to-miniapp event envelope (v1). */
export type MiniAppEventMessage = {
  readonly qntx: 1;
  readonly doc?: string;
  readonly event: MiniAppEventName;
  readonly data: MiniAppJson;
};

/** Union of all host-to-miniapp wire messages (v1). */
export type MiniAppReply = MiniAppResultReply | MiniAppErrorReply | MiniAppEventMessage;

/** Request input allowing `Uint8Array` values (encoded as `{ __bytes: "<hex>" }`). */
export type MiniAppRequestInput = Omit<MiniAppRequest, "params"> & { readonly params?: unknown };

/** Result input allowing `Uint8Array` values and `undefined` (encoded as `null`). */
export type MiniAppResultInput = Omit<MiniAppResultReply, "result"> & { readonly result?: unknown };

/** Event input allowing `Uint8Array` values. */
export type MiniAppEventInput = Omit<MiniAppEventMessage, "data"> & { readonly data: unknown };

/** Any message accepted by `encodeMessage`. */
export type MiniAppMessageInput =
  | MiniAppRequestInput
  | MiniAppResultInput
  | MiniAppErrorReply
  | MiniAppEventInput;

const DOC_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const METHOD_RE = /^[\u0021-\u007E]{1,128}$/;
const HEX_RE = /^[0-9a-fA-F]*$/;
const REQUEST_KEYS = ["qntx", "doc", "id", "provider", "method"] as const;
const REQUEST_KEYS_PARAMS = [...REQUEST_KEYS, "params"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const exactKeys = (value: Record<string, unknown>, keys: ReadonlyArray<string>): boolean => {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
};

const isDoc = (value: unknown): value is string => typeof value === "string" && DOC_RE.test(value);

const isId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

const isProvider = (value: unknown): value is MiniAppProvider =>
  (PROVIDERS as ReadonlyArray<unknown>).includes(value);

const isEventName = (value: unknown): value is MiniAppEventName =>
  (EVENTS as ReadonlyArray<unknown>).includes(value);

/** Compute the exact UTF-8 byte length of `data` (lone surrogates count as 3-byte U+FFFD). */
export function utf8ByteLength(data: string): number {
  let length = 0;
  for (let i = 0; i < data.length; i += 1) {
    const code = data.codePointAt(i) ?? 0;
    if (code < 0x80) {
      length += 1;
    } else if (code < 0x800) {
      length += 2;
    } else if (code < 0x10000) {
      length += 3;
    } else {
      length += 4;
      i += 1;
    }
  }
  return length;
}

/** Generate a lowercase UUIDv4 document identifier using `crypto.randomUUID` or `getRandomValues`. */
export function createDocumentId(): string {
  const cryptoApi = Reflect.get(globalThis, "crypto") as unknown;
  if (
    typeof cryptoApi === "object" &&
    cryptoApi !== null &&
    "randomUUID" in cryptoApi &&
    typeof cryptoApi.randomUUID === "function"
  ) {
    const uuid: unknown = Reflect.apply(cryptoApi.randomUUID, cryptoApi, []);
    if (typeof uuid === "string") {
      return uuid.toLowerCase();
    }
  }
  if (
    typeof cryptoApi === "object" &&
    cryptoApi !== null &&
    "getRandomValues" in cryptoApi &&
    typeof cryptoApi.getRandomValues === "function"
  ) {
    const bytes = new Uint8Array(16);
    Reflect.apply(cryptoApi.getRandomValues, cryptoApi, [bytes]);
    // oxlint-disable-next-line eslint/no-bitwise -- RFC 4122 UUIDv4 version and variant bits
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    // oxlint-disable-next-line eslint/no-bitwise -- RFC 4122 UUIDv4 version and variant bits
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  throw new Error("Secure random generator unavailable for document ID");
}

/** Parse an untrusted wire string as a strict v1 request envelope, or `undefined`. Never throws. */
export function parseRequest(data: unknown): MiniAppRequest | undefined {
  if (typeof data !== "string" || data.length > MAX_MESSAGE_BYTES) {
    return undefined;
  }
  if (utf8ByteLength(data) > MAX_MESSAGE_BYTES) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) {
    return undefined;
  }
  if (!exactKeys(parsed, REQUEST_KEYS) && !exactKeys(parsed, REQUEST_KEYS_PARAMS)) {
    return undefined;
  }
  const { qntx } = parsed;
  const { doc } = parsed;
  const { id } = parsed;
  const { provider } = parsed;
  const { method } = parsed;
  const { params } = parsed;
  if (qntx !== MINIAPP_PROTOCOL_VERSION) {
    return undefined;
  }
  if (!isDoc(doc) || !isId(id) || !isProvider(provider)) {
    return undefined;
  }
  if (typeof method !== "string" || !METHOD_RE.test(method)) {
    return undefined;
  }
  return {
    qntx: MINIAPP_PROTOCOL_VERSION,
    doc,
    id,
    provider,
    method,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- parsed from JSON wire
    ...(params === undefined ? {} : { params: params as MiniAppJson }),
  };
}

/** Parse a host-to-miniapp reply (result, error, or event), or `undefined`. Never throws. */
export function parseReply(data: unknown): MiniAppReply | undefined {
  if (typeof data !== "string") {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed["qntx"] !== MINIAPP_PROTOCOL_VERSION) {
    return undefined;
  }
  const { doc } = parsed;
  const { id } = parsed;
  if ("result" in parsed) {
    if (!exactKeys(parsed, ["qntx", "doc", "id", "result"]) || !isDoc(doc) || !isId(id)) {
      return undefined;
    }
    const rawResult = parsed["result"];
    return {
      qntx: MINIAPP_PROTOCOL_VERSION,
      doc,
      id,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- parsed from JSON wire
      result: rawResult as MiniAppJson,
    };
  }
  if ("error" in parsed) {
    if (!exactKeys(parsed, ["qntx", "doc", "id", "error"]) || !isDoc(doc) || !isId(id)) {
      return undefined;
    }
    const err = parsed["error"];
    if (
      !isRecord(err) ||
      !exactKeys(err, ["code", "message"]) ||
      typeof err["code"] !== "number" ||
      !Number.isSafeInteger(err["code"]) ||
      typeof err["message"] !== "string"
    ) {
      return undefined;
    }
    return {
      qntx: MINIAPP_PROTOCOL_VERSION,
      doc,
      id,
      error: { code: err["code"], message: err["message"] },
    };
  }
  if ("event" in parsed) {
    const { event } = parsed;
    const expectedKeys =
      doc === undefined ? ["qntx", "event", "data"] : ["qntx", "event", "data", "doc"];
    if (
      !exactKeys(parsed, expectedKeys) ||
      (doc !== undefined && !isDoc(doc)) ||
      !isEventName(event)
    ) {
      return undefined;
    }
    const rawData = parsed["data"];
    return {
      qntx: MINIAPP_PROTOCOL_VERSION,
      ...(doc === undefined ? {} : { doc }),
      event,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- parsed from JSON wire
      data: rawData as MiniAppJson,
    };
  }
  return undefined;
}

const bytesReplacer = (_key: string, value: unknown): unknown =>
  value instanceof Uint8Array
    ? { __bytes: Array.from(value, (b) => b.toString(16).padStart(2, "0")).join("") }
    : value;

/**
 * Encode a v1 wire message to JSON, converting `Uint8Array` to `{ __bytes: "<hex>" }` and `result:
 * undefined` to `null`. Throws `RangeError` if the encoded envelope is invalid or a request exceeds
 * `MAX_MESSAGE_BYTES`.
 */
export function encodeMessage(message: MiniAppMessageInput): string {
  const isRequest = "provider" in message;
  const wire =
    isRequest || "error" in message || "event" in message
      ? message
      : { ...message, result: message.result ?? null };
  const encoded = JSON.stringify(wire, bytesReplacer);
  if (isRequest ? parseRequest(encoded) === undefined : parseReply(encoded) === undefined) {
    throw new RangeError("Message is not a valid version-1 miniapp envelope");
  }
  return encoded;
}

const isBytesEnvelope = (value: Record<string, unknown>): value is { readonly __bytes: string } => {
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === "__bytes" && typeof value["__bytes"] === "string";
};

/** Deeply revive `{ __bytes: "<even-hex>" }` objects back into `Uint8Array`. */
export function reviveBytes(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => reviveBytes(item));
  }
  if (isRecord(value)) {
    if (isBytesEnvelope(value)) {
      const hex = value.__bytes;
      if (hex.length % 2 === 0 && HEX_RE.test(hex)) {
        const out = new Uint8Array(hex.length / 2);
        for (let i = 0; i < out.length; i += 1) {
          out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
        }
        return out;
      }
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, reviveBytes(item)]));
  }
  return value;
}
