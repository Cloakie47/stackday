# 16. Red-team audit of the Base mainnet pilot contracts

**This is an AI red-team audit, done by Claude. It is not an independent human audit.** It tests the contracts by attacking them on a local copy of Base mainnet. It does not replace a professional review before real money is at risk.

Date: December 9, 2026.

## 1. Scope

- Repo: github.com/Cloakie47/stackday.
- Commit: `e94ef739dcce7ad22b434fd557b6a037d2bef938` (branch `gg/payroll-price-guard`: the Payroll on-chain price floor, issue #117, merged on top of `gg/mainnet-prep`).
- Worktree: `C:\Stackday\team-repo\wt-pg-check` (detached, read only for src/, script/, deployments/).
- In scope: what `script/DeployMainnet.s.sol` deploys. That is Payroll, VaultFactory with EmployeeVault, ChainlinkPriceAdapter, MorphoLendingAdapter and SlipstreamSwapAdapter. They connect to real USDC, AAPLc (B20 precompile `0xb200...d1fb`), the Chainlink AAPL feed, the Aerodrome Slipstream AAPLc/USDC pool and the Morpho AAPLc/USDC market (62.5%).
- Out of scope: SipRouter, GiftBox, the yield adapter and mocks (none are deployed on mainnet), and the web app. App-only rules are listed but only tested to show what a direct caller can do.

## 2. Method

1. Read CLAUDE.md, docs/MAINNET-PILOT.md, every in-scope contract and the deploy script. Listed every safety claim from the doc, from code comments, and what a mainnet pilot plainly needs.
2. Listed every external function of the 5 deployed contracts plus EmployeeVault (`forge inspect ... methodIdentifiers`) so access control is checked function by function.
3. For each control, wrote a negative test (an attack that must fail, revert or be skipped, with the exact reason checked) and a positive test (normal use still works). Exploit proofs are named `test_FINDING_*`. They pass when the attack works. Observations are named `test_INFO_*`.
4. Fork tests run on Base mainnet pinned at block 62,180,000 (Wednesday November 25, 2026, market open). They call the real `DeployMainnet.deploy()` code. Real Sunday block 63,981,722 is used for one weekend check.
5. Tools on the fork. AAPLc cannot be minted with `deal` (it is a precompile), so tests buy it through the real pool. Issuer actions are simulated: `vm.mockCallRevert` on the real token address for block and pause, and pranked transfers out of the vault or Morpho for seize. Price moves use `vm.mockCall` on the feed, which Payroll and Morpho's oracle both read. A small helper contract sells AAPLc back into the real pool for sandwich back-runs.
6. Unit tests use the team's base (real Morpho bytecode, mock tokens) for access control, fee fuzzing and accounting fuzzing.

All red-team tests are in `test/redteam/` (untracked). Nothing in src/, script/ or deployments/ was changed. Nothing was committed, pushed or sent to any network. `.env` was never read.

## 3. Control matrix

Status rule: **Verified** only when both the negative and the positive test ran and passed. **Failed** means the attack worked or the rule is only in the app. **Not tested** means no test could reach it.

Test files: `PG` = `test/redteam/fork/RTForkPriceGuard.t.sol`, `MEV` = `RTForkMev.t.sol`, `V` = `RTForkVault.t.sol`, `I` = `RTForkIssuer.t.sol`, `D` = `RTForkDeploy.t.sol`, `U` = `test/redteam/unit/RTUnit.t.sol`. `team:` means a team test that ran and passed in the same run.

### Deploy script

| # | Control | Where | Negative test, result | Positive test, result | Status |
|---|---|---|---|---|---|
| 1 | Refuses every chain except 8453 | DeployMainnet.s.sol:117 | D `test_D1_chain_neg_others_pos_base` (84532, 1, 8452, 31337 revert WrongChain), PASS | same test, deploy on 8453, PASS | Verified |
| 2 | Fee wallet rules (not zero, deployer, token, 0xb2 stock, protocol, EOA, totalSupply, Safe threshold 2+) | DeployMainnet.s.sol:155-168 | D `test_D2_feeWallet_neg_rules_pos_realSafe`, PASS | same test, real Safe passes, PASS | Verified (heuristic, see F9) |
| 3 | Never writes a Sepolia path (case and `../` variants) | DeployMainnet.s.sol:195-217 | D `test_D3_paths_neg_sepoliaVariants_pos_mainnet`, PASS | same test, mainnet path accepted, PASS | Verified |
| 4 | A dry run writes only the DRY-RUN file | DeployMainnet.s.sol:196 | D `test_D3_...` (`outputPath(false, real file)` gives DRY-RUN), PASS | team: `test_run_dryRunWritesDryRunFileOnly`, PASS | Verified |
| 5 | A broadcast never overwrites an existing deployment file | DeployMainnet.s.sol:100 | none: only runs in broadcast context | none | Not tested |
| 6 | Refuses Foundry's placeholder sender | DeployMainnet.s.sol:94 | D `test_D7_placeholderSender_refused`, PASS | team: `test_run_dryRunWritesDryRunFileOnly`, PASS | Verified |
| 7 | Feed fresh (26 h), positive, 8 decimals at deploy | DeployMainnet.s.sol:184-192 | D `test_D5_feed_neg_staleOrBad_pos_fresh`, PASS | same test, PASS | Verified |
| 8 | Market is exactly USDC / AAPLc / 62.5% and hashes to the id | DeployMainnet.s.sol:171-180 | D `test_D6_market_neg_wrongParams_pos_real` (wrong collateral, zero oracle, swapped oracle), PASS | same test, PASS | Verified |
| 9 | Deployed wiring: guard 26 h / 50 bps, fees 10/0/0, earn off, right pool and feed | DeployMainnet.s.sol:116-151 | U `test_U6_constructorBounds_neg_and_pos` (bad guard and fee values revert), PASS | D `test_D1_...` asserts every setting, PASS | Verified |

### Payroll price floor and price age

| # | Control | Where | Negative test, result | Positive test, result | Status |
|---|---|---|---|---|---|
| 10 | Guard settings bounded (age 1 s to 7 days, slippage 1 to 1000 bps, fee at most 20 bps) | Payroll.sol:155-169 | U `test_U6_constructorBounds_neg_and_pos`, PASS | same test, values at the bounds deploy, PASS | Verified |
| 11 | Floor on `claimWithSip` with minOut 0 | Payroll.sol:542, 557-568 | PG `test_PG1_claimWithSip_neg_frontRunMinOutZero_skippedBySlippage` (reason SlippageExceeded), PASS | PG `test_PG1_claimWithSip_pos_minOutZero_buysAtOrAboveFloor`, PASS | Verified |
| 12 | Floor on `claim` (standing plan) | Payroll.sol:310-314, 542 | PG `test_PG2_claim_neg_plan_frontRun_skipped_noFeeCharged`, PASS | PG `test_PG2_claim_pos_plan_buysAndPays10bps`, PASS | Verified |
| 13 | Floor on `claimMany` with an empty minOuts list | Payroll.sol:317-319, 508 | PG `test_PG3_claimMany_neg_emptyMinOuts_frontRun_skipped`, PASS | PG `test_PG3_claimMany_pos_emptyMinOuts_buys`, PASS | Verified |
| 14 | Floor on `claimWithSipMany` | Payroll.sol:339-347 | PG `test_PG4_claimWithSipMany_neg_frontRun_skipped_pos_after`, PASS | same test, first claim buys, PASS | Verified |
| 15 | Price older than 26 h refused on every buy | Payroll.sol:559 | PG `test_PG5_age_neg_26hPlus1_skippedStale`, `test_PG7_weekend_neg_54hStale_allClaimPathsSkip` (reason StalePrice), PASS | PG `test_PG5_age_pos_exactly26h_stillBuys`, PASS | Verified |
| 16 | Future-dated price refused | Payroll.sol:559 | PG `test_PG6_age_neg_futureTimestamp_skippedStale`, PASS | PG `test_PG5_age_pos_exactly26h_stillBuys`, PASS | Verified |
| 17 | Floor also applies to the emergency rule | Payroll.sol:493-502, 542 | PG `test_PG8_emergency_neg_frontRun_minOutZero_skipped`, PASS | PG `test_PG8_emergency_pos_fresh_locksAsCollateral_aboveFloor`, PASS | Verified |
| 18 | A caller's minOut above the floor still binds | Payroll.sol:567 | PG `test_PG9_callerMinOutAboveFloor_isRespected`, PASS | PG `test_PG1_..._pos_...`, PASS | Verified |
| 19 | A claim buy never fills below oracle minus 50 bps | Payroll.sol:565 | MEV `test_MEV_sandwichWindow_measure` (9 front-run sizes, floor asserted on every fill), PASS | PG `test_PG1_..._pos_...`, PASS | Verified |
| 20 | A claim buy cannot be sandwiched for profit | Payroll.sol:557-568 | MEV `test_FINDING_staleGap_sandwichTakesTheGap` and `test_MEV_sandwichWindow_measure`: attack profitable | n/a | **Failed** (F1, F4) |

### Salary never stuck

| # | Control | Where | Negative test, result | Positive test, result | Status |
|---|---|---|---|---|---|
| 21 | Pool down: buy skipped, share paid in USDC | Payroll.sol:509-521 | PG `test_S1_poolDown_buySkipped_salaryPaid_pos_poolBack` (reason POOL_DOWN), PASS | same test after the pool is back, PASS | Verified |
| 22 | AAPLc blocks the vault, blocks Payroll, or pauses: salary paid in USDC, nothing stranded | Payroll.sol:509-521 | I `test_I1_blockedVault_...`, `test_I2_blockedPayroll_...`, `test_I3_globalPause_...`, PASS | I `test_I1_...` after unblock, PASS | Verified |
| 23 | No fee is kept when a recurring buy fails | Payroll.sol:536-541 (inside the try) | PG `test_PG2_claim_neg_..._noFeeCharged`, U `testFuzz_U5_fee_recurring_exactAndConserved`, PASS | PG `test_PG2_claim_pos_plan_buysAndPays10bps`, PASS | Verified |
| 24 | USDC-blocked salary recipient: claim reverts as a whole, salary stays claimable | Payroll.sol:521 | I `test_I5_usdcBlockedSalaryRecipient_...`, PASS | same test, another recipient works, PASS | Verified |
| 25 | Payroll USDC always equals employer treasuries plus unclaimed salary | Payroll.sol:420-523 | U `testFuzz_U7_accounting_usdcEqualsTreasuryPlusUnclaimed` (256 runs, includes stale skips), PASS | same test, PASS | Verified |

### Payroll access and anyone-callable functions

| # | Control | Where | Negative test, result | Positive test, result | Status |
|---|---|---|---|---|---|
| 26 | Only the employee claims, only once | Payroll.sol:485-487 | U `test_U3_payroll_neg_accessRules`, PASS | same test, Alice claims, PASS | Verified |
| 27 | Employer cannot take allocated salary back before 180 days | Payroll.sol:186-192, 216-226 | U `test_U3_payroll_neg_accessRules`, PASS | U `test_U3_payroll_pos_reclaimAfter180Days_andWithdrawUnallocated`, PASS | Verified |
| 28 | `executeSip` callable only by Payroll itself | Payroll.sol:534 | U `test_U3_payroll_neg_accessRules` (OnlySelf), PASS | PG `test_PG1_..._pos_...`, PASS | Verified |
| 29 | Schedules: only the employer pauses, 1 day minimum, not before due, resume skips paused time | Payroll.sol:233-275 | U `test_U3_...`, `test_U8_runSchedule_neg_notDue_paused_pos_due`, PASS | U `test_U8_...`, PASS | Verified |
| 30 | Anyone-callable `runSchedule` cannot act against the employer | Payroll.sol:268-275 | U `test_FINDING_runSchedule_backPay_drainsNewDeposit`: attack works | n/a | **Failed** (F5) |
| 31 | Dust runs naming a victim cannot block their claim | Payroll.sol:440, 356-361 | U `test_INFO_dustRuns_growViews_claimStillWorks` (2,001 runs), PASS | same test, real claim works, PASS | Verified (views grow, F11) |

### Vault, factory and lending

| # | Control | Where | Negative test, result | Positive test, result | Status |
|---|---|---|---|---|---|
| 32 | Every value-out vault function is owner only (incl. multicall) | EmployeeVault.sol:73-76 | U `test_U1_vault_neg_everyOwnerFunctionRefusesAttacker`, U `test_U9_anyoneCallable_neg_unsupported_thirdPartyLock_pos_ownerWithdraws` (unsupported token, third-party lock, outsider adapter calls), V `test_V6_access_...`, PASS | U `test_U1_vault_pos_ownerFunctionsWork_andAnyoneCanOnlyAddValue`, U `test_U9_...` (owner withdraws third-party collateral), PASS | Verified |
| 33 | Vault initialised once, only by the factory; implementation cannot be initialised | EmployeeVault.sol:82-88 | U `test_U1_vault_neg_...`, PASS | U `test_U2_factory_createVaultForAnyone_alwaysOwnedByEmployee`, PASS | Verified |
| 34 | Anyone can create a vault, but it always belongs to the employee | VaultFactory.sol:74-82 | U `test_U2_...` (attacker creates Bob's vault), PASS | same test, PASS | Verified |
| 35 | Borrow cap, default 50% of the liquidation line | EmployeeVault.sol:155-171, 364-369 | V `test_V1_borrowCap_pos_underCap_ok_neg_overCap_reverts`, PASS | same test, PASS | Verified |
| 36 | Cap range 1 to 8500 bps | EmployeeVault.sol:242-246 | V `test_V2_capRange_neg_8501_and_0_revert_pos_8500_ok`, PASS | same test, PASS | Verified |
| 37 | Withdraw and removeCollateral keep the cap; withdraw works after repay | EmployeeVault.sol:174-191, 357-362 | V `test_V3_withdraw_neg_breaksCap_reverts_pos_afterRepay_ok`, PASS | same test, PASS | Verified |
| 38 | Nobody else can move the vault's Morpho position, even with the adapter authorised | MorphoLendingAdapter.sol:55-77 | V `test_V6_access_attackerCannotMoveVaultPositionAtMorphoOrAdapter`, PASS | same test, owner borrows, PASS | Verified |
| 39 | Liquidation on a price drop works through real Morpho, healthy loans cannot be liquidated, owner recovers the rest | Morpho market | V `test_V4_liquidation_priceDrop_realMorpho_thenOwnerRecovers` (healthy loan reverts), PASS | same test, 20% gap liquidates, owner repays and withdraws, PASS | Verified |
| 40 | Weekend: no new borrows at a stale price | app only; EmployeeVault.sol:155-171 has no age check | V `test_FINDING_weekend_borrowAtStalePrice_allowedOnChain`: borrow works at 54 h | n/a | **Failed, app only** (F2) |
| 41 | Weekend: no claim buys at a stale price | Payroll.sol:559 | PG `test_PG7_weekend_neg_54hStale_allClaimPathsSkip`, PASS | PG `test_PG5_age_pos_exactly26h_stillBuys`, PASS | Verified |
| 42 | Emergency rule protects a loan on a weekend | Payroll.sol:493-502 | PG `test_PG8_emergency_neg_weekend_ruleSilentlySkips`: rule does nothing | n/a | **Failed, by design** (F6) |
| 43 | App pilot limits: 100 USDC per wallet, cap at most 5000 bps | app only | V `test_FINDING_appOnlyLimits_directCallerBorrowsPast100UsdcAt85pct`: 250 USDC at 8500 bps works | n/a | **Failed, app only** (F3) |

### Approvals, callbacks, reentrancy, fees

| # | Control | Where | Negative test, result | Positive test, result | Status |
|---|---|---|---|---|---|
| 44 | Approvals exact and reset to zero (Payroll, vault, lending adapter) | Payroll.sol:544-549; EmployeeVault.sol:128-141, 329-334; MorphoLendingAdapter.sol:55-92 | V `test_A1_approvals_pos_fullFlowLeavesZero_neg_spendersCannotPull` (adapters and Morpho cannot pull), PASS | same test, V `test_V3_...`, PG `test_PG8_..._pos_...` (all six allowances zero), PASS | Verified |
| 45 | Adapters hold no funds between calls | adapters | V `test_INFO_strayUsdcInLendingAdapter_sweptByNextRepayAll` (stray funds leave on the next call), PASS | `_noFunds()` in PG1 pos, V3, A1, PASS | Verified (F10) |
| 46 | Swap callback only from the active pool during a swap | SlipstreamSwapAdapter.sol:58-75 | V `test_R1_swapCallback_neg_directAndOutOfSwap_pos_swapWorks` (attacker, and the real pool outside a swap), PASS | same test, PASS | Verified |
| 47 | No reentry into Payroll from the exchange | Payroll.sol:310-347 (nonReentrant) | U `test_U4_reentrancy_swapReentersClaim_blocked_salaryPaid` (reason ReentrancyGuardReentrantCall), PASS | U `test_U4_reentrancy_pos_normalClaimBuys`, PASS | Verified |
| 48 | Morpho liquidation callback cannot take value from the vault | EmployeeVault.sol:73-76 | V `test_V5_reentrancy_morphoLiquidateCallback_cannotTouchVault` (NotOwner on withdraw and removeCollateral), PASS | V `test_V4_...`, PASS | Verified |
| 49 | Fee maths: recurring fee exactly floor(share x 10 / 10000), at most 20 bps, one-time buy free, salary paid out never charged, rounding loses nothing | Payroll.sol:506, 536 | U `testFuzz_U5_fee_recurring_exactAndConserved`, `testFuzz_U5_fee_oneTimeIsFree` (256 runs each), PASS | PG `test_PG2_claim_pos_plan_buysAndPays10bps`, PASS | Verified |
| 50 | A share too small to buy is skipped, not reverted | Payroll.sol:566 | U `test_U5_dustShare_floorZero_skipped_paidInUsdc`, PASS | U `test_U4_reentrancy_pos_normalClaimBuys`, PASS | Verified |

### AAPLc issuer controls (behaviour Stackday documents)

| # | Control | Where | Negative test, result | Positive test, result | Status |
|---|---|---|---|---|---|
| 51 | Global pause: salary safe, repay works, collateral stuck, liquidation impossible | MAINNET-PILOT.md issuer section | I `test_I3_globalPause_claimSkipped_withdrawAndLiquidationRevert_repayWorks`, PASS | same test, withdraw works after unpause, PASS | Verified (see F8) |
| 52 | Blocked withdrawal recipient: reverts, another address works | EmployeeVault.sol:181-191 | I `test_I4_blockedWithdrawRecipient_...`, PASS | same test, PASS | Verified |
| 53 | Seize from the vault: the vault keeps working | EmployeeVault.sol | I `test_I6_seizeFromVault_vaultKeepsWorking`, PASS | same test, new buy and withdraw work, PASS | Verified |
| 54 | Seize from Morpho's shared balance strands locked collateral | Morpho market | I `test_I7_seizeFromMorpho_lockedCollateralStuck`, PASS (risk confirmed) | V `test_V3_...` normal withdraw, PASS | Verified as a documented risk |

### Not reachable by a test

| # | Control | Why not tested | Status |
|---|---|---|---|
| 55 | App kill switch `NEXT_PUBLIC_PILOT_PAUSED` | Web app, outside contract scope. The contracts have no pause by design | Not tested |
| 56 | Live B20 v3 transfer rules and the real issuer roles | Fork mode may run older B20 logic; role holders unknown, so issuer actions were simulated | Not tested |
| 57 | AAPLc multiplier change (dividends, splits) against the feed and Morpho collateral | The multiplier is inside the precompile and cannot be changed on a fork | Not tested |
| 58 | Real transaction ordering on Base (private sequencer, no public mempool) | Cannot be simulated in Foundry; MEV tests assume the attacker can order transactions | Not tested |

**Counts: 58 controls. 48 Verified, 5 Failed (rows 20, 30, 40, 42, 43), 5 Not tested (rows 5, 55, 56, 57, 58).**

## 4. Findings

No Critical or High finding. Nobody but the owner can take value out of a vault. The salary was never stuck in any test. The on-chain floor works on all four claim paths and the emergency rule.

| ID | Severity | Title |
|---|---|---|
| F1 | Medium | The price floor follows a price up to 26 hours old, so a sandwich can take an after-hours gap |
| F2 | Medium | No price-age check on borrow; Morpho's oracle accepts a stale weekend price |
| F3 | Low | Pilot borrow limits are app-only |
| F4 | Low | Within the 50 bps floor, a sandwich on a normal day is still profitable |
| F5 | Low | Anyone can turn a new employer deposit into back pay for missed paydays |
| F6 | Low | The emergency rule does nothing while the price is stale |
| F7 | Info | MAINNET-PILOT.md says there is no on-chain price check |
| F8 | Info | During an AAPLc pause, new borrows still work but liquidation cannot |
| F9 | Info | The fee wallet Safe check is a heuristic |
| F10 | Info | Stray USDC in the lending adapter goes to the next repayAll caller |
| F11 | Info | Dust runs make `totalClaimable` and `runIdsOf` grow without limit |

### F1. Medium. The floor follows a price up to 26 hours old; a sandwich takes the gap

- Where: `src/Payroll.sol:559-567`, `script/DeployMainnet.s.sol:63`.
- Scenario: the feed stops when the US market closes, but the pool trades all the time. Say AAPL falls after the feed's last update (after hours, or the eve of a holiday) and the pool follows. The feed is now above the pool. The floor is 50 bps under the feed, so it sits far under a fair fill. An attacker buys first to push the pool up to the floor, the claim buys at the top, and the attacker sells back.
- Proof: `test_FINDING_staleGap_sandwichTakesTheGap`. The feed is set 5% above the pool, updated 20 hours ago (inside the 26 hours). A 10,000 USDC claim buy with a 100,000 USDC front-run got 2.71% less AAPLc than an un-attacked buy (about 271 USDC). The attacker made 181.47 USDC after selling back. The floor held against the old oracle price, so the guard "worked" while the employee still lost.
- Fix (described only): add a second, live reference. For example, read the pool's TWAP (30 minutes) and skip the buy when the pool's current price is more than X bps from it, or use the higher of the two floors. Or shorten the age for buys to the feed's market-hours heartbeat (to be confirmed from Chainlink's feed settings), so buys outside market hours are skipped and paid in USDC. The app already skips them on weekends.

### F2. Medium. No price-age check on borrow; Morpho accepts a stale price

- Where: `src/EmployeeVault.sol:155-171` and `364-369`, `src/adapters/MorphoLendingAdapter.sol:111-114`. Morpho's oracle `0xEcC5...AB0e` reads the same feed (`BASE_FEED_1`) with no age check.
- Scenario: on a weekend a borrower borrows up to the 85% cap on Friday's price. AAPL opens Monday 20% lower. The loan is liquidated at once. The MAINNET-PILOT.md line "new borrows are off while the price... is older than 26 hours" is only an app rule.
- Proof: `test_FINDING_weekend_borrowAtStalePrice_allowedOnChain` (borrow at 54 hours works), `test_V4_liquidation_priceDrop_realMorpho_thenOwnerRecovers` (a 20% gap brings health to 0.94 and a liquidator seizes collateral through real Morpho), `test_INFO_realSunday_morphoOracleAnswersStalePrice` (real Sunday block: the feed is 53 hours old and Morpho still answers).
- Fix: give VaultFactory an immutable price adapter and maximum age, and make `borrow` and `_removeCollateral` revert when the collateral's price is older than that age. Repay and adding collateral stay open. Or accept the risk and state plainly in the doc that it is app-only.

### F3. Low. Pilot borrow limits are app-only

- Where: `src/EmployeeVault.sol:242-246` (cap up to 8500); no on-chain wallet limit.
- Scenario: anyone calling the vault directly can set the cap to 8500 and borrow past the 100 USDC wallet limit.
- Proof: `test_FINDING_appOnlyLimits_directCallerBorrowsPast100UsdcAt85pct`. 250 USDC borrowed directly, health 1.50, below the app's 2.0 floor.
- Fix: the doc already says this. If the founder wants it on-chain, add an immutable per-vault debt ceiling and a lower maximum cap in VaultFactory for the pilot deploy.

### F4. Low. Inside the floor, a normal-day sandwich still pays

- Where: `src/Payroll.sol:565`, `script/DeployMainnet.s.sol:68`.
- Scenario: a clean 10,000 USDC buy fills at 99.77% of the oracle. The floor is 99.50%. That 27 bps gap can be taken.
- Proof: `test_MEV_sandwichWindow_measure`. A 15,000 USDC front-run left the victim 22 bps worse than a clean buy and earned the attacker 8.66 USDC. Front-runs of 20,000 USDC or more made the buy skip and cost the attacker 18 to 45 USDC. The floor was never breached.
- Fix: the app sends minOut at 99% of the oracle (`web/lib/buyFloor.ts:5`, `BUY_SLIPPAGE_BPS = 100n`), which is looser than the contract's 99.5%, so it adds nothing. Have the app send a minOut from a live quote with a small margin (for example 0.2% to 0.3%). Base has no public mempool, which makes front-running harder, but not impossible.

### F5. Low. Anyone can turn a new deposit into back pay

- Where: `src/Payroll.sol:268-275` (`s.nextPayAt += s.interval` at line 272).
- Scenario: a schedule stays active while the treasury is empty for N paydays. The employer later deposits money meant for something else. Anyone can call `runSchedule` N times in one block and turn the deposit into N back paydays. The employer's own next run then fails. The money goes to the named employees, so nothing is stolen, but the employer is surprised. `setScheduleActive` already skips paused time; missed time while active is not skipped.
- Proof: `test_FINDING_runSchedule_backPay_drainsNewDeposit` (6,000 USDC deposit becomes 6 back paydays; the employer's `createRun` reverts InsufficientBalance).
- Fix: when a payday is run late, move `nextPayAt` to the next future slot instead of one interval forward, or let only the employer run more than one overdue payday. In the app, always use `depositAndCreateRun` for one-off runs.

### F6. Low. The emergency rule does nothing while the price is stale

- Where: `src/Payroll.sol:493-502` with the age check at 559.
- Scenario: the rule is meant to add collateral when a loan is near liquidation. On a weekend the price is stale, so its buy is skipped. Morpho keeps using the stale price and liquidates on the Monday gap. The rule is silent exactly then.
- Proof: `test_PG8_emergency_neg_weekend_ruleSilentlySkips` (the rule is active, the buy is skipped with StalePrice, collateral unchanged).
- Fix (founder decision): when the price is stale and the rule is active, use the rule's USDC share to repay the loan instead of buying. This needs no price. Or show this limit in the app.

### F7. Info. MAINNET-PILOT.md is out of date

- Where: `docs/MAINNET-PILOT.md:20` ("No pilot contract checks price age on-chain") and `:69` ("Contract gap... no on-chain price floor").
- At this commit Payroll checks both on every buy (rows 11 to 18). Update the doc before go/no-go, and keep the line that borrows have no age check (F2).

### F8. Info. During an AAPLc pause, new borrows still work but liquidation cannot

- Where: `src/EmployeeVault.sol:155-171` (borrow moves only USDC; no check of the token's pause state).
- Proof: `test_INFO_globalPause_borrowStillWorks`, `test_I3_globalPause_...`, `test_I7_seizeFromMorpho_lockedCollateralStuck`.
- Borrowing only moves USDC, so it works during a pause. Liquidation moves AAPLc, so it fails, and lenders carry the price risk. A seize from Morpho's shared balance strands every borrower's collateral while Morpho's books still credit them. This is outside Stackday's control. A possible guard: check AAPLc's `pausedFeatures()` in `borrow`.

### F9. Info. The fee wallet Safe check is a heuristic

- Where: `script/DeployMainnet.s.sol:163-167`.
- Any contract answering `getThreshold()` with 2 passes (`test_INFO_feeWallet_anyContractWithGetThresholdPasses`). That includes a single-key wallet with an EIP-7702 delegation to such a contract (`test_INFO_feeWallet_7702DelegatedEoaPasses`). On the fork, a plain test address (`makeAddr("eoa")`, `0x060D...1BfC`) already carries a 7702 delegation (`0xef0100...`), so "has code" no longer proves a contract on Base. A real Safe with no fallback handler answers every unknown call with success, so it is refused as "looks like a token" (`test_INFO_feeWallet_safeWithoutFallbackHandlerRefused`). It fails safe. Justin picks the address, so the risk is low. Fix: also refuse code that starts with `0xef0100` (a 7702 delegation), and check the Safe's singleton (storage slot 0) against the official Safe deployments. Check the Safe on the Safe app before deploying.

### F10. Info. Stray USDC in the lending adapter goes to the next repayAll caller

- Where: `src/adapters/MorphoLendingAdapter.sol:90-91`.
- Proof: `test_INFO_strayUsdcInLendingAdapter_sweptByNextRepayAll`. Only funds sent there by mistake are at risk.

### F11. Info. Dust runs grow the views without limit

- Where: `src/Payroll.sol:440` and `356-361`.
- Anyone can create 1-unit runs naming any address. 2,001 runs make `totalClaimable` cost 9.6 million gas. Claims are per run and still work (`test_INFO_dustRuns_growViews_claimStillWorks`). The app's portfolio load could get slow or hit RPC gas limits. Fix: page the view in the app, or ignore runs below a minimum amount there.

## 5. Commands and results

All runs used Foundry 1.10.1 from `C:\Users\admin\.foundry\bin`, in `C:\Stackday\team-repo\wt-pg-check`, Git Bash:

```bash
export PATH="/c/Users/admin/.foundry/bin:$PATH"

# 1. Unit: team tests plus red-team unit tests (red-team fork suites skip themselves)
forge test
# Ran 22 test suites: 146 passed, 0 failed, 5 skipped (151 total)

# 2. Red-team unit only
forge test --match-path 'test/redteam/unit/*'
# 16 passed, 0 failed (3 fuzz tests at 256 runs each)

# 3. Team fork suite (unchanged)
BASE_RPC_URL=https://mainnet.base.org FOUNDRY_PROFILE=fork forge test
# Ran 5 test suites: 24 passed, 0 failed

# 4. Red-team fork suite
REDTEAM_FORK=true BASE_RPC_URL=https://mainnet.base.org FOUNDRY_PROFILE=fork forge test --match-path 'test/redteam/fork/*'
# Ran 5 test suites: 47 passed, 0 failed
#   RTForkPriceGuard 16, RTForkVault 12, RTForkIssuer 8, RTForkDeploy 9, RTForkMev 2
```

Before any red-team test was added: 130 unit and 24 fork tests passed.

Totals: team 130 unit + 24 fork, all pass. Red team 16 unit + 47 fork = 63 tests, all pass. That includes 4 `test_FINDING_*` proofs that pass because the attack works (plus `test_PG8_emergency_neg_weekend_ruleSilentlySkips` for F6), and 7 `test_INFO_*` observations.

Notes:
- The 5 skipped tests in run 1 are the red-team fork suites. They skip unless `REDTEAM_FORK=true`, so a plain `forge test` is not affected.
- `test_FINDING_staleGap_sandwichTakesTheGap` takes about 2 minutes the first time because it fetches a lot of pool state from the public RPC.
- The team fork test `SepoliaDeploy` writes `deployments/rehearsal.json` (git-ignored) on every fork run. It is there after the final run, as after any run of the team's fork suite. It is not known whether it existed before this audit (it was deleted once mid-audit and rewritten by the final run). No red-team test writes to deployments/.

Red-team files (untracked, in the worktree):
- `test/redteam/unit/RTUnit.t.sol`
- `test/redteam/fork/RTForkBase.sol`, `RTForkPriceGuard.t.sol`, `RTForkMev.t.sol`, `RTForkVault.t.sol`, `RTForkIssuer.t.sol`, `RTForkDeploy.t.sol`

## 6. What was not tested, and why

- **No-overwrite of deployment files (row 5).** `vm.exists(path)` only runs in a broadcast context, which `forge test` cannot enter. Running a broadcast is out of bounds. Check by reading the code at DeployMainnet.s.sol:100, and confirm the file is absent before Justin broadcasts.
- **Live B20 transfer rules and issuer roles (row 56).** Foundry's `base:Cobalt` mode may run the older B20 logic, and the pause and seize role holders are unknown. The issuer tests prove how Stackday reacts to a reverting or drained token. They do not prove what the live token does.
- **AAPLc multiplier (row 57).** It cannot be changed on a fork. Today the pool fills at 99.7% to 100% of the feed, so balances and the feed agree, but a future multiplier step was not tested against the floor or Morpho collateral.
- **Transaction ordering on Base (row 58).** The MEV tests assume the attacker can place a transaction before and after the claim. Base has a private sequencer and no public mempool, so a real front-run is harder. Back-running is still easy.
- **Low gas on a claim.** A caller who sends little gas can make the buy run out of gas inside the try, so it is skipped and paid in USDC. Only the employee can claim their own salary, so this only affects themselves. Not tested.
- **App rules and the web app (row 55).** The kill switch, the wallet cap, the 99% app floor and the stale-price borrow block live in `web/`. Only the contract side was tested.
- **SipRouter, GiftBox, the yield adapter and mocks.** They are not deployed in the pilot.
- **Out-of-gas on very large schedules (200 employees)** and gas costs in general were not measured beyond the team rehearsal.

This is an AI red-team audit with tests on a fork, not an independent human audit. Get a human review before real money is at risk.
