import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';

// Signatures and cluster names come from the invoice file; only these shapes are allowed to name a file.
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const CLUSTER = /^[a-z0-9-]+$/;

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
      // File names fold case on Windows and macOS and base58 does not, so the name alone proves nothing.
      if (tx?.transaction?.signatures?.[0] !== sig) tx = null;
      tx ? cache.hits++ : cache.misses++;
      return tx;
    },
    put(cluster, sig, tx) {
      const path = file(cluster, sig);
      if (!path || !tx) return;
      mkdirSync(join(dir, cluster), { recursive: true });
      // Rename, so a run killed halfway never leaves half a file under the real name.
      writeFileSync(`${path}.tmp`, JSON.stringify(tx));
      renameSync(`${path}.tmp`, path);
    },
  };
  return cache;
}
