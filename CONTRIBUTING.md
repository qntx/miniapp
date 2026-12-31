# Contributing

## Prerequisites

- **Bun 1.4.5** — package scripts, tests, and tooling.
- **Node.js `>=22.12.0`** — CLI verification and `publint`/`attw` checks.

## Repository layout

```text
packages/miniapp/  @qntx/miniapp — zero-dependency protocol, browser SDK,
                   host primitives, test peer, and Node validator/CLI
vectors/           schema-1 golden vectors (protocol, manifest, host policy)
docs/              Fumadocs MDX protocol specification and RFCs
scripts/           repository checks (API report, dist deps, version sync,
                   commit lint, secret scan, audit, license tests)
.github/           CI/release workflows and branch/tag rulesets as code
```

## Local gate

Run before opening a pull request:

```bash
bunx vp cache clean && bunx vp check
bun run lint && bun run typecheck && bun run build && bun run test
bun run check:pkg
bun run audit
```

## Versioning and release

`bun run release` runs `bumpp` (`bump.config.ts`), which bumps
`packages/miniapp/package.json`, refreshes `bun.lock` via
`scripts/sync-versions.ts`, and opens a `release/v<version>` pull request.
`scripts/check-version.ts` enforces exact `devDependencies`, caret or exact
`peerDependencies`/`dependencies`, the `bun.lock` workspace mirror, and the
`repository` metadata required for npm provenance.

After the release PR merges, tag the merge commit `v*.*.*` and push it;
`publish-npm.yml` publishes `@qntx/miniapp` with OIDC trusted publishing
(`--provenance --ignore-scripts`) and `release.yml` creates the GitHub Release.

## Commits

English Conventional Commits: `type(scope): subject` (`feat`, `fix`, `docs`,
`style`, `refactor`, `perf`, `test`, `chore`, `ci`, `build`, `revert`), subject
in the imperative mood without a trailing period, at most 50 characters.
Breaking changes carry a `BREAKING CHANGE:` footer.
