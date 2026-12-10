# Base mainnet pilot: prepared on a fork only (issue #105)

Status: **prepared, not deployed.** Nothing in this document has been sent to Base mainnet. Justin alone decides go or no-go and deploys, with a separate approval for anything that costs real money.

## Scope

- Assets: USDC and Apple (AAPLc) only.
- In: payroll (one-off and schedules, shortest rhythm 1 day), claim, a one-time buy of AAPLc at claim, borrow, repay, withdraw.
- In since branch gg/aggregation (December 10, 2026, web only, needs Justin's approval because it widens the pilot): buys from a wallet on the Invest page through aggregators (one-time) and CoW Protocol (recurring). See "Buys from a wallet on mainnet" below.
- Out: chat assistant, SipRouter (its recurring plans and one-time buys), Payroll's "every payday" plan in the app, limit orders, take profit, private payroll, gifts, earn on idle USDC, Themes buys, all mocks.

## What the deploy script does (`script/DeployMainnet.s.sol`)

- Refuses every chain except Base mainnet (8453).
- Connects only to contracts that already exist on Base: Circle USDC `0x8335...2913`, Coinbase AAPLc `0xb200...d1fb`, Chainlink "Coinbase AAPL" feed `0x787f...F988`, Aerodrome Slipstream AAPLc/USDC pool `0xF5FC...6BA6`, Morpho AAPLc/USDC market `0xae1a...3c28` (62.5%). It creates no market and supplies no liquidity.
- Deploys 5 contracts: ChainlinkPriceAdapter, MorphoLendingAdapter, SlipstreamSwapAdapter, VaultFactory (plus its EmployeeVault implementation), Payroll. No mock anywhere.
- **SipRouter is not deployed.** Recurring buys are out of the pilot, and its anyone-can-trigger recurring buy carries the open High sandwich finding. Consequence: there is no buy from a wallet on mainnet (the Invest and Themes pages are hidden); the only buy is the one-time buy at claim.
- **GiftBox and any yield adapter are not deployed.** `VaultFactory.yieldAdapter` is zero, so earn is off.
- Fees (issue #108 model): recurring 10 bps (`Payroll.sipFeeBps`, charged only on an employee's own "every payday" plan, which the app does not offer on mainnet), borrow 0, earn 0. A one-time buy at claim is free. In practice the pilot earns nothing.
- Fee wallet: `FEE_WALLET` env variable. Refused when zero, the deployer, USDC, AAPLc, any `0xb2...` native stock token, Morpho, the feed or the pool, an address with no code, anything that answers `totalSupply()`, or anything that is not a Safe with threshold 2 or more.
- Price age: 26 hours. Stock feeds stop updating when the market closes, so from Friday evening to Monday (and on US holidays) the AAPL price is older than 26 hours. On Sunday November 29, 2026 (block 63,981,722) it was 53 hours old. **No pilot contract checks price age on-chain** (Payroll has no price check; only SipRouter and GiftBox do, and neither is deployed). The 26 hours live in two places: the script refuses to deploy with a stale feed, and when the price is older than 26 hours (or missing) the app sends an impossible minimum for that buy, so Payroll skips it and pays that share in USDC (proven on the fork in `test_rehearsal_impossibleFloorSkipsBuy_paysAllInUsdc`). This is an app rule only: a caller using the contract directly can still pass minOut 0.
- Shortest payroll rhythm: 1 day (`minScheduleInterval`).
- Output: a dry run writes `deployments/base-mainnet.DRY-RUN.json` (simulated addresses, `"dryRun": true`, git-ignored). Only a broadcast writes `DEPLOYMENTS_FILE` (default `deployments/base-mainnet.json`). Any path containing "sepolia" is refused, so `deployments/base-sepolia.json` can never be overwritten.
- The deployer is read from `--sender` / `--account` / `--ledger`. The script never reads a private key. Foundry's placeholder sender is refused.

## Buys from a wallet on mainnet (branch gg/aggregation, web only)

Stackday does not provide liquidity or route trades itself: on mainnet the Invest page hands buys to aggregators and to CoW Protocol, and the stock always lands in the person's own vault (the vault counts any token sent to it). Both paths are off by default: a mainnet build switches them on only with `NEXT_PUBLIC_AGGREGATOR_BUYS=true` and `NEXT_PUBLIC_COW_RECURRING=true` (while both are off, Invest stays hidden as before). No contract changes, and no Stackday fee on either path: whether to charge one (for example a CoW partner fee) is open for Justin, because the repo rule is that every fee is fixed in a contract.

- **One-time buy** (`web/lib/routes`, `/api/routes`, `components/route-picker.tsx`): routes from LI.FI (one per tool, for example 1inch, OKX, KyberSwap, Fly, Bitget), KyberSwap and Velora, shown side by side with the estimate, the minimum, dollar value and gas. The person picks one and signs in their own wallet. Before signing, the browser checks the router against an allowlist, decodes the calldata (the receiver must be the vault, the floor must equal the shown minimum), approves exactly the amount, refreshes any quote older than 30 seconds, refuses a minimum worth under 97% of the USDC at the Chainlink price (90% at the last price while the market is closed), and simulates [approve, swap] with eth_simulateV1, refusing unless the vault gains at least the minimum, no token other than USDC leaves the wallet, and the stock lands in the vault. A review is tied to the wallet and network it was built for. LI.FI rows carry LI.FI's own 0.25% fee and are labelled with it. A free LI.FI key (`LIFI_API_KEY`, server only) is advised: the keyless limit is about 75 calls per 2 hours.
- **Recurring buy** (`web/lib/cow`, `/api/cow`, `components/cow-recurring.tsx`): a CoW Protocol TWAP order from the person's own wallet, through CoW's normal-wallet flow (per-person CoW Shed proxy, ComposableCoW, and the poller that pulls each buy from the wallet just in time). CoW's watch-tower places each buy; Stackday runs no trigger, so nobody can choose the moment of the buy to squeeze it. Each buy has a price cap (default 15% above today's price); a buy that cannot fill under the cap within its 4-hour window, 11:00 New York time on the chosen weekday, is skipped. The USDC stays in the wallet until each buy window opens; anyone may pull that buy's USDC into the person's CoW account when the window opens, and if the buy does not fill it waits there until the person presses "Move back to my wallet" (Cancel and Stop all also move it back). The poller approval is the plan total for a first plan; with other live plans it is their remaining need plus the new total. At least 5 USDC per buy (Stackday rule) and at least 2 buys. Cancel checks on-chain that the plan exists, then removes it and its open order; "Stop all CoW buys" removes every live plan it finds in ComposableCoW's own logs (the scan reaches about 46 days back; an older plan missing from CoW's list is only stopped by the approval going to 0, and the card says so), moves waiting USDC back and sets the approval to 0. Smart-contract wallets are not offered this path yet.
- Proven on an anvil copy of Base mainnet and with eth_simulateV1, never with a real transaction. Suggested first step after deployment: one small CoW plan watched through its first window, because the fixed start time with a 4-hour window has no live precedent we could find (CoW's own app uses an open window).

## The app's network switch (`web/lib/network.ts`)

- One place for chain id, chain object, RPC list (with fallbacks), explorer, explorer API, deployment file and features.
- `NEXT_PUBLIC_NETWORK` unset means Base Sepolia (nothing changes for the testnet release). `base` means Base mainnet. Any other value stops the build.
- Mainnet reads `web/lib/deployment.base.json`. Today it is a placeholder, so **every send is refused on mainnet**. A dry-run file, a wrong chain id or missing addresses also refuse every send.
- Every send (`useTx`) is refused when the wallet is on another network, and the batch path checks the wallet's live chain right before signing.
- Hidden on mainnet (nav link removed and the page answers 404 on the server): Themes, Gifts, Testnet tools (demo). Invest comes back only when one of the opt-in aggregator or CoW buy paths is switched on (branch gg/aggregation), and then shows only those paths (no SipRouter call, no earn card). The chat dock is not rendered and `/api/chat` answers 404. `/api/keeper` and `/api/gifts` answer 404. "Every payday" is not offered at claim. Private pay panels are not rendered.
- Mock-only reads (`frozen`, `transfersPaused`) are not made on mainnet. "Market closed" comes from the price age.
- With an emergency rule set, the claim always sends a floor for the rule's asset, even when no share is chosen, because the rule can switch on between the page's read and the block.
- Borrow and Risk show a "not deployed" notice when the network has no lending market (the placeholder), instead of crashing the build.
- Private pay (Fairblock) refuses every step off Base Sepolia, and its dashboard panels are hidden. The research paywall is off on mainnet.
- A Sepolia RPC in `NEXT_PUBLIC_RPC_URL` stops a mainnet build.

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

## Pilot limits in the app (issue #114 follow-up)

These are app rules, set at build time. Anyone calling the contracts directly is not bound by them.

| Setting | Default | What it does |
|---|---|---|
| `NEXT_PUBLIC_PILOT_WALLET_BORROW_CAP_USDC` | 100 | Most a wallet may owe in total through the app |
| `NEXT_PUBLIC_PILOT_MAX_CAP_BPS` | 5000 | Highest share of the liquidation line the app borrows to (health 2.0 or more). The vault itself allows up to 8500, and the app refuses to raise it above this |
| `NEXT_PUBLIC_PILOT_PAUSED` | false | Kill switch for new risk: treasury deposits, one-off payroll runs, new schedules, borrows, buys and switching a payday plan on are refused. Claim (buys are skipped and paid in USDC), repay, withdraw, adding collateral, lowering the borrow cap, setting or removing the emergency rule, and releasing a due payday that is already funded always work. It is a build setting, so it takes effect after a redeploy, and open tabs keep the old build until reloaded |

- **Market capacity.** The Borrow screen shows "Available to borrow in this market" (the Morpho market's live free liquidity) and never offers more. The market had about 632 USDC free at block 62,180,000 and about 472 USDC on November 30. **More capacity needs someone to supply USDC to the Morpho AAPLc market. That is real money, so it is Justin's decision.** Nothing in this PR supplies liquidity.
- **Weekend prices.** On mainnet, new borrows are off while the price of any locked or borrowed asset is older than 26 hours. Morpho's own oracle has no age check, so a Monday price gap can liquidate a loan. The Borrow screen says so, and the pilot keeps loans at or below 50% of the liquidation line by default.
- **Issuer controls.** Before any buy on mainnet, the Payday page shows that the AAPLc issuer can block an address, pause transfers or seize a balance at any time. The Borrow screen repeats it. Evidence is in the section below.
- **Contract gap.** There is still no on-chain price floor or price-age check at claim. Issue #117 proposes one, with a draft PR. It also lists the pause options as a founder decision; this PR builds only the app kill switch.

## Market price on the Payday page (live rates, no contract change)

- The Payday page shows the **market price** next to the **oracle price**. The market price is what the Aerodrome pool our SlipstreamSwapAdapter is fixed to (`AAPLcPool`) would give right now for the USDC actually swapped, refreshed about every 15 seconds while the tab is open. The oracle price is the Chainlink feed with its age ("15 h old" outside market hours).
- How it is read: `GET /api/quote?asset=AAPLc&amount=<USDC base units>` (mainnet builds only; answers 404 on testnet). The server runs the pool's own `swap` in an `eth_call` with a state override, using the same arguments as the adapter (`web/lib/quote/PoolQuoter.sol`, never deployed, nothing sent). The standard Aerodrome QuoterV2 cannot be used: the pool belongs to factory `0x9cb2...7a76`, and the published quoters belong to other factories (the "Gauges V3" quoter `0x514c...9259` quotes a different AAPLc/USDC pool).
- Fallback, only if the simulation fails: KyberSwap or ParaSwap limited to the same pool, accepted only if the whole route is that pool, labelled "estimate" and never used for a buy floor.
- At claim, an all-DEX aggregator price is never shown as the user's price (issue #43): Payroll can only fill through the fixed pool. On the Invest page the aggregator route is the actual fill, so its own numbers are shown.
- Rules in the route: asset must be in the deployment file, amount 1 to 10,000 USDC, and a quote more than 3% from the oracle is rejected unless the oracle is over 26 hours old. No quotes at all while `deployment.base.json` is the placeholder (answers 503 `not_deployed`). `oracle.checked` is true only when the 3% rule actually ran and passed; an old or future oracle is `checked: false`, and an unchecked quote never raises a floor.
- Availability (red-team M-1, L-1, L-2): only real answers are cached (12 seconds); busy, unavailable and timeouts are never cached and are sent as 429 or 503 with `no-store`. The shared cache is keyed on the amount snapped to 4 significant figures (about 0.1%). The live display uses the snapped amount; the claim button asks again for the EXACT amount (`exact=1`) and only that answer may raise a buy floor. Display requests are capped at 20 fresh a minute per client address and 60 for everyone; over a cap the last good quote for the asset is shown (labelled "last price", with its real age) while it is under 30 seconds old. Exact requests have their own budget, so display traffic can never cause a 429 on them: 6 a minute per client and a separate global ceiling of 120 a minute (about 20 client identities per minute per instance to exhaust). Display requests have a 6 second deadline; exact requests 3 seconds (the browser waits 4) and skip the aggregator fallback. The aggregator fallback runs at most once every 2 seconds. These counters live in each server instance's memory, so on a serverless host the real totals are the caps times the number of running instances. Off Vercel every client shares one address bucket (the app trusts `x-real-ip` only when `VERCEL` is set).
- The buy floor (`web/lib/buyFloor.ts`) is still the oracle rule (price less 1%, no buy when the price is over 26 hours old). The live quote is a best-effort app-side layer on top: a fresh (under 60 seconds), exact, checked pool quote for exactly that amount can only raise it to the quote less 0.5%. It never lowers it and never revives a stale oracle. It does nothing when the oracle is over 26 hours old (the buy is skipped anyway), when the pool is more than 3% from the oracle, when the quote fails or times out (the floor stays on the oracle rule), or for direct contract calls. It is no substitute for the on-chain guard (#117, #118). Open product question for the founder: on mainnet, skip the buy when no fresh exact quote arrives?
- "Other apps quote (reference only)": LI.FI (Jumper) and Relay, no API keys, asked only when the panel is open, at most one LI.FI call per 100 seconds per server instance (keyless limit: 75 per 2 hours). They include their own fees. Relay's keyless `/quote/v2` is retired on February 23, 2027, and until then it answers HTTP 429 to calls from servers in on-and-off windows (the same call with an `Origin` header, as a browser sends, passes). We do not imitate a browser; the row then says the service is limiting servers, and a Relay key (quote v3) is the real fix. Odos and 0x are left out (unreachable, key needed).
- Borrow and Risk show "as of" next to the live borrow rate. Rates come from the chain (Morpho rate model), not from Morpho's GraphQL API, which is retired on January 31, 2027.

## Does AAPLc restrict who can hold or move it?

AAPLc is not a Solidity contract: `cast code 0xb200000000000000000000C2e324d24d7eEcd1fb --rpc-url https://mainnet.base.org` returns `0xef` and the EIP-1967 slot is empty. It is a "B20 Asset" precompile built into the Base node (source: `base/base`, `crates/common/precompiles/src/b20_asset/logic/v3.rs`; spec: docs.base.org/specifications/b20). So there is no Basescan source to read; the evidence is the node source, the spec and read-only calls on the real RPC (November 30, 2026).

**Today: nothing blocks our holders.** Vault clones, Payroll, the swap adapter, the Morpho singleton, the Aerodrome pool and user wallets all pass.

| Control | State on Base mainnet | Evidence |
|---|---|---|
| Allowlist / KYC to hold | Absent (blocklist style) | `policyId(TRANSFER_SENDER_POLICY)` = 5; `isAuthorized(5, x)` on the policy registry is true for Morpho, the pool and never-used addresses, so it is not an allowlist (inferred: the registry has no type getter) |
| Blocklist / freeze | Present, nobody we use is on it | Policy 5 checks sender, receiver and the caller of `transfer` (executor, since the Denim upgrade) |
| Contract-holder check | Absent | `transfer_inner` checks only pause, zero address, the token's own address and the policy slots |
| Global pause | Present, not active | `pausedFeatures()` returns an empty list |
| Seize (clawback) | Configured, not used against our addresses | `policyId(SEIZE_EXEMPT_POLICY)` = 129; every address tested is exempt today; seize skips allowances and transfer policies |
| Burn of a blocked balance | Present | `burnBlocked` burns from an address that policy 5 blocks |
| Split / dividend multiplier | Present (not a restriction) | `multiplier()` = 1000500389301980219 |
| Owner / admin getters | Absent | `owner()` reverts |

Control sits with externally owned accounts: the admin of policy 5 (`0xEC0F...2812`) and the token's root admin, which is also the admin of policy 129 (`0x3846...72B1`). Both have no code. Holders of the pause and seize roles could not be listed. There is no timelock.

**What the issuer could do later, with immediate effect:** block a vault, Payroll, the pool or Morpho (withdrawals, claims with a buy, swaps, collateral moves and liquidations then revert for that address); pause transfers for everyone (every AAPLc move reverts, including Morpho liquidation and our withdraw); seize a balance, including from a vault or from Morpho collateral; or switch the policy to an allowlist so new vault clones cannot receive AAPLc. Payroll already handles a failed buy (the share is paid in USDC), and repaying USDC still works during an AAPLc pause, but locked collateral and vault balances would be stuck until the issuer lifts the block.

Not verified: policy types read from chain (inferred from behaviour), the pause and seize role holders, and recent Transfer logs (the public RPC rate-limited `cast logs`). Foundry's `base:Cobalt` fork mode may run the older v2 token logic, not the v3 logic mainnet runs since Denim (November 5, 2026), so a fork test is not proof of the live transfer rules.
