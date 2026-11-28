# Exit policy: NIGHT → USDM (sell side)

Published policy of the operator's solver `maker-1`. The live version,
with its current bands, is at `GET /api/v2/exit-policy`. The solver publishes it at start
and every minute (`policy.publish`); each version is stored and audited.

## Variant

The variant is **L (no Foundation facility)**. The Foundation NIGHT/cNIGHT facility
conversation has no answer yet. Variant F is implemented: the facility cap and carry cost
replace the bid ladder. It can be switched on once the facility exists; the two variants
are mutually exclusive by policy.

## Terms (devnet values; mainnet values are set at launch)

| Term | Value |
|---|---|
| Bid ladder: discount below the reference mid, by sale size | ≤ 1,000 NIGHT: 30 bps; ≤ 5,000 NIGHT: 50 bps; ≤ 20,000 NIGHT: 90 bps; above that, no bid |
| Fees | Protocol (4 bps) and app fee on the USDM paid out, paid by us on top of what the user receives |
| Daily exit budget | 2,000 USDM paid out per UTC day |
| Largest single exit | 250 USDM (our quote cap) |

## Bands

| Signal | Threshold | Action |
|---|---|---|
| Midnight-side NIGHT above target | > 60% of inventory value | The discount widens by 20 bps per started 10 points above target. We also recommend diverting the surplus to DUST-capacity sales and hedging part of it on a perp. |
| Midnight-side NIGHT at cap | 2,000,000 NIGHT | NIGHT → USDM closes (requests get no quote) |
| USDM float below floor | < 3 days of average daily exit | The discount widens by 25 bps and an alert says to bridge USDM in via VIA |
| Daily exit budget used | 2,000 USDM | Exits stop until 00:00 UTC |
| Hedge | Above the NIGHT target | Recommended perp hedge: 50% of the excess NIGHT value, with a margin buffer sized for a 3× move. This is a recommendation only: nothing trades on a CEX from this code. |

## What is not offered

NIGHT → cNIGHT (a same-asset exit to Cardano) needs the Cardano reserve and the HTLC
legs, which are not built; it is listed as not offered in the publication.

## Where it lives in the code

- `packages/solver-sdk/src/exit-policy.ts` (`ExitPolicy`, `DEVNET_EXIT_POLICY`).
- Its pricing use is in `apps/solver/src/main.ts`, `makePricer`:
  1. The solver evaluates the bands against its inventory (Midnight-side NIGHT, USDM
     float) and the relay's reference mid.
  2. The ladder rung for the sale size, plus any extra discount, gives the bid.
  3. The quote is declined when the policy is closed, the size is past the ladder, the
     payout exceeds the day's budget, or the USDM float cannot cover the payout and fees.
  4. Settled exits count against the daily budget.
