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
