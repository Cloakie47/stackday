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

Everything is merged in main at 5272c5b (#123). Redeploy once from there, so there is only one new deployment.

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
- `Deploy.s.sol` supplies `MARKET_LIQUIDITY_USDC` (default 2 USDC) into each of the 9 borrowable markets: **18 test USDC**.
- `DeployGifts.s.sol` funds the mock sell desk with `SELL_DESK_RESERVE`: **10 test USDC** with `SELL_DESK_RESERVE=10000000` as in step 5 (5 if it is not set).
- `DeployLimitOrders.s.sol`: no USDC.
- So **28 test USDC to deploy**. Then `judge-sequence.sh` (step 9) approves 9 USDC for two paydays to the same wallet (most of it comes back). `E2E.s.sol` (rehearsal only) needs 6 USDC in the wallet and spends 1.
- Keep about 40 test USDC and at least 0.005 Base Sepolia ETH in the deployer before starting. In the fork rehearsal of December 1, 2026 the four scripts took 0.00125 ETH from the deployer.

## Steps (PowerShell, from the repo root, on Justin's machine)
1. Pull the merged main: `git pull`, then `git submodule update --init --recursive` (needed in a fresh clone, harmless otherwise). `git status --short` must print nothing before step 2, so step 3 can clean up safely.
2. Rehearse on a fork first (no real testnet transactions):
   - `anvil --fork-url https://sepolia.base.org` in one terminal.
   - In a NEW PowerShell window (closed in step 3), from the repo root. Account 0 already has 10,000 ETH on the fork. `anvil_dealERC20` does not work for Circle's test USDC, so take 40 USDC from Morpho, which holds plenty on Base Sepolia:
     ```powershell
     $R="http://127.0.0.1:8545"; $USDC="0x036CbD53842c5426634e7929541eC2318f3dCF7e"; $MORPHO="0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb"; $ME="0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"
     $env:PRIVATE_KEY="<anvil test key 0, the first private key anvil prints; its address is $ME>"
     cast rpc anvil_impersonateAccount $MORPHO --rpc-url $R
     cast rpc anvil_setBalance $MORPHO 0xDE0B6B3A7640000 --rpc-url $R
     cast send $USDC "transfer(address,uint256)" $ME 40000000 --from $MORPHO --unlocked --rpc-url $R
     cast rpc anvil_stopImpersonatingAccount $MORPHO --rpc-url $R
     $env:DEPLOYMENTS_FILE="deployments/rehearsal.json"
     forge script script/Deploy.s.sol --rpc-url $R --broadcast --slow
     $env:SELL_DESK_RESERVE="10000000"
     forge script script/DeployGifts.s.sol --rpc-url $R --broadcast --slow
     $env:DEPLOYMENT_SOURCE="deployments/rehearsal.json"; $env:DEPLOYMENTS_FILE="deployments/rehearsal-limit-orders.json"
     forge script script/DeployLimitOrders.s.sol --rpc-url $R --broadcast --slow
     $env:DEPLOYMENTS_FILE="deployments/rehearsal.json"
     forge script script/E2E.s.sol --rpc-url $R --broadcast --slow --gas-estimate-multiplier 250
     $D = Get-Content deployments/rehearsal.json | ConvertFrom-Json
     cast call $D.payroll "sipFeeBps()(uint16)" --rpc-url $R
     cast call $D.sipRouter "sipFeeBps()(uint16)" --rpc-url $R
     cast call $D.vaultFactory "borrowFeeBps()(uint16)" --rpc-url $R
     cast call $D.vaultFactory "earnFeeBps()(uint16)" --rpc-url $R
     cast call $USDC "balanceOf(address)(uint256)" $ME --rpc-url $R
     ```
     Expected: all four scripts end with "ONCHAIN EXECUTION COMPLETE & SUCCESSFUL", the fees read 10, 10, 0, 0, and 11 USDC (11000000) are left.
   - Careful with DeployLimitOrders: for it, `DEPLOYMENT_SOURCE` is the deployment it reads and `DEPLOYMENTS_FILE` is the file it writes (for the other three scripts `DEPLOYMENTS_FILE` is the deployment). Set both as above. With only `DEPLOYMENTS_FILE=deployments/rehearsal.json` it refuses. With neither set, it is built against the LIVE testnet contracts and writes `deployments/base-sepolia-limit-orders.json` with an address that exists only on the fork. If that file appears, delete it.
   - `gen-abis.py` always reads `deployments/base-sepolia.json`, so it cannot be rehearsed here. It is run for real in step 6.
   - Do NOT run `script/judge-sequence.sh` against the fork: it loads `.env` (your real key and `BASE_SEPOLIA_RPC_URL`) and always reads `deployments/base-sepolia.json`, so it would send real Base Sepolia transactions against the live contracts. Run it only in step 9, after the real redeploy.
   - The fork test `test/fork/SepoliaDeploy.t.sol` already checks the new fees (10 / 0 / 0) on a deploy rehearsal: `$env:FOUNDRY_PROFILE="fork"; forge test --match-path test/fork/SepoliaDeploy.t.sol` (it passed on November 30 and December 1, 2026).
3. Close the rehearsal window and undo what the rehearsal wrote. The fork runs have chain id 84532, like the real testnet, so they change the tracked `broadcast/*/84532/run-latest.json` files and add new files under `broadcast/`. Earlier redeploys committed `broadcast/`, so these must go before the real run:
   ```powershell
   Remove-Item Env:PRIVATE_KEY, Env:DEPLOYMENTS_FILE, Env:DEPLOYMENT_SOURCE, Env:SELL_DESK_RESERVE, Env:REPLACE_LIMIT_ORDERS, Env:FOUNDRY_PROFILE -ErrorAction SilentlyContinue
   git restore broadcast
   git clean -f broadcast
   Remove-Item deployments/rehearsal.json, deployments/rehearsal-limit-orders.json -ErrorAction SilentlyContinue
   git status --short
   ```
   The last command must print nothing. Then, before the real redeploy, repay the demo account's loan and note anything else open on the old contracts.
4. Redeploy on Base Sepolia with the real deployer key in your own environment.
   First check the window has no leftover variables: `Get-ChildItem Env: | Where-Object Name -in PRIVATE_KEY,DEPLOYMENTS_FILE,DEPLOYMENT_SOURCE,REPLACE_LIMIT_ORDERS` must print nothing. A variable set in the window wins over `.env`. A leftover anvil key would deploy the real testnet from a public key: anyone could then mint the mock tokens and move the mock prices, and the fees would go to that key. A leftover `DEPLOYMENTS_FILE` would write the real addresses into the rehearsal file.
   Keep the old file: `Copy-Item deployments/base-sepolia.json deployments/base-sepolia-v13-retired.json`. Then
   `forge script script/Deploy.s.sol --rpc-url base_sepolia --broadcast --slow` (writes `deployments/base-sepolia.json`, spends 18 test USDC).
5. `$env:SELL_DESK_RESERVE="10000000"; forge script script/DeployGifts.s.sol --rpc-url base_sepolia --broadcast --slow` (adds GiftBox and the sell desk to the same file and puts 10 test USDC in the desk).
5b. Limit orders (#112), only after step 5, because they sell through the new sell desk (full steps in `docs/LIMIT-ORDERS-DEPLOY.md`, added by #112):
   - first: `Test-Path deployments/base-sepolia-limit-orders.json` must print `False` (main has no such file at 5272c5b). If it prints `True`, the file is left over from a fork run. Delete it.
   - leave `DEPLOYMENT_SOURCE` and `DEPLOYMENTS_FILE` unset: the defaults are right here.
   - optional dry run: `forge script script/DeployLimitOrders.s.sol --rpc-url base_sepolia` (writes no deployment file)
   - deploy: `forge script script/DeployLimitOrders.s.sol --rpc-url base_sepolia --broadcast --slow`. It reads `deployments/base-sepolia.json` and writes only `deployments/base-sepolia-limit-orders.json`.
   - step 6's `gen-abis.py` merges that file into `web/lib/deployment.json` while it matches the current deployment.
   - the faster trigger: add repo secrets `KEEPER_URL` (the site's `/api/keeper` address) and `KEEPER_SECRET` (a new random value of at least 16 characters, also set in Vercel; never `CRON_SECRET`) so `.github/workflows/keeper.yml` calls the keeper every 15 minutes (it does nothing until then).
6. `forge build`, then `python web/scripts/gen-abis.py`. It rebuilds `web/lib/deployment.json` from `deployments/base-sepolia.json` and merges `deployments/base-sepolia-limit-orders.json` (no Copy-Item needed). It must not print a WARNING, and `Select-String -Path web/lib/deployment.json -Pattern '"giftBox"|"mockSellDesk"|"limitOrders"'` must show three lines. Commit `deployments/base-sepolia.json`, `deployments/base-sepolia-v13-retired.json`, `deployments/base-sepolia-limit-orders.json`, `web/lib/deployment.json`, `web/lib/abis.ts` if it changed, and the new files under `broadcast/` from Deploy, DeployGifts and DeployLimitOrders (as earlier redeploys did).
7. Verify the sources on Sourcify (`forge verify-contract --verifier sourcify --chain 84532 <address> <path:Contract>`), as before, including the three new ones: GiftBox, MockSellDesk and LimitOrders.
8. **Private payroll fee:** turn on a Fairblock account for the fee wallet (the deployer `0xC0F2...90df` on testnet), from the app's Private balance panel while connected with that wallet. Until then the app keeps each payday's fee as unpaid and collects it once later. Each fee is one extra confidential transfer per payday (Fairblock's own fee on Base Sepolia is about 1 wei; on Base mainnet 0.00004 ETH per transfer, read from its contract on November 29, 2026).
9. Publish the site from `web/` as usual, then a smoke test: the risk page shows "Stackday fee on recurring buys 0.1%" and no borrow fee; then `bash script/judge-sequence.sh` on the live testnet (it uses `.env` and the new `deployments/base-sepolia.json`).

## Not done by growth's sessions
- Steps 2 and 3 were rehearsed on a fork of Base Sepolia on December 1, 2026, at 5272c5b. The four scripts ran, then on the new contracts: a gift opened into the recipient's vault, and a limit buy, a limit sell and a take profit each filled by a third party. Floors held, proceeds landed in the owner's vault, fees read 10 / 10 / 0 / 0, and no borrow or earn fee was charged.
- Steps 4 to 9 were not run against the real Base Sepolia. judge-sequence.sh is not fork-safe as written (see step 2).
- The chat assistant's fee texts (web/lib/chat/*, PR #111) read the deployment file, so they are right once step 6 writes the new file.
