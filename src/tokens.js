// Mint registry. Owners/decimals were read from getAccountInfo on 2026-11-26.
// USDG and PYUSD are Token-2022 mints that carry a transferFeeConfig extension,
// which is why reconciliation is done on what the recipient actually received,
// never on the amount written in the transfer instruction.
export const SOL = { symbol: 'SOL', mint: null, decimals: 9 };

export const TOKENS = {
  'mainnet-beta': {
    SOL,
    USDC: { symbol: 'USDC', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6 },
    USDG: { symbol: 'USDG', mint: '2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH', decimals: 6 },
    PYUSD: { symbol: 'PYUSD', mint: '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', decimals: 6 },
  },
  devnet: {
    SOL,
    USDC: { symbol: 'USDC', mint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', decimals: 6 },
  },
};

export const RPC = {
  'mainnet-beta': 'https://api.mainnet-beta.solana.com',
  devnet: 'https://api.devnet.solana.com',
};

const PROGRAMS = {
  TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: 'spl-token',
  TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: 'token-2022',
};

/** Decimals, token program and transfer-fee settings of any mint, read from chain. */
export async function mintInfo(rpc, mint) {
  const res = await rpc('getAccountInfo', [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
  const v = res?.value;
  const info = v?.data?.parsed?.info;
  if (!v || v.data?.parsed?.type !== 'mint' || !PROGRAMS[v.owner]) throw new Error(`${mint} is not a token mint on this cluster`);
  const ext = (info.extensions ?? []).find((e) => e.extension === 'transferFeeConfig');
  return { mint, decimals: info.decimals, program: PROGRAMS[v.owner], transferFee: ext?.state ?? null };
}

export function resolveToken(cluster, symbol) {
  const t = TOKENS[cluster]?.[symbol.toUpperCase()];
  if (!t) {
    const known = Object.keys(TOKENS[cluster] ?? {}).join(', ');
    throw new Error(`unknown token ${symbol} on ${cluster} (known: ${known})`);
  }
  return t;
}

/** "12.5" + 6 decimals -> 12500000n. Rejects more precision than the mint has. */
export function toBaseUnits(amount, decimals) {
  const s = String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`invalid amount: ${amount}`);
  const [whole, frac = ''] = s.split('.');
  if (frac.length > decimals) throw new Error(`amount ${s} has more than ${decimals} decimals`);
  return BigInt(whole + frac.padEnd(decimals, '0'));
}

export function fromBaseUnits(units, decimals) {
  const neg = units < 0n;
  const abs = (neg ? -units : units).toString().padStart(decimals + 1, '0');
  const whole = abs.slice(0, abs.length - decimals);
  const frac = abs.slice(abs.length - decimals).replace(/0+$/, '');
  return (neg ? '-' : '') + whole + (frac ? '.' + frac : '');
}
