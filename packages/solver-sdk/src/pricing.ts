import type { FeeDecl } from '@fondaco/protocol';

// Integer pricing for the NIGHT/USDM pair (no floats on value paths). `mid` is USDM per
// NIGHT as a ratio (both 6 decimals, so base units convert directly).

export interface Mid {
  num: bigint;
  den: bigint;
}

const fees = (base: bigint, d: Pick<FeeDecl, 'protocolBps' | 'appBps'>) => (base * BigInt(d.protocolBps)) / 10_000n + (base * BigInt(d.appBps)) / 10_000n;

/**
 * Buy side: the user gives `usdmIn` (fees included, taken from it); NIGHT out at the mid
 * less `spreadBps`, rounded down.
 */
export function buyNight(usdmIn: bigint, decl: Pick<FeeDecl, 'protocolBps' | 'appBps'>, mid: Mid, spreadBps: number): bigint {
  const net = usdmIn - fees(usdmIn, decl);
  return (((net * mid.den) / mid.num) * BigInt(10_000 - spreadBps)) / 10_000n;
}

/**
 * Sell side: the user gives `nightIn`; we pay USDM out and the fees on top of it, so the
 * user receives `gross / (1 + fee bps)` where `gross` is the mid less `discountBps`.
 */
export function sellNight(nightIn: bigint, decl: Pick<FeeDecl, 'protocolBps' | 'appBps'>, mid: Mid, discountBps: number): bigint {
  const gross = (((nightIn * mid.num) / mid.den) * BigInt(10_000 - discountBps)) / 10_000n;
  return (gross * 10_000n) / BigInt(10_000 + decl.protocolBps + decl.appBps);
}

/** Wider spread as available inventory falls below its target, up to `maxBps`. */
export function skewBps(available: bigint, target: bigint, maxBps: number): number {
  if (target <= 0n || available >= target) return 0;
  return Number((BigInt(maxBps) * (target - available)) / target);
}

export const usdmValue = (night: bigint, mid: Mid): bigint => (night * mid.num) / mid.den;
