import { allSignaturesFor, transaction } from './rpc.js';

/**
 * Transactions that carry the invoice's reference, plus any attached by hand.
 * The signature list is read every time: a cached invoice can still get paid again.
 */
export async function gather(rpc, inv, { pageSize, cache } = {}) {
  const status = new Map();
  for (const s of await allSignaturesFor(rpc, inv.reference, pageSize)) status.set(s.signature, s.confirmationStatus);
  for (const s of inv.attached ?? []) if (!status.has(s)) status.set(s, null);
  const txs = [];
  for (const [signature, level] of status) {
    let tx = cache?.get(inv.cluster, signature) ?? null;
    if (!tx) {
      tx = await transaction(rpc, signature);
      // Only what the node itself calls finalized is kept. A confirmed block can still be dropped.
      if (level === 'finalized') cache?.put(inv.cluster, signature, tx);
    }
    txs.push({ signature, tx });
  }
  return txs;
}
