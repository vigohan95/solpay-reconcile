// Token-2022 transfer fee arithmetic, in base units. Mirrors the on-chain rule:
// fee = min(ceil(amount * bps / 10000), maximumFee), taken out of what the recipient gets.

/** A mint keeps two fee settings; the newer one applies from its epoch on. */
export function feeAt(config, epoch) {
  if (!config) return null;
  const f = BigInt(epoch) >= BigInt(config.newerTransferFee.epoch) ? config.newerTransferFee : config.olderTransferFee;
  return { bps: BigInt(f.transferFeeBasisPoints), max: BigInt(f.maximumFee) };
}

export function feeOn(amount, fee) {
  if (!fee || fee.bps === 0n || amount === 0n) return 0n;
  const raw = (amount * fee.bps + 9999n) / 10000n;
  return raw > fee.max ? fee.max : raw;
}

/** Smallest amount to send so that at least `net` arrives. */
export function grossFor(net, fee) {
  if (!fee || fee.bps === 0n || net <= 0n) return net;
  const capped = net + fee.max;
  let g = capped;
  if (fee.bps < 10000n) {
    const uncapped = (net * 10000n + (10000n - fee.bps) - 1n) / (10000n - fee.bps);
    if (uncapped < capped) g = uncapped;
  }
  // ceil on both sides can overshoot by one unit
  while (g - 1n - feeOn(g - 1n, fee) >= net) g--;
  return g;
}
