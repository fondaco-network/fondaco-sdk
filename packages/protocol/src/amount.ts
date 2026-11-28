// Decimal <-> base-unit conversion. bigint only: no `number` on value paths.

export function parseUnits(value: string, decimals: number): bigint {
  const m = /^([0-9]+)(?:\.([0-9]*))?$/.exec(value.trim());
  if (!m) throw new Error(`not a decimal amount: ${value}`);
  const frac = m[2] ?? '';
  if (frac.length > decimals) throw new Error(`${value} has more than ${decimals} decimals`);
  return BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
}

export function formatUnits(value: bigint, decimals: number): string {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const frac = (abs % base).toString().padStart(decimals, '0');
  return `${neg ? '-' : ''}${whole}${decimals > 0 ? '.' + frac : ''}`;
}

/** Record<string, bigint> -> Record<string, string> for the wire. */
export function legsToWire(legs: Map<string, bigint> | Record<string, bigint>): Record<string, string> {
  const entries = legs instanceof Map ? [...legs.entries()] : Object.entries(legs);
  return Object.fromEntries(entries.map(([k, v]) => [k, v.toString()]));
}

/** Signed base-unit integers only: `BigInt` alone would take "", " 5 " and "0x10". */
export function legsFromWire(legs: Record<string, string>): Map<string, bigint> {
  return new Map(
    Object.entries(legs).map(([k, v]) => {
      if (typeof v !== 'string' || !/^-?[0-9]+$/.test(v)) throw new Error(`leg ${k}: not a base-unit integer: ${String(v)}`);
      return [k, BigInt(v)];
    }),
  );
}

export function legsEqual(a: Map<string, bigint>, b: Map<string, bigint>): boolean {
  const nz = (m: Map<string, bigint>) => [...m].filter(([, v]) => v !== 0n);
  const an = nz(a);
  const bn = nz(b);
  return an.length === bn.length && an.every(([k, v]) => b.get(k) === v);
}
