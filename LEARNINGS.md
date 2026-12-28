# What broke, and what I changed

Notes from building solpay-reconcile during Build Station: Winter Challenge. Everything ran on devnet (SOL, Circle's devnet USDC, or test mints I made) unless I say mainnet.

| | Dec 10 | Now |
|---|---|---|
| Version | 0.1.0 | 0.5.7 |
| Tests | 14 | 94 |
| My own devnet payments replayed in the tests | 0 | 84 (18 invoices, 60 of them on one) |
| 3 invoices, 63 payments, one paid in 60 pieces | `check` dies on 429 | PAID. 107 s with an empty cache, 3.6 s after |

On Dec 10 the lookup by reference had never run against a real payment. I hadn't paid an invoice yet.

## 1. Public RPC gave up on me (Update #1, v0.2.0)

I paid one devnet invoice in 60 pieces. `check` died three runs in a row. The public devnet node allows 10 `getTransaction` calls per 10 seconds and answers `Retry-After: 10`. My retry gave up before those 10 seconds were over.

Fixing that showed the next bug. I only read the newest 50 signatures, so a paid invoice came back UNDERPAID by 0.01 SOL. v0.2.0 pages through history and waits as long as the node asks. The 60 payments come back PAID. That run, 63 payments over 3 invoices, takes 91 seconds.

My 14 tests were green through all of this. I only found both bugs because I paid more than 50 times.

[Video](https://x.com/AbaabaGge/status/2131309952828678398), [the 60 payments on Explorer](https://explorer.solana.com/address/okchDzCeuW6SCW2FN93CoiyMfoQ8ERz5gveHpWBUSR9?cluster=devnet), `test/fixtures/devnet-reference-run.json`

## 2. Topping up by the missing amount still left it short (Update #2, v0.3.0)

Test mint with a 1% Token-2022 transfer fee. Invoice for 25, I sent 25, the merchant got 24.75. I topped up 0.25 and only 0.2475 arrived, because the fee is taken from the top-up as well.

v0.3.0 reads the fee from the mint and asks for the amount that lands. It asked for 0.002526 more, 0.0025 arrived, and the invoice closed. A new invoice on that mint asks for 25.252526 so 25 arrives.

I saw the same on mainnet, in someone else's BERN transfer: 99.38865 sent, 96.71509 arrived. So I compare balances and don't trust the amount in the instruction.

[Video](https://x.com/AbaabaGge/status/2132188001526812809), [the three payments on Explorer](https://explorer.solana.com/address/3QWoAmsERsitbRpoFPLGmEt2XuSmVP91Pg5xM18N1irM?cluster=devnet), [the BERN transfer](https://explorer.solana.com/tx/4xL54YNNS8um1c1bbtfncaQ4hKVkMyRjc44BtE6phb6LaktoQiZj2ZuHNbmwcvQ8RE3jbJjHSMJHreN1cNcw4xg1), `test/fixtures/devnet-token-run.json`, `test/fixtures/mainnet-bern-transfer-fee.json`

## 3. The fee payer is not the payer (Update #3, v0.3.1)

Circle's devnet USDC. A 1 USDC invoice was paid by two wallets, 1.2 and 0.5. The second one held no SOL, so a third wallet paid the gas, like a relayer would. My CSV named the gas wallet as the payer. I was reading `accountKeys[0]`, and that's only whoever paid the fee.

v0.3.1 takes the payer from whose token balance went down, and splits the 0.7 overpayment by who overpaid: 0.5 to one wallet, 0.2 to the other.

[Video](https://x.com/AbaabaGge/status/2132479408703472038), [the relayed payment](https://explorer.solana.com/tx/3gyeurf2GxrUgQR17Udvo7RoTQH2hfnnDKfu5jTNjHqD1vqvzSkHH9Zr5MUGVE8c1Phw6G2rV5iruCY1ia7KL73a?cluster=devnet), `test/fixtures/devnet-usdc-run.json`

## 4. Refunding to an account that didn't sign (Update #4, v0.4.2)

I replayed a mainnet swap against a mock 4 USDC invoice. The CLI said to refund 0.999998 USDC to a token account on the swap route. That account didn't sign the transaction. Now the CLI flags it and tells me to ask the payer.

An exchange withdrawal gets past this check, since the exchange's hot wallet does sign, so I still confirm with them before refunding.

[Video](https://x.com/AbaabaGge/status/2132828681416704498), [the swap](https://explorer.solana.com/tx/2rJds6DekERyFEto7F3G1kXXTDJ4H2e8fKQNQB3hU9YYKUNhg338r2eFzLbsjsNY2oJ1ePN2Rrc8QQdoxVPtbuzG), `test/fixtures/mainnet-usdg-swap.json`

## 5. The relayer looked like the payer (Update #5, v0.4.3)

One of my test wallets paid 0.0005 SOL on a 0.0004 SOL invoice, through a relayer. The relayer also paid rent to open a Token-2022 account (0.00079825 SOL), so its balance fell more than mine. v0.4.2 told me to refund the relayer. The signer check from Update #4 didn't fire, because both wallets signed.

v0.4.3 takes the SOL payer from the system transfer to the merchant first, and only falls back to the biggest balance drop when it can't find one.

[Video](https://x.com/AbaabaGge/status/2136455527597215881), [the payment](https://explorer.solana.com/tx/4Tbg5P6t721CEhPYyPK6CJrjAEtvdXrAZoq9bujvPT1ZhEwJnr68g95NaTa6bzkZ5BAgsDwRwbXpjKYiBL3zaTS2?cluster=devnet), `test/fixtures/devnet-relay-run.json`

## 6. Every check paid the rate limit again (v0.5.0)

Checking my 63 devnet payments took over 90 seconds every run, most of it waiting out 429s. `check --cache <dir>` keeps finalized transactions on disk. On Dec 25, with an empty cache, the run took 107 seconds. The second took 3.6 and wrote the same CSV.

The signature lists are fetched again on every run, so a late or duplicate payment still shows up. Only finalized transactions go on disk, and anything read back that isn't a whole jsonParsed transaction is fetched again.

The first run is as slow as before, and the cache never re-checks what the node said the first time.

The video isn't posted yet. `test/cache.test.js`, and [`examples/replay-dup.mjs`](https://github.com/vigohan95/solpay-reconcile/blob/338c0aa/examples/replay-dup.mjs) replays the paid-twice invoice offline against a refreshed and a frozen signature list.

## 7. The CSV passed, the refund command didn't (v0.5.1, v0.5.2)

My bench only checked the CSV, and on 0.5.0 it was clean. So I ran `due`, the command a merchant reads before refunding, on the same 228 mainnet transactions with made-up invoices set 0.000001 USDC short. No refund was sent.

0.4.0 had warned in the CSV on all 28 payments whose source owner never signed, and still printed a refund address first. 0.4.1 already fixed that. The one still open in 0.5.0: 17 payments came out of several accounts and both the CSV and `due` named one of them. 0.5.1 lists them all.

Then a reviewer built a transaction where a second USDC transfer went to someone else, and 0.5.1 listed that sender as a payer too. The mainnet sample couldn't catch it, because I'd filtered those transactions out. 0.5.2 only counts accounts that transferred into the merchant.

The next synthetic test was worse. One wallet paid 1 USDC straight to the merchant, another paid 10 through a router whose balance ended unchanged. 0.5.2 told the merchant to refund the 1 USDC wallet 2. 0.5.3 gives no refund address unless the transfers into the merchant all came from accounts that ended with less and cover what arrived (`PAYER_UNCERTAIN` otherwise). None of the 228 mainnet transactions trips it.

0.5.3 still had a two-transfer hole: A sends B 10, B sends the merchant 11. B lost 1 and was told to get 2 back. 0.5.4 counts a source only for what it actually lost, and doesn't trust a source that was paid in the same transaction.

That check went blind once more: if the money reached the source through a token account opened and closed in the same transaction, the account isn't in the before or after balances, and I was throwing its transfer away. Balances before and after a transaction don't show accounts that only lived inside it. 0.5.5 keeps those transfers, and 0.5.6 reads such an account's owner from its initialize instruction. Which broke when the owner changed in the same transaction; 0.5.7 asks then. An account with neither a balance entry nor an initialize instruction stays invisible, and that's written down as a limit.

What I took from it: test the line a merchant acts on, not the field that feeds it. And a sample you filtered can't find bugs in what you filtered out.

`bench/run.mjs`, `node bench/show-due.mjs 0.4.0 M-002`, `test/reconcile.test.js`

## Still wrong

On all 17 recorded multi-source payments the tool lists every source and asks for confirmation. It also asks when the parsed transfers can't explain the inflow. It doesn't trace payment routes or work out who owns the excess. Exchange withdrawals are still open too.
