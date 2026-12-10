// Minimal base58 (Bitcoin alphabet) so the tool has zero dependencies.
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const INDEX = new Map([...ALPHABET].map((c, i) => [c, i]));

export function encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = '';
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    out = '1' + out;
  }
  return out;
}

export function decode(str) {
  let n = 0n;
  for (const c of str) {
    const v = INDEX.get(c);
    if (v === undefined) throw new Error(`invalid base58 character: ${c}`);
    n = n * 58n + BigInt(v);
  }
  const bytes = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of str) {
    if (c !== '1') break;
    bytes.unshift(0);
  }
  return Uint8Array.from(bytes);
}

/** True when `str` is a base58 string that decodes to exactly 32 bytes. */
export function isAddress(str) {
  try {
    return typeof str === 'string' && decode(str).length === 32;
  } catch {
    return false;
  }
}
