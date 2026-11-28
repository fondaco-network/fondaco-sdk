// BIP-350 bech32m without the 90-character limit. Offer files carry whole
// transactions (tens of kilobytes), so the length limit of BIP-173 cannot apply;
// Midnight's own address format lifts it the same way.

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const BECH32M_CONST = 0x2bc830a3;
const GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3] as const;

const CHARSET_REV: Record<string, number> = Object.fromEntries([...CHARSET].map((c, i) => [c, i]));

function polymod(values: Iterable<number>): number {
  let chk = 1;
  for (const v of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ v;
    for (let i = 0; i < 5; i++) {
      if ((top >>> i) & 1) chk ^= GENERATORS[i]!;
    }
  }
  return chk >>> 0;
}

// BIP-173/350: HRP characters are US-ASCII 33..126.
function checkHrp(hrp: string): void {
  if (hrp.length === 0) throw new Error('bech32m: empty hrp');
  for (let i = 0; i < hrp.length; i++) {
    const c = hrp.charCodeAt(i);
    if (c < 33 || c > 126) throw new Error('bech32m: hrp character out of range');
  }
}

function hrpExpand(hrp: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) >> 5);
  out.push(0);
  for (let i = 0; i < hrp.length; i++) out.push(hrp.charCodeAt(i) & 31);
  return out;
}

function convertBits(data: ArrayLike<number>, from: number, to: number, pad: boolean): number[] {
  let acc = 0;
  let bits = 0;
  const out: number[] = [];
  const maxv = (1 << to) - 1;
  for (let i = 0; i < data.length; i++) {
    const value = data[i]!;
    if (value < 0 || value >> from !== 0) throw new Error('bech32m: invalid value for bit conversion');
    acc = (acc << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((acc >> bits) & maxv);
    }
    acc &= (1 << bits) - 1;
  }
  if (pad) {
    if (bits > 0) out.push((acc << (to - bits)) & maxv);
  } else if (bits >= from || ((acc << (to - bits)) & maxv) !== 0) {
    throw new Error('bech32m: invalid padding');
  }
  return out;
}

export function bech32mEncode(hrp: string, bytes: Uint8Array): string {
  if (hrp !== hrp.toLowerCase()) throw new Error('bech32m: hrp must be lowercase');
  checkHrp(hrp);
  const data = convertBits(bytes, 8, 5, true);
  const mod = polymod([...hrpExpand(hrp), ...data, 0, 0, 0, 0, 0, 0]) ^ BECH32M_CONST;
  let out = hrp + '1';
  for (const d of data) out += CHARSET[d];
  for (let i = 0; i < 6; i++) out += CHARSET[(mod >>> (5 * (5 - i))) & 31];
  return out;
}

export function bech32mDecode(str: string): { hrp: string; bytes: Uint8Array } {
  if (str !== str.toLowerCase() && str !== str.toUpperCase()) throw new Error('bech32m: mixed case');
  const s = str.toLowerCase();
  const sep = s.lastIndexOf('1');
  if (sep < 1 || sep + 7 > s.length) throw new Error('bech32m: missing separator or checksum');
  const hrp = s.slice(0, sep);
  checkHrp(hrp);
  const data: number[] = [];
  for (const c of s.slice(sep + 1)) {
    const v = CHARSET_REV[c];
    if (v === undefined) throw new Error(`bech32m: invalid character '${c}'`);
    data.push(v);
  }
  if (polymod([...hrpExpand(hrp), ...data]) !== BECH32M_CONST) throw new Error('bech32m: bad checksum');
  return { hrp, bytes: Uint8Array.from(convertBits(data.slice(0, -6), 5, 8, false)) };
}
