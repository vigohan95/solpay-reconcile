#!/usr/bin/env node
// Runs every released version's own CLI, taken from git history, against recorded RPC answers,
// and counts the invoices it gets wrong. Usage: node bench/run.mjs [--json]
import { createServer } from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { label } from './fetch-mainnet.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));

export const VERSIONS = [
  { version: '0.1.0', commit: '6cc93e6' },
  { version: '0.2.0', commit: '1e9a2a7' },
  { version: '0.3.0', commit: '91b923d' },
  { version: '0.3.1', commit: '7300e2a' },
  { version: '0.4.0', commit: '58deee3' },
  { version: '0.4.1', commit: 'd1adc4e' },
  { version: '0.4.2', commit: 'b213e0d' },
  { version: '0.4.3', commit: '82a4264' },
  { version: '0.5.0', commit: 'e55c1ef' },
];

/** The four devnet runs merged into one node, with what I sent for each invoice. */
export function devnetSet() {
  const run = { signatures: {}, transactions: {}, mints: {}, epochInfo: null };
  const invoices = [];
  const truth = read('bench/truth-devnet.json').invoices;
  for (const name of [...new Set(truth.map((t) => t.fixture))]) {
    const f = read(`test/fixtures/${name}.json`);
    Object.assign(run.signatures, f.signatures);
    Object.assign(run.transactions, f.transactions);
    Object.assign(run.mints, f.mints ?? {});
    // The token runs read the fee at their own epoch; both are on devnet within a day.
    run.epochInfo ??= f.epochInfo ?? null;
    invoices.push(...f.invoices.filter((i) => truth.some((t) => t.id === i.id)));
  }
  return { name: 'devnet', run, invoices, truth };
}

/**
 * Mainnet USDC payments from bench/mainnet/sample.json, each as an invoice for exactly what
 * arrived, attached by signature. Truth comes from the transfer instructions.
 */
export function mainnetSet() {
  const s = read('bench/mainnet/sample.json');
  const kinds = { 'fee-paid-by-other': ['third-party'], 'self-paid': ['self-paid'], 'several-payers': ['several-payers'], 'authority-not-signer': ['not-signed'] };
  const invoices = [];
  const truth = [];
  // Labels are recomputed from the stored transactions, so a change to label() reaches old samples too.
  s.labels.map((l) => ({ signature: l.signature, ...label(s.transactions[l.signature]) })).filter((l) => !l.skip).forEach((l, n) => {
    const id = `M-${String(n + 1).padStart(3, '0')}`;
    const amount = (Number(l.amount) / 1e6).toFixed(6).replace(/\.?0+$/, '');
    invoices.push({
      id, cluster: 'mainnet-beta', recipient: l.recipient, token: 'USDC', mint: s.mint, decimals: 6, amount,
      // Not on chain: the payment is linked by signature, as `attach` does for a transfer without the reference.
      reference: `Ref${id.slice(2)}${'1'.repeat(40)}`.slice(0, 44),
      attached: [l.signature],
    });
    truth.push({ id, status: 'PAID', received: amount, payers: l.payers, categories: kinds[l.kind], kind: l.kind, signature: l.signature, ...(l.kind === 'authority-not-signer' && { flag: 'PAYER_NOT_SIGNER' }) });
  });
  return { name: 'mainnet', run: { signatures: {}, transactions: s.transactions, mints: s.mints, epochInfo: s.epochInfo }, invoices, truth };
}

/** A JSON-RPC node that answers from recorded responses, paging signature lists like a real one. */
export async function replayNode(run) {
  const answer = (method, [arg, opts = {}]) => {
    if (method === 'getTransaction') return run.transactions[arg] ?? null;
    if (method === 'getAccountInfo') return run.mints?.[arg] ?? { value: null };
    if (method === 'getEpochInfo') return run.epochInfo;
    if (method === 'getSignaturesForAddress') {
      let list = run.signatures[arg] ?? [];
      if (opts.before) list = list.slice(list.findIndex((s) => s.signature === opts.before) + 1);
      if (opts.until) { const i = list.findIndex((s) => s.signature === opts.until); if (i >= 0) list = list.slice(0, i); }
      return list.slice(0, opts.limit ?? 1000);
    }
    throw new Error(`replay node: no recording for ${method}`);
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const { id, method, params } = JSON.parse(body);
      let out;
      try { out = { jsonrpc: '2.0', id, result: answer(method, params) }; } catch (e) { out = { jsonrpc: '2.0', id, error: { code: -32601, message: e.message } }; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(out));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}

/** src/ of a commit, unpacked once under the temp dir. */
export function versionSrc(commit) {
  const dir = join(tmpdir(), 'solpay-bench', commit);
  if (!existsSync(join(dir, 'src', 'cli.js'))) {
    const git = (...a) => execFileSync('git', a, { cwd: ROOT, windowsHide: true, maxBuffer: 1 << 26 });
    for (const f of [...git('ls-tree', '-r', '--name-only', commit, 'src').toString().trim().split(/\r?\n/), 'package.json']) {
      mkdirSync(join(dir, f, '..'), { recursive: true });
      writeFileSync(join(dir, f), git('show', `${commit}:${f}`));
    }
  }
  return join(dir, 'src');
}

export function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (c !== '\r') cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

/** `check --csv` of the CLI in `srcDir`, against a replay of `set`. */
export async function runCheck(srcDir, set) {
  const node = await replayNode(set.run);
  const dir = mkdtempSync(join(tmpdir(), 'solpay-bench-run-'));
  try {
    writeFileSync(join(dir, 'invoices.json'), JSON.stringify(set.invoices));
    await new Promise((ok, fail) => execFile(process.execPath,
      [join(srcDir, 'cli.js'), 'check', '--file', join(dir, 'invoices.json'), '--rpc', node.url, '--csv', join(dir, 'out.csv')],
      { windowsHide: true, maxBuffer: 1 << 26 }, (err, _o, stderr) => (err ? fail(new Error(stderr || err.message)) : ok())));
    return parseCsv(readFileSync(join(dir, 'out.csv'), 'utf8'));
  } finally {
    node.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Per category: how many invoices, and which ones got a wrong status, amount or payer column. */
export function score(rows, truth) {
  const out = {};
  for (const t of truth) {
    const r = rows.find((x) => x.invoice === t.id);
    const why = [];
    if (!r) why.push('missing');
    else {
      if (r.status !== t.status) why.push(`status ${r.status}`);
      if (Number(r.received) !== Number(t.received)) why.push(`received ${r.received}`);
      const named = r.payer ? r.payer.split(' ') : [];
      // Money that left an account nobody signed for: the only right answer is to hold the refund and ask.
      if (t.flag) { if (!r.flags.split(' ').includes(t.flag)) why.push(`no ${t.flag}, payer ${named.map((p) => p.slice(0, 8)).join(' ')}`); }
      else if (named.length !== t.payers.length || !t.payers.every((p) => named.includes(p))) why.push(`payer ${named.map((p) => p.slice(0, 8)).join(' ')}`);
    }
    for (const c of t.categories) {
      out[c] ??= { n: 0, wrong: [] };
      out[c].n++;
      if (why.length) out[c].wrong.push({ id: t.id, why: why.join(', ') });
    }
  }
  return out;
}

async function main() {
  const sets = [devnetSet()];
  if (existsSync(join(ROOT, 'bench/mainnet/sample.json'))) sets.push(mainnetSet());
  const versions = [...VERSIONS.map((v) => ({ ...v, src: versionSrc(v.commit) })), { version: 'working tree', commit: null, src: join(ROOT, 'src') }];
  const results = [];
  for (const v of versions) {
    const row = { version: v.version, commit: v.commit, sets: {} };
    for (const set of sets) row.sets[set.name] = score(await runCheck(v.src, set), set.truth);
    results.push(row);
  }
  if (process.argv.includes('--json')) { console.log(JSON.stringify(results, null, 1)); return; }
  for (const set of sets) {
    const cats = [...new Set(results.flatMap((r) => Object.keys(r.sets[set.name])))];
    console.log(`\n${set.name}: wrong invoices / invoices in the category`);
    console.log(['version', ...cats].map((c) => c.padEnd(16)).join(''));
    for (const r of results) console.log([r.version, ...cats.map((c) => { const x = r.sets[set.name][c]; return `${x.wrong.length}/${x.n}`; })].map((c) => c.padEnd(16)).join(''));
    const now = results.at(-1).sets[set.name];
    for (const c of cats) for (const w of now[c].wrong) console.log(`  still wrong, ${c}: ${w.id} (${w.why})`);
  }
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) await main();
