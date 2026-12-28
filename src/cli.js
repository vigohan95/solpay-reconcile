#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { createInvoice, payUrl } from './invoice.js';
import { classify, balanceDeltas, settle, toCsv, signers } from './reconcile.js';
import { makeRpc, signaturesFor, transaction } from './rpc.js';
import { gather } from './lookup.js';
import { txCache } from './cache.js';
import { RPC, TOKENS, fromBaseUnits, toBaseUnits, mintInfo } from './tokens.js';
import { feeAt, grossFor } from './fees.js';

const HELP = `solpay-reconcile - invoice-level reconciliation for Solana Pay payments
Read-only: it never holds a key, never signs, never sends a transaction.

  create  --id INV-1 --to <wallet> --amount 25 [--token USDC] [--cluster devnet] [--label "Acme"]
          --mint <address> takes any SPL or Token-2022 mint; decimals and transfer fee are read from chain
  list
  attach  <invoice-id> <signature>     link a payment that was sent without the reference
  check   [--csv report.csv] [--json]  look every invoice up on chain and classify it
  due                                  for every invoice that is short or over: the link for the rest, or who to refund
  inspect <signature> [--cluster devnet]   show who gained/lost what in one transaction, and who signed it
  demo                                 end-to-end run against public devnet data

Options: --file invoices.json   --rpc <url>   --cluster devnet|mainnet-beta
         --cache <dir>   check and due keep finalized transactions on disk and fetch only uncached ones
Statuses: PAID  UNDERPAID  OVERPAID  WRONG_TOKEN  UNPAID`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    id: { type: 'string' }, to: { type: 'string' }, amount: { type: 'string' },
    token: { type: 'string' }, mint: { type: 'string' }, cluster: { type: 'string', default: 'devnet' },
    label: { type: 'string' }, memo: { type: 'string' }, file: { type: 'string', default: 'invoices.json' },
    rpc: { type: 'string' }, csv: { type: 'string' }, json: { type: 'boolean', default: false },
    cache: { type: 'string' },
    help: { type: 'boolean', short: 'h', default: false },
  },
});
const [cmd, ...rest] = positionals;

const load = () => (existsSync(opt.file) ? JSON.parse(readFileSync(opt.file, 'utf8')) : []);
const save = (list) => writeFileSync(opt.file, JSON.stringify(list, null, 2) + '\n');
const rpcFor = (cluster) => {
  const url = opt.rpc ?? RPC[cluster];
  if (!url) throw new Error(`unknown cluster: ${cluster}`);
  return makeRpc(url);
};

function table(results) {
  const rows = [['INVOICE', 'STATUS', 'DUE', 'RECEIVED', 'DIFF', 'TXS', 'FLAGS']].concat(
    results.map((r) => [r.id, r.status, `${r.due} ${r.token}`, r.received, r.difference, String(r.payments.length), r.flags.join(' ') || '-']),
  );
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(w[i])).join('  ').trimEnd()).join('\n');
}

async function checkAll(invoices, dir = opt.cache) {
  const cache = dir ? txCache(dir) : undefined;
  const results = [];
  for (const inv of invoices) results.push(classify(inv, await gather(rpcFor(inv.cluster), inv, { cache })));
  if (cache) console.error(`cache: ${cache.hits} read from ${dir}, ${cache.misses} fetched`);
  return results;
}

/** The transfer fee a mint charges right now, or null. Read live: the fee authority can change it. */
async function feeFor(inv, known) {
  if (!inv.mint) return null;
  const rpc = rpcFor(inv.cluster);
  const { transferFee } = known ?? await mintInfo(rpc, inv.mint);
  const fee = transferFee && feeAt(transferFee, (await rpc('getEpochInfo', [])).epoch);
  return fee && fee.bps > 0n ? fee : null;
}

const feeText = (fee, inv) => `${Number(fee.bps) / 100}% per transfer, at most ${fromBaseUnits(fee.max, inv.decimals)}`;

async function due() {
  const invoices = load();
  const results = await checkAll(invoices);
  let open = 0;
  for (const [i, r] of results.entries()) {
    const inv = invoices[i];
    const fee = r.status === 'OVERPAID' ? null : await feeFor(inv);
    const s = settle(inv, r, fee);
    if (!s) continue;
    open++;
    if (s.action === 'collect') {
      console.log(`${r.id}  ${r.status}  ${s.remainder} ${r.token} still due`);
      if (s.send !== s.remainder) console.log(`  mint withholds ${feeText(fee, inv)}: ask for ${s.send} so that ${s.remainder} arrives`);
      console.log(`  ${payUrl(inv, s.send)}`);
    } else {
      console.log(`${r.id}  ${r.status}  ${s.excess} ${r.token} over`);
      for (const f of s.refunds) {
        if (f.signed) {
          console.log(`  refund ${f.amount} to ${f.to}  (paid in ${f.signature})`);
        } else {
          console.log(`  refund ${f.amount}, confirm the destination first  (paid in ${f.signature})`);
          if (f.sources) console.log(`    ${f.sources.length} accounts sent this payment, candidates: ${f.sources.join(' ')}. Ask the payer where to send the refund.`);
          else if (f.uncertain && f.fromSigned) console.log(`    the payment passed through an account that sent it on, so ${f.to} is only a guess. Ask the payer where to send the refund.`);
          else console.log(`    candidate ${f.to} did not sign this transaction${f.uncertain ? ', and the payment passed through an account that sent it on' : ''}. Ask the payer where to send the refund.`);
        }
      }
    }
  }
  if (!open) console.log('nothing open: every invoice is paid exactly');
}

function describe(tx, cluster) {
  const names = new Map(Object.values(TOKENS[cluster] ?? {}).filter((t) => t.mint).map((t) => [t.mint, t.symbol]));
  const lines = [];
  const signed = signers(tx);
  for (const [owner, assets] of balanceDeltas(tx)) {
    for (const [asset, v] of assets) {
      const sign = v.delta > 0n ? '+' : '';
      const prog = v.program ? `  [${v.program.startsWith('Tokenz') ? 'token-2022' : 'spl-token'}]` : '';
      lines.push(`  ${owner}  ${sign}${fromBaseUnits(v.delta, v.decimals)} ${names.get(asset) ?? asset}${prog}${signed.has(owner) ? '  signed' : ''}`);
    }
  }
  return lines.join('\n');
}

/** Find a recent successful devnet USDC transfer made by someone else. */
async function findPublicTransfer(rpc, mint) {
  for (const s of await signaturesFor(rpc, mint, 25)) {
    if (s.err) continue;
    const tx = await transaction(rpc, s.signature);
    if (!tx || tx.meta?.err) continue;
    for (const [owner, assets] of balanceDeltas(tx)) {
      const d = assets.get(mint);
      if (d && d.delta > 0n) return { signature: s.signature, tx, owner, units: d.delta, decimals: d.decimals };
    }
  }
  return null;
}

async function demo() {
  const cluster = 'devnet';
  const rpc = rpcFor(cluster);
  const usdc = TOKENS.devnet.USDC;
  console.log('1) Looking for a recent public USDC transfer on devnet (read-only RPC) ...');
  const hit = await findPublicTransfer(rpc, usdc.mint);
  if (!hit) throw new Error('no recent devnet USDC transfer found; try again in a minute');
  const got = fromBaseUnits(hit.units, hit.decimals);
  console.log(`   ${hit.signature}\n   recipient ${hit.owner} received ${got} USDC\n`);
  console.log('2) Balance changes in that transaction:\n' + describe(hit.tx, cluster) + '\n');

  const base = { recipient: hit.owner, cluster };
  const exact = createInvoice({ ...base, id: 'DEMO-EXACT', amount: got });
  const more = createInvoice({ ...base, id: 'DEMO-SHORT', amount: fromBaseUnits(hit.units + 1_000_000n, hit.decimals) });
  const sol = createInvoice({ ...base, id: 'DEMO-WRONG-TOKEN', amount: '0.01', token: 'SOL' });
  const fresh = createInvoice({ ...base, id: 'DEMO-UNPAID', amount: '5' });
  for (const inv of [exact, more, sol]) inv.attached.push(hit.signature);

  console.log('3) Four invoices: three attached to that transaction by signature, one with a fresh reference.\n');
  const results = await checkAll([exact, more, sol, fresh], null);
  console.log(table(results));
  console.log(`\n4) Pay link for ${fresh.id} (pay it from your own devnet wallet, then run "check"):\n   ${payUrl(fresh)}`);
  console.log("\nNote: the attached transaction is a third party's public devnet transfer, used only to");
  console.log('exercise the real RPC -> balance-delta -> classification path without signing anything.');
}

async function main() {
  if (opt.help || !cmd) return console.log(HELP);
  if (cmd === 'create') {
    const list = load();
    if (list.some((i) => i.id === opt.id)) throw new Error(`invoice ${opt.id} already exists`);
    let custom, m;
    if (opt.mint) {
      m = await mintInfo(rpcFor(opt.cluster), opt.mint);
      custom = { symbol: opt.token ?? opt.mint.slice(0, 4), mint: m.mint, decimals: m.decimals };
    }
    const inv = createInvoice({ id: opt.id, recipient: opt.to, amount: opt.amount, token: opt.token ?? 'USDC', cluster: opt.cluster, label: opt.label, memo: opt.memo, custom });
    save([...list, inv]);
    const fee = m ? await feeFor(inv, m) : null;
    const send = fromBaseUnits(grossFor(toBaseUnits(inv.amount, inv.decimals), fee), inv.decimals);
    console.log(`created ${inv.id}: ${inv.amount} ${inv.token} on ${inv.cluster}\nreference ${inv.reference}`);
    if (send !== inv.amount) console.log(`mint withholds ${feeText(fee, inv)}: the link asks for ${send} so that ${inv.amount} arrives`);
    console.log(payUrl(inv, send));
  } else if (cmd === 'list') {
    for (const inv of load()) console.log(`${inv.id}  ${inv.amount} ${inv.token}  ${inv.cluster}  ${payUrl(inv)}`);
  } else if (cmd === 'attach') {
    const [id, sig] = rest;
    const list = load();
    const inv = list.find((i) => i.id === id);
    if (!inv || !sig) throw new Error('usage: attach <invoice-id> <signature>');
    if (!inv.attached.includes(sig)) inv.attached.push(sig);
    save(list);
    console.log(`attached ${sig} to ${id}`);
  } else if (cmd === 'check') {
    const results = await checkAll(load());
    if (opt.csv) writeFileSync(opt.csv, toCsv(results));
    console.log(opt.json ? JSON.stringify(results, null, 2) : table(results));
    if (opt.csv) console.log(`\nwrote ${opt.csv}`);
  } else if (cmd === 'due') {
    await due();
  } else if (cmd === 'inspect') {
    const tx = await transaction(rpcFor(opt.cluster), rest[0]);
    if (!tx) throw new Error('transaction not found on this cluster');
    console.log(`${rest[0]}\nslot ${tx.slot}  ${tx.meta.err ? 'FAILED' : 'success'}\n${describe(tx, opt.cluster)}`);
    if (opt.json) console.log(JSON.stringify(tx));
  } else if (cmd === 'demo') {
    await demo();
  } else {
    console.log(HELP);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`error: ${err.message}`);
  process.exitCode = 1;
});
