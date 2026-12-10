// Thin JSON-RPC client. Only read methods are ever called.
const READ_ONLY = new Set(['getSignaturesForAddress', 'getTransaction', 'getAccountInfo', 'getSlot']);

export function makeRpc(url, { fetchImpl = fetch, retries = 3 } = {}) {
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
        if (res.status === 429) throw new Error('rate limited (429)');
        const body = await res.json();
        if (body.error) throw new Error(`${method}: ${body.error.message}`);
        return body.result;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
      }
    }
    throw lastErr;
  };
}

export async function signaturesFor(rpc, address, limit = 50) {
  return rpc('getSignaturesForAddress', [address, { limit, commitment: 'confirmed' }]);
}

export async function transaction(rpc, signature) {
  return rpc('getTransaction', [
    signature,
    { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' },
  ]);
}
