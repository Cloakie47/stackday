# Base mainnet: full deploy (issue #137)

Founder decision, December 10, 2026: mainnet must have the same workflows as testnet. This replaces the Apple-only pilot.

## What is on mainnet

| Testnet feature | Mainnet |
| --- | --- |
| Assets | 19 real tokens. Borrowable (existing Morpho USDC market): AAPLc, NVDAc, GOOGLc, METAc, AMZNc, MSFTc, SPCXc, cbBTC, WETH, PAXG gold. Invest only: TSLAc, MSTRc, AMDc, PLTRc, NFLXc, CRCLc, ORCLc, SNDKc, ANTc |
| Payroll, claim, every-payday plan, emergency rule | Payroll contract, buys through each asset's deepest USDC pool, guarded at 0.5% of the Chainlink price |
| Buy at claim | Choice on the Payday page: best aggregator route (claim in USDC, then LI.FI, KyberSwap, Velora and others into the vault) or one step at claim (pool) |
| One-time buys | Aggregators (switch NEXT_PUBLIC_AGGREGATOR_BUYS) |
| Recurring buys | CoW Protocol TWAP from the wallet (switch NEXT_PUBLIC_COW_RECURRING) |
| Limit buy, limit sell, take profit | CoW Protocol limit orders, pre-signed on chain, cancel any time (switch NEXT_PUBLIC_COW_LIMITS) |
| Borrow, repay, withdraw | Morpho markets above |
| Interest on idle USDC | Gauntlet USDC Prime (Morpho vault, about $298M) |
| Gifts | GiftBox contract |
| Private pay | Fairblock on Base mainnet (0xF90a80eef61e934CF20E5B4fa48FBe9F5fB58aED) |
| Chat assistant, keeper, mocks | Off |

Left out: S&P 500 (deSPXA, about $3,000 of liquidity on Base) and Treasuries (wtSGOV, about $20,000). Not high liquidity.

Fees: 0.1% on every-payday buys (Payroll), borrow 0, earn 0, to the Stackday Safe. No fee on aggregator or CoW paths.

## Checks done (December 11, 2026)

- Every token, feed, pool and Morpho market read on chain. Each Morpho oracle matches Chainlink (0.00% for stocks, 0.2% or less for cbBTC, WETH, PAXG).
- Fork rehearsal (test/fork/MainnetFullRehearsal.t.sol): the exact deploy, then claims buying all 19 assets (each 99.71% to 100.36% of the oracle amount), a borrow and repay in all 10 markets, a gift box, interest on idle USDC.
- Dry run against Base mainnet: about 37.4M gas, about 0.0004 ETH. The deployer holds about 0.0019 ETH.
- Web: 1,381 tests, testnet build, mainnet build with every switch on, screens checked on a local copy of mainnet.

## Founder steps (each needs a separate go)

1. Deploy on a weekday while the US market is open (stock feeds must be under 26 hours old):

```powershell
$env:FEE_WALLET="0xC583825076c904Bc8605dFD77eb488875b120B34"
forge script script/DeployMainnetFull.s.sol --rpc-url base --sender 0x50E903Ca5B95603ad347FE7108940cAEA5d2a77E --account stackday-deployer --broadcast --slow
```

2. Copy deployments/base-mainnet-full.json to web/lib/deployment.base.json. Optional: add "privateFeeRecipient" (a Stackday wallet with a Fairblock account on Base; a Safe cannot hold one). Without it the private payroll fee is kept as unpaid.
3. Verify on Sourcify (script/verify-sourcify.ps1).
4. On the stackday-mainnet Vercel project set NEXT_PUBLIC_AGGREGATOR_BUYS, NEXT_PUBLIC_COW_RECURRING and NEXT_PUBLIC_COW_LIMITS to true, and LIFI_API_KEY (server only), then publish.
5. Small real test: a payday with a buy, one aggregator buy, one limit order (then cancel), one gift.

The pilot contracts from December 10 stay on chain. Anything in them can still be withdrawn or repaid there.
