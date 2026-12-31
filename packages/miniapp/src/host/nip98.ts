import { HttpMethod, MiniAppErrorCode, parseUrl } from "../protocol/index.ts";
import { hasOnlyKeys, isRecord } from "../protocol/internal.ts";

/** Result of validating a miniapp `nostr.nip98Auth` request. */
export type Nip98ValidationResult =
  | {
      readonly ok: true;
      readonly url: string;
      readonly method: HttpMethod;
      readonly payload?: string;
    }
  | {
      readonly ok: false;
      readonly code: typeof MiniAppErrorCode.Unauthorized | typeof MiniAppErrorCode.InvalidParams;
      readonly message: string;
    };

const HTTP_METHOD_LIST: ReadonlyArray<HttpMethod> = /* @__PURE__ */ Object.values(HttpMethod);
const NIP98_HEX64_RE = /^[0-9a-f]{64}$/i;

/**
 * Validate a NIP-98 HTTP Auth request against the verified miniapp origin:
 *
 * - Rejects URL credentials (`user:pass@`), `#fragment` (including trailing `#`), and invalid URLs.
 * - Enforces exact origin match (`4100 Unauthorized` on mismatch).
 * - Validates `payload` as 64 hex chars when present, while allowing omitted `payload` for bodyless
 *   `POST`/`DELETE` requests per NIP-98.
 */
export function validateNip98Request(
  params: unknown,
  verifiedOrigin: string,
): Nip98ValidationResult {
  if (!isRecord(params) || !hasOnlyKeys(params, ["url", "method", "payload"])) {
    return { ok: false, code: MiniAppErrorCode.InvalidParams, message: "Invalid parameters" };
  }
  const rawUrl = params["url"];
  const { method } = params;
  const { payload } = params;

  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.includes("#")) {
    return { ok: false, code: MiniAppErrorCode.InvalidParams, message: "Invalid NIP-98 URL" };
  }
  const parsed = parseUrl(rawUrl);
  if (parsed === undefined || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return { ok: false, code: MiniAppErrorCode.InvalidParams, message: "Invalid NIP-98 URL" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return {
      ok: false,
      code: MiniAppErrorCode.InvalidParams,
      message: "NIP-98 URL must not include credentials",
    };
  }
  const httpMethod = HTTP_METHOD_LIST.find((candidate) => candidate === method);
  if (httpMethod === undefined) {
    return {
      ok: false,
      code: MiniAppErrorCode.InvalidParams,
      message: "Unsupported HTTP method",
    };
  }
  if (payload !== undefined && (typeof payload !== "string" || !NIP98_HEX64_RE.test(payload))) {
    return {
      ok: false,
      code: MiniAppErrorCode.InvalidParams,
      message: "NIP-98 payload must be a 64-character hex SHA-256 digest",
    };
  }
  if (parsed.origin !== verifiedOrigin) {
    return {
      ok: false,
      code: MiniAppErrorCode.Unauthorized,
      message: "NIP-98 URL origin does not match miniapp origin",
    };
  }
  return {
    ok: true,
    url: parsed.href,
    method: httpMethod,
    ...(payload === undefined ? {} : { payload: payload.toLowerCase() }),
  };
}
