# Testnet redeploy plan (one redeploy, everything in it)

For Justin. Growth's sessions prepared this; only Justin runs it. Nothing here touches Base mainnet.

## Why a redeploy
The revenue model of November 30, 2026 changes fees that are fixed in the contracts at deployment:

| Fee | Live testnet now | After the redeploy |
|---|---|---|
| Recurring buys (Payroll payday plans, SipRouter plans) | 0.15% (15 bps) | 0.1% (10 bps) |
| Borrowing (VaultFactory) | 0.1% a year | 0 |
| Earning interest on idle USDC (VaultFactory) | 0.1% a year of the amount earning | 0 |
| Private payroll | none | 0.1% of what a payday pays privately, collected by the app (no contract) |

`script/Deploy.s.sol` already sets 10 / 0 / 0. The app reads the fees from the contracts (`web/lib/useFees.ts`), so every screen shows the old fees until the redeploy and the new ones right after it, with no code change.

Merge first, in this order (#108): #97, #110 (payday), #106 (this), chat, limit orders. Then redeploy once with everything merged, so there is only one new deployment.

## What moves and what does not
A redeploy creates new Payroll, VaultFactory, SipRouter, mock tokens, mock feeds, mock exchange and mock interest vault. Nothing is migrated.

| Item | After the redeploy |
|---|---|
| Old vaults and the assets in them | Stay on the old contracts and keep working there (owners can still withdraw), but the new app no longer shows them. |
| Open loans on old vaults | Stay in the old Morpho markets. The new app cannot repay them. **Repay or note them before the redeploy.** The demo account's loan is the one that matters. |
| Recurring payroll schedules and recurring buy plans | Stay on the old contracts. The keeper reads the new deployment file, so old schedules stop being run. Recreate the demo schedule after the redeploy. |
| USDC approvals to the old SipRouter | Stay in each wallet (some are unlimited or stacked from before #113). The new app reads only the new SipRouter, so it cannot show or lower them. Nothing runs old plans once the keeper moves, but anyone may call the old router's `executePlan`, so a wallet that had an old plan can still be charged a buy there until that approval is revoked. For the demo account: before the redeploy, cancel its recurring plans on the Invest page (that sets the approval to 0), or revoke the old SipRouter approval in the wallet. |
| Gifts (GiftBox) | GiftBox points at the old factory and mock exchange. **Redeploy it too** (`script/DeployGifts.s.sol` with the new deployment file). Pending old gifts can still be revoked by the sender on the old GiftBox. |
| Fairblock private balances | Not Stackday contracts: unchanged. Private balances and accounts carry over. |
| Database (profiles, teams, gifts table) | Unchanged. Gift rows refer to old gift ids; they stay as history. |
| Payday records and payday log | In each browser; they stay as history. |

## Testnet liquidity needed (test USDC on Base Sepolia)
- `Deploy.s.sol` supplies `MARKET_LIQUIDITY_USDC` (default 2 USDC) into each of the 9 borrowable markets: **18 test USDC**, plus gas.
- `DeployGifts.s.sol` funds the mock sell desk with `SELL_DESK_RESERVE` (default 5 USDC): **5 test USDC**. #109 says the desk holds about 10 USDC; set `SELL_DESK_RESERVE=10000000` for 10.
- The demo flows (judge sequence, E2E) need a few more USDC in the deployer wallet. Keep about 40 test USDC and some Base Sepolia ETH in the deployer before starting.

## Steps (PowerShell, from the repo root, on Justin's machine)
1. Pull the merged main: `git pull`.
2. Rehearse on a fork first (no real testnet transactions):
   - `anvil --fork-url https://sepolia.base.org` in one terminal.
   - In another: `$env:PRIVATE_KEY=<anvil test key 0>`, give that account test USDC on the fork (for example `cast rpc anvil_setBalance` for ETH, and a USDC transfer from a holder with `anvil_impersonateAccount`), then
     `$env:DEPLOYMENTS_FILE="deployments/rehearsal.json"; forge script script/Deploy.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --slow`
   - `$env:DEPLOYMENTS_FILE="deployments/rehearsal.json"; forge script script/DeployGifts.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --slow`
   - `forge script script/E2E.s.sol --rpc-url http://127.0.0.1:8545 --broadcast --slow --gas-estimate-multiplier 250`
   - Do NOT run `script/judge-sequence.sh` against the fork: it loads `.env` (your real key and `BASE_SEPOLIA_RPC_URL`) and always reads `deployments/base-sepolia.json`, so it would send real Base Sepolia transactions against the live contracts. Run it only in step 9, after the real redeploy.
   - The fork test `test/fork/SepoliaDeploy.t.sol` already checks the new fees (10 / 0 / 0) on a deploy rehearsal: `$env:FOUNDRY_PROFILE="fork"; forge test --match-path test/fork/SepoliaDeploy.t.sol` (it passed on November 30, 2026).
3. Close the rehearsal window, or clear what it set: `Remove-Item Env:PRIVATE_KEY, Env:DEPLOYMENTS_FILE, Env:FOUNDRY_PROFILE -ErrorAction SilentlyContinue`. Then, before the real redeploy, repay the demo account's loan and note anything else open on the old contracts.
4. Redeploy on Base Sepolia with the real deployer key in your own environment:
   First keep the old file: `Copy-Item deployments/base-sepolia.json deployments/base-sepolia-v13-retired.json`. Then
   `forge script script/Deploy.s.sol --rpc-url base_sepolia --broadcast --slow` (writes `deployments/base-sepolia.json`).
5. `forge script script/DeployGifts.s.sol --rpc-url base_sepolia --broadcast --slow` (adds GiftBox and the sell desk to the same file). Set `SELL_DESK_RESERVE=10000000` first for a 10 test USDC desk.
5b. Limit orders (#112), only after step 5, because they sell through the new sell desk (full steps in `docs/LIMIT-ORDERS-DEPLOY.md`, added by #112):
   - optional dry run: `forge script script/DeployLimitOrders.s.sol --rpc-url base_sepolia` (writes nothing)
   - deploy: `forge script script/DeployLimitOrders.s.sol --rpc-url base_sepolia --broadcast --slow`. It reads `deployments/base-sepolia.json` and writes only `deployments/base-sepolia-limit-orders.json`.
   - step 6's `gen-abis.py` merges that file into `web/lib/deployment.json` while it matches the current deployment; commit both files.
   - the faster trigger: add repo secrets `KEEPER_URL` (the site's `/api/keeper` address) and `KEEPER_SECRET` (a new random value of at least 16 characters, also set in Vercel; never `CRON_SECRET`) so `.github/workflows/keeper.yml` calls the keeper every 15 minutes (it does nothing until then).
6. Copy the new file to the app: `Copy-Item deployments/base-sepolia.json web/lib/deployment.json`, then `forge build` and `python web/scripts/gen-abis.py`.
7. Verify the sources on Sourcify (`forge verify-contract --verifier sourcify --chain 84532 <address> <path:Contract>`), as before.
8. **Private payroll fee:** turn on a Fairblock account for the fee wallet (the deployer `0xC0F2...90df` on testnet), from the app's Private balance panel while connected with that wallet. Until then the app keeps each payday's fee as unpaid and collects it once later. Each fee is one extra confidential transfer per payday (Fairblock's own fee on Base Sepolia is about 1 wei; on Base mainnet 0.00004 ETH per transfer, read from its contract on November 29, 2026).
9. Publish the site from `web/` as usual, then a smoke test: the risk page shows "Stackday fee on recurring buys 0.1%" and no borrow fee; then `bash script/judge-sequence.sh` on the live testnet (it uses `.env` and the new `deployments/base-sepolia.json`).

## Not done by growth's sessions
- Steps 2 to 9 were not run against the real Base Sepolia. Only the fork test in step 2 was run.
- E2E.s.sol was not run on a fork for this plan yet (it needs test USDC on the fork account). judge-sequence.sh is not fork-safe as written (see step 2).
- The chat assistant's fee texts (web/lib/chat/*, PR #111) read the deployment file, so they are right once step 6 copies the new file.
