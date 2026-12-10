import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { encode, decode, isAddress } from '../src/base58.js';
import { toBaseUnits, fromBaseUnits, TOKENS } from '../src/tokens.js';
import { createInvoice, payUrl, newReference } from '../src/invoice.js';
import { classify, balanceDeltas, withheld, toCsv } from '../src/reconcile.js';
import { makeRpc } from '../src/rpc.js';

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

test('a withheld Token-2022 transfer fee shows up as UNDERPAID, not PAID', () => {
  // Synthetic: take the real transfer and make the recipient's post-balance 10 units short,
  // which is what a transfer fee does (the sender is still debited the full amount).
  const tx = devTx();
  const post = tx.meta.postTokenBalances.find((b) => b.owner === DEV_TO);
  post.uiTokenAmount.amount = String(BigInt(post.uiTokenAmount.amount) - 10n);
  const r = classify(inv(), [{ signature: DEV_SIG, tx }]);
  assert.equal(r.status, 'UNDERPAID');
  assert.equal(r.difference, '-0.00001');
  assert.equal(r.feeWithheld, '0.00001');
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
