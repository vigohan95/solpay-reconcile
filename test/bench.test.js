import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { replayNode, devnetSet, mainnetSet, overpaid, runCheck, runDue, score, scoreDue, parseCsv, versionSrc, VERSIONS } from '../bench/run.mjs';
import { label } from '../bench/fetch-mainnet.mjs';

const HERE = fileURLToPath(new URL('../src/', import.meta.url));
const hasHistory = (() => {
  try { execFileSync('git', ['cat-file', '-e', `${VERSIONS[0].commit}^{commit}`], { stdio: 'ignore', windowsHide: true }); return true; } catch { return false; }
})();

test('replay node pages signatures like a real node: newest first, limit and before', async () => {
  const set = devnetSet();
  const node = await replayNode(set.run);
  try {
    const ask = async (opts) => (await (await fetch(node.url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getSignaturesForAddress', params: ['okchDzCeuW6SCW2FN93CoiyMfoQ8ERz5gveHpWBUSR9', opts] }),
    })).json()).result;
    const first = await ask({ limit: 50 });
    assert.equal(first.length, 50);
    const rest = await ask({ limit: 50, before: first.at(-1).signature });
    assert.equal(rest.length, 10);
    assert.ok(first.at(-1).slot >= rest[0].slot);
  } finally { node.close(); }
});

test('csv parser keeps quoted commas', () => {
  assert.deepEqual(parseCsv('a,b\n"x,1",2\n'), [{ a: 'x,1', b: '2' }]);
});

test('current code: no wrong answer on split, duplicate or third-party invoices', async () => {
  const set = devnetSet();
  const rows = await runCheck(HERE, set);
  const s = score(rows, set.truth);
  assert.deepEqual(s.split, { n: 5, wrong: [] });
  assert.deepEqual(s.duplicate, { n: 2, wrong: [] });
  assert.deepEqual(s['third-party'], { n: 3, wrong: [] });
});

test('0.1.0 from git history misses the end of the 60-part invoice and names the relayers', { skip: !hasHistory && 'no git history' }, async () => {
  const set = devnetSet();
  const s = score(await runCheck(versionSrc(VERSIONS[0].commit), set), set.truth);
  assert.deepEqual(s.split.wrong.map((w) => w.id), ['INV-DRIP']);
  assert.deepEqual(s['third-party'].wrong.map((w) => w.id).sort(), ['C-TWO', 'R-SMALL', 'R-TINY']);
});

test('mainnet sample: relayed USDC payments name the wallet whose USDC left, not the fee payer', async () => {
  const set = mainnetSet();
  const s = score(await runCheck(HERE, set), set.truth);
  assert.ok(s['third-party'].n >= 10);
  assert.deepEqual(s['third-party'].wrong, []);
  assert.deepEqual(s['self-paid'].wrong, []);
  assert.deepEqual(s['not-signed'].wrong, []);
});

test('mainnet sample under 0.1.0 names the fee payer on every relayed payment', { skip: !hasHistory && 'no git history' }, async () => {
  const set = mainnetSet();
  const s = score(await runCheck(versionSrc(VERSIONS[0].commit), set), set.truth);
  assert.equal(s['third-party'].wrong.length, s['third-party'].n);
  assert.deepEqual(s['self-paid'].wrong, []);
});

test('bench modules can be imported by a command that has its own flags', () => {
  const url = new URL('../bench/run.mjs', import.meta.url).href;
  execFileSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(url)})`, '--', '--json'], { windowsHide: true, stdio: 'pipe' });
});

test('recorded mainnet sample keeps no memos, program logs, RPC address or unpicked signatures', () => {
  const sample = JSON.parse(readFileSync(new URL('../bench/mainnet/sample.json', import.meta.url), 'utf8'));
  const pages = JSON.parse(readFileSync(new URL('../bench/mainnet/signature-pages.json', import.meta.url), 'utf8'));
  assert.equal(sample.rpc, undefined);
  assert.equal(pages.rpc, undefined);
  const picked = new Set(sample.labels.map((l) => l.signature));
  for (const list of Object.values(pages.pages)) for (const s of list) {
    assert.ok(picked.has(s.signature), s.signature);
    assert.equal(s.memo, null);
  }
  for (const tx of Object.values(sample.transactions)) {
    assert.equal(tx.meta.logMessages, undefined);
    const all = [...tx.transaction.message.instructions, ...(tx.meta.innerInstructions ?? []).flatMap((g) => g.instructions)];
    for (const ix of all) if (ix.program === 'spl-memo') assert.equal(ix.parsed, '');
  }
});

test('stored mainnet labels match what label() says today', () => {
  const sample = JSON.parse(readFileSync(new URL('../bench/mainnet/sample.json', import.meta.url), 'utf8'));
  for (const l of sample.labels) assert.equal(l.kind, label(sample.transactions[l.signature]).kind, l.signature);
});

test('due on overpaid mainnet invoices: no plain refund line when the source did not sign', async () => {
  const set = overpaid(mainnetSet());
  const now = scoreDue(await runDue(HERE, set), set.truth);
  assert.equal(now['not-signed'].n, 28);
  assert.deepEqual(now['not-signed'].wrong, []);
  assert.deepEqual(now.signed.wrong, []);
  assert.equal(now.signed.n, 200);
});

test('due under 0.4.0 still printed a plain refund address for every unsigned source', { skip: !hasHistory && 'no git history' }, async () => {
  const set = overpaid(mainnetSet());
  const old = scoreDue(await runDue(versionSrc('58deee3'), set), set.truth);
  assert.equal(old['not-signed'].wrong.length, 28);
});

test('current code names every source of a several-source payment, in the CSV and in due', async () => {
  const set = mainnetSet();
  assert.deepEqual(score(await runCheck(HERE, set), set.truth)['several-sources'], { n: 17, wrong: [] });
  const o = overpaid(set);
  assert.deepEqual(scoreDue(await runDue(HERE, o), o.truth)['several-sources'], { n: 17, wrong: [] });
});

test('scoreDue counts an invoice that due never printed as wrong', async () => {
  const o = overpaid(mainnetSet());
  const out = await runDue(HERE, o);
  for (const t of o.truth) if (t.kind === 'authority-not-signer' && t.payers.length === 1) delete out[t.id];
  const s = scoreDue(out, o.truth);
  assert.equal(s['not-signed'].wrong.length, 11);
});
