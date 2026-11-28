// What the quickstart imports: the wallet SDK, and two amount helpers (browser-safe, so
// the page and the script share them). In your app: `import { … } from '@fondaco/wallet-sdk'`.
export * from '@fondaco/wallet-sdk';

/** Base units to a decimal string: 25000000n, 6 → "25". */
export function formatUnits(v, decimals) {
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(decimals + 1, '0');
  const frac = s.slice(-decimals).replace(/0+$/, '');
  return `${neg ? '-' : ''}${s.slice(0, -decimals)}${frac ? `.${frac}` : ''}`;
}

/** A decimal string to base units: "25", 6 → 25000000n. */
export function parseUnits(s, decimals) {
  const m = /^([0-9]+)(?:\.([0-9]*))?$/.exec(String(s).trim());
  if (!m || (m[2] ?? '').length > decimals) throw new Error(`not an amount with at most ${decimals} decimals: ${s}`);
  return BigInt(m[1] + (m[2] ?? '').padEnd(decimals, '0'));
}
