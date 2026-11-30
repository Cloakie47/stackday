# Review of aec374c (base c8dc520), not parser first

VERDICT: REJECT (narrow). No path found by which the model or server opens a card, and no wrong recipient. Fix H1, H2, M1 to M4 and M6 first.
Evidence labels: [run] = executed, [code] = read only.

## HIGH
H1 NEW [run + code] Double send after a lost answer. useTx.ts sets `sent` only when writeContractAsync / sendCalls RESOLVES. A wallet error after broadcast (expired WalletConnect request, dropped connection) gives maybeSent()=false, so action-card.tsx:274 leaves Confirm on for the same send. Run: write rejects with "connection lost after the wallet broadcast it" -> maybeSent false. Also a partly applied batch (status 600, viem reports "failure") -> maybeSent false plus "Nothing in it was applied". Fix: set sent=true just before asking the wallet; reset only for an explicit user rejection (code 4001 / UserRejectedRequestError, walk the causes) or a pre-sign failure; on failure reset only when statusCode is not 600. The warning itself is new; the retry hole existed on c8dc520.
H2 NEW guard, incomplete [code] The "Part of this may already have gone through" warning is lost on Refresh: refreshCard gives the card a new id (chat-dock.tsx refreshCard, key={pending.id}), so `unsure` resets and the same send can be confirmed while the first one is still pending (receipt wait 180 s, card life 120 s). Balances and pre-check still pass because the first is not mined. Fix: keep the unsure state and hash in the dock per intent, and block until the hash resolves or the person says it did not go out.

## MEDIUM
M1 EXISTING [run] useTx.ts writeContractAsync is called without `account`. The simulation uses the old address; wagmi then signs with whatever account is current. Run: switch A/B between approve and step 2 -> step 2 still asked, account undefined. Fix: account: address.
M2 NEW [run] The new lock is held while queryClient.invalidateQueries() runs. A refetch that hangs blocks every other button for that wallet after a SUCCESSFUL transaction, with a false text ("waiting in your wallet"). Run: confirmed. PR #97 refreshAll (4 s cap) fixes it.
M3 NEW claim, not met [run] usePortfolio.failed misses the offline first load. react-query: {isLoading:false,isError:false,data:undefined,fetchStatus:'paused'} so loading=false and failed=false and /balance, /positions and cards use zeros. Fix: failed (or loading) when base.data or detail.data is undefined for a user.
M4 NEW flag, incomplete [run for the effect] usePortfolio.failed ignores base[10] router allowance, planOf, borrowFeeOf, borrowCapBps, price, maxDebt. Allowance read failed + plan running: buy 5$ builds approve(router, 5 USDC), overwriting the plans' larger allowance and stopping them. Fee read failed: the repay card shows fee 0.00. (All other pages ignore `failed` and still show zeros; existing.)
M5 EXISTING [run] Recurring buy retried after step 1 was mined: approve(60) then approve(120) while the card says "12, 60.00 USDC in total, then it stops" and "The approval covers exactly these buys". The allowance is what ends a plan, so it runs twice as long, also past the 500 cap. Replacing a 12 x 40 plan by 12 x 5 approves 540. setPlan replaces, allowance does not.
M6 NEW [run] hide.ts namedUser damages normal questions: "How does Stackday handle liquidations?" -> "handle (person hidden by the app)?", "Can a user borrow USDC?" -> "a user (person hidden) USDC?", "NVDA @ market price". Fix: require is/:/= after handle and user, or drop "handle".
M7 NEW [run] Rollout destroys receipts. c8dc520 loadHistory returns [] for {v:2} and saves [] at once. One old tab (or a rollback) opening the dock wipes the receipts of that wallet. Run: 1 receipt -> 0. Fix: new storage key, migrate receipts once. Two new tabs also overwrite each other (existing).
M8 NEW [run] /borrow $NVDA is a look-up but leaves a draft. Next, "What are the fees?" or the chip answers "I dropped that order. Nothing was prepared." and is not answered. Parser; also every question chip while a question is open.
M9 [code] Lock coverage: lib/confidential.ts (ethers signer) bypasses it, so a private payment and useTx can ask the same wallet together. Per page only: two tabs are not covered. Pages do not use maybeSent, so a page button is offered again after a receipt timeout (existing).

## LOW
L1 EXISTING [run] "send 100$" of Apple, Tesla, Microsoft, AMD is refused ("at most 100") at the start price because tokens round up (buildCalls send). 21 of 45 price/asset pairs tried.
L2 EXISTING [run] USDC amounts on cards are cut to 2 decimals: send 1.999999 shows 1.99 and sends 1999999; send 0.001 shows 0.00. Breaks "rows and calls cannot disagree".
L3 NEW parser [run] "1.250" is refused with $ or usdc, but as a bare number it is accepted as 1.25 where dollars are implied: send USDC 1.250, withdraw usdc 1.250, earn 1.250, borrow 1.250 against nvda, buy nvda then 1.250. Smaller amount, so safe side, but inconsistent.
L4 NEW [code] New page with the old server: `card` in history fails the old strict schema (400) until deployment finishes. Old page with the new server is fine: it shows the 409 text. The new page ignores an `intent`.
L5 EXISTING [code] A wallet that never answers: panel close, Clear and Cancel stay disabled; only a page refresh helps and the card does not say so.
L6 [code] Draft plus open card: "cancel" says "Cancelled. Nothing was sent." while the card stays open with Confirm.
L7 Dead code: Plan.handoff/link and its UI (nothing sets them), leadIn's result argument (tests only), normalizeAsset / normalizeAmount now mostly unneeded (the parser already gives canonical values).
L8 EXISTING researchChips offers "Buy $20 of X" whatever the view is (also Reduce or Avoid). Fixed code text, needs a click and a signature.
L9 Docs: guide status "Built and merged" is true only after the merge; no doc says the send lock is per tab; START-HERE "69 local tests" is old; intro card says "Plain questions in, cards out". ANCHOR row 18 keeps long superseded text with a correction at its end.

## Checked and fine
- tsc clean after next build, next build passes, 841/841 tests, eslint clean on the changed files.
- docs-site build leaves git clean, so web/public/guide matches (the two files differ only in links and fonts by design).
- No em dash in user-facing text (only in test regexes).
- ReDoS: 4000 and 20,000 chars all under 200 ms; 100,000 worst 1.45 s ("user " repeated), quadratic in hits but the route caps at 4000 per message.
- XSS: model text is drawn as plain React text; no HTML sinks.
- route: version gate, then session, then key, then schema, then command backstop, then limits, then chain. Response has no action field. No address or name in logs.
- chain.ts all-or-nothing read holds. Recipient: allowlist, self, zero, checksum, one exact match all killed by tests.
- Anchor: no new feature outside it. Withdraw, lock, unlock and cancel plan are not named in the paragraph but serve sell, borrow and recurring buys (existing). Nothing to cut.
- Four founder messages work in one chat.

## PR #97 trial merge (596a0fa)
One conflict, web/lib/useTx.ts, at the top of run(). Keep both, in this order: address check, `running` guard, chainId check, key + `sending` check, then set the lock and sent=false. The chain check must come before the lock is taken (it returns outside try/finally) and after `running` (so a second click does not overwrite the state). Everything else auto-merges. Tried: 852/852 tests, tsc clean. Aborted, nothing committed. Add account: address there too (M1); it fixes M2.

## Mutations: 76 valid, 47 killed, 29 survived (2 entries of mine did not match)
useTx: `running` guard removed (the Set still blocks, but the real run's state is overwritten); sent=false at start; "failure" condition made unconditional.
action-card (no test renders it): setUnsure; confirming ref; suffixOk in confirm(); suffixOk on the button; expiry check.
chat-dock (no test renders it): setPending(null) on wallet change; draft wallet check; turn check for late answers; asking/signing guard; storing the draft; receipt to its own wallet.
usePlan (untested): failed refusal; own-address list; intent+nonce match.
usePortfolio (untested): both `failed` terms tried.
grammar: ".xx00" ambiguity; S&P 500$ guard; 6-decimals (also checked in earlyProblem).
commands: /yes with a draft; pay needs a recipient; 300-character limit.
buildCalls: send cap for tokens (finish() checks it again, so equivalent).
route: latestWeekly(true); approved check; paywall check. The first two back each other up; the paywall has no test.
