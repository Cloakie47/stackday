# Stackday mainnet contract review

Date: December 9, 2026. Reviewer: independent Claude session (read-only review, no transactions, no contract changes).

Short answer: the pilot contracts (Payroll, VaultFactory, EmployeeVault and three adapters) have no critical bug. The pilot can go ahead on Base mainnet once the on-chain price guard is merged and the fork rehearsal passes on a current Foundry. SipRouter, LimitOrders and GiftBox are not safe for mainnet yet. Each of them has an open price-protection issue or depends on a missing piece.

## 1. Scope

| Item | Commit |
|---|---|
| main (reviewed code) | `b4a5c49` (Merge PR #130) |
| gg/mainnet-prep (deploy script, rehearsal) | `476424e` |
| gg/payroll-price-guard (Payroll price floor) | `e94ef73` |
| Merge base of main and mainnet-prep | `c8dc520` |
| Merged tree main + price guard (built for testing only) | tree `a6b700b` |

Contracts reviewed line by line: `src/Payroll.sol`, `src/EmployeeVault.sol`, `src/VaultFactory.sol`, `src/SipRouter.sol`, `src/LimitOrders.sol`, `src/GiftBox.sol`, `src/adapters/ChainlinkPriceAdapter.sol` (including FeedOracle), `src/adapters/MorphoLendingAdapter.sol`, `src/adapters/SlipstreamSwapAdapter.sol`, `src/adapters/ERC4626YieldAdapter.sol`, `src/interfaces/IAdapters.sol`, `src/interfaces/IMorpho.sol`. Also `script/DeployMainnet.s.sol` and `test/fork/MainnetRehearsal.t.sol` (mainnet-prep), the Payroll diff on the price guard branch, and the chain guards of the other deploy scripts.

What the pilot deploys (DeployMainnet): ChainlinkPriceAdapter, MorphoLendingAdapter (existing AAPLc/USDC market, 62.5%), SlipstreamSwapAdapter (AAPLc/USDC pool), VaultFactory (with the EmployeeVault implementation), Payroll. It does not deploy SipRouter, GiftBox, LimitOrders, a yield adapter or any mock. That is checked: the script imports no mock.

### Branch state and conflicts

- main is 174 commits ahead of mainnet-prep. mainnet-prep has 8 commits main does not have.
- `git merge-tree --write-tree origin/main origin/gg/mainnet-prep` conflicts in 13 files, all in `web/` (dashboard, employer, layout, pay, risk pages, chat and keeper API routes, collateral-basket, chat/chain, confidential, contracts, usePortfolio, useTx). The price guard branch has the same 13 conflicts. No file in `src/`, `script/` or `test/` conflicts.
- Contract changes on main since the merge base: LimitOrders was added (with its tests and `script/DeployLimitOrders.s.sol`), `script/Deploy.s.sol` moved the testnet fees to 10/0/0, and `test/ZeroFees.t.sol` was added. Payroll, EmployeeVault, VaultFactory and all adapters are byte-for-byte the same as at the merge base. So the review of mainnet-prep still holds for main, and nothing on main changes the pilot contracts.
- I built the merged contract tree (main + price guard, `src`, `script`, `test` only) and all 186 unit tests pass. The merge is safe for the contracts. Only the web files need hand merging.

## 2. Findings table

Sorted by severity. "In pilot" means the contract is deployed by DeployMainnet.

| ID | Severity | Title | File:line | In pilot | Proof |
|---|---|---|---|---|---|
| F-02 | High | Limit orders and take profit fill at a floor fixed at creation, so a trigger can take the gap; no real sell route exists | LimitOrders.sol:281-342 (known gap noted at 33-40) | No | Existing test passes (run by name) |
| F-01 | Medium (High on a thin pool) | Anyone can sandwich a due recurring buy in one transaction | SipRouter.sol:132-148 | No | PoC passes (test/scratch) |
| F-03 | Medium | Payroll (main) has no on-chain price floor: only the first plan line is protected, and the emergency rule reuses a floor meant for another asset | Payroll.sol:282-291, 472-480 | Yes | PoC passes; fixed by price guard branch (checked) |
| F-04 | Low | Borrowing is allowed on a stale weekend price, and the Morpho oracle has no age check | EmployeeVault.sol:155-171, 364-369 | Yes | On-chain read |
| F-05 | Low | If the issuer blocks a vault address, its collateral and stock are trapped even when the owner is not blocked | EmployeeVault.sol:181-191, 357-362 | Yes | Not verified on fork (toolchain) |
| F-06 | Low | Anyone can release every missed payday of a schedule after the employer tops up | Payroll.sol:240-247 | Yes | Manual |
| F-07 | Low | Unbounded lists can be grown by anyone (views only) | Payroll.sol:219, 412, 328-333 | Yes | Manual |
| F-08 | Low | A USDC-blacklisted fee wallet or gift sender blocks funds | SipRouter.sol:169, GiftBox.sol:394/404/415, EmployeeVault.sol:353 | Partly | Manual |
| F-09 | Low | Price guard band of 50 bps will skip honest buys often (fails safe) | price guard branch, Payroll `_guardedMinOut` | Yes, after merge | Guard check run |
| F-10 | Low | ChainlinkPriceAdapter has no sequencer uptime check; age checks are left to each caller | ChainlinkPriceAdapter.sol:32-39 | Yes | Manual |
| F-11 | Info | Deploy script: two extra checks worth adding; testnet scripts have no chain guard | DeployMainnet.s.sol:156-177, DeployGifts.s.sol, DeployLimitOrders.s.sol | Yes | On-chain read |
| F-12 | Info | Nothing is upgradeable; a fix means a redeploy and users moving funds themselves | all | Yes | Manual |
| F-13 | Info | Payroll holds every employer's treasury in one contract | Payroll.sol:77 | Yes | Manual |
| F-14 | Info | Event detail: PlanCancelled has no asset and fires even with no plan | SipRouter.sol:124-127 | No | Manual |
| F-15 | Info | AAPLc multiplier: whether balanceOf changes with it was not verified | n/a | Yes | Not verified |

No Critical findings.

## 3. Finding details

### F-01 Medium (High on a thin pool): anyone can sandwich a due recurring buy in one transaction

- Where: `SipRouter.executePlan`, SipRouter.sol:132-148. Not in the pilot.
- What happens: anyone may call `executePlan(user, stock)` when a plan is due. Its only price protection is `minOut = oracle amount x (1 - maxSlippageBps)`, with up to 10% allowed. The caller controls the timing, so one attacker contract can (1) buy the stock in the pool to push the price up to the edge of the user's band, (2) call `executePlan`, which buys at the pushed price, (3) sell back. No mempool access is needed, so Base's private mempool does not help. Capital can come from a flash loan. It repeats on every plan, every interval.
- Proof (test/scratch/MainnetReviewPoC.t.sol, constant-product pool 200,000 USDC deep, 5 bps fee, 1,000 USDC plan):
  - 10% band: attacker puts in 10,108 USDC and nets 84.38 USDC. Alice gets 2.5754 AAPL instead of 2.8571 at the oracle (9.9% less).
  - 1% band (the app's default: `PLAN_SLIPPAGE_BPS = 100` in web/lib/actions.ts:19): attacker puts in 307 USDC and nets 2.76 USDC.
- The PoC pool is about 50 times shallower than the live one, so it proves the mechanism, not today's profit. On the live pool (block 68,189,273, 2026-12-09 14:57 UTC): virtual depth is about 10.4M USDC, so a 1% push costs about 52,000 USDC and about 47 USDC in pool fees (2 x 0.0452%). The gain is roughly push % x the victim's buy, so the attack breaks even near a 4,700 USDC buy whatever the band, as long as depth holds. The pool also holds only 294.39 AAPLc in total, and a 1% push already takes about 147 of them, so on this pool the push is capped near 2%. Today the practical exposure is therefore limited to large plans and about 2% of each. Why it still must be fixed: depth is not guaranteed (it changed between my two reads), SipRouter is meant for many assets whose pools may be far thinner, and on a thin pool the loss is the user's whole band (up to 10%) on every buy. That is why I rate it Medium today and High on a thin pool. The team's own notes call it High.
- Smallest fix: do not let a third party set the timing and the price. Options, in order of strength: (a) only the user, or a keeper the user names, may trigger; (b) a much tighter band (for example 50 bps, like the Payroll guard) plus a check that the pool price is near the oracle before the buy; (c) both.

### F-02 High: limit orders fill at a floor fixed at creation; no real sell route

- Where: `LimitOrders.fill` and `fillLeg`, LimitOrders.sol:281-342. The contract's own notes (lines 33-40) say this blocks mainnet. Not in the pilot.
- What happens: the floor is set when the order is created (limit price minus slippage). The oracle only decides when a fill may happen. When the market moves past the limit (a buy after a fall, a sell after a rise, or any take profit, whose floors sit at least the chosen gain below the market), anyone can trigger and sandwich the whole gap. Example: a take profit at +50% has floors at about the start value, so up to a third of the sale can be taken.
- Second problem: `ISellAdapter` has no mainnet implementation. The only one is `MockSellDesk` (a testnet mock with an owner). Any mainnet LimitOrders deploy today would have to wire a mock.
- Proof: `forge test --match-test test_audit_limitBuy_alsoHasTheFixedFloorGap` on main: `[PASS] (gas: 3468436)`. The owner gets half the fair amount (2 AAPL instead of 4) and the fill succeeds.
- Smallest fix: the one already proposed in the contract notes: floor = the higher of the stored floor and (oracle value at fill minus the owner's slippage). Build and audit a real sell adapter before any mainnet deploy.

### F-03 Medium: Payroll on main has no on-chain price floor

- Where: Payroll.sol:282-291 (`claim` passes one minOut), 480 (`minOut = 0` for every line after the first), 472-480 (the emergency rule replaces the lines with the rule's asset but keeps `minOuts[0]`, which was meant for the first chosen asset, maybe with other decimals). In the pilot.
- What happens: the contract trusts the caller's minOut. A multi-asset "every payday" plan claimed with `claim()` buys lines 2 and later at any price. With the emergency rule, a floor written for an 8-decimal asset means almost nothing for an 18-decimal one (or makes the buy impossible, which fails safe). Only the employee can claim, so an attacker needs to get a trade in just before the claim. That is harder on Base (private mempool) but not impossible. The pilot app sends a floor and hides "every payday", which lowers but does not remove the risk: a direct caller is not bound by the app.
- Proof: `test_PoC_F03_payroll_claim_secondLegHasNoFloor` (test/scratch). The AAPL pool is pushed up, Alice claims with a floor for the ETH line only, and the AAPL line buys 1.2652 AAPL instead of 2.8571 (44% of fair). No revert. The emergency rule part (reuse of `minOuts[0]`) is from reading the code only; the PoC does not cover it.
- Fix: merge `gg/payroll-price-guard`. I ran the same scenario against the guard version (oracle floor 50 bps, 26 hours age): the AAPL line was skipped and paid in USDC (Alice received the full 10,000 USDC). The guard applies to every line and to the emergency rule. It also refuses a stale or future price. Its unit tests pass (130 on the branch, 186 on the merged tree).

### F-04 Low: borrowing on a stale price; Morpho oracle has no age check

- Where: `EmployeeVault.borrow` and `_checkCap`, EmployeeVault.sol:155-171, 364-369. These use `adapter.maxDebt`, which reads the Morpho oracle.
- What happens: the Morpho AAPLc oracle (`0xEcC5...AB0e`) is a plain Chainlink wrapper with one feed (`BASE_FEED_1` = the same AAPL feed, no other feeds) and no age check. From Friday close to Monday the price is frozen while the pool keeps trading. A vault can borrow against Friday's price, and a Monday gap can liquidate it in one step. The default borrow cap (50% of the liquidation line, at most 85%) limits the damage. The app blocks borrowing on a stale price, but the contract does not.
- Proof: on-chain reads in section 5.
- Smallest fix: in `borrow` and `_removeCollateral`, refuse when the price adapter's `updatedAt` is older than a set age (one immutable, like SipRouter's `maxPriceAge`). Repay and adding collateral should stay open.

### F-05 Low: a blocked vault traps its collateral

- Where: `EmployeeVault.withdraw` and `_removeCollateral`, EmployeeVault.sol:181-191, 357-362.
- What happens: AAPLc is a B20 precompile with a blocklist, a global pause and a seize power held by the issuer (externally owned accounts, no timelock, per the team's evidence in docs/MAINNET-PILOT.md). Collateral always comes back to the vault first (`withdrawCollateral(amount, address(this))`) and then goes to `to`. If only the vault address is blocked, the owner cannot get the collateral out to a clean address even though Morpho could send it straight there. A blocked vault also cannot receive new collateral, so the emergency rule's lock and `depositStockAsCollateral` fail (Payroll then pays that share in USDC). It can still be liquidated, because Morpho holds the collateral, not the vault. Other effects, for the record: a global pause blocks withdraw, collateral moves and Morpho liquidations while interest keeps growing; repay in USDC still works; Payroll pays a failed buy in USDC, so salaries are never stuck; a seize from the Morpho contract would hit every borrower in the market.
- Proof: not verified on a fork, because this machine's Foundry cannot run the B20 precompile (see section 4).
- Smallest fix: when the requested amount is collateral, call `adapter.withdrawCollateral(amount, to)` directly instead of routing through the vault.

### F-06 Low: anyone can release every missed payday after a top-up

- Where: `Payroll.runSchedule`, Payroll.sol:240-247.
- What happens: while a schedule is active but unfunded, missed paydays pile up. Once the employer deposits (for example for a one-off run), anyone can call `runSchedule` once per missed payday and spend the treasury on the backlog first. All schedules and runs share one `employerBalance`, so the caller also picks which schedule gets paid first. This is how the code is documented to work, but an employer may not expect it.
- Smallest fix: let `runSchedule` skip paydays more than one interval old (as `setScheduleActive` already does on resume), or let the employer choose that behaviour per schedule.

### F-07 Low: lists anyone can grow

- Where: Payroll.sol:219 (`createSchedule` needs no funds and pushes onto any address's `_schedulesOfEmployee`), 412 (`_runIdsOf` grows with every run, including 1-unit runs), 328-333 (`totalClaimable` loops over all of them).
- What happens: a spammer can make `schedulesOfEmployee`, `runIdsOf` and `totalClaimable` expensive or too big for an RPC call. Funds are not at risk. The app's views for that employee may break.
- Smallest fix: require a funded treasury for `createSchedule`, or have the app page through the lists and ignore tiny runs.

### F-08 Low: blacklisted fee wallet or gift sender

- `SipRouter._buy` sends the fee first (line 169). If Circle blacklists the fee wallet, every recurring plan reverts. Payroll is fine: the failed buy is caught and paid in USDC.
- `EmployeeVault._payBorrowFee` (line 353) would make repay revert, but the borrow fee is 0 on mainnet, so this cannot happen in the pilot.
- `GiftBox` refunds only go to `g.sender` (lines 394, 404, 415). A blacklisted sender's expired box is stuck for good.
- Smallest fix: skip the fee on transfer failure (or pull pattern), and let a gift sender name a refund address.

### F-09 Low: the 50 bps price guard will skip honest buys

- Where: price guard branch, `Payroll._guardedMinOut`, and `PAYROLL_BUY_SLIPPAGE_BPS = 50` in DeployMainnet.
- What happens: the band equals the feed's own 0.5% update trigger (figure from the team's docs/PLAN.md, not read from chain), and the pool fee and price impact come on top. In my guard check, an honest 1,000 USDC line in a 200,000 USDC pool was skipped together with the manipulated one. On the live pool the price was 0.10% below the oracle at block 68,189,273 (0.28% below at block 68,184,638), so small buys pass today. Buys during fast moves and large buys will often be skipped and paid in USDC. Also, on weekends and on any skip the emergency rule cannot lock new collateral. All of this fails safe.
- Fix: none required for the pilot. Tell users a skipped buy is paid in USDC, and watch the skip rate.

### F-10 Low: price adapter checks

- `ChainlinkPriceAdapter.getPrice` (lines 32-39) checks only that the answer is above zero. There is no Base sequencer uptime check, and age checks are left to each caller (SipRouter, GiftBox, LimitOrders and the guarded Payroll do it; Payroll on main does not). After a sequencer outage, a price under 26 hours old could still be out of date.
- Smallest fix: read the Chainlink L2 sequencer uptime feed and add a short grace period after it comes back.

### F-11 Info: deploy scripts

- DeployMainnet has good guards: chain 8453 only, the market id must hash to USDC/AAPLc/62.5%, a fresh 8-decimal feed, a Safe with threshold 2 or more as fee wallet, never writes a Sepolia file, no private key. Two checks worth adding: the Morpho oracle's `BASE_FEED_1` equals `AAPL_FEED` (true today, read below), and the pool's factory returns this pool (true today: factory `0x9CB2...7a76` returns it for tick spacing 10).
- `DeployGifts.s.sol` and `DeployLimitOrders.s.sol` have no chain guard. They read `mockSwapAdapter` and `mockSellDesk` from a Sepolia file, set the price age to 0 and use `PRIVATE_KEY`. Against the pilot's deployment file they would fail (no mock keys). Add `require(block.chainid == 84532)` to both so they cannot be misused.

### F-12 Info: nothing is upgradeable

Every contract is ownerless and immutable. That is good for trust, but any fix means a new deployment. A new VaultFactory gives every user a new vault address, and users must move their own funds. Plan the migration path before the pilot grows. Also, each vault authorises the lending adapter at Morpho for all markets (Morpho's authorisation is global). The adapter only ever acts for its caller in its own market, which I checked.

### F-13 Info: one Payroll contract holds all treasuries

Balances are tracked per employer and cannot be mixed up. But if Circle froze USDC at the Payroll address, every employer's treasury and every unclaimed salary would be frozen at once.

### F-14 Info: event detail

`SipRouter.PlanCancelled(user)` does not say which asset, and it fires even when there was no plan. Indexers cannot tell which plan ended.

### F-15 Info: AAPLc multiplier

`multiplier()` returns 1.000500389301980219. The team's notes say the feed price already includes it. I did not verify whether `balanceOf` changes when the multiplier changes. If balances rebase, Morpho collateral (stored as fixed units) would not grow with them. Not verified.

### What I checked and found sound

- Access control: only the vault owner moves value out of a vault. Anyone can only add stock, add collateral with their own tokens, or repay. `executeSip` is callable only by Payroll itself. Adapters act only for `msg.sender`.
- Reentrancy: every state-changing entry point has a transient reentrancy guard. Morpho is called with empty callback data. The pool callback only accepts the pool being swapped with (transient `_activePool`). B20 has no transfer hooks.
- Approvals: every approval to an adapter or pool is exact or reset to 0 afterwards. The only lasting permission is the vault's Morpho authorisation of the fixed adapter, by design.
- Maths: fee and SIP shares round down in the user's favour, the salary remainder is always paid out, and `repayAll` uses Morpho's own rounding in the same block.
- Funds stuck: Payroll, the swap adapter and the yield adapter end every call holding nothing extra. A failed buy at claim is undone and paid in USDC.

## 4. Test results

Foundry: the reviewer first ran `forge 1.5.1-stable`, which cannot run the B20 precompile (AAPLc calls end in `OpcodeNotFound`). **Update, 2026-12-09:** Foundry 1.10.1 was installed from the official GitHub release (checksum matched) and the fork suites were re-run by the lead reviewer. All of them pass, so the earlier fork failures were the old toolchain, not the contracts.

| Run | Result |
|---|---|
| `forge build` on main b4a5c49 | OK |
| `forge test` on main b4a5c49 | 175 passed, 0 failed |
| `forge test` on gg/payroll-price-guard e94ef73 | 130 passed, 0 failed |
| `forge test` on merged tree main + price guard | 186 passed, 0 failed |
| `FOUNDRY_PROFILE=fork forge test` on main (latest block) | Foundry 1.5.1: 6 passed, 3 failed (toolchain). **Foundry 1.10.1: 9 passed, 0 failed** |
| Fork suites incl. `MainnetRehearsal` (pinned block 62,180,000) on gg/payroll-price-guard e94ef73 | Foundry 1.5.1 on the merged tree: 10 passed, 5 failed (toolchain). **Foundry 1.10.1 on the branch: 24 passed, 0 failed** (130 unit tests also pass). Its `src/`, `script/` and `test/` merge cleanly with main and main has not changed those contracts, but the merged commit itself was not re-run on 1.10.1 |
| PoC `test/scratch/MainnetReviewPoC.t.sol` on main | 3 passed. These tests assert the bad behaviour, so a pass means the bug is reproduced. They will fail once the bug is fixed |
| Same F-03 scenario against the price guard | passed: the manipulated line was skipped and paid in USDC |

Reproduction kept: `test/scratch/MainnetReviewPoC.t.sol` (untracked, in the review worktree `C:\Stackday\team-repo\wt-mainnet-review`). Run: `forge test --match-path test/scratch/MainnetReviewPoC.t.sol -vv`. It includes a small constant-product pool so a price can be pushed. It is worth keeping until F-01 and F-03 are fixed.

## 5. Live facts (read-only RPC, https://mainnet.base.org)

All numbers below were read in one batch pinned to block 68,189,273 (block time 1796828230 = 2026-12-09 14:57:10 UTC; local clock 2026-12-09T14:57:10Z). AAPLc's code was read at the latest block at 14:41 UTC (cast code has no block option in this version).

| Fact | Value |
|---|---|
| Chainlink "Coinbase AAPL" feed `0x787f...F988` | 352.89481 USD, 8 decimals, updated 1796771754 (2026-12-08 23:15:54 UTC) |
| Feed age at block 68,189,273 | 56,476 seconds = 15.7 hours (under the 26 hour limit; Wednesday, before the US open) |
| AAPLc `0xb200...d1fb` | code `0xef` (B20 precompile), 8 decimals, total supply 5,922.21 AAPLc, `multiplier()` 1.000500389301980219, `owner()` reverts |
| Morpho market `0xae1a...3c28` | USDC loan, AAPLc collateral, oracle `0xEcC5...AB0e`, IRM `0x4641...2687`, LLTV 62.5% |
| Market supply / borrow | 3,493.27 USDC supplied, 3,155.36 USDC borrowed |
| Free liquidity | **337.91 USDC** (utilisation 90.3%) |
| Morpho oracle | price 3.5289e36 (352.89 USD per AAPLc); `BASE_FEED_1` = the AAPL feed; no second feed, no vault; no age check |
| Slipstream pool `0xF5FC...6BA6` | token0 USDC, token1 AAPLc, tick spacing 10, fee 0.0452%, factory `0x9CB2...7a76` (getPool returns this pool) |
| Pool price | about 352.53 USD per AAPLc, 0.10% below the oracle |
| Pool balances | 173,177.22 USDC and 294.39 AAPLc |
| Pool in-range liquidity | L = 5.561e12, virtual depth about 10.4M USDC and 29,600 AAPLc. A 1% push costs about 52,000 USDC and takes about 147 AAPLc, so the real 294 AAPLc cap any push near 2% |

## 6. Go / no-go for a mainnet pilot

Pilot scope: USDC and AAPLc, Payroll (runs, schedules, claim with a one-time buy), vault, borrow, repay, withdraw.

**Verdict: conditional GO for the pilot. NO-GO for SipRouter, LimitOrders and GiftBox on mainnet.**

Must be done before the pilot:

1. Merge `gg/payroll-price-guard` (fixes F-03). The contract merge is clean. Resolve the 13 web conflicts by hand.
2. Done for the branch: on Foundry 1.10.1 all fork suites pass on gg/payroll-price-guard (24 of 24) and on main (9 of 9). Still to do: re-run them on the exact final merged commit after the web conflicts are resolved.
3. Accept the market capacity: 337.91 USDC is free to borrow today. Either keep the borrow feature tiny (the app's 100 USDC per wallet cap) or have someone supply USDC, which is a real-money decision for the founder.
4. Keep the app rules that cover contract gaps: no borrow on a stale price (F-04), the 50% cap, the issuer notice (F-05), the kill switch.
5. Deploy with a real Safe (threshold 2 or more) as fee wallet, on a weekday in market hours, as the script already enforces.

Can wait until after the pilot starts (fix before scaling): F-04 on-chain age check for borrow, F-05 direct collateral withdraw, F-06 to F-10, the two extra deploy checks in F-11, and a migration plan (F-12).

Must be fixed before those features go to mainnet: F-01 (SipRouter), F-02 plus a real sell adapter (LimitOrders), and for GiftBox a price source for every listed asset (deSPXA's feed is reader-restricted) and the refund issue in F-08.

## 7. Not covered

- B20 transfer rules (blocklist, pause, seize) against our flows: the fork tests now pass on Foundry 1.10.1, but none of them simulates the issuer blocking or pausing, so that is still not verified.
- Liquidity in the pool outside the current price range, and the real cost of moving the price more than about 1%.
- Who holds the AAPLc pause and seize roles (the team's notes say they could not be listed either).
- The web app, the keeper, the API routes and the Supabase backend. This review covers contracts and deploy scripts only.
- Morpho, the Morpho oracle contract, the Aerodrome pool code and Circle USDC were treated as trusted external code.
- Gas costs and limits of `MAX_SCHEDULE_EMPLOYEES = 200` runs on mainnet.
- Formal verification or long fuzzing campaigns beyond the existing suites.
