# vectors/

Shared golden test vectors (`schema: 1`) consumed by the TypeScript test suite
under `packages/miniapp/tests/` and suitable for independent Rust, Swift, or
Kotlin implementations.

## Layout

```text
vectors/protocol/envelope.json   v1 { qntx: 1, doc, id, ... } envelope, 128 KiB cap, { __bytes }
vectors/protocol/methods.json    host, nostr (no NIP-04), webln payloads & isExactHostOrigin
vectors/protocol/errors.json     open safe-integer error codes (-32010, -32002, -32005, 4901, 4902)
vectors/manifest/validation.json RFC 8785 JCS digest, unknown fields, kind:27236, BiDi rejection
vectors/host/policy.json         FORBIDDEN_NOSTR_KINDS, Blossom 24242, NIP-78, about:srcdoc, NIP-98
```

## Schema

Every JSON file shares a single envelope:

```json
{
  "schema": 1,
  "capability": "protocol.envelope",
  "source": { "kind": "spec" },
  "cases": []
}
```

- `schema`: always `1`.
- `capability`: capability identifier exercised by the file.
- `source.kind`: `spec` (authored from the protocol spec), `reference`, or
  `synthetic` (deterministic test fixtures with zero real secrets).
- `cases`: array of positive and negative cases with explicit expected results.
