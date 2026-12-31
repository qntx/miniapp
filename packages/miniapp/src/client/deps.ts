// Single narrow re-export bridge inside client layer keeping protocol imports local.
export {
  MiniAppErrorCode,
  createDocumentId,
  encodeMessage,
  isExactHostOrigin,
  parseReply,
  reviveBytes,
  validateEventData,
  validateMethodResult,
} from "../protocol/index.ts";
export type { MiniAppEventMessage, MiniAppEventName, MiniAppProvider } from "../protocol/index.ts";

export const DEFAULT_REQUEST_TIMEOUT_MS_INTERNAL = 60_000;
