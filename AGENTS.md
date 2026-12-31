# AGENTS.md

- Do not preserve backward compatibility. Remove obsolete paths instead of adding compatibility layers, fallbacks, or migrations.
- Choose the simplest implementation that fully meets the current requirements. Avoid speculative abstractions, configuration, and indirection.
- Grow the system in layers. Start from the smallest version that works end to end, and add each new capability on top of a product that already works. Never trade a working product for unfinished complexity.
- Keep components modular and concerns clearly separated.
- Prefer established, well-maintained libraries when they reduce overall complexity or improve reliability. Do not reimplement common functionality without a clear reason.
- Lean on the dependencies already in the project before writing your own implementation or adding packages. Do not assume a library lacks a capability without checking its documentation and types.
- Make architectural decisions for the long term. Do not accept a stopgap that only works for now and is meant to be replaced later.

## Scope

`@qntx/miniapp` defines the brand-neutral v1 wire protocol (`{ qntx: 1, doc, id, provider, method, params? }`, 128 KiB UTF-8 cap, `{ __bytes }` codec), manifest schema (`/.well-known/miniapp.json`, RFC 8785 JCS digest bound into ephemeral `kind:27236` `association`), zero-dependency browser client and globals (`window.nostr` without NIP-04, `window.webln`), platform-neutral host primitives (`classifySignKind`, `parseMiniAppOrigin`, `validateNip98Request`, `buildNativeDeliveryScript`, `createManifestLoader`, `createMiniAppLifecycle`, `createMiniAppSession`), test peer (`createMockHost`), and Node validator/CLI (`qntx-miniapp`).

The package holds no keys and never depends on consumer host products (`@qntx/wallet*`, `@meowl/*`). All runtime dependencies are empty (`dependencies: {}`); `@qntx/nostr` is an optional peer dependency loaded dynamically only inside `./validate` and `cli.ts`.

## Layering (`packages/miniapp/src`)

One-directional DAG enforced by `vite.config.ts` and `scripts/check-dist-deps.ts`:

- `protocol`: leaf layer — universal, zero imports.
- `manifest`: imports `protocol` — universal, Hermes V1-safe.
- `client`: imports `protocol` — browser/WebView/Hermes V1-safe (`globalThis` lookup, no bare `window`).
- `globals`: imports `protocol`, `client` — installs `window.nostr` (no NIP-04) and `window.webln`.
- `host`: imports `protocol`, `manifest` — universal host primitives.
- `testing`: imports `protocol`, `client` — in-memory test peer.
- `validate`: imports `protocol`, `manifest`, `node:fs`, optional dynamic `@qntx/nostr/core` — Node/Bun only.
- `cli.ts`: imports `validate` (`#!/usr/bin/env node`) — Node/Bun CLI `qntx-miniapp`.

The root entry (`src/index.ts`) exports only `client` and `globals` and must never pull `host`, `manifest`, `testing`, `validate`, or `cli`.

## Invariants

- No `enum`, no `any`, no non-null assertions, no `URL.parse`, no `URL.canParse`, no ES2023+ array methods (`.toSorted()`, `.toReversed()`), no `Buffer` in `packages/miniapp/src/**`.
- `tsconfig.src.json` compiles universal `src/` against `lib: ["es2022"]`.
- `packages/miniapp/src/manifest` computes the RFC 8785 JCS SHA-256 digest over the raw parsed JSON object (with `"association"` removed) before extracting typed fields so unknown future manifest keys remain verifiable.
- Wire error codes accept any `Number.isSafeInteger(code)` so codes such as `-32010` (`PaymentPending`) never hang requests.
- `NIP-04` is absent from the protocol, globals, and manifest allowlist (`kind:4` is in `FORBIDDEN_NOSTR_KINDS`).
- Golden vectors live under `vectors/` (`schema: 1`) and docs under `docs/` (`.mdx` only, no `.md`).
- Zero secrets in source, tests, docs, or vectors.

## Commands

Local gate before a pull request:

```bash
bunx vp cache clean && bunx vp check
bun run lint
bun run typecheck
bun run build
bun run test
bun run check:pkg
bun run smoke:hermes   # requires HERMES=/path/to/hermes
bun run audit
```

Re-baseline API reports after intentional public surface changes:

```bash
bun run build && bun scripts/check-api.ts packages/miniapp --update
```
