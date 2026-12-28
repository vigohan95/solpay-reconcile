import { toBaseUnits, fromBaseUnits } from './tokens.js';
import { grossFor } from './fees.js';

const SOL_KEY = 'SOL';

// With encoding "json" a v0 message lists only its static keys; the ones loaded from
// lookup tables follow in meta, writable first, and balances are indexed over all of them.
function accountKeys(tx) {
  const keys = tx.transaction.message.accountKeys;
  if (typeof keys[0] !== 'string') return keys.map((k) => k.pubkey);
  const loaded = tx.meta?.loadedAddresses;
  return [...keys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
}

export function signers(tx) {
  const msg = tx.transaction.message;
  if (typeof msg.accountKeys[0] === 'string') return new Set(msg.accountKeys.slice(0, msg.header.numRequiredSignatures));
  return new Set(msg.accountKeys.filter((k) => k.signer).map((k) => k.pubkey));
}

/**
 * Net balance change per owner per asset for one confirmed transaction, in base
 * units. Built from pre/post balances, so it reflects what each wallet really
 * ended up with: Token-2022 transfer fees, multi-instruction payments and
 * payments routed through a program are all handled without decoding
 * instructions. Returns Map<owner, Map<mintOrSOL, {delta, decimals, program}>>.
 */
export function balanceDeltas(tx) {
  const out = new Map();
  const add = (owner, asset, delta, decimals, program) => {
    if (delta === 0n) return;
    if (!out.has(owner)) out.set(owner, new Map());
    const m = out.get(owner);
    const cur = m.get(asset) ?? { delta: 0n, decimals, program };
    cur.delta += delta;
    m.set(asset, cur);
  };

  const meta = tx.meta;
  const byIndex = new Map();
  for (const b of meta.preTokenBalances ?? []) {
    byIndex.set(b.accountIndex, { ...b, pre: BigInt(b.uiTokenAmount.amount), post: 0n });
  }
  for (const b of meta.postTokenBalances ?? []) {
    const cur = byIndex.get(b.accountIndex) ?? { ...b, pre: 0n };
    cur.post = BigInt(b.uiTokenAmount.amount);
    cur.owner = b.owner ?? cur.owner;
    byIndex.set(b.accountIndex, cur);
  }
  for (const b of byIndex.values()) {
    add(b.owner, b.mint, b.post - b.pre, b.uiTokenAmount.decimals, b.programId ?? null);
  }

  const keys = accountKeys(tx);
  keys.forEach((key, i) => {
    add(key, SOL_KEY, BigInt(meta.postBalances[i]) - BigInt(meta.preBalances[i]), 9, null);
  });
  return out;
}

/** What `recipient` received of the invoice asset, and of anything else. */
export function receivedBy(tx, recipient, invoice) {
  const mine = balanceDeltas(tx).get(recipient) ?? new Map();
  const asset = invoice.mint ?? SOL_KEY;
  const received = mine.get(asset)?.delta ?? 0n;
  const others = [...mine.entries()]
    .filter(([k, v]) => k !== asset && v.delta > 0n)
    .map(([mint, v]) => ({ mint, amount: fromBaseUnits(v.delta, v.decimals) }));
  return { received: received > 0n ? received : 0n, others };
}

/**
 * Units of the invoice mint that left senders but reached nobody's spendable
 * balance in this transaction (a Token-2022 transfer fee withheld on the way).
 */
export function withheld(tx, mint) {
  if (!mint) return 0n;
  let sum = 0n;
  for (const assets of balanceDeltas(tx).values()) sum += assets.get(mint)?.delta ?? 0n;
  return sum < 0n ? -sum : 0n;
}

// Amounts still come from balances. Only the name does not: a relayer that also pays rent for a new
// account can lose more SOL than the customer did, so for SOL the source of the transfer wins.
function solSender(tx, recipient) {
  const all = [...tx.transaction.message.instructions, ...(tx.meta?.innerInstructions ?? []).flatMap((i) => i.instructions)];
  let who = null;
  let most = 0n;
  for (const ix of all) {
    const info = ix.program === 'system' && ix.parsed?.type?.startsWith('transfer') ? ix.parsed.info : null;
    if (info?.destination === recipient && BigInt(info.lamports) > most) { who = info.source; most = BigInt(info.lamports); }
  }
  return who;
}

// Owners of the token accounts that parsed transfers into the recipient came from, largest first.
// Another transfer in the same transaction, to someone else, is not a source of this payment.
// `certain` is false when the inflow can't all be pinned on owners whose balance fell by at least what
// they sent: a router that passed tokens on, a source that was itself paid in the same transaction,
// no parsed transfer at all, or more arriving than those drops explain.
function tokenSources(tx, mint, recipient, received) {
  const keys = accountKeys(tx);
  const acct = new Map();
  for (const b of [...(tx.meta?.preTokenBalances ?? []), ...(tx.meta?.postTokenBalances ?? [])]) acct.set(keys[b.accountIndex], b);
  const all = [...tx.transaction.message.instructions, ...(tx.meta?.innerInstructions ?? []).flatMap((i) => i.instructions)];
  // An account opened and closed inside the transaction is in neither balance list; its initialize instruction still names the owner.
  for (const ix of all) {
    const info = /^spl-token/.test(ix.program ?? '') && ix.parsed?.type?.startsWith('initializeAccount') ? ix.parsed.info : null;
    if (info?.account && !acct.has(info.account)) acct.set(info.account, { owner: info.owner, mint: info.mint });
  }
  const moves = [];
  const touched = new Set();
  for (const ix of all) {
    const info = /^spl-token/.test(ix.program ?? '') && ix.parsed?.type?.startsWith('transfer') ? ix.parsed.info : null;
    const src = info && acct.get(info.source);
    const dst = info && acct.get(info.destination);
    const amount = BigInt(info?.tokenAmount?.amount ?? info?.amount ?? 0);
    // Without an initialize instruction such an account's owner stays unknown.
    if (dst && amount > 0n && (info.mint ?? dst.mint) === mint) {
      touched.add(info.source).add(info.destination);
      if (src?.owner !== dst.owner) moves.push({ from: src?.owner ?? null, to: dst.owner, amount });
    }
  }
  // An owner handed over mid-transaction makes every owner name above a guess for that account.
  const rekeyed = all.some((ix) => /^spl-token/.test(ix.program ?? '') && ix.parsed?.type === 'setAuthority'
    && ix.parsed.info?.authorityType === 'accountOwner' && touched.has(ix.parsed.info.account));
  const sent = new Map();
  for (const m of moves) if (m.to === recipient && m.from) sent.set(m.from, (sent.get(m.from) ?? 0n) + m.amount);
  const unknownIn = moves.some((m) => m.to === recipient && !m.from);
  const deltas = balanceDeltas(tx);
  const drop = (owner) => -(deltas.get(owner)?.get(mint)?.delta ?? 0n);
  const fell = [...sent].filter(([owner]) => drop(owner) > 0n);
  // A source only explains what it really lost, and one that was paid in the same transaction may be passing money on.
  const explained = fell.reduce((n, [owner, a]) => n + (a < drop(owner) ? a : drop(owner)), 0n);
  const fed = moves.some((m) => sent.has(m.to));
  return {
    sources: fell.sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0)).map(([owner]) => owner),
    certain: sent.size > 0 && !unknownIn && !rekeyed && fell.length === sent.size && !fed && explained >= received,
  };
}

/**
 * Where a refund should go. SOL: the source of the system transfer. A token: the source of the
 * largest parsed transfer into the recipient. Otherwise the wallet whose balance dropped the most.
 */
function sender(tx, asset, recipient) {
  if (asset === SOL_KEY) {
    const from = solSender(tx, recipient);
    if (from) return from;
  } else {
    const [from] = tokenSources(tx, asset, recipient, 0n).sources;
    if (from) return from;
  }
  let who = null;
  let low = 0n;
  for (const [owner, assets] of balanceDeltas(tx)) {
    const d = assets.get(asset)?.delta ?? 0n;
    if (owner !== recipient && d < low) { who = owner; low = d; }
  }
  return who;
}

/**
 * Classify one invoice against the transactions that reference it.
 * `txs` is [{ signature, tx }], where tx is a getTransaction(jsonParsed) result
 * or null if the node no longer has it.
 */
export function classify(invoice, txs) {
  const due = toBaseUnits(invoice.amount, invoice.decimals);
  const payments = [];
  const wrong = [];
  let failed = 0;
  let missing = 0;
  let total = 0n;
  let fee = 0n;

  for (const { signature, tx } of txs) {
    if (!tx) { missing++; continue; }
    if (tx.meta?.err) { failed++; continue; }
    const { received, others } = receivedBy(tx, invoice.recipient, invoice);
    if (received > 0n) {
      const keys = accountKeys(tx);
      const from = sender(tx, invoice.mint ?? SOL_KEY, invoice.recipient) ?? keys[0];
      const { sources, certain } = invoice.mint ? tokenSources(tx, invoice.mint, invoice.recipient, received) : { sources: [], certain: true };
      payments.push({
        signature,
        from,
        // An address that did not sign was not the one authorising the payment, so it is a weak refund target.
        fromSigned: (sources.length > 1 ? sources : [from]).every((a) => signers(tx).has(a)),
        ...(!certain && { fromCertain: false }),
        feePayer: keys[0],
        ...(sources.length > 1 && { sources }),
        amount: fromBaseUnits(received, invoice.decimals),
        blockTime: tx.blockTime ?? null,
        slot: tx.slot ?? null,
      });
      total += received;
      fee += withheld(tx, invoice.mint);
    } else if (others.length) {
      wrong.push({ signature, received: others });
    }
  }

  let status;
  if (total === 0n) status = wrong.length ? 'WRONG_TOKEN' : 'UNPAID';
  else if (total < due) status = 'UNDERPAID';
  else if (total === due) status = 'PAID';
  else status = 'OVERPAID';

  const flags = [];
  if (payments.length > 1) flags.push(total > due ? 'DUPLICATE_PAYMENT' : 'SPLIT_PAYMENT');
  if (fee > 0n) flags.push('TRANSFER_FEE_WITHHELD');
  if (total > 0n && wrong.length) flags.push('ALSO_WRONG_TOKEN');
  if (failed) flags.push('FAILED_ATTEMPTS');
  if (missing) flags.push('TX_NOT_AVAILABLE');
  if (payments.some((p) => !p.fromSigned)) flags.push('PAYER_NOT_SIGNER');
  if (payments.some((p) => p.sources)) flags.push('SEVERAL_SOURCES');
  if (payments.some((p) => p.fromCertain === false)) flags.push('PAYER_UNCERTAIN');

  return {
    id: invoice.id,
    status,
    token: invoice.token,
    due: invoice.amount,
    received: fromBaseUnits(total, invoice.decimals),
    difference: fromBaseUnits(total - due, invoice.decimals),
    feeWithheld: fromBaseUnits(fee, invoice.decimals),
    flags,
    payments,
    wrongToken: wrong,
    failedAttempts: failed,
  };
}

/**
 * What closes an invoice that is not clean. Short: the amount to ask for next,
 * grossed up when the mint withholds a transfer fee (`fee` is { bps, max } or
 * null). Over: who gets the excess back, newest payment first.
 */
export function settle(invoice, result, fee = null) {
  const d = invoice.decimals;
  const diff = toBaseUnits(result.received, d) - toBaseUnits(invoice.amount, d);
  if (diff === 0n) return null;
  if (diff < 0n) {
    return { action: 'collect', remainder: fromBaseUnits(-diff, d), send: fromBaseUnits(grossFor(-diff, fee), d) };
  }
  let left = diff;
  const refunds = [];
  for (const p of [...result.payments].sort((a, b) => (b.slot ?? 0) - (a.slot ?? 0))) {
    if (left === 0n) break;
    const paid = toBaseUnits(p.amount, d);
    const back = paid < left ? paid : left;
    // With several sources nobody can say from chain data whose share the excess was.
    refunds.push({
      to: p.from, signed: p.fromSigned && !p.sources && p.fromCertain !== false, amount: fromBaseUnits(back, d), signature: p.signature,
      ...(p.sources && { sources: p.sources }), ...(p.fromCertain === false && { uncertain: true, fromSigned: p.fromSigned }),
    });
    left -= back;
  }
  return { action: 'refund', excess: fromBaseUnits(diff, d), refunds };
}

export function toCsv(results) {
  const head = ['invoice', 'status', 'token', 'due', 'received', 'difference', 'fee_withheld', 'flags', 'payer', 'signatures', 'paid_at_utc'];
  const esc = (v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const rows = results.map((r) => [
    r.id, r.status, r.token, r.due, r.received, r.difference, r.feeWithheld,
    r.flags.join(' '),
    [...new Set(r.payments.flatMap((p) => p.sources ?? [p.from]))].join(' '),
    r.payments.map((p) => p.signature).join(' '),
    r.payments.map((p) => (p.blockTime ? new Date(p.blockTime * 1000).toISOString() : '')).join(' '),
  ]);
  return [head, ...rows].map((r) => r.map(esc).join(',')).join('\n') + '\n';
}
