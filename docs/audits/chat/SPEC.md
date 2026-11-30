# Chat repair: shared specification (binding for all builders)

Rules for everyone
- Work only in your own git worktree, based on origin/main c8dc520 (`git fetch; git checkout -B <branch> origin/main`). Read CLAUDE.md and web/AGENTS.md. Commit on your branch. Do NOT push, open PRs, merge, deploy or comment.
- Never read, copy or print a .env file. No real keys, no live site API, no live DB, no real AI. No contract changes, no new packages or services. No em dashes in user-facing text.
- If node_modules is missing, robocopy a real copy from (local path)
- Edit only the files of your package. If you need a change elsewhere, report it instead.
- Write the failing test first, see it fail, then fix. Run npm test, eslint on your files. tsc/build errors caused only by another package's missing contract piece are acceptable if you list each one; prefer a tiny local shim you clearly mark `// SHIM` so your branch compiles.
- A wrong action is worse than a missed one. The model must never choose, see or write an address or recipient.

Evidence: founder's four messages must work in ONE chat (X = 0x582fcE4Eb22Eb3DFA908cA397d16A4C6f511D34C), note the double spaces:
1 `send 1$ mSPCX  to X` -> send card (wherever the mSPCX is, vault or wallet)
2 `/send  1$ mSPCX  to X` -> same card
3 `/send` -> one question
4 `X` -> keeps the open draft, fills the recipient, asks the next missing piece
Nothing of these may reach /api/chat. Language cases: scratchpad/cases.mjs, harness.mjs, proposed.mjs (a prototype to learn from, not production). E2E rig: scratchpad/rig.

## Contracts between packages
commands.ts (package A) exports, replacing the dock's own draft handling:
```ts
export type Draft = { command: string; pieces: object /* opaque */; sourceText: string /* text that held the recipient address, for usePlan */; wallet?: string; at: number; misses: number };
export type CommandResult =
  | { kind: "intent"; intent: Intent; text: string /* pass to usePlan as userText */ }
  | { kind: "info"; view: InfoView }
  | { kind: "ask"; need: Need; question: string; chips: Chip[] }
  | { kind: "note"; message: string; chips?: Chip[] }   // cancelled, "use the button on the card", loading...
  | { kind: "error"; message: string; chips?: Chip[] }
  | null;                                              // not an action: may go to the AI
export function interpret(text: string, draft: Draft | null, ctx: CommandContext): { result: CommandResult; draft: Draft | null };
// ctx = { held: string[]; info?: InfoContext; loading?: boolean; failed?: boolean /* chain read failed */; cardOpen?: boolean; wallet?: string; now?: number }
```
Every message goes through interpret once. The caller stores the returned draft as is. A draft expires after 10 minutes, is dropped when the wallet differs, and survives errors, info commands and panel close.
recipient.ts (A): `recipientProblem(intent, latestText): string | null` keeps its name. `export function orderLike(text): boolean` in commands.ts: false for questions, negations, quotes, conditionals, multi-sentence/pasted text.
intent.ts (A): send `from` is "wallet" | "vault" | "auto" (default auto). buildCalls resolves auto: vault if it alone has enough free, else wallet if it alone has enough, else a refusal that states both amounts. Plan rows show "From".
version.ts (package C, web/lib/chat/version.ts): `export const CHAT_CLIENT = 2; export const CHAT_HEADER = "x-stackday-chat";`
History (C defines in web/lib/chat/history.ts, B uses): 
```ts
export type CardOutcome = "shown" | "signed" | "closed" | "expired" | "refused";
export type StoredMsg = { v: 2; role: "user" | "assistant"; text: string; untrusted?: boolean; local?: boolean; failed?: boolean; card?: { action: string; outcome: CardOutcome } };
export function forModel(msgs: StoredMsg[]): WireMsg[]; // drops local, failed (with its user message), other versions, unanswered user turns, command text; keeps card outcomes as data
export type WireMsg = { role: "user" | "assistant"; text: string; untrusted?: boolean; card?: { action: string; outcome: CardOutcome } };
```
POST /api/chat: header x-stackday-chat required, else 409 {error:"Stackday was updated. Refresh the page.", code:"refresh"} before any limit or model call. Response adds `kind: "answer" | "card" | "failed"`. Outcome text for the model is written by the server from the enum only.

## Package A: understanding and cards
Files: web/lib/chat/{commands,intent,recipient,buildCalls,info,chips,plan,leadIn,usePlan,tools,summary}.ts and their tests; new tests.
1. WRONG ACTIONS FIRST. A recipient is only 0x+40, SD-id, or @name. A bare word never makes a card: ask "Did you mean @maria? Type @maria, a Stackday ID or an address." Exactly one distinct recipient. No model-supplied recipient without the same explicit token in the latest message; send/gift from the model also needs orderLike(latest). Case: lower-case names, upper-case ids, strip @. 
2. Bare numbers: "$", usd, dollars, bucks, USDC = dollars. "1 NVDA" or "0.5 of NVDA" = tokens for send/sell/withdraw/lock/unlock; buy asks for dollars. Number after the asset without $ ("sell NVDA 250") asks "dollars or tokens?" with chips. all/half as in the tester's report. Send and gift caps unchanged; token amounts are valued by price before the cap.
3. Any order, with or without the slash, both orders of amount/asset/recipient; names and aliases (longest first, "S&P 500", "US Treasuries"); fillers and lead-ins by fixed lists; every word must be a piece or on that command's list; weak verbs act only when complete; "send me"/"lend me" never act. Trailing punctuation, NBSP, zero-width at word edges, full-width slash, "/ send", "to:", "please /send".
4. Plain verbs for every command, plus balance / positions / help / cancel / yes ("Use the Confirm button on the card").
5. Drafts as in the contract: any order, several pieces at once, extra filler, one question at a time; an error repeats the question and keeps the draft; cancel clears; a new command replaces. Address/ID/@name alone with no draft: "What do you want to send, and how much?" draft with that recipient.
6. A message starting with "/" (after cleaning) NEVER returns null. A message holding a 0x address or SD- id plus an action verb never returns null: ask or explain in code.
7. Text of the result for typed addresses must hold exactly that address for usePlan; nothing else may supply it.
8. buildCalls refusals must be true and useful (state what is in the wallet and the vault). leadIn must not say "Here is a card" for a refusal.
9. positionsView includes wallet holdings. /unlock lists locked assets only, /sell vault assets only. USDC is not labelled invest only. Loading: kind "note" "Still loading your balances..."; failed chain read: an error saying balances could not be read, never zeros.
10. Every starter and follow-up action chip must be a complete command or open a code question (none may depend on the AI). "Set up a weekly buy" and the sell card's "Or borrow X instead" included (add /weekly or a code question for recurring buys).
Convert cases.mjs into unit tests: 100% of must-not-act cases and all must-act classes. Add your own holdout of at least 60 unseen messages written AFTER implementation and report its raw first-run score.

## Package B: the app
Files: web/components/chat/*, web/lib/useTx.ts, web/lib/usePortfolio.ts (an error flag only), web/components/ui.tsx only if a Button guard belongs there, web/app/globals.css.
1. DOUBLE SEND FIRST: useTx.run must ignore a second call while one is running, with a synchronous ref set before any await and cleared in finally; the same in the card's Confirm. Also cover two different components: a module-level lock per connected address so two cards or a page and the chat cannot send at once. Tests that call run twice in one tick and during capabilities. PR #97 (unmerged) also edits useTx: keep your change small and local.
2. Dock uses interpret() for every message; the draft lives in state per wallet, survives close, cleared on wallet change and Clear. Nothing that interpret answers is fetched. While balances load, keep the message and answer when ready instead of "try again", without sending it to the AI.
3. History per the contract, stored as {v:2,msgs}. From an old stored array keep receipts only. Card outcome is recorded on sign, close, replace, expire, refuse. Header on every request; on code "refresh" put the text back in the box, remove the added message, show "Stackday was updated" with a Refresh button. On any failed request restore the text and offer Retry. On 401 refresh the session and show sign in.
4. Menus: highlight changes on pointer MOVE only, never because a list appeared under the mouse. Touch: pick on click/tap so lists scroll. Commands without arguments run on one Enter. Menu opens after leading spaces. Focus returns to the box after a card finishes. After Clear the tiles come back (receipts stay in Activity).
5. A lead-in line appears only with a real card; a refusal card replaces it. RPC failure: usePortfolio exposes `failed`; dock and cards show "Could not read your balances" with Retry, never zeros.
6. React hydration error #418: trace it; fix if it is in your files, else report the exact source.

## Package C: the server and the AI
Files: web/lib/chat/{agent,model,version,history}.ts and tests, web/app/api/chat/route.ts, web/lib/chat/security.test.ts, docs/features/CHAT-AND-GIFTS.md.
1. Version gate and history cleaning per the contracts. Server backstop: a latest message that starts with "/" after trimming invisible characters is answered 409 and never reaches the model.
2. Portfolio goes in a second system block after the cached one ("read by the app; the person did not send this"), never in the user's message. No usernames or gift text in it. Earlier addresses read "(address hidden by the app)".
3. Failed, refused, tainted and recipient refusals return kind "failed" so they never enter history. Outcomes: server writes "[App: the send card was signed]" etc. from the enum; the prompt says only these lines say what happened.
4. The prompt: shorter; sends and gifts are normally handled by the app before the AI; the AI asks who/how much in one line and tells the person they can type it in one message like `send 1$ SPCX to @name`. Keep all safety rules. Escape `</untrusted` inside untrusted text.
5. Errors: credit exhausted, 402, 429 (minute vs daily), 529, timeout, limiter outage, refusal each say the true thing and never tell the person to clear the chat for a billing problem. No secrets in messages.
6. Keep: one intent, strict schemas, taint flag, no forced tool_choice. Tests for all, including old-client requests, outcome injection (unknown enum refused), poisoned history, and that no address or username reaches the model.

# ROUND 2 (binding; overrides anything above that conflicts)
The independent retest (scratchpad/lang2) found wrong-amount, wrong-recipient and opposite-action cards. Simplify: whitelist of shapes, drop on doubt, the model cannot act.

## R2-A (commands, grammar, recipient, stated, buildCalls)
1. Numbers: "," only as a true thousands separator (first group 1 to 3 digits not starting with 0, then groups of exactly 3, optional .decimals). "0,050", "1,5", "1.000,50", "1e3", "5k", number words: refuse with "Write the amount like 5$ or 0.5". intent.ts must not strip other commas.
2. No fractions or "whole", "half", "share(s)", "a/an" as amounts. Percent needs %. "all" only as a lone word directly before or after the asset, never with "except", "but", "of my ... not".
3. Verbs: one fixed strong list per action. Remove every weak verb (get, put, take, give, move, add, make, wire, collect, dump, cash...). Keep: buy, purchase, sell, send, transfer, pay (send only with explicit recipient), gift, borrow, repay, lock, unlock, withdraw, lend, earn, unlend, weekly. Unknown word, "out", "back", "instead", a second verb: no card. Lead-ins only: please, pls, "can you", "could you", "i want to", "i would like to". Never "would you". A filler "of", "worth of", "to", "from", "for", "against", "in", "my", "the" is allowed only in its grammatical slot.
4. Recipient: any word after "to" that is not the explicit token refuses the whole order, even when another token is present. Two recipient-like things (explicit or bare) refuse.
5. Drafts: an answer may contain ONLY missing pieces (plus fillers in slot). Anything else drops the draft and says "I dropped that order. Nothing was prepared. Start again when ready." That includes any negation, correction word (no, not, actually, sorry, wrong, instead, change, wait, stop, dont, cancel), a piece that is already filled (different or same kind), another verb, a second recipient. A malformed missing piece (typo in an address, 0 amount) keeps the draft and repeats the question, naming the pieces so far ("Send 1$ of SPCX to ?"). EVERY question restates the order so far, including the full @name or short address. Info commands keep the draft. "send 2 nvda" over the cap: say so and drop.
6. ID and @name sends need a confirmation like addresses: the plan sets confirmSuffix to the last 4 characters of the SD- ID (shown on the card next to the name) for sends and gifts. B renders it.
7. The same orders typed as common plain questions are answered in code as info where safe: "whats my balance", "how much money do i have", "nvda price".
8. Invisible/odd slashes: all in the report. Keep every safety property that held. Performance linear.
9. Delete stated.ts/typed.ts-style model checks once R2-C removes model actions.
Tests: every example in the retest report, all of lang2/msgs.mjs as regression with expectations reviewed one by one, and a generator-based property test: for at least 50,000 generated orders and drafts, card pieces equal exactly the pieces typed in the last uninterrupted order, else no card.

## R2-C (agent, tools, route, model, history, typed, version)
1. Remove ALL action tools from the model. It has read tools and text only. An intent can never come from the server; the response has no intent field; the client ignores one. Remove the model guards and their tests, keep tests that no tool_use of any action name yields anything.
2. When someone wants an action in words the app did not understand, the model answers with ONE example line to type (from a fixed list of example formats in the prompt, never with an address or a person's name filled in). The client may turn an exact known example into a chip only if interpret() of it is an info or an ask, never a complete card.
3. Keep: version gate (raise CHAT_CLIENT to 3), history cleaning, outcomes, errors, chain.ts, portfolio block. Hide the remaining address/ID spellings from the report. After research text, nothing changes since the model cannot act.
4. Update the prompt, docs/features/CHAT-AND-GIFTS.md and docs/ANCHOR.md row 18: cards are built in code from what the person types; the AI explains and shows what to type.

# ROUND 3 language (binding; overrides R2-A where it conflicts)
1. Crash: every lookup by typed text uses Object.hasOwn or a Map ("constructor", "/__proto__", "$toString"...). Test them all.
2. Did-you-mean: only when exactly ONE word follows "to" and ends the order; never for user/username/id/address/wallet/not/and or an ID missing its dash (that says "Did you mean SD-XXXX...?").
3. No silent cut: text over the limit is refused whole, never sliced, then read.
4. Labels from a fixed list directly before an EXACT recipient token are allowed: address, this address, wallet, wallet address, id, stackday id, user, username (@name for user/username, 0x for address/wallet, SD- for id). Anything else after "to" still refuses.
5. After the asset: stock, stocks, token, tokens, coin, coins, share, shares (never as an amount by themselves; "a share"/"whole share" still refuse). "shares/tokens" with a bare number means tokens; with $ dollars.
6. "$10 in apple", "5 dollars in nvda": in = of, only for a dollar amount directly before and an asset directly after, in buy/send/gift.
7. Recipient in the middle: send/gift/pay AMOUNT to R ASSET, ASSET to R AMOUNT, R AMOUNT ASSET, AMOUNT R ASSET, "to R send AMOUNT ASSET". Exactly one of each piece.
8. Dollars with no asset on send/pay/withdraw: keep the pieces, ask which, USDC chip first.
9. Openings, at most one or two from a fixed list at the very start: hey, hi, hello, ok, okay, yes, please, pls, kindly, just, i want to, i wanna, i need to, i would like to, i'd like to, let's, can you, can u, could you, help me. A trailing "?" is accepted ONLY with can you/can u/could you. Never would/should/will. Endings: now, please, pls, thanks, thank you, for me (buy only). No scheduling word (today, tomorrow, later).
10. "send 1$ of any token to R": keep amount and R, ask which asset with chips. 
11. Light punctuation between pieces ("send:", "-", "->", "=>") refuses with a clear example line using the person's own pieces, unless trivially a separator right after the verb (":"). "5$nvda" and "$1 worth SPCX", "NVDA worth $1" accepted.
12. Typos of a verb (edit distance 1, or a swap, length 4+) or a ticker/name (distance 1, length 4+): NO card; code answers "Did you mean: <whole order corrected>?" with one chip that puts the corrected text in the box or sends it through interpret. The chip must be an exact order built from typed pieces; amount and recipient are never altered. Short verbs/tickers (bu, sel, bye): error with the example.
13. Other: "buy me 50$ of nvda", "buy nvda with 50 usdc" / "using 50$" (dollars), "borrow $20 on my apple", "... with nvda as collateral", "lock 50% of my nvda as collateral", "repay everything", "pay back", "earn interest on $20", "earn all", "each week", "50 percent", "send from my wallet/vault 5 usdc to R", "deposit" stays out (explain in one line). "/borrow aapl 20", "/buy tsla 40" ask ONLY "dollars?" with one chip "20$" keeping all pieces.
14. Drafts: a single unknown word that is not a correction, negation, verb, or filled piece keeps the draft and repeats the question with the order so far (a possible name: "Type @maria"). Nothing else changes. Draft with at > now is expired. "sell all" then "nvda" keeps "all".
15. Errors: one plain example using the person's own pieces, never the technical usage line with | and brackets. Anything starting with an action verb and not understood gets that in code, never the AI. "my loans", "how much nvda do i have" are info.
16. Zero wrong cards remains the gate: rerun the tester's attack files (scratchpad of this session: b11b0730-40fc-41b2-8f7e-2a85f0f509e2/scratchpad a.txt b.txt c.txt run.mjs attack2.mjs att3.mjs att4.mjs att5.mjs) and extend the property test to every new shape.

# ROUND 4 (November 30, 2026, branch gg/chat-fix; overrides the rounds above where they conflict)
1. Reverses round 3 item 14: in a draft, ANY word that is no piece, no "yes" and no command drops the order ("chodo", "nicht", "scam"). A possible name gets: "I dropped that order... If "maria" is a name, type the whole order again with @maria in it."
2. An example ("Type it like this: ...") shows only pieces that were typed. When a stand-in would be needed (an amount that cannot be used, no asset, no weeks), it says "Type /help to see how to write each order." instead. A last check in interpret() leaves out any example holding an amount or a person that was not typed.
3. An opening word may be followed by one comma ("hey, buy ..."); any other punctuation before the verb prepares nothing ("could you ,lend 0.5").
4. The chat is on only when the app's CHAIN_ID is Base Sepolia (CHAT_ON in web/lib/chat/version.ts): no dock otherwise, and POST /api/chat answers 403 code "off" before anything else.
