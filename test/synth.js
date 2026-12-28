// Synthetic, built by hand: one jsonParsed transaction with USDC transfers between the given owners.
export function synthTx(signed, moves) {
  const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
  const owners = [...new Set(moves.flatMap(([from, to]) => [from, to]))];
  const keys = [...signed, ...owners.map((o) => `${o}-usdc`)];
  const bal = Object.fromEntries(owners.map((o) => [o, 100_000_000n]));
  const pre = { ...bal };
  for (const [from, to, amount] of moves) { bal[from] -= BigInt(amount); bal[to] += BigInt(amount); }
  const tb = (b) => owners.map((o) => ({ accountIndex: keys.indexOf(`${o}-usdc`), mint: USDC, owner: o, uiTokenAmount: { amount: String(b[o]), decimals: 6 } }));
  return {
    slot: 1,
    meta: { err: null, preBalances: keys.map(() => 0), postBalances: keys.map(() => 0), preTokenBalances: tb(pre), postTokenBalances: tb(bal), innerInstructions: [] },
    transaction: {
      message: {
        accountKeys: keys.map((k) => ({ pubkey: k, signer: signed.includes(k), writable: true })),
        instructions: moves.map(([from, to, amount]) => ({
          program: 'spl-token',
          parsed: { type: 'transferChecked', info: { source: `${from}-usdc`, destination: `${to}-usdc`, authority: from, mint: USDC, tokenAmount: { amount: String(amount) } } },
        })),
      },
    },
  };
}
