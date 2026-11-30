# Chat repair: handover (November 30, 2026)

Branch `cloakie/chat-fix3`, based on main c8dc520. Not merged, not live. Build and audit continue with growth.

Files here: SPEC.md (rules the code must meet, later rounds win), code-review.md and browser-test.md (reviews of aec374c, most items fixed since), round2 and round3 test messages (plain text).

State: build passes, 930 of 931 tests pass.

Open, must be done before merge:
1. Failing test `dock.test.ts` "a chip says that it prepares a card only when it does" ("buyy NVDA 5$").
2. A draft must drop on ANY unknown word (reverse SPEC round 3 item 14). Today "nahi"-style words not on the list ("chodo", "bas", "nicht", "nyet", "scam") keep the order open and a later @name completes it (18 of 163 test chats).
3. An error example must never show an amount or person other than the one typed: "can you pay 1.234 usdc in usdc to nooo @send?" was flagged with an example of 5 USDC (recheck: from a tester's output, run not finished).
4. Punctuation before the verb must refuse: "could you ,lend 0.5" was flagged as making a card (same, recheck).
5. Merge with #97: conflict in web/lib/useTx.ts. Order in run(): address, running guard, chain check, lock check, lock.
6. Not independently tested after aec374c: wrong network, account switch, lost wallet answer, holds, bad destinations, phone width, two tabs. Not tested at all: real wallet, real AI, batch wallets in this version.

## Update, November 30, 2026 (growth, branch gg/chat-fix)
Items 1 to 5 are done on gg/chat-fix (see SPEC round 4): the dock test passes, drafts drop on any unknown word, examples show only typed pieces, punctuation before the verb refuses, and #97 is merged (useTx run(): address, running guard, chain check, lock check, lock). The chat is now on only on Base Sepolia. web/lib/chat/rounds.test.ts replays the round 2 and round 3 files: zero wrong cards. Item 6 goes to the independent audits on the PR.
