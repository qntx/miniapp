import {
  isDottedHostname,
  isSignedNostrEvent,
  MiniAppCapability,
  MiniAppPlatform,
  parseUrl,
} from "../protocol/index.ts";
import type { SignedNostrEvent } from "../protocol/index.ts";
import { computeManifestDigest } from "./jcs.ts";

/** Maximum UTF-8 byte size of a manifest JSON document (64 KiB). */
export const MAX_MANIFEST_BYTES = 65_536;

/** Ephemeral Nostr event kind used for manifest domain association. */
export const ASSOCIATION_EVENT_KIND = 27236;

/** Nostr event kinds that miniapps are never permitted to declare or request to sign. */
export const FORBIDDEN_NOSTR_KINDS: ReadonlyArray<number> = [
  4, 62, 443, 444, 445, 4454, 4455, 7374, 7375, 7376, 10044, 13194, 17375, 22242, 23194, 23195,
  23196, 23197, 24133, 27235, 27236, 30443,
];

/** Stable diagnostic codes returned by `validateManifest`. */
export const ManifestIssueCode = {
  TooLarge: "too-large",
  InvalidJson: "invalid-json",
  InvalidOrigin: "invalid-origin",
  InvalidSchema: "invalid-schema",
  IconInvalid: "icon-invalid",
  EntryOriginMismatch: "entry-origin-mismatch",
  ForbiddenNostrKind: "forbidden-nostr-kind",
  AssociationKindInvalid: "association-kind-invalid",
  AssociationOriginMismatch: "association-origin-mismatch",
  AssociationWebMismatch: "association-web-mismatch",
  AssociationDigestMismatch: "association-digest-mismatch",
  AssociationSignatureInvalid: "association-signature-invalid",
} as const;

/** Diagnostic code union. */
export type ManifestIssueCode = (typeof ManifestIssueCode)[keyof typeof ManifestIssueCode];

/** Single structured manifest validation diagnostic with JSON Pointer path. */
export type ManifestIssue = {
  readonly code: ManifestIssueCode;
  readonly path: string;
  readonly reason: string;
};

/** Validated v1 miniapp manifest (open top-level object preserves forward compatibility). */
export type MiniAppManifest = {
  readonly version: 1;
  readonly name: string;
  readonly description: string;
  readonly icon: string;
  readonly splashBackgroundColor: string;
  readonly entry: string;
  readonly platforms: ReadonlyArray<MiniAppPlatform>;
  readonly requiredCapabilities: ReadonlyArray<MiniAppCapability>;
  readonly nostrKinds: ReadonlyArray<number>;
  readonly minHostVersion?: string;
  readonly ageRating?: string;
  readonly association: SignedNostrEvent;
};

/** Outcome of `validateManifest`. */
export type ManifestValidationResult =
  | {
      readonly ok: true;
      readonly manifest: MiniAppManifest;
      readonly origin: string;
      readonly startUrl: string;
      readonly digest: string;
    }
  | { readonly ok: false; readonly issues: ManifestIssue[] };

/** Host-specific eligibility options for manifest validation. */
export type ManifestOptions = {
  /** Opt in explicitly to `http://localhost` and `http://127.0.0.1`. Signatures remain required. */
  readonly allowDevOrigin?: boolean;
  /** Hostnames and subdomains excluded from being mounted as miniapps (e.g. `["example.com"]`). */
  readonly excludedHostSuffixes?: ReadonlyArray<string>;
  /** Exact domains or subdomains blocked by host policy. */
  readonly blockedDomains?: ReadonlyArray<string>;
};

const C = ManifestIssueCode;
const PLATFORMS: ReadonlyArray<unknown> = Object.values(MiniAppPlatform);
const CAPABILITIES: ReadonlyArray<unknown> = Object.values(MiniAppCapability);
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const NAME_FORBIDDEN_RE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
// oxlint-disable-next-line eslint/no-control-regex -- intentionally rejects C0/C1 control characters
const DESC_FORBIDDEN_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\p{Cf}]/u;
const ORIGIN_SHAPE_RE = /^https?:\/\/[^/?#@\\\s\p{Cc}]+\/?$/iu;
const ENTRY_FORBIDDEN_RE = /[\\\p{Cc}]/u;

const isPlatform = (value: unknown): value is MiniAppPlatform => PLATFORMS.includes(value);
const isCapability = (value: unknown): value is MiniAppCapability => CAPABILITIES.includes(value);
const isValidKind = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 65_535;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isUnique = (values: ReadonlyArray<unknown>): boolean =>
  new Set(values).size === values.length;

function invalid(...issues: ManifestIssue[]): ManifestValidationResult {
  return {
    ok: false,
    issues: [...issues].sort(
      (a, b) => a.path.localeCompare(b.path) || a.code.localeCompare(b.code),
    ),
  };
}

function matchesSuffixList(hostname: string, suffixes: ReadonlyArray<string> | undefined): boolean {
  if (suffixes === undefined || suffixes.length === 0) {
    return false;
  }
  const lower = hostname.toLowerCase();
  return suffixes.some((raw) => {
    const suffix = raw.toLowerCase().replace(/^\.+/, "");
    return suffix !== "" && (lower === suffix || lower.endsWith(`.${suffix}`));
  });
}

function originUrl(origin: string, opts: ManifestOptions | undefined): URL | undefined {
  if (!ORIGIN_SHAPE_RE.test(origin)) {
    return undefined;
  }
  const url = parseUrl(origin);
  if (url === undefined) {
    return undefined;
  }
  if (
    opts?.allowDevOrigin === true &&
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1")
  ) {
    return url;
  }
  if (url.protocol !== "https:" || url.port !== "" || !isDottedHostname(url.hostname)) {
    return undefined;
  }
  if (
    matchesSuffixList(url.hostname, opts?.excludedHostSuffixes) ||
    matchesSuffixList(url.hostname, opts?.blockedDomains)
  ) {
    return undefined;
  }
  return url;
}

function resolveStartUrl(entry: string, site: URL): string | undefined {
  if (ENTRY_FORBIDDEN_RE.test(entry) || entry.startsWith("//")) {
    return undefined;
  }
  if (entry.startsWith("/") ? entry.length > 512 : parseUrl(entry) === undefined) {
    return undefined;
  }
  const url = parseUrl(entry, site);
  if (
    url === undefined ||
    url.protocol !== site.protocol ||
    url.origin !== site.origin ||
    url.username !== "" ||
    url.password !== ""
  ) {
    return undefined;
  }
  return url.href;
}

function singleTagEquals(
  tags: ReadonlyArray<ReadonlyArray<string>>,
  name: string,
  value: string,
): boolean {
  const matches = tags.filter((tag) => tag[0] === name);
  return matches.length === 1 && matches[0]?.[1] === value;
}

/**
 * Validate raw manifest JSON, compute its RFC 8785 JCS SHA-256 digest before stripping unknown
 * future fields, and verify the developer's ephemeral `kind:27236` association event.
 */
export function validateManifest(
  input: unknown,
  origin: string,
  verifyEvent: (event: SignedNostrEvent) => boolean,
  opts?: ManifestOptions,
): ManifestValidationResult {
  const site = originUrl(origin, opts);
  if (site === undefined) {
    return invalid({
      code: C.InvalidOrigin,
      path: "",
      reason: "Expected an eligible HTTPS origin",
    });
  }
  if (typeof input !== "string") {
    return invalid({ code: C.InvalidJson, path: "", reason: "Expected JSON text" });
  }
  if (
    input.length > MAX_MANIFEST_BYTES ||
    new TextEncoder().encode(input).length > MAX_MANIFEST_BYTES
  ) {
    return invalid({ code: C.TooLarge, path: "", reason: "Manifest exceeds 65536 bytes" });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(input);
  } catch {
    return invalid({ code: C.InvalidJson, path: "", reason: "Malformed JSON" });
  }
  if (!isRecord(raw)) {
    return invalid({ code: C.InvalidSchema, path: "", reason: "Expected a JSON object" });
  }

  const issues: ManifestIssue[] = [];

  if (raw["version"] !== 1) {
    issues.push({ code: C.InvalidSchema, path: "/version", reason: "Expected version 1" });
  }

  const { name } = raw;
  if (
    typeof name !== "string" ||
    name.trim().length === 0 ||
    name.length > 64 ||
    NAME_FORBIDDEN_RE.test(name)
  ) {
    issues.push({
      code: C.InvalidSchema,
      path: "/name",
      reason: "Expected 1-64 chars without control or BiDi characters",
    });
  }

  const { description } = raw;
  if (
    typeof description !== "string" ||
    description.trim().length === 0 ||
    description.length > 280 ||
    DESC_FORBIDDEN_RE.test(description)
  ) {
    issues.push({
      code: C.InvalidSchema,
      path: "/description",
      reason: "Expected 1-280 chars without control or BiDi format characters",
    });
  }

  const { icon } = raw;
  if (typeof icon === "string") {
    const image = parseUrl(icon);
    if (
      image === undefined ||
      image.username !== "" ||
      image.password !== "" ||
      icon.length > 2048 ||
      (image.protocol !== "https:" && (image.protocol !== "http:" || image.origin !== site.origin))
    ) {
      issues.push({
        code: C.IconInvalid,
        path: "/icon",
        reason: "Expected an HTTPS icon or same-site development icon",
      });
    }
  } else {
    issues.push({ code: C.InvalidSchema, path: "/icon", reason: "Expected a string URL" });
  }

  const splash = raw["splashBackgroundColor"];
  if (typeof splash !== "string" || !COLOR_RE.test(splash)) {
    issues.push({
      code: C.InvalidSchema,
      path: "/splashBackgroundColor",
      reason: "Expected a #RRGGBB hex color",
    });
  }

  const { entry } = raw;
  let start: string | undefined;
  if (typeof entry === "string") {
    start = resolveStartUrl(entry, site);
    if (start === undefined) {
      issues.push({
        code: C.EntryOriginMismatch,
        path: "/entry",
        reason: "Expected a path or URL on the miniapp origin",
      });
    }
  } else {
    issues.push({ code: C.InvalidSchema, path: "/entry", reason: "Expected a string path or URL" });
  }

  const { platforms: platformsRaw } = raw;
  const platforms: MiniAppPlatform[] = Array.isArray(platformsRaw)
    ? platformsRaw.filter(isPlatform)
    : [];
  if (
    !Array.isArray(platformsRaw) ||
    platformsRaw.length === 0 ||
    platforms.length !== platformsRaw.length ||
    !isUnique(platforms)
  ) {
    issues.push({
      code: C.InvalidSchema,
      path: "/platforms",
      reason: "Expected a non-empty array of unique supported platforms",
    });
  }

  const { requiredCapabilities: capabilitiesRaw } = raw;
  const requiredCapabilities: MiniAppCapability[] = Array.isArray(capabilitiesRaw)
    ? capabilitiesRaw.filter(isCapability)
    : [];
  if (
    !Array.isArray(capabilitiesRaw) ||
    requiredCapabilities.length !== capabilitiesRaw.length ||
    !isUnique(requiredCapabilities)
  ) {
    issues.push({
      code: C.InvalidSchema,
      path: "/requiredCapabilities",
      reason: "Expected an array of unique supported capabilities",
    });
  }

  const { nostrKinds: nostrKindsRaw } = raw;
  const nostrKinds: number[] = Array.isArray(nostrKindsRaw)
    ? nostrKindsRaw.filter(isValidKind)
    : [];
  if (
    !Array.isArray(nostrKindsRaw) ||
    nostrKinds.length !== nostrKindsRaw.length ||
    !isUnique(nostrKinds)
  ) {
    issues.push({
      code: C.InvalidSchema,
      path: "/nostrKinds",
      reason: "Expected an array of unique integer kinds (0-65535)",
    });
  } else {
    for (const [index, kind] of nostrKinds.entries()) {
      if (FORBIDDEN_NOSTR_KINDS.includes(kind)) {
        issues.push({
          code: C.ForbiddenNostrKind,
          path: `/nostrKinds/${String(index)}`,
          reason: "Reserved event kind",
        });
      }
    }
  }

  const { minHostVersion } = raw;
  if (
    minHostVersion !== undefined &&
    (typeof minHostVersion !== "string" || !SEMVER_RE.test(minHostVersion))
  ) {
    issues.push({
      code: C.InvalidSchema,
      path: "/minHostVersion",
      reason: "Expected a MAJOR.MINOR.PATCH version string",
    });
  }

  const { ageRating } = raw;
  if (
    ageRating !== undefined &&
    (typeof ageRating !== "string" ||
      ageRating.trim().length === 0 ||
      ageRating.length > 32 ||
      NAME_FORBIDDEN_RE.test(ageRating))
  ) {
    issues.push({
      code: C.InvalidSchema,
      path: "/ageRating",
      reason: "Expected 1-32 chars without control or BiDi characters",
    });
  }

  const { association } = raw;
  if (!isSignedNostrEvent(association)) {
    issues.push({
      code: C.InvalidSchema,
      path: "/association",
      reason: "Expected an exact 7-field signed Nostr event",
    });
    return invalid(...issues);
  }

  if (association.kind !== ASSOCIATION_EVENT_KIND) {
    issues.push({
      code: C.AssociationKindInvalid,
      path: "/association/kind",
      reason: `Expected kind ${String(ASSOCIATION_EVENT_KIND)}`,
    });
  }
  if (!singleTagEquals(association.tags, "u", site.origin)) {
    issues.push({
      code: C.AssociationOriginMismatch,
      path: "/association/tags",
      reason: "Expected one u tag matching the canonical origin",
    });
  }
  if (start !== undefined && !singleTagEquals(association.tags, "web", start)) {
    issues.push({
      code: C.AssociationWebMismatch,
      path: "/association/tags",
      reason: "Expected one web tag matching the start URL",
    });
  }

  // Digest MUST be computed over the raw parsed object (minus `association`) before stripping
  // unknown future fields so forward-compatible manifests remain verifiable.
  let digest: string;
  try {
    digest = computeManifestDigest(raw);
  } catch {
    issues.push({
      code: C.InvalidJson,
      path: "",
      reason: "Manifest contains non-canonical JSON values",
    });
    return invalid(...issues);
  }
  if (!singleTagEquals(association.tags, "x", digest)) {
    issues.push({
      code: C.AssociationDigestMismatch,
      path: "/association/tags",
      reason: "Expected one x tag matching the RFC 8785 JCS SHA-256 digest",
    });
  }

  if (
    start === undefined ||
    typeof name !== "string" ||
    typeof description !== "string" ||
    typeof icon !== "string" ||
    typeof splash !== "string" ||
    typeof entry !== "string" ||
    issues.length > 0
  ) {
    return invalid(...issues);
  }

  const verdict: unknown = verifyEvent(association);
  if (verdict !== true) {
    return invalid({
      code: C.AssociationSignatureInvalid,
      path: "/association/sig",
      reason: "Event ID or signature failed verification",
    });
  }

  const manifest: MiniAppManifest = {
    version: 1,
    name,
    description,
    icon,
    splashBackgroundColor: splash,
    entry,
    platforms,
    requiredCapabilities,
    nostrKinds,
    ...(typeof minHostVersion === "string" ? { minHostVersion } : {}),
    ...(typeof ageRating === "string" ? { ageRating } : {}),
    association,
  };
  return { ok: true, manifest, origin: site.origin, startUrl: start, digest };
}
