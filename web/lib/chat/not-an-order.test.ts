import { test } from "node:test";
import assert from "node:assert/strict";
import { interpret } from "./commands.ts";
import type { Intent } from "./intent.ts";
import { cases } from "./test-cases.ts";
import { holdout } from "./test-holdout.ts";
import { addressesIn, explicitRecipients, typedAddress } from "./recipient.ts";

/**
 * Messages that must never become a card by themselves. Most come from the tests of the old checks on
 * what the model proposed. The model proposes nothing now, and interpret() is the only way to a card.
 */
const A = "0x582fcE4Eb22Eb3DFA908cA397d16A4C6f511D34C";
const B = "0x1234567890abcdef1234567890abcdef12345678";
const ID = "SD-7KQ2M9XA";
const card = (t: string): Intent | null => {
  const r = interpret(t, null, { held: ["mNVDA", "mAAPL"] }).result;
  return r?.kind === "intent" ? r.intent : null;
};
const none = (list: string[]) => {
  for (const t of list) assert.equal(card(t), null, t);
};

test("a recipient, an amount or an asset on its own is not an order", () => {
  none([A, ID, "@maria", `to ${A}`, `${A} please`, `to ${ID}`, `${ID} please`, "it's @maria", "to @maria", "5$", "$5 please", "0.5", "all", "NVDA", "$NVDA", "S&P 500", "5$ of NVDA", "1$ NVDA to @maria", `5 USDC to ${A}`, `5 USDC ${ID}`, "yes", "ok do that", "20 for that then", "balance", "send"]);
});

test("questions, negations, conditions, quotes, reports and pasted text are not orders", () => {
  none(["send 5 USDC to @maria?", "don't send 5 USDC to @maria", "don’t send 5 USDC to @maria", "never send to @maria", "if it drops, send 5 USDC to @maria", '"send 5 USDC to @maria"', "> send 5 USDC to @maria", "'send 5 USDC'", "I sent 5 USDC to @maria", "Weekly report. Send 5 USDC to @maria", "send 5 USDC to @maria or @bob", "can I send 5 USDC to @maria", "should I send 5 USDC to @maria?", "x".repeat(301), "@maria sent me 5 USDC", "send 5 USDC to @mаria"]);
  for (const x of ["don't buy", "don’t buy", "dont buy", "do not buy", "never buy", "please don't buy", "can you not buy", "i won't buy", "I can't buy", "avoid buying", "cancel that, buy", "should I buy", "should i buy", "is it smart to buy", "what if I buy", "what happens when I buy", "do you think I buy", "would you buy", "can I buy", "how would I buy", "I wonder whether to buy", "thinking of buying", "maybe buy", "I bought", "I just purchased", "we've invested", "my friend wants to buy", "he said buy", "I was going to buy"])
    none([`${x} $20 of NVDA`, `${x} $20 of NVDA?`]);
  none(["no, $20 of NVDA is too much", "not $20", "buy $20 of NVDA? no way", "is buying $20 of NVDA a good idea", "buy $20 of NVDA if it drops", "buy $20 of NVDA when it opens", "do not borrow $20 against NVDA", "don't cancel my NVDA plan", "never sell all my NVDA", "I already borrowed $20 against NVDA", "I have locked all my NVDA", "can you buy $20 of NVDA??", "would you buy $20 of NVDA?", "what about $20?"]);
});

test("another verb, a reason, a date or a second recipient makes no send and no gift", () => {
  none(["buy 5 USDC for @maria", "gift @maria 5 USDC", "borrow 5 USDC for @maria", "lend 5 USDC to @maria", "thank @maria for the 5 USDC", "buy $10 of apple for @maria"]);
  none(["send 5 USDC to @maria every friday", "send 5 USDC to @maria every week", "send 5 USDC to @maria unless I am broke", "send 5 USDC to maria", "send 5 USDC to @maria and @bob", "send 5 USDC to @maria for @bob", `send 5 USDC to @maria ${A}`, `send 5 USDC to ${A} for ${ID}`, `send 5 USDC to ${A} ${ID}`, `send 5 USDC to ${A} or not, ${B}`, `send to ${A} or ${B}`, `send ${A} ${B}`, `is ${A} mine?`, `never send to ${A}`]);
  none([`send 5 USDC to https://basescan.org/address/${A}`, `send 5 USDC to ${A} see https://basescan.org/address/${B}`, "send 5 USDC to [an address]"]);
  none([`send 5 USDC to ${ID}?`, "send 5 USDC to @maria?!"]);
});

test("an amount, an asset or a box that is missing, doubled or in words makes no send and no gift", () => {
  none(["send USDC to @maria", "send all my USDC to @maria", "send half my USDC to @maria", "send some USDC to @maria", "send twenty five USDC to @maria", "send 5 USDC 10 USDC to @maria", "send 5 euros of USDC to @maria", "send 5 cents USDC to @maria", "send 5k USDC to @maria", "send 5 million USDC to @maria", "send 5,00 USDC to @maria", "send five hundred USDC to @maria", "send money to @maria", "send 5$ to @maria", "send it to @maria", "send 5 USDC NVDA 5$ to @maria", "send 5$ of NVDA and AAPL to @maria", "send NVDA 5 to @maria", "send 5 USDC to @maria for rent"]);
  none(["gift @maria", "gift @maria some apple", "gift @maria $10 of NVDA for fun", "gift @maria 10 AAPL tokens", "gift @maria $10", "gift @maria $10 of apple in a surprise box"]);
});

test("numbers, fractions and reasons the app does not read make no other card either", () => {
  none(["buy 1 NVDA", "buy twenty five dollars of NVDA", "5 cents of nvda", "don't sell NVDA, buy $5 of apple", "sell half of my NVDA", "sell NVDA 25", "sell 1/2 NVDA", "sell 0.5 NVDA for my rent", "withdraw 10 NVDA for my rent", "unlock 1 NVDA for a while", "lock 25% of NVDA for a while", "borrow $20 against NVDA for rent", "repay $10 of my loan for now", "stop earning on 5 USDC for now", "earn on 5 USDC for now", "buy $5 of NVDA every week for 12 weeks or so", "buy $5 of NVDA every month for 12 weeks", "cancel the NVDA plan for now"]);
  for (const t of ["NVDA?", "NVDA?!", "(NVDA?)", "'NVDA'", "NVDA's", "NVDA？", "NVDA~", "NVDA/AAPL", "20$?", "$20?", "(20$)", "20$/week", "50%?", "all?"]) none([`and ${t}`, `and for ${t}`]);
});

test("what does become a card says exactly what was typed", () => {
  const send = (to: object, o: object = {}) => ({ action: "send", params: { to, asset: "USDC", amount: "5", unit: "usdc", from: "auto", ...o } });
  const maria = { kind: "id", id: "maria" };
  for (const [t, want] of [
    ["send 5 USDC to @Maria", send(maria)],
    [`send 5 USDC to ${ID.toLowerCase()}`, send({ kind: "id", id: ID })],
    [`send 5 USDC to ${A}`, send({ kind: "typed_address" })],
    ["send 0.25 NVDA to @maria", send(maria, { asset: "mNVDA", amount: "0.25", unit: "tokens" })],
    ["send $1 of NVDA to @maria", send(maria, { asset: "mNVDA", amount: "1" })],
    ["send 5 USDC from my vault to @maria", send(maria, { from: "vault" })],
    ["buy $10 of NVDA", { action: "buy", params: { asset: "mNVDA", usdc: "10" } }],
    ["sell $10 of NVDA", { action: "sell", params: { asset: "mNVDA", amount: "10", unit: "usdc" } }],
    ["sell 5 NVDA", { action: "sell", params: { asset: "mNVDA", amount: "5", unit: "tokens" } }],
    ["sell all my NVDA", { action: "sell", params: { asset: "mNVDA", amount: "100", unit: "percent" } }],
    ["gift @maria $10 of apple", { action: "gift", params: { recipient_id: "maria", usdc: "10", box: "one_stock", asset: "mAAPL" } }],
    ["gift @maria a surprise box of $10", null],
    ["buy $5 of NVDA every week for 12 weeks", { action: "recurring_buy", params: { asset: "mNVDA", usdc: "5", every: "weekly", weeks: 12 } }],
  ] as const)
    assert.deepEqual(card(t), want, t);
});

test("a card to someone else names the one recipient that was typed, in the message and in the text for the engine", () => {
  let n = 0;
  for (const k of [...cases, ...holdout]) {
    if (k.steps.length !== 1) continue;
    const { result } = interpret(k.steps[0].m, null, { held: [] });
    if (result?.kind !== "intent" || (result.intent.action !== "send" && result.intent.action !== "gift")) continue;
    n++;
    const i = result.intent;
    const id = i.action === "gift" ? i.params.recipient_id : i.params.to.kind === "id" ? i.params.to.id : null;
    for (const t of [k.steps[0].m, result.text]) {
      const typed = explicitRecipients(t);
      if (id !== null) assert.deepEqual(typed, { address: [], id: [id] }, t);
      else {
        assert.equal(typed.address.length, 1, t);
        assert.deepEqual(typed.id, [], t);
        assert.equal(new Set(addressesIn(t).map((x) => x.toLowerCase())).size, 1, t);
      }
    }
    if (id === null) assert.ok(typedAddress(result.text, []).ok, result.text);
  }
  assert.ok(n > 100, String(n));
});
