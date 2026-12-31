/**
 * Guards on the published dist:
 *
 * 1. Every bare import (static or dynamic) in `dist/*.mjs` must be declared in runtime dependency
 *    fields (`dependencies`, `peerDependencies`, `optionalDependencies`).
 * 2. Zero `@qntx/wallet*` or `@meowl/*` references anywhere in `package.json` or `dist/*.mjs`.
 * 3. Universal entry closures (`index`, `protocol`, `manifest`, `host`, `testing`) must contain zero
 *    `node:*`, `@qntx/nostr`, or `zod` imports.
 * 4. `dist/index.mjs` closure must never reach `host`, `manifest`, `testing`, `validate`, or `cli`.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

const ALL_DEP_FIELDS = [
  "dependencies",
  "peerDependencies",
  "optionalDependencies",
  "devDependencies",
];
const RUNTIME_DEP_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"];

const packageName = (name: string): string =>
  name.startsWith("@") ? name.split("/").slice(0, 2).join("/") : (name.split("/")[0] ?? name);

const IMPORT_RE =
  /\bfrom\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\bimport\s+["']([^"']+)["']/g;

function importsOf(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(IMPORT_RE)) {
    const spec = match[1] ?? match[2] ?? match[3];
    if (spec !== undefined && spec !== "") {
      out.push(spec);
    }
  }
  return out;
}

const isForbiddenConsumerDep = (name: string): boolean =>
  name.startsWith("@qntx/wallet") || name.startsWith("@meowl/");

const collectClosure = (entryFile: string): Set<string> => {
  const seen = new Set<string>();
  const queue = [entryFile];
  while (queue.length > 0) {
    const file = queue.pop();
    if (file === undefined || seen.has(file) || !existsSync(file)) {
      continue;
    }
    seen.add(file);
    const text = readFileSync(file, "utf8");
    for (const spec of importsOf(text)) {
      if (!spec.startsWith(".")) {
        continue;
      }
      const resolved = normalize(join(dirname(file), spec));
      queue.push(resolved.endsWith(".mjs") ? resolved : `${resolved}.mjs`);
    }
  }
  return seen;
};

/** Returns every problem found in `<dir>/package.json` + `<dir>/dist`, empty when clean. */
export function checkDistDeps(dir: string): string[] {
  const problems: string[] = [];
  const raw: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const pkg = isRecord(raw) ? raw : {};
  const runtimeDeclared = new Set<string>(
    RUNTIME_DEP_FIELDS.flatMap((key) => (isRecord(pkg[key]) ? Object.keys(pkg[key]) : [])),
  );

  for (const key of ALL_DEP_FIELDS) {
    if (isRecord(pkg[key])) {
      for (const name of Object.keys(pkg[key])) {
        if (isForbiddenConsumerDep(name)) {
          problems.push(`forbidden dependency ${name} in package.json ${key}`);
        }
      }
    }
  }

  const distDir = join(dir, "dist");
  const undeclared = new Set<string>();
  for (const file of readdirSync(distDir)) {
    if (!file.endsWith(".mjs")) {
      continue;
    }
    const text = readFileSync(join(distDir, file), "utf8");
    for (const spec of importsOf(text)) {
      if (spec.startsWith(".") || spec.startsWith("node:") || spec.startsWith("bun:")) {
        continue;
      }
      const name = packageName(spec);
      if (isForbiddenConsumerDep(name)) {
        problems.push(`forbidden import ${spec} in dist/${file}`);
        continue;
      }
      if (!runtimeDeclared.has(name)) {
        undeclared.add(`${name} (${spec} in ${file})`);
      }
    }
  }
  if (undeclared.size > 0) {
    problems.push(`undeclared runtime imports in ${distDir}: ${[...undeclared].join(", ")}`);
  }

  const universalEntries = ["index.mjs", "protocol.mjs", "manifest.mjs", "host.mjs", "testing.mjs"];
  for (const entryName of universalEntries) {
    const entryPath = join(distDir, entryName);
    if (!existsSync(entryPath)) {
      problems.push(`missing dist/${entryName}`);
      continue;
    }
    const closure = collectClosure(entryPath);
    for (const file of closure) {
      const base = file.split(/[/\\]/).pop() ?? "";
      const text = readFileSync(file, "utf8");
      for (const spec of importsOf(text)) {
        if (spec.startsWith(".")) {
          continue;
        }
        const name = packageName(spec);
        if (
          spec.startsWith("node:") ||
          spec.startsWith("bun:") ||
          name === "@qntx/nostr" ||
          name === "zod"
        ) {
          problems.push(`universal entry ${entryName} closure imports ${spec} (via ${base})`);
        }
      }
    }
  }

  const rootEntry = join(distDir, "index.mjs");
  const rootClosure = collectClosure(rootEntry);
  const forbiddenRootEntries = new Set([
    "host.mjs",
    "manifest.mjs",
    "testing.mjs",
    "validate.mjs",
    "cli.mjs",
  ]);
  const forbiddenRootSource = /src[/\\](host|manifest|testing|validate)[/\\]|src[/\\]cli\.ts/;
  for (const file of rootClosure) {
    const base = file.split(/[/\\]/).pop() ?? "";
    if (file !== rootEntry && forbiddenRootEntries.has(base)) {
      problems.push(`root closure reaches forbidden entry dist/${base}`);
    }
    const mapPath = `${file}.map`;
    if (existsSync(mapPath)) {
      const map: unknown = JSON.parse(readFileSync(mapPath, "utf8"));
      const sources = isRecord(map) && Array.isArray(map["sources"]) ? map["sources"] : [];
      for (const source of sources) {
        if (typeof source === "string" && forbiddenRootSource.test(source)) {
          problems.push(`root closure includes ${source} (chunk ${base})`);
        }
      }
    }
  }

  return problems;
}

if (import.meta.main) {
  const dir = process.argv[2] ?? ".";
  const problems = checkDistDeps(dir);
  if (problems.length > 0) {
    throw new Error(`check-dist-deps ${dir}: ${problems.join("; ")}`);
  }
  const raw: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const name = isRecord(raw) && typeof raw["name"] === "string" ? raw["name"] : dir;
  console.log(`check-dist-deps ${name}: all dist imports declared and universal closures clean`);
}
