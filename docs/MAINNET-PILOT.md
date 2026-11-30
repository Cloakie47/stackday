# Base mainnet pilot: prepared on a fork only (issue #105)

Status: **prepared, not deployed.** Nothing in this document has been sent to Base mainnet. Justin alone decides go or no-go and deploys, with a separate approval for anything that costs real money.

## Scope

- Assets: USDC and Apple (AAPLc) only.
- In: payroll (one-off and schedules, shortest rhythm 1 day), claim, a one-time buy of AAPLc at claim, borrow, repay, withdraw.
- Out: chat assistant, recurring buys (SipRouter plans and Payroll's "every payday" plan in the app), limit orders, take profit, private payroll, gifts, earn on idle USDC, buys from a wallet (Invest page), all mocks.

## What the deploy script does (`script/DeployMainnet.s.sol`)

- Refuses every chain except Base mainnet (8453).
- Connects only to contracts that already exist on Base: Circle USDC `0x8335...2913`, Coinbase AAPLc `0xb200...d1fb`, Chainlink "Coinbase AAPL" feed `0x787f...F988`, Aerodrome Slipstream AAPLc/USDC pool `0xF5FC...6BA6`, Morpho AAPLc/USDC market `0xae1a...3c28` (62.5%). It creates no market and supplies no liquidity.
- Deploys 5 contracts: ChainlinkPriceAdapter, MorphoLendingAdapter, SlipstreamSwapAdapter, VaultFactory (plus its EmployeeVault implementation), Payroll. No mock anywhere.
- **SipRouter is not deployed.** Recurring buys are out of the pilot, and its anyone-can-trigger recurring buy carries the open High sandwich finding. Consequence: there is no buy from a wallet on mainnet (the Invest and Themes pages are hidden); the only buy is the one-time buy at claim.
- **GiftBox and any yield adapter are not deployed.** `VaultFactory.yieldAdapter` is zero, so earn is off.
- Fees (issue #108 model): recurring 10 bps (`Payroll.sipFeeBps`, charged only on an employee's own "every payday" plan, which the app does not offer on mainnet), borrow 0, earn 0. A one-time buy at claim is free. In practice the pilot earns nothing.
- Fee wallet: `FEE_WALLET` env variable. Refused when zero, the deployer, USDC, AAPLc, any `0xb2...` native stock token, Morpho, the feed or the pool, an address with no code, anything that answers `totalSupply()`, or anything that is not a Safe with threshold 2 or more.
- Price age: 26 hours. Stock feeds stop updating when the market closes, so from Friday evening to Monday (and on US holidays) the AAPL price is older than 26 hours. On Sunday November 29, 2026 (block 63,981,722) it was 53 hours old. **No pilot contract checks price age on-chain** (Payroll has no price check; only SipRouter and GiftBox do, and neither is deployed). The 26 hours live in two places: the script refuses to deploy with a stale feed, and the app refuses to prepare a buy with a price older than 26 hours (the salary can still be claimed in USDC).
- Shortest payroll rhythm: 1 day (`minScheduleInterval`).
- Output: a dry run writes `deployments/base-mainnet.DRY-RUN.json` (simulated addresses, `"dryRun": true`, git-ignored). Only a broadcast writes `DEPLOYMENTS_FILE` (default `deployments/base-mainnet.json`). Any path containing "sepolia" is refused, so `deployments/base-sepolia.json` can never be overwritten.
- The deployer is read from `--sender` / `--account` / `--ledger`. The script never reads a private key. Foundry's placeholder sender is refused.

## The app's network switch (`web/lib/network.ts`)

- One place for chain id, chain object, RPC list (with fallbacks), explorer, explorer API, deployment file and features.
- `NEXT_PUBLIC_NETWORK` unset means Base Sepolia (nothing changes for the testnet release). `base` means Base mainnet. Any other value stops the build.
- Mainnet reads `web/lib/deployment.base.json`. Today it is a placeholder, so **every send is refused on mainnet**. A dry-run file, a wrong chain id or missing addresses also refuse every send.
- Every send (`useTx`) is refused when the wallet is on another network, and the batch path checks the wallet's live chain right before signing.
- Hidden on mainnet (nav link removed and the page answers 404 on the server): Invest, Themes, Gifts, Testnet tools (demo). The chat dock is not rendered and `/api/chat` answers 404. `/api/keeper` and `/api/gifts` answer 404. "Every payday" is not offered at claim. Private pay panels are not rendered.
- Mock-only reads (`frozen`, `transfersPaused`) are not made on mainnet. "Market closed" comes from the price age.

## Commands for Justin (nothing here sends a transaction)

Rehearsal on a pinned fork (block 62,180,000, Wednesday November 25, 2026, 17:06 UTC, market open):

```powershell
$env:FOUNDRY_PROFILE="fork"; forge test --match-contract MainnetRehearsal -vv
```

Deploy dry run of the real script on the same fork (prints total gas and ETH):

```powershell
$env:FEE_WALLET="0xcBa28b38103307Ec8dA98377ffF9816C164f9AFa"; forge script script/DeployMainnet.s.sol --fork-url https://mainnet.base.org --fork-block-number 62180000 --sender 0x000000000000000000000000000000000000bEEF
```

(That fee wallet is a real Safe on Base with threshold 5, the Morpho owner, used only as a stand-in for the dry run. Use your own Safe for a real deploy.)

The real deploy is **not** written here as a ready-to-paste command on purpose: it needs Justin's go, his own Safe address in `FEE_WALLET`, his own hardware wallet or keystore, a weekday in market hours, and `--broadcast --slow` added to the dry-run command against `--rpc-url base`. After a deploy, copy `deployments/base-mainnet.json` (never the DRY-RUN file) to `web/lib/deployment.base.json` and build with `NEXT_PUBLIC_NETWORK=base`.
