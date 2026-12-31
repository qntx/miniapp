import { writeFile } from "node:fs/promises";
import process from "node:process";

import type { ManifestValidationResult, SignedNostrEvent } from "./deps.ts";
import { signManifest } from "./sign.ts";
import { FileTypeError, readBoundedManifestFile, validateManifestFile } from "./validate.ts";

/** Output sinks for `runCli`. */
export type CliIo = {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
};

/** Optional dependency overrides for `runCli` (primarily for tests). */
export type RunCliDeps = {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly verifyEvent?: (event: SignedNostrEvent) => boolean;
  readonly signEvent?: (event: Omit<SignedNostrEvent, "id" | "pubkey" | "sig">) => SignedNostrEvent;
};

const USAGE =
  "USAGE:\n" +
  "  qntx-miniapp validate <manifest-path> --origin <origin> [--allow-dev-origin]\n" +
  "  qntx-miniapp sign <manifest-path> --origin <origin> [--secret-key-env <VAR>] [--write] [--allow-dev-origin]\n";

const sanitizeLine = (line: string): string =>
  line.replaceAll(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, encodeURIComponent);

function parseValidateArgs(
  argv: ReadonlyArray<string>,
):
  | { readonly file: string; readonly origin: string; readonly allowDevOrigin: boolean }
  | undefined {
  const [, file, flag, origin, ...rest] = argv;
  if (
    file === undefined ||
    file === "" ||
    flag !== "--origin" ||
    origin === undefined ||
    origin === "" ||
    origin.startsWith("--")
  ) {
    return undefined;
  }
  if (rest.length > 1 || (rest.length === 1 && rest[0] !== "--allow-dev-origin")) {
    return undefined;
  }
  return { file, origin, allowDevOrigin: rest.length === 1 };
}

function parseSignArgs(argv: ReadonlyArray<string>):
  | {
      readonly file: string;
      readonly origin: string;
      readonly secretKeyEnv: string;
      readonly write: boolean;
      readonly allowDevOrigin: boolean;
    }
  | undefined {
  const [, file, ...rest] = argv;
  if (file === undefined || file === "" || file.startsWith("--")) {
    return undefined;
  }
  let origin: string | undefined;
  let secretKeyEnv = "NOSTR_SECRET_KEY";
  let write = false;
  let allowDevOrigin = false;
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (token === "--origin") {
      const next = rest[i + 1];
      if (next === undefined || next === "" || next.startsWith("--")) {
        return undefined;
      }
      origin = next;
      i += 1;
    } else if (token === "--secret-key-env") {
      const next = rest[i + 1];
      if (next === undefined || next === "" || next.startsWith("--")) {
        return undefined;
      }
      secretKeyEnv = next;
      i += 1;
    } else if (token === "--write") {
      write = true;
    } else if (token === "--allow-dev-origin") {
      allowDevOrigin = true;
    } else {
      return undefined;
    }
  }
  if (origin === undefined) {
    return undefined;
  }
  return { file, origin, secretKeyEnv, write, allowDevOrigin };
}

/** Run `qntx-miniapp` CLI (`validate` or `sign`). Returns exit code 0, 1, or 2. */
export async function runCli(
  argv: ReadonlyArray<string>,
  io: CliIo,
  deps: RunCliDeps = {},
): Promise<number> {
  const [command] = argv;
  if (command === "validate") {
    const parsed = parseValidateArgs(argv);
    if (parsed === undefined) {
      io.stderr(USAGE);
      return 2;
    }
    let result: ManifestValidationResult;
    try {
      result = await validateManifestFile(parsed.file, parsed.origin, {
        allowDevOrigin: parsed.allowDevOrigin,
        ...(deps.verifyEvent === undefined ? {} : { verifyEvent: deps.verifyEvent }),
      });
    } catch (error) {
      if (error instanceof Error && ("code" in error || error instanceof FileTypeError)) {
        io.stderr("ERROR file : Cannot read manifest file\n");
        return 1;
      }
      io.stderr(
        `ERROR validate : ${sanitizeLine(error instanceof Error ? error.message : String(error))}\n`,
      );
      return 1;
    }
    if (result.ok) {
      io.stdout(
        `OK ${result.origin} developer=${result.manifest.association.pubkey} start=${result.startUrl} digest=${result.digest}\n`,
      );
      return 0;
    }
    for (const { code, path, reason } of result.issues) {
      io.stderr(`${sanitizeLine(`ERROR ${code} ${path}: ${reason}`)}\n`);
    }
    return 1;
  }

  if (command === "sign") {
    const parsed = parseSignArgs(argv);
    if (parsed === undefined) {
      io.stderr(USAGE);
      return 2;
    }
    try {
      const read = await readBoundedManifestFile(parsed.file);
      if (!read.ok) {
        io.stderr(`${sanitizeLine(`ERROR ${read.code} : ${read.reason}`)}\n`);
        return 1;
      }
      const env = deps.env ?? process.env;
      const secretKeyHex = env[parsed.secretKeyEnv];
      if (deps.signEvent === undefined && (secretKeyHex === undefined || secretKeyHex === "")) {
        io.stderr(
          `ERROR sign : Environment variable ${sanitizeLine(parsed.secretKeyEnv)} is not set\n`,
        );
        return 1;
      }
      const signed = await signManifest(read.text, parsed.origin, {
        allowDevOrigin: parsed.allowDevOrigin,
        ...(deps.signEvent === undefined ? {} : { signEvent: deps.signEvent }),
        ...(deps.verifyEvent === undefined ? {} : { verifyEvent: deps.verifyEvent }),
        ...(secretKeyHex === undefined ? {} : { secretKeyHex }),
      });
      if (parsed.write) {
        await writeFile(parsed.file, signed, "utf8");
        io.stdout(`SIGNED ${parsed.file}\n`);
      } else {
        io.stdout(signed);
      }
      return 0;
    } catch (error) {
      io.stderr(
        `ERROR sign : ${sanitizeLine(error instanceof Error ? error.message : String(error))}\n`,
      );
      return 1;
    }
  }

  io.stderr(USAGE);
  return 2;
}
