import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classify } from '../src/reconcile.js';
import { gather } from '../src/lookup.js';
import { txCache } from '../src/cache.js';

const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const root = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const run = JSON.parse(root('test/fixtures/devnet-reference-run.json'));
const invoice = (id) => structuredClone(run.invoices.find((i) => i.id === id));

// Answers from the recorded devnet run. `edit` changes the signature list before it is returned.
const recorded = (calls, edit = (list) => list) => async (method, [arg]) => {
  calls.push(method);
  if (method === 'getTransaction') return run.transactions[arg] ?? null;
  return edit(structuredClone(run.signatures[arg] ?? []));
};

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'solpay-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('cache: the second check of a 60-payment invoice asks only for the signature list', async (t) => {
  const cache = txCache(tmp(t));
  const inv = invoice('INV-DRIP');
  const first = [], second = [];
  const a = classify(inv, await gather(recorded(first), inv, { cache }));
  const b = classify(inv, await gather(recorded(second), inv, { cache }));
  assert.equal(first.length, 61);
  assert.deepEqual(second, ['getSignaturesForAddress']);
  assert.deepEqual(b, a);
  assert.equal(b.status, 'PAID');
});

test('cache: a transaction the node calls confirmed is not written, and is written once it is finalized', async (t) => {
  const dir = tmp(t);
  const cache = txCache(dir);
  const inv = invoice('INV-EXACT');
  const sig = run.signatures[inv.reference][0].signature;
  const confirmed = (list) => list.map((s) => ({ ...s, confirmationStatus: 'confirmed' }));

  const calls = [];
  await gather(recorded(calls, confirmed), inv, { cache });
  assert.equal(existsSync(join(dir, 'devnet', `${sig}.json`)), false);
  await gather(recorded(calls), inv, { cache });
  assert.equal(calls.filter((m) => m === 'getTransaction').length, 2);
  assert.equal(existsSync(join(dir, 'devnet', `${sig}.json`)), true);
  await gather(recorded(calls), inv, { cache });
  assert.equal(calls.filter((m) => m === 'getTransaction').length, 2);
});

test('cache: a signature list without confirmationStatus writes nothing', async (t) => {
  const dir = tmp(t);
  const inv = invoice('INV-EXACT');
  const bare = (list) => list.map(({ confirmationStatus, ...s }) => s);
  await gather(recorded([], bare), inv, { cache: txCache(dir) });
  assert.equal(existsSync(join(dir, 'devnet')), false);
});

test('cache: a pruned transaction is asked for again on the next run', async (t) => {
  const dir = tmp(t);
  const cache = txCache(dir);
  const inv = invoice('INV-EXACT');
  const sig = run.signatures[inv.reference][0].signature;
  const pruned = async (method, [arg]) => (method === 'getTransaction' ? null : structuredClone(run.signatures[arg]));

  assert.deepEqual(classify(inv, await gather(pruned, inv, { cache })).flags, ['TX_NOT_AVAILABLE']);
  assert.equal(existsSync(join(dir, 'devnet', `${sig}.json`)), false);
  // Same cache, now a node that still has the transaction.
  assert.equal(classify(inv, await gather(recorded([]), inv, { cache })).status, 'PAID');
});

test('cache: files are per cluster and hold the jsonParsed response as returned', async (t) => {
  const dir = tmp(t);
  const cache = txCache(dir);
  const inv = invoice('INV-EXACT');
  const sig = run.signatures[inv.reference][0].signature;
  const live = classify(inv, await gather(recorded([]), inv, { cache }));
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'devnet', `${sig}.json`), 'utf8')), run.transactions[sig]);

  const calls = [];
  const cached = classify(inv, await gather(recorded(calls), inv, { cache }));
  assert.deepEqual(calls, ['getSignaturesForAddress']);
  assert.deepEqual(cached, live);

  // Same signature asked for on another cluster: the devnet file does not answer.
  const other = [];
  await gather(recorded(other), { ...inv, cluster: 'mainnet-beta' }, { cache });
  assert.deepEqual(other, ['getSignaturesForAddress', 'getTransaction']);

  // A file that holds some other transaction is not trusted.
  const wrong = run.signatures[invoice('INV-SHORT').reference][0].signature;
  writeFileSync(join(dir, 'devnet', `${sig}.json`), JSON.stringify(run.transactions[wrong]));
  assert.equal(cache.get('devnet', sig), null);
});

// 2026-12-17 devnet: the relayer lost more SOL than the payer, so only the parsed transfer names the payer.
const relay = JSON.parse(root('test/fixtures/devnet-relay-run.json'));
const relayRpc = (calls) => async (method, [arg]) => {
  calls.push(method);
  return method === 'getTransaction' ? relay.transactions[arg] ?? null : structuredClone(relay.signatures[arg] ?? []);
};

test('cache: the relayed payment still names the sender when read back from disk', async (t) => {
  const cache = txCache(tmp(t));
  const inv = structuredClone(relay.invoices.find((i) => i.id === 'R-TINY'));
  const live = classify(inv, await gather(relayRpc([]), inv, { cache }));
  const calls = [];
  const cached = classify(inv, await gather(relayRpc(calls), inv, { cache }));
  assert.deepEqual(calls, ['getSignaturesForAddress']);
  assert.notEqual(live.payments[0].from, live.payments[0].feePayer);
  assert.equal(cached.payments[0].from, live.payments[0].from);
});

test('cache: a file that is not a whole jsonParsed transaction is fetched again, not trusted', async (t) => {
  const dir = tmp(t);
  const cache = txCache(dir);
  const inv = invoice('INV-EXACT');
  const sig = run.signatures[inv.reference][0].signature;
  const path = join(dir, 'devnet', `${sig}.json`);
  const good = run.transactions[sig];
  await gather(recorded([]), inv, { cache });

  // The same transaction as `encoding: "json"` returns it: account keys are plain strings, nothing parsed.
  const raw = structuredClone(good);
  raw.transaction.message.accountKeys = raw.transaction.message.accountKeys.map((k) => k.pubkey);
  // Shapes that would get past a key check and then crash the balance or payer code.
  const noInstructions = structuredClone(good);
  delete noInstructions.transaction.message.instructions;
  const shortBalances = structuredClone(good);
  shortBalances.meta.preBalances = [];
  const bads = [raw, { transaction: good.transaction }, noInstructions, shortBalances];
  for (const bad of ['{"transaction":', ...bads.map((b) => JSON.stringify(b))]) {
    writeFileSync(path, bad);
    const calls = [];
    assert.equal(classify(inv, await gather(recorded(calls), inv, { cache })).status, 'PAID');
    assert.deepEqual(calls, ['getSignaturesForAddress', 'getTransaction']);
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), good);
  }
  cache.put('devnet', sig, raw);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), good);
});

test('cache: a payment that arrives after the first run is still found', async (t) => {
  const cache = txCache(tmp(t));
  const inv = invoice('INV-DUP');
  const olderOnly = (list) => list.slice(1);
  assert.equal(classify(inv, await gather(recorded([], olderOnly), inv, { cache })).status, 'PAID');

  const calls = [];
  const r = classify(inv, await gather(recorded(calls), inv, { cache }));
  assert.deepEqual(calls, ['getSignaturesForAddress', 'getTransaction']);
  assert.equal(r.status, 'OVERPAID');
  assert.ok(r.flags.includes('DUPLICATE_PAYMENT'));
});

test('cache: an attached signature has no status in any list, so it is fetched every run', async (t) => {
  const dir = tmp(t);
  const cache = txCache(dir);
  const inv = invoice('INV-NOREF');
  const calls = [];
  await gather(recorded(calls), inv, { cache });
  await gather(recorded(calls), inv, { cache });
  assert.equal(calls.filter((m) => m === 'getTransaction').length, 2);
  assert.equal(existsSync(join(dir, 'devnet', `${inv.attached[0]}.json`)), false);
});

test('cache: a name that is not a signature never becomes a path', (t) => {
  const dir = tmp(t);
  const cache = txCache(join(dir, 'c'));
  // Whole transactions, so only the name check can stop them.
  const whole = (sig) => {
    const tx = structuredClone(run.transactions[run.signatures[invoice('INV-EXACT').reference][0].signature]);
    tx.transaction.signatures[0] = sig;
    return tx;
  };
  cache.put('devnet', '../../escape', whole('../../escape'));
  cache.put('../up', 'x'.repeat(88), whole('x'.repeat(88)));
  assert.equal(existsSync(join(dir, 'escape.json')), false);
  assert.equal(existsSync(join(dir, 'up')), false);
  assert.equal(existsSync(join(dir, 'c')), false);
  writeFileSync(join(dir, 'escape.json'), JSON.stringify(whole('../../escape')));
  assert.equal(cache.get('devnet', '../../escape'), null);
  mkdirSync(join(dir, 'up'));
  writeFileSync(join(dir, 'up', `${'x'.repeat(88)}.json`), JSON.stringify(whole('x'.repeat(88))));
  assert.equal(cache.get('../up', 'x'.repeat(88)), null);
});

test('cache: a write that fails, cleanup included, only costs a fetch next time', async (t) => {
  const dir = tmp(t);
  const inv = invoice('INV-EXACT');
  const sig = run.signatures[inv.reference][0].signature;

  const file = join(dir, 'not-a-dir');
  writeFileSync(file, '');
  assert.equal(classify(inv, await gather(recorded([]), inv, { cache: txCache(file) })).status, 'PAID');

  // A directory where the temp file goes: the write fails and so does removing it.
  const cache = txCache(join(dir, 'c'));
  mkdirSync(join(dir, 'c', 'devnet', `${sig}.json.${process.pid}.tmp`), { recursive: true });
  assert.equal(classify(inv, await gather(recorded([]), inv, { cache })).status, 'PAID');
  assert.equal(existsSync(join(dir, 'c', 'devnet', `${sig}.json`)), false);
  const calls = [];
  assert.equal(classify(inv, await gather(recorded(calls), inv, { cache })).status, 'PAID');
  assert.deepEqual(calls, ['getSignaturesForAddress', 'getTransaction']);
});

test('cache: the directory the README names is git-ignored', () => {
  const [, dir] = root('README.md').match(/check --cache (\S+)/);
  assert.ok(root('.gitignore').split(/\r?\n/).includes(`${dir}/`));
});

// A local JSON-RPC node that answers from the recorded run and counts what it was asked.
async function node() {
  const calls = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { id, method, params: [arg] } = JSON.parse(body);
      calls.push(method);
      const result = method === 'getTransaction' ? run.transactions[arg] ?? null : run.signatures[arg] ?? [];
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => server.close() };
}

function cli(args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CLI, ...args], { cwd }, (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve({ stdout, stderr })));
  });
}

test('cli check --cache: 75 calls the first time, 8 the second, same report', async (t) => {
  const rpc = await node();
  const dir = tmp(t);
  t.after(() => rpc.close());
  writeFileSync(join(dir, 'invoices.json'), JSON.stringify(run.invoices));
  const args = ['check', '--csv', 'report.csv', '--cache', 'txs', '--rpc', rpc.url];

  const first = await cli(args, dir);
  const csv = readFileSync(join(dir, 'report.csv'), 'utf8');
  assert.equal(rpc.calls.length, 75);
  assert.match(first.stderr, /cache: 0 read from txs, 68 fetched/);

  rpc.calls.length = 0;
  const second = await cli(args, dir);
  // 7 signature lists, plus the one attached transaction.
  assert.equal(rpc.calls.filter((m) => m === 'getSignaturesForAddress').length, 7);
  assert.deepEqual(rpc.calls.filter((m) => m !== 'getSignaturesForAddress'), ['getTransaction']);
  assert.match(second.stderr, /cache: 67 read from txs, 1 fetched/);
  assert.equal(second.stdout, first.stdout);
  assert.equal(readFileSync(join(dir, 'report.csv'), 'utf8'), csv);

  // The cache line goes to stderr, so --json stays parseable. `due` reads the same files.
  assert.equal(JSON.parse((await cli(['check', '--json', '--cache', 'txs', '--rpc', rpc.url], dir)).stdout).length, 7);
  assert.match((await cli(['due', '--cache', 'txs', '--rpc', rpc.url], dir)).stderr, /cache: 67 read from txs, 1 fetched/);
});
