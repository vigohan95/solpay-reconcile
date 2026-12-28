#!/usr/bin/env node
// Pulls recent mainnet USDC transfers from a public RPC, read-only, and keeps the ones the
// bench can label without guessing. Memos and program logs are dropped before writing.
// Usage: node bench/fetch-mainnet.mjs [--rpc url] [--want 100] [--mint-scan 600] [--per-relayer 10] [--max 3000]
//        node bench/fetch-mainnet.mjs --rewrite   scrub and relabel the files already in bench/mainnet/
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { makeRpc, transaction } from '../src/rpc.js';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

const keyOf = (k) => (typeof k === 'string' ? k : k.pubkey);

// Memos and program logs carry order ids and notes the bench never reads. The memo
// instruction stays in place so inner instruction indexes still line up.
export function scrub(tx) {
  const out = structuredClone(tx);
  delete out.meta.logMessages;
  const all = [...out.transaction.message.instructions, ...(out.meta.innerInstructions ?? []).flatMap((g) => g.instructions)];
  for (const ix of all) if (ix.program === 'spl-memo') ix.parsed = '';
  return out;
}

// Only the signature-list entries of transactions that made it into the sample, memo blanked.
export function slimPages(pages, picked) {
  const out = {};
  for (const [address, list] of Object.entries(pages)) {
    const keep = list.filter((s) => picked.has(s.signature)).map((s) => ({ ...s, memo: null }));
    if (keep.length) out[address] = keep;
  }
  return out;
}

// Who moved USDC to whom, by instruction. The owner of the source account is the label;
// up to 0.5.1 the code under test never read token instructions; from 0.5.2 it does.
export function usdcTransfers(tx) {
  const keys = tx.transaction.message.accountKeys.map(keyOf);
  const acct = new Map();
  for (const b of [...(tx.meta.preTokenBalances ?? []), ...(tx.meta.postTokenBalances ?? [])]) {
    acct.set(keys[b.accountIndex], { mint: b.mint, owner: b.owner });
  }
  const ixs = [
    ...tx.transaction.message.instructions.map((ix) => ({ ix, inner: false })),
    ...(tx.meta.innerInstructions ?? []).flatMap((g) => g.instructions.map((ix) => ({ ix, inner: true }))),
  ];
  const out = [];
  for (const { ix, inner } of ixs) {
    const t = ix.parsed?.type;
    if (!/^spl-token/.test(ix.program ?? '') || (t !== 'transfer' && t !== 'transferChecked')) continue;
    const info = ix.parsed.info;
    const src = acct.get(info.source);
    const dst = acct.get(info.destination);
    if ((info.mint ?? src?.mint ?? dst?.mint) !== USDC) continue;
    out.push({
      from: src?.owner ?? null,
      to: dst?.owner ?? null,
      authority: info.authority ?? info.multisigAuthority ?? null,
      amount: info.tokenAmount?.amount ?? info.amount,
      inner,
    });
  }
  return out;
}

const signerSet = (tx) => new Set(tx.transaction.message.accountKeys.filter((k) => k.signer).map(keyOf));

// One merchant, money from wallets that are not the merchant. Returns { skip } when the tx is not that shape.
export function label(tx) {
  if (tx.meta?.err) return { skip: 'failed' };
  const fp = keyOf(tx.transaction.message.accountKeys[0]);
  const moves = usdcTransfers(tx);
  if (!moves.length) return { skip: 'no USDC transfer instruction' };
  if (moves.some((m) => !m.from || !m.to)) return { skip: 'owner not in token balances' };
  // A relayer may take a USDC fee to itself; the merchant is whoever else got the most.
  const byTo = new Map();
  for (const m of moves) if (m.to !== m.from && m.to !== fp) byTo.set(m.to, (byTo.get(m.to) ?? 0n) + BigInt(m.amount));
  if (!byTo.size) return { skip: 'no recipient other than sender or fee payer' };
  const [recipient] = [...byTo].sort((a, b) => (b[1] > a[1] ? 1 : -1))[0];
  const into = moves.filter((m) => m.to === recipient);
  const payers = [...new Set(into.map((m) => m.from))];
  if (into.some((m) => m.from === recipient)) return { skip: 'recipient also sends' };
  // Anything else moving USDC (swaps, batch payouts to others) is a different shape.
  const others = moves.filter((m) => m.to !== recipient && !(m.to === fp && payers.includes(m.from)));
  if (others.length) return { skip: 'other USDC movements' };
  const signed = signerSet(tx);
  // A merchant does not sign the customer's payment; when the receiver signs, it is a swap or a withdrawal to itself.
  if (signed.has(recipient)) return { skip: 'recipient signed' };
  // A program sweeping deposit accounts looks like several payers; nobody who signed owned that money.
  const kind = !into.every((m) => signed.has(m.authority)) ? 'authority-not-signer'
    : payers.length > 1 ? 'several-payers'
    : payers[0] === fp ? 'self-paid'
    : 'fee-paid-by-other';
  return { recipient, payers, feePayer: fp, amount: String(into.reduce((s, m) => s + BigInt(m.amount), 0n)), kind };
}

const named = (url) => (url === PUBLIC_RPC ? PUBLIC_RPC : 'custom endpoint');

function rewrite(dir) {
  const read = (f) => JSON.parse(readFileSync(join(dir, f), 'utf8'));
  const sample = read('sample.json');
  const pages = read('signature-pages.json');
  const relabeled = [];
  const labels = sample.labels.map((l) => {
    const now = label(sample.transactions[l.signature]);
    if (now.kind !== l.kind) relabeled.push({ signature: l.signature, was: l.kind, now: now.kind });
    return { signature: l.signature, found: l.found, ...now };
  });
  const picked = new Set(labels.map((l) => l.signature));
  const changes = [...(sample.changes ?? [])];
  if (relabeled.length) changes.push({ on: new Date().toISOString().slice(0, 10), why: 'label() now checks for an unsigned source before several payers', relabeled });
  const { rpc, transactions, labels: _l, changes: _c, source, ...rest } = sample;
  writeFileSync(join(dir, 'sample.json'), JSON.stringify({
    ...rest, source: source ?? named(rpc), labels, changes,
    transactions: Object.fromEntries(Object.entries(transactions).map(([sig, tx]) => [sig, scrub(tx)])),
  }) + '\n');
  const { rpc: prpc, pages: p, source: psource, ...prest } = pages;
  writeFileSync(join(dir, 'signature-pages.json'), JSON.stringify({ ...prest, source: psource ?? named(prpc), pages: slimPages(p, picked) }) + '\n');
  console.error(`rewrote ${labels.length} labels, ${relabeled.length} relabeled`);
}

async function main() {
  const { values: opt } = parseArgs({
    options: {
      rpc: { type: 'string', default: PUBLIC_RPC },
      want: { type: 'string', default: '100' },
      max: { type: 'string', default: '3000' },
      'mint-scan': { type: 'string', default: '600' },
      'per-relayer': { type: 'string', default: '10' },
      out: { type: 'string', default: fileURLToPath(new URL('./mainnet/', import.meta.url)) },
      rewrite: { type: 'boolean', default: false },
    },
  });
  if (opt.rewrite) return rewrite(opt.out);
  const want = Number(opt.want);
  const rpc = makeRpc(opt.rpc, { retries: 6 });
  // A custom endpoint URL can carry an API key, so only the public one is named in the output.
  const source = named(opt.rpc);
  mkdirSync(opt.out, { recursive: true });
  const recorded = new Date().toISOString();
  const pages = {};
  const kept = {};
  const labels = [];
  const skipped = {};
  const seen = new Set();
  const count = (k) => labels.filter((l) => l.kind === k).length;
  const report = () => ['fee-paid-by-other', 'self-paid', 'several-payers', 'authority-not-signer'].map((k) => `${k} ${count(k)}`).join(', ');
  let scanned = 0;
  const save = async (final) => {
    const extra = final ? { mints: { [USDC]: await rpc('getAccountInfo', [USDC, { encoding: 'jsonParsed' }]) }, epochInfo: await rpc('getEpochInfo', []) } : {};
    const picked = new Set(Object.keys(kept));
    const txs = Object.fromEntries(Object.entries(kept).map(([sig, tx]) => [sig, scrub(tx)]));
    writeFileSync(join(opt.out, 'signature-pages.json'), JSON.stringify({ recorded, source, pages: slimPages(pages, picked) }) + '\n');
    writeFileSync(join(opt.out, 'sample.json'), JSON.stringify({ recorded, source, mint: USDC, scanned, skipped, labels, ...extra, transactions: txs }) + '\n');
  };
  // Scan one address's recent signatures; `cap` per address keeps one busy relayer from filling the sample.
  const scan = async (address, limit, cap, max) => {
    const page = await rpc('getSignaturesForAddress', [address, { limit }]);
    pages[address] = page;
    let took = 0;
    for (const s of page) {
      if (took >= cap || count('fee-paid-by-other') >= want || scanned >= max) return;
      if (seen.has(s.signature)) continue;
      seen.add(s.signature);
      if (s.err) { skipped.failed = (skipped.failed ?? 0) + 1; continue; }
      scanned++;
      const tx = await transaction(rpc, s.signature).catch((e) => ({ fetchError: e.message }));
      await pause(250);
      if (!tx || tx.fetchError) { skipped['not returned'] = (skipped['not returned'] ?? 0) + 1; continue; }
      const l = label(tx);
      if (l.skip) { skipped[l.skip] = (skipped[l.skip] ?? 0) + 1; continue; }
      if (l.kind === 'self-paid' && count('self-paid') >= want) { skipped['quota full: self-paid'] = (skipped['quota full: self-paid'] ?? 0) + 1; continue; }
      kept[s.signature] = tx;
      labels.push({ signature: s.signature, found: address === USDC ? 'USDC mint' : `fee payer ${address}`, ...l });
      if (l.kind === 'fee-paid-by-other') took++;
      if (scanned % 25 === 0) { console.error(`scanned ${scanned}: ${report()}`); await save(false); }
    }
  };
  // 1) Whatever touched the USDC mint most recently. 2) Wallets seen paying other people's fees there, a few payments each.
  await scan(USDC, 1000, Infinity, Number(opt['mint-scan']));
  const done = new Set();
  for (let round = 0; round < 4 && count('fee-paid-by-other') < want; round++) {
    const relayers = [...new Set(labels.filter((l) => l.kind === 'fee-paid-by-other').map((l) => l.feePayer))].filter((r) => !done.has(r));
    if (!relayers.length) break;
    for (const r of relayers) { done.add(r); await scan(r, 200, Number(opt['per-relayer']), Number(opt.max)); }
  }
  await save(true);
  console.error(`done: scanned ${scanned}; ${report()}`);
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) await main();
