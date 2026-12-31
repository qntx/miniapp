/// <reference types="node" />
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

declare const Bun: {
  JSONC: { parse: (text: string) => unknown };
};

type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asRecord = (value: unknown): JsonObject => (isRecord(value) ? value : {});

const REPOSITORY_URL = "git+https://github.com/qntx/miniapp.git";

export type PackageEntry = { path: string; pkg: unknown };

const scanDir = (dir: string): PackageEntry[] =>
  readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name, "package.json"))
    .filter((path) => existsSync(path))
    .map((path) => ({ path, pkg: JSON.parse(readFileSync(path, "utf8")) as unknown }));

/** Verify workspace version consistency, bun.lock mirror, and npm provenance repository fields. */
export function checkVersion(packages: PackageEntry[], bunLock: unknown): string[] {
  const errors: string[] = [];
  const internalVersions = new Map<string, string>();
  for (const { pkg } of packages) {
    const { name, version } = asRecord(pkg);
    if (typeof name === "string" && typeof version === "string") {
      internalVersions.set(name, version);
    }
  }

  for (const { path, pkg } of packages) {
    const manifest = asRecord(pkg);
    if (typeof manifest["version"] !== "string") {
      errors.push(`${path}: missing string "version"`);
      continue;
    }
    for (const [section, prefix] of [
      ["peerDependencies", "^"],
      ["dependencies", ""],
      ["devDependencies", ""],
    ] as const) {
      const deps = asRecord(manifest[section]);
      for (const [name, spec] of Object.entries(deps)) {
        const depVersion = internalVersions.get(name);
        if (depVersion === undefined) {
          continue;
        }
        const expected = `${prefix}${depVersion}`;
        if (spec !== expected) {
          errors.push(
            `${path}: ${section}["${name}"] must be "${expected}", got ${JSON.stringify(spec)}`,
          );
        }
      }
    }
  }

  const workspaces = asRecord(asRecord(bunLock)["workspaces"]);
  for (const { path, pkg } of packages) {
    const dir = path.slice(0, -"/package.json".length);
    const { version } = asRecord(pkg);
    const entry = workspaces[dir];
    if (entry === undefined) {
      errors.push(`bun.lock: missing workspaces["${dir}"] entry`);
      continue;
    }
    const lockVersion = asRecord(entry)["version"];
    if (lockVersion !== version) {
      errors.push(
        `bun.lock: workspaces["${dir}"] has version ${JSON.stringify(lockVersion)}, expected ${JSON.stringify(version)}`,
      );
    }
  }

  for (const { path, pkg } of packages) {
    const manifest = asRecord(pkg);
    if (manifest["private"] === true) {
      continue;
    }
    const repository = asRecord(manifest["repository"]);
    const directory = path.replace(/\/package\.json$/, "");
    if (repository["url"] !== REPOSITORY_URL || repository["directory"] !== directory) {
      errors.push(
        `${path}: repository must be { url: "${REPOSITORY_URL}", directory: "${directory}" }`,
      );
    }
  }

  return errors;
}

/** Verify `vite` alias matches the `vite` dependency of `vite-plus` resolved in `bun.lock`. */
export function checkViteAliases(manifests: PackageEntry[], bunLock: unknown): string[] {
  const errors: string[] = [];
  const lockEntry = asRecord(asRecord(bunLock)["packages"])["vite-plus"];
  const resolvedField: unknown = Array.isArray(lockEntry) ? lockEntry[0] : undefined;
  const lockMetadata: unknown = Array.isArray(lockEntry) ? lockEntry[2] : undefined;
  const expectedVite = asRecord(asRecord(lockMetadata)["dependencies"])["vite"];
  if (typeof resolvedField !== "string" || typeof expectedVite !== "string") {
    return ['bun.lock: packages["vite-plus"] has no resolved vite dependency'];
  }
  const lockVitePlus = resolvedField.slice("vite-plus@".length);
  for (const { path, pkg } of manifests) {
    const manifest = asRecord(pkg);
    const vitePlus = asRecord(manifest["devDependencies"])["vite-plus"];
    if (typeof vitePlus !== "string") {
      continue;
    }
    if (vitePlus !== lockVitePlus) {
      errors.push(
        `${path}: devDependencies["vite-plus"] is ${vitePlus}, bun.lock resolves ${lockVitePlus}`,
      );
    }
    for (const section of ["dependencies", "devDependencies", "overrides"] as const) {
      const spec = asRecord(manifest[section])["vite"];
      if (
        typeof spec === "string" &&
        spec.startsWith("npm:@voidzero-dev/vite-plus-core@") &&
        spec !== expectedVite
      ) {
        errors.push(
          `${path}: ${section}["vite"] is ${spec}, expected ${expectedVite}, the vite dependency of vite-plus ${lockVitePlus}`,
        );
      }
    }
  }
  return errors;
}

const EXACT_SPEC = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const CARET_SPEC = /^\^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

const exactTarget = (spec: string): boolean => {
  if (spec.startsWith("npm:")) {
    const target = spec.slice("npm:".length);
    return EXACT_SPEC.test(target.slice(target.lastIndexOf("@") + 1));
  }
  return EXACT_SPEC.test(spec);
};

const isSpecForm = (spec: string): boolean =>
  spec.startsWith("workspace:") ||
  spec.startsWith("catalog:") ||
  spec.startsWith("file:") ||
  spec.startsWith("link:");

/** Exact pins in devDependencies; exact or caret ranges in dependencies and peerDependencies. */
export function checkDepSpecs(manifests: PackageEntry[]): string[] {
  const errors: string[] = [];
  for (const { path, pkg } of manifests) {
    const manifest = asRecord(pkg);
    for (const section of ["dependencies", "devDependencies", "peerDependencies"] as const) {
      for (const [name, spec] of Object.entries(asRecord(manifest[section]))) {
        if (typeof spec !== "string" || isSpecForm(spec)) {
          continue;
        }
        const allowed =
          section === "devDependencies"
            ? exactTarget(spec)
            : exactTarget(spec) || CARET_SPEC.test(spec);
        if (allowed) {
          continue;
        }
        const want = section === "devDependencies" ? "exact" : "exact or a caret range";
        errors.push(`${path}: ${section}["${name}"] must be ${want}, got ${JSON.stringify(spec)}`);
      }
    }
  }
  return errors;
}

const RELEASE_TAG = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

/** Ensure a release tag matches every published workspace package version. */
export function checkReleaseTag(tag: string, packages: PackageEntry[]): string[] {
  const version = RELEASE_TAG.exec(tag)?.[1];
  if (version === undefined) {
    return [`release tag ${JSON.stringify(tag)} is not v<major>.<minor>.<patch>[-prerelease]`];
  }
  const published = packages.filter(({ pkg }) => asRecord(pkg)["private"] !== true);
  if (published.length === 0) {
    return ["no published package found"];
  }
  return published
    .filter(({ pkg }) => asRecord(pkg)["version"] !== version)
    .map(
      ({ path, pkg }) =>
        `${path}: version ${JSON.stringify(asRecord(pkg)["version"])} does not match release tag ${tag}`,
    );
}

if (import.meta.main) {
  const packages = scanDir("packages");
  const bunLock = Bun.JSONC.parse(readFileSync("bun.lock", "utf8"));
  const errors = checkVersion(packages, bunLock);
  const manifests: PackageEntry[] = [
    { path: "package.json", pkg: JSON.parse(readFileSync("package.json", "utf8")) as unknown },
    ...packages,
  ];
  errors.push(...checkViteAliases(manifests, bunLock), ...checkDepSpecs(manifests));
  const tagFlag = process.argv.indexOf("--release-tag");
  if (tagFlag !== -1) {
    errors.push(...checkReleaseTag(process.argv[tagFlag + 1] ?? "", packages));
  }
  for (const error of errors) {
    console.error(`check-version: ${error}`);
  }
  if (errors.length > 0) {
    process.exitCode = 1;
  }
}
