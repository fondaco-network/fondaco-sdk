# packages/protocol — `@fondaco/protocol`

The wire formats every TypeScript part shares: the MIP-0005 offer file, the MIP-0006
Celestia client, and the Relay 1.0 messages and signed encodings. The Rust crate and the Elixir relay implement the same
encodings, and the vectors in [schemas/test-vectors](../../schemas/README.md) keep all
three identical.

## Files

| File | What |
|---|---|
| `src/offer-file.ts` | MIP-0005 offer files: `swapoffer1` + bech32m of the raw transaction bytes, nothing added; the offer id is their SHA-256 |
| `src/bech32m.ts` | bech32m without the 90-character limit. Browser-safe, imported by the wallet SDK. |
| `src/celestia.ts` | MIP-0006: a Celestia light-node client for the `mn-swap-v1` namespace (version `0x00`, 18 zero bytes, the 10-byte id). A blob is an offer's raw transaction bytes; the maker posts it and pays its fee. |
| `src/envelope.ts` | The RFQ quote envelope of the [MIP draft](../../docs/mip-draft-rfq-envelope.md): value forms, the quote, ladder and attestation payloads and digests, MIP-0031 signatures under both schemes (keys compressed or x-only, 64-byte signatures, a low `s`), the fee and ladder arithmetic, and the client's checks of a response (`checkResponse`). Browser-safe (`@noble/curves` only), imported by the wallet SDK. |
| `src/keys.ts` | A signing key from a secret, under its earlier names (`solverKeyFromSecret`) |
| `src/relay.ts` | The relay's messages: frame types (requests, quotes, accepts, jobs, ladders, the book) and the HTTP API shapes, which carry the envelope's objects as they are; the job-dispatch payload (`si:job:v2`) and its signature; failure classes |
| `src/receipt.ts` | The relay's receipt of a finalized fill (`si:fill-receipt:v1`): payload, form check, signing and verification under the relay key held. Not part of the draft; browser-safe |
| `src/amount.ts` | Decimal ↔ base units (`bigint` only) |

The entry point imports Node modules (the Celestia client). Browser code imports
`@fondaco/protocol/bech32m`, `@fondaco/protocol/envelope` and `@fondaco/protocol/receipt`.
