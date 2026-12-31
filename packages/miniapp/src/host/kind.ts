import { FORBIDDEN_NOSTR_KINDS } from "../manifest/index.ts";
import { HEX64_RE } from "../protocol/internal.ts";

/** Signing policy classification for a Nostr event kind requested by a miniapp. */
export type SignKindDecision = "refuse" | "always-ask" | "ask-once";

/** Options for host-specific signing policy rules. */
export type ClassifySignKindOptions = {
  /** Reserved NIP-78 `kind:30078` `d`-tag prefixes (e.g. `["meowl/"]`). Case-insensitive. */
  readonly reservedAppDataPrefixes?: ReadonlyArray<string>;
  /** Additional host-specific forbidden event kinds. */
  readonly extraForbiddenKinds?: ReadonlyArray<number>;
};

const BLOSSOM_AUTH_KIND = 24242;
const APP_DATA_KIND = 30078;
const EXPIRATION_RE = /^\d+$/;

const SURGICAL_ALWAYS_ASK_KINDS: ReadonlySet<number> = /* @__PURE__ */ new Set([
  0, 3, 5, 13, 14, 15, 1059, 1984, 21059, 28934, 28935, 28936, 30015, 30030, 30063, 30509, 31989,
  31990, 32267, 35128, 35129, 35130, 35131, 39000, 39001, 39002, 39003, 39089,
]);

const isSurgicalAlwaysAsk = (kind: number): boolean =>
  SURGICAL_ALWAYS_ASK_KINDS.has(kind) ||
  (kind >= 10_000 && kind <= 19_999) ||
  (kind >= 30_000 && kind <= 30_009);

function matchesReservedPrefix(
  tags: ReadonlyArray<ReadonlyArray<string>>,
  prefixes: ReadonlyArray<string> | undefined,
): boolean {
  if (prefixes === undefined || prefixes.length === 0) {
    return false;
  }
  const normalized = prefixes
    .map((prefix) => prefix.toLowerCase().replace(/\/+$/, ""))
    .filter((prefix) => prefix !== "");
  if (normalized.length === 0) {
    return false;
  }
  for (const tag of tags) {
    if (tag[0] !== "d") {
      continue;
    }
    const [, rawValue] = tag;
    if (typeof rawValue !== "string") {
      continue;
    }
    const lower = rawValue.toLowerCase();
    if (normalized.some((prefix) => lower === prefix || lower.startsWith(`${prefix}/`))) {
      return true;
    }
  }
  return false;
}

function isValidBlossomUpload(tags: ReadonlyArray<ReadonlyArray<string>>): boolean {
  const actions = tags.filter((tag) => tag[0] === "t");
  if (actions.length !== 1 || actions[0]?.length !== 2 || actions[0][1] !== "upload") {
    return false;
  }
  const expirations = tags.filter((tag) => tag[0] === "expiration");
  if (
    expirations.length !== 1 ||
    expirations[0]?.length !== 2 ||
    !EXPIRATION_RE.test(expirations[0][1] ?? "")
  ) {
    return false;
  }
  const hashes = tags.filter((tag) => tag[0] === "x");
  return (
    hashes.length > 0 && hashes.every((tag) => tag.length === 2 && HEX64_RE.test(tag[1] ?? ""))
  );
}

/**
 * Classify whether a miniapp may sign `kind` with `tags`:
 *
 * - Undeclared or forbidden kinds are always `"refuse"`.
 * - Blossom `24242` is `"always-ask"` only for exact 2-element `["t", "upload"]`, one `["expiration",
 *   "<unix-seconds>"]`, and lowercase 64-hex `["x", "<sha256>"]` tags; all other `24242` shapes are
 *   `"refuse"`.
 * - Reserved NIP-78 `30078` `d`-tag prefixes (parameterized via `reservedAppDataPrefixes`) are
 *   `"refuse"`, while ordinary app-data `30078` writes remain `"ask-once"`.
 * - High-impact authority, list, seal, report, and manifest kinds are `"always-ask"`; regular
 *   content, signaling, and app-state kinds stay `"ask-once"`.
 */
export function classifySignKind(
  manifest: { readonly nostrKinds: ReadonlyArray<number> },
  kind: number,
  tags: ReadonlyArray<ReadonlyArray<string>>,
  options?: ClassifySignKindOptions,
): SignKindDecision {
  if (
    !manifest.nostrKinds.includes(kind) ||
    FORBIDDEN_NOSTR_KINDS.includes(kind) ||
    options?.extraForbiddenKinds?.includes(kind) === true
  ) {
    return "refuse";
  }
  if (kind === BLOSSOM_AUTH_KIND) {
    return isValidBlossomUpload(tags) ? "always-ask" : "refuse";
  }
  if (kind === APP_DATA_KIND && matchesReservedPrefix(tags, options?.reservedAppDataPrefixes)) {
    return "refuse";
  }
  return isSurgicalAlwaysAsk(kind) ? "always-ask" : "ask-once";
}
