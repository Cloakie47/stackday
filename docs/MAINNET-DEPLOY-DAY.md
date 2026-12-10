# Mainnet pilot: deploy day (December 10, 2026)

Steps for Justin, one PowerShell command at a time. Justin runs every command with his own key. Nothing is sent from a contributor's machine. The testnet site (https://stackday-rho.vercel.app) and `deployments/base-sepolia.json` are not touched.

## What gets deployed

Only the pilot set, from `script/DeployMainnet.s.sol`:

| Contract | What it connects to (all already on Base) |
|---|---|
| ChainlinkPriceAdapter | Chainlink "Coinbase AAPL" feed |
| MorphoLendingAdapter | the existing Morpho AAPLc/USDC market (62.5%) |
| SlipstreamSwapAdapter | the Aerodrome Slipstream AAPLc/USDC pool |
| VaultFactory (+ EmployeeVault implementation) | the lending adapter; earn off (no yield adapter) |
| Payroll | USDC, the factory, the swap adapter, the price adapter (#118 price guard: 26 hours, 50 bps) |

Not deployed: SipRouter, LimitOrders, GiftBox, any yield adapter, any mock.

Fees: 10 bps on recurring ("every payday") buys in Payroll, borrow 0, earn 0, all fixed at deployment. The fee recipient is `FEE_WALLET`.

**The script only accepts a Safe multisig with 2 or more signers as `FEE_WALLET`.** It refuses a plain wallet, the deployer, a token or a protocol contract (an audit finding: a fee wallet cannot be changed after deployment). If the Stackday wallet is a plain wallet, first create a Safe on Base at app.safe.global (Base network, 2 of 2 or 2 of 3 owners), then use the Safe's address.

## Cost

Measured with a dry run against live Base on December 10 (block 68,497,643): about **11.9 million gas**, about **0.00013 ETH** at the base fee then (0.005 gwei), plus a small L1 data fee. Keep **0.003 ETH** on the deployer so price swings and the L1 fee are covered. Six contract creations, sent one after another with `--slow`.

## Before you start

- Run the deploy on a weekday while the US stock market is open, or within 26 hours of its last close. The script refuses a price older than 26 hours (weekends and US holidays).
- Merge in this order: #114, #118, #132, #133, #134 (#118 needs #117 approved). Then pull main:

```powershell
git checkout main
```

```powershell
git pull
```

```powershell
forge build
```

- Optional rehearsal on a mainnet copy (no transaction):

```powershell
$env:FOUNDRY_PROFILE="fork"; forge test --match-contract MainnetRehearsal
```

- Put the deployer key in Foundry's encrypted keystore once (you type the key into your own terminal, never into a chat). Pick any name:

```powershell
cast wallet import stackday-deployer --interactive
```

```powershell
cast wallet address --account stackday-deployer
```

## 1. Dry run (sends nothing)

```powershell
$env:FEE_WALLET="<your Safe address>"
```

```powershell
$env:FOUNDRY_PROFILE="fork"; forge script script/DeployMainnet.s.sol --rpc-url https://mainnet.base.org --account stackday-deployer --sender <deployer address>
```

It prints the simulated addresses and the gas, and writes `deployments/base-mainnet.DRY-RUN.json` (not a deployment). Stop here if it reverts: the error names the check (fee wallet, market, feed, path).

## 2. Real deploy (costs ETH)

Same command plus `--broadcast --slow`:

```powershell
$env:FOUNDRY_PROFILE="fork"; forge script script/DeployMainnet.s.sol --rpc-url https://mainnet.base.org --account stackday-deployer --sender <deployer address> --broadcast --slow
```

It writes `deployments/base-mainnet.json` and refuses to overwrite an existing one. Check every address in it has code on https://basescan.org before using it.

## 3. Verify on Sourcify (through its API)

`forge verify-contract --verifier sourcify` failed silently on December 2, so this script posts each contract to Sourcify's API and prints the match. Run it from the same commit that was deployed:

```powershell
powershell -ExecutionPolicy Bypass -File script/verify-sourcify.ps1 -File deployments/base-mainnet.json -Chain 8453
```

Each line should say `exact_match` or `match`. Check one at https://repo.sourcify.dev/8453/<address>.

## 4. Point the app at the deployment

```powershell
Copy-Item deployments/base-mainnet.json web/lib/deployment.base.json
```

Commit both files on a branch (for example `justin/mainnet-deployment`), open a PR, let CI pass, merge. Until this file is in, the mainnet build refuses every transaction.

## 5. Separate mainnet site on Vercel

Use a separate folder, so the testnet folder's `web/.vercel` link to the "stackday" project is never changed:

```powershell
git worktree add ..\stackday-mainnet main
```

```powershell
cd ..\stackday-mainnet\web
```

```powershell
npm ci
```

```powershell
& "C:\Users\Cloakie\.npm-global\vercel.cmd" project add stackday-mainnet
```

```powershell
& "C:\Users\Cloakie\.npm-global\vercel.cmd" link --yes --project stackday-mainnet
```

Environment variables for the new project (each command asks for the value; use Production):

| Variable | Value | Notes |
|---|---|---|
| `NEXT_PUBLIC_NETWORK` | `base` | Required. Makes the build a Base mainnet build. |
| `NEXT_PUBLIC_BASE_BUILDER_CODE` | your code from base.dev | Builder Code (#134). Not a secret. |
| `LIFI_API_KEY` | your free LI.FI key | Server only. Only used once aggregator buys are on. |
| `NEXT_PUBLIC_RPC_URL` | optional private Base RPC | If set, it is the only RPC the site uses. Without it the public Base RPCs are used. |
| `NEXT_PUBLIC_AGGREGATOR_BUYS` | leave unset | Off at first. Set to `true` after step 6. |
| `NEXT_PUBLIC_COW_RECURRING` | leave unset | Off at first. Set to `true` after step 6. |
| `NEXT_PUBLIC_PILOT_WALLET_BORROW_CAP_USDC` | optional | Default 100 USDC per wallet. |
| `NEXT_PUBLIC_PILOT_MAX_CAP_BPS` | optional | Default 5000 (50% of the liquidation line). |
| `NEXT_PUBLIC_PILOT_PAUSED` | optional | `true` pauses new risk; withdraw, repay and claim still work. |

```powershell
& "C:\Users\Cloakie\.npm-global\vercel.cmd" env add NEXT_PUBLIC_NETWORK production
```

(Repeat `env add` for each variable you set.) Do not set `KEEPER_PRIVATE_KEY`, `CRON_SECRET`, `NEXT_PUBLIC_DEV_ACCOUNT` or the testnet Supabase keys on this project.

```powershell
& "C:\Users\Cloakie\.npm-global\vercel.cmd" --prod --yes
```

The site is at the URL Vercel prints (for example https://stackday-mainnet.vercel.app).

Crons and the keeper: `vercel.json` gives the new project the same crons, but on mainnet `/api/keeper` answers 404 (no server wallet ever buys on mainnet), and the research crons refuse without `CRON_SECRET`, so nothing runs. Paydays on mainnet are released with Pay now. The database is optional: without Supabase the team list stays in the browser, and names and profiles are off.

## 6. First real use (Justin)

1. One 5 to 10 USDC aggregator buy into your vault from a test wallet. Keep production off: add `NEXT_PUBLIC_AGGREGATOR_BUYS` and `NEXT_PUBLIC_COW_RECURRING` as `true` for the **preview** environment only (`vercel env add NEXT_PUBLIC_AGGREGATOR_BUYS preview`), then deploy a preview with `vercel --yes` (no `--prod`) and use the preview URL it prints.
2. One small CoW recurring plan, watched through its first window (11:00 New York, 4-hour window).
3. One tiny payday: fund the treasury with a few USDC, pay one person, claim with a small Apple share.

Then decide on turning the flags on for production.
