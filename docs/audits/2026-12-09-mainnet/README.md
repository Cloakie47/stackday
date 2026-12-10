# Mainnet checks, December 9, 2026

These are AI reviews and an AI red-team audit. They are not an independent human audit, and they do not replace one before real money goes in.

| Report | What it covers | Status |
|---|---|---|
| [contract-review.md](contract-review.md) | Every contract in `src/`, the mainnet deploy script and the Payroll price guard (#118), with live Base mainnet facts | Findings open. Contract fixes need agreement first. |
| [redteam-contracts.md](redteam-contracts.md) | The pilot contracts attacked on a Base mainnet fork. 58 controls, each with an attack test and a normal-use test | 48 verified, 5 failed, 5 not tested. Tests on branch `gg/redteam-tests`. |
| [live-rates-review.md](live-rates-review.md) | Every price and rate the app shows, measured against LI.FI (Jumper), Relay, KyberSwap, ParaSwap, the Aerodrome pool and Morpho | Led to the live market price in this PR |
| [redteam-app.md](redteam-app.md) | The app's mainnet path and the new `/api/quote` route attacked. 46 controls | 33 verified, 4 failed, 9 not tested at e2da093. All 4 failures and the Low items fixed in cf8b5ca. Re-audit of cf8b5ca: 40 verified, 2 failed (R-M1, R-L1), 9 not tested. Both fixed in the next commit on this branch, with I-10. |

## Test results, re-run by the lead reviewer on Foundry 1.10.1

- main b4a5c49: `forge test` 175 passed. Fork suites 9 of 9 passed.
- gg/payroll-price-guard e94ef73: `forge test` 130 passed. Fork suites, including `MainnetRehearsal`, 24 of 24 passed.
- gg/redteam-tests cc7bdae: `forge test` 146 passed (5 fork suites skipped by default). `REDTEAM_FORK=true FOUNDRY_PROFILE=fork forge test --match-path 'test/redteam/fork/*'` 47 of 47 passed. A passing `test_FINDING_*` test means the attack still works.
- Web on this branch (958c862): `npm test` 722 of 722 passed. `next build` passes on testnet and with `NEXT_PUBLIC_NETWORK=base`.
- Foundry 1.5.1 cannot run the Base stock tokens. Use 1.8.4 or later.

## Before a mainnet pilot (from both contract reports)

1. Merge the Payroll price guard (#118) after #117 is agreed. Without it, later buy lines and the emergency rule have no on-chain floor.
2. Decide on the stale-price gap. The floor uses an oracle price up to 26 hours old, so over a weekend a sandwich can take the difference. The fork test showed 2.71% lost on a 10,000 USDC buy. Options: a shorter price age for buys, or skipping buys while the market is closed. The live market quote in this PR is only a best-effort app-side layer. It raises `minOut` to the pool price less 0.5% only when a fresh exact quote arrives in time and is within 3% of a fresh oracle. It does nothing when the oracle is over 26 hours old (the buy is skipped anyway), when the pool is more than 3% from the oracle, when the quote fails or times out, or for direct contract calls. It is no substitute for the on-chain guard (#117, #118). Open product question: on mainnet, skip the buy (pay the share in USDC) when no fresh exact quote arrives? Today the floor then falls back to the oracle price less 1%. This needs a decision.
3. Borrowing has no on-chain price-age check, and the Morpho oracle has none either. The weekend stop and the pilot borrow limits are app rules only.
4. The Morpho AAPLc/USDC market had about 300 to 340 USDC free to borrow on December 9.
5. Re-run every fork suite on the exact merged commit.
6. Get an independent human audit.
