# Live rates review: should Stackday show dynamic pricing like LI.FI, Jumper and Relay?

Phase A only. Read-only. No code changed, no commits, no transactions, no wallet of the user touched (dummy address 0x...dEaD, keyless public endpoints).
Repo: Cloakie47/stackday, main at b4a5c49. Mainnet branch: origin/gg/mainnet-prep (PR #114), read with git diff/show only.
Measurements taken 2026-12-09 between 14:11 and 14:23 UTC (Base block 68,175,632 to 68,178,395).
Market state at that time: Wednesday, 09:11 to 09:23 New York time. The US stock market was CLOSED (opens 09:30). Pre-market. This matters for every comparison against Chainlink.

## 1. Short answer

1. The app does not show a live market price anywhere. Every stock price and every "you get" number comes from the Chainlink-style feed read on chain (or a mock feed on testnet). Borrow rates come from the Morpho rate model read on chain. Nothing in the app calls an aggregator.
2. On mainnet today the Chainlink AAPL feed is 15 hours old (last update 2026-12-08 23:15:54 UTC) and sits 0.09% below the pool spot price and 0.15% to 0.40% below what buyers pay. When the market is closed or moving, the app's shown price and the real fill drift apart. That drift is the real "dynamic pricing" gap.
3. For AAPLc, the fixed Aerodrome pool in our SlipstreamSwapAdapter is as good as the best aggregator route right now (within 0.00% to 0.02% at $10 to $5,000). The aggregator-route benefit that issue #43 measured on November 17 did not show up on December 9 for AAPLc. It does show up in small amounts for some other tokens (up to about 0.07% for NVDAc, 0.05% for AMZNc). Those tokens are not in the pilot.
4. LI.FI and Relay quotes include their own fees (LI.FI 0.25% fixed fee, Relay 0.15%). Jumper and Relay therefore show a worse price than the pool and than Kyber or ParaSwap. Copying their numbers would show users a price about 0.15% to 0.25% worse than the contract can fill at today.
5. Two API deprecations affect any plan: Morpho's GraphQL API is retired on 2027-01-31 and Relay's keyless quote endpoint (v2) is retired on 2027-02-23 (v3 needs an API key).

## 2. Inventory: every rate or price the web app shows

"Correct on mainnet" means: would the number be right and meaningful on Base mainnet as built on origin/gg/mainnet-prep. Refresh = how often it is re-read.

| # | What the user sees | Where computed (file:line, main) | Source | Refresh | Correct on mainnet? |
|---|---|---|---|---|---|
| 1 | Stock price per token (Dashboard table, Risk "price now", Invest/Orders pick lists, chat "price") | web/lib/usePortfolio.ts:21-79 (feed `latestRoundData`), portfolioData.ts:103-117 (price 8 decimals), dashboard/page.tsx:697, risk/page.tsx:180, 303 | On-chain feed per asset. Testnet: mock feed. Mainnet: Chainlink "Coinbase AAPL" feed 0x787f...F988 | Polling every 10 s (usePortfolio.ts:10, REFRESH) | Yes for AAPL. It is the oracle price, which is stale outside US market hours (15 h old at measurement). "Last updated" is shown on Risk (risk/page.tsx:304). |
| 2 | Price age and "market closed" | portfolioData.ts:117 (`priceUpdatedAt`); mainnet-prep usePortfolio.ts replaces mock `frozen` with age check (`priceUsable`, 26 h) | Feed `updatedAt` | 10 s | Only on mainnet-prep (main reads mock `frozen`, which does not exist on the real feed). |
| 3 | USD value of holdings, totals, "put in" and gain | web/lib/format.ts:58-63 `assetValue`, portfolioData.ts:129, 204-209, dashboard/page.tsx | Oracle price x balance | 10 s | Yes. Value is at oracle price, not at what a sale would pay. |
| 4 | Buy quote "you get about X" and "At least Y" (chat) | web/lib/chat/buildCalls.ts:289-308; quote read in lib/chat/usePlan.ts:151 (`SipRouter.quoteAtOracle`, src/SipRouter.sol:152) | Oracle price | On card build (one read) | Chat is hidden on mainnet. If enabled, it is an oracle quote, not a market quote. |
| 5 | Invest page: oracle quote, exchange quote, "Price moved more than 1%" warning, rate | invest/page.tsx:65-79 (`quotes`: `mockSwap.quote` + `router.quoteAtOracle`) | Mock swap contract (testnet only). Query is disabled when `ADDR.mockSwap` is empty (line 74) | Only when amount typed; no polling | Page is hidden on mainnet (SipRouter not deployed). No real exchange quote exists. The code comment at line 68 says "a mainnet quote source plugs in here later". |
| 6 | Slippage / minimum received for buys | web/lib/actions.ts:16-22 (`MAX_BUY_SLIPPAGE_BPS`, `minOutAfterSlippage`); pay/page.tsx:41-45 (claim: oracle amount x 99%); themes/page.tsx:215, 503-505 (x 99%) | Hardcoded 1% off the oracle amount | At click | The 1% is a hardcoded constant. On mainnet-prep, `web/lib/buyFloor.ts` does the same 1% and returns null (buy skipped, paid in USDC) when price is older than 26 h. Since the real fill is the pool price, a stale oracle can make a floor too high (buy fails) or too low. |
| 7 | Claim page "you get about" (est) per leg | pay/page.tsx:87 | Oracle price minus fee | 10 s tick (pay/page.tsx:64) | Same as above: oracle, not market. |
| 8 | Borrow APR / "Borrow rate" / "variable" (Borrow, Dashboard, Risk, basket) | basket.ts:123-128 `apyPpm` (compounds the per-second rate); collateral-basket.tsx:271-282, 349, 523; dashboard/page.tsx:508; risk/page.tsx:80-84, 158. Per-second rate read from `MorphoLendingAdapter.borrowRatePerSecond` (src/adapters/MorphoLendingAdapter.sol:126, calls Morpho IRM `borrowRateView` on stored market state) | On-chain Morpho IRM | 10 s | Yes and live. It does not include interest accrued since Morpho's last update, but the rate moves with utilization. Reference at measurement: Morpho API 8.03% (section 4). |
| 9 | Stackday borrow fee (yearly) | contracts.ts `BORROW_FEE_BPS` (web/lib/contracts.ts:32) from deployment json; per-loan fee read `vault.borrowFeeOf` (usePortfolio.ts:54) | Deployment file + contract | Deploy time; loan fee 10 s | Yes (0 on mainnet). |
| 10 | Other fees (SIP 10 bps, earn fee) | contracts.ts:30,34; lib/useFees.ts:30 | Contract reads | staleTime 10 min | Yes. |
| 11 | Supply / earn APY | There is none. Invest page "Earn interest on idle USDC" (invest/page.tsx:431-452) shows "Variable, not guaranteed" and the earned balance only | Mock yield vault (testnet) | Balance 10 s | No rate is shown. Earn is off on mainnet. |
| 12 | LLTV / max borrow / health / liquidation price | `Asset.lltv` from deployment json (contracts.ts:~45); adapter `maxDebt`, `healthFactor` (usePortfolio.ts:47-48); liquidation price buildCalls.ts:604-631, chat/info.ts:90-94, chat/summary.ts:92-97; risk/page.tsx:89 (stress table 241) | Static LLTV + on-chain adapter reads + oracle price | 10 s | Yes. LLTV 62.5% for AAPLc matches Morpho (API: 625000000000000000). Liquidation price uses the oracle the adapter reads. Morpho itself uses its own oracle (0xEcC5...AB0e), which has no age check. |
| 13 | Available to borrow (market liquidity) | `availableLiquidity` (usePortfolio.ts:50); MorphoLendingAdapter.sol:137 | On-chain Morpho market | 10 s | Yes. Live (API says $301 free now, 91% utilization). |
| 14 | Stress table / "price falls X%" | risk/page.tsx:89, 241; lib/basket.ts | Oracle price x scenario | 10 s | Yes (math on oracle). |
| 15 | Yearly dividend and net earnings estimates | collateral-basket.tsx:65 (`NET_DIVIDEND_PER_MILLE = 665`), `DIVIDEND_BPS` table, lines 148, `yearly()` in basket.ts:133 | Hardcoded constants | Static | Hardcoded assumption, not live. Labelled as estimate in the UI. |
| 16 | Limit order prices, "Price now (mock feed)", floors | components/orders.tsx:278, 464; lib/orders.ts:62-90 (`buyFloor`, `sellFloor`, `legFloor`) | User-typed limit + oracle price | 10 s (orders.tsx:124) | Hidden on mainnet. Prices are oracle. |
| 17 | Take profit value | orders.tsx:283-284, 506-543; orders.ts:89 | Oracle | 10 s | Hidden on mainnet. |
| 18 | Gift box values | lib/gifts/mix.ts, calls.ts; useGifts.ts (20 s poll) | Oracle via portfolio / contract at open | 15-20 s | Hidden on mainnet. Not inspected line by line. |
| 19 | Themes: stale-price guard (2 hours) and rebalance amounts | themes/page.tsx:125-147, 214; lib/themes/rebalance.ts | Oracle price and age | 30 s tick (themes/page.tsx:134) | Hidden on mainnet. |
| 20 | Chart (Invest, Orders) | components/price-chart.tsx:36; lib/charts.ts:16-31 (TradingView symbols) | TradingView widget showing the REAL stock (NASDAQ:AAPL), not the token | Live inside the widget | Different number from the token price. Labelled "real market price". Hidden on mainnet with Invest. |
| 21 | Research prices and charts | lib/research/data/prices.ts:36-43; onchain.ts (Chainlink + Morpho oracle + pool swaps for AAPLc, NVDAc, deSPXA; Coinbase Exchange candles for BTC, ETH, PAXG) | External APIs and mainnet RPC (server) | Server cache; /api/research/scores sets 5 min public cache (api/research/scores/route.ts:11) | Real on mainnet, labelled as on-chain token price, not exchange price. |
| 22 | Landing page sample portfolio ($6,578.40, +6.8%, 15%) | app/page.tsx:46-49, 83, 88 | Hardcoded demo numbers | Static | Illustration only. |

What changes on origin/gg/mainnet-prep (PR #114), from the diff:
- web/lib/network.ts, pilot.ts, buyFloor.ts new. Chain and deployment come from `NEXT_PUBLIC_NETWORK`.
- Only AAPLc is an asset. Invest, Themes, Gifts, demo pages are hidden. Chat, keeper, gifts API answer 404. Earn, limit orders, take profit, private pay are off.
- usePortfolio: mock-only reads (`frozen`, `transfersPaused`) replaced by harmless reads; "market closed" is derived from price age (26 h, `priceUsable`).
- pay/page.tsx: claim floor = oracle x 99% via `buyFloor`; stale or missing price means impossible floor (MAX_UINT), the buy is skipped and the share is paid in USDC. Warning notice added.
- Borrow page shows live Morpho liquidity and pilot cap (default 100 USDC per wallet, health 2.0).
- deployment.base.json is a placeholder (payroll and adapters zero), so every send is refused until a real deploy.
- No new price or rate source is added. The pilot still shows oracle prices and Morpho rate-model rates. `maxPriceAge` in the placeholder is 93,600 s (26 h).

Summary of where "dynamic" does and does not exist today:
- Dynamic (re-read every 10 s): oracle price, borrow rate, liquidity, health, holdings.
- Static or hardcoded: 1% slippage, dividend estimates, LLTV, fees (deployment file), landing page numbers.
- Not present at all: any quote from a real exchange or aggregator, any supply APY.

## 3. Measurements (Base mainnet, chain 8453)

Common facts:
- Block timestamp at start: 2026-12-09 14:11:42 UTC (block 68,175,632).
- Chainlink AAPL feed 0x787f13dEa48Db0897CbCDD985de77809D837F988 (8 decimals) via eth_call to https://mainnet.base.org: 352.89149481, updatedAt 2026-12-08 23:15:54 UTC, about 15 h old.
- Chainlink NVDA feed 0x04689a41629776563E6822F76f2e57D148d28513: 132.41119092, updatedAt 1796821876 (about 1 h old).
- Other tokens: no Chainlink feed address is in the repo, so no oracle comparison (not run).
- Aerodrome Slipstream pool our adapter uses: 0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6, tick spacing 10, fee 158 (0.0158%), liquidity 1.298e13 (slot0 read 14:11 UTC). Spot price from slot0 = 353.21 USDC per AAPLc, 0.09% above the oracle.
- Token addresses used (from Morpho API asset list, 14:1x UTC; only AAPLc and NVDAc are also in repo docs): AAPLc 0xb200...d1fb, NVDAc 0xb200...108C, GOOGLc 0xb200...58B7, METAc 0xb200...707C, TSLAc 0xb200...0cD0, MSFTc 0xB200...872B, AMZNc 0xb200...C2E8, SPCXc 0xb200...CBd5 (full addresses in the scratch results, queried from api.morpho.org).
- Quotes are USDC in, token out, from 0x...dEaD. Implied price = USDC in divided by tokens out. Aggregator quotes include the aggregator's own fee where it charges one.

### 3.1 AAPLc, implied price in USD per token and gap versus Chainlink 352.89 (market closed, feed 15 h old)

Run at 14:14 to 14:23 UTC. Relay $10 got HTTP 429 in the main run and was re-run at 14:22:36 UTC (2,825,183 units, 353.97, +0.31%).

| Size | LI.FI / Jumper | Relay | KyberSwap (all DEXs) | ParaSwap (all DEXs) | Kyber, Aerodrome pool only | ParaSwap, Aerodrome pool only |
|---|---|---|---|---|---|---|
| $10 | 354.08 (+0.34%) | 353.97 (+0.31%) | 353.44 (+0.16%) | 353.42 (+0.15%) | 353.44 | 353.42 |
| $100 | 354.17 (+0.36%) | 353.93 (+0.30%) | 353.41 (+0.15%) | 353.41 (+0.15%) | 353.41 | 353.41 |
| $1,000 | 354.30 (+0.40%) | 353.95 (+0.30%) | 353.42 (+0.15%) | 353.42 (+0.15%) | 353.43 | 353.43 |
| $5,000 | 354.32 (+0.40%) | 353.96 (+0.30%) | 353.43 (+0.15%) | 353.44 (+0.15%) | 353.51 (+0.18%) | 353.52 (+0.18%) |

Routes:
- LI.FI: a "feeCollection" step (LI.FI Fixed Fee, 0.25% of USDC in: 250,000 units on $100) then a swap by Fly, KyberSwap or Nordstern depending on size.
- Relay: router nordstern at $10 to $1,000, router kyberswap at $5,000. Relayer fee 0.15% (150,000 units on $100).
- Kyber and ParaSwap: Aerodrome pool alone at $10 and $100; Aerodrome plus a private market maker (metric, elfomo) or PancakeSwap v3 at $1,000 and $5,000.
- The "Aerodrome pool only" columns use the filter includedSources=aero-cl (Kyber) and includeDEXS=aerocl (ParaSwap). Both reported the same pool 0xf5fc...6ba6, which is the pool our adapter is fixed to.
- Direct on-chain quote of that pool: **not run.** The standard Aerodrome Slipstream QuoterV2 (0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0, code present) reverts for this pool because the pool belongs to a different factory (0x9cb2...7a76, not the standard CLFactory 0x5e7B...809A that the quoter uses). The Kyber and ParaSwap pool-only columns are the closest substitute. They are the aggregators' own simulation of that pool, not an eth_call to it. A cross-check: pool spot 353.21 plus fee 0.0158% gives about 353.27 for a tiny trade, in line with 353.41 to 353.44 (small price impact plus movement between calls).

Gap, aggregator best (ParaSwap/Kyber all DEXs) versus the fixed pool, AAPLc: $10 0.00%, $100 0.00%, $1,000 0.00%, $5,000 0.02% better by the aggregator (353.43 vs 353.51).

### 3.2 Other tokens, all DEXs versus Aerodrome-only (ParaSwap, same run 14:21 UTC)

Not in the pilot and no Slipstream pool for them in our adapter on mainnet. Shown to size the potential gain of routing. Positive means the all-DEX route gives more tokens.

| Token | $10 | $100 | $1,000 | $5,000 |
|---|---|---|---|---|
| NVDAc | +0.074% | +0.018% | +0.023% | +0.023% |
| GOOGLc | +0.035% | +0.028% | +0.005% | 0.000% |
| METAc | 0.000% | 0.000% | -0.003% | 0.000% |
| TSLAc | 0.000% | 0.000% | -0.003% | 0.000% |
| MSFTc | 0.000% | 0.000% | 0.000% | -0.005% |
| AMZNc | +0.045% | +0.046% | +0.048% | +0.051% |
| SPCXc | +0.007% | -0.020% | +0.003% | +0.037% |

Notes:
- Implied prices for all 8 tokens from LI.FI, Relay, Kyber and ParaSwap at all 4 sizes are in the raw results. LI.FI was about 0.25% above ParaSwap on every token (its fee), Relay about 0.10% to 0.15% above.
- KyberSwap returned quotes 2% to 7% BETTER than ParaSwap, LI.FI and Relay in 11 of 28 non-AAPLc cases (for example GOOGLc $10 +6.95%, METAc $10 +7.03%, SPCXc $10 +7.07%), mostly with routes through "frontier-eclp" or "pmm" sources. A quote 7% better than three other engines is not credible. They were not simulated and I treat them as unfillable until proven. Any phase B that uses Kyber must simulate the calldata before showing the price.
- Relay returned HTTP 429 on the first call of each batch and on a few later calls (6 of 32). Cause not confirmed (keyless rate limit is the likely reason). Retried after 6 s where possible.
- Odos: **not run.** api.odos.xyz answered "error code: 1033" (Cloudflare tunnel error) at 14:12 UTC.
- 0x: **not run.** Its v2 API needs an API key.
- A one-off $100 AAPLc quote earlier at 14:11 UTC gave a different LI.FI route (Fly, 28,252,908 units) than the 14:14 run (KyberSwap), which shows routes and prices move within minutes.

### 3.3 Morpho live rates, AAPLc/USDC (api.morpho.org/graphql, 2026-12-09 14:11:21 UTC)

Our pilot market 0xae1a30486234bf7e7ac166c7c03d9bc5f2cd8a39be2c48e73c665ac7148c3c28 (LLTV 62.5%, oracle 0xEcC5c9bf18CB2CfC94C2f7EFf8BDd5837A60AB0e, IRM 0x4641...2687):

| Field | Value |
|---|---|
| Borrow APY | 8.03% |
| Supply APY | 7.31% |
| Utilization | 91.3% |
| Supply / borrow | $3,456 / $3,155 |
| Free liquidity | $301 |
| Protocol fee | 0 |
| Morpho REST /v0/blue/markets/8453:{id}/state (14:2x UTC) | total supply 3,456.57 USDC, borrow 3,155.35 USDC, rate at target 1,768,541,519 per second (5.6% a year at target), last accrual 1796824568 |

Other AAPLc/USDC markets exist (77%, 98% LLTV and others) with no liquidity. Note: the borrow rate is 8.03% and moving with utilization, and free liquidity is only $301. Earlier notes said about 632 USDC (block 62,180,000) and 472 (November 30). Capacity is the tight limit, not the rate. In issue #43 on November 17 the AAPLc borrow rate was 5.65% with $1,900 free.

### 3.4 API limits, keys and terms (official docs)

| API | Used keyless? | Limits and key rules | Notes |
|---|---|---|---|
| LI.FI (Jumper's backend) li.quest/v1/quote | Yes | Keyless: 75 quote requests per 2 hours (header ratelimit-limit: 75 confirmed). With a key (free in Partner Portal): 100 requests per minute, 12,000 per 2 hours. Key must stay server-side (never in the browser). Temporary blocks for repeated limit hits or using many keys or IPs. Source: docs.li.fi/api-reference/rate-limits | Keyless quotes carried a 0.25% "LIFI Fixed Fee". The fee and integrator rules for a keyed integration were not on that page: not verified. Jumper's own UI fee: not measured. |
| Relay api.relay.link | Yes (v2) | POST /quote/v2 is deprecated since 2026-11-25, throttled from 2027-01-09, retired 2027-02-23. POST /quote/v3 requires an API key (x-api-key) or access token, else 401. Limits numbers not published on the page I read. Source: docs.relay.link migrating-to-quote-v3 and the `deprecation` field in the live response | Relayer fee 0.15% of the USDC amount in these swaps. |
| KyberSwap aggregator-api.kyberswap.com | Yes | Keyless works with an X-Client-Id header, but "requests without a clientId have stricter limits". The gateway base URL needs X-Api-Key from their business team. Data provided as-is. Source: docs.kyberswap.com aggregator API spec | The endpoint I used is the legacy base URL, which they say is rate limited. |
| ParaSwap / Velora api.paraswap.io | Yes | Not read in the docs: limits and terms **not verified**. | Quotes were consistent with the other engines. |
| 0x | No | Needs API key | not run |
| Odos | n/a | unreachable | not run |
| Morpho GraphQL api.morpho.org/graphql | Yes | No key. **Deprecated 2026-11-19, removal 2027-01-31** (warning in every response). Replacement: REST GET /v0/blue/markets/{chainId}:{marketId} and /state (worked keyless). The REST state gives raw totals and rate-at-target, not an APY field | Not needed for the app today, since the app reads the rate on chain. |

## 4. Issue #43 and the question "would a shown aggregator price be wrong?"

Issue #43 (open, no comments) proposes an AggregatorSwapAdapter so every buy takes the best route. That is a contract change and needs the founder's agreement and a redeploy. I did not design it.

Question: if the app showed an aggregator price while the contract can only fill through the fixed Aerodrome pool, is the shown price wrong?

Answer from today's numbers (AAPLc only, since only that pool exists in the pilot):
- If the app shows the best credible all-DEX aggregator quote (ParaSwap or Kyber): the gap to the pool is 0.00% at $10, $100 and $1,000 and 0.02% at $5,000. The shown price would be right to within 0.02%. On $5,000 that is about $1.
- If the app shows the LI.FI / Jumper or Relay price: they are LOWER than what the pool gives, by 0.25% to 0.30% (LI.FI) and 0.15% to 0.20% (Relay), because they include their own fees. The user would be told "you get 28,234,831" while the contract could fill 28,300,000 or more. The shown price would be pessimistic, not harmful, but it would be wrong by up to about $2.00 per $1,000.
- If the market moved between quote and fill: the on-chain 1% floor protects the user, but a displayed number from an off-chain quote that is a minute old can differ by more than the 0.02% above (the same LI.FI request returned 28,252,908 at 14:11 and 28,234,831 at 14:14 for $100).
- For tokens other than AAPLc, there is no pool in the adapter. A shown aggregator price would be wrong by the full route difference, and in the Kyber outlier cases by up to 7%.
- Versus the oracle: the contract's `minOut` is built from the oracle with a 1% room. Today pool price is +0.15% above the oracle, so the floor holds. A larger oracle-versus-pool gap (stale feed at the Monday open, overnight moves) can push the pool price more than 1% off the oracle and the buy then fails or is skipped, even though the pool price is fine. That is an oracle problem, not a shown-price problem.
- Caveat: one snapshot, market closed, AAPLc spread was small. Issue #43's November 17 data showed the best route going through Uniswap v4 and a market maker. On December 9 the same pool matched the best route for AAPLc. Routing advantage is real for some tokens and can come back, so the answer is time-dependent.

## 5. Recommended phase B

Principle: show a number the contract can actually deliver, labelled by what it is, and never show a number that is a different thing than the fill.

### (a) No contract change (app only)

1. New server route `web/app/api/quote/route.ts` (server only, so keys stay hidden): given token and USDC amount, calls ParaSwap and Kyber restricted to the Aerodrome Slipstream pool our adapter uses (includeDEXS=aerocl, includedSources=aero-cl and pool address check = 0xF5FC...6BA6), and optionally LI.FI and Relay for comparison only. Returns out amount, pool address, timestamp. Cache 10 to 15 s per token and amount bucket. Must reject a result whose pool is not the adapter's pool. This is the "pool price" the contract can really fill. LI.FI keyless gives only 75 quotes per 2 hours, so use a key stored as a Vercel env variable (never in chat) or skip LI.FI.
2. New hook `web/lib/useMarketQuote.ts` (React Query, refetch 10 to 15 s, disabled when tab hidden) that the Claim page calls.
3. `web/app/(app)/pay/page.tsx` (est and mins, lines 87 to 106 on main): show "You get about X (market price, 15 s ago)" and next to it "Oracle price Y, N hours old". Build the buy floor from the MARKET quote minus a small tolerance (for example 0.5%), but never above the oracle-based safety rule in `lib/buyFloor.ts`. If market and oracle differ by more than 1%, warn and keep the skip-and-pay-USDC fallback. This fixes the real weekend and pre-market mismatch.
4. `web/lib/buyFloor.ts` (on mainnet-prep): accept an optional market quote; floor = quote x (1 - tolerance).
5. Borrow and Risk pages: keep reading the rate on chain (already live every 10 s). Add an "as of" label and optionally a one-line cross-check against Morpho REST `/v0/blue/markets/8453:{id}/state` on the server. Do not use Morpho GraphQL (retired 2027-01-31).
6. Labels: `web/components/ui.tsx` and the Dashboard price table: distinguish "Oracle price (age)" from "Market price". Dashboard totals stay at oracle price; say so.
7. Replace hardcoded numbers: `lib/actions.ts:16` slippage stays a constant, but expose the shown "price impact vs oracle" using the market quote. Dividend constants (collateral-basket.tsx:65) stay as labelled estimates.
8. Tests: `web/lib/buyFloor.test.ts` additions, new `web/lib/useMarketQuote.test.ts` and route test with recorded fixtures from this report (including a Kyber-outlier fixture that must be rejected).
9. Docs: update docs/ANCHOR.md and START-HERE.md status tables if the Claim page changes.
10. Guards before anything is shown: quote must come from the allowed pool; reject quotes more than 3% from the oracle unless the oracle is older than 26 h (then show them as "indicative only"); drop any quote that fails a recorded simulation.

Effort: about 1 to 2 days for items 1 to 4 plus tests. It fits the pilot (one asset, Claim page, no contract change).

### (b) Needs issue #43 (founder agreement, contract change, redeploy)

- AggregatorSwapAdapter and the route calldata passed through `Payroll.claim*` and `SipRouter.invest`, as issue #43 describes. Only then should the app show an all-DEX best price, because only then can the contract fill it.
- App work that goes with it: server route that returns the best route calldata (ParaSwap or Kyber build step, or LI.FI step transaction), simulates it, and returns "you get / minimum" for signing.
- Evidence for the decision: for AAPLc on December 9 the gain over the fixed pool is 0.00% to 0.02%. Other tokens show up to about 0.07% (NVDAc, AMZNc) and are not in the pilot. The pilot may not justify the contract change. Revisit after more snapshots in different hours and after the Monday open.

## 6. Limits of this review

- One session, market closed, one set of timestamps. Quotes change by the minute.
- Gifts, Themes, Orders and chat paths are hidden on the mainnet pilot, so I read their price paths at file level but did not trace every line.
- Direct Slipstream pool quote via eth_call: not run (standard quoter does not match this pool's factory).
- Odos and 0x: not run (unreachable, key needed). ParaSwap terms: not read.
- Jumper's own UI was not opened. Jumper uses the LI.FI API; Jumper's fee on top of the 0.25% keyless LI.FI fee is not measured.
- Raw quote data is kept outside the repo.
- Relay 429s and Kyber outlier quotes are unexplained; treat both as caveats.
- No transactions, no keys, no wallet used. .env files not read.
