# solpay-reconcile

Early releases of this tool put the relayer in the payer column whenever someone else paid the gas for a USDC payment. Now it names the wallet whose USDC went down. `npm run bench` shows the before and after on 100 recorded mainnet transfers. It runs offline in about 15 seconds and there's nothing to install. The counts are [here](#before-and-after-counted).

Invoice-level reconciliation for Solana Pay stablecoin payments.

Creating a Solana Pay link and flipping an invoice from `PENDING` to `PAID` is a solved problem. This tool is for what happens when the payment is *not* clean: the client paid short, paid twice, paid in the wrong token, paid in two parts, or paid by plain transfer without the invoice reference. It answers one question per invoice, from chain data only: **what exactly arrived, and how far is it from what was due?**

**Read-only by construction.** It holds no key, never signs, never sends a transaction. The RPC client refuses every method that is not a read (there is a test for that).

Status: early MVP (CLI). Works against devnet and mainnet-beta public RPC. Not audited. No hosted version yet.

Notes on what broke on devnet and mainnet while I built it: [LEARNINGS.md](LEARNINGS.md).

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
| Short, by any of the above | `due` prints a pay link for the rest on the same reference, grossed up if the mint takes a transfer fee |
| Over | `due` names the wallet that sent each payment (a guess, see Limits) and the amount to refund, newest payment first. Flag `PAYER_NOT_SIGNER`, and no plain refund line, when that wallet did not sign the transaction |

Output is a table, JSON, or a CSV ledger (one row per invoice: due, received, difference, fee withheld, payer, signatures, paid-at time).

## How it decides

1. Each invoice gets a fresh 32-byte Solana Pay `reference`. Wallets add it to the transfer as a read-only account, so `getSignaturesForAddress(reference)` finds the payment. The lookup pages through all of them.
2. For each transaction, `getTransaction` (`jsonParsed`) gives pre and post balances. The tool sums the **recipient's net balance change** per asset from `preTokenBalances` / `postTokenBalances` (and `preBalances` / `postBalances` for SOL).
3. It compares that net change with the amount due, in base units, with `BigInt`. No floats.

Amounts never come from transfer instructions. The amount written in an instruction is what the payer *sent*; the balance change is what the merchant *got*. Those differ when a Token-2022 mint charges a transfer fee. USDG and PYUSD are Token-2022 mints with a `transferFeeConfig` extension (read from mainnet on 2026-11-26; the fee is currently 0 basis points, and the mint's fee authority can change it). For a mint where the fee is not zero, see the BERN fixture below. Balance deltas also work unchanged for payments routed through a program and for both token programs. Instructions are read only to name who paid. For SOL, since 0.4.3, that is the source of the largest parsed system transfer to the merchant. For a token, since 0.5.2, it is every account that transferred the token into the merchant and ended the transaction with less of it. Since 0.5.3, and more strictly since 0.5.7, when those accounts' drops don't cover what arrived, one of them was paid in the same transaction, or there is no parsed transfer, the name is only a guess: `PAYER_UNCERTAIN`, and `due` prints no refund line. That name feeds the CSV payer column, `PAYER_NOT_SIGNER` and the refund line in `due` (see Limits).

## Quick start

Requires Node.js 20 or newer. There are no dependencies and nothing to install.

```bash
npm test            # 94 tests, offline, against recorded real transactions
npm run bench       # every release from git history against the same recordings, wrong answers counted
npm run demo        # end-to-end against public devnet data, read-only
node examples/replay-dup.mjs   # one invoice paid twice, replayed offline with a refreshed and a frozen signature list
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

# Many payments per invoice? Keep finalized transactions on disk; later runs fetch the signature lists and whatever is not cached.
node src/cli.js check --cache .solpay-cache

# A payment arrived without the reference? Link it by signature, then check again.
node src/cli.js attach INV-001 <SIGNATURE>

# What is still open: a link for the remainder of a short invoice, or which wallet likely paid the excess.
node src/cli.js due

# Look at any transaction: who gained and lost what, and which of them signed it.
node src/cli.js inspect <SIGNATURE> --cluster mainnet-beta
```

Tokens: `SOL` and `USDC` on devnet; `SOL`, `USDC`, `USDG`, `PYUSD` on mainnet-beta. Any other SPL or Token-2022 mint works with `--mint <address>`; decimals and the transfer fee are read from the mint account. Use `--rpc <url>` for your own RPC endpoint; the public endpoints are rate limited.

## Transfer fees and the remainder

A Token-2022 mint can keep a cut of every transfer: `fee = min(ceil(amount * bps / 10000), maximumFee)`, withheld in the recipient's token account. So an invoice for 25 paid with 25 arrives short, and the obvious fix does not work either. On devnet, with a mint I set to 1%:

```text
sent 25         received 24.75      short 0.25
sent 0.25       received 24.9975    short 0.0025
sent 0.002526   received 25         PAID
```

The second line is me topping up by exactly the shortfall. The fee applies to the top-up too. `due` reads the mint's current fee and asks for the amount that makes the remainder arrive:

```text
F-NAIVE  UNDERPAID  0.25 tFEE still due
  mint withholds 1% per transfer, at most 5: ask for 0.252526 so that 0.25 arrives
  solana:AG24diz9dQn4RJBkjiBfH4LbUydmZRn4rDwra5Nfrx5N?amount=0.252526&spl-token=HXUEXtr3qe5VZ5CDu1c6AJ4aZCAdcVudtK8EY6UZWDra&reference=3QWoAmsERsitbRpoFPLGmEt2XuSmVP91Pg5xM18N1irM&label=Sent%20the%20face%20amount&memo=F-NAIVE
```

`create --mint` does the same for the first link: an invoice for 25 on that mint gets a link for 25.252526, and one for 1000 gets 1005 because the fee stops at its cap of 5. Both were paid on devnet and both landed on the exact amount.

The remainder link reuses the invoice's reference, so the top-up is found and added to the same invoice.

## Circle's devnet USDC, and a fee paid by someone else

Three invoices paid with USDC from Circle's devnet faucet, every transfer carrying its invoice's reference. The 6 USDC invoice got a 2 USDC deposit first; `due` printed a link for 4 on the same reference, I paid that link, and the invoice closed. On the 1 USDC invoice, I paid 1.2, then a second wallet paid 0.5. That second wallet held no SOL. A third wallet paid the transaction fee, the way a gasless relayer does.

```text
INVOICE    STATUS    DUE     RECEIVED  DIFF  TXS  FLAGS
C-EXACT    PAID      5 USDC  5         0     1    -
C-DEPOSIT  PAID      6 USDC  6         0     2    SPLIT_PAYMENT
C-TWO      OVERPAID  1 USDC  1.7       0.7   2    DUPLICATE_PAYMENT

C-TWO  OVERPAID  0.7 USDC over
  refund 0.5 to HyQ1A4iXetcko2NPPJidQJ9DjhFaWD6Kse4izJDPbYMJ  (paid in 3gyeurf2...)
  refund 0.2 to 3AqVK4whPfnCCJ52hJvoHZ46MPsa8oRZaqaDgPtsipNX  (paid in 39xVWD8h...)
```

The refund was right. The CSV was not: its payer column for C-TWO listed the relayer, `7saFJ3wd...`, and not the wallet that sent the 0.5, because it took the transaction's fee payer. A merchant reading that column would have asked the relayer about a payment it never made. The column now names the wallet whose USDC left; the fee payer is kept as `feePayer` in the JSON output.

## A small SOL payment through a relayer

Up to 0.4.2 the refund guess for SOL was the wallet whose SOL dropped the most. On 2026-12-17 a wallet sent 0.0005 SOL for a 0.0004 SOL invoice on devnet, and a relayer paid the fee and 0.00079825 SOL of rent for a new token account of the sender's in the same transaction:

```text
  7saFJ3wdXiYqcduHq3UU6sLEZTa6HCsaTgENi5jWe6Kk  -0.00080825 SOL  signed
  HyQ1A4iXetcko2NPPJidQJ9DjhFaWD6Kse4izJDPbYMJ  -0.0005 SOL  signed
```

The relayer lost more, so 0.4.2 said `refund 0.0001 to 7saFJ3wd...`. Both signed, so `PAYER_NOT_SIGNER` did not fire. For SOL the guess now takes the source of the system transfer to the merchant (top level or inner), and only falls back to the largest drop when there is none. The amount still comes from balances.

## Before and after, counted

`npm run bench` takes each release's own `src/` out of git history and runs it against a local node that replays recorded RPC answers. It runs `check --csv` on every invoice, and `due` on copies of the mainnet invoices made to look overpaid. It counts the invoices each release gets wrong. Needs a git clone, not a tarball. Offline, about 15 seconds. To see one release's `due` output for one invoice: `node bench/show-due.mjs 0.4.0 M-002`.

| Case | Invoices | 0.1.0 wrong | 0.5.0 wrong | 0.5.7 wrong |
|---|---:|---:|---:|---:|
| Paid in parts, my devnet payments | 5 | 1 | 0 | 0 |
| Paid twice or by two wallets, devnet: payer address in the CSV | 2 | 1 | 0 | 0 |
| Someone else paid the fee, devnet | 3 | 3 | 0 | 0 |
| Someone else paid the fee, mainnet USDC | 100 | 100 | 0 | 0 |
| Owner of the source did not sign, mainnet: CSV lacks `PAYER_NOT_SIGNER` | 28 | 28 | 0 | 0 |
| Same 28, overpaid: `due` prints a plain refund address | 28 | no `due` (0.4.0: 28) | 0 | 0 |
| Of those 28, CSV misses one or more of the wallets that paid | 17 | 17 | 17 | 0 |
| Sender paid its own fee, mainnet USDC (control) | 100 | 0 | 0 | 0 |

How to read it:
- The rows overlap. `C-TWO` is in both the paid-twice and the fee rows, and the paid-twice miss in 0.1.0 is that one payer address. Its status and amount were right. Don't add the rows up.
- The 100 relayed transfers were picked because the fee payer is not the sender, and 0.1.0 always took the fee payer. So 100 of 100 follows from how I picked them. It shows the mistake was systematic. It says nothing about how often it happens on mainnet.
- The unsigned row only checks that the CSV warns. The `due` row is the command a merchant would run: each invoice is made due 0.000001 USDC less than what arrived. The invoices are made up, the transactions are real, no refund was sent. 0.4.0 printed the refund address and then the warning. From 0.4.1 the line reads "confirm the destination first" and no address is given as the refund target. The tool only prints advice; it never sends anything. On the 200 signed transfers every release from 0.3.0 sends the refund line to the labelled sender.
- The several-accounts row was still wrong in 0.5.0. In `M-017` a program paid one merchant 22.65 USDC out of five deposit accounts and the tool named the one that gave 17. In 0.5.0 `due` also named just one wallet on all 17, though it already asked for confirmation. 0.5.1 lists every source in this sample and asks for confirmation (`SEVERAL_SOURCES`). It still cannot say whose share the excess was. All 17 come from one program paying one merchant, and SOL invoices still name one sender.
- 0.5.1 broke something the sample can't see. It counted every account whose USDC fell as a source, so a second transfer to somebody else in the same transaction got listed as a payer. The sample skips transactions with other USDC movements, so all its rows stayed at 0. A synthetic test in `test/reconcile.test.js` caught it, and 0.5.2 only counts accounts that transferred into the merchant.
- 0.5.2 had a worse one, also only in synthetic tests. When the tokens reached the merchant through a router whose balance ended unchanged, it fell back to the biggest balance drop in the whole transaction, which could be an unrelated wallet. In one case a wallet that paid 1 USDC was named for a 2 USDC refund. 0.5.3 prints a refund line only when the transfers into the merchant all came from accounts that ended with less and cover what arrived. Otherwise it flags `PAYER_UNCERTAIN` and asks. 0.5.3 still missed two variants: A sends B 10 and B sends the merchant 11, so B lost only 1 but was told to get 2 back; or the router was paid in the same transaction and also sent tokens elsewhere. 0.5.4 asks in both cases too, by capping what a source explains at what it lost and treating a source that was paid in the same transaction as unconfirmed. 0.5.4 still missed it when that payment came from a token account opened and closed inside the transaction: such an account is in neither balance list, so its transfer was dropped. 0.5.5 keeps transfers from accounts it can't name and asks. 0.5.6 also reads the owner of such an account from its initialize instruction, which covers the source being paid into one. That broke when the owner was handed over in the same transaction, and 0.5.7 asks whenever an account in the payment changes owner. None of the 228 recorded transactions gets the flag, so the counts above don't move.

The mainnet rows are 228 mainnet transactions from 2026-12-28, with 294 USDC transfers between them, picked out of 1,167 read by [`bench/fetch-mainnet.mjs`](bench/fetch-mainnet.mjs) (read-only, public RPC). The relayed ones came through 13 fee payers, one of them 29 times. The payer label comes from the transfer instruction's source account. Up to 0.5.1 the code under test did not read token instructions, so the label was independent of it. 0.5.2 to 0.5.7 read them, and their counts match 0.5.1's. `bench/mainnet/` keeps those 228 answers with memos and program logs removed. Removing them left every release's CSV unchanged. 17 labels were changed once, from several payers to unsigned source, and `sample.json` lists them under `changes`. Devnet labels are in `bench/truth-devnet.json`.

Not covered:
- Parts and duplicates are only my own devnet invoices, 5 and 2 of them. Chain data does not say which transfers belong to one invoice, so I have no mainnet sample for either.
- Exchange withdrawals look like normal signed payments. Chain data cannot label them.
- The replay node never answers 429, so the rate-limit fix from 0.2.0 is not in these numbers.

## What is tested, and on what

`test/fixtures/` holds real RPC responses, stored as returned:

- `devnet-usdc-transfer.json`: a 0.001 USDC transfer on devnet (legacy SPL Token), slot 526547938, recorded 2026-11-26.
- `mainnet-usdg-swap.json`: a mainnet transaction in which a wallet ends up with +5 USDG (Token-2022) through a swap route, slot 474192253, recorded 2026-11-26.
- `mainnet-usdg-swap-raw.json`: the same swap fetched with `encoding: "json"` on 2026-12-13. That form lists 6 account keys in the message and 36 more under `meta.loadedAddresses`; the test checks both encodings give the same balance changes.
- `mainnet-bern-transfer-fee.json`: a mainnet BERN transfer, slot 480024026. The instruction says 99.38865; the recipient's balance went up by 96.71509. BERN is not a stablecoin. It is in the tests because it is a Token-2022 mint that really charges a transfer fee (269 bps at that epoch).
- `devnet-reference-run.json`: 68 devnet transactions and the `getSignaturesForAddress` answers for 7 invoices. I sent these payments in SOL from a throwaway wallet on 2026-12-10 and 2026-12-11, each carrying its invoice's reference: exact, short, two parts, no reference, paid twice, paid too much, and one invoice paid in 60 installments.
- `devnet-usdc-run.json`: five devnet payments in Circle's USDC (`4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`, from its faucet) for three invoices, sent on 2026-12-11 with the invoice's reference: exact, deposit then the remainder `due` asked for, and one invoice paid by two wallets, the second through a fee payer that is not the sender.
- `devnet-relay-run.json`: two small SOL payments on 2026-12-17, each sent by one wallet while a second wallet signed as fee payer and paid rent for a new token account of the first, in the same transaction.
- `devnet-token-run.json`: nine devnet token payments for six invoices, sent on 2026-12-11 as `TransferChecked` with the invoice's reference, plus the two mint accounts as the node returned them. The mints are mine: `2uZD9tnyNWUZDFYn1cZ646ZiKAmZe7yEmScJyfbQsuVu` (plain SPL token, 6 decimals) and `HXUEXtr3qe5VZ5CDu1c6AJ4aZCAdcVudtK8EY6UZWDra` (Token-2022, 1% transfer fee, capped at 5). Exact, deposit then remainder, overpaid, face amount on the fee mint and its two top-ups, grossed-up amount, fee at the cap.

The 60-installment invoice is there because 0.1.0 got it wrong twice. `check` died on the public devnet node, which answers 429 after 10 `getTransaction` calls in 10 seconds and sends `Retry-After: 10`; the old client retried four times and gave up before those 10 seconds were over. Behind that, the lookup only read the newest 50 signatures, so it would have reported `UNDERPAID` by 0.01 SOL for an invoice that was paid in full. Both are fixed and both have a test.

Still **synthetic**, and marked so in the test file: a duplicate built by presenting the same USDC transfer twice, and a failed transaction (error field set by hand).

## Limits

- Devnet only, for payments I sent myself. Circle's devnet USDC has been paid against a reference (five payments); the fee-mint behaviour was tested on a mint I created, since no real stablecoin charges a fee today. The mainnet USDG and BERN fixtures are other people's transactions, matched by signature.
- The refund address is a guess. For SOL it is the source of the system transfer to the merchant. For a token it is the owner of the account a transfer into the merchant came from, as long as that owner ended up with less; otherwise the wallet whose balance of the invoice token dropped the most, flagged `PAYER_UNCERTAIN` since 0.5.3. For a token sent straight from a wallet, with or without a relayer paying the fee, that is the payer. It is wrong when:
  - the money came out of an exchange withdrawal (that is the exchange's hot wallet), a payment processor, or a multisig vault;
  - the payer swapped into USDC through a DEX in the same transaction. The USDC left the pool's vault, so the pool gets named, not the customer;
  - several wallets funded the same transaction. On all 17 recorded multi-source payments the tool lists every source and asks for confirmation (`SEVERAL_SOURCES`). A SOL invoice still names one.
  - the parsed transfers can't explain the inflow. Since 0.5.7 it asks then too (`PAYER_UNCERTAIN`). It does not trace payment routes, and it never decides who owns the excess. One case it can't see: a token account that lives only inside the transaction, with no initialize instruction in it. Its owner isn't in the data, so money the source received there doesn't count against it.

  One check helps. On the mainnet swap fixture, a wallet ends up with 4.999998 USDC. Treated as payment for a hypothetical 4 USDC invoice, the refund guess is `EPUHjse...`, a token account on the swap route, and it never signed the transaction. `check` now flags that mismatch (`PAYER_NOT_SIGNER`) and `due` asks you to confirm the destination instead of printing a plain refund line. On 28 recorded mainnet transfers where the owner of the source did not sign, it fired every time (see the bench above). It also fires on payments sent by a delegate or a native SPL multisig, where the wallet may still be the right one. It misses the exchange withdrawal: the hot wallet signs. A signature is a clue, not proof of where a refund belongs.

  Check with the payer before sending a refund.
- `due` reads the fee from the mint at the moment you run it. If the fee authority changes it before the payer sends, the amount is off again. For the registry tokens `create` does not read the fee at all (USDG and PYUSD are at 0 today); only `--mint` and `due` do.
- A refund on a fee mint is charged the fee too. `due` reports the excess that arrived, not what to send so the payer gets it back whole.
- An invoice with many payments is slow on a public node: 63 transactions took 91 seconds on devnet because of the 10-calls-per-10-seconds limit. `--cache <dir>` only helps from the second run on: in one devnet run on 2026-12-24 over the same 3 invoices (63 transactions), the first pass took 101 seconds and the second 2.4, with the same CSV.
- The cache keeps a transaction only when the signature list calls it `finalized`, and never keeps an empty answer. It does not check the node: if the RPC returned a wrong transaction the first time, the wrong one stays until you delete the directory. A transaction that is only attached by signature has no status from a signature list, so it is never written, and it is fetched on every run unless another invoice's list already put it in the cache. The signature list itself is always fetched, which is how a later payment on a cached invoice still shows up. Files sit under the invoice's cluster name, not under what `--rpc` really points at: keep one directory per endpoint if you point `--rpc` at a local validator or a fork. Files are the node's `jsonParsed` answer; a file with plain-string account keys, no instructions or balance lists that do not match the accounts is fetched again. They take about 1.4 kB for a plain SOL transfer and about 31 kB for the swap fixture; nothing is ever deleted. They name your payers, so `.solpay-cache/` is in `.gitignore`.
- Any drop in the invoice mint's total across the transaction is reported as a withheld fee. A burn in the same transaction would be counted as one.
- Public RPC nodes prune old transactions. Use an archival RPC for old invoices.
- Invoices live in a local JSON file. No server, no accounts, no hosted page yet.
- No fiat conversion, no tax logic.

## Layout

```text
src/cli.js         commands: create, list, attach, check, due, inspect, demo
src/invoice.js     invoice model, reference generation, Solana Pay URL
src/reconcile.js   balance deltas, classification, remainder and refund, CSV
src/fees.js        Token-2022 transfer fee arithmetic
src/lookup.js      reference lookup with paging, plus attached signatures
src/cache.js       finalized transactions on disk, one file per signature
src/rpc.js         read-only JSON-RPC client, waits out 429s
src/tokens.js      mint registry, mint info from chain, exact amount conversion
src/base58.js      base58 without dependencies
examples/          offline replays of recorded runs
bench/             old releases against recorded runs, plus the mainnet sample and its fetch script
test/              node:test suite and recorded fixtures
LEARNINGS.md       what broke in each Race Update, and what I changed
```

## License

MIT
