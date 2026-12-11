import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { encode, decode, isAddress } from '../src/base58.js';
import { toBaseUnits, fromBaseUnits, TOKENS } from '../src/tokens.js';
import { createInvoice, payUrl, newReference } from '../src/invoice.js';
import { classify, balanceDeltas, withheld, toCsv } from '../src/reconcile.js';
import { makeRpc, allSignaturesFor } from '../src/rpc.js';
import { gather } from '../src/lookup.js';

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

// Real devnet transaction, recorded 2026-11-26 (slot 526547938): 0.001 USDC, legacy SPL Token.
const DEV_SIG = '5ftpBmcbZZmDB91v4bHbzkzQUhCgsG92yUskpsHTqtAzeQSdXA54c96Siq96uDVTWyqzo3Qdheu27RyEMGTMJxdx';
const DEV_TO = '75AjMdh7Gn1TLigfze541AVJGJ4TyqBEaRZk3pozfBza';
const devTx = () => fixture('devnet-usdc-transfer.json');

// Real mainnet transaction, recorded 2026-11-26 (slot 474192253): a routed swap in which
// one wallet ends up with +5 USDG (Token-2022).
const MAIN_SIG = '2rJds6DekERyFEto7F3G1kXXTDJ4H2e8fKQNQB3hU9YYKUNhg338r2eFzLbsjsNY2oJ1ePN2Rrc8QQdoxVPtbuzG';
const MAIN_TO = '5KqohoeGjTjyHAFJJywK4J7fkFuK82PfMyuseGgLKZu2';
const mainTx = () => fixture('mainnet-usdg-swap.json');

const inv = (over = {}) => createInvoice({ id: 'T-1', recipient: DEV_TO, amount: '0.001', token: 'USDC', cluster: 'devnet', ...over });

test('base58 round-trips and keeps leading zeros', () => {
  assert.equal(encode(new Uint8Array(32)), '11111111111111111111111111111111');
  const ref = newReference();
  assert.equal(encode(decode(ref)), ref);
  assert.ok(isAddress(ref));
  assert.ok(isAddress(TOKENS['mainnet-beta'].USDG.mint));
  assert.equal(isAddress('not-an-address'), false);
});

test('amounts convert exactly with BigInt', () => {
  assert.equal(toBaseUnits('12.5', 6), 12_500_000n);
  assert.equal(toBaseUnits('0.000001', 6), 1n);
  assert.equal(fromBaseUnits(12_500_000n, 6), '12.5');
  assert.equal(fromBaseUnits(-1_000_000n, 6), '-1');
  assert.throws(() => toBaseUnits('0.0000001', 6), /more than 6 decimals/);
  assert.throws(() => toBaseUnits('1e3', 6), /invalid amount/);
});

test('pay URL follows the Solana Pay transfer request shape', () => {
  const i = inv({ label: 'Acme Ltd', reference: '5Q4yiYW2RGG9YGN1ed5WqKQmexdjJ1AtSoY1gi1rVVKR' });
  assert.equal(
    payUrl(i),
    `solana:${DEV_TO}?amount=0.001&spl-token=${TOKENS.devnet.USDC.mint}&reference=5Q4yiYW2RGG9YGN1ed5WqKQmexdjJ1AtSoY1gi1rVVKR&label=Acme%20Ltd&memo=T-1`,
  );
  const sol = inv({ token: 'SOL', amount: '0.5' });
  assert.ok(!payUrl(sol).includes('spl-token'));
});

test('invoice creation rejects bad input', () => {
  assert.throws(() => inv({ recipient: 'abc' }), /not a valid Solana address/);
  assert.throws(() => inv({ amount: '0' }), /greater than zero/);
  assert.throws(() => inv({ token: 'USDG' }), /unknown token USDG on devnet/);
});

test('real devnet transfer: exact amount is PAID', () => {
  const r = classify(inv(), [{ signature: DEV_SIG, tx: devTx() }]);
  assert.equal(r.status, 'PAID');
  assert.equal(r.received, '0.001');
  assert.equal(r.difference, '0');
  assert.deepEqual(r.flags, []);
  assert.equal(r.payments[0].signature, DEV_SIG);
});

test('real devnet transfer: larger invoice is UNDERPAID by the exact shortfall', () => {
  const r = classify(inv({ amount: '1.001' }), [{ signature: DEV_SIG, tx: devTx() }]);
  assert.equal(r.status, 'UNDERPAID');
  assert.equal(r.difference, '-1');
});

test('real devnet transfer: a SOL invoice paid in USDC is WRONG_TOKEN', () => {
  const r = classify(inv({ token: 'SOL', amount: '0.01' }), [{ signature: DEV_SIG, tx: devTx() }]);
  assert.equal(r.status, 'WRONG_TOKEN');
  assert.equal(r.wrongToken[0].received[0].mint, TOKENS.devnet.USDC.mint);
});

test('no transactions is UNPAID; a transfer to someone else is UNPAID too', () => {
  assert.equal(classify(inv(), []).status, 'UNPAID');
  const other = inv({ recipient: '8sh86hmWL4ka7U44dFn3U72ZagLsAME4iRMwajfgR8QT' }); // the sender in the fixture
  assert.equal(classify(other, [{ signature: DEV_SIG, tx: devTx() }]).status, 'UNPAID');
});

test('two payments: duplicate when they exceed the invoice, split when they add up to it', () => {
  // Synthetic: the same recorded transfer presented under two signatures.
  const two = [{ signature: DEV_SIG, tx: devTx() }, { signature: 'second', tx: devTx() }];
  const dup = classify(inv(), two);
  assert.equal(dup.status, 'OVERPAID');
  assert.equal(dup.difference, '0.001');
  assert.ok(dup.flags.includes('DUPLICATE_PAYMENT'));
  const split = classify(inv({ amount: '0.002' }), two);
  assert.equal(split.status, 'PAID');
  assert.ok(split.flags.includes('SPLIT_PAYMENT'));
});

test('failed and pruned transactions never count as payment', () => {
  const failed = devTx();
  failed.meta.err = { InstructionError: [1, { Custom: 6001 }] }; // synthetic failure
  const r = classify(inv(), [{ signature: 'f', tx: failed }, { signature: 'gone', tx: null }]);
  assert.equal(r.status, 'UNPAID');
  assert.ok(r.flags.includes('FAILED_ATTEMPTS'));
  assert.ok(r.flags.includes('TX_NOT_AVAILABLE'));
});

test('real mainnet Token-2022 transaction: USDG received through a swap route is PAID', () => {
  const i = createInvoice({ id: 'G-1', recipient: MAIN_TO, amount: '5', token: 'USDG', cluster: 'mainnet-beta' });
  const tx = mainTx();
  const r = classify(i, [{ signature: MAIN_SIG, tx }]);
  assert.equal(r.status, 'PAID');
  assert.equal(r.received, '5');
  assert.equal(balanceDeltas(tx).get(MAIN_TO).get(i.mint).program, 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb');
  assert.equal(withheld(tx, i.mint), 0n); // USDG fee is 0 bps today
  const usdc = createInvoice({ id: 'G-2', recipient: MAIN_TO, amount: '5', token: 'USDC', cluster: 'mainnet-beta' });
  assert.equal(classify(usdc, [{ signature: MAIN_SIG, tx: mainTx() }]).status, 'WRONG_TOKEN');
});

test('real mainnet transfer fee: the instruction says 99.38865 BERN, the recipient got 96.71509', () => {
  // Recorded 2026-12-11 (slot 480024026). BERN is a Token-2022 mint charging 269 bps at that epoch.
  const sig = '4xL54YNNS8um1c1bbtfncaQ4hKVkMyRjc44BtE6phb6LaktoQiZj2ZuHNbmwcvQ8RE3jbJjHSMJHreN1cNcw4xg1';
  const tx = fixture('mainnet-bern-transfer-fee.json');
  const sent = tx.transaction.message.instructions.find((i) => i.parsed?.type === 'transferChecked').parsed.info.tokenAmount;
  assert.equal(sent.uiAmountString, '99.38865');
  const bern = {
    id: 'B-1', cluster: 'mainnet-beta', recipient: '69JhFttU9SWJd5jSb78gsk8MmeiRVwvyQT5tqfefhiSL', token: 'BERN',
    mint: 'CKfatsPMUf8SkiURsDXs7eK6GWb4Jsd6UDbs7twMCWxo', decimals: 5, amount: sent.uiAmountString, attached: [],
  };
  const r = classify(bern, [{ signature: sig, tx }]);
  assert.equal(r.status, 'UNDERPAID');
  assert.equal(r.received, '96.71509');
  assert.equal(r.difference, '-2.67356');
  assert.equal(r.feeWithheld, '2.67356');
  assert.ok(r.flags.includes('TRANSFER_FEE_WITHHELD'));
});

test('CSV export has one row per invoice', () => {
  const csv = toCsv([classify(inv(), [{ signature: DEV_SIG, tx: devTx() }]), classify(inv({ id: 'T-2' }), [])]);
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 3);
  assert.ok(lines[1].startsWith('T-1,PAID,USDC,0.001,0.001,0,0,'));
  assert.ok(lines[2].startsWith('T-2,UNPAID,'));
});

test('the RPC client refuses anything that is not a read', async () => {
  let called = false;
  const rpc = makeRpc('http://unused.invalid', { fetchImpl: async () => { called = true; } });
  await assert.rejects(() => rpc('sendTransaction', ['AA==']), /refusing non-read RPC method/);
  assert.equal(called, false);
});

// Everything below replays what the public devnet RPC returned for payments I sent on
// 2026-12-10 and 2026-12-11 from a throwaway wallet, each carrying its invoice's reference.
const run = fixture('devnet-reference-run.json');
const runInvoice = (id) => structuredClone(run.invoices.find((i) => i.id === id));
const recorded = (calls = []) => async (method, [arg, opts]) => {
  calls.push(method);
  if (method === 'getTransaction') return run.transactions[arg] ?? null;
  const all = run.signatures[arg] ?? [];
  const from = opts.before ? all.findIndex((s) => s.signature === opts.before) + 1 : 0;
  return all.slice(from, from + opts.limit);
};
const check = async (id, opts) => { const i = runInvoice(id); return classify(i, await gather(recorded(), i, opts)); };

test('devnet, found by reference: exact payment is PAID', async () => {
  const r = await check('INV-EXACT');
  assert.equal(r.status, 'PAID');
  assert.equal(r.payments.length, 1);
  assert.equal(r.payments[0].slot, 531675358);
});

test('devnet, found by reference: 0.03 against 0.05 is UNDERPAID by 0.02', async () => {
  const r = await check('INV-SHORT');
  assert.equal(r.status, 'UNDERPAID');
  assert.equal(r.difference, '-0.02');
});

test('devnet, found by reference: 0.06 + 0.04 settles a 0.1 invoice as a split', async () => {
  const r = await check('INV-SPLIT');
  assert.equal(r.status, 'PAID');
  assert.deepEqual(r.flags, ['SPLIT_PAYMENT']);
  assert.deepEqual(r.payments.map((p) => p.amount).sort(), ['0.04', '0.06']);
});

test('devnet: a transfer sent without the reference is invisible until attached', async () => {
  const i = runInvoice('INV-NOREF');
  const [sig] = i.attached;
  i.attached = [];
  assert.equal(classify(i, await gather(recorded(), i)).status, 'UNPAID');
  i.attached = [sig];
  const r = classify(i, await gather(recorded(), i));
  assert.equal(r.status, 'PAID');
  assert.equal(r.received, '0.02');
});

test('devnet, found by reference: the same invoice paid twice is OVERPAID and flagged', async () => {
  const r = await check('INV-DUP');
  assert.equal(r.status, 'OVERPAID');
  assert.equal(r.difference, '0.05');
  assert.deepEqual(r.flags, ['DUPLICATE_PAYMENT']);
});

test('devnet, found by reference: one payment above the amount is OVERPAID without a duplicate flag', async () => {
  const r = await check('INV-OVER');
  assert.equal(r.status, 'OVERPAID');
  assert.equal(r.difference, '0.01');
  assert.deepEqual(r.flags, []);
});

test('devnet: 60 installments on one reference add up to PAID', async () => {
  const r = await check('INV-DRIP');
  assert.equal(r.status, 'PAID');
  assert.equal(r.payments.length, 60);
  assert.equal(new Set(r.payments.map((p) => p.signature)).size, 60);
});

test('devnet: reading only the newest 50 signatures calls that same invoice UNDERPAID (the 0.1.0 bug)', async () => {
  const i = runInvoice('INV-DRIP');
  const newest = run.signatures[i.reference].slice(0, 50).map((s) => ({ signature: s.signature, tx: run.transactions[s.signature] }));
  const r = classify(i, newest);
  assert.equal(r.status, 'UNDERPAID');
  assert.equal(r.difference, '-0.01');
});

test('signature lookup pages with `before` until a short page', async () => {
  const calls = [];
  const ref = runInvoice('INV-DRIP').reference;
  const sigs = await allSignaturesFor(recorded(calls), ref, 25);
  assert.equal(sigs.length, 60);
  assert.equal(calls.length, 3);
  assert.deepEqual(sigs, run.signatures[ref]);
  const exact = [];
  assert.equal((await allSignaturesFor(recorded(exact), ref, 60)).length, 60);
  assert.equal(exact.length, 2); // a full page cannot prove it was the last one
});

test('a signature both attached and found by reference is counted once', async () => {
  const i = runInvoice('INV-DUP');
  i.attached = [run.signatures[i.reference][0].signature];
  assert.equal(classify(i, await gather(recorded(), i)).payments.length, 2);
});

test('a reference never picks up another invoice\'s payments', async () => {
  const sets = run.invoices.map((i) => new Set(run.signatures[i.reference].map((s) => s.signature)));
  const all = sets.flatMap((s) => [...s]);
  assert.equal(new Set(all).size, all.length);
  assert.equal(all.length, 67);
});

test('right reference, different recipient: nothing counts', async () => {
  const i = runInvoice('INV-EXACT');
  i.recipient = run.transactions[run.signatures[i.reference][0].signature].transaction.message.accountKeys[0].pubkey; // the payer
  assert.equal(classify(i, await gather(recorded(), i)).status, 'UNPAID');
});

test('CSV row for the 60-installment invoice lists every signature', async () => {
  const row = toCsv([await check('INV-DRIP')]).trim().split('\n')[1].split(',');
  assert.equal(row[1], 'PAID');
  assert.equal(row[9].split(' ').length, 60);
});

const reply = (status, body, headers = {}) => ({ status, headers: new Headers(headers), json: async () => body });

test('on 429 the client waits as long as Retry-After says, then succeeds', async () => {
  const waits = [];
  const replies = [reply(429, null, { 'retry-after': '10' }), reply(200, { result: 7 })];
  const rpc = makeRpc('http://unused.invalid', { fetchImpl: async () => replies.shift(), sleep: async (ms) => { waits.push(ms); } });
  assert.equal(await rpc('getSlot', []), 7);
  assert.deepEqual(waits, [10000]);
});

test('a node that keeps answering 429 ends in an error, not a hang', async () => {
  let n = 0;
  const rpc = makeRpc('http://unused.invalid', { fetchImpl: async () => { n++; return reply(429, null); }, sleep: async () => {} });
  await assert.rejects(() => rpc('getSlot', []), /rate limited/);
  assert.equal(n, 4);
});
