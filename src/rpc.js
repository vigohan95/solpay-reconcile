// Thin JSON-RPC client. Only read methods are ever called.
const READ_ONLY = new Set(['getSignaturesForAddress', 'getTransaction', 'getAccountInfo', 'getSlot', 'getEpochInfo']);

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

export function makeRpc(url, { fetchImpl = fetch, retries = 3, sleep = pause } = {}) {
  let id = 0;
  return async function rpc(method, params) {
    if (!READ_ONLY.has(method)) throw new Error(`refusing non-read RPC method: ${method}`);
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
        });
        if (res.status === 429) {
          // Public nodes send Retry-After (devnet: 10 getTransaction calls per 10 s). Backing off for less just fails again.
          throw Object.assign(new Error('rate limited (429)'), { retryAfter: Number(res.headers?.get('retry-after')) || 0 });
        }
        const body = await res.json();
        if (body.error) throw new Error(`${method}: ${body.error.message}`);
        return body.result;
      } catch (err) {
        lastErr = err;
        if (attempt < retries) await sleep(err.retryAfter ? err.retryAfter * 1000 : 600 * (attempt + 1));
      }
    }
    throw lastErr;
  };
}

export async function signaturesFor(rpc, address, limit = 50) {
  return rpc('getSignaturesForAddress', [address, { limit, commitment: 'confirmed' }]);
}

/** Every signature for an address, newest first, paging with `before` until a short page. */
export async function allSignaturesFor(rpc, address, pageSize = 1000) {
  const out = [];
  let before;
  for (;;) {
    const page = await rpc('getSignaturesForAddress', [address, { limit: pageSize, commitment: 'confirmed', ...(before && { before }) }]);
    out.push(...page);
    if (page.length < pageSize) return out;
    before = page.at(-1).signature;
  }
}

export async function transaction(rpc, signature) {
  return rpc('getTransaction', [
    signature,
    { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' },
  ]);
}
