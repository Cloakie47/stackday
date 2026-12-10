# 17. Red-team audit: web app mainnet path and live rates

This is an AI red-team audit done by Claude. It is not an independent human audit. Treat it as a strong first pass, not as a sign-off.

Date: December 9, 2026.

## 1. Scope

- Repository: github.com/Cloakie47/stackday, the Next.js app in `web/`.
- Commit under test: `e2da093` (branch `origin/gg/live-rates`). This is `origin/gg/mainnet-prep` plus one commit, "Live market price on the Payday page".
- In scope: the network switch (`web/lib/network.ts`), the mainnet restrictions, the pilot limits, the new `/api/quote` route and `web/lib/quote/*`, `web/lib/buyFloor.ts`, `web/lib/useMarketQuote.ts`, `web/components/market-price.tsx`, and the security headers.
- Out of scope: the Solidity contracts (see doc 15), the research bot and the account database routes.
- The claims tested come from `docs/MAINNET-PILOT.md`, from code comments, and from what any mainnet app needs.

## 2. Method

1. Read the commit (`git show e2da093`) and every file it touches, plus `network.ts`, `pilot.ts`, `useTx.ts`, `proxy.ts`, the rate limiter and the headers.
2. Ran the existing test suite as a baseline: 668 tests, all pass.
3. Wrote two new test files. Each test tries to break one control and also shows normal use still works.
4. Built the app four ways and checked each build over real HTTP with `next start`:
   - a bogus network name and other bad settings, to check that they stop the build;
   - the default testnet build (port 3102), for the positive cases;
   - the mainnet build from the worktree with the real public RPCs (port 3101);
   - a mainnet build whose RPC points at a local JSON-RPC shim (port 3103). The shim forwards to mainnet.base.org, or answers locally, or injects faults: hang, reject state overrides, ignore state overrides, RPC error, fake pool and oracle values. This let me test the rate cap, the timeouts and the 3% rule over HTTP with almost no public traffic.
5. Started the builds again with a different runtime `NEXT_PUBLIC_NETWORK`, to check whether the gates can move after the build.
6. Checked the quoter bytecode with `cast disassemble`, and checked that all three public Base RPCs accept the state override.
7. Public traffic was kept low. In total: about 25 eth_calls to public Base RPCs, about 6 Kyber or ParaSwap calls, 4 LI.FI calls and 6 Relay calls. No wallet was used, nothing was signed and nothing was sent. No `.env` file was read. None exists in the worktree, only `.env.example`.

The two new test files are untracked, in the worktree only:

- `web/lib/quote/redteam.test.ts` (17 tests)
- `web/lib/redteam-controls.test.ts` (10 tests)
- `web/lib/quote/redteam-rpc-shim.mjs` (the local JSON-RPC shim, a test helper, not imported by the app)

## 3. Control matrix

Status rules:
- Verified means a break attempt and a normal case both ran and passed.
- Failed means the break attempt worked.
- Not tested means only the code was read, or no positive case was possible.

| # | Control | Where | Negative test and result | Positive test and result | Status |
|---|---|---|---|---|---|
| 1 | Unknown `NEXT_PUBLIC_NETWORK` stops the build | `web/lib/network.ts:127` | `NEXT_PUBLIC_NETWORK=basee npx next build`: exit 1, "is not a known network". NET-1: 7 odd names all throw | Default and `base` builds: exit 0 | Verified |
| 2 | Sepolia RPC in a mainnet build stops it | `web/lib/network.ts:152-157` | `NEXT_PUBLIC_RPC_URL=https://sepolia.base.org` with `base`: exit 1 | Mainnet build with the default RPCs: exit 0 | Verified |
| 3 | Pilot settings are strict at build | `web/lib/network.ts:52` | `NEXT_PUBLIC_PILOT_MAX_CAP_BPS=9000`: exit 1 | Default build passes. Existing test "pilot config is read strictly" | Verified |
| 4 | Placeholder mainnet file refuses every send | `web/lib/network.ts:144`, `useTx.ts:72` | NET-2: refused for chain 8453, 84532, 1 and none. Dry run, bad chain id, zero or short payroll address: refused | NET-2: a real-shaped file on 8453 gives no block | Verified |
| 5 | Wrong-chain wallet refused before signing | `web/lib/network.ts:183`, `useTx.ts:72` | NET-3: chains 84532, 1, 10, 0 and none refused. A Base wallet on the testnet build is refused | NET-3: chain 8453 with a real file passes | Verified (function level; browser not run) |
| 6 | Batch path reads the wallet's live chain | `web/lib/useTx.ts:84` | Needs a wallet | Needs a wallet | Not tested |
| 7 | Invest, Themes, Gifts, Testnet tools answer 404 on mainnet | `components/network-gate.tsx:7`, `network.ts:188` | Mainnet: `/invest`, `/themes`, `/gifts`, `/demo`, `/invest/x`, `/Invest`, `/%69nvest`, `/gifts/foo`: all 404. RSC request: 404 fallback payload | Testnet build: all four 200. Mainnet `/pay`, `/borrow`, `/risk`: 200 | Verified |
| 8 | Nav links to hidden pages removed | `components/shell.tsx:64` | Same function as row 7 (NET-4), render not checked | Not rendered | Not tested |
| 9 | `/api/chat` 404 on mainnet | `app/api/chat/route.ts:35` | Mainnet POST: 404 | Testnet POST: 503 (route alive, no model key) | Verified |
| 10 | `/api/keeper` and `/api/keeper/register` 404 on mainnet | `app/api/keeper/route.ts:26`, `register/route.ts:13` | Mainnet: 404 both, also with `?secret=x` | Testnet GET: 401 (route alive) | Verified |
| 11 | `/api/gifts` 404 on mainnet | `app/api/gifts/route.ts:25,43` | Mainnet GET and POST: 404 | Testnet GET: 503 (route alive) | Verified |
| 12 | Runtime env cannot re-open mainnet-off features | `web/lib/network.ts:130` (inlined at build) | Mainnet build started with the variable unset: hidden pages still 404, chat, keeper and gifts still 404 | Same build with `base`: same gates | Verified (see I-5 for the other direction) |
| 13 | `/api/quote` refuses on testnet | `app/api/quote/route.ts:20` | Testnet: 404 "not available on the test network" | Mainnet: 200 with a real pool quote | Verified |
| 14 | Quote input validation | `web/lib/quote/market.ts:56-66` | HTTP: 22 odd inputs (lower case, `__proto__`, missing, 0, 999999, 10000000001, negative, hex, decimal, `1e8`, leading zero, space, NUL, 41 digits, arrays, full-width digits, duplicated `asset` with the bad one first): all 400, no RPC call. RT-7: same in unit form | 1 USDC, 10,000 USDC and 100 USDC accepted | Verified |
| 15 | Asset allowlist from the deployment file only | `market.ts:39`, `route.ts:14` | `mAAPL`, `AAPLcPool`, `toString`: refused | `AAPLc`: quoted | Verified |
| 16 | Caller cannot pick the pool, code, address or URL | `live.ts:23`, `poolQuoterCode.ts:9` | Request with `pool=0x..bad&code=0x6000&url=http://169.254.169.254/&rpc=http://evil`, and a forged `Host` header: same answer for the real pool. Shim log: override only at `0x...c0ffee`, code length always 2226. POST: 405 | Normal request gives the real pool quote | Verified |
| 17 | Quoter bytecode does only what PoolQuoter.sol says | `lib/quote/poolQuoterCode.ts` | `cast disassemble`: only selectors `quote`, `uniswapV3SwapCallback`, `token0`, `swap`, Panic. No SSTORE, DELEGATECALL, CREATE or SELFDESTRUCT. 2 CALL sites | Real eth_call on mainnet.base.org, publicnode and drpc: all return paid = 100 USDC and a negative received | Verified (byte-for-byte rebuild not tested) |
| 18 | 3% oracle rule | `market.ts:90-100` | Shim, fresh oracle $270, pool $300: `far_from_oracle` 11.1%. Unit: 3.01% either way rejected. Malicious 2x aggregator answer rejected | Real quote 4 bps from oracle: accepted. Exactly 3.00% and 2.99%: accepted | Verified |
| 19 | `oracle.checked` means the 3% rule ran | `market.ts:230`, `client.ts:72` | Shim, oracle 27 h old, pool 11% away: `checked: true`. Oracle 2 h in the future, pool 48% away: `checked: true` | Fresh oracle: `checked: true` only when within 3% | Failed (L-3) |
| 20 | 12 s cache and in-flight sharing | `service.ts:56-97,279` | RT-2: 25 concurrent requests, 1 simulation. HTTP: 3 concurrent requests during a hang shared one flight | Repeat within 12 s returns the same `quotedAt`. New request after 12 s runs again | Verified |
| 21 | Rate cap protects the RPC | `service.ts:120-126` | HTTP: 61 distinct amounts in 3 s, only 51 fresh (cap reached), then `busy` | Normal visitor without a flood: quote | Verified |
| 22 | One client cannot blank the price for everyone | `service.ts:146,279`, `route.ts:17` | HTTP: after one client's flood the victim's normal amount answers `busy`, 200, `public, s-maxage=10`. 11 s later, no flood, still `busy` from cache. RT-1 and RT-1b | Without a flood: quote | Failed (M-1) |
| 23 | Bounded time per request | `live.ts:14`, `service.ts:51` | Shim hang: every request took 34.1 s with a single RPC | Normal real quote: 0.3 s | Failed (L-1) |
| 24 | Fallback when the RPC does not support state overrides | `service.ts:150-158` | Shim rejects overrides: answer from Kyber limited to the same pool, `exact: false`, labelled estimate. Shim ignores the override (returns `0x`): fallback runs | All three real public RPCs support the override | Verified |
| 25 | Aggregator answers limited to the same pool, outliers rejected | `market.ts:157-183` | RT-4: a second pool in the route, a negative or float amount: refused. 2x outlier on the same pool: rejected while the oracle is fresh | Lower-case right pool accepted. Real fallback quote 8 bps from oracle accepted | Verified |
| 26 | Partial fill reported, never shown as a price | `service.ts:152-159` | Shim partial: `partial_fill`. Shim positive "received": `partial_fill` | Normal: ok | Verified |
| 27 | Errors do not leak internals | `route.ts`, `service.ts:136-161` | Shim RPC error "internal secret path /srv/node/db": not in the answer. 400 messages are fixed text | Normal answer | Verified |
| 28 | Stale price means no buy | `buyFloor.ts:27`, `network.ts:164` | FLOOR-1: 5,000 random cases, every price over 26 h gives null, with or without a market quote. 26 h + 1 s: refused | 26 h exactly: usable. Fresh price: floor | Verified |
| 29 | Floor never below the oracle rule | `buyFloor.ts:29-37` | FLOOR-1: 5,000 random cases, floor with market at or above floor without. Negative, zero, 61 s old or future market answers ignored | Fresh higher pool answer raises it | Verified |
| 30 | Only an exact, fresh, checked pool quote for the same amount can raise the floor | `client.ts:71-77` | RT-4c: aggregator estimate gives undefined. Existing test: wrong amount, old, unchecked refused | Exact fresh pool quote accepted | Verified (but see L-3 on "checked") |
| 31 | LI.FI and Relay rows labelled reference, never feed a buy | `service.ts:237,263`, `market-price.tsx:63`, `client.ts:71` | RT-5: a LI.FI row with an absurd amount and an HTML payload in `route`: the floor is identical with and without it | Existing test "reference rows: LI.FI and Relay with their fees, labelled". Live rows not seen: every server-path call got 429 (see I-6) | Verified (unit), live not observed |
| 32 | Reference sources stay within the keyless limit | `service.ts:198-205` | Existing test: second call inside the gap not sent | After the gap the row is filled (RT-5b) | Verified (see I-6) |
| 33 | No user data or wallet address to third parties (server) | `service.ts:128-142,213-262` | RT-6: every outbound URL and body captured. Only 4 hosts. Only addresses: USDC, AAPLc and `0x...dEaD` | Amount is sent (needed to quote) | Verified (see I-8 for the browser) |
| 34 | Security headers on mainnet | `lib/security-headers.ts:49-92` | curl on the mainnet build: `frame-ancestors 'none'`, `object-src 'none'`, `form-action 'self'`, X-Frame-Options DENY, nosniff, HSTS. No `unsafe-eval` | Seen on pages (`/invest` response). The config applies them to `/:path*` | Verified on pages (see I-3) |
| 35 | Kill switch: new risk refused, claim, repay and withdraw allowed | `lib/pilot.ts:110-125` | PILOT-1: borrow, deposit, createRun, createSchedule, earn, invest, plan switched on: refused | claim, repay, withdraw, removeCollateral, runSchedule, plan off: allowed. Unpaused borrow allowed | Verified |
| 36 | Borrow cap at most 50% of the liquidation line | `pilot.ts:117-118` | PILOT-2: 5001 refused, unreadable multicall refused | 5000 allowed | Verified |
| 37 | Stale price blocks new borrows; 100 USDC wallet cap | `pilot.ts:44-75` | PILOT-3: price 27 h old gives 0 room | Fresh price: room 100 USDC (the wallet cap) | Verified |
| 38 | Emergency rule always sends a floor | `app/(app)/pay/page.tsx:117-125` | Inside a React component, needs a wallet | Same | Not tested |
| 39 | Private pay refuses off Base Sepolia | `lib/confidential.ts:264` | Inside a hook, needs a wallet | Feature flag is false on mainnet (existing test) | Not tested |
| 40 | Research paywall off on mainnet | `/api/research/access` | Mainnet: `paywallEnabled: false` | Testnet is also false, so no contrast | Not tested |
| 41 | No XSS through quote or route data | `market-price.tsx`, `client.ts` | No `dangerouslySetInnerHTML` in the app. The `route` text from LI.FI and Relay is never rendered. RT-5 carries an HTML payload through without effect | Page not rendered in a browser | Not tested (render) |
| 42 | Request parameters cannot change the cached body | `service.ts:279`, `route.ts:17` | Server key is `symbol:amount` after strict parsing. Extra query parameters and a forged `Host` do not change the body | Normal key served | Verified |
| 43 | A client cannot plant a bad answer under someone else's key | `service.ts:146,279`, `route.ts:17` | A flood makes the victim's exact key store `busy`, served as a public 200 (M-1) | Without a flood the key stores a real quote | Failed (M-1) |
| 44 | No timing or cache side channel on amounts | `service.ts:279` | A repeat inside 12 s returns the same `quotedAt`, so anyone can tell that an exact amount was asked in the last 12 s (I-9). Latency was not measured | n/a | Not tested (observation only) |
| 45 | Quoter calls the pool with the adapter's exact arguments, and the file's pool is the adapter's pool | `web/lib/quote/PoolQuoter.sol:19-22`, `src/adapters/SlipstreamSwapAdapter.sol:57-65`, `script/DeployMainnet.s.sol:49` | Code reading only: same `zeroForOne`, same price limits (`MIN_SQRT_RATIO + 1` or `MAX_SQRT_RATIO - 1`), same `PartialFill` rule, same pool `0xF5FC...6BA6`. Nothing in the app ties `AAPLcPool` in the deployment file to the deployed adapter | n/a | Not tested (code reading) |
| 46 | "Every payday" not offered, mock-only reads skipped, issuer notice shown | `pay/page.tsx`, `usePortfolio.ts` | UI only | UI only | Not tested |

Counts: 46 controls. 33 Verified, 4 Failed (rows 19, 22, 23, 43), 9 Not tested (rows 6, 8, 38, 39, 40, 41, 44, 45, 46). Two Verified rows carry a part that was not tested: the browser path of row 5 and the live rows of row 31.

## 4. Findings

No finding lets anyone take money or make a buy fill worse than the oracle rule. The buy floor held in every test. The findings are about availability, honesty of labels and hardening.

| ID | Severity | Title |
|---|---|---|
| M-1 | Medium | One client can blank the market price for every visitor, and the failure is cached |
| L-1 | Low | No overall deadline on a quote: 34 s with one hanging RPC |
| L-2 | Low | The quote route is live before deployment, and its fallback has no rate gap |
| L-3 | Low | `oracle.checked` is true when the 3% rule was skipped |
| I-1 | Info | Same-pool aggregator parser does not check `amountIn` |
| I-2 | Info | Browser parser passes `oracle` and `others` through unchecked |
| I-3 | Info | Mainnet CSP still lists Sepolia, Fairblock and Sepolia Blockscout |
| I-4 | Info | `/api/gifts/research` and `/api/themes/mood` are not gated on mainnet |
| I-5 | Info | A testnet build reads `NEXT_PUBLIC_NETWORK` at runtime on the server |
| I-6 | Info | Reference rows: one global slot per instance, and limits seen in practice |
| I-7 | Info | Single-call send path relies on the wagmi chain snapshot |
| I-8 | Info | What third parties see |
| I-9 | Info | Shared cache shows whether an exact amount was asked recently |

### M-1. One client can blank the market price for every visitor (Medium)

- Where: `web/lib/quote/service.ts:120-126` (one global counter), `service.ts:146` (busy answer), `service.ts:279` (every answer is cached, failures too), `web/app/api/quote/route.ts:16-17` (failures are sent as HTTP 200 with `public, s-maxage=10, stale-while-revalidate=20`).
- Scenario: the cap of 60 fresh simulations a minute is shared by everyone. Each distinct amount is a fresh simulation. One client sends 60 distinct amounts a minute (one a second). Every real visitor whose amount is not already cached gets "Too many price requests right now". That answer is then cached for 12 s on the server under the visitor's own amount, and a CDN may keep it for 10 s plus 20 s of stale serving. The per-address limiter in `proxy.ts` is off without the account database, and when it is on it allows 120 reads a minute, which is above 60.
- Proof: HTTP on the shim build. 61 distinct amounts in 3 s (51 were fresh: the fault tests had already used 9 slots in that minute), then `GET /api/quote?asset=AAPLc&amount=100000000` answered `{"ok":false,"reason":"busy"}` with status 200 and `cache-control: public, max-age=0, s-maxage=10, stale-while-revalidate=20`. 11 s later, with no more flood, the same answer came back with the same `quotedAt`. Unit: RT-1 asks again at 61 s, after the minute window has emptied, and still gets `busy` from the cache. RT-1b: an RPC blip is also cached for the full 12 s.
- Impact: the market price row on the Payday page shows the busy message for everyone, and the floor falls back to the oracle rule only. No money is at risk. The control "the market price is available" fails.
- Fix:
  1. Do not cache failures in `TtlCache` (or cache them for 1 to 2 s), and send them with `Cache-Control: no-store`.
  2. Check the cap before the cache lookup only for a miss, and keep a small reserve, for example 10 a minute, for round amounts or for keys asked by more than one client.
  3. Add a per-address limit for `/api/quote` below the global cap, for example 20 fresh amounts a minute, that works without the database (an in-memory limiter keyed on `x-real-ip` on Vercel).
  4. Optionally snap amounts for the display quote to a grid, and only ask the exact amount when the person presses Claim.

### L-1. No overall deadline on a quote (Low)

- Where: `web/lib/quote/live.ts:14` (`timeout: 4_000, retryCount: 1` per RPC, fallback over 3 RPCs), `service.ts:51` (3.5 s per aggregator call, Kyber then ParaSwap, one after the other).
- Scenario: when the RPC hangs, a quote waits for every RPC timeout and retry, then for both aggregators. All callers for that key wait on the same flight.
- Proof: shim in hang mode, one RPC only. Three concurrent requests each took 34.1 s, then got an aggregator estimate. The shim saw 24 RPC calls for that one flight. With three hanging public RPCs the time would be longer.
- Impact: slow page and long-running serverless functions. No safety impact.
- Fix: wrap `compute` in one deadline (for example 6 s) with `AbortSignal.timeout`, set `retryCount: 0` for the quote client, and run the oracle read with its own short timeout. Return `unavailable` when the deadline passes.

### L-2. The quote route is live before deployment, and its fallback has no rate gap (Low)

- Where: `web/lib/quote/market.ts:39-51` reads `AAPLc`, `AAPLcPool` and `AAPLcFeed` from `web/lib/deployment.base.json`, which is the placeholder. It never checks `placeholder` or `deploymentProblem`. `service.ts:128-142`: Kyber and ParaSwap are called on every fresh request when the simulation fails.
- Scenario: any mainnet build, including one made today from the placeholder, serves real quotes. When the simulation fails, each fresh request makes up to two aggregator calls. With 60 fresh requests a minute that is up to 120 outside calls a minute per instance, made from the server's IP with the `x-client-id: stackday-quote` header.
- Proof: the mainnet build of the placeholder answered a real quote (`"source":"pool","out":"28350994"` for 100 USDC). RT-7b shows the allowlist comes from the placeholder file.
- Impact: the server can be used as a free quote proxy, and Kyber or ParaSwap could block the Stackday client id. No safety impact. The pilot doc says "mainnet builds only", which is true, but it does not say "before deployment".
- Fix: return `unavailable` while `deploymentProblem()` is not null, if quotes are not wanted before the deploy. Add a minimum gap (for example 2 s) between aggregator fallback calls, like the LI.FI gap.

### L-3. `oracle.checked` is true when the 3% rule was skipped (Low)

- Where: `web/lib/quote/market.ts:93-99` returns `status: "ok"` when the oracle is old or from the future. `market.ts:230` sets `checked: status === "ok"`. `web/lib/quote/client.ts:72` trusts `checked` before letting a quote raise the floor. The note at `service.ts:172` says "more than 26 hours old" even when the oracle is from the future.
- Scenario: on a weekend, or with a bad feed timestamp, the server skips the 3% rule but marks the answer "checked". The browser then accepts it for the floor. Only the separate price-age check in `buyFloor` stops it, using the browser's clock. In a clock-skew window (server sees 26 h 0 min 30 s, browser 60 s behind) an unchecked quote does raise the floor.
- Proof: shim, oracle 27 h old, pool 11% away: `"checked":true,"old":true`. Oracle 2 h in the future, pool 48% away: `"checked":true`. RT-3b and RT-3c.
- Impact: a raised floor only makes a buy skip and pay USDC. It can never fill worse. So no loss, but the flag is misleading, and a future change that trusts it alone would be unsafe.
- Fix: set `checked: status === "ok" && !oracleOld`. Use a separate note for a future timestamp. In `marketForFloor`, also require `!q.oracle.old`.

### I-1. Same-pool aggregator parser does not check `amountIn` (Info)

- Where: `market.ts:157-168`.
- Proof: RT-4b. An answer for 1 USDC is accepted as the price for 100 USDC.
- Impact: only the labelled estimate is affected. It never feeds a floor, and the 3% rule catches it while the oracle is fresh.
- Fix: require `routeSummary.amountIn` to equal the asked amount, and `tokenIn`/`tokenOut` to match.

### I-2. Browser parser passes `oracle` and `others` through unchecked (Info)

- Where: `web/lib/quote/client.ts:43-44`, rendered with `BigInt(...)` in `components/market-price.tsx:42,44,77-81`.
- Proof: RT-8. `oracle.price: "abc"` parses as ok, and `BigInt("abc")` throws.
- Impact: only reachable if the route's answer is tampered with. Then the Payday page would crash in render rather than show a wrong number.
- Fix: check `oracle.price`, `others[].price`, `out` and `feeUsdc` against `/^[0-9]+$/` in `parseQuoteResponse`, and drop rows that fail.

### I-3. Mainnet CSP lists testnet and Fairblock hosts (Info)

- Where: `web/lib/security-headers.ts:21,45,47,54`, `next.config.ts:22`.
- Proof: mainnet `connect-src` contains `https://sepolia.base.org`, `https://stabletrust-backend-api.fairblock.network` and `https://base-sepolia.blockscout.com`. CSP-1 test. `script-src` has `'unsafe-inline'` (a known choice for static pages).
- Impact: none today. It widens where an injected script could send data.
- Fix: build `connect-src` from `NETWORK` only, and add Fairblock and Sepolia Blockscout only when `FEATURES.privatePay` is on.

### I-4. Two read-only routes are not gated on mainnet (Info)

- Where: `app/api/gifts/research/route.ts`, `app/api/themes/mood/route.ts`.
- Proof: mainnet build, both answer 200.
- Impact: public data only. Gifts and Themes are off on mainnet.
- Fix: return 404 when `!FEATURES.gifts` or `!FEATURES.walletBuys`, for a clean surface.

### I-5. A testnet build reads `NEXT_PUBLIC_NETWORK` at runtime on the server (Info)

- Proof: the testnet build started with `NEXT_PUBLIC_NETWORK=base` served `/invest` with 200 (pages are testnet) but `/api/quote` gave a mainnet quote and `/api/chat` gave 404. The variable is only inlined when it is set at build time.
- Impact: a mixed state, but it fails safe: the server becomes stricter. The dangerous direction (mainnet build, variable missing at runtime) stays mainnet, as row 12 shows.
- Fix: set the variable for both build and runtime in Vercel, or read the network once into a generated constant at build time.

### I-6. Reference rows (Info)

- Where: `service.ts:198-205`.
- Proof: RT-5b. One client using a rounded amount nobody else uses takes the global LI.FI slot, and the next visitor's row says "limited" for up to 100 s. The gap is per server instance, so several serverless instances together can pass LI.FI's 75 per 2 hours. During this test LI.FI answered 429 "retry in 48 minutes" to this machine's IP on all 4 calls (my guess is that other sessions on the same IP used the quota; not verified). Relay answered 429 to all 3 calls made through the service's call path, and 200 to all 3 plain calls (curl, bare Node `fetch`, and Node `fetch` with `cache: "no-store"`), interleaved within minutes. The cause is unknown. If the service's path always gets 429 from Relay, the Relay row can never fill and its "over its free limit" label is wrong. Worth one check by the team from a clean IP.
- Fix: share the gap in the database or a KV store, or drop the row when it is limited.

### I-7. Single-call send path relies on the wagmi chain snapshot (Info)

- Where: `web/lib/useTx.ts:72` uses `useAccount().chainId`. Only the batch path re-reads the live chain (`useTx.ts:84`). The single-call path passes `chainId: CHAIN_ID` to `writeContractAsync`, which in wagmi v2 should refuse a mismatch.
- Not tested with a wallet.
- Fix: also call `walletClient.getChainId()` before each single call, as in the batch path.

### I-8. What third parties see (Info)

- Server: Kyber, ParaSwap, LI.FI and Relay see the USDC amount of a buy, which says something about a salary share, but no wallet address (RT-6). Kyber also sees the `stackday-quote` client id.
- Browser: chain reads go to mainnet.base.org, publicnode and drpc, and they include the wallet address in calls such as `balanceOf`. TradingView widgets load from TradingView. This is normal for a dapp, but it should be in the privacy note.
- `lib/confidential.ts:206` sends the wallet address to Sepolia Blockscout. That is testnet only, behind private pay.

### I-9. Shared cache shows whether an exact amount was asked recently (Info)

- Where: `service.ts:279`, `route.ts:17`.
- Proof: two requests for the same amount 10 s apart returned the same `quotedAt` (mainnet build, 100 USDC). A fresh amount returns a new `quotedAt`.
- Impact: an outsider can tell that someone asked for an exact amount (for example a salary share) in the last 12 s. No wallet is linked. Small.
- Fix: snap display amounts to a grid (see M-1), or round `quotedAt` to whole seconds and add a small random age.

## 5. Commands and results

Run from the `web/` folder of a separate audit worktree unless a scratch copy is named. The scratch copies were plain copies of `web/` with their own `npm ci`.

| Command | Result |
|---|---|
| `npm ci` | exit 0 |
| `npm test` (before) | 668 tests, 668 pass |
| `node --test lib/quote/redteam.test.ts` | 17 pass |
| `node --test lib/redteam-controls.test.ts` | 10 pass |
| `npm test` (after, includes the new files) | 695 tests, 695 pass, 0 fail |
| `NEXT_PUBLIC_NETWORK=basee npx next build` | exit 1, "NEXT_PUBLIC_NETWORK="basee" is not a known network" |
| `NEXT_PUBLIC_NETWORK=base NEXT_PUBLIC_RPC_URL=https://sepolia.base.org npx next build` | exit 1, "points at a Sepolia RPC" |
| `NEXT_PUBLIC_NETWORK=base NEXT_PUBLIC_PILOT_MAX_CAP_BPS=9000 npx next build` | exit 1, "must be 100 to 8500" |
| `npx next build` (testnet copy) | exit 0 |
| `NEXT_PUBLIC_NETWORK=base npx next build` (worktree) | exit 0 |
| `NEXT_PUBLIC_NETWORK=base NEXT_PUBLIC_RPC_URL=http://127.0.0.1:8545 npx next build` (shim copy) | exit 0 |
| `curl /invest /themes /gifts /demo` on mainnet :3101 | 404 each, also sub-paths and RSC |
| same on testnet :3102 | 200 each |
| `curl -X POST /api/chat`, `/api/keeper`, `/api/keeper/register`, `/api/gifts` on mainnet | 404 each |
| same on testnet | 503, 401, 503 (routes alive) |
| `curl "/api/quote?asset=AAPLc&amount=100000000"` mainnet | 200, pool quote $352.72, oracle $352.89, gap -4 bps, 15 h old |
| same on testnet | 404 "testnet" |
| 22 bad-input requests to `/api/quote` | 400 each |
| shim `reject_override` | 200, `aggregator_same_pool`, `exact:false`, labelled estimate |
| shim `rpc_error` | no internal text in the answer |
| shim fresh oracle $270, pool $300 | `far_from_oracle` 11.1% |
| shim oracle 27 h old, pool $300 | ok, `checked:true`, `old:true` |
| shim `partial` | `partial_fill` |
| shim `hang`, 3 concurrent | 34.1 s each, one shared flight |
| shim flood: 61 distinct amounts, then 100 USDC | `busy`, 200, public cache header; still `busy` 11 s later |
| mainnet build started with the variable unset (:3105) | gates unchanged (404) |
| testnet build started with `NEXT_PUBLIC_NETWORK=base` (:3104) | pages testnet, quote and chat routes mainnet (I-5) |
| `cast disassemble <POOL_QUOTER_CODE>` | only expected selectors, no state-changing opcodes |
| eth_call with the state override on publicnode and drpc | both return paid 100000000 and a negative received |
| `compare=1` (twice) | both reference rows "limited" (429 from LI.FI and Relay) |

Literal commands, Git Bash, from the folder named. Scratch copies are `web/` copied without `node_modules` and `.next`, then `npm ci`.

```bash
# tests (web/)
npm test
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test lib/quote/redteam.test.ts lib/redteam-controls.test.ts

# builds
NEXT_PUBLIC_NETWORK=basee npx next build                                              # exit 1
NEXT_PUBLIC_NETWORK=base NEXT_PUBLIC_RPC_URL=https://sepolia.base.org npx next build    # exit 1
NEXT_PUBLIC_NETWORK=base NEXT_PUBLIC_PILOT_MAX_CAP_BPS=9000 npx next build            # exit 1
NEXT_PUBLIC_NETWORK=base npx next build && NEXT_PUBLIC_NETWORK=base npx next start -p 3101   # worktree
npx next build && npx next start -p 3102                                              # testnet copy
node lib/quote/redteam-rpc-shim.mjs shim-log.jsonl                                    # shim on 127.0.0.1:8545
NEXT_PUBLIC_NETWORK=base NEXT_PUBLIC_RPC_URL=http://127.0.0.1:8545 npx next build     # shim copy
NEXT_PUBLIC_NETWORK=base npx next start -p 3103                                       # shim copy
NEXT_PUBLIC_NETWORK=base npx next start -p 3104                                       # testnet copy, runtime mismatch
env -u NEXT_PUBLIC_NETWORK npx next start -p 3105                                     # worktree, runtime mismatch

# probes
curl -s -o /dev/null -w '%{http_code}' http://localhost:3101/invest
curl -s -X POST -H 'content-type: application/json' -d '{}' http://localhost:3101/api/chat
curl -s "http://localhost:3101/api/quote?asset=AAPLc&amount=100000000"
curl -s "http://localhost:3101/api/quote?asset=AAPLc&amount=0x5f5e100"
curl -s "http://localhost:3101/api/quote?asset=AAPLc&amount=100000000&pool=0x0000000000000000000000000000000000000bad&code=0x6000&url=http://169.254.169.254/"

# shim modes, then one quote each with a fresh amount on :3103
curl -s "http://127.0.0.1:8545/__mode?m=reject_override"
curl -s "http://127.0.0.1:8545/__mode?m=local&market=300&oracle=270&age=600"      # far_from_oracle
curl -s "http://127.0.0.1:8545/__mode?m=local&market=300&oracle=270&age=97200"    # checked:true, old:true
curl -s "http://127.0.0.1:8545/__mode?m=hang"
curl -s "http://127.0.0.1:8545/__log?n=10"                                           # what the server sent

# flood (shim in local mode)
for i in $(seq 1 61); do curl -s "http://localhost:3103/api/quote?asset=AAPLc&amount=$((5000000+i))" >/dev/null; done
curl -s -D - "http://localhost:3103/api/quote?asset=AAPLc&amount=100000000"

# quoter bytecode
cast disassemble <POOL_QUOTER_CODE> | grep -oE "PUSH4 0x[0-9a-f]{8}" | sort | uniq -c
```

All servers and the shim were stopped at the end. The scratch copies are in the session scratchpad, not in the repository.

## 6. Not tested

- Anything that needs a wallet: the browser send path (rows 5 and 6), the emergency-rule floor (row 38), private pay refusal (row 39), "every payday" hidden, issuer notice and mock reads skipped (row 43).
- Rendering in a browser: nav links (row 8) and XSS in the rendered page (row 41).
- A byte-for-byte rebuild of `POOL_QUOTER_CODE` from `PoolQuoter.sol`. It needs solc 0.8.28, which is not installed here, and I chose not to download it. The opcode and selector check and the live results stand in for it.
- The live LI.FI and Relay rows, because both answered 429 during the test.
- Fallback across several RPCs under faults: the shim build had one RPC only.
- Security headers on API responses: the curl output for `/api/quote` was filtered, so they were seen on pages only.
- Vercel's real CDN behaviour for the `s-maxage` header, the Vercel function time limit, and several serverless instances.
- The DB-backed rate limiter in `proxy.ts` (no database configured, on purpose).
- The research paywall contrast (row 40), because it is off on both networks.
- Contracts and on-chain behaviour (doc 15 covers them).

## Re-audit of cf8b5ca

Date: December 9, 2026, later the same day. Same rules as above. This is still an AI red-team audit, not an independent human audit.

### Scope and method

- Branch `origin/gg/live-rates` at `f8d8ce0`. The code change is `cf8b5ca`, "Quote route hardening from the red-team audit". `f8d8ce0` only adds audit documents.
- My original untracked test files were copied to the session scratchpad first. Then I compared them with the versions now committed on the branch.
- New test file, untracked, in the worktree: `web/lib/quote/redteam-reaudit.test.ts` (8 tests).
- Two mainnet builds, checked over HTTP:
  - the committed placeholder file, with the real RPCs (port 3201);
  - a temporary local copy of `web/lib/deployment.base.json`, with `placeholder` removed and dummy `payroll` and `vaultFactory` addresses, and the RPC pointed at the local shim (ports 3202 and 3203). The file was restored with `git checkout -- lib/deployment.base.json` straight after the build. `git status` is clean apart from the new test file.
- Port 3202 ran with `VERCEL` unset, so all visitors are one client called "local". Port 3203 ran with `VERCEL=1`, so `x-real-ip` is trusted. Locally that header can be forged, because there is no Vercel edge to overwrite it. That made it possible to play several client identities.
- Public traffic: no LI.FI calls and no Relay calls. One Kyber round (fallback test). No public RPC calls during the flood tests, because the shim answered locally.
- `npm test`: 717 tests, 717 pass. That is the 709 on the branch plus my 8.

### Were my original assertions changed legitimately?

| Test | What changed | Verdict |
|---|---|---|
| RT-1 | Before, it asserted that a victim gets `busy`, cached. Now the flood comes from 6 client identities (one client is limited to 20 a minute), and the victim gets the last good quote, labelled `stale`, which is not cached | Legitimate for the display path. It no longer says anything about the claim's exact request, which is the new weak point (R-M1 below, covered by my RA-1) |
| RT-1b | Before: failure cached 12 s. Now: next request reads again | Legitimate, matches the fix |
| RT-3b, RT-3c | `checked` is now false for an old or future oracle. RT-3c now also refuses `checked: true` together with `old: true`, and the skew case keeps the oracle-only floor | Legitimate and stronger |
| RT-4, RT-4b | The parser takes the expected amount and tokens. The fixture now carries `tokenIn` and `tokenOut`. The wrong-amount answer is now refused, and a right one accepted | Legitimate |
| RT-5 | Only how the "no rows" copy is built | Same meaning |
| RT-7b | The allowlist assertion is kept. Added: the placeholder is a deployment problem, and a real file passes | Legitimate. The route gate was also confirmed over HTTP (503 `not_deployed`) |
| RT-8 | Before, it proved the bad string reached `BigInt`. Now it asserts bad oracle blocks are refused and bad rows dropped | Legitimate and stronger |
| CSP-1 | Now asserts no Sepolia or Fairblock hosts, but passes `testnetHosts: false` by hand | Legitimate. The unit test alone does not prove `next.config.ts` passes the flag. The HTTP check below does |
| RT-2, RT-3, RT-4c, RT-6, RT-7, NET-*, FLOOR-*, PILOT-* | Unchanged | n/a |

No assertion was weakened to hide a problem. One test, RT-1, moved its target from "a flood blanks the price" to "a flood gives a stale price", which is fair for the display. The claim path needed a new test, and none was added.

### Matrix deltas

| # | Control | Before | Now | Evidence |
|---|---|---|---|---|
| 19 | `oracle.checked` means the 3% rule ran | Failed | Verified | RT-3b (old and future: false; fresh and close: true), RT-3c, `market.ts` and `client.ts` (`!q.oracle.old`) |
| 22 | One client cannot blank the displayed price | Failed | Verified (display) | HTTP :3202: after 21 snapped requests the victim's display gets 200, `no-store`, `"stale":true`, a real `quotedAt` and a note. RT-1, RA-3 |
| 23 | Bounded time per request | Failed | Verified | Shim hang: exact and snapped requests all answer 503 at 6.01 s. Normal: under 0.1 s |
| 43 | A client cannot plant a bad answer under another key | Failed | Verified | Busy is 429 and unavailable is 503, both `no-store`. Stale and exact answers are `no-store` and not stored. Only fresh snapped quotes get `s-maxage=10`. RT-1b |
| L-2 | No quotes before deployment; fallback rate | Finding | Verified | Placeholder build: `/api/quote` gives 503 `not_deployed`, `no-store`. Shim rejecting overrides: 3 requests inside 2 s gave 1 aggregator answer and then 2 × 503 |
| I-1, I-2 | Strict aggregator and browser parsers | Findings | Verified | RT-4b, RT-8 |
| I-3 | Mainnet CSP | Finding | Verified | Placeholder build `connect-src`: only self, TradingView, the three Base RPCs and base.blockscout.com |
| I-4 | Two read-only routes on mainnet | Finding | Verified | `/api/gifts/research` 404, `/api/themes/mood` 404 |
| 34 | Security headers on API responses | Not observed | Verified | `/api/quote` response carries CSP, X-Frame-Options DENY and HSTS |
| I-9 | Amount timing side channel | Info | Narrowed, not closed | Snapped display hides typed amounts. The exact path still answers from a 12 s cache with the first `quotedAt`, and a probe on a hit costs no slot (RA-5) |
| new 47 | Snapped cache key | n/a | Verified | 123.456789 USDC is quoted as `usdcIn: 123400000`. The exact request uses its own key (`:x`) and answers `usdcIn: 123456789` |
| new 48 | Stale stand-in is labelled, never cached, never sets a floor | n/a | Verified, with I-10 | RA-3. HTTP: `"stale":true`, `no-store`. `marketForFloor` refuses it |
| new 49 | Forged IP headers give no extra budget | n/a | Verified when `VERCEL` is unset | :3202: forged `x-real-ip` and `x-forwarded-for` all counted as "local". The 6th exact request got 429 whatever the headers. On real Vercel, `x-real-ip` comes from the edge (Vercel docs). That was not tested here |
| new 50 | The claim's exact quote cannot be denied by others | n/a | Failed | R-M1 |
| new 51 | The claim's exact quote arrives within the browser's wait | n/a | Failed | R-L1 |

Updated counts: 51 rows. 40 Verified, 2 Failed (rows 50 and 51), 9 Not tested (rows 6, 8, 38, 39, 40, 41, 44, 45, 46, unchanged).

### R-M1. Anyone with 3 client identities can switch off the live-quote floor for every claim (Medium)

- Where:
  - `web/lib/quote/service.ts`, `takeSlot`: the exact request needs both a per-client slot (6 a minute) and a slot from the global 60-a-minute limiter, which snapped requests share.
  - `staleOrBusy(asset, !exact)`: an exact request never gets a stand-in.
  - `web/app/(app)/pay/page.tsx:116-120`: any failure leaves the floor on the oracle rule, silently.
- Scenario:
  1. The global cap is 60 fresh simulations a minute, per server instance. Snapped requests use it too.
  2. Each client may take 20 snapped slots a minute, so 3 identities × 20 distinct snapped amounts fill it.
  3. From then on, every claim's `exact=1` request answers 429, the browser gets no exact quote, and the buy is sent with the oracle floor only (oracle price less 1%, and the oracle may be up to 26 h old). A sandwich bot that watches for claims gets back the gap the live quote was meant to close.
  4. With `VERCEL` unset (self-hosting, or a misconfigured deployment), every visitor is the single client "local". Then one client with 6 exact requests a minute denies every claim.
- Proof:
  - HTTP :3203 (`VERCEL=1`, forged `x-real-ip` used as identities).
  - Positive control: 2 identities sent 20 snapped and 6 exact requests each (52 fresh), and the victim's exact request still answered 200.
  - Attack: a 3rd identity sent 7 more snapped requests. The victim's exact request, from yet another IP, then answered 429 at t+1, 11, 21, 31 and 41 s, and 200 at t+51 s.
  - HTTP :3202 (`VERCEL` unset): one client sent 6 exact requests, and the victim's exact request answered 429 `busy` with `Retry-After: 5`.
  - Unit: RA-1 (60 requests from 3 identities: victim refused, open again at +60 s), RA-1b (about 1 request a second keeps it shut for minutes), RA-1c (2 identities are not enough), RA-2 (shared "local" identity).
- Cost to the attacker: 3 IP addresses and 60 requests per minute per server instance. A burst closes the window for about 60 s after its first request. Keeping it shut costs about 1 request a second per instance. On Vercel, several instances each need their own flood. That raises the cost but adds no protection, because the attacker does not need every instance, only the one serving the victim.
- Impact: no theft through the app by itself. It removes a safety layer at a chosen moment, before a sandwich. The oracle floor (price less 1%) still holds.
- Fix (pick one or more):
  1. Fail closed for the claim: on mainnet, when no fresh exact checked pool quote arrives, skip the buy (send the impossible floor, so the share is paid in USDC), or show a notice and let the person retry. This needs no server change and closes R-M1 and R-L1. It is a product decision.
  2. Give exact requests their own budget, which snapped requests can never use up. Tie each exact request to a real pending claim: the connected wallet and amount, checked against Payroll's claims on chain. Then random exact amounts cannot drain it.
  3. The on-chain floor (#117, #118) is the real fix. The app quote only protects buys made through this site.

### R-L1. The browser gives up at 3.5 s, the server at 6 s (Low)

- Where: `web/lib/useMarketQuote.ts`, `fetchExactQuote` (`AbortSignal.timeout(3_500)`). `market.ts` `DEADLINE_MS = 6_000`. `live.ts` RPC timeout 2.5 s, plus an aggregator fallback of up to 3.5 s.
- Proof: shim hang, every request answered at 6.01 s. Any server answer between 3.5 s and 6 s is thrown away by the browser, and the floor silently stays on the oracle rule. A slow public RPC alone, without any attacker, switches the live floor off.
- Fix: a server deadline under the browser's wait (for example 3 s with a 2 s RPC timeout), and the fail-closed choice from R-M1.

### I-10. The stale stand-in is for another amount and is not shown as stale (Info)

- Where: `service.ts` `staleOrBusy` uses the last good quote for the asset, whatever its amount. `components/market-price.tsx` was not changed and does not show `stale` or `notes`. The pay page's "≈ X at the market price" uses any `ok && exact` answer, stale or not.
- Proof: HTTP :3202. A request for 300 USDC got `"usdcIn":"2190000"`, `"stale":true`, and an attacker-chosen amount (RA-3 uses a 10,000 USDC quote with its larger price impact). Only the age ("25 s ago") hints that it is old.
- Impact: display only. It never sets a floor.
- Fix: show "last price, N s ago" when `stale`. Keep a last good quote per snapped amount bucket, or do not apply a stand-in's price to another amount.

### Is "the live quote narrows the stale-price sandwich gap" fair?

Partly. Measured limits:

1. **When the quote arrives**, it lowers the room a sandwich has from about the oracle gap plus 1% to 0.5%. RA-4: with the pool 2.9% cheaper than a 15 h old oracle, the room went from 3.9% to 0.5%.
2. **It only works inside the 3% rule.** If the pool is more than 3% away from a fresh oracle, the quote is rejected and the floor is oracle-only. So the protection stops exactly when the gap is largest: RA-4 at 5% gave a room of about 6%.
3. **It does nothing on a weekend.** The PR's weekend example (2.71% on the fork) is a case where the oracle is over 26 h old. The app already skips the buy there, and the live quote is "unchecked" and never used. The live quote does not touch that case.
4. **Anyone can switch it off on demand** (R-M1, 3 IPs), and a slow RPC switches it off too (R-L1). In both cases this happens silently.
5. **It only covers buys made through this site**, not direct contract callers.

Honest wording for the PR:

> "For buys made through the app, the claim asks the pool for the exact amount first. If that answer comes back in time and is within 3% of a fresh oracle, the buy floor rises to the pool price less 0.5%. Otherwise the floor stays at the oracle price less 1%. This is a best-effort layer: it can be switched off by a rate-limit flood or a slow RPC, it does not apply when the oracle is over 26 hours old (those buys are skipped anyway), and it does not protect direct contract calls. The real fix is the on-chain price guard (#117, #118)."

### Re-audit commands and results

```bash
git fetch -q origin && git checkout --detach origin/gg/live-rates          # f8d8ce0
npm test                                                                   # 709 pass (branch), 717 with redteam-reaudit.test.ts
node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test lib/quote/redteam-reaudit.test.ts   # 8 pass
NEXT_PUBLIC_NETWORK=base npx next build && NEXT_PUBLIC_NETWORK=base npx next start -p 3201   # placeholder
curl -s -D - "http://localhost:3201/api/quote?asset=AAPLc&amount=100000000&exact=1"           # 503 not_deployed, no-store
# temporary edit of lib/deployment.base.json (placeholder removed), then:
NEXT_PUBLIC_NETWORK=base NEXT_PUBLIC_RPC_URL=http://127.0.0.1:8545 npx next build
git checkout -- lib/deployment.base.json
env -u VERCEL NEXT_PUBLIC_NETWORK=base npx next start -p 3202
VERCEL=1 NEXT_PUBLIC_NETWORK=base npx next start -p 3203
# 3 identities (3203)
for ip in 10.0.0.1 10.0.0.2 10.0.0.3; do for i in $(seq 1 20); do curl -s -o /dev/null -H "x-real-ip: $ip" "http://localhost:3203/api/quote?asset=AAPLc&amount=$((3000000+RANDOM*100))"; done; done
curl -s -o /dev/null -w '%{http_code}' -H "x-real-ip: 8.8.8.8" "http://localhost:3203/api/quote?asset=AAPLc&amount=123456789&exact=1"   # 429
```

| Check | Result |
|---|---|
| Placeholder build `/api/quote` | 503 `not_deployed`, `no-store` |
| Placeholder build CSP `connect-src` | no Sepolia, Fairblock or Sepolia Blockscout |
| `/api/gifts/research`, `/api/themes/mood` on mainnet | 404, 404 |
| Snapped quote, 123.456789 USDC | 200, `usdcIn 123400000`, `s-maxage=10` |
| Exact quote, same amount | 200, `usdcIn 123456789`, `no-store` |
| :3202, 6 exact requests with forged IPs | 5 × 200 (one slot already used), then 429. The victim with another forged IP: 429 |
| :3202, 21 snapped requests, then a 300 USDC display request | 200, `no-store`, `stale: true`, quote for 2.19 USDC |
| :3203, 2 identities, 52 fresh, then victim exact | 200 |
| :3203, 3rd identity (+7), then victim exact every 10 s | 429 at 1, 11, 21, 31, 41 s; 200 at 51 s |
| Shim hang, exact and snapped | 503 at 6.01 s each |
| Shim rejects overrides, 3 requests inside 2 s | 1 aggregator answer, 2 × 503 |

### Not tested in the re-audit

- Real Vercel: whether the edge always overwrites a client's `x-real-ip` (Vercel's documentation says it does), and how requests spread over instances.
- The pay page in a browser with a wallet: the silent fallback was read in code (`pay/page.tsx:116-120`), not clicked.
- An actual sandwich on a fork against an app-built claim. The size of the room comes from the floor maths in RA-4, not from an executed attack.

### Status after the re-audit fixes

- R-M1: exact-amount requests (the claim button) now have their own budget: 6 a minute per client and a separate global ceiling of 120 a minute, per server instance. Display traffic uses a different budget (20 a minute per client, 60 for everyone) and can never cause a 429 on an exact request. To exhaust the exact budget an attacker now needs about 20 client identities per minute per server instance (120 divided by 6), and must keep sending to keep it shut. When every visitor shares one identity (no trusted address header: self-hosting, or `VERCEL` unset), 6 exact requests still deny everyone's exact quote; this is a known limit of that setup. All counters are in each instance's memory, not shared across serverless instances.
- R-L1: the server's deadline for an exact request is 3 s, the browser waits 4 s, and an exact request no longer spends time on the aggregator fallback. Display requests keep a 6 s deadline.
- I-10: the page labels a stale stand-in ("last price, for a different amount, N s ago") and says "at the last market price" for the estimate. A stale answer never sets a floor.
- The test `redteam-reaudit.test.ts` is in the branch. RA-1 and RA-1b encoded the vulnerable behaviour and were inverted to assert the fix. RA-6 to RA-10 are new.
- Not changed, by decision: when no exact quote arrives, the floor stays on the oracle rule (it does not skip the buy). That is an open product question for the founder, see the README of this folder.
