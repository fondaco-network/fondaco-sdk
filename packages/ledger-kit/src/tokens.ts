import { createHash } from 'node:crypto';
import { L } from './ledger.js';

// The test tokens tUSD and tNGT are shielded tokens minted by the test-token contract
// (contracts/test-token) under domain separators "tUSD" and "tNGT". Their raw type is
// rawTokenType(domainSep, contractAddress), so the devnet derives a fixed contract
// address and gets token types of exactly the same shape.

export interface TokenInfo {
  symbol: string;
  decimals: number;
  raw: string;
  /** Shielded unless stated; NIGHT is the unshielded native token. */
  kind?: 'shielded' | 'unshielded';
}

/**
 * `SI_TOKENS` as the relay, the chain view and the solvers read it: `SYMBOL=<raw hex>[:kind],…`,
 * shielded unless `:unshielded`; 6 decimals unless `<SYMBOL>_DECIMALS` says otherwise.
 */
export function parseSiTokens(spec: string, env: Record<string, string | undefined> = {}): TokenInfo[] {
  return spec
    .split(',')
    .filter(Boolean)
    .map((entry) => {
      const m = /^([A-Za-z][A-Za-z0-9]{0,15})=([0-9a-f]{64})(?::(shielded|unshielded))?$/.exec(entry.trim());
      if (!m) throw new Error(`SI_TOKENS entry "${entry}" is not SYMBOL=<64 hex>[:shielded|:unshielded]`);
      const decimals = Number(env[`${m[1]!.toUpperCase()}_DECIMALS`] ?? 6);
      return { symbol: m[1]!, raw: m[2]!, kind: (m[3] ?? 'shielded') as 'shielded' | 'unshielded', decimals };
    });
}

export function domainSeparator(tag: string): Uint8Array {
  const out = new Uint8Array(32);
  out.set(new TextEncoder().encode(tag));
  return out;
}

export function devnetContractAddress(label = 'si:test-token:devnet'): string {
  return L.decodeContractAddress(new Uint8Array(createHash('sha256').update(label).digest()));
}

export function testTokens(contractAddress = devnetContractAddress()): Record<'tUSD' | 'tNGT', TokenInfo> {
  return {
    tUSD: { symbol: 'tUSD', decimals: 6, raw: L.rawTokenType(domainSeparator('tUSD'), contractAddress) },
    tNGT: { symbol: 'tNGT', decimals: 6, raw: L.rawTokenType(domainSeparator('tNGT'), contractAddress) },
  };
}

/**
 * The swap pair on the devnet: USDM is a shielded token minted like the test tokens
 * (on mainnet it is the USDM contract's type, from SI_TOKENS); NIGHT is the native
 * unshielded token. Both have 6 decimals (1 NIGHT = 10^6 STAR).
 */
export function swapTokens(contractAddress = devnetContractAddress()): Record<'USDM' | 'NIGHT', TokenInfo> {
  return {
    USDM: { symbol: 'USDM', decimals: 6, raw: L.rawTokenType(domainSeparator('USDM'), contractAddress), kind: 'shielded' },
    NIGHT: { symbol: 'NIGHT', decimals: 6, raw: L.nativeToken().raw, kind: 'unshielded' },
  };
}

export class TokenBook {
  private bySymbol = new Map<string, TokenInfo>();
  private byRaw = new Map<string, TokenInfo>();

  constructor(tokens: Iterable<TokenInfo>) {
    for (const t of tokens) {
      this.bySymbol.set(t.symbol, t);
      this.byRaw.set(t.raw, t);
    }
  }

  get(symbolOrRaw: string): TokenInfo {
    const t = this.bySymbol.get(symbolOrRaw) ?? this.byRaw.get(symbolOrRaw);
    if (!t) throw new Error(`unknown token ${symbolOrRaw}`);
    return t;
  }

  symbol(raw: string): string {
    return this.byRaw.get(raw)?.symbol ?? raw.slice(0, 8);
  }

  all(): TokenInfo[] {
    return [...this.bySymbol.values()];
  }
}
