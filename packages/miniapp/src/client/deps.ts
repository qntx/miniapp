// Single narrow re-export bridge inside client layer keeping protocol imports local.
export { MiniAppErrorCode } from "../protocol/constants.ts";
export type { MiniAppEventName, MiniAppProvider } from "../protocol/constants.ts";
export { createDocumentId, encodeMessage, parseReply, reviveBytes } from "../protocol/envelope.ts";
export type { MiniAppEventMessage } from "../protocol/envelope.ts";
export { DOC_RE } from "../protocol/internal.ts";
export { validateEventData, validateMethodResult } from "../protocol/methods.ts";
export { isExactHostOrigin } from "../protocol/url.ts";

export const DEFAULT_REQUEST_TIMEOUT_MS_INTERNAL = 60_000;
