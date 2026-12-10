# Red-team audit: mainnet buys through aggregators and CoW Protocol (web only)

This is an AI red-team audit done by Claude. It is not an independent human audit. Treat it as a strong first pass, not as a sign-off.

Date: December 10, 2026.

## 1. Scope

- Worktree `wt-aggregation`, branch `gg/aggregation`, commit `e950b4b` ("Mainnet buys through aggregators and CoW Protocol (web only)"), plus what was an uncommitted change in `web/lib/cow/plan.ts` when the audit started (the CoW minimum re-exports `MIN_RECURRING_USDC` from `web/lib/actions.ts`). During the audit that change was committed as `a5ff2b3` together with docs only; the web code audited is identical.
- Diff under test: `git diff origin/gg/live-rates..HEAD -- web` (48 files) including that change.
- In scope:
  - One-time buys: `web/lib/routes/**`, `web/app/api/routes/**`, `web/components/route-picker.tsx`.
  - Recurring buys: `web/lib/cow/**`, `web/app/api/cow/**`, `web/components/cow-recurring.tsx`.
  - Wiring: `web/lib/network.ts` (feature flags), `web/app/(app)/invest/page.tsx`, the 5 USDC minimum (`web/lib/actions.ts`, `web/lib/chat/buildCalls.ts`, Themes page).
  - Unchanged code these paths lean on: `web/lib/security-headers.ts` (mainnet CSP), `web/lib/pilot.ts`, `web/lib/useTx.ts`, `web/lib/quote/service.ts` (limiter and cache), and the deployed CoW contracts (ComposableCoW, TWAP handler, ComposableCowPoller, CoW Shed).
- Out of scope: Solidity in `src/` (no contract change in this branch), the account database routes, the research bot.
- I read the code without trusting its comments. Claims were taken from the UI text, code comments and `docs/MAINNET-PILOT.md`.

## 2. Method

1. Read every file in the diff, plus `pilot.ts`, `useTx.ts`, the limiter and cache, `next.config.ts`, `security-headers.ts` and the verified source of the ComposableCowPoller on Base (Sourcify).
2. Wrote two new test files, each test pairing an attack with normal use:
   - `web/lib/routes/redteam-agg.test.ts` (26 tests).
   - `web/lib/cow/redteam-agg.test.ts` (21 tests).
   Tests named "FINDING" pin today's weak behaviour, so a fix shows up as a failing test that should then be flipped.
3. On-chain tests on an anvil fork of Base mainnet (anvil 1.10.1, `--auto-impersonate`, block about 68,274,000). Nothing was sent to a real network. Throwaway scripts (not in the repo):
   - `cow-fork.ts`: full CoW recurring flow with the repo's own encoders (approve, shed setup through the factory, time travel to buy windows, stranger calls to `pollFunds`, cancel, Stop all, a second plan, registration attacks). 22 checks.
   - `shed-recover.ts`: the owner can move USDC back out of the shed.
   - `routes-fork.ts`: a real LI.FI route (one public GET to `/v1/quote` with made-up addresses), checked with the repo's `validateBuiltTx` and simulated with the repo's `simulateRoute` against the fork, plus tampered copies. 11 checks.
4. Three public GETs to confirm the router allowlist against live answers (LI.FI quote, KyberSwap routes, Velora prices). No POST to any aggregator and nothing uploaded to CoW.
5. Checked that `eth_simulateV1` is answered by all three mainnet RPCs in `network.ts` (mainnet.base.org, publicnode, drpc): it is.
6. Final `npm test` (run last, at HEAD `a5ff2b3` plus the two new test files): 832 tests, all pass.

## 3. Summary

- 34 controls checked: 22 Verified, 8 Failed (fully or in part), 4 Not tested.
- Findings: 0 Critical, 0 High, 3 Medium, 6 Low, 8 Info.
- No path was found where a third party can take a person's USDC or stock. Each Medium finding is either an aggregator being trusted more than it should be, or money stuck or spent outside what the screen promises.

## 4. Controls

Status: Verified (attack refused and normal use works, both tested), Failed (the attack worked), Not tested (no runnable attack and control test). "Unit" means a test in the two new files. "Fork" means the anvil scripts above.

| Id | Control | Where | Attack test and result | Control test and result | Status |
|---|---|---|---|---|---|
| R-1 | Router and spender allowlist (case, near-miss address, other provider's router, spender equal to router) | `lib/routes/core.ts:51`, `:546-547` | Unit R-1: a near-miss address, a Kyber router on a LI.FI route, a spender unlike `to` are all refused. Fork: LI.FI route re-pointed at a Kyber router refused | Unit R-1: real routes pass in any letter case. Live GETs: LI.FI `to` 0x1231...EaE, Kyber router 0x6131...b5, Velora contract and proxy 0x6a00...068 all match `ROUTERS` | Verified |
| R-2 | Exact approval, no ETH, Base only | `core.ts:545-551`, `simulate.ts:10` | Unit R-2: a route asking for twice the amount is refused; existing core tests refuse value 1, 0x01 and chain 1 | Unit R-2: approve is to the router for exactly `amountIn`, swap value 0 | Verified |
| R-3 | Receiver (vault) and floor written in the calldata | `core.ts:552`, `:560` | Unit R-3 and fork: receiver swapped to a stranger with the vault bytes appended passes `validateBuiltTx`; a floor word placed off a 32-byte boundary passes | Unit R-3: calldata without the vault or the floor is refused | Failed (L-1) |
| R-4 | Simulation fails closed | `core.ts:586-601`, `simulate.ts:13-33` | Unit R-4: null, short, missing value, failed approve, falling vault balance, too much spent, too little received, zero minimum all refuse. Fork: the tampered route above is refused by the simulation; the real route on mainnet.base.org from an empty wallet is refused | Fork: the real LI.FI route simulates ok (2,854,589 received against a 2,842,986 minimum) | Verified |
| R-5 | Stale quote handling | `core.ts:565`, `route-picker.tsx:160-207` | Unit R-5: a build 30.001 s old or dated 10 s ahead is stale | Unit R-5: 29.999 s and 4 s of skew are fresh. Code: the two-step path rebuilds after a slow approval and refuses a lower minimum | Verified |
| R-6 | Build checked against the listed quote or the oracle | `service.ts:307-310`, `core.ts:542-562`, `route-picker.tsx:118-125` | Unit R-6: a KyberSwap build at 5% of the listed estimate, with matching floor and the vault in the calldata, is accepted | Unit R-6: the honest build is within 1% of the list | Failed (M-1) |
| R-7 | Server: the vault must be the account's own (VaultFactory), sender and receiver set by the server | `service.ts:252-265`, `live.ts:43-47` | Unit R-7: another vault and an unreadable factory are refused with no provider call; `toAddress` and `fromAddress` planted in the LI.FI payload are overwritten | Unit R-7: the account's own vault builds | Verified |
| R-8 | Input validation, no open proxy or SSRF | `core.ts:133-178`, `service.ts:165-306`, `app/api/routes/build/route.ts:16-17` | Unit R-8: odd amounts (1e8, -1, hex, decimals, newline), odd assets, vault equal to wallet, USDC or token, unknown provider, path-like tool, 130 kB payload all refused | Unit R-8: every outside call goes to one of three fixed hosts; the list sends no address; a build calls only the provider picked | Verified |
| R-9 | Echoed payloads: same-chain swap only, Velora proxy allowlisted | `core.ts:250-262`, `:330-342` | Unit R-9: a step to chain 1, an included bridge step, a foreign Velora transfer proxy, version 5 are refused | Unit R-9: the recorded step and route pass | Verified |
| R-10 | No caching of failures | `service.ts:320-324`, `quote/service.ts:111-121` | Unit R-10: a list where every source fails is asked again next time | Unit R-10: a good list is served from cache | Verified |
| R-11 | Shared LI.FI keyless budget | `service.ts:105`, `:167`, `:261` | Unit R-10 FINDING: one client varying the amount spends the 30-call list budget in 3 minutes; the next visitor sees LI.FI "limited". The build budget (36) works the same way by reading; not run | Same test: KyberSwap and Velora still answer | Failed (L-3) |
| R-12 | Error leakage | `service.ts:82-94`, `:307-309` | Unit R-11: a provider 500 with paths and keys in its body, and a thrown fetch error, come back as short fixed text | Unit R-11: a refused build names only the failed check | Verified |
| R-13 | Personal data to third parties | `service.ts:165-214`, `:258-306`, `lib/cow/server.ts:86-95` | Unit R-8: the wallet address is in no list call, and in a build only for the one provider picked | Unit R-8 and C-7: CoW's indexer receives the wallet address it needs to list the plans, nothing else | Verified |
| R-14 | Wallet switch during review | `route-picker.tsx:65`, `:157`, `:173-176` | Code trace only: a review built for wallet A is still signable after the wallet switches to B (see L-2) | None (component, no runtime test) | Not tested (finding L-2 from code) |
| R-15 | Per-client limits; the client address comes only from the host's own header | `service.ts:156-161`, `lib/server/rate-limit.ts:43-50` | Unit R-13: spoofed X-Forwarded-For, Forwarded and X-Client-IP do not change the client on Vercel (only x-real-ip counts); a 7th build in a minute answers busy | Unit R-13: another client still builds while the first is limited | Verified |
| C-1 | App data: only Stackday's own document is uploaded | `lib/cow/appData.ts:76-102` | Unit C-1: extra pre-hook, post-hook, other target, partner fee, other appCode, other hook function, whitespace, key order, non-string, oversize all refused | Unit C-1: our document is accepted, hash is keccak256 of the exact string | Verified |
| C-2 | Upload confirmed by read-back; hash from the server; failures not cached | `lib/cow/server.ts:123-142`, `lib/cow/client.ts:20-31` | Unit C-2: upstream readback of another valid document refused and retried; a visitor `hash` is ignored; the browser refuses a proxy answer with another hash or another document. Unit C-9: a lookup that does not hash to the key is refused | Unit C-2 and C-9: a stored document confirms in the browser; a good lookup returns it | Verified |
| C-3 | What the wallet signs: receiver = vault, the order's appData = this document, schedule = this wallet and shed | `lib/cow/prepare.ts:23-48`, `encode.ts` | Unit C-3: a changed receiver changes the order hash; a zero receiver is refused. Fork: the live part order's receiver is the vault, sell amount 5 USDC | Unit C-3: register call names wallet as funder, shed as owner, same static input; no call may fail or delegatecall. Fork: setup tx succeeds, order authorised | Verified |
| C-4 | Nobody else can register a schedule on the wallet or drive its shed | poller `registerFromShed`, `register`; shed `trustedExecuteHooks` | Fork: stranger `registerFromShed` and `register` with funder = wallet revert (UnauthorizedShed, OnlyFunder); stranger `trustedExecuteHooks` on the wallet's shed reverts | Fork: the wallet's own setup and cancel through its shed succeed | Verified |
| C-5 | USDC stays in the wallet until each buy | `components/cow-recurring.tsx:219`, poller `pollFunds` | Fork: a stranger's `pollFunds` inside a window moved 5 USDC from the wallet to the shed with no trade; two unfilled windows left 10 USDC in the shed; after cancel it stays there | Fork: `pollFunds` before t0 and after the 4 h window reverts; a second call in the same window moves nothing; the owner can move shed USDC back (`shed-recover.ts`) | Failed (M-2) |
| C-6 | Poller approval is bounded and correct across several plans | `lib/cow/plan.ts:185-187`, `encode.ts:167-170`, `cow-recurring.tsx:163-169` | Unit C-4: unlimited, half-max and zero approvals are refused by the encoder. Fork: cancel leaves the unused allowance (10 USDC) in place | Unit C-4: exact total alone, current plus total otherwise. Fork: allowance after setup = plan total | Failed in part (L-6) |
| C-7 | Cancel stops the plan | `encode.ts:148-157`, `cow-recurring.tsx:184-195` | Fork: `remove` of an unknown hash succeeds silently; a cancel carrying an order uid the shed does not own reverts as a whole | Fork: cancel makes `singleOrders` false and `pollFunds` revert OrderNotLive | Failed in part (L-5) |
| C-8 | Stop all stops every plan | `encode.ts:159-165`, `cow-recurring.tsx:197-200` | Fork: after Stop all, a new plan's approval let the "stopped" plan pull 5 USDC. Unit C-5: the stopped plan still reads as Running, so the next plan takes the "others active" branch | Fork: right after Stop all, `pollFunds` reverts (allowance exceeded) | Failed (M-3) |
| C-9 | Only the wallet's own plans are listed and cancellable | `lib/cow/orders.ts:168-172` | Unit C-5: plans of another shed, a Safe's own TWAP, another resolved owner are dropped | Unit C-5: the wallet's own shed plan is listed | Verified |
| C-10 | Smart-wallet detection | `lib/cow/wallet.ts:19-24` | Unit C-6: Safe proxy code, Coinbase Smart Wallet proxy code, other code refused | Unit C-6: no code and 7702 delegation (0xef0100...) allowed | Verified |
| C-11 | CoW proxy input validation and fixed queries | `lib/cow/server.ts:86-117` | Unit C-7: bad owner, injection-like event ids, bad hashes answer 400 with no upstream call | Unit C-7: a valid owner queries only CoW's indexer | Verified |
| G-1 | Feature gating in the shared library: testnet off, undeployed mainnet blocks every send | `network.ts:92-93`, `:153-160`, `:191-196` | Unit R-12: testnet has both flags off; the mainnet placeholder gives a deployment problem, which `sendBlocked` returns before any prompt | Existing network tests: a real mainnet file on Base passes | Verified |
| G-1b | Gating where it is used: `/api/routes` `closedReason`, the route picker and CoW card buttons | `app/api/routes/shared.ts:10-16`, `route-picker.tsx:153-156`, `cow-recurring.tsx:133-134` | Read only: each calls `closedReason` or `sendBlocked` before any outside call or prompt | None run (route handlers use the @ alias and need a server; components need a browser) | Not tested |
| G-2 | CoW proxy closed on an undeployed mainnet | `app/api/cow/reply.ts:6` | Code only: no `deploymentProblem()` check (see L-4) | None (needs a mainnet server build) | Not tested (finding L-4 from code) |
| G-3 | Mainnet CSP; the browser calls only our own API and the RPCs | `lib/security-headers.ts:54-80`, `next.config.ts:18-25` | Unit R-12: mainnet `connect-src` has no LI.FI, KyberSwap, Velora, CoW or Sepolia host. Grep: no absolute-URL `fetch` in client components | Unit R-12: `'self'` and the three Base RPCs are allowed | Verified |
| G-4 | Pilot pause in the shared send check | `lib/pilot.ts:84`, `:110-122` | Unit C-10: `pilotRefusal` does not recognise the CoW setup calls (see I-5) | Unit C-10: Stop all and Cancel pass while paused; a SipRouter `invest` is refused | Verified (I-5) |
| G-4b | Pilot pause in the two buy buttons | `route-picker.tsx:156`, `cow-recurring.tsx:133`, `:284-285` | Read only: both refuse while `NETWORK.pilot.paused` before anything is built, uploaded or signed | None run (components) | Not tested |
| G-5 | 5 USDC minimum on every recurring path | `actions.ts:23`, `cow/plan.ts:10-11,148`, `chat/buildCalls.ts:318`, `themes/page.tsx:493,664`, `invest/page.tsx:291-302` | Unit C-8: 4.99 USDC refused for CoW and in the chat card. Themes and the testnet SipRouter plan are button-gated (read only) | Unit C-8: one constant, 5 USDC accepted on both | Verified |
| G-6 | UI honesty: plain claims, no em dashes, mocks labelled | `cow-recurring.tsx`, `route-picker.tsx`, `invest/page.tsx`, `asset-select.tsx`, `price-chart.tsx`, `docs/MAINNET-PILOT.md` | Grep: no em or en dash added. Claims checked against the fork: "Your USDC stays in your wallet until each buy", "All CoW buys stopped. CoW Protocol can no longer take USDC", "You approve exactly ..., never more" do not always hold | Mock earn card hidden on mainnet, subtitle drops "Test token" on mainnet, "Stackday fee: None" is true (read only) | Failed in part (M-2, M-3, L-6) |

## 5. Findings

### M-1 (Medium) A built route is never compared with the listed quote or the oracle, and the simulation watches only two tokens

- Where: `web/lib/routes/service.ts:307-310`, `web/lib/routes/core.ts:542-562` (`validateBuiltTx`), `web/components/route-picker.tsx:118-125`.
- What: every number the safety checks use at build time comes from the same provider answer: `out`, `minOut` and the calldata floor (for Velora, even `out` comes from the browser-echoed `priceRoute`). `validateBuiltTx` checks that the minimum is within 1% of the build's own `out`, and the simulation checks that the vault gets that minimum. Nothing compares the build with the route the person picked from the list, or with the Chainlink price. The existing `/api/quote` refuses a quote more than 3% from the oracle; this path has no such rule.
- Failure scenario: an aggregator API is compromised or misbehaves (this has happened to aggregator front ends and APIs before). For a 1,000 USDC buy it answers the build with an `amountOut` of 5% of the real value and calldata that delivers that 5% to the vault and routes the rest elsewhere (for example a fee or surplus recipient inside the LI.FI Diamond's generic swap). The router is allowlisted, the vault and floor are in the calldata, and the simulation passes because the vault really does get the small minimum. The person sees "Estimated" and "You get at least" with the small number and no warning. Unit test R-6 shows such a build is accepted end to end through `service.build`. What was not shown: real calldata that delivers 5% and sends the rest elsewhere; the test proves only that nothing on our side would notice.
- Related gap (by reading, not shown on chain): `simulateRoute` (`simulate.ts:13-33`) reads only the wallet's USDC and the vault's asset balance. A wallet that earlier approved another token to the same router (LI.FI Diamond and KyberSwap approvals from other apps are common) is not covered: calldata that also pulls that token from the wallet would still pass, because no check looks at any other token.
- Smallest fix: (1) when the oracle is fresh, refuse a build whose `minOut` priced at the oracle is under 97% of the USDC paid (the same 3% rule as `/api/quote`), on the server in `service.build` and again in `route-picker.tsx` before signing. (2) Best effort: compare with the server's own cached list for `${symbol}:${amount}` (not the echoed payload) and refuse a `minOut` more than 2% under that route's listed `out`; the list cache lives only 10 seconds, so this often misses and cannot replace (1). (3) In the simulation, refuse when any ERC-20 `Transfer` log in the approve or swap call has `from` equal to the wallet for a token other than USDC, or moves more USDC than the amount. The logs come back in the standard `eth_simulateV1` answer that the three mainnet RPCs already serve; this extra check was not built or run in this audit.

### M-2 (Medium) Anyone can pull a part into the CoW shed early; the app cannot show or return it

- Where: the poller's `pollFunds` is permissionless by design (verified source: "Move the current order's sellAmount from the funder to the owner. Permissionless."). Claims at `web/components/cow-recurring.tsx:219` ("Your USDC stays in your wallet until each buy"), `:274` ("A buy that cannot fill within 4 hours is skipped"), `:193` ("No more USDC will be taken for it"). No shed balance or withdraw control anywhere in the card.
- What the fork showed: a stranger called `pollFunds(id)` one minute into the first window; 5 USDC moved from the wallet to the shed with no trade. With no fill in that window and the next, the shed held 10 USDC. After the person cancelled, the shed still held it. The owner can move it back with the shed's `trustedExecuteHooks` (proved in `shed-recover.ts`), but the app offers no way to do that and never shows the shed balance.
- Failure scenario: a griefer (or a misconfigured bot) calls `pollFunds` for every live Stackday schedule at the start of each window (schedule ids are public in `ScheduleRegistered` events; each call is one cheap Base transaction). Whenever the price is above the cap, so the buy is skipped as promised, that part's USDC is now in the shed, not in the wallet. Over a 52-week plan with many skipped weeks a large share of the plan can sit in the shed, invisible to the person, and it stays there after Cancel or Stop all. No one else can take it (the shed only signs the person's own TWAP orders), but from the person's side the money has left the wallet and never reached the vault.
- Smallest fix: read `USDC.balanceOf(shed)` in the card's chain query; when it is above zero, show it and offer "Move back to my wallet" (one shed call: `USDC.transfer(account, balance)` through `trustedExecuteHooks`). Append the same transfer to the Cancel batch, and offer it next to Stop all. Reword line 219 to say the USDC leaves the wallet when a buy window opens, and that an unfilled buy can leave it in the person's CoW account until moved back.

### M-3 (Medium) "Stop all CoW buys" is a pause: stopped plans come back with the next approval

- Where: `web/lib/cow/encode.ts:159-165` (`stopAllCall` is only `approve(poller, 0)`), `web/components/cow-recurring.tsx:197-200` (message "All CoW buys stopped. CoW Protocol can no longer take USDC from your wallet."), `web/lib/cow/plan.ts:185-187`, `web/lib/cow/orders.ts:219-224`.
- What the fork showed: plan C set up; Stop all; `pollFunds(C)` reverted (allowance exceeded), as expected. Then plan D was set up, approving D's total of 20 USDC. At C's next window `pollFunds(C)` succeeded and took 5 USDC of D's allowance. After Stop all the card still lists C as "Running" (status Active, not removed; unit test C-5), so the new plan takes the "others active" branch.
- Failure scenario: someone stops all CoW buys because they no longer want, for example, Apple. Weeks later they start a small plan for another stock. The old Apple plans silently restart, spend the new plan's allowance (so the new plan's buys are skipped), and buy Apple the person thought was stopped. The message they saw said CoW could no longer take USDC.
- Smallest fix: make Stop all also remove every live plan in one shed call (`remove(hash)` for each of the wallet's own live plans, read from ComposableCoW `singleOrders` rather than trusted from the indexer), batched with `approve(poller, 0)`; or at least, when a new plan is set up while any old plan is still authorised, list those plans and require cancelling or keeping them explicitly. Change the message to say what really happened.

### L-1 (Low) Vault and floor checks in the calldata are unaligned substring matches

- Where: `web/lib/routes/core.ts:552` and `:560`.
- What: the 20-byte vault and the 32-byte floor are searched anywhere in the hex string, not as aligned ABI words. A route whose real receiver is someone else passes `validateBuiltTx` if the vault bytes appear anywhere (unit R-3; on the fork, a real LI.FI route with the receiver swapped and the vault appended passed the validator). The simulation then refused it, so the browser-side simulation is the only real guard for the receiver.
- Fix: match the vault as a whole word (24 zero hex characters plus the address) at an offset of 8 + 64k hex characters, and the floor the same way. Better, decode the receiver and minimum per provider (LI.FI `swapTokensGeneric`, Kyber `swap`, Augustus v6.2 `swapExactAmountIn`).

### L-2 (Low) A reviewed route survives a wallet switch for up to 30 seconds

- Where: `web/components/route-picker.tsx:65` (the review is filtered on amount and token only), `:157` (checks that the connected wallet equals the `account` prop, both already the new wallet), `:173-176` and `:208-210` (signs `current.route`).
- What: if the person switches accounts in their wallet after a route was built and simulated for wallet A, and wallet B also has a vault and enough USDC (so the picker stays mounted), pressing Buy within 30 seconds signs from B the swap built for A: B's USDC is spent and the stock goes to A's vault. The simulation that showed "Checked before signing" was run from A.
- Fix: add `sameAddr(route.account, account) && sameAddr(route.vault, vault)` to the review filter at line 65, and call `validateBuiltTx(current.route, { account, vault, token, amount })` right before signing. Found by reading; not run.

### L-3 (Low) One client can spend the shared keyless LI.FI budget for everyone

- Where: `web/lib/routes/service.ts:105`, `:167`, `:261`.
- What: the 2-hour LI.FI budgets (30 lists, 36 builds per server instance) are global. One address, staying under its own 12 lists a minute by changing the amount, spends the list budget in 3 minutes (unit R-10); builds need only a public account and vault pair from VaultFactory and a well-shaped step, 6 a minute, so 6 minutes. LI.FI then shows as "limited" for everyone for up to 2 hours. KyberSwap and Velora keep working, so buys are still possible.
- Fix: set `LIFI_API_KEY` for mainnet, and cap each client's share of the LI.FI budget (for example 5 calls per client per 2 hours).

### L-4 (Low) The CoW proxy is open on an undeployed mainnet build

- Where: `web/app/api/cow/reply.ts:6`.
- What: `/api/routes` refuses with `not_deployed` while `deployment.base.json` is the placeholder, but `cowUnavailable` checks only `isMainnet` and the feature flag. On a mainnet build before deployment, `/api/cow/orders` answers any address's CoW plans and `/api/cow/app-data` accepts uploads of Stackday-shaped documents for any schedule id (rate limited). The card itself still refuses to send (`sendBlocked`).
- Fix: also return 404 when `deploymentProblem()` is not null, as `closedReason` does. Found by reading; not run (needs a mainnet server build, and a live check would contact CoW).

### L-5 (Low) Cancel trusts the indexer's hash and order uid, and leaves the allowance

- Where: `web/components/cow-recurring.tsx:184-195`, `web/lib/cow/encode.ts:148-157`.
- What the fork showed: ComposableCoW `remove(hash)` succeeds for a hash that is not a live order, so a wrong hash from the indexer shows "Recurring buy cancelled" while the plan keeps running. An open-part uid the shed does not own makes `invalidateOrder` revert, and because `allowFailure` is false, the whole cancel fails. Cancel also leaves the unused poller allowance in place (10 USDC in the test), which later plans then count as "current" (see L-6).
- Fix: before sending, check `singleOrders(shed, hash)` is true; after the receipt, check it is false before showing success. Send `invalidateOrder` only when the uid's owner bytes equal the shed, or with `allowFailure: true`. Lower the poller allowance by the plan's remaining parts in the same batch.

### L-6 (Low) Allowance drift and the "exactly, never more" wording

- Where: `web/components/cow-recurring.tsx:163-169`, `:276-279`; `web/lib/cow/plan.ts:185-187`; `docs/MAINNET-PILOT.md` ("The wallet approves the poller for exactly the plan total").
- What: with another plan listed as live, the new approval is current allowance plus the new total. Current includes leftovers from skipped and cancelled parts, so the approval grows over time and is not "exactly" this plan's total. In the other direction, `othersActive === false` resets the allowance to the new total; `recent` is lost on reload and the indexer lags and returns at most 50 plans, so a plan set up in another tab or device a few minutes earlier can be starved. The shed's approval to the CoW vault relayer is unlimited (I-4).
- Fix: compute the allowance as the sum of the remaining parts of the wallet's live plans (read from ComposableCoW and the TWAP times, not only the indexer) plus the new total, and show that exact number in the sentence and the docs.

### Info

- I-1 Two-step path leaves an exact approval behind. If step 2 is not sent (wallet closed, price moved, spender changed), the router keeps an approval for exactly the amount (fork: 10 USDC to the LI.FI Diamond). `route-picker.tsx:182-213`. Offer a "Remove approval" when a buy stops after step 1.
- I-2 The LI.FI Diamond is an upgradeable proxy owned by LI.FI. The allowlist trusts its governance; the per-trade simulation limits the damage of a bad upgrade to the trade being signed.
- I-3 `web/lib/routes/live.ts:23` fetches without `redirect: "error"` (the CoW proxy has it). Hosts are fixed, so the risk is small; add it for parity.
- I-4 The shed's approval to the CoW vault relayer is `MAX_UINT256` (`encode.ts:119`), as in CoW Swap. The shed only signs its own TWAP orders, so this is accepted, but the card's "never more" sentence should not suggest otherwise.
- I-5 `pilotRefusal` (`lib/pilot.ts:84-122`) does not know the CoW setup calls (`approve` to the poller, `executeOwnHooks`, `trustedExecuteHooks`), so a pause relies on the card's own check at `cow-recurring.tsx:133` (which is there). Plans already running keep running during a pause; say so in the pilot notes.
- I-6 The CoW price cap uses the Chainlink price with no age check (`invest/page.tsx:314`, `pos.price`). After a long market close the cap is set from an old price. Refuse or warn when `pos.feedFrozen` is true.
- I-7 All limits and caches live in each server instance's memory, so real totals scale with the number of instances (already stated in the code).
- I-8 The 5 USDC minimum is enforced in code for CoW (`plan.ts:148`) and chat (`buildCalls.ts:318`); on the Themes page and the testnet SipRouter plan it is a disabled button only, and SipRouter itself has no minimum. Payroll's "every payday" plan is a percentage, so the minimum does not apply there.

## 6. What I could not test

- A real CoW settlement: no solver runs on a fork, so I could not watch a part fill, the pre-hook run inside a settlement, or the 4-hour window close on a real order. Everything up to the moment of settlement (setup, part order, `pollFunds`, cancel, Stop all) was tested on the fork.
- Uploading app data to CoW and listing plans from CoW's real indexer (not allowed for this audit). Covered with fakes in unit tests.
- On-chain proof of M-1: real calldata that pays the vault a little and sends the rest elsewhere, and a wallet with another token approved to the router. Only the server-side acceptance (unit R-6) was shown.
- POST builds at KyberSwap, Velora and LI.FI with live data. One live LI.FI route came from the public GET `/v1/quote` instead; KyberSwap and Velora builds were tested from the recorded fixtures only.
- The React components at runtime (route picker, CoW card): findings L-2 and the pause and gating behaviour of the buttons come from reading the code. No browser or wallet was driven.
- A mainnet server build (`NEXT_PUBLIC_NETWORK=base`) over HTTP, needed to confirm L-4 at runtime.
- EIP-5792 batching in real wallets and EIP-7702 accounts on the CoW path.
- Contract-level review of ComposableCoW, the TWAP handler and CoW Shed beyond the functions this flow calls.

## 7. Files

- New tests: `web/lib/routes/redteam-agg.test.ts`, `web/lib/cow/redteam-agg.test.ts`.
- No product code was changed.

## 8. Re-audit of the fixes

This is a second AI audit done by Claude, not an independent human audit. It was written without trusting the fix commit's own tests or comments.

### 8.1 Scope and method

- Fix commit `9684240` on `gg/aggregation`, reviewed as `git diff a5ff2b3..HEAD -- web` (16 files: `lib/routes/core.ts`, `decode.ts`, `simulate.ts`, `service.ts`, `live.ts`, `components/route-picker.tsx`, `lib/cow/manage.ts`, `encode.ts`, `gate.ts`, `app/api/cow/reply.ts`, `components/cow-recurring.tsx`, and tests).
- New unit tests, written for this re-audit, separate from the fix commit's own: `web/lib/routes/reaudit-agg.test.ts` (12 tests) and `web/lib/cow/reaudit-agg.test.ts` (11 tests). Tests named "RESIDUAL" pin what is still weak.
- On-chain runs on a fresh anvil fork of Base mainnet (block about 68,285,000, `--auto-impersonate`). Scratch scripts, not in the repo: `cow-fork-re.ts` (17 checks, all as expected) and `routes-fork-re.ts` (6 checks, all as expected). Nothing was sent to a real network.
- Two public GETs to LI.FI `/v1/quote` with made-up addresses (the first returned an RFQ route that had expired by the time it was simulated; the second, with the RFQ tool excluded, was used). No POST to any aggregator, nothing uploaded to CoW.
- `eth_simulateV1` through viem `simulateCalls` returns Transfer logs on all three mainnet RPCs (mainnet.base.org, publicnode, drpc) and on anvil, so the new transfer check does not fail closed on a normal RPC.
- Chainlink AAPL feed on Base (`0x787f...F988`), rounds from November 17 to December 9, 2026, read with `cast`: the feed paused for 49, 54 and 57 hours over the three weekends and 27 hours over Thanksgiving. So it is older than 26 hours for roughly one day every week.
- Final `npm test` in `web/`: 869 tests, all pass.

### 8.2 Verdict per finding

| Finding | Verdict | Evidence |
|---|---|---|
| M-1 build not compared with the oracle; simulation watches two tokens | Partly closed | Closed while the oracle is fresh. Unit "RE M-1 attack": a 5% KyberSwap build is refused on a fresh server with no list cache; an unreadable oracle or a missing feed refuses. Fork: with the live AAPL feed (age about 1 hour), a minimum of 5% of a live LI.FI route is "refused" and the honest minimum is "ok" (worth 9.90 of 10 USDC). The simulation now refuses another token leaving the wallet, more USDC than the amount, and more than 0.1% of the asset going anywhere but the vault (unit, boundary tested at 10 and 11 units on 10,000). Fork: a live LI.FI route simulates ok with the transfer check (2,849,166 received, 10,000,000 spent). Still open: when the feed is over 26 hours old the rule returns "stale" and is skipped (`core.ts:617`, `service.ts:368`, `route-picker.tsx:136`). Unit "RE M-1 RESIDUAL": the same 5% build is accepted end to end through `service.build` with a 27-hour-old feed; fork: the live feed after a 27-hour clock jump gives "stale" for the 5% minimum. The transfer rule only looks at the asset token, so USDC that the router forwards to a third party is not caught (unit "RE M-1 RESIDUAL: USDC routed to a stranger"). A compromised provider API can simply wait for the weekend. Residual severity: Medium. |
| M-2 anyone can pull a part into the shed; the app could not show or return it | Closed | Fork: a stranger's `pollFunds` still moves 5 USDC into the shed (by design of the poller). The new Cancel batch (`remove`, checked `invalidateOrder`, `transfer` back) left the shed at 0, the wallet +5 USDC, the order not live, and a later `pollFunds` reverted. A stranger cannot drive the shed to sweep to themselves (reverts). The card reads `balanceOf(shed)`, shows it with "Move back to my wallet", and the wording now says the USDC can wait in the CoW account. See NEW-2 for a small race. |
| M-3 Stop all was only a pause | Partly closed | Fork: plan C, then Stop all as the card builds it (`remove(C)` through the shed, then `approve(poller, 0)`), then plan D with an exact approval of 20 USDC. At C's window `pollFunds(C)` reverted (order not live) and D's own pull worked. So every plan the card knows about is really ended. Still open: Stop all only ends plans that CoW's indexer lists (or that were set up in this browser session) and that it thinks still have parts left. See NEW-1 (Low). |
| L-1 unaligned substring match for vault and floor | Closed | `decode.ts` decodes the router's own function. Fork: the live LI.FI calldata (selector `0x5fd9ae2e`) decodes to the vault, USDC, AAPLc, 10 USDC and the floor; the same calldata with the receiver moved to a stranger and the vault appended as an aligned word is refused ("vault is not the receiver"). Unit: KyberSwap struct re-encoded with `dstReceiver` = stranger and the vault in `srcReceivers`, another `dstToken`, a larger `amount`, a non-zero fee, or another selector are all refused; all three recorded builds (LI.FI, KyberSwap, Velora) pass and decode correctly. |
| L-2 review survives a wallet switch | Closed (by code review and unit) | The review is shown only for the same wallet, vault and chain (`route-picker.tsx:69-81`), and right before each signature `finalCheck` asks the wallet for its signing address and reruns `validateBuiltTx` and the oracle rule. Unit "RE L-2": a route built for wallet A fails `validateBuiltTx` for wallet B or another vault. The component was not run in a browser. |
| L-3 one client spends the shared LI.FI budget | Partly closed | Unit "RE L-3 attack": one client gets 8 LI.FI lists per 2 hours, then only its own LI.FI shows "limited"; another client still gets LI.FI. Unit "RE L-3 RESIDUAL": four addresses (30 / 8) still spend the whole keyless list budget for everyone; builds need six (36 / 6). KyberSwap and Velora keep working. Fix stays: set `LIFI_API_KEY` on mainnet. Low. |
| L-4 CoW proxy open before deployment | Closed (unit; no HTTP run) | `gate.ts` returns `not_deployed` for the placeholder, a dry-run file and a wrong-chain file, `off` with the feature off, `testnet` on Sepolia, and null only for a complete mainnet file (unit "RE L-4"). Both `/api/cow` routes call `cowUnavailable` first. |
| L-5 cancel trusted the indexer's hash and uid | Closed | Fork: the uid computed from the chain's own tradeable part order passes `isPlanPart`; a uid with a foreign owner, or the shed as owner with a wrong digest, is refused; a cancel that still carried a foreign uid no longer reverts (`allowFailure`); the real cancel set `filledAmount(uid)` to max. The card checks `singleOrders` before sending and again after the receipt. The leftover allowance after a cancel no longer matters because new approvals are computed from live plans (L-6). |
| L-6 allowance drift and "exactly, never more" | Closed in the app; docs stale (NEW-3) | Fork: with plan D live (4 parts left) a new plan E got 20 + 10 = 30 USDC, matching `allowanceForNewPlan`. Unit: 37 USDC of leftovers no longer inflate the next approval. The card's sentence now states each case truthfully. `docs/MAINNET-PILOT.md` still says the old thing. |
| I-3 no `redirect: "error"` in `live.ts` | Closed | `live.ts:23` now sets it. |
| I-1, I-2, I-4, I-5, I-6, I-7, I-8 | Open (unchanged, Info) | Not part of the fix commit. I-6 still applies: the CoW price cap uses `pos.price` with no age check (`invest/page.tsx:314`). |

### 8.3 New findings

- **NEW-1 (Low) Stop all and the allowance only know the plans CoW's indexer lists.** Where: `web/components/cow-recurring.tsx:141` (candidates are the indexer's plans plus this session's `recent`) and `:321` (a candidate is skipped when `remainingParts` with the indexer's `buysDone` is 0). A plan that is live in ComposableCoW but missing from the list (set up on another device or tab and not yet indexed, `recent` lost on reload, or past the 50-plan query limit) or whose executed amount is over-reported is not removed. The success message then says "No CoW buy can take USDC from your wallet now" (`lib/cow/manage.ts:204`), which is true only until the next approval. Fork: plan F with `buysDone` reported as 4 of 4 stayed live after Stop all, and after a new plan G's exact approval it pulled 5 USDC at its next window. The same gap lets a new plan's exact approval starve such an unlisted plan. Smallest fix: in `stopAll`, remove every candidate for which `singleOrders(shed, hash)` is true, without the `remainingParts` filter (an extra `remove` is harmless); and find the shed's plans on-chain from ComposableCoW's `ConditionalOrderCreated` logs for `owner = shed` instead of trusting only the indexer. Until then, say in the message that plans not shown here are not covered.
- **NEW-2 (Info) The sweep amount is fixed when Cancel or Stop all is prepared.** Where: `web/lib/cow/manage.ts:191` (sweep is `allowFailure: false`), `web/components/cow-recurring.tsx:289`, `:324`. If a waiting part fills between the read and the transaction, the shed holds less than the sweep and the whole batch reverts, including the `remove` (fork: sweep 1 unit above the balance reverts with "transfer amount exceeds balance"). No funds are at risk and the wallet's own simulation shows the error first, but Cancel fails until retried. Also, Cancel of one plan sweeps all shed USDC, including USDC pulled for another plan's open buy, which then skips. Smallest fix: mark the sweep `allowFailure: true` (and re-read the shed balance after the receipt before saying it moved), or put the sweep in its own call after the `remove` batch.
- **NEW-3 (Info) Pilot notes describe the old behaviour.** Where: `docs/MAINNET-PILOT.md:31` ("The wallet approves the poller for exactly the plan total", "Stop all CoW buys sets the approval to 0") and `:30` (the one-time buy description does not mention the oracle rule, the decoded calldata or the transfer check, nor that the oracle rule is skipped when the feed is over 26 hours old). Fix: update both lines.
- **NEW-4 (Info) Fail-closed availability.** An asset without a readable Chainlink feed can no longer be bought through routes: the build answers "unavailable" (`service.ts:366`), and the browser refuses the same way. Per `CLAUDE.md`, the deSPXA feed on Base is reader-restricted, so the S&P 500 token would never route. The decoders accept one function per provider (KyberSwap `swap`, Velora `swapExactAmountIn`, three LI.FI generic-swap functions), so routes built with other router functions are refused. Both are safe; say so in the pilot notes if those assets or routes matter.

Smallest fix for the M-1 residual: when the feed is over 26 hours old, do not skip the rule; apply it against the last price with a wider band (for example 10% instead of 3%), or refuse aggregator builds as the contract buy floor already does when the price is over 26 hours old (`docs/MAINNET-PILOT.md:88`). Either check fits in `checkOracleFloor` (`core.ts:617`) and covers the server and the browser at once.

### 8.4 Controls table, updated

Only rows whose status changed are listed; all other rows keep the status in section 4.

| Id | Old status | New status | Why |
|---|---|---|---|
| R-3 | Failed (L-1) | Verified | Decoded receiver and floor (unit and live LI.FI route on the fork) |
| R-6 | Failed (M-1) | Failed in part | Oracle rule works when fresh; skipped when the feed is over 26 hours old (M-1 residual) |
| R-11 | Failed (L-3) | Failed in part | Per-client share works; four addresses still spend the keyless list budget |
| R-14 | Not tested | Verified (code and unit) | Review bound to wallet, vault and chain; final check before each signature |
| C-5 | Failed (M-2) | Verified | Fork: Cancel sweeps the shed; Move back offered; wording fixed |
| C-6 | Failed in part (L-6) | Verified | Fork: allowance = live plans' remaining parts plus the new total |
| C-7 | Failed in part (L-5) | Verified | Fork: real part uid accepted and invalidated; foreign uid filtered and harmless |
| C-8 | Failed (M-3) | Failed in part | Fork: listed plans really end; unlisted or over-reported plans survive (NEW-1) |
| G-2 | Not tested (L-4) | Verified (unit) | `cowClosedReason` with placeholder, dry-run, wrong-chain and real files |
| G-6 | Failed in part | Failed in part | Card wording fixed; pilot notes stale (NEW-3); Stop all message overclaims under NEW-1 |

Totals: 34 controls, now 28 Verified, 4 Failed in part, 2 Not tested (G-1b and G-4b, components not run). Before the fixes: 22, 8, 4.

### 8.5 Updated counts

- Original 17 findings: 7 Closed (M-2, L-1, L-2, L-4, L-5, L-6, I-3), 3 Partly closed (M-1, M-3, L-3), 7 Open (Info I-1, I-2, I-4 to I-8).
- New: 0 Critical, 0 High, 0 Medium, 1 Low (NEW-1), 3 Info (NEW-2 to NEW-4).
- Still open at Medium or above: the M-1 residual (no oracle check on aggregator builds for about one day a week, and USDC sent to third parties is not a transfer rule). No path was found where a third party can take funds without a compromised or misbehaving aggregator, and no path that locks funds: USDC in the shed can always be moved back by its owner, and the stock always goes to the vault or the transaction is refused.

### 8.6 What I could not test

- The route picker and CoW card in a browser with a real wallet (L-2, Stop all and Move back buttons, wallet batching).
- A real CoW settlement (no solver on a fork), so the sweep race (NEW-2) was shown with an oversized sweep rather than a real fill.
- KyberSwap and Velora builds against live calldata (only the recorded fixtures; no POSTs were made).
- A mainnet server build over HTTP for the gate (L-4).

## 9. Fixes after the re-audit (December 10, 2026)

Written by the coordinating session after the re-audit; each item has a test that pinned the gap and now proves the fix. `npm test` passes (874 tests) and both builds pass (Base Sepolia and `NEXT_PUBLIC_NETWORK=base`).

| Item | Fix | Evidence |
|---|---|---|
| M-1 residual (weekend) | When the Chainlink price is 26 hours to 7 days old, the oracle rule runs against the last price with a 10% band (minimum worth at least 90% of the USDC paid), on the server and in the browser; older than 7 days, future dated or unreadable is refused. The review says the market is closed and the last price was used. | `web/lib/routes/reaudit-agg.test.ts` (57 hour old price: the 5% build is refused, the honest build passes, 8 days refused; boundaries at 26 h, 26 h + 1 s, 7 days + 1 s), `core.test.ts` |
| M-1 residual (USDC to a third party) | Covered by the oracle rule in both market states: a route that sends most of the USDC elsewhere has a minimum worth far under 90 or 97%. | same tests |
| NEW-1 | Stop all and the approval count read the CoW account's plans from ComposableCoW's own `ConditionalOrderCreated` logs (`web/lib/cow/scan.ts`) and remove every plan `singleOrders` still reports live; the CoW list is for display only. A live plan missing from the list gets its own row with Cancel. Public RPCs serve logs for about the last 46 days; when the scan cannot reach the shed's creation block, the card falls back to the cautious approval and says Stop all may miss an older plan. | `web/lib/cow/scan.test.ts` (real log fixture), `reaudit-agg.test.ts`; fork: a plan the list called finished was removed and could not pull from a new exact approval |
| NEW-2 | The move-back amount is read right before signing and is allowed to fail inside Cancel and Stop all, so a fill in between no longer reverts the cancel; the card re-reads the shed afterwards and reports what happened. | `reaudit-agg.test.ts`; fork with an oversized transfer |
| NEW-3 | `docs/MAINNET-PILOT.md` now describes the decoded calldata checks, the oracle bands, the CoW move-back, the approval rule and the on-chain Stop all. | doc |

Still open, by choice: L-3 residual (many addresses together can spend the keyless LI.FI budget; the fix is a free `LIFI_API_KEY`), NEW-4 (assets without a readable feed cannot be bought through aggregators, safe by design), Info items I-1, I-2, I-4 to I-8. Not tested anywhere: both cards in a real browser with a wallet, and a real CoW settlement.

Final status (independent check in section 10): 0 Critical, 0 High, 0 Medium open; the M-1 residual is now Low (bounded at 3% and 10%, needs a compromised aggregator); NEW-1 is only partly closed (Low, R2-1).

## 10. Independent check of section 9

AI audit label: this is a third AI audit pass done by Claude, not an independent human audit. It was written without trusting section 9, the fix commit's comments or its tests.

### 10.1 Scope and method

- Commit `6c8c815` on `gg/aggregation`, reviewed as `git diff 9684240..6c8c815 -- web`: the oracle bands in `lib/routes/core.ts`, `service.ts`, `components/route-picker.tsx`; the plan scan in `lib/cow/scan.ts`, `manage.ts`, `components/cow-recurring.tsx`.
- New unit tests, separate from the builders' tests: `web/lib/routes/reaudit2-agg.test.ts` (5 tests) and `web/lib/cow/reaudit2-agg.test.ts` (7 tests). Tests named "RESIDUAL" pin what is still weak.
- Fork: a fresh anvil fork of Base mainnet (block about 68,293,000, `--auto-impersonate`), scratch script `cow-fork-r2.ts`, 8 checks, all as expected. Nothing was sent to a real network and nothing was uploaded to CoW or any other service.
- Real chain, read only: `eth_getLogs` and `eth_getCode` against the three RPCs the site uses (`mainnet.base.org`, `base-rpc.publicnode.com`, `base.drpc.org`), and the scan code itself run with the site's own viem fallback transport against a real owner that has a live USDC TWAP plan.
- Final `npm test` in `web/`: 887 tests, all pass.

### 10.2 Verdict per item of section 9

| Item | Verdict | Evidence |
|---|---|---|
| M-1 residual (weekend) | Closed; Low residual by design | Unit: 97% at 26 h exactly, 90% from 26 h + 1 s to 7 days exactly, refused at 7 days + 1 s; one unit under each band is refused. Future stamps: up to 60 s ahead counts as fresh and gets the 97% rule, never the 90% band; 61 s ahead is refused. Price 0, negative, `updatedAt` 0 or NaN, a missing or unreadable feed: refused. Feed decimals: `readOracle` (browser) and `live.ts` (server) scale 18 and 6 decimal feeds to 8 the same way (unit on `readOracle`, code read for `live.ts`), so a feed's decimals cannot inflate the value; the asset's own decimals are used. Server and browser call the same `checkOracleFloor` and `oracleRefusal`, and every status other than `ok` and `stale` has a refusal message, so the two cannot disagree on what passes (only on the clock: the server uses its own, the browser the user's). The oracle check uses the reported minimum, and `validateBuiltTx` requires the decoded calldata floor to be at least that minimum, so the router itself enforces a floor no lower than the one checked. What remains, by design: a compromised or misbehaving aggregator can still cost up to 3% on a weekday and up to 10% on a weekend (plus any real price move over the weekend). |
| M-1 residual (USDC to a third party) | Partly closed (bounded, not prevented); Low | Unit "R2 M-1 RESIDUAL": a route that forwards 9.9% of the USDC to a stranger passes `checkTransfers` and the weekend band; 10.1% is refused. Section 9's sentence is right for "most of the USDC", but up to the band can still go elsewhere. |
| NEW-1 on-chain plan scan | Partly closed; Low residual (R2-1) | The scan itself is sound: logs are filtered by ComposableCoW's address and `owner = shed` (only the shed can emit such a log), hashes are recomputed locally, and `singleOrders` alone decides what is live. Plans that CoW's list shows are always removed by Stop all whatever their `buysDone` (unit control). But the claim "public RPCs serve logs for about the last 46 days" is wrong: `mainnet.base.org` answered every `eth_getLogs` we sent with "request limit reached" (including a clean 11-block call with a topic filter after a pause), while it served `eth_blockNumber` and historical `eth_getCode`, drpc allows only 100 blocks, and publicnode serves about 319 days of logs (oldest block about 54,502,000 on December 10, 2026). The 46 days is the code's own cap, `MAX_LOG_CHUNKS = 40` (`web/lib/cow/scan.ts:41`). So from day 47 after a person's CoW account was created the scan is never complete: that is the normal state for a 12-week plan in its last 5 weeks and for a 52-week plan for 45 of its 52 weeks. Real chain: the scan, run with the site's fallback transport against an owner with a live 60-day-old USDC TWAP (created at block 65,688,315), stopped at block 66,292,202 after 40 chunks and so missed the plan (22 s); with a 400-chunk cap the same RPCs found it (159 s, still stopping at publicnode's archive edge). That owner already had code at the factory block, so `complete: false` was certain there; the evidence is the missed block range. In that state the approval falls back to "current plus new total" (safe against starving an unseen plan) and the Stop all message says an older plan may still exist. Fork (consequence only; the plan was left out of the targets by construction, the miss itself is shown by the unit test and the real-chain scan): a live plan that neither the scan nor CoW's list shows survived Stop all, the next plan was approved as 0 plus its total (`add_to_current`), and the old plan pulled 5 USDC from that approval at its next window. The USDC goes to buying for the old plan's receiver (the vault, for plans made in Stackday), not to a third party, and it needs both an old plan and a CoW list miss. Honesty: the message after Stop all is accurate, but before it the page says "Stopping ends every plan" (`components/cow-recurring.tsx:569`), the approval sentence says "Your list of CoW plans could not be read" (`:101`) without saying that an older plan could draw on the new approval, and `docs/MAINNET-PILOT.md:31` says Stop all "removes every plan still live on-chain". |
| NEW-2 allow-failure move back | Closed | Unit: in Cancel and Stop all every `remove` is `allowFailure: false` and comes first; only `invalidateOrder` and the final `transfer` to the wallet may fail; Move back on its own stays strict. Fork: the shed balance dropped by 1 unit between the read and the transaction (a stand-in for a fill); the old strict batch reverts ("transfer amount exceeds balance"), the new batch succeeds, the plan is no longer live, the transfer is skipped as a whole, the shed keeps 4.999999 USDC, and a later Move back returns it. When the balance grows in between (another plan's part arrives), only the amount read moves and the rest stays for Move back. The page re-reads the shed after the receipt and says what is still waiting. By reasoning, not tested: a hidden failure of the transfer (for example a gas-limited inner call) can only leave USDC in the person's own CoW account, never end elsewhere, and the re-read reports it. No path locks funds. Remaining Info, not addressed by section 9: a Cancel of one plan moves back USDC waiting for another plan's open buy, which then cannot fill (fork "INFO-NEW2-cross-plan-sweep"); and if the re-read fails the page says nothing. |
| NEW-3 pilot notes | Partly closed (Info) | Updated, but line 31 overclaims Stop all as above and does not say that the approval falls back to "current plus new total" when the history is incomplete. |

### 10.3 New findings

- **R2-1 (Low) The plan scan stops at 46 days by its own cap, so "history incomplete" is the normal state for older accounts, and the page overclaims before Stop all.** Where: `web/lib/cow/scan.ts:41` (`MAX_LOG_CHUNKS = 40`), `:7` (comment on RPC limits), `web/components/cow-recurring.tsx:569` and `:101`, `docs/MAINNET-PILOT.md:31`. Effect: a live plan older than 46 days that CoW's list does not show (indexer miss, or past the list's 50-plan page) survives Stop all and can draw on the next plan's approval (fork, real-chain scan). Smallest fix: remember the scanned range per shed in the browser (or run chunks in parallel) so the full history is read once and later scans read only new blocks; raising the cap alone is not enough, since 400 sequential chunks took 159 s (measured) and publicnode stops at about 319 days anyway. When the scan is still incomplete, say before Stop all and in the approval sentence that an older plan not shown could use the new approval.
- **R2-2 (Info) Scan cost and fragility.** Each scan is up to 40 sequential `eth_getLogs`, each tried first on `mainnet.base.org`, which refused every such call in our runs, then on publicnode (so roughly twice the chunk count in requests, inferred from the fallback order; 22 s measured for 40 chunks), and it runs on load, on Start and on Stop all. A rate-limited chunk makes the scan incomplete (safe, but more often in the cautious state). Stop all aborts with nothing sent if `getBlockNumber` or any `singleOrders` read throws; the person can still revoke the approval in their wallet. Fix: put publicnode first for `eth_getLogs` (or a keyed RPC), and send `approve(poller, 0)` even when the reads fail.
- **R2-3 (Info) Misleading refusal wording on clock skew.** `web/lib/routes/core.ts:630`: a feed stamped more than 60 s in the future is "too_old", and the message says "more than 7 days old". A browser clock 2 minutes slow sees a fresh feed this way. Fail closed, wording only. Fix: a separate message for a future stamp.
- No new path was found that locks funds or sends USDC or stock anywhere but the person's vault, wallet or own CoW account. The sweep always goes to the connected wallet, the scan's Cancel rows only call `remove` on the person's own shed, and logs from other contracts or owners are ignored.

### 10.4 Final counts

- Section 9 items: 2 Closed (M-1 weekend band, NEW-2), 3 Partly closed (M-1 USDC to a third party, NEW-1, NEW-3).
- Original 17 findings: 7 Closed (M-2, L-1, L-2, L-4, L-5, L-6, I-3), 3 Partly closed with Low residuals (M-1, M-3, L-3), 7 Open Info (I-1, I-2, I-4 to I-8).
- Section 8 findings: NEW-1 Partly closed (Low), NEW-2 Closed (one Info note left), NEW-3 Partly closed (Info), NEW-4 Open by choice (Info).
- New in this check: 0 Critical, 0 High, 0 Medium, 1 Low (R2-1), 2 Info (R2-2, R2-3).
- Open at Medium or above: none. Section 8 rated the M-1 residual Medium because the oracle rule was skipped for about a day every week; it now always runs, and what remains is bounded at 3% (weekday) and 10% (weekend) and needs a compromised or misbehaving aggregator, so this check rates it Low. A reader who weighs a 10% weekend loss higher can keep it at Medium. Largest residuals: the 3% and 10% bands against a compromised aggregator (Low, by design) and R2-1 (Low).
- Not tested: both cards in a browser with a real wallet, a real CoW settlement (the fill race used a direct shed transfer as a stand-in), and server builds over HTTP.

This is an AI red-team audit, not an independent human audit.

## 11. After section 10

- R2-1 (Low) wording: the card now says Stop all ends every plan it finds, and when the plan history could not be fully scanned it warns that plans older than about 6 weeks may not be found and are only stopped by the approval going to zero (a later approval would let them buy again into the vault). The fallback approval sentence says the same. `docs/MAINNET-PILOT.md` says the same. The scan itself is unchanged, so NEW-1 stays Partly closed (Low). Suggested follow-up: remember the scanned range per account so the full history is read once.
- Both mainnet buy paths are now off by default and switched on at build time (`NEXT_PUBLIC_AGGREGATOR_BUYS`, `NEXT_PUBLIC_COW_RECURRING`), because neither card has run with a real wallet yet.
- Final: 0 Critical, 0 High, 0 Medium open (the M-1 residual rated Low in section 10), Lows: M-1 residual, M-3 or NEW-1 residual, L-3 residual, R2-1. `npm test` 887 pass; builds pass for Base Sepolia and for mainnet with the flags off and on. AI audit, not an independent human audit.
