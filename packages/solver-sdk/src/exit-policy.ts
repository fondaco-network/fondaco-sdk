import { usdmValue, type Mid } from './pricing.js';

// The sell side's exit policy: how much NIGHT a solver buys back from
// users (NIGHT → USDM), at what discount, within which bands. Midnight-native NIGHT
// cannot leave the chain, so every NIGHT bought here is inventory until it is sold to
// a NIGHT buyer, converted through the Foundation facility (variant F) or hedged.
//
// Variant L (no facility): a transparent bid ladder with published depth and discount,
// a daily exit budget, inventory bands, a partial perp-hedge
// recommendation with a margin buffer. Variant F (facility): exits priced at the
// facility's carry within its cap. The chosen variant and its numbers are published
// (`policy.publish`); nothing here trades on a CEX: hedge sizes are recommendations.

export interface BidRung {
  /** Largest sale (NIGHT, base units) this rung covers. */
  upToNight: bigint;
  discountBps: number;
}

export interface ExitPolicyConfig {
  variant: 'L' | 'F';
  bidLadder: BidRung[];
  /** Above this share of inventory value in Midnight-side NIGHT, the discount widens. */
  targetNightShareBps: number;
  /** Extra discount per full 10 points of share above the target. */
  widenBpsPer10Pct: number;
  /** Midnight-side NIGHT at which NIGHT → USDM closes. */
  capNight: bigint;
  /** USDM float floor, in days of average daily exit. */
  usdmFloorDays: number;
  /** Extra discount while the float is below its floor. */
  tightenBps: number;
  /** USDM paid out for NIGHT per UTC day at most. */
  dailyExitBudgetUsdm: bigint;
  hedge: { ratioBps: number; marginBufferX: number };
  /** Variant F: the facility's cap and carry cost. */
  facility?: { capNight: bigint; carryBps: number };
}

export interface PolicySignal {
  signal: string;
  threshold: string;
  value: string;
  action: string;
  active: boolean;
}

export interface PolicyState {
  variant: 'L' | 'F';
  open: boolean;
  reason?: string;
  nightShareBps: number;
  extraDiscountBps: number;
  budgetLeftUsdm: bigint;
  signals: PolicySignal[];
  hedgeRecommendationUsdm: bigint;
}

export const DEVNET_EXIT_POLICY: ExitPolicyConfig = {
  variant: 'L',
  bidLadder: [
    { upToNight: 1_000_000_000n, discountBps: 30 },
    { upToNight: 5_000_000_000n, discountBps: 50 },
    { upToNight: 20_000_000_000n, discountBps: 90 },
  ],
  targetNightShareBps: 6_000,
  widenBpsPer10Pct: 20,
  capNight: 2_000_000_000_000n,
  usdmFloorDays: 3,
  tightenBps: 25,
  dailyExitBudgetUsdm: 2_000_000_000n,
  hedge: { ratioBps: 5_000, marginBufferX: 3 },
};

export class ExitPolicy {
  private day = utcDay(Date.now());
  private exitedToday = 0n;
  /** USDM paid out per past day (most recent last), for the float floor. */
  private history: bigint[] = [];

  constructor(readonly cfg: ExitPolicyConfig) {}

  /** A NIGHT → USDM fill settled: count it against today's budget. */
  record(usdmOut: bigint, at = Date.now()): void {
    this.roll(at);
    this.exitedToday += usdmOut;
  }

  private roll(at: number): void {
    const d = utcDay(at);
    if (d === this.day) return;
    this.history.push(this.exitedToday);
    if (this.history.length > 7) this.history.shift();
    this.exitedToday = 0n;
    this.day = d;
  }

  evaluate(inv: { night: bigint; usdm: bigint }, mid: Mid, at = Date.now()): PolicyState {
    this.roll(at);
    const c = this.cfg;
    const nightValue = usdmValue(inv.night, mid);
    const total = nightValue + inv.usdm;
    const share = total > 0n ? Number((nightValue * 10_000n) / total) : 0;
    const avgExit = this.history.length ? this.history.reduce((s, v) => s + v, 0n) / BigInt(this.history.length) : c.dailyExitBudgetUsdm / 2n;
    const floor = avgExit * BigInt(c.usdmFloorDays);
    const atCap = inv.night >= (c.variant === 'F' && c.facility ? c.capNight + c.facility.capNight : c.capNight);
    const aboveTarget = share > c.targetNightShareBps;
    const belowFloor = inv.usdm < floor;
    const budgetLeft = c.dailyExitBudgetUsdm > this.exitedToday ? c.dailyExitBudgetUsdm - this.exitedToday : 0n;
    const extra = (aboveTarget ? Math.floor((share - c.targetNightShareBps) / 1_000 + 1) * c.widenBpsPer10Pct : 0) + (belowFloor ? c.tightenBps : 0);
    const excess = aboveTarget ? nightValue - (total * BigInt(c.targetNightShareBps)) / 10_000n : 0n;
    const signals: PolicySignal[] = [
      { signal: 'midnight_night_share', threshold: `> ${c.targetNightShareBps / 100}% of inventory value`, value: `${share / 100}%`, action: 'widen exit discount; divert surplus to DUST-capacity sales; add perp hedge', active: aboveTarget },
      { signal: 'midnight_night_at_cap', threshold: `${c.capNight} NIGHT`, value: inv.night.toString(), action: 'close NIGHT → USDM', active: atCap },
      { signal: 'usdm_float_below_floor', threshold: `< ${c.usdmFloorDays} days of net exit (${floor})`, value: inv.usdm.toString(), action: 'bridge USDM in via VIA; tighten NIGHT buys', active: belowFloor },
      { signal: 'daily_exit_budget', threshold: c.dailyExitBudgetUsdm.toString(), value: this.exitedToday.toString(), action: 'stop exits for the day', active: budgetLeft === 0n },
    ];
    const open = !atCap && budgetLeft > 0n;
    return {
      variant: c.variant,
      open,
      reason: atCap ? 'NIGHT inventory at cap' : budgetLeft === 0n ? 'daily exit budget used' : undefined,
      nightShareBps: share,
      extraDiscountBps: extra,
      budgetLeftUsdm: budgetLeft,
      signals,
      hedgeRecommendationUsdm: (excess * BigInt(c.hedge.ratioBps)) / 10_000n,
    };
  }

  /**
   * Discount for selling `night` now, or null (closed, beyond the ladder's depth, or
   * the payout would exceed today's budget). `usdmOut` is the payout at mid.
   */
  discountBps(night: bigint, usdmOut: bigint, st: PolicyState): number | null {
    if (!st.open || usdmOut > st.budgetLeftUsdm) return null;
    if (this.cfg.variant === 'F' && this.cfg.facility) return this.cfg.facility.carryBps + st.extraDiscountBps;
    const rung = this.cfg.bidLadder.find((r) => night <= r.upToNight);
    return rung ? rung.discountBps + st.extraDiscountBps : null;
  }

  /** What `policy.publish` sends: the terms, the live bands, the hedge recommendation. */
  publication(st: PolicyState): Record<string, unknown> {
    const c = this.cfg;
    return {
      variant: c.variant,
      terms: {
        bidLadder: c.bidLadder.map((r) => ({ upToNight: r.upToNight.toString(), discountBps: r.discountBps })),
        targetNightShareBps: c.targetNightShareBps,
        widenBpsPer10Pct: c.widenBpsPer10Pct,
        capNight: c.capNight.toString(),
        usdmFloorDays: c.usdmFloorDays,
        tightenBps: c.tightenBps,
        dailyExitBudgetUsdm: c.dailyExitBudgetUsdm.toString(),
        hedge: c.hedge,
        facility: c.facility && { capNight: c.facility.capNight.toString(), carryBps: c.facility.carryBps },
        exits: ['NIGHT → USDM'],
        notOffered: ['NIGHT → cNIGHT (needs the Cardano reserve; not built)'],
      },
      state: {
        open: st.open,
        reason: st.reason,
        nightShareBps: st.nightShareBps,
        extraDiscountBps: st.extraDiscountBps,
        budgetLeftUsdm: st.budgetLeftUsdm.toString(),
        hedgeRecommendationUsdm: st.hedgeRecommendationUsdm.toString(),
        signals: st.signals,
      },
      at: Date.now(),
    };
  }
}

const utcDay = (ms: number) => Math.floor(ms / 86_400_000);
