import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

// A local JSON-RPC node that answers from a recorded run and counts what it was asked.
async function node(run) {
  const calls = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { id, method, params: [arg] } = JSON.parse(body);
      calls.push(method);
      const result =
        method === 'getAccountInfo' ? run.mints?.[arg] ?? { value: null }
        : method === 'getEpochInfo' ? run.epochInfo
        : method === 'getTransaction' ? run.transactions[arg] ?? null
        : run.signatures[arg] ?? [];
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => server.close() };
}

function cli(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CLI, ...args], { cwd }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout)));
  });
}

test('cli create --mint reads the mint once and asks for the grossed-up amount', async (t) => {
  const run = fixture('devnet-token-run.json');
  const rpc = await node(run);
  const dir = mkdtempSync(join(tmpdir(), 'solpay-'));
  t.after(() => { rpc.close(); rmSync(dir, { recursive: true, force: true }); });

  const out = await cli(['create', '--id', 'X-1', '--to', run.invoices[0].recipient, '--amount', '25',
    '--mint', 'HXUEXtr3qe5VZ5CDu1c6AJ4aZCAdcVudtK8EY6UZWDra', '--token', 'tFEE', '--rpc', rpc.url], dir);
  assert.match(out, /the link asks for 25\.252526 so that 25 arrives/);
  assert.match(out, /amount=25\.252526&spl-token=HXUEXtr3/);
  assert.deepEqual(rpc.calls, ['getAccountInfo', 'getEpochInfo']);
  assert.equal(JSON.parse(readFileSync(join(dir, 'invoices.json'), 'utf8'))[0].amount, '25');
});

test('cli check --csv and due on the Circle devnet USDC run', async (t) => {
  const run = fixture('devnet-usdc-run.json');
  const rpc = await node(run);
  const dir = mkdtempSync(join(tmpdir(), 'solpay-'));
  t.after(() => { rpc.close(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'invoices.json'), JSON.stringify(run.invoices));

  const check = await cli(['check', '--csv', 'report.csv', '--rpc', rpc.url], dir);
  assert.match(check, /C-EXACT\s+PAID/);
  assert.match(check, /C-DEPOSIT\s+PAID .* SPLIT_PAYMENT/);
  assert.match(check, /C-TWO\s+OVERPAID\s+1 USDC\s+1\.7\s+0\.7/);
  const row = readFileSync(join(dir, 'report.csv'), 'utf8').split('\n').find((l) => l.startsWith('C-TWO'));
  assert.ok(!row.includes('7saFJ3wd'), 'payer column must not name the fee payer');

  const due = await cli(['due', '--rpc', rpc.url], dir);
  assert.match(due, /refund 0\.5 to HyQ1A4iXetcko2NPPJidQJ9DjhFaWD6Kse4izJDPbYMJ/);
  assert.match(due, /refund 0\.2 to 3AqVK4whPfnCCJ52hJvoHZ46MPsa8oRZaqaDgPtsipNX/);
});

test('cli due warns when the refund address did not sign the payment', async (t) => {
  const sig = '2rJds6DekERyFEto7F3G1kXXTDJ4H2e8fKQNQB3hU9YYKUNhg338r2eFzLbsjsNY2oJ1ePN2Rrc8QQdoxVPtbuzG';
  // No reference in a swap: the payment is attached by signature.
  const run = { signatures: {}, transactions: { [sig]: fixture('mainnet-usdg-swap.json') } };
  const rpc = await node(run);
  const dir = mkdtempSync(join(tmpdir(), 'solpay-'));
  t.after(() => { rpc.close(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'invoices.json'), JSON.stringify([{
    id: 'S-1', cluster: 'mainnet-beta', recipient: '38rQQdnYpBdJNLhJ1PjDvkFz9uuBPqssTURYPDy1gopg', token: 'USDC',
    mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6, amount: '4', reference: 'CdWmvMm9nkW4p8DPsEc1XLVdvNg5w86ixK6RvVymDEEi', attached: [sig],
  }]));

  const due = await cli(['due', '--rpc', rpc.url], dir);
  assert.doesNotMatch(due, /refund 0\.999998 to /);
  assert.match(due, /refund 0\.999998, confirm the destination first/);
  assert.match(due, /candidate EPUHjseXG3izk3MVUJ1PcyWT9xeBhtAnq8gUpq3j8Uni did not sign this transaction/);
  const check = await cli(['check', '--rpc', rpc.url], dir);
  assert.match(check, /S-1\s+OVERPAID .* PAYER_NOT_SIGNER/);
});

test('cli inspect marks the accounts that signed', async (t) => {
  const sig = '2rJds6DekERyFEto7F3G1kXXTDJ4H2e8fKQNQB3hU9YYKUNhg338r2eFzLbsjsNY2oJ1ePN2Rrc8QQdoxVPtbuzG';
  const rpc = await node({ transactions: { [sig]: fixture('mainnet-usdg-swap.json') }, signatures: {} });
  t.after(() => rpc.close());
  const out = await cli(['inspect', sig, '--cluster', 'mainnet-beta', '--rpc', rpc.url]);
  const line = (owner, asset) => out.split('\n').find((l) => l.includes(owner) && l.includes(asset));
  assert.match(line('38rQQdnYpBdJNLhJ1PjDvkFz9uuBPqssTURYPDy1gopg', 'USDC'), /\+4\.999998 USDC .*signed$/);
  assert.doesNotMatch(line('EPUHjseXG3izk3MVUJ1PcyWT9xeBhtAnq8gUpq3j8Uni', 'USDC'), /signed/);
});

test('cli due on a routed payment says the source is a guess, with no refund line', async (t) => {
  const { synthTx } = await import('./synth.js');
  const tx = synthTx(['walletA', 'walletB'], [['walletA', 'router', 10_000_000], ['router', 'merchant', 10_000_000], ['walletB', 'other', 12_000_000]]);
  const rpc = await node({ signatures: {}, transactions: { s1: tx } });
  const dir = mkdtempSync(join(tmpdir(), 'solpay-'));
  t.after(() => { rpc.close(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'invoices.json'), JSON.stringify([{ id: 'X-1', cluster: 'mainnet-beta', recipient: 'merchant', token: 'USDC',
    mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6, amount: '9', reference: 'CdWmvMm9nkW4p8DPsEc1XLVdvNg5w86ixK6RvVymDEEi', attached: ['s1'] }]));
  const due = await cli(['due', '--rpc', rpc.url], dir);
  assert.doesNotMatch(due, /refund 1 to /);
  assert.match(due, /refund 1, confirm the destination first/);
  assert.match(due, /source could not be confirmed/);
});

async function synthDue(t, signed, moves, amount, mutate = (tx) => tx) {
  const { synthTx } = await import('./synth.js');
  const rpc = await node({ signatures: {}, transactions: { s1: mutate(synthTx(signed, moves)) } });
  const dir = mkdtempSync(join(tmpdir(), 'solpay-'));
  t.after(() => { rpc.close(); rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, 'invoices.json'), JSON.stringify([{ id: 'X-1', cluster: 'mainnet-beta', recipient: 'merchant', token: 'USDC',
    mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals: 6, amount, reference: 'CdWmvMm9nkW4p8DPsEc1XLVdvNg5w86ixK6RvVymDEEi', attached: ['s1'] }]));
  return cli(['due', '--rpc', rpc.url], dir);
}

test('cli due (synthetic): B passes on 10 from A plus 1 of its own, no refund of 2 to B', async (t) => {
  const due = await synthDue(t, ['walletA', 'walletB'], [['walletA', 'walletB', 10_000_000], ['walletB', 'merchant', 11_000_000]], '9');
  assert.doesNotMatch(due, /refund \S+ to /);
  assert.match(due, /confirm the destination first/);
});

test('cli due (synthetic): a router that also sends elsewhere still gets no refund line', async (t) => {
  const due = await synthDue(t, ['walletA', 'router'], [['walletA', 'router', 10_000_000], ['router', 'merchant', 10_000_000], ['router', 'other', 12_000_000]], '9');
  assert.doesNotMatch(due, /refund \S+ to /);
  assert.match(due, /confirm the destination first/);
});

test('cli due (synthetic): money through a token account opened and closed in the same transaction gets no refund line', async (t) => {
  // The temporary account is in neither balance list, the way a create-transfer-close account isn't.
  const closeTemp = (tx) => {
    for (const k of ['preTokenBalances', 'postTokenBalances']) tx.meta[k] = tx.meta[k].filter((b) => b.owner !== 'temp');
    return tx;
  };
  const due = await synthDue(t, ['walletA', 'router'], [['walletA', 'temp', 10_000_000], ['temp', 'router', 10_000_000], ['router', 'merchant', 10_000_000], ['router', 'other', 12_000_000]], '9', closeTemp);
  assert.doesNotMatch(due, /refund \S+ to /);
  assert.match(due, /confirm the destination first/);
});

test('cli due (synthetic): the source received tokens in an account it opened and closed in the same transaction, no refund line', async (t) => {
  const tempOfRouter = (tx) => {
    for (const k of ['preTokenBalances', 'postTokenBalances']) tx.meta[k] = tx.meta[k].filter((b) => b.owner !== 'routerD');
    tx.transaction.message.instructions.unshift({ program: 'spl-token', parsed: { type: 'initializeAccount3',
      info: { account: 'routerD-usdc', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', owner: 'router' } } });
    return tx;
  };
  const due = await synthDue(t, ['walletA', 'router'], [['walletA', 'routerD', 10_000_000], ['router', 'merchant', 10_000_000], ['routerD', 'other', 10_000_000]], '9', tempOfRouter);
  assert.doesNotMatch(due, /refund \S+ to /);
  assert.match(due, /confirm the destination first/);
});

test('cli due (synthetic): an account whose owner changed inside the transaction gets no refund line', async (t) => {
  const handedOver = (tx) => {
    for (const k of ['preTokenBalances', 'postTokenBalances']) tx.meta[k] = tx.meta[k].filter((b) => b.owner !== 'tempD');
    tx.transaction.message.instructions.unshift(
      { program: 'spl-token', parsed: { type: 'initializeAccount3', info: { account: 'tempD-usdc', mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', owner: 'walletA' } } },
      { program: 'spl-token', parsed: { type: 'setAuthority', info: { account: 'tempD-usdc', authorityType: 'accountOwner', newAuthority: 'router', authority: 'walletA' } } },
    );
    return tx;
  };
  const due = await synthDue(t, ['walletA', 'router'], [['walletA', 'tempD', 10_000_000], ['tempD', 'merchant', 10_000_000]], '9', handedOver);
  assert.doesNotMatch(due, /refund \S+ to /);
  assert.match(due, /confirm the destination first/);
});
