# Deploying LimitOrders (issue #109)

Founder only. LimitOrders (limit buys, limit sells and take profit) is one new contract with no owner, no fee and nothing to configure after deployment. It does not change or move anything in the vaults, Payroll, SipRouter, the vault factory or GiftBox.

## Order

LimitOrders reads these addresses from `deployments/base-sepolia.json`: `usdc`, `vaultFactory`, `mockSwapAdapter`, `mockSellDesk` and `priceAdapter`. The mock sell desk is added by `script/DeployGifts.s.sol`, so on a fresh deployment the order is:

1. `script/Deploy.s.sol` (the main contracts)
2. `script/DeployGifts.s.sol` (GiftBox and the mock sell desk)
3. `script/DeployLimitOrders.s.sol` (this contract)
4. `python web/scripts/gen-abis.py`

On the current testnet deployment, steps 1 and 2 are already done: start at step 3.

## Commands (PowerShell, from the repository root)

Optional dry run first. It deploys nothing and writes no file:

```powershell
forge script script/DeployLimitOrders.s.sol --rpc-url base_sepolia
```

Deploy (uses `PRIVATE_KEY` from `.env`, like the other scripts):

```powershell
forge script script/DeployLimitOrders.s.sol --rpc-url base_sepolia --broadcast --slow
```

It writes only `deployments/base-sepolia-limit-orders.json`, with the new address and the five addresses it was built against. It never writes `deployments/base-sepolia.json`: it refuses any file that holds a full deployment, and it will not replace its own earlier output unless you set `$env:REPLACE_LIMIT_ORDERS="true"` (only do that on purpose: open orders on the old contract would disappear from the app).

Then let the app find it:

```powershell
python web/scripts/gen-abis.py
```

`gen-abis.py` merges `deployments/base-sepolia-limit-orders.json` into `web/lib/deployment.json` only while its five addresses match `deployments/base-sepolia.json`. After a redeploy of the main contracts it prints a warning and leaves the Orders section switched off: run step 3 again (with `REPLACE_LIMIT_ORDERS=true`) to rebuild it against the new contracts.

Commit `deployments/base-sepolia-limit-orders.json` and `web/lib/deployment.json`, then publish the site as usual. Until this is done the Orders section on Invest and the keeper's order step stay switched off.

## After deploying

- **Mock sell desk reserve.** Limit sells and take profit sell through the mock sell desk, which pays from a small test USDC reserve (about 10 test USDC today). Top it up by sending test USDC to the `mockSellDesk` address, or larger sells wait.
- **Faster trigger (optional).** `.github/workflows/keeper.yml` calls the keeper every 15 minutes once two repository secrets exist (GitHub, Settings, Secrets and variables, Actions):
  - `KEEPER_URL`: the full keeper address, for example `https://stackday-rho.vercel.app/api/keeper`
  - `KEEPER_SECRET`: a new random value of at least 16 characters (a shorter one is refused with 401 on every run), also set as `KEEPER_SECRET` in Vercel. Do not use `CRON_SECRET` here: that one also starts the paid research runs

  Without them the workflow does nothing, and orders run on the existing weekday Vercel cron or with Run now.
- **Mainnet.** Not for mainnet yet: there is no mainnet sell route, the price age check must be set (it is 0 on testnet), and the fixed-floor gap described in `src/LimitOrders.sol` should be closed first.
