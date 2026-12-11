import { allSignaturesFor, transaction } from './rpc.js';

/** Transactions that carry the invoice's reference, plus any attached by hand. */
export async function gather(rpc, inv, { pageSize } = {}) {
  const sigs = new Set();
  for (const s of await allSignaturesFor(rpc, inv.reference, pageSize)) sigs.add(s.signature);
  for (const s of inv.attached ?? []) sigs.add(s);
  const txs = [];
  for (const signature of sigs) txs.push({ signature, tx: await transaction(rpc, signature) });
  return txs;
}
