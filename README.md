# solpay-reconcile

Invoice-level reconciliation for Solana Pay stablecoin payments.

Creating a Solana Pay link and flipping an invoice from `PENDING` to `PAID` is a solved problem. This tool is for what happens when the payment is *not* clean: the client paid short, paid twice, paid in the wrong token, paid in two parts, or paid by plain transfer without the invoice reference. It answers one question per invoice, from chain data only: **what exactly arrived, and how far is it from what was due?**

**Read-only by construction.** It holds no key, never signs, never sends a transaction. The RPC client refuses every method that is not a read (there is a test for that).

Status: early MVP (CLI). Works against devnet and mainnet-beta public RPC. Not audited. No hosted version yet.

## What it does

| Situation | Result |
|---|---|
| Exact amount arrived | `PAID` |
| Less arrived than was due | `UNDERPAID`, with the exact shortfall |
| More arrived | `OVERPAID`, flag `DUPLICATE_PAYMENT` when it came from two or more transactions |
| Several transactions add up to the amount | `PAID`, flag `SPLIT_PAYMENT` |
| Recipient received a different asset | `WRONG_TOKEN`, with what was received |
| A Token-2022 transfer fee was withheld on the way | `UNDERPAID`, flag `TRANSFER_FEE_WITHHELD`, fee amount reported |
| Payer sent a plain transfer without the reference | `attach <invoice> <signature>` links it, then it is classified like any other |
| Transaction failed on chain, or the node pruned it | never counted; flags `FAILED_ATTEMPTS` / `TX_NOT_AVAILABLE` |
| Nothing found | `UNPAID` |

Output is a table, JSON, or a CSV ledger (one row per invoice: due, received, difference, fee withheld, payer, signatures, paid-at time).

## How it decides

1. Each invoice gets a fresh 32-byte Solana Pay `reference`. Wallets add it to the transfer as a read-only account, so `getSignaturesForAddress(reference)` finds the payment. The lookup pages through all of them.
2. For each transaction, `getTransaction` (`jsonParsed`) gives pre and post balances. The tool sums the **recipient's net balance change** per asset from `preTokenBalances` / `postTokenBalances` (and `preBalances` / `postBalances` for SOL).
3. It compares that net change with the amount due, in base units, with `BigInt`. No floats.

It deliberately does not decode transfer instructions. The amount written in an instruction is what the payer *sent*; the balance change is what the merchant *got*. Those differ when a Token-2022 mint charges a transfer fee. USDG and PYUSD are Token-2022 mints with a `transferFeeConfig` extension (read from mainnet on 2026-11-26; the fee is currently 0 basis points, and the mint's fee authority can change it). For a mint where the fee is not zero, see the BERN fixture below. Balance deltas also work unchanged for payments routed through a program and for both token programs.

## Quick start

Requires Node.js 20 or newer. There are no dependencies and nothing to install.

```bash
npm test            # 29 tests, offline, against recorded real transactions
npm run demo        # end-to-end against public devnet data, read-only
```

`npm run demo` finds a recent public USDC transfer on devnet, shows who gained and lost what, then classifies four invoices against it. A run on 2026-11-26:

```text
1) Looking for a recent public USDC transfer on devnet (read-only RPC) ...
   5ftpBmcbZZmDB91v4bHbzkzQUhCgsG92yUskpsHTqtAzeQSdXA54c96Siq96uDVTWyqzo3Qdheu27RyEMGTMJxdx
   recipient 75AjMdh7Gn1TLigfze541AVJGJ4TyqBEaRZk3pozfBza received 0.001 USDC

2) Balance changes in that transaction:
  8sh86hmWL4ka7U44dFn3U72ZagLsAME4iRMwajfgR8QT  -0.001 USDC  [spl-token]
  75AjMdh7Gn1TLigfze541AVJGJ4TyqBEaRZk3pozfBza  +0.001 USDC  [spl-token]
  GVJJ7rdGiXr5xaYbRwRbjfaJL7fmwRygFi1H6aGqDveb  -0.000010001 SOL

3) Four invoices: three attached to that transaction by signature, one with a fresh reference.

INVOICE           STATUS       DUE         RECEIVED  DIFF   TXS  FLAGS
DEMO-EXACT        PAID         0.001 USDC  0.001     0      1    -
DEMO-SHORT        UNDERPAID    1.001 USDC  0.001     -1     1    -
DEMO-WRONG-TOKEN  WRONG_TOKEN  0.01 SOL    0         -0.01  0    -
DEMO-UNPAID       UNPAID       5 USDC      0         -5     0    -
```

The transaction in the demo is a third party's public devnet transfer. It is used only to exercise the real RPC, balance-delta and classification path without signing anything. Your run will pick a different transaction.

## Use it with your own invoices

```bash
# 1. Create an invoice. Prints a Solana Pay link you can turn into a QR code.
node src/cli.js create --id INV-001 --to <YOUR_WALLET> --amount 25 --token USDC --cluster devnet --label "Acme Ltd"

# 2. The payer opens the link in their own wallet and approves. This tool is not involved in signing.

# 3. Reconcile every invoice in invoices.json.
node src/cli.js check --csv report.csv

# A payment arrived without the reference? Link it by signature, then check again.
node src/cli.js attach INV-001 <SIGNATURE>

# Look at any transaction: who gained and lost what.
node src/cli.js inspect <SIGNATURE> --cluster mainnet-beta
```

Tokens: `SOL` and `USDC` on devnet; `SOL`, `USDC`, `USDG`, `PYUSD` on mainnet-beta. Use `--rpc <url>` for your own RPC endpoint; the public endpoints are rate limited.

## What is tested, and on what

`test/fixtures/` holds real RPC responses, stored as returned:

- `devnet-usdc-transfer.json`: a 0.001 USDC transfer on devnet (legacy SPL Token), slot 526547938, recorded 2026-11-26.
- `mainnet-usdg-swap.json`: a mainnet transaction in which a wallet ends up with +5 USDG (Token-2022) through a swap route, slot 474192253, recorded 2026-11-26.
- `mainnet-bern-transfer-fee.json`: a mainnet BERN transfer, slot 480024026. The instruction says 99.38865; the recipient's balance went up by 96.71509. BERN is not a stablecoin. It is in the tests because it is a Token-2022 mint that really charges a transfer fee (269 bps at that epoch).
- `devnet-reference-run.json`: 68 devnet transactions and the `getSignaturesForAddress` answers for 7 invoices. I sent these payments in SOL from a throwaway wallet on 2026-12-10 and 2026-12-11, each carrying its invoice's reference: exact, short, two parts, no reference, paid twice, paid too much, and one invoice paid in 60 installments.

The 60-installment invoice is there because 0.1.0 got it wrong twice. `check` died on the public devnet node, which answers 429 after 10 `getTransaction` calls in 10 seconds and sends `Retry-After: 10`; the old client retried for under 4 seconds and gave up. Behind that, the lookup only read the newest 50 signatures, so it would have reported `UNDERPAID` by 0.01 SOL for an invoice that was paid in full. Both are fixed and both have a test.

Still **synthetic**, and marked so in the test file: a duplicate built by presenting the same USDC transfer twice, and a failed transaction (error field set by hand).

## Limits

- The devnet reference runs were paid in SOL. No stablecoin payment carrying a reference has been run yet; the USDC, USDG and BERN fixtures are other people's transactions, matched by signature.
- An invoice with many payments is slow on a public node: 63 transactions took 91 seconds on devnet because of the 10-calls-per-10-seconds limit. Nothing is cached between runs.
- Any drop in the invoice mint's total across the transaction is reported as a withheld fee. A burn in the same transaction would be counted as one.
- Public RPC nodes prune old transactions. Use an archival RPC for old invoices.
- Invoices live in a local JSON file. No server, no accounts, no hosted page yet.
- No fiat conversion, no tax logic.

## Layout

```text
src/cli.js         commands: create, list, attach, check, inspect, demo
src/invoice.js     invoice model, reference generation, Solana Pay URL
src/reconcile.js   balance deltas, classification, CSV
src/lookup.js      reference lookup with paging, plus attached signatures
src/rpc.js         read-only JSON-RPC client, waits out 429s
src/tokens.js      mint registry, exact amount conversion
src/base58.js      base58 without dependencies
test/              node:test suite and recorded fixtures
```

## License

MIT
