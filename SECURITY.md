# Security Policy

## Supported versions

| Version | Supported |
| ------- | --------- |
| 0.1.x   | Yes       |

## Reporting a vulnerability

Report security issues privately via GitHub Security Advisories on
[qntx/miniapp](https://github.com/qntx/miniapp/security/advisories/new), or
email `security@qntx.org` if that channel is unavailable.

Please include:

- Affected version and runtime (browser, WebView, Electron, Node, or Bun)
- Minimal reproduction (wire envelope, manifest JSON, or host policy input)
- Impact assessment

Do not open public issues for unfixed vulnerabilities.

## Threat model (summary)

`@qntx/miniapp` provides the wire protocol, browser client, manifest validator,
and pure host primitives for isolated HTTPS miniapps. It does not custody keys
or sign user requests in the browser or universal host layers; signing happens
in the consuming host or explicitly via `qntx-miniapp sign` using an injected
environment variable. Key security invariants: exact origin and main-frame
`postMessage` gating, per-document UUIDv4 replay/reload invalidation, mandatory
`kind:27236` manifest digest verification before mounting, forbidden Nostr kind
and NIP-04 blocking, BiDi/control character rejection in display strings, and
explicit `'none'` Permissions-Policy defaults.
