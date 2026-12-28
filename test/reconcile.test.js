import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { encode, decode, isAddress } from '../src/base58.js';
import { toBaseUnits, fromBaseUnits, TOKENS, mintInfo } from '../src/tokens.js';
import { feeAt, feeOn, grossFor } from '../src/fees.js';
import { createInvoice, payUrl, newReference } from '../src/invoice.js';
import { classify, balanceDeltas, withheld, settle, toCsv, signers } from '../src/reconcile.js';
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

// Devnet, 2026-12-11: two mints I created (a plain 6-decimal SPL token, and a Token-2022 mint with
// a 1% transfer fee capped at 5), six invoices, nine TransferChecked payments carrying references.
const tok = fixture('devnet-token-run.json');
const tokInvoice = (id) => structuredClone(tok.invoices.find((i) => i.id === id));
const tokRpc = async (method, [arg]) => {
  if (method === 'getAccountInfo') return tok.mints[arg] ?? { value: null };
  if (method === 'getEpochInfo') return tok.epochInfo;
  if (method === 'getTransaction') return tok.transactions[arg] ?? null;
  return tok.signatures[arg] ?? [];
};
// Oldest first, so slicing replays the invoice as it stood after each payment.
const tokTxs = (id) => tok.signatures[tokInvoice(id).reference].map((s) => ({ signature: s.signature, tx: tok.transactions[s.signature] })).reverse();
const tokFee = async (id) => feeAt((await mintInfo(tokRpc, tokInvoice(id).mint)).transferFee, tok.epochInfo.epoch);
const PAYER = '3AqVK4whPfnCCJ52hJvoHZ46MPsa8oRZaqaDgPtsipNX';

test('mint info is read from chain: program, decimals, transfer fee', async () => {
  const plain = await mintInfo(tokRpc, tokInvoice('U-EXACT').mint);
  assert.deepEqual([plain.program, plain.decimals, plain.transferFee], ['spl-token', 6, null]);
  const fee = await mintInfo(tokRpc, tokInvoice('F-NAIVE').mint);
  assert.equal(fee.program, 'token-2022');
  assert.deepEqual(await tokFee('F-NAIVE'), { bps: 100n, max: 5_000_000n });
  await assert.rejects(() => mintInfo(tokRpc, PAYER), /not a token mint/);
});

test('the newer fee setting only applies from its epoch', () => {
  const cfg = { olderTransferFee: { epoch: 10, maximumFee: 5, transferFeeBasisPoints: 0 }, newerTransferFee: { epoch: 12, maximumFee: 9, transferFeeBasisPoints: 250 } };
  assert.deepEqual(feeAt(cfg, 11), { bps: 0n, max: 5n });
  assert.deepEqual(feeAt(cfg, 12), { bps: 250n, max: 9n });
  assert.equal(feeAt(null, 12), null);
});

test('fee arithmetic matches what devnet withheld', () => {
  const fee = { bps: 100n, max: 5_000_000n };
  assert.equal(feeOn(25_000_000n, fee), 250_000n);
  assert.equal(feeOn(1n, fee), 1n); // rounds up, so one unit never arrives
  assert.equal(feeOn(1_005_000_000n, fee), 5_000_000n);
  assert.equal(grossFor(25_000_000n, fee), 25_252_526n);
  assert.equal(grossFor(1_000_000_000n, fee), 1_005_000_000n);
  assert.equal(grossFor(25_000_000n, null), 25_000_000n);
  assert.equal(grossFor(7n, { bps: 10000n, max: 3n }), 10n);
});

test('grossFor is the smallest amount that delivers the net, across the cap boundary', () => {
  const fee = { bps: 100n, max: 5_000_000n };
  for (const net of [1n, 99n, 100n, 2_500n, 250_000n, 494_999_999n, 495_000_000n, 495_000_001n, 499_999_999n, 500_000_000n]) {
    const g = grossFor(net, fee);
    assert.ok(g - feeOn(g, fee) >= net, `${net}: ${g} delivers too little`);
    assert.ok(g - 1n - feeOn(g - 1n, fee) < net, `${net}: ${g} is not the smallest`);
  }
});

test('devnet SPL token: exact payment found by reference is PAID', () => {
  const r = classify(tokInvoice('U-EXACT'), tokTxs('U-EXACT'));
  assert.equal(r.status, 'PAID');
  assert.equal(r.payments[0].from, PAYER);
  assert.equal(settle(tokInvoice('U-EXACT'), r), null);
});

test('devnet SPL token: a deposit leaves a remainder link on the same reference, and paying it closes the invoice', () => {
  const i = tokInvoice('U-PART');
  const [first] = tokTxs('U-PART');
  const r1 = classify(i, [first]);
  assert.equal(r1.status, 'UNDERPAID');
  const s = settle(i, r1);
  assert.deepEqual(s, { action: 'collect', remainder: '25', send: '25' });
  assert.ok(payUrl(i, s.send).includes(`amount=25&spl-token=${i.mint}&reference=${i.reference}`));
  const r2 = classify(i, tokTxs('U-PART'));
  assert.equal(r2.status, 'PAID');
  assert.deepEqual(r2.flags, ['SPLIT_PAYMENT']);
});

test('devnet SPL token: an overpayment names who to refund and how much', () => {
  const i = tokInvoice('U-OVER');
  const r = classify(i, tokTxs('U-OVER'));
  assert.equal(r.status, 'OVERPAID');
  assert.deepEqual(settle(i, r), { action: 'refund', excess: '2.5', refunds: [{ to: PAYER, signed: true, amount: '2.5', signature: r.payments[0].signature }] });
});

test('devnet fee mint: sending the face amount arrives 1% short', () => {
  const r = classify(tokInvoice('F-NAIVE'), tokTxs('F-NAIVE').slice(0, 1));
  assert.equal(r.status, 'UNDERPAID');
  assert.equal(r.received, '24.75');
  assert.equal(r.feeWithheld, '0.25');
  assert.deepEqual(r.flags, ['TRANSFER_FEE_WITHHELD']);
});

test('devnet fee mint: topping up by the shortfall is short again, the grossed-up remainder closes it', async () => {
  const i = tokInvoice('F-NAIVE');
  const fee = await tokFee('F-NAIVE');
  const txs = tokTxs('F-NAIVE');
  assert.deepEqual(settle(i, classify(i, txs.slice(0, 1)), fee), { action: 'collect', remainder: '0.25', send: '0.252526' });
  const r2 = classify(i, txs.slice(0, 2)); // I sent 0.25 here on purpose
  assert.equal(r2.difference, '-0.0025');
  assert.deepEqual(settle(i, r2, fee), { action: 'collect', remainder: '0.0025', send: '0.002526' });
  const r3 = classify(i, txs); // then the 0.002526 the tool asked for
  assert.equal(r3.status, 'PAID');
  assert.equal(r3.received, '25');
  assert.equal(r3.payments.length, 3);
});

test('devnet fee mint: paying the grossed-up amount lands exactly, also when the fee hits its cap', async () => {
  const fee = await tokFee('F-GROSS');
  for (const [id, sent, withheldFee] of [['F-GROSS', 25_252_526n, '0.252526'], ['F-CAP', 1_005_000_000n, '5']]) {
    const i = tokInvoice(id);
    assert.equal(grossFor(toBaseUnits(i.amount, i.decimals), fee), sent);
    const r = classify(i, tokTxs(id));
    assert.equal(r.status, 'PAID');
    assert.equal(r.feeWithheld, withheldFee);
  }
});

test('an overpayment made of two payments is refunded newest first', () => {
  const i = runInvoice('INV-DUP');
  const r = classify(i, run.signatures[i.reference].map((s) => ({ signature: s.signature, tx: run.transactions[s.signature] })));
  const s = settle(i, r);
  assert.equal(s.excess, '0.05');
  assert.equal(s.refunds.length, 1);
  assert.equal(s.refunds[0].signature, [...r.payments].sort((a, b) => b.slot - a.slot)[0].signature);
});

test('a custom mint invoice keeps its own decimals and symbol', () => {
  const i = createInvoice({ id: 'C-1', recipient: DEV_TO, amount: '1.5', custom: { symbol: 'tUSD', mint: tokInvoice('U-EXACT').mint, decimals: 6 } });
  assert.equal(i.token, 'tUSD');
  assert.throws(() => createInvoice({ id: 'C-2', recipient: DEV_TO, amount: '1.0000001', custom: { symbol: 'tUSD', mint: i.mint, decimals: 6 } }), /more than 6 decimals/);
});

// Devnet, 2026-12-11: Circle's devnet USDC from its faucet, three invoices, five payments carrying
// references. The last one is sent by a wallet holding no SOL, with a second wallet paying the fee.
const usdc = fixture('devnet-usdc-run.json');
const usdcInvoice = (id) => structuredClone(usdc.invoices.find((i) => i.id === id));
const usdcTxs = (id) => usdc.signatures[usdcInvoice(id).reference].map((s) => ({ signature: s.signature, tx: usdc.transactions[s.signature] })).reverse();
const FRIEND = 'HyQ1A4iXetcko2NPPJidQJ9DjhFaWD6Kse4izJDPbYMJ';
const RELAYER = '7saFJ3wdXiYqcduHq3UU6sLEZTa6HCsaTgENi5jWe6Kk';

test('Circle devnet USDC, found by reference: exact payment is PAID', () => {
  const i = usdcInvoice('C-EXACT');
  assert.equal(i.mint, TOKENS.devnet.USDC.mint);
  const r = classify(i, usdcTxs('C-EXACT'));
  assert.equal(r.status, 'PAID');
  assert.equal(r.payments[0].from, PAYER);
});

test('Circle devnet USDC: a 2 deposit on a 6 invoice asks for 4 more, and paying that link closes it', () => {
  const i = usdcInvoice('C-DEPOSIT');
  const txs = usdcTxs('C-DEPOSIT');
  assert.deepEqual(settle(i, classify(i, txs.slice(0, 1))), { action: 'collect', remainder: '4', send: '4' });
  const r = classify(i, txs);
  assert.equal(r.status, 'PAID');
  assert.deepEqual(r.flags, ['SPLIT_PAYMENT']);
});

test('two people overpay one invoice: the refund is split, newest first, each to the wallet whose USDC left', () => {
  const i = usdcInvoice('C-TWO');
  const r = classify(i, usdcTxs('C-TWO'));
  assert.equal(r.status, 'OVERPAID');
  assert.equal(r.received, '1.7');
  const s = settle(i, r);
  assert.equal(s.excess, '0.7');
  assert.deepEqual(s.refunds.map((f) => [f.to, f.amount]), [[FRIEND, '0.5'], [PAYER, '0.2']]);
});

test('a payment whose fee was paid by someone else: the CSV names who sent the USDC, not the fee payer', () => {
  const r = classify(usdcInvoice('C-TWO'), usdcTxs('C-TWO'));
  const relayed = r.payments.find((p) => p.from === FRIEND);
  assert.equal(relayed.feePayer, RELAYER);
  assert.ok(relayed.fromSigned, 'a relayed sender still signs for its own tokens');
  assert.ok(!r.flags.includes('PAYER_NOT_SIGNER'));
  const payers = toCsv([r]).trim().split('\n')[1].split(',')[8].split(' ');
  assert.deepEqual(payers.sort(), [PAYER, FRIEND].sort());
});

test('real mainnet swap: USDC that left a program-controlled account names that account, flagged because it never signed', () => {
  // Same mainnet transaction as above: 38rQ... swaps 5 USDG and ends up with 4.999998 USDC.
  // Treat 38rQ... as a merchant whose 4 USDC invoice was paid by that swap.
  const merchant = '38rQQdnYpBdJNLhJ1PjDvkFz9uuBPqssTURYPDy1gopg';
  // A token account of the swap route, moved by the program (invoke_signed), not by any signer.
  const pool = 'EPUHjseXG3izk3MVUJ1PcyWT9xeBhtAnq8gUpq3j8Uni';
  const i = createInvoice({ id: 'S-1', recipient: merchant, amount: '4', token: 'USDC', cluster: 'mainnet-beta' });
  const r = classify(i, [{ signature: MAIN_SIG, tx: mainTx() }]);
  assert.equal(r.status, 'OVERPAID');
  assert.equal(r.payments[0].from, pool);
  assert.equal(r.payments[0].fromSigned, false);
  assert.ok(r.flags.includes('PAYER_NOT_SIGNER'));
  // The USDC reached 38rQ... through a router account that ended where it started, so the name is a guess too.
  assert.ok(r.flags.includes('PAYER_UNCERTAIN'));
  assert.deepEqual(settle(i, r).refunds, [{ to: pool, signed: false, amount: '0.999998', signature: MAIN_SIG, uncertain: true, fromSigned: false }]);
});

// The same mainnet swap fetched with encoding "json": 6 static keys, 36 more loaded from lookup tables.
test('raw v0 json: balances of accounts loaded from lookup tables are counted', () => {
  const raw = balanceDeltas(fixture('mainnet-usdg-swap-raw.json'));
  const parsed = balanceDeltas(mainTx());
  assert.equal(raw.get('C9jjhzojE16zJ296tEPinA35rB1okyMVspE7FnR4idMf')?.get('SOL')?.delta, 71031775n);
  const flat = (m) => [...m].flatMap(([o, a]) => [...a].map(([k, v]) => `${o} ${k} ${v.delta}`)).sort();
  assert.deepEqual(flat(raw), flat(parsed));
});

test('signers: the swap was signed by the wallet that received USDC, in both encodings', () => {
  for (const tx of [mainTx(), fixture('mainnet-usdg-swap-raw.json')]) {
    assert.deepEqual([...signers(tx)], ['38rQQdnYpBdJNLhJ1PjDvkFz9uuBPqssTURYPDy1gopg']);
  }
});

// Devnet, 2026-12-17: two small SOL payments, each sent by FRIEND with RELAYER as fee payer, and RELAYER
// paying rent for a new token account of FRIEND's in the same transaction (what a gasless wallet does
// on a first payment). The rent was 0.000754475 SOL for a 165-byte token account that day.
const relay = fixture('devnet-relay-run.json');
const relayInvoice = (id) => structuredClone(relay.invoices.find((i) => i.id === id));
const relayTxs = (id) => relay.signatures[relayInvoice(id).reference].map((s) => ({ signature: s.signature, tx: relay.transactions[s.signature] }));

test('relayed SOL larger than the rent: the sender is named', () => {
  const r = classify(relayInvoice('R-SMALL'), relayTxs('R-SMALL'));
  assert.equal(r.status, 'OVERPAID');
  assert.equal(r.payments[0].from, FRIEND);
  assert.equal(r.payments[0].feePayer, RELAYER);
});

test('relayed SOL smaller than what the relayer spent: the refund goes to the sender, not the relayer', () => {
  const i = relayInvoice('R-TINY');
  const txs = relayTxs('R-TINY');
  // The relayer lost more SOL than the payer in this transaction, which is what used to fool the guess.
  const deltas = balanceDeltas(txs[0].tx);
  assert.ok(deltas.get(RELAYER).get('SOL').delta < deltas.get(FRIEND).get('SOL').delta);
  const r = classify(i, txs);
  assert.equal(r.status, 'OVERPAID');
  assert.equal(r.payments[0].from, FRIEND);
  assert.deepEqual(settle(i, r).refunds.map((f) => [f.to, f.amount]), [[FRIEND, '0.0001']]);
  assert.equal(toCsv([r]).trim().split('\n')[1].split(',')[8], FRIEND);
});

test('a SOL payment with no system transfer to the recipient falls back to the largest drop', () => {
  const tx = structuredClone(relayTxs('R-TINY')[0].tx);
  tx.transaction.message.instructions = tx.transaction.message.instructions.filter((ix) => ix.parsed?.type !== 'transfer');
  const r = classify(relayInvoice('R-TINY'), [{ signature: 'x', tx }]);
  assert.equal(r.payments[0].from, RELAYER);
});

// Real mainnet transaction from bench/mainnet/sample.json: a program moves 22.65 USDC to one
// merchant out of five deposit accounts, none of whose owners signed.
test('a payment funded from several accounts names all of them and holds the refund', () => {
  const sample = JSON.parse(readFileSync(new URL('../bench/mainnet/sample.json', import.meta.url), 'utf8'));
  const l = sample.labels.find((x) => x.signature.startsWith('5PiCthJa9q'));
  const i = { id: 'M-017', recipient: l.recipient, token: 'USDC', mint: sample.mint, decimals: 6, amount: '22.649999' };
  const r = classify(i, [{ signature: l.signature, tx: sample.transactions[l.signature] }]);
  assert.ok(r.flags.includes('SEVERAL_SOURCES'));
  assert.deepEqual([...r.payments[0].sources].sort(), [...l.payers].sort());
  const payerColumn = toCsv([r]).trim().split('\n')[1].split(',')[8].split(' ');
  assert.deepEqual(payerColumn.sort(), [...l.payers].sort());
  const s = settle(i, r);
  assert.equal(s.refunds[0].signed, false);
  assert.deepEqual([...s.refunds[0].sources].sort(), [...l.payers].sort());
});

import { synthTx } from './synth.js';

const usdcInv = (recipient, amount) => ({ id: 'X-1', recipient, token: 'USDC', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6, amount });

test('synthetic: a second transfer to someone else in the same transaction is not a source of the payment', () => {
  const tx = synthTx(['walletA', 'walletB'], [['walletA', 'merchant', 10_000_000], ['walletB', 'other', 12_000_000]]);
  const i = usdcInv('merchant', '9');
  const r = classify(i, [{ signature: 's', tx }]);
  assert.equal(r.payments[0].from, 'walletA');
  assert.equal(r.payments[0].sources, undefined);
  assert.ok(!r.flags.includes('SEVERAL_SOURCES'));
  assert.equal(toCsv([r]).trim().split('\n')[1].split(',')[8], 'walletA');
  assert.deepEqual(settle(i, r).refunds, [{ to: 'walletA', signed: true, amount: '1', signature: 's' }]);
});

test('synthetic: two signing wallets pay the same merchant in one transaction, both named, refund held', () => {
  const tx = synthTx(['walletA', 'walletB'], [['walletA', 'merchant', 6_000_000], ['walletB', 'merchant', 5_000_000]]);
  const i = usdcInv('merchant', '10');
  const r = classify(i, [{ signature: 's', tx }]);
  assert.deepEqual(r.payments[0].sources, ['walletA', 'walletB']);
  assert.ok(r.flags.includes('SEVERAL_SOURCES'));
  assert.ok(!r.flags.includes('PAYER_NOT_SIGNER'));
  assert.equal(settle(i, r).refunds[0].signed, false);
});

test('synthetic: a payment through a router plus an unrelated transfer gives no refund address', () => {
  const tx = synthTx(['walletA', 'walletB'], [['walletA', 'router', 10_000_000], ['router', 'merchant', 10_000_000], ['walletB', 'other', 12_000_000]]);
  const i = usdcInv('merchant', '9');
  const r = classify(i, [{ signature: 's', tx }]);
  assert.ok(r.flags.includes('PAYER_UNCERTAIN'));
  assert.equal(settle(i, r).refunds[0].signed, false);
});

test('synthetic: routed 10 plus a direct 1 from B does not send B the whole excess', () => {
  const tx = synthTx(['walletA', 'walletB'], [['walletA', 'router', 10_000_000], ['router', 'merchant', 10_000_000], ['walletB', 'merchant', 1_000_000]]);
  const i = usdcInv('merchant', '9');
  const r = classify(i, [{ signature: 's', tx }]);
  assert.ok(r.flags.includes('PAYER_UNCERTAIN'));
  assert.ok(settle(i, r).refunds.every((f) => !f.signed));
});

test('synthetic: a zero-amount transfer to the merchant is not a source', () => {
  const tx = synthTx(['walletA', 'walletB'], [['walletA', 'merchant', 10_000_000], ['walletB', 'merchant', 0], ['walletB', 'other', 2_000_000]]);
  const i = usdcInv('merchant', '9');
  const r = classify(i, [{ signature: 's', tx }]);
  assert.equal(r.payments[0].from, 'walletA');
  assert.deepEqual(settle(i, r).refunds, [{ to: 'walletA', signed: true, amount: '1', signature: 's' }]);
});
