import { randomBytes } from 'node:crypto';
import { encode, isAddress } from './base58.js';
import { resolveToken, toBaseUnits } from './tokens.js';

/**
 * A Solana Pay `reference` is any 32-byte value encoded as base58. It is added
 * to the transfer as a read-only, non-signer account, which makes the payment
 * discoverable with getSignaturesForAddress(reference). One fresh reference per
 * invoice is what lets us tell two payments of the same amount apart.
 */
export function newReference() {
  return encode(randomBytes(32));
}

export function createInvoice({ id, recipient, amount, token = 'USDC', cluster = 'devnet', label, memo, reference, custom }) {
  if (!id) throw new Error('invoice id is required');
  if (!isAddress(recipient)) throw new Error(`recipient is not a valid Solana address: ${recipient}`);
  const t = custom ?? resolveToken(cluster, token);
  const units = toBaseUnits(amount, t.decimals);
  if (units <= 0n) throw new Error('amount must be greater than zero');
  return {
    id,
    cluster,
    recipient,
    token: t.symbol,
    mint: t.mint,
    decimals: t.decimals,
    amount: String(amount),
    reference: reference ?? newReference(),
    label: label ?? null,
    memo: memo ?? id,
    attached: [],
    createdAt: new Date().toISOString(),
  };
}

/**
 * Solana Pay transfer request URL (spec: https://docs.solanapay.com/spec).
 * `amount` overrides the invoice amount: a remainder, or the amount grossed up for a transfer fee.
 */
export function payUrl(inv, amount = inv.amount) {
  const q = [`amount=${amount}`];
  if (inv.mint) q.push(`spl-token=${inv.mint}`);
  q.push(`reference=${inv.reference}`);
  if (inv.label) q.push(`label=${encodeURIComponent(inv.label)}`);
  if (inv.memo) q.push(`memo=${encodeURIComponent(inv.memo)}`);
  return `solana:${inv.recipient}?${q.join('&')}`;
}
