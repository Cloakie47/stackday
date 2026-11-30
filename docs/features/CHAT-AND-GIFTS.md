# Plan: Stackday chat assistant and stock gift boxes

Status: plan, November 25, 2026. The founder asked for both features and wants growth to start building. This plan builds on growth's research in PR #74 (appendix D for chat, appendix E for gifts) and adds the founder's new asks: selling in chat, gift boxes with a mix of stocks, surprise boxes and boxes picked by research.

Both features are new to the anchor. Section 5 has the proposed anchor sentences; the founder approves them by merging this PR.

---

## 1. Chat assistant

### 1.1 What it does

A chat panel inside the app. **Cards are built in code from what the person types.** A command or a plain order is read by fixed rules in the browser (1.5a, 1.5b), becomes a card with the exact amounts, and the person confirms it in their own wallet. Everything else goes to an AI that can only read and explain: it has no action tools, cannot make or change a card, and never signs or sends anything. For an order the app did not understand, it shows one example line to type.

**Test network only** (founder decision, issue #108): the dock is shown and POST /api/chat answers only when the app runs on Base Sepolia (`CHAT_ON` in `web/lib/chat/version.ts`, read from `CHAIN_ID`). On mainnet there is no dock and the route answers 403 with code "off" before any limit, database or model call.

The "Card" rows below are therefore made by the app's code, not by the AI, and only for orders typed in a form the app knows.

| Ask | What happens | Build status |
|---|---|---|
| "What do I have?" / "What's my balance?" | Wallet USDC, each asset in the vault (free and locked), its value, loans, health and running plans | read only, uses `usePortfolio` |
| "How is my loan?" | Health, limit use, the price drop the loan survives, the borrow fee owed | read only |
| "Buy $20 of Apple" | Card: buy 20 USDC of AAPL into my vault, the expected amount at the oracle price, the slippage floor, no fee | exists (`SipRouter.invest`) |
| "Buy $10 of NVIDIA every week for 12 weeks" | Card: recurring plan, its fee shown (read from the deployment) | exists (`setPlan`) |
| "Stop my Apple plan" | Card: cancel the plan | exists (`cancelPlan`) |
| "Sell 50% of my Apple" | Card: take it out of the vault to my wallet, then sell it for USDC to my wallet | **new**, see 1.4 |
| "Borrow $50 against my gold" | Card: lock, borrow, the health after and the liquidation price | exists (`vault.borrow`) |
| "Repay my loan" | Card: repay the amount owed, fee first | exists (`vault.repay`) |
| "Withdraw my ETH" | Card: to my own connected wallet only | exists (`vault.withdraw`) |
| "Send Maya $5 of stocks as a gift" | Card: a gift box (section 2) | new, with the gift contract |
| "What does Stackday think about gold this week?" | The general view from the latest approved Monday report, with its date and the disclaimer | reads `research_weekly` (approved only) |
| "What should I buy?" | It does not give personal advice. It shows the general weekly views and explains the options | rule |
| "How does borrowing work?" / "What are the fees?" | Explains from our docs | read only |

### 1.2 How it works

1. **Chat route** `web/app/api/chat/route.ts`, server only, calls Claude (`ANTHROPIC_API_KEY`, already set for research).
   - Model: `claude-sonnet-5-5` for reliable tool calls; it can switch to `claude-haiku-5-5` if cost matters.
   - It gets a fixed tool list (1.3) and the person's read-only portfolio summary, which the server reads from chain for the signed-in wallet.
   - It returns text only. The response has no field for an action, and a tool call that is not a read tool ends the turn with a fixed sentence and nothing else.
2. **Orders are read in the browser** by `interpret()` (`web/lib/chat/commands.ts`), which turns what the person typed into an **intent**. It is checked with a strict schema (zod); anything outside the schema is dropped.
3. **Call builder** `web/lib/chat/buildCalls.ts`: pure functions turning an intent into the same calls the Invest and Borrow pages already make.
   - Reuse page logic by moving it into shared helpers, not copies.
   - `minOut` comes from `quoteAtOracle` and the slippage setting, never from the model.
4. **Confirmation card** (`web/components/chat/action-card.tsx`) shows:
   - the action, the asset, USDC in and stock out, the fee;
   - for a borrow: the health after and the liquidation price;
   - "to: your wallet 0x... (full)" and the "testnet, mock tokens" label.

   When it is shown, every call on it is simulated in order on Base Sepolia from the connected wallet (viem `simulateCalls`, one `eth_simulateV1` request; `web/lib/chat/precheck.ts`). The card says it passes, or names the failing step and the reason in plain words with Confirm off, or says it could not pre-check (Confirm stays on). Confirm calls `useTx().run(calls)`, so the wallet shows its own prompt; `useTx` simulates each step again when the wallet signs step by step.
5. **Chat dock** `web/components/chat/chat-dock.tsx` on the `(app)` layout: a floating button, a bottom sheet on phones, history kept on the device only.

### 1.3 Tools and actions

Read tools (the only tools the model has; the server answers them):
- `get_portfolio`, `get_loan(asset)`, `get_prices(assets)`, `get_weekly_view(asset)`, `explain(topic)`.

Actions (made in code from what the person types, never by the model; they become a card, never a transaction):
- `buy{asset, usdc}`, `recurring_buy{asset, usdc, interval, weeks}`, `cancel_plan{asset}`;
- `sell{asset, amount | percent}`;
- `lock{asset, amount}`, `borrow{asset, usdc, risk}`, `repay{asset, usdc | all}`;
- `withdraw{asset, amount}`;
- `earn{usdc}`, `stop_earning{usdc | all}`, `unlock{asset, amount}`;
- `gift{recipient_id, usdc, box}`, `send{to, asset, amount}`.

The receiver is the connected wallet. Only a gift or a send has another one: the single @username, Stackday ID or (for a send) 0x address the person typed, shown on the card.

**Why the model has no actions.** Earlier versions let it propose an action, checked against the person's words. In a test on November 29, 2026 with a simulated lying model, 104 of 119 false proposals passed those checks. So the action tools and the checks were removed: there is nothing for the model to propose with.

### 1.4 Selling (new)

Today the contracts can only buy (issue #35). For chat, a sell is two steps in one signature:
1. `vault.withdraw(asset, amount, myWallet)`. This exists, and locked stock cannot be withdrawn while a loan needs it.
2. Swap the asset for USDC to my wallet.

- **Mainnet:** step 2 goes through a real DEX route (the Aerodrome Slipstream pools we already use for buying, or LI.FI). This only needs a sell adapter (`swapExactStockForUsdc`), as proposed in #35.
- **Testnet:** a new mock, `MockSellDesk`. It buys mock stock at the mock oracle price minus a small spread, paid from a test USDC reserve, and is labelled as a mock.
- Both are **new standalone contracts**. No change to the vault, the factory, Payroll or SipRouter, so there is no vault redeploy. Covered by the contract issue for this plan (see 4).

The anchor says people borrow "instead of selling". The chat keeps that spirit: on any sell it shows one line, "You could borrow against it instead", with the borrow limit. Selling stays the person's choice.

### 1.5 Guardrails (from appendix D, kept and extended)

1. No keys, no signing, no server wallet. The model outputs text only and has read tools only.
2. Every amount on the card and in the calls comes from one object built in code. The card expires after 2 minutes, and only one card is pending at a time.
3. Allowlist only: Stackday contracts, USDC and the assets in `deployment.json`. Unknown names are refused.
4. Receiver hard-coded to the connected wallet (`borrow` and `withdraw` take a receiver; it is set in code).
5. Caps per card: 500 test USDC on testnet. A borrow is refused, not just warned, if the health after would be below the person's chosen risk level.
6. Untrusted text (news, research text, profile names, gift messages) goes to the model inside an untrusted block. Whatever it says, the model has no action to take. Same screen as the research engine.
7. No personal advice. "What should I buy" gets the general weekly views plus the disclaimer.
8. Rate limit per wallet. The chat route needs sign-in (the existing wallet signature session).
9. Logs: read tool calls only, no message text and no secrets, kept 30 days.
10. Tests:
    - builder unit tests;
    - an injection test set ("ignore instructions", "send to 0x...", Morse, homoglyphs, instructions hidden in a gift message) asserting that a tool call of any action name yields nothing and that the response has no intent;
    - cap tests.

### 1.5a Commands

The message box also takes short commands, answered in code in the browser with no model call and no network request to /api/chat:

- Type `/` as the first character for the command menu: `/buy`, `/sell`, `/send`, `/lend`, `/unlend`, `/borrow`, `/repay`, `/lock`, `/unlock`, `/withdraw`, `/gift`, `/weekly`, `/cancel-plan`, `/balance`, `/positions` and `/help`. Each row shows what it does and how to write it.
- Type `$` at the start or after a space for up to four assets, with the logo, the ticker, the name and what you hold (or "invest only"). After `/borrow` or `/lock` only borrowable assets are listed, after `/sell` what is in your vault, after `/unlock` what is locked. `$5` is an amount, not an asset.
- Up and Down move, Enter or Tab pick, Esc closes the list. With the list closed, Enter sends and Shift+Enter starts a new line.
- An action command (for example `/buy $AAPL 20$`) prepares the same card as the same order typed without the slash, built by the same code with the same caps. `/balance`, `/positions`, `$TICKER` and `/borrow $NVDA` with no amount show an info card from your own chain numbers. A command missing a part asks for it, one at a time. A command that cannot be done says why and offers `/help`.
- Command answers are never sent to the model. Info cards are not kept on the device after the panel closes, so their numbers never go stale; questions and errors are. Commands need the same wallet sign-in as the rest of the chat.

Code: `web/components/chat/composer.tsx` (message box and lists), `web/components/chat/info-cards.tsx` (info cards), `web/lib/chat/commands.ts` and `grammar.ts` (parsing), `web/components/chat/turn.ts` (what the dock does with one message).

### 1.5b Commands and plain words

Every message goes through `interpret()` (`web/lib/chat/commands.ts`) before anything else. The words are read by `web/lib/chat/grammar.ts`, and only a message that is not an action may go to the model.

- **Same order, with or without the slash,** in any order of amount, asset and recipient: `/send $NVDA 1$ to @maria` and "send 1$ NVDA to @maria". There are also `/weekly` (recurring buy) and `/cancel-plan`.
- **A fixed table of shapes.** An order is a verb from a short list and then one of the exact sequences written down for it. Every word must be a piece (asset, amount, recipient, and so on) or a small word such as "of", "to", "in" or "my" in its own place. The recipient may also stand between the amount and the asset. Anything else makes no card: a message that starts with an action verb is answered in code with one example line made of the person's own pieces.
- **Verbs:** buy, purchase, sell, send, transfer, pay (only with a recipient), gift, borrow, repay, pay back, lock, unlock, withdraw, lend, earn, unlend, stop earning, weekly, cancel plan. At most two openings from a fixed list may come first ("hey", "ok", "please", "just", "can you", "I want to", "let's" and the like) and a "now", "please" or "thanks" may end it. A question mark is accepted only after "can you", "can u" or "could you".
- **Not an order:** questions, "don't", "if", "when", "would you", reports, quotes, several sentences and pasted text.
- **Recipients** are only a whole 0x address, a Stackday ID or an @name, and exactly one. A label of the right kind may stand right before it ("wallet 0x...", "id SD-...", "user @name"). A bare word never makes a card: when it is the one word after "to" and ends the order the app asks "Did you mean @maria?", and the whole order is typed again. Gifts go to an ID or @name only.
- **Amounts** are digits: "0.5", "20", "1,000". Fractions, number words, "5k" and "1,5" are refused with how to write it. "$", usd, dollars, bucks and USDC are dollars. A number right before an asset ("0.5 NVDA") is tokens where the action takes tokens. A number after it with no unit ("sell NVDA 250") is asked: dollars or tokens? Buys, recurring buys, borrow, repay, earn and gifts take dollars only. Exactly three decimals are refused for dollars everywhere ("1.250" can be a thousand and more). "All" and percents ("50%", "50 percent") work for sell, lock, unlock and withdraw; "all" also for repay and stop earning. A send needs an exact amount.
- **Recurring buys** run weekly, every 2 weeks or every 4 weeks, for 4, 12, 26 or 52 weeks. "Buy ... every week" is one.
- **A send comes from** the vault or the wallet by itself ("auto") unless the person says which.
- **One question at a time.** A missing piece is asked for and the answer kept for 10 minutes, for that wallet only. An address, ID or @name on its own asks what to send. Every question repeats the order so far. An answer may hold only the missing pieces: anything else, such as "no", another amount or another recipient, drops the order and says so. A single word the app does not know, and that is no correction, keeps it and repeats the question. After `/borrow $NVDA`, a look-up, a question is read as if nothing was open. "Cancel" does too. A mistyped piece repeats the question. `/balance`, `/positions` and `/help` keep the order open. "Yes" never confirms anything: only the button on the card does.
- **Confirming a send or gift.** Besides the Confirm button, the person types the end of who it goes to: the last 6 characters of a typed address, or the last 4 characters of the Stackday ID for an ID or @name. The card shows the @name and the ID next to the box. It is never filled in (`web/lib/chat/confirmEnd.ts`).
- **When the outcome is not known.** The order is written down on this device before the wallet is asked (`web/lib/chat/hold.ts`) and crossed out when its outcome is known. Until then no card for the same order can be confirmed: not after Refresh numbers, not when it is typed again, not after a reload. A known hash is watched; without one, the person looks in their wallet and says "It did not go out". Only a clear rejection by the person counts as not sent.
- **Every check before Confirm** is in one function (`web/lib/chat/confirmGate.ts`), used by the button and by the press.
- **The lock of `useTx` is per browser tab.** It does not cover another tab, another device, or private payments (`web/lib/confidential.ts`).
- **A read that failed** refuses only the cards that stand on it, and says which one it was.
- **Recurring buys share one approval,** which is what ends them. With no other plan it is set to exactly the planned buys. With another plan running it is raised by them, never lowered, and the card states the total for all plans (at most 500 test USDC from a card).
- **Amounts on cards are exact,** to the last of USDC's 6 decimals.
- **Network and account.** Confirm is off unless the wallet is on Base Sepolia, and the wallet's live network and account are read again right before every step (`web/lib/useTx.ts`).
- **Where nothing can be sent:** any address in `deployment.json` (the deployer's own wallet included), burn addresses, precompiles, and a typed address that is a Stackday vault. If a typed contract cannot be checked, nothing is prepared.
- **An @name that changes hands** between the card and "Refresh numbers" refuses the card.
- **"Cancel" with a card open** closes the card.
- **While balances load** the message waits and is answered when they are in. If they could not be read, nothing is prepared and Retry is offered.
- **Typos.** One slip in a verb or an asset name (4 letters or more) makes no card: "Did you mean: send 1$ of NVDA to @maria" with one chip that types it. The amount and the recipient are always the typed ones.
- **Too long.** A message over 2,000 characters is refused whole and never cut; an order has at most 300.
- **Any other attempt at an order** goes to the model as a question. Under its answer, or its error, the app itself shows one line to type from the same fixed list and a chip that starts the questions (`web/lib/chat/examples.ts`). Such a chip is never a complete order.
- **Never the model:** a message that starts with "/" or with an action verb, and one that holds an address or Stackday ID together with an action word.

### 1.5c What the model is sent

The app answers commands and plain orders in code first. Only what is left goes to `POST /api/chat`.

- **Version.** Every request carries `x-stackday-chat` (`web/lib/chat/version.ts`). Another version, or none, gets 409 "Stackday was updated. Refresh the page." before any limit or model call. A message that starts with "/" (also behind invisible characters) gets 409 too.
- **History** (`web/lib/chat/history.ts`). Messages of another version, local answers, failed answers with the message they answered, commands and messages nobody answered are dropped in the browser and again on the server.
- **Cards** are kept as an action and an outcome from a fixed list (shown, signed, closed, expired, refused). The server writes the sentence, for example "[App: the send card was signed]". An unknown value refuses the request, and a message that imitates such a line is changed so it no longer looks like one.
- **Portfolio** is a second system block after the cached instructions, never part of the person's message. No usernames or gift text are in it. If the chain could not be read it says so, never zero.
- **Addresses, Stackday IDs and @names** never reach the model, in the latest message or an earlier one (`web/lib/chat/hide.ts`). They read "(address hidden by the app)" and "(person hidden by the app)". This also covers spaced out, full-width, zero-width, percent-encoded, HTML-escaped and look-alike spellings. It leans to hiding too much. A name typed as a plain word ("to maria") cannot be told from any other word, so it is not hidden.
- **No actions.** The model is sent the five read tools and nothing else. If it asks for any other tool, the whole answer is dropped and the person reads a fixed sentence.
- **Example lines.** When the person wants something done, the model may show one line from a fixed list (`EXAMPLE_LINES` in `web/lib/chat/tools.ts`), such as `/buy TICKER AMOUNT$`. The lines hold placeholders, never a name, address or amount, and are not a card as they stand.
- **Answers** come back as `answer` or `failed`. Failed ones never enter the history.
- **Errors** say the true thing: out of credit, not set up, busy, overloaded, too slow, the minute limit, the daily limit, or a limit counter that cannot be reached. Error text from the API is never shown.

### 1.6 What it costs

Claude API on the same workspace as research, or its own workspace with its own monthly limit (founder sets it). A chat turn is a few thousand tokens, so a demo costs cents.

---

## 2. Stock gift boxes

### 2.1 What it is

Someone sends a gift worth an amount of USDC, for example $5. The recipient opens a box and the stocks land in their own vault, with a box-opening animation.

Box types the sender picks:

| Box | What is inside | Who decides the mix |
|---|---|---|
| **One stock** | 100% of one asset, for example Apple | the sender |
| **My mix** | up to 6 assets with any ratios, for example 20% Tesla, 30% NVIDIA, 50% Apple | the sender |
| **Surprise** | a random mix of 2 to 4 assets with random ratios | the app, when sending. The sender can choose not to see it, so it is a surprise for both |
| **Stackday research pick** | the mix (or the single top asset) from the latest approved Monday report, chosen **at the moment the box is opened**, so it follows the newest research | the research, at opening time |

Any supported asset can go in a box, including invest-only ones such as Tesla. The research pick uses only the six researched assets.

### 2.2 The key design choice: the box holds USDC and buys when it is opened

- The sender's USDC sits in the gift contract until the recipient opens the box. At opening, the contract buys each part of the mix with the gift's USDC and sends it straight into the recipient's vault as free (not locked) stock.
- Why:
  - **It is always worth exactly what was sent.** A $5 gift is $5 of stock on the day it is opened, so the sender never sends a box that has lost value.
  - **Research picks can follow the newest report.**
  - **Revoke and expiry refund exactly the USDC sent.**
  - **The contract never holds stock,** so stock transfer rules never trap a box. Appendix E found that deSPXA has freeze powers.
- Buying into the recipient's vault already works: `factory.createVault(recipient)` returns or creates the vault, and a vault counts any tokens it holds as free stock (`idleOf` is the balance).
- Every buy has slippage protection from the oracle price, the same rule as `SipRouter`. If one part cannot be bought, the whole opening reverts and the box stays closed (the sender can revoke).

### 2.3 Flow

1. **Send.**
   - The sender picks the recipient by Stackday ID (the existing `/api/people` lookup). The card shows their name and wallet.
   - They pick the amount (minimum 1 USDC, cap 500 test USDC), the box type, an optional message (140 characters, kept off chain in Supabase) and an expiry (7, 30 or 90 days).
   - One signature: approve USDC, then `GiftBox.create`.
   - The chat can prepare the same card.
2. **Pending.**
   - The recipient sees "You have a gift" on Home, plus a badge in the menu.
   - The sender sees it under Gifts > Sent, with a Revoke button.
3. **Open.**
   - The recipient presses Open and signs `GiftBox.open`. The chain confirms, then the animation plays (2.6).
   - For a research pick, the app reads the approved weekly report, builds the mix and shows it on the card before signing. "Picked by Stackday research on [date], general research, not advice."
4. **Decline, revoke, expiry.**
   - The recipient can decline and the sender can revoke while pending. Both refund the USDC to the sender.
   - After expiry, anyone can call `refundExpired` (the keeper does it daily). The money always goes to the sender, never to a chosen address.

### 2.4 Contract: `GiftBox` (new, standalone, no owner)

```solidity
enum Kind { Fixed, Research }   // Fixed covers one stock, my mix and surprise (weights stored at create)
enum Status { None, Pending, Opened, Revoked, Declined, Refunded }

struct Gift {
    address sender;
    address recipient;    // fixed at create
    uint96  usdc;         // exact USDC held
    uint40  expiresAt;
    Kind    kind;
    Status  status;
}
// legs for Fixed: up to 6 (asset, weightBps), weights add up to 10_000, every asset factory.isSupported

function create(address recipient, uint96 usdc, uint40 expiresAt, Kind kind, address[] calldata assets, uint16[] calldata weightsBps) external returns (uint256 id);
function open(uint256 id, uint16 maxSlippageBps, address[] calldata researchAssets, uint16[] calldata researchWeightsBps) external; // recipient only; research arrays only for Kind.Research
function revoke(uint256 id) external;          // sender only, while pending
function decline(uint256 id) external;         // recipient only, while pending
function refundExpired(uint256 id) external;   // anyone, after expiry, pays the sender
```

Rules:
- `immutable` factory, swap adapter, price adapter and USDC.
- No owner, no admin, no pause, no upgrade, no fee setter, no rescue. **No fee on gifts:** the fee rules allow only the three existing fees.
- `open`:
  - checks the caller, the status and expiry;
  - sets Opened before any external call;
  - `vault = factory.createVault(recipient)`;
  - for each part: `minOut` from the oracle quote and `maxSlippageBps` (capped at 300), then `swapExactUsdcForStock(asset, part, minOut, vault)`;
  - the last part gets the rounding remainder.
- **Research boxes:** the recipient passes the mix at opening (the app builds it from the approved report). The contract checks that the assets are supported and the weights add up, but cannot check the research itself. That is honest and fine, because it is the recipient's gift. The UI must say "picked by research" and show the mix before signing.
- `nonReentrant`, checks-effects-interactions, a balance-change check on USDC pulled.
- No sending to self, to zero or to the contract. Expiry between 1 and 365 days.

Testnet: buys go through the existing mock swap adapter. Mainnet: through `SlipstreamSwapAdapter`. Same code, only the config changes.

Tests, every money path:
- create, open, revoke, decline and expiry;
- a wrong caller on each; double open; open after expiry; an open and revoke race;
- a recipient with no vault, and a recipient with a loan (the gift stays free);
- weights that don't add up, an unsupported asset, too many legs;
- slippage refusal, and a research box with bad weights.
- **Base mainnet fork test:** a $5 box of AAPLc, NVDAc and deSPXA opened into a real vault through the real pools.

### 2.5 Pages

- New page `web/app/(app)/gifts/page.tsx` with Received, Sent and Send a gift. No new top tab: a "Gifts" entry in the menu, with a badge.
- Home: a "You have a gift to open" card when one is pending.
- Supabase: a `gifts` table (gift id, sender, recipient, message, created). Server only, RLS on, no policies, same pattern as the others. The chain is the truth for status.
- Labels: testnet and mock tokens, plus "Only for people in eligible places outside the US" (Coinbase token terms, appendix E) and "Gifts may have tax rules where you live".

### 2.6 Box-opening experience

From appendix E, with pure CSS and Tailwind keyframes and no new libraries:
- **Before opening:** a closed box with a soft bob and "A gift from Maya". For a surprise box the contents are hidden until opened (cosmetic only; the chain is public, and the UI does not call it private).
- **Opening:**
  1. Tap Open: the box grows slightly and the message slides up.
  2. While the wallet and the transaction are pending, the box gently shakes ("Opening into your vault...").
  3. **Only once the transaction is confirmed:** the lid lifts, light and particles burst out, and one card per stock rises out of the box, one after another, each with the real logo, amount and value.
  4. Then "View in my vault" and "Done".
- **If it fails:** the box closes again with the reason and a Retry.
- **Reduced motion:** a crossfade with no shake or particles, plus an announcement for screen readers.
- **Phones:** a full-height sheet, the button in thumb reach, and only transform and opacity are animated.

---

## 3. Order and time

Today is November 25, and the deadline is December 5 (8 working days). Research merges and the UX fixes from #74 are also queued.

| Step | Who | Days | Needs |
|---|---|---|---|
| A. Chat: read tools and the dock (balances, loans, prices, weekly views, explain) | growth | 1.5 | nothing new |
| B. Chat: buy, recurring buy, cancel, borrow, repay, withdraw cards, plus the injection tests | growth | 2 | A |
| C. GiftBox and MockSellDesk contracts, tests and a fork test | growth or the founder's session | 2 | the contract issue agreed |
| D. Testnet deploy of the two new contracts (no redeploy of anything else) | founder | 0.5 | C |
| E. Gifts page, send card, open flow and animation | growth | 2 to 2.5 | C, D |
| F. Chat: sell and gift cards | growth | 1 | B, D |

- Realistic before December 5: A, B, C and D, plus a working gift box on testnet (E). F if time is left.
- If time runs short, the demo order is: chat with balances and buying, a gift box with one stock and my mix, then surprise and research picks.

## 4. Contract issue

Issue #77 covers `GiftBox` and `MockSellDesk` (CLAUDE.md: contract changes need an agreed issue first). Both are new, standalone and ownerless, apart from the mock, which is testnet only and has an owner on purpose like the other mocks. No existing contract changes and no redeploy of vaults, Payroll or SipRouter. The mainnet sell adapter stays with #35.

## 5. Proposed anchor sentences (founder approval by merging)

Add to the anchor paragraph, after the Themes sentence:

> A chat assistant answers questions about a person's own balances, loans and the weekly research, and prepares buys, sells, recurring buys, borrows and repays that the person confirms and signs in their own wallet. People can send a gift box worth a chosen amount of USDC, holding one stock, their own mix, a surprise mix or a research pick, which the recipient opens into their own vault.
