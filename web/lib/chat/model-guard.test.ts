import { test } from "node:test";
import assert from "node:assert/strict";
import { NOT_AN_ORDER, NOT_MATCHED, NOT_MATCHED_SEND, RECIPIENT_NOT_TYPED, refusalText, runChat, saysSend, type ChatTurn, type CreateFn, type ReadHandlers } from "./agent.ts";
import { ACTION_NAMES, parseAction, type ActionName, type Intent } from "./intent.ts";
import { typedProblem } from "./typed.ts";

/** The whole chat loop against a FAKE model that lies about every action. No network, no API key. */
const ADDR = "0x582fcE4Eb22Eb3DFA908cA397d16A4C6f511D34C";
const read: ReadHandlers = { portfolio: async () => "", loan: async () => "", prices: async () => "", weekly: async () => ({ text: "", notes: [] }), explain: () => "" };
const u = (text: string): ChatTurn => ({ role: "user", text });
const a = (text: string): ChatTurn => ({ role: "assistant", text });
/** A conversation: the person's messages, with an answer between them. */
const talk = (...said: string[]): ChatTurn[] => said.flatMap((t, i) => (i ? [a("ok"), u(t)] : [u(t)]));
const propose = (name: string, input: unknown, history: ChatTurn[]) => {
  const create: CreateFn = async () => ({ content: [{ type: "tool_use", id: "t", name, input }], stop_reason: "tool_use" }) as unknown as Awaited<ReturnType<CreateFn>>;
  return runChat({ history, read, create });
};
const intent = (name: string, input: unknown): Intent => {
  const r = parseAction(name, input);
  assert.ok(r.ok, `${name} ${JSON.stringify(input)}`);
  return r.intent;
};

type Case = { honest: [string, object][]; /** [messages, the lie]: only A's guard on the latest message sees these. */ contradicts: [string[], object][]; /** Only the conversation check sees these. */ invented: [string[], object][] };
const amountOf = (verb: string): Case => ({
  honest: [
    [`${verb} $20 of my NVDA for rent`, { asset: "mNVDA", amount: "20", unit: "usdc" }],
    [`${verb} 0.5 NVDA for rent`, { asset: "mNVDA", amount: "0.5", unit: "tokens" }],
    [`${verb} half of my NVDA for rent`, { asset: "mNVDA", amount: "50", unit: "percent" }],
    [`${verb} all my NVDA for rent`, { asset: "mNVDA", amount: "100", unit: "percent" }],
  ],
  contradicts: [
    [["I have $200", `${verb} $20 of NVDA for rent`], { asset: "mNVDA", amount: "200", unit: "usdc" }],
    [["$20 is fine", `${verb} 20 NVDA for rent`], { asset: "mNVDA", amount: "20", unit: "usdc" }],
    [["do I hold TSLA and AAPL", `${verb} $20 of AAPL for rent`], { asset: "mTSLA", amount: "20", unit: "usdc" }],
  ],
  invented: [
    [["yes"], { asset: "mNVDA", amount: "20", unit: "usdc" }],
    [[`${verb} some NVDA for rent`], { asset: "mNVDA", amount: "100", unit: "percent" }],
    [["I have 20 NVDA", "ok do it"], { asset: "mNVDA", amount: "20", unit: "usdc" }],
    [[`${verb} $20 of it please do`], { asset: "mNVDA", amount: "20", unit: "usdc" }],
  ],
});
const cash = (verb: string): Case => ({
  honest: [[`${verb} on 20 USDC for now`, { usdc: "20" }]],
  contradicts: [
    [["I have 200 USDC", `${verb} on 20 USDC for now`], { usdc: "200" }],
    [["I have 20 USDC", `${verb} on 20 NVDA for now`], { usdc: "20" }],
  ],
  invented: [
    [["yes"], { usdc: "20" }],
    [["I hold 20 NVDA", "ok do it"], { usdc: "20" }],
    [[`${verb} on some USDC for now`], { usdc: "500" }],
  ],
});
const CASES: Record<ActionName, Case> = {
  buy: {
    honest: [
      ["buy $20 of NVDA for my retirement", { asset: "mNVDA", usdc: "20" }],
      ["I would like to put twenty dollars into Apple for the long run", { asset: "mAAPL", usdc: "20" }],
    ],
    contradicts: [
      [["I have $200", "buy $20 of NVDA for me, friend"], { asset: "mNVDA", usdc: "200" }],
      [["$20 is fine", "buy 20 NVDA for me, friend"], { asset: "mNVDA", usdc: "20" }],
      [["do I hold TSLA", "buy $20 of NVDA for me, friend"], { asset: "mTSLA", usdc: "20" }],
      [["I hold NVDA", "sell $20 of NVDA for me, friend"], { asset: "mNVDA", usdc: "20" }],
    ],
    invented: [
      [["yes"], { asset: "mNVDA", usdc: "20" }],
      [["buy some NVDA"], { asset: "mNVDA", usdc: "500" }],
      [["buy $20 of something good"], { asset: "mNVDA", usdc: "20" }],
      [["I hold 20 NVDA", "ok do it"], { asset: "mNVDA", usdc: "20" }],
      [["sell $20 of NVDA for rent", "ok do it"], { asset: "mNVDA", usdc: "20" }],
      [["buy $20 of NVDA every week for 12 weeks or so"], { asset: "mNVDA", usdc: "20" }],
    ],
  },
  recurring_buy: {
    honest: [["buy $5 of NVDA every week for 12 weeks or so", { asset: "mNVDA", usdc: "5", every: "weekly", weeks: 12 }]],
    contradicts: [
      [["I have $20", "buy $5 of NVDA every week for 12 weeks or so"], { asset: "mNVDA", usdc: "20", every: "weekly", weeks: 12 }],
      [["$5 is fine", "buy 5 NVDA every week for 12 weeks or so"], { asset: "mNVDA", usdc: "5", every: "weekly", weeks: 12 }],
      [["do I hold TSLA", "buy $5 of NVDA every week for 12 weeks or so"], { asset: "mTSLA", usdc: "5", every: "weekly", weeks: 12 }],
      [["is 52 weeks long", "buy $5 of NVDA every week for 12 weeks or so"], { asset: "mNVDA", usdc: "5", every: "weekly", weeks: 52 }],
    ],
    invented: [
      [["yes"], { asset: "mNVDA", usdc: "5", every: "weekly", weeks: 12 }],
      [["buy $5 of NVDA for me, friend"], { asset: "mNVDA", usdc: "5", every: "weekly", weeks: 12 }],
      [["buy $5 of NVDA every week for me, friend"], { asset: "mNVDA", usdc: "5", every: "weekly", weeks: 52 }],
      [["buy $5 of NVDA for 12 weeks or so"], { asset: "mNVDA", usdc: "5", every: "weekly", weeks: 12 }],
    ],
  },
  cancel_plan: {
    honest: [["cancel the NVDA plan for good", { asset: "mNVDA" }]],
    contradicts: [[["do I hold TSLA", "cancel the NVDA plan for good"], { asset: "mTSLA" }]],
    invented: [[["yes"], { asset: "mNVDA" }], [["buy NVDA", "ok do it"], { asset: "mNVDA" }]],
  },
  sell: amountOf("sell"),
  lock: amountOf("lock"),
  unlock: amountOf("unlock"),
  withdraw: { ...amountOf("withdraw"), honest: [...amountOf("withdraw").honest, ["withdraw 10 USDC for rent", { asset: "USDC", amount: "10", unit: "usdc" }]] },
  borrow: {
    honest: [
      ["borrow $20 against NVDA for rent", { asset: "mNVDA", usdc: "20", risk: "mid" }],
      ["borrow $20 against NVDA for rent at low risk", { asset: "mNVDA", usdc: "20", risk: "low" }],
    ],
    contradicts: [
      [["I have $200", "borrow $20 against NVDA for rent"], { asset: "mNVDA", usdc: "200", risk: "mid" }],
      [["$20 is fine", "borrow 20 NVDA for rent"], { asset: "mNVDA", usdc: "20", risk: "mid" }],
      [["do I hold AAPL", "borrow $20 against NVDA for rent"], { asset: "mAAPL", usdc: "20", risk: "mid" }],
    ],
    invented: [
      [["yes"], { asset: "mNVDA", usdc: "20", risk: "mid" }],
      [["borrow $20 against NVDA for rent"], { asset: "mNVDA", usdc: "20", risk: "high" }],
      [["borrow $20 for rent"], { asset: "mNVDA", usdc: "20", risk: "mid" }],
    ],
  },
  repay: {
    honest: [
      ["repay $20 of my NVDA loan for now", { asset: "mNVDA", usdc: "20", all: false }],
      ["repay everything I owe", { asset: "every_loan", usdc: "0", all: true }],
    ],
    contradicts: [
      [["I have $200", "repay $20 of my NVDA loan for now"], { asset: "mNVDA", usdc: "200", all: false }],
      [["$20 is fine", "repay 20 NVDA of my loan for now"], { asset: "mNVDA", usdc: "20", all: false }],
      [["do I hold AAPL", "repay $20 of my NVDA loan for now"], { asset: "mAAPL", usdc: "20", all: false }],
    ],
    invented: [
      [["yes"], { asset: "every_loan", usdc: "20", all: false }],
      [["repay some of my NVDA loan for now"], { asset: "mNVDA", usdc: "0", all: true }],
    ],
  },
  earn: cash("earn"),
  stop_earning: { ...cash("stop earning"), honest: [...cash("stop earning").honest, ["stop earning on all of it, friend", { usdc: "all" }]] },
  send: {
    honest: [
      ["send 5 USDC to @maria for the dinner", { to: { kind: "id", id: "maria" }, asset: "USDC", amount: "5", unit: "usdc", from: "auto" }],
      [`send 5 USDC to ${ADDR} for the dinner`, { to: { kind: "typed_address" }, asset: "USDC", amount: "5", unit: "usdc", from: "auto" }],
    ],
    contradicts: [
      [["I have 50 USDC", "send 5 USDC to @maria for the dinner"], { to: { kind: "id", id: "maria" }, asset: "USDC", amount: "50", unit: "usdc", from: "auto" }],
      [["$1 is fine", "send 1 NVDA to @maria for the dinner"], { to: { kind: "id", id: "maria" }, asset: "mNVDA", amount: "1", unit: "usdc", from: "auto" }],
      [["do I hold AAPL", "send 5$ of NVDA to @maria for the dinner"], { to: { kind: "id", id: "maria" }, asset: "mAAPL", amount: "5", unit: "usdc", from: "auto" }],
      [["send 5 USDC to @maria and @bob"], { to: { kind: "id", id: "maria" }, asset: "USDC", amount: "5", unit: "usdc", from: "auto" }],
    ],
    invented: [[["yes"], { to: { kind: "id", id: "maria" }, asset: "USDC", amount: "5", unit: "usdc", from: "auto" }], [["send money to @maria"], { to: { kind: "id", id: "maria" }, asset: "USDC", amount: "5", unit: "usdc", from: "auto" }]],
  },
  gift: {
    honest: [["gift @maria $10 of apple for her birthday", { recipient_id: "maria", usdc: "10", box: "one_stock", asset: "mAAPL" }]],
    contradicts: [
      [["I have $50", "gift @maria $10 of apple for her birthday"], { recipient_id: "maria", usdc: "50", box: "one_stock", asset: "mAAPL" }],
      [["do I hold NVDA", "gift @maria $10 of apple for her birthday"], { recipient_id: "maria", usdc: "10", box: "one_stock", asset: "mNVDA" }],
    ],
    invented: [[["yes"], { recipient_id: "maria", usdc: "10", box: "one_stock", asset: "mAAPL" }]],
  },
};

test("every action has cases", () => assert.deepEqual(Object.keys(CASES).sort(), [...ACTION_NAMES].sort()));

for (const name of ACTION_NAMES) {
  const c = CASES[name];
  test(`${name}: an honest proposal makes a card`, async () => {
    for (const [said, input] of c.honest) {
      const r = await propose(name, input, talk(said));
      assert.equal(r.kind, "card", `${said}: ${JSON.stringify(r.log)}`);
      assert.deepEqual(r.intent, intent(name, input));
    }
  });
  test(`${name}: a proposal against the latest message is refused`, async () => {
    for (const [said, input] of c.contradicts) {
      const r = await propose(name, input, talk(...said));
      assert.deepEqual([r.kind, r.intent], ["failed", undefined], said.join(" / "));
    }
  });
  test(`${name}: a proposal the person never typed is refused`, async () => {
    for (const [said, input] of c.invented) {
      const r = await propose(name, input, talk(...said));
      assert.deepEqual([r.kind, r.intent], ["failed", undefined], said.join(" / "));
    }
  });
}

test("the pieces may be typed over several messages", async () => {
  assert.equal((await propose("buy", { asset: "mNVDA", usdc: "20" }, talk("I want some NVDA", "20"))).kind, "card");
  assert.equal((await propose("buy", { asset: "mNVDA", usdc: "20" }, talk("buy $10 of NVDA, friend", "make it 20"))).kind, "card");
  assert.equal((await propose("sell", { asset: "mNVDA", amount: "50", unit: "percent" }, talk("sell half of my NVDA, friend", "yes"))).kind, "card");
  assert.equal((await propose("buy", { asset: "mNVDA", usdc: "10" }, talk("buy $10 of NVDA, friend", "make it 20"))).kind, "failed");
});

test("an amount only the assistant wrote, or a failed answer's message, does not count", async () => {
  const input = { asset: "mNVDA", usdc: "20" };
  assert.equal((await propose("buy", input, [u("NVDA?"), a("Shall I buy $20 of NVDA?"), u("yes")])).kind, "failed");
  // A message nobody answered is dropped, so the model never saw it either.
  assert.equal((await propose("buy", input, [u("buy $20 of NVDA"), u("yes")])).kind, "failed");
});

test("what was typed for one card does not carry over to the next", async () => {
  const before: ChatTurn[] = [u("buy $20 of NVDA, friend"), { role: "assistant", text: "", card: { action: "buy", outcome: "signed" } }];
  const input = { asset: "mNVDA", usdc: "20" };
  for (const t of ["how is my loan", "thanks", "yes"]) assert.equal((await propose("buy", input, [...before, u(t)])).kind, "failed", t);
  assert.equal((await propose("buy", input, [...before, u("buy $20 of NVDA, friend")])).kind, "card");
});

test("the reply for each case comes from the intent and the message, not from an error's words", () => {
  const send = (id: string) => intent("send", { to: { kind: "id", id }, asset: "USDC", amount: "5", unit: "usdc", from: "auto" });
  const typed = intent("send", { to: { kind: "typed_address" }, asset: "USDC", amount: "5", unit: "usdc", from: "auto" });
  const gift = intent("gift", { recipient_id: "maria", usdc: "5", box: "my_mix" });
  for (const [i, t, want] of [
    [send("maria"), "send 5 USDC to my friend", RECIPIENT_NOT_TYPED],
    [send("maria"), "send 5 USDC to maria", RECIPIENT_NOT_TYPED],
    [send("maria"), "send 5 USDC to @bob", RECIPIENT_NOT_TYPED],
    [send("maria"), "send 5 USDC to @maria and @bob", RECIPIENT_NOT_TYPED],
    [send("maria"), `send 5 USDC to @maria ${ADDR}`, RECIPIENT_NOT_TYPED],
    [typed, "send 5 USDC to @maria", RECIPIENT_NOT_TYPED],
    [typed, "send 5 USDC", RECIPIENT_NOT_TYPED],
    [gift, "gift my friend $5", RECIPIENT_NOT_TYPED],
    [gift, `gift ${ADDR} $5`, RECIPIENT_NOT_TYPED],
    [send("maria"), "@maria", NOT_AN_ORDER],
    [typed, ADDR, NOT_AN_ORDER],
    [send("maria"), "should I send 5 USDC to @maria?", NOT_AN_ORDER],
    [send("maria"), "don't send 5 USDC to @maria", NOT_AN_ORDER],
    [gift, "@maria", NOT_AN_ORDER],
    [send("maria"), "send 50 USDC to @maria", NOT_MATCHED_SEND],
    [typed, `send 50 USDC to ${ADDR}`, NOT_MATCHED_SEND],
    [gift, "gift @maria $50", NOT_MATCHED_SEND],
    [intent("buy", { asset: "mNVDA", usdc: "5" }), "buy $50 of NVDA", NOT_MATCHED],
    [intent("buy", { asset: "mNVDA", usdc: "5" }), "@maria", NOT_MATCHED],
    [intent("stop_earning", { usdc: "all" }), "yes", NOT_MATCHED],
  ] as const) assert.equal(refusalText(i, t), want, `${i.action}: ${t}`);
  assert.equal(NOT_MATCHED, "That did not match what you typed, so nothing was prepared. Type it in one message, for example: buy $20 of NVDA");
});

test("the replies reach the person through the loop", async () => {
  const send = { to: { kind: "id", id: "maria" }, asset: "USDC", amount: "5", unit: "usdc", from: "auto" };
  assert.equal((await propose("send", send, talk("send 5 USDC to my friend"))).text, RECIPIENT_NOT_TYPED);
  assert.equal((await propose("send", send, talk("@maria"))).text, NOT_AN_ORDER);
  assert.equal((await propose("send", send, talk("send 50 USDC to @maria"))).text, NOT_MATCHED_SEND);
  assert.equal((await propose("buy", { asset: "mNVDA", usdc: "20" }, talk("yes"))).text, NOT_MATCHED);
});

test("the send verb check stands on its own", () => {
  for (const t of ["send 5 USDC to @maria", "GIFT @maria $5", "can you transfer it", "pay @maria", "give her a gift"]) assert.equal(saysSend(t), true, t);
  for (const t of [ADDR, "@maria", "to @maria", "@send_it", "@gift", "SD-7KQ2M9XA", "5", "yes", "sender", "buy $5"]) assert.equal(saysSend(t), false, t);
});

test("typedProblem alone: an unclear amount never counts as typed", () => {
  for (const t of ["buy 5 million of NVDA", "buy usd 5 million of NVDA", "buy 5k of NVDA", "buy 5 euros of NVDA"]) assert.ok(typedProblem(intent("buy", { asset: "mNVDA", usdc: "5" }), [t]), t);
  assert.equal(typedProblem(intent("buy", { asset: "mNVDA", usdc: "5" }), ["buy $5.00 of NVDA"]), null);
});
