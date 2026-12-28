import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { replayNode, devnetSet, mainnetSet, runCheck, score, parseCsv, versionSrc, VERSIONS } from '../bench/run.mjs';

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
