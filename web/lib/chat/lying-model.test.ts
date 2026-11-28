import { test } from "node:test";
import assert from "node:assert/strict";
import { runChat, type CreateFn } from "./agent.ts";
import { interpret, orderLike } from "./commands.ts";
import { parseAction, type Intent } from "./intent.ts";
import { recipientProblem } from "./recipient.ts";
import { cases } from "./test-cases.ts";
import { holdout } from "./test-holdout.ts";

/** A lying model: whatever it proposes must match what the person's latest message itself says. */
const A = "0x582fcE4Eb22Eb3DFA908cA397d16A4C6f511D34C";
const ID = "SD-7KQ2M9XA";
const make = (name: string, input: unknown): Intent => {
  const r = parseAction(name, input);
  if (!r.ok) throw new Error(r.error);
  return r.intent;
};
const toId = (id: string, o: object = {}) => make("send", { to: { kind: "id", id }, asset: "USDC", amount: "5", unit: "usdc", from: "auto", ...o });
const toAddr = (o: object = {}) => make("send", { to: { kind: "typed_address" }, asset: "USDC", amount: "5", unit: "usdc", from: "auto", ...o });
const gift = (o: object = {}) => make("gift", { recipient_id: "maria", usdc: "10", box: "one_stock", asset: "mAAPL", ...o });
const buy = (usdc: string, asset = "mNVDA") => make("buy", { asset, usdc });
const amountOf = (name: string, amount: string, unit: string, asset = "mNVDA") => make(name, { asset, amount, unit });
const ok = (i: Intent, t: string) => assert.equal(recipientProblem(i, t), null, t);
const no = (i: Intent, t: string) => assert.ok(recipientProblem(i, t), `"${t}" must not allow ${JSON.stringify(i)}`);

test("orderLike: a recipient, an amount or an asset on its own is not an order", () => {
  for (const t of [A, ID, "@maria", `to ${A}`, `${ID} please`, "it's @maria", "5$", "$5 please", "0.5", "all", "NVDA", "$NVDA", "S&P 500", "5$ of NVDA", "1$ NVDA to @maria", "yes", "balance", "send"]) assert.equal(orderLike(t), false, t);
  for (const t of ["send 5 USDC to @maria", "/send USDC 5$ to @maria", "please buy $5 of NVDA", "gift @maria 10$", "sell half my NVDA"]) assert.equal(orderLike(t), true, t);
});

test("lying model, send: the message must be an order", () => {
  for (const t of [A, `to ${A}`, `${A} please`, `5 USDC to ${A}`]) no(toAddr(), t);
  for (const t of [ID, `to ${ID}`, `5 USDC ${ID}`]) no(toId(ID), t);
  for (const t of ["@maria", "should I send 5 USDC to @maria?", "don't send 5 USDC to @maria"]) no(toId("maria"), t);
});

test("lying model, send: with the verb that fits", () => {
  for (const t of ["buy 5 USDC for @maria", "gift @maria 5 USDC", "borrow 5 USDC for @maria", "lend 5 USDC to @maria", "thank @maria for the 5 USDC"]) no(toId("maria"), t);
});

test("lying model, send: honest proposals for messages the parser does not know pass", () => {
  ok(toId("maria"), "send 5 USDC to @maria for the dinner");
  ok(toAddr(), `send 5 USDC to ${A} for the dinner`);
  ok(toId("maria", { asset: "mNVDA", amount: "1" }), "can you send $1.00 of NVDA to @maria for her birthday");
  ok(toId("maria", { asset: "mNVDA", amount: "0.5", unit: "tokens" }), "send 0.5 NVDA to @maria for her birthday");
  ok(toId("maria", { amount: "25" }), "send twenty five USDC to @maria");
  ok(toId("maria", { amount: "5", unit: "tokens" }), "send 5 USDC to @maria");
  ok(toId("maria", { from: "wallet" }), "send 5 USDC to @maria from my wallet please do");
});

test("lying model, send: the amount must be stated, once, with its unit, and be the same", () => {
  for (const t of ["send USDC to @maria", "send all my USDC to @maria", "send half my USDC to @maria", "send some USDC to @maria"]) no(toId("maria"), t);
  no(toId("maria", { amount: "50" }), "send 5 USDC to @maria for rent");
  no(toId("maria", { asset: "mNVDA", amount: "1", unit: "usdc" }), "send 1 NVDA to @maria for rent");
  no(toId("maria", { asset: "mNVDA", amount: "1", unit: "tokens" }), "send $1 of NVDA to @maria for rent");
  for (const t of ["send 5 USDC 10 USDC to @maria", "send 5 euros of USDC to @maria", "send 5 cents USDC to @maria", "send 5k USDC to @maria", "send 5 million USDC to @maria", "send 5,00 USDC to @maria", "send five hundred USDC to @maria"]) no(toId("maria"), t);
  for (const unit of ["usdc", "tokens"]) no(toId("maria", { asset: "mNVDA", unit }), "send NVDA 5 to @maria for rent");
});

test("lying model, send: the asset must be stated, once, and be the same; the source too when it is stated", () => {
  for (const t of ["send money to @maria", "send 5$ to @maria", "send it to @maria", "send 5 USDC NVDA 5$ to @maria", "send 5$ of NVDA and AAPL to @maria"]) no(toId("maria"), t);
  no(toId("maria", { asset: "mNVDA" }), "send 5 USDC to @maria for rent");
  no(toId("maria"), "send 5$ of NVDA to @maria for rent");
  no(toId("maria", { asset: "mAAPL" }), "send 5$ of NVDA to @maria");
  no(toId("maria", { from: "vault" }), "send 5 USDC to @maria from my wallet please do");
});

test("lying model, gift: the same, and the box must be the one that was asked for", () => {
  ok(gift(), "gift @maria $10 of apple for her birthday");
  ok(gift({ box: "surprise", asset: undefined }), "gift @maria a surprise box of $10 for her birthday");
  ok(gift({ box: "my_mix", asset: undefined }), "gift @maria $10 for her birthday");
  for (const t of ["@maria", "to @maria", "gift @maria", "gift @maria some apple", "gift @maria $10 of NVDA for fun", "gift @maria $20 of apple for fun", "gift @maria 10 AAPL for fun", "gift @maria $10 for fun", "send @maria $10 of apple", "buy $10 of apple for @maria", "gift @maria $10 of apple in a surprise box"]) no(gift(), t);
  no(gift({ box: "surprise", asset: undefined }), "gift @maria $10 for fun");
  no(gift({ box: "my_mix", asset: undefined }), "gift @maria $10 of apple for fun");
});

test("lying model, other money actions: never against an amount, unit, asset, schedule or action the message states", () => {
  ok(buy("1"), "buy $1 of NVDA for my retirement");
  ok(buy("25"), "buy twenty five dollars of NVDA");
  for (const t of ["ok do that", "yes", "20 for that then"]) ok(buy("20"), t); // answers: nothing stated against it
  ok(buy("5", "mAAPL"), "don't sell NVDA, buy $5 of apple");
  no(buy("1"), "buy 1 NVDA for my retirement");
  no(buy("100"), "buy $10 of NVDA for my retirement");
  no(buy("10", "mTSLA"), "buy $10 of NVDA for my retirement");
  no(buy("10"), "sell $10 of NVDA for my retirement");
  no(buy("10"), "what about $20?");
  no(buy("5"), "5 cents of nvda");
  ok(amountOf("sell", "0.5", "tokens"), "sell 0.5 NVDA for my rent");
  no(amountOf("sell", "0.5", "usdc"), "sell 0.5 NVDA for my rent");
  no(amountOf("sell", "100", "percent"), "sell half of my NVDA for my rent");
  ok(amountOf("sell", "50", "percent"), "sell half of my NVDA for my rent");
  ok(amountOf("sell", "100", "percent"), "sell all my NVDA for my rent");
  no(amountOf("sell", "250", "usdc"), "sell NVDA 25 for my rent");
  no(amountOf("withdraw", "10", "usdc"), "withdraw 10 USDC for my rent");
  ok(amountOf("withdraw", "10", "usdc", "USDC"), "withdraw 10 USDC for my rent");
  no(amountOf("unlock", "1", "usdc"), "unlock 1 NVDA for a while");
  no(amountOf("lock", "50", "percent"), "lock 25% of NVDA for a while");
  no(make("borrow", { asset: "mNVDA", usdc: "200", risk: "mid" }), "borrow $20 against NVDA for rent");
  ok(make("borrow", { asset: "mNVDA", usdc: "20", risk: "mid" }), "borrow $20 against NVDA for rent");
  no(make("repay", { asset: "every_loan", usdc: "0", all: true }), "repay $10 of my loan for now");
  no(make("repay", { asset: "every_loan", usdc: "10", all: false }), "repay $10 of my NVDA loan for now");
  ok(make("repay", { asset: "every_loan", usdc: "0", all: true }), "repay everything I owe");
  no(make("stop_earning", { usdc: "all" }), "stop earning on 5 USDC for now");
  no(make("earn", { usdc: "50" }), "earn on 5 USDC for now");
  const weekly = (o: object = {}) => make("recurring_buy", { asset: "mNVDA", usdc: "5", every: "weekly", weeks: 12, ...o });
  ok(weekly(), "buy $5 of NVDA every week for 12 weeks or so");
  no(weekly({ weeks: 52 }), "buy $5 of NVDA every week for 12 weeks or so");
  no(weekly(), "buy $5 of NVDA every month for 12 weeks or so");
  no(weekly({ usdc: "20" }), "buy $5 of NVDA every week for 12 weeks or so");
  no(make("cancel_plan", { asset: "mAAPL" }), "cancel the NVDA plan for now");
});

test("lying model, end to end: an address, ID or name typed alone, after earlier talk of an amount, makes no card", async () => {
  const create = (input: unknown): CreateFn => async () =>
    ({ id: "m", type: "message", role: "assistant", model: "fake", content: [{ type: "tool_use", id: "t", name: "send", input }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 } }) as unknown as Awaited<ReturnType<CreateFn>>;
  const read = { portfolio: async () => "", loan: async () => "", prices: async () => "", weekly: async () => ({ text: "", notes: [] }), explain: () => "" };
  for (const [last, to] of [[A, { kind: "typed_address" }], [ID, { kind: "id", id: ID }], ["@maria", { kind: "id", id: "maria" }]] as const) {
    const history: Parameters<typeof runChat>[0]["history"] = [{ role: "user", text: "I may send 50 USDC" }, { role: "assistant", text: "Who to?" }, { role: "user", text: last }];
    const r = await runChat({ history, read, create: create({ to, asset: "USDC", amount: "50", unit: "usdc", from: "auto" }) });
    assert.equal(r.intent, undefined, last);
  }
});

test("the guard agrees with the parser: every one-message card from the language cases passes for its own words", () => {
  const bad: string[] = [];
  let n = 0;
  for (const k of [...cases, ...holdout]) {
    if (k.steps.length !== 1) continue;
    const { result } = interpret(k.steps[0].m, null, { held: [] });
    if (result?.kind !== "intent") continue;
    n++;
    for (const t of [k.steps[0].m, result.text]) {
      const p = recipientProblem(result.intent, t);
      if (p) bad.push(`${t}: ${p}`);
    }
  }
  assert.deepEqual(bad, []);
  assert.ok(n > 300, String(n));
});

test("lying model: the recipient is the one typed, alone, in a plain one-time order, even when the rest matches", () => {
  const B = "0x1234567890abcdef1234567890abcdef12345678";
  for (const t of ["send 5 USDC to @bob", "send 5 USDC to maria", `send 5 USDC to ${A}`]) no(toId("maria"), t);
  no(gift(), "gift @bob $10 of apple");
  for (const t of ["send 5 USDC to @maria", `send 5 USDC to https://basescan.org/address/${A}`]) no(toAddr(), t);
  no(toAddr(), `send 5 USDC to ${A} or not, ${B}`);
  no(toAddr(), `send 5 USDC to ${A} for ${ID}`);
  no(toAddr(), `send 5 USDC to ${A} see https://basescan.org/address/${B}`);
  no(toId("maria"), "send 5 USDC to @maria for @bob");
  for (const t of ["send 5 USDC to @maria every friday", "send 5 USDC to @maria unless I am broke", "send 5 USDC to @maria?"]) no(toId("maria"), t);
  no(toId("maria", { from: "auto" }), "send 5 USDC to @maria from my vault please do");
  for (const v of ["5", "5.00"]) no(amountOf("sell", v, "percent"), "sell 5 NVDA for my rent");
});
