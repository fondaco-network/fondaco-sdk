# Privacy as a per-intent setting

Spec v0.2 — 28 November 2026 — implemented in the relay, the wallet SDK and the web swap. v0.1 (10 November) had the relay rewrite an unshielded side to its shielded form; v0.2 refuses instead (§3).

A request names its privacy level: `public`, `shielded` or `compliant`. The level is a constraint on the user's legs, checked by the relay and by the SDK, and a sentence in the UI that says what the chain will show. It changes no signed payload: the quote already commits to each token's kind, which is what the level constrains.

## 1. Why a field, when the ledger already decides

Privacy on Midnight is a property of each leg, not of the venue: a shielded token's leg hides amount, coins and the link to the user; an unshielded token's leg (NIGHT) shows the address and the amount on any explorer. Before levels, the web swap said "privately" and delivered NIGHT. The field makes the user choose, makes the relay refuse a quote that would break the choice, and makes the UI say what is public before the wallet signs.

The three levels, in the user's words:

| Level | What the user gets | What the explorer shows |
|---|---|---|
| `public` | The token they asked for, in whatever kind it has (NIGHT unshielded) | The unshielded leg: address and amount. The shielded leg: nothing |
| `shielded` | Every leg of theirs shielded. A want of NIGHT is delivered as its shielded form (SNIGHT) once that token is registered; until then, only pairs whose tokens are both shielded | That a transaction happened; nullifiers and commitments |
| `compliant` | `shielded`, plus a disclosure record of the fill encrypted to a viewing key the user holds and can hand to an auditor | As `shielded` |

`public` is the honest name for what ships today. We do not call it `transparent`: the shielded side of a public fill is still hidden.

## 2. Definition

```ts
type PrivacyLevel = 'public' | 'shielded' | 'compliant';
```

A fill satisfies a level when:

- `public`: no constraint beyond the pair the user named.
- `shielded`: `pair.give.type` and `pair.want.type` are both `SHIELDED`, and the user's offer (for `user_offer`) or the solver's leg as the user balances it (for `solver_offer`) carries no unshielded output to the user and asks the user for no unshielded input. Fees are shielded outputs already (programme rule). The solver's own inputs are not constrained: a solver that wraps NIGHT into SNIGHT in the same transaction reveals its own NIGHT input, not the user's.
- `compliant`: `shielded`, and the client produces the disclosure record of §6 after the fill is final.

The level constrains the user's legs. It says nothing about what the relay sees (pair, size, app, the user's IP) or what a solver sees (its own leg, the user's receiver); the threat model documents those.

## 3. Where it lives

**Request (API v2, `POST /api/v2/rfq`).** An optional body field `privacy`, default `public`; anything else that is not a level is `400` ("privacy must be one of public, shielded, compliant"). The relay checks it against the pair's kinds before anything goes to a solver (`SiRelay.Privacy`):

| `privacy` | Pair kinds | Relay |
|---|---|---|
| `public` | any | accepts |
| `shielded` / `compliant` | both `SHIELDED` | accepts |
| `shielded` / `compliant` | a side `UNSHIELDED` | `400`, `code: "privacy_unavailable"`, with `unshielded` (the sides) and `shieldedPair`: the pair of shielded forms (symbols) when every unshielded side has one, else `null` |

The relay never rewrites the pair. v0.1 had it swap an unshielded side for its shielded form and echo the result; that changes the token the user receives behind the client's back, and a client that checks the attestation against the pair it named (the SDK does) would refuse the answer anyway. The client resolves the pair itself, from `/network` (§5), and asks for what it means.

Under `shielded` and `compliant` the relay also drops `receiver.unshielded` and `source` before the request is screened, logged or recorded: with both tokens shielded nothing is paid to or taken from an unshielded address. The response echoes `privacy` (unsigned).

**Request terms (§5 of the MIP draft).** `privacy` travels in `rfq.request` beside the terms, as an informative field: the draft says so in a paragraph of §5. It is not in `P_quote`, `P_indicative`, `P_ladder` or `P_attestation`; the tags stay `[v1]`. The quote's signed `pair.want.type` and `pair.give.type` are the commitment that matters, and the relay only lets a shielded level carry shielded kinds. A solver that wants to price shielded inventory differently reads the field (`RfqRequestV2.privacy` in the solver SDK); a solver that ignores it is still correct.

**Quote (§6), leg and offer checks (§10).** Unchanged: the relay refuses a quote whose pair is not the request's, and the leg and offer checks already compare kinds (`lean/Model/LegKinds.lean`). The SDK adds the fail-closed checks of §5.

**Fills.** `fills.privacy` and `rfq2_requests.privacy` (null for a cross of resting offers, and for rows from before levels, which were what `public` describes); `privacy` in the `fill.accepted` and final `fill.*` outbox events, so `fill_facts` carries it for the stats page and the gate review; `privacy` in the fill status (`GET /api/v2/fills/:id` and the socket). No fee difference between levels.

**Fill receipt.** When a fill of a request is finalized, the relay signs a receipt of it with its key (`SiRelay.Fills.Receipt`, `si:fill-receipt:v1`, `@fondaco/protocol/receipt`), for every level: the fill, its request, the accepted quote's digest, the pair, the amounts, the fee amounts, the settlement, the solver, the level, the transaction and the time. It is stored on the fill (`fills.receipt`) and served in the finalized status only to the request's client token (`x-si-client-token` on `GET /api/v2/fills/:id`): it states the amounts and the pair, which a shielded level keeps off public view, so whoever merely has the fill id, and the status stream, never get it. A request from before levels is stated as `public`; the receipt names the key that signs it. The quote's signature and the attestation come before anything is accepted; the receipt is the relay's statement that the fill happened on those terms. A cross of resting offers has no request and gets none.

**Token registry (`/network`, `SI_TOKENS`).** An unshielded token may name its shielded form:

```
SI_TOKENS=NIGHT=<raw>:unshielded,SNIGHT=<raw>:shielded,USDM=<raw>:shielded
SI_SHIELDED_FORMS=NIGHT=SNIGHT
```

A form counts only when both tokens are registered, of the kinds they claim. `/network` lists `tokens[].shieldedForm` and `privacyLevels`. SNIGHT is EffectStream's wrapper; registering it is a listing decision (its contract, its trust, its liquidity) and is not part of this spec. Until it is registered, a shielded level for NIGHT answers `privacy_unavailable` and the UI says so. The web swap never takes a shielded form for the token it trades NIGHT against.

**Disclosure records (`compliant`, §6).** `POST /api/v2/fills/:id/disclosure` with `{record}` and the request's client token, and `GET /api/v2/fills/:id/disclosure` for whoever has the fill id; table `fill_disclosures`, audit kind `disclosure.posted`.

## 4. The sentence in the UI

The web swap gets a privacy selector above the amount, defaulting to `public`, with one line of plain text per option that changes with the direction:

| Direction | `public` | `shielded` | `compliant` |
|---|---|---|---|
| Buy NIGHT with USDM | "You receive NIGHT. NIGHT is public on Midnight: the explorer will show your NIGHT address and the amount. The USDM you pay stays hidden." | "You receive SNIGHT, shielded NIGHT. The explorer shows only that a transaction happened." (or, before SNIGHT is listed: "Not available for NIGHT yet. Choose a shielded pair, or receive NIGHT publicly.") | "As shielded, plus a disclosure record your wallet encrypts to a key you keep. Hand the key to an auditor if you need to." |
| Sell NIGHT for USDM | "The NIGHT you sell is public: your NIGHT address and the amount. The USDM you receive stays hidden." | "Sell SNIGHT instead; nothing about the trade is visible." (same availability rule) | as above |
| Shielded pair (USDM ↔ tsSIT, USDM ↔ SNIGHT) | not offered: the pair is shielded; the selector shows `shielded` and `compliant` | "Nothing about this trade is visible on the explorer beyond that a transaction happened." | as above |

Under a shielded level the page also says, whatever the trade: "SNIGHT cannot pay network fees: DUST comes from unshielded NIGHT, so keep some NIGHT unshielded."

The swap page (`apps/web/src/privacy.ts`) shows the selector above the amount, with the sentence for the chosen trade and level; while NIGHT has no shielded form, the shielded levels show the "not available" sentence and ask for no quote. On a test network the page says its stand-in's symbol where the sentences say USDM. The `/explain` page has a section on the three levels, and the page title "Swap USDM and NIGHT. Choose what the chain can see." replaces "privately". The site's build checks that the swap's sentences and the site's (`site/src/data/explain.json`) are still verbatim here.

## 5. The wallet SDK

```ts
const r = await client.swap(wallet, {
  give: 'USDM', want: 'NIGHT', amount: 25_000_000n,
  privacy: 'compliant',                 // default 'public'
  receiver: {},                         // shielded levels: the wallet's shielded address when none is given
  disclosure: { root, label: 'audit/2026' }, // 'compliant' only; label defaults to audit/<year>
});
r.resolved.want;     // 'SNIGHT': the level named NIGHT's shielded form
r.privacy;           // the level asked for and checked
r.status.privacy;    // the relay's record of it
r.disclosure;        // 'compliant', finalized: { record, sealed, label, posted, postError? }
```

- `resolve({give, want, privacy})` gives the pair under the level without asking the relay: each unshielded token replaced by its `shieldedForm` from `/network`, or a `PrivacyUnavailableError` (with `shieldedPair: null`) when one has none. `quote()` resolves first and sends the resolved pair, so the attestation is checked against what was meant; it sends `privacy` only when the caller set one.
- Under a shielded level `quote()` needs `receiver.shielded`, sends no unshielded receiver and no `source`, and turns the relay's own `privacy_unavailable` into a `PrivacyUnavailableError` carrying the relay's `shieldedPair`.
- `execute()` fails closed under a shielded level: the accepted quote's signed kinds must both be `SHIELDED`, a `user_offer`'s terms may give and want only shielded legs, and the app's leg check (`checkLeg`) is handed `privacy` in its `LegExpectation`. A refusal is reported (`failed`) before the wallet is asked anything.
- `checkReceipt(fillId, status)` checks a finalized fill's receipt: signed by the relay key the client holds (the one its quotes were checked against), and stating this client's request, the quote it accepted, that quote's amounts, settlement and solver, the level asked for, and the transaction the status names. It also checks the fee amounts against the ones the quote's signed terms make. `fill()` sends the client token for a fill this client accepted, and `swap()` and `disclose()` read the fill once more with it when the status in hand has no receipt. `swap()` returns it as `receipt`, or `receiptError` when it is missing or does not hold; the fill is final either way, so it is reported, not thrown.
- `disclose(fillId, status, {root, label?, post?})` seals the record of a finalized fill and posts it; `disclosureRecord()` builds it alone; `disclosure(fillId)` fetches a posted one. A failed post still returns the sealed record, to keep. Without a receipt that holds there is no record: `swap()` returns `disclosureError` instead.

The solver SDK needs nothing for correctness. `serveRelay` hands the pricer `request.privacy`; `MakerSolver` quotes a shielded want only from shielded inventory it holds (SNIGHT lots), which is an inventory configuration, not new code.

## 6. The disclosure record (`compliant`)

Ledger-level viewing keys are on the Foundation's roadmap (Q1 2027). Until they ship, `compliant` is an application-level record built by the client, because the client is the only party that knows every fact of the fill and holds a key (`packages/wallet-sdk/src/disclosure.ts`):

```ts
type DisclosureRecord = {
  v: 1; privacy; network; relay; requestId; quoteDigest; fillId; txId;
  pair; symbols; giveAmount; wantAmount; feeDecl; feeAmounts;  // from the attested quote and the final status
  solverId; settlement; receiver; finalizedAt;
  offerId?;                                                     // user_offer
  receipt;                                                      // the relay's signed receipt of the fill
};
```

- **Proof.** The record carries the relay's receipt (§3), and every field the receipt states is copied from it. An auditor checks it with `checkDisclosure(record, relayKey)` against the relay's published key (`relayPublicKey` at `/network`, confirmed out of band): the receipt must be signed by that key and the record must say what it says. What only the user knows (the receiving address, the symbols asked for, an offer id) is the user's word. The transaction id lets the auditor see on the explorer that the transaction exists and when; its shielded amounts stay hidden until ledger viewing keys exist. Neither the solver's signature nor the attestation is needed: the receipt names the quote by digest and is the only statement made after the fill.

- **Keys.** A root of 32 bytes the app keeps for the user. v0.1 had the wallet derive it (`m/si/viewing`); the dApp connector API derives no keys for apps, so the app holds it: the web swap makes one per browser on the first compliant swap and keeps it in local storage (`newDisclosureRoot()` for other apps). Each label has a period key: HKDF-SHA-256 over the root, salt `si:disclosure:v1`, the label as info. A label is lower case letters, digits and `/ _ -` (`audit/2026`, `tax/2026-q4`); a period key opens the records sealed under its label and no other, so rotating the label each period keeps later fills closed to an old key. `disclosureKey(root, label)` is what the user hands an auditor.
- **Sealing.** AES-256-GCM through WebCrypto (browsers and Node 22; v0.1's XChaCha20-Poly1305 would need a library), a random 96-bit nonce, and as associated data the tag, the label and the fill id: a record cannot pass for another fill's or another period's. The sealed form is `si-disclosure-v1.<label>.<nonce ‖ ciphertext>`, both parts base64url: the label is in the clear so an auditor knows which key to use.
- **Storage.** The SDK returns the sealed record and, unless told not to, posts it to the relay at `POST /api/v2/fills/:id/disclosure` (`{record}`, at most 4096 bytes of `[A-Za-z0-9._-]`), only for a fill whose request was `compliant` and only once it is `finalized`, with the request's client token; that token may replace it, nobody else can. The relay cannot read it; it serves it at `GET /api/v2/fills/:id/disclosure` to whoever has the fill id. An auditor with a period key and a list of fill ids reads the period (`openDisclosure`).
- **Audit chain.** A posted record is a `disclosure.posted` audit row (fill id, byte length, SHA-256); the record is not logged.
- **Later.** When ledger viewing keys and `discloseTo` exist, `compliant` adds them to the user's offer and the record becomes the index to on-chain disclosure rather than the disclosure itself. The field and the sentence do not change.

## 7. Tests and vectors

- Vectors: `schemas/test-vectors/privacy-levels.json`, each case a level and a pair with what the relay answers and what the SDK resolves; both sides run them.
- Relay (`apps/relay/test/si_relay/privacy_test.exs`): the vectors through `SiRelay.Privacy` and over HTTP (status, code, `shieldedPair`, the attested pair unchanged); `SI_SHIELDED_FORMS` and `/network`; the swap page's pair; a shielded request's frame, its dropped addresses, and the level on the fill, its status and its outbox event; the disclosure endpoints (token, overwrite, compliant and finalized only, size and form, the audit rows).
- Receipt: `schemas/test-vectors/fill-receipt.json` (`generate-fill-receipt.mjs`), the payload and signature with each field changed in turn, checked by `packages/protocol/test/receipt.test.ts` and `apps/relay/test/si_relay/fill_receipt_test.exs`, which also builds a receipt from a fill's request and quote.
- Wallet SDK (`packages/wallet-sdk/test/privacy.test.ts`): the vectors through `resolve` with nothing sent; the shielded request body; the relay's refusal; the fail-closed checks for a give and a want of the wrong kind and the level in the leg check; the record sealed and opened, refused under another label, another root, another fill, altered or relabelled; a compliant swap that seals, posts and reads its record back and checks it against the relay key; the receipt refused when it states another amount, level, quote or transaction, is signed by another key, does not verify or is missing, and no record made then; the auditor's check refusing a record whose fields are not the receipt's.
- End to end (`scripts/privacy-e2e.mjs`, through the wallet SDK with real wallets): on the devnet, a `shielded` tUSD → USDM swap by the solver's leg and by the user's offer, and a `compliant` USDM → tUSD buy crossed by the matcher, whose record is fetched back, opened with the period key (and not with the next period's) and checked against the relay's key. Each fill is final, its receipt holds and stays out of the public status, and its transaction's public view has no unshielded input or output. On Preprod, `privacy_unavailable` for NIGHT both ways at both levels, from the SDK (nothing sent) and from the relay. 37 of 37 checks passed on 28 November 2026. The devnet run needs a maker on the shielded pair (`PAIR=tUSD/USDM SIDES=sell PRICE=1 SELL_SETTLEMENT=solver_offer`); the script's header has the command.
- Still to run: on Preprod, a `shielded` fill once two shielded tokens trade there (tsSIT is its only one).

## 8. Rollout

1. Done: the field and its check in the relay; `/network` `shieldedForm` and `privacyLevels`; SDK resolution and the fail-closed checks; the selector and the sentences in the swap; the level on requests, fills, events and status; `compliant` with the client's record and the relay's endpoints; the informative paragraph in §5 of the MIP draft.
2. To deploy: migration `20261128000000_privacy_levels`; relay, solvers and clients may move in any order (the field is optional both ways, and an older relay reads every request as `public`).
3. When SNIGHT is listed: `SI_SHIELDED_FORMS=NIGHT=SNIGHT`, the maker holds SNIGHT lots, and the swap's "not available yet" sentence goes by itself.
4. When ledger viewing keys ship: `compliant` adds `discloseTo`; no envelope change.

**Offers carry a TTL.** A shielded-only offer (both tokens shielded) has no unshielded part, so a plain Midnight transaction for it has no intent and no TTL, and the relay refuses an offer without one: whoever held it could complete it at any later time. The user's offer and the solver's leg therefore carry an intent for the TTL alone (`buildUserOffer` in `@fondaco/ledger-kit`; well formed with real and with erased proofs). A wallet's own `makeIntent` must do the same for a shielded pair, or its users' shielded `user_offer` swaps are refused.

## 9. Open questions

- Listing SNIGHT: EffectStream's contract and its trust assumptions. A user who receives SNIGHT cannot pay DUST with it (DUST needs unshielded NIGHT); the swap says so under the shielded levels.
- `shielded` sells: a user holding NIGHT unshielded cannot sell it shielded; under a shielded level the swap sells SNIGHT, from shielded balance.
- Ladders under a shielded level: a ladder quote is indicative and unsigned, but carries the request's kinds, so it is allowed.
- The disclosure root lives in one browser's storage; a wallet that can derive a key for an app (or ledger viewing keys) would replace it. Until then, losing that storage loses the means to make later period keys; the records already sealed stay readable with the keys already handed over.
- Naming in the MIP: `privacy` stays informative unless solvers ever need to sign over it.
