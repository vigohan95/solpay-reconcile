import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

// Signatures and cluster names come from the invoice file; only these shapes are allowed to name a file.
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const CLUSTER = /^[a-z0-9-]+$/;

// The SOL payer is read from parsed instructions. With `encoding: "json"` the account keys are plain
// strings and that lookup quietly falls back to a guess, so only the jsonParsed shape is kept or read.
// File names fold case on Windows and macOS and base58 does not, so the name alone proves nothing either.
const usable = (tx, sig) =>
  tx?.transaction?.signatures?.[0] === sig &&
  Array.isArray(tx.meta?.preBalances) &&
  Array.isArray(tx.meta?.postBalances) &&
  typeof tx.transaction.message?.accountKeys?.[0]?.pubkey === 'string';

/** Finalized transactions on disk, one file per signature under <dir>/<cluster>/. */
export function txCache(dir) {
  const file = (cluster, sig) => (CLUSTER.test(cluster) && SIGNATURE.test(sig) ? join(dir, cluster, `${sig}.json`) : null);
  const cache = {
    hits: 0,
    misses: 0,
    get(cluster, sig) {
      const path = file(cluster, sig);
      let tx = null;
      try {
        if (path) tx = JSON.parse(readFileSync(path, 'utf8'));
      } catch {
        // not there yet, or unreadable: fetch it
      }
      if (!usable(tx, sig)) tx = null;
      tx ? cache.hits++ : cache.misses++;
      return tx;
    },
    put(cluster, sig, tx) {
      const path = file(cluster, sig);
      if (!path || !usable(tx, sig)) return;
      // Rename, so a run killed halfway never leaves half a file under the real name. The pid keeps
      // two runs off each other's temp file. A failed write only costs a fetch next time.
      const tmp = `${path}.${process.pid}.tmp`;
      try {
        mkdirSync(join(dir, cluster), { recursive: true });
        writeFileSync(tmp, JSON.stringify(tx));
        renameSync(tmp, path);
      } catch {
        rmSync(tmp, { force: true });
      }
    },
  };
  return cache;
}
