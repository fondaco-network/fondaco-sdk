# Solver programme rules (Relay 1.0)

Draft for publication before the first external solver joins. The
numbers are configuration (`config :si_relay, :programme`, `fee_config`). The relay serves
the values in force at `GET /api/v2/programme/rules`, and every change writes an audit row.

## Joining

| Step | What happens | Where it is enforced |
|---|---|---|
| KYB | The operating entity is recorded: legal name, jurisdiction, registration number, evidence references. Its legal name is screened against the sanctions list. Approval requires a clear result. | `Programme.upsert_entity/2` and `screen_entity/2`; audit kinds `kyb.record` and `kyb.screening` |
| Registration | The solver gets an id, a kind (`rfq`, `ladder` or `matcher`), one or more secp256k1 signing keys bound to the entity, and a bearer token (stored only as its hash). It starts in **dry run**. | `POST /api/v2/admin/solvers`; audit kind `solver.registered` |
| Bond | USDM deposited to the published escrow is recorded as a ledger entry against the solver. | `POST /api/v2/admin/solvers/:id/bond`; table `bond_entries` |
| Dry run | The solver receives live request flow. Its quotes are signature-checked and recorded, never shown to users, and never win. The relay notes when a dry-run quote would have won (`would_win`). | `SiRelay.Routing.Request` (`dryRun: true` on each request) |
| Admission | The gate checks KYB approved, bond ≥ minimum, dry run ≥ 48 h, ≥ 50 dry-run quotes with p95 response ≤ 300 ms, and no bad signatures. Ladder solvers and the matcher are checked on duration and signatures only. | `GET /api/v2/admin/solvers/:id/gate`, then `POST …/admit`; audit kind `solver.admitted` |

On the devnet the stack shortens the dry run to 20 s and 5 quotes (`DRY_RUN_MIN_MS`,
`DRY_RUN_MIN_QUOTES`). The mainnet defaults are the numbers above.

## Rules

| Rule | Value | Notes |
|---|---|---|
| Identity | KYB of the operating entity; signing keys bound to it, unique across solvers | A key can be revoked; quotes signed by a revoked key are refused. A solver's keys are published at `/api/v2/solvers/:id` |
| Bond | Minimum 10,000 USDM | Staked NIGHT accepted once staking exists |
| Limits | Largest single quote: 50% of the bond. Open, accepted-but-unsettled notional: 100% of the bond. | A request above a solver's quote limit is not sent to it. The open-notional check is re-done inside the reservation transaction. |
| Quote binding | A firm quote binds until its `expiresAt`, which must be at least the request's `minDeadlineMs` (60 s by default) after issue | The signature covers the network, the relay, the request, the size, both tokens with their kinds, the settlement, the fee declaration and the app (the [MIP draft](mip-draft-rfq-envelope.md), §6) |
| Fee declaration | Each quote declares `{token, protocolBps, appBps}`. It must equal the request's fees, or the quote is refused. | Fees are paid in a shielded token of the pair (USDM when the pair has it), as shielded outputs with disclosed openings; a pair with no shielded token carries no fees |
| Fade | An accepted quote that is not delivered: no leg before the make timeout, a leg that fails verification, a job not claimed or not submitted before its deadline, or a failed job attributable to the solver | Penalty: 50 bps of the notional, minimum 5 USDM, capped at 500 USDM, debited from the bond |
| Fee breach | A submitted transaction that does not carry the declared fee outputs, or does not contain the user's offer | Penalty at the cap, plus immediate suspension |
| Suspension | Fulfilment (completed ÷ (completed + fades + breaches)) below 95% over 7 days, with at least 20 outcomes | Reinstatement is an operator decision, recorded in the audit trail |
| Appeals | Any penalty can be appealed. A `reversed` decision credits the amount back to the bond; `upheld` keeps it. | `POST /api/v2/admin/penalties/:id/appeal` and `…/decide`; audit kinds `penalty.*` |
| Ladders | Indicative only. A ladder solver that misses a job is recorded (`ladder_miss`) but not penalised. | Ladders are signed, bound to this relay and network (the MIP draft, §7), and replaced by sequence number; a quote derived from one is marked indicative |
| Quote budget | 600 quote frames per second per solver; one quote per solver per request (duplicates refused) | Quote-stuffing defence; message budget 2,000 frames/s per connection |
| Kill switch | The operator can pause any solver: no requests, no ladder quotes, no accepts | `POST /api/v2/admin/kill-switch {solverId, paused}` |

## Reputation

The public record at `GET /api/v2/solvers` and `/api/v2/solvers/:id` comes from the
append-only `solver_events` ledger. The operator's own solver and matcher appear on the same
page, marked as the operator's. Over 30 days it shows:
- quotes and dry-run quotes;
- requests won, quotes accepted, fills completed;
- fades, breaches and ladder misses;
- 7-day fulfilment;
- median and p95 response time, and median time to fill;
- settled volume in USDM;
- 7-day uptime (from connection sessions);
- seniority since admission;
- the current bond and the most recent penalties with their status.

Ties between equal net outputs go first to the matcher (crossing users needs no inventory),
then to the higher reputation score (7-day completions less fades and breaches), then to
the earlier quote.

## The operator's own solver

`maker-1` and the matcher run on the public SDK with their own keys and tokens and their
own processes, under the same rules. The relay gives them no data a third party could not
have. The reference price is the relay's public feed (`/api/v2/network`). The matcher is
exempt from the bond, because it never quotes on its own inventory; its fades are still
recorded. Our solver sunsets once at least 3 external solvers fill 60% of volume for 2
months.

## Services

Joining is free. Paid tiers, none of which is built yet: hosted GPU proving, priority relay
access, inventory and DUST tooling, data feeds.
