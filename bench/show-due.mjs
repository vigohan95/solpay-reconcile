#!/usr/bin/env node
// Prints what one release's `due` says for some of the overpaid mainnet invoices, as a merchant would see it.
// Usage: node bench/show-due.mjs <release, e.g. 0.4.0, or "now"> <invoice id>...
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { VERSIONS, mainnetSet, overpaid, replayNode, versionSrc } from './run.mjs';

const [release, ...ids] = process.argv.slice(2);
const v = VERSIONS.find((x) => x.version === release);
if ((!v && release !== 'now') || !ids.length) {
  console.error('usage: node bench/show-due.mjs <release|now> <invoice id>...');
  process.exit(2);
}
const src = v ? versionSrc(v.commit) : fileURLToPath(new URL('../src/', import.meta.url));
const set = overpaid(mainnetSet());
const invoices = set.invoices.filter((i) => ids.includes(i.id));
const node = await replayNode(set.run);
const dir = mkdtempSync(join(tmpdir(), 'solpay-show-'));
try {
  writeFileSync(join(dir, 'invoices.json'), JSON.stringify(invoices));
  const out = await new Promise((ok, fail) => execFile(process.execPath, [join(src, 'cli.js'), 'due', '--file', join(dir, 'invoices.json'), '--rpc', node.url],
    { windowsHide: true }, (err, stdout, stderr) => (err ? fail(new Error(stderr || err.message)) : ok(stdout))));
  process.stdout.write(out);
} finally {
  node.close();
  rmSync(dir, { recursive: true, force: true });
}
