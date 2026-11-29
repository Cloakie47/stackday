/** The chat dock's rules that need no browser: the kept conversation, the two menus, and the request. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { askServer } from "../../components/chat/ask.ts";
import { cardNote, clearChat, formatHistory, leftAs, msg, parseHistory, receiptsOf, refuseCard, settleCard, visible, withReceipt, type Msg } from "../../components/chat/dock-state.ts";
import { enterDoes, inserted, pickDoes, popupAt, realMove, runsAlone, type Popup } from "../../components/chat/menu.ts";

import { COMMANDS, type PositionLike } from "./commands.ts";
import { positions } from "./test-fixtures.ts";

const receipt = { title: "Buy NVIDIA", rows: [{ label: "You buy", value: "$5.00" }], hashes: [`0x${"ab".repeat(32)}` as const], at: 1764000000000 };
const X = "0x582fcE4Eb22Eb3DFA908cA397d16A4C6f511D34C";

// ---- the kept conversation ------------------------------------------------------------------------

test("an old conversation (an array) keeps its receipts and nothing else, and they stay in Activity", () => {
  const old = [{ role: "user", text: `send 1$ mSPCX to ${X}` }, { role: "assistant", text: "That looks like a placeholder address." }, { role: "assistant", text: "Bought.", receipt }, { role: "assistant", text: "x", receipt: { title: 5 } }, null, 7];
  const got = parseHistory(JSON.stringify(old));
  assert.deepEqual(receiptsOf(got), [receipt]);
  assert.equal(got.length, 1);
  assert.deepEqual(visible(got), []);
  assert.ok(got.every((m) => m.local), "a receipt never reaches the model");
});

test("another version number keeps only the receipts too", () => {
  const got = parseHistory(JSON.stringify({ v: 3, msgs: [{ v: 3, role: "user", text: "hi" }, { v: 3, role: "assistant", text: "", receipt }] }));
  assert.deepEqual(receiptsOf(got), [receipt]);
  assert.equal(got.length, 1);
});

test("broken storage is an empty conversation", () => {
  for (const raw of [null, "", "{", "null", "5", '"x"', "{}", '{"v":2}', '{"v":2,"msgs":[null,5,{"role":"system","text":"x"},{"v":2,"role":"user"}]}']) assert.deepEqual(parseHistory(raw), []);
});

test("a conversation is stored as {v:2, msgs} and comes back the same, without page-only ids", () => {
  const list = [msg({ role: "user", text: "hi" }), msg({ role: "assistant", text: "hello", untrusted: true }), msg({ role: "assistant", text: "Here is a card", card: { action: "buy", outcome: "closed" }, note: "Replaced by a newer card" })];
  const raw = formatHistory(list);
  const stored = JSON.parse(raw);
  assert.equal(stored.v, 2);
  assert.ok(stored.msgs.every((m: object) => !("id" in m)));
  const back = parseHistory(raw);
  assert.deepEqual(back.map((m) => ({ ...m, id: 0 })), list.map((m) => ({ ...m, id: 0 })));
  assert.equal(new Set(back.map((m) => m.id)).size, 3);
});

test("look-up cards are not kept, nor the command that asked; a question is, so it is still there on reopening", () => {
  const list = [msg({ role: "user", text: "/balance", local: true }), msg({ role: "assistant", text: "", local: true, info: { kind: "help", commands: [] } }), msg({ role: "user", text: "/send", local: true }), msg({ role: "assistant", text: "Which asset?", local: true, chips: [{ label: "x", text: "x", kind: "action" }] })];
  assert.deepEqual(parseHistory(formatHistory(list)).map((m) => [m.text, m.chips]), [["/send", undefined], ["Which asset?", undefined]]);
});

test("forty messages are kept, and every receipt up to a hundred", () => {
  let list: Msg[] = [];
  for (let i = 0; i < 120; i++) list = withReceipt(list, receipt);
  for (let i = 0; i < 60; i++) list.push(msg({ role: "user", text: `m${i}` }));
  const back = parseHistory(formatHistory(list));
  assert.equal(receiptsOf(back).length, 100);
  assert.equal(back.length, 140);
  assert.equal(back.at(-1)!.text, "m59");
});

// ---- card outcomes --------------------------------------------------------------------------------

const card = () => msg({ role: "assistant", text: "Here is a card to send SpaceX.", card: { action: "send", outcome: "shown" } });

test("a card's outcome is recorded once: signed, closed, replaced, expired", () => {
  const c = card();
  const other = card();
  const signed = withReceipt(settleCard([other, c], c.id, "signed", ""), receipt);
  assert.deepEqual(signed.map((m) => m.card?.outcome), ["shown", "signed", undefined]);
  assert.equal(cardNote(signed[1]), "", "the receipt says it, not a second line");
  const replaced = settleCard([c], c.id, "closed", "Replaced by a newer card");
  assert.equal(replaced[0].card!.outcome, "closed");
  assert.equal(cardNote(replaced[0]), "Replaced by a newer card");
  assert.equal(settleCard(signed, c.id, "closed")[1].card!.outcome, "signed", "a signed card never becomes a closed one");
  assert.equal(leftAs(100, 99_999), "closed");
  assert.equal(leftAs(100, 100_000), "expired");
  assert.equal(leftAs(undefined, 1), "closed");
});

test("a refusal takes the place of the sentence that announced a card", () => {
  const c = card();
  const [m] = refuseCard([c], c.id, `@maria has no vault, and ${X} is unknown.`);
  assert.equal(m.card!.outcome, "refused");
  assert.ok(!/here is a card/i.test(m.text));
  assert.ok(!m.text.includes(X) && !m.text.includes("@"), "what the model may see names nobody");
  assert.match(m.refusal!, /no vault/);
  assert.equal(cardNote(m), "");
  assert.equal(settleCard([m], c.id, "closed")[0].card!.outcome, "refused");
});

test("a card on screen when the page was left says it is no longer open, and nothing more", () => {
  const [m] = parseHistory(formatHistory([card()]));
  assert.equal(m.card!.outcome, "shown");
  assert.equal(cardNote(m), "Card no longer open");
});

test("Clear empties the conversation (the tiles come back) and keeps the receipts, also after a reload", () => {
  const cleared = clearChat(withReceipt([msg({ role: "user", text: "hi" }), card()], receipt));
  assert.deepEqual(visible(cleared), []);
  assert.deepEqual(receiptsOf(cleared), [receipt]);
  const back = parseHistory(formatHistory(cleared));
  assert.deepEqual(visible(back), []);
  assert.deepEqual(receiptsOf(back), [receipt]);
  assert.equal(visible(withReceipt(cleared, receipt)).length, 1);
});

// ---- menus ----------------------------------------------------------------------------------------

const mineOf = (over: Record<string, Partial<PositionLike>>) => positions(over);
const none = positions();
const at = (s: string, positions: PositionLike[] = none) => popupAt(s, s.length, positions);
const names = (p: Popup | null) => p?.items.map((i) => ("name" in i && "ticker" in i ? i.ticker : i.name));

test("the command menu opens after leading spaces and keeps them", () => {
  for (const s of ["/se", " /se", "   /se", "\n/se"]) assert.deepEqual(names(at(s)), names(at("/se")), JSON.stringify(s));
  const p = at("  /se")!;
  assert.deepEqual(inserted("  /se", p, p.items.findIndex((c) => c.name === "/send")), { value: "  /send ", caret: 8 });
  assert.equal(at("hello /se"), null);
  assert.equal(at("/send "), null);
});

test("a command without arguments runs on one Enter; the others go into the box", () => {
  assert.deepEqual(COMMANDS.filter(runsAlone).map((c) => c.name).filter((n) => ["/balance", "/positions", "/help"].includes(n)), ["/balance", "/positions", "/help"]);
  assert.ok(!COMMANDS.filter(runsAlone).some((c) => ["/buy", "/send", "/gift", "/earn"].includes(c.name)));
  const bal = at("/ba")!;
  assert.equal(enterDoes("/ba", bal, 0, false), "run");
  assert.equal(pickDoes("/ba", bal, 0), "run");
  const se = at("/se")!;
  assert.equal(enterDoes("/se", se, 0, false), "pick");
  // Something else is already typed after it: only insert, never run.
  assert.equal(pickDoes("/ba nvda", popupAt("/ba nvda", 3, none)!, 0), "pick");
});

test("a word typed in full is sent as typed, unless another row was chosen", () => {
  assert.equal(enterDoes("/send", at("/send")!, 0, false), "send");
  assert.equal(enterDoes(" /send", at(" /send")!, 0, false), "send");
  assert.equal(enterDoes("/lend", at("/lend")!, 0, false), "send");
  assert.equal(enterDoes("/send 1$ $SPCX", at("/send 1$ $SPCX")!, 0, false), "send");
  assert.equal(enterDoes("/send", at("/send")!, 0, true), "pick");
  assert.equal(enterDoes("/buy $S", at("/buy $S")!, 0, false), "pick");
});

test("/sell lists what is in the vault, /unlock what is locked", () => {
  const mine = mineOf({ mNVDA: { idle: 5n }, mAAPL: { collateral: 5n }, mTSLA: { wallet: 5n } });
  assert.deepEqual(new Set(names(at("/sell $", mine))), new Set(["NVDA", "AAPL"]));
  assert.deepEqual(names(at("/unlock $", mine)), ["AAPL"]);
  assert.equal(at("/sell $", none), null);
});

test("the highlight follows a pointer that moves, never a list that appears under it", () => {
  const p = (menu: string, x: number, y: number) => ({ at: menu, x, y });
  assert.equal(realMove(null, p("a", 5, 5)), false, "the first event only says where the mouse rests");
  assert.equal(realMove(p("a", 5, 5), p("a", 5, 5)), false, "the list changed under a resting mouse");
  assert.equal(realMove(p("a", 5, 5), p("a", 5, 6)), true);
  assert.equal(realMove(p("a", 5, 5), p("b", 9, 9)), false, "another menu opened meanwhile");
});

// ---- the request ----------------------------------------------------------------------------------

const ME = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
const answer = (status: number, body: unknown) => (async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status })) as unknown as typeof fetch;
const ask = (status: number, body: unknown) => askServer([{ role: "user", text: "hi" }], ME, answer(status, body));

test("every request says which version of the chat it comes from", async () => {
  let seen: RequestInit | undefined;
  await askServer([{ role: "user", text: "hi" }], ME, (async (_: string, init: RequestInit) => ((seen = init), new Response('{"text":"a"}'))) as unknown as typeof fetch);
  assert.equal((seen!.headers as Record<string, string>)["x-stackday-chat"], "3"); // SHIM (R2-C): CHAT_CLIENT is 3
  assert.deepEqual(JSON.parse(seen!.body as string), { messages: [{ role: "user", text: "hi" }] });
});

test("code refresh, a lost session and another wallet are told apart from a failure", async () => {
  assert.deepEqual(await ask(409, { error: "Stackday was updated. Refresh the page.", code: "refresh" }), { outcome: "refresh" });
  assert.deepEqual(await ask(409, { error: "Commands are answered by the app.", code: "command" }), { outcome: "failed", message: "Commands are answered by the app." });
  assert.equal((await ask(401, { error: "Sign in" })).outcome, "sign_in");
  assert.equal((await ask(200, { text: "hi", wallet: "0x1111111111111111111111111111111111111111" })).outcome, "sign_in");
  assert.equal((await ask(200, { text: "hi", wallet: ME.toLowerCase() })).outcome, "reply");
});

test("a failed request never throws and always has something to say", async () => {
  assert.deepEqual(await ask(429, { error: "Wait a moment." }), { outcome: "failed", message: "Wait a moment." });
  for (const [status, body] of [[504, "<html>timeout</html>"], [500, ""], [200, "not json"], [200, "null"], [200, {}], [500, { error: { nested: true } }]] as const) {
    assert.deepEqual(await ask(status, body), { outcome: "failed", message: "The assistant could not answer." }, `${status} ${JSON.stringify(body)}`);
  }
  const down = await askServer([], ME, (() => Promise.reject(new TypeError("Failed to fetch"))) as unknown as typeof fetch);
  assert.equal(down.outcome, "failed");
});

test("a reply of kind failed never carries an action", async () => {
  const r = await ask(200, { text: "I cannot do that.", kind: "failed", intent: { action: "send", params: {} } });
  assert.ok(r.outcome === "reply" && r.reply.kind === "failed" && r.reply.intent === undefined);
});
