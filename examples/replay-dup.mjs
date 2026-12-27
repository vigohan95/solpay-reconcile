// INV-DUP from the recorded devnet run, paid twice 6 seconds apart. No RPC calls.
// The frozen list stands in for a cache that kept the signature list from the first PAID.
import { readFileSync } from 'node:fs';
import { classify, settle } from '../src/reconcile.js';
import { gather } from '../src/lookup.js';

const run = JSON.parse(readFileSync(new URL('../test/fixtures/devnet-reference-run.json', import.meta.url), 'utf8'));
const inv = run.invoices.find((i) => i.id === 'INV-DUP');
const all = [...run.signatures[inv.reference]].sort((a, b) => a.slot - b.slot);

// The node answers newest first and pages with `before`, so the fake does too.
const rpcAt = (seen) => async (method, [arg, opts]) => {
  if (method === 'getTransaction') return run.transactions[arg] ?? null;
  const list = arg === inv.reference ? all.slice(0, seen).reverse() : [];
  const from = opts.before ? list.findIndex((s) => s.signature === opts.before) + 1 : 0;
  return list.slice(from, from + opts.limit);
};

const line = (label, r) =>
  console.log(`${label.padEnd(36)} ${r.status.padEnd(9)} received ${r.received.padEnd(5)} ${inv.token}  diff ${r.difference.padEnd(5)} txs ${r.payments.length}  ${r.flags.join(',') || '-'}`);

console.log('offline replay, recorded devnet fixture, no RPC calls');
console.log(`${inv.id}: ${inv.amount} ${inv.token} due, reference ${inv.reference}`);
all.forEach((s, n) => console.log(`  payment ${n + 1}: slot ${s.slot}, blockTime ${new Date(s.blockTime * 1000).toISOString()}, ${s.signature.slice(0, 8)}...`));
console.log(`  blockTime gap: ${all[1].blockTime - all[0].blockTime} s, ${all[1].slot - all[0].slot} slots`);

for (let seen = 0; seen <= all.length; seen++) {
  line(`refreshed list, ${seen} payment(s) seen`, classify(inv, await gather(rpcAt(seen), inv)));
}
const stale = classify(inv, await gather(rpcAt(1), inv));
line('frozen list (simulated), 2 landed', stale);

const live = classify(inv, await gather(rpcAt(all.length), inv));
const s = settle(inv, live);
console.log(`settle, refreshed list: suggests ${s.action} of ${s.excess} ${inv.token}, sends nothing`);
for (const r of s.refunds) console.log(`  refund ${r.amount} to ${r.to} (signed: ${r.signed}, paid in ${r.signature.slice(0, 8)}...)`);
console.log(`settle, frozen list (simulated): ${settle(inv, stale) ?? 'nothing to do'}`);
