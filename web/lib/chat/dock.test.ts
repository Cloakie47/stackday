/** The chat dock's rules that need no browser: the kept conversation, the two menus, and the request. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { askServer } from "../../components/chat/ask.ts";
import { cardNote, clearChat, formatHistory, leftAs, loadHistory, msg, oldKey, parseHistory, receiptsOf, refuseCard, saveHistory, settleCard, storeKey, visible, withReceipt, type Msg } from "../../components/chat/dock-state.ts";
import { enterDoes, inserted, pickDoes, popupAt, realMove, runsAlone, type Popup } from "../../components/chat/menu.ts";

import { readTurn, type Turn } from "../../components/chat/turn.ts";
import { COMMANDS, DROPPED, interpret, type CommandContext, type Draft, type PositionLike } from "./commands.ts";
import { confirmEnd } from "./confirmEnd.ts";
import { forModel } from "./history.ts";
import { addressesIn } from "./recipient.ts";
import { positions, tokens, usd, VAULT } from "./test-fixtures.ts";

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
  assert.equal((seen!.headers as Record<string, string>)["x-stackday-chat"], "3");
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

test("a reply is text: an intent in it is not read, and cannot open a card", async () => {
  const intent = { action: "send", params: { to: { kind: "typed_address" }, asset: "USDC", amount: "5", unit: "usdc", from: "auto" } };
  for (const kind of ["answer", "failed"]) {
    const r = await ask(200, { text: "Your card is ready.", kind, intent, card: intent, action: "send" });
    assert.ok(r.outcome === "reply");
    assert.deepEqual(Object.keys(r.reply).sort(), ["kind", "research", "text", "tools", "untrusted"]);
    assert.equal(r.reply.kind, kind);
    assert.ok(!JSON.stringify(r).includes("typed_address"));
  }
  // An intent without text is no answer at all.
  assert.deepEqual(await ask(200, { intent, kind: "card" }), { outcome: "failed", message: "The assistant could not answer." });
  // The dock makes cards in one place, from what interpret() said about the person's own message.
  const dock = readFileSync(new URL("../../components/chat/chat-dock.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(dock, /reply\.intent|parseIntent|parseAction/);
  assert.equal(dock.match(/setPending\(\{/g)?.length, 1);
  assert.ok(dock.indexOf("setPending({") < dock.indexOf("askServer(forModel("), "no card after a request");
});

// ---- one message, read in code ----------------------------------------------------------------------

const loaded: CommandContext = {
  held: ["mSPCX"],
  info: { me: ME, vault: VAULT, predictedVault: VAULT, positions: positions({ mSPCX: { wallet: tokens(1, 8) } }), borrowCapBps: 5000n, walletUsdc: usd(100), vaultUsdc: 0n, earning: 0n, nowSec: 1_800_000_000 },
  wallet: ME,
  now: 1_800_000_000_000,
};
const loading: CommandContext = { held: [], loading: true, wallet: ME, now: loaded.now };

/** The dock's loop over one chat: what each message did, and which of them would be sent to /api/chat. */
function chat(lines: string[], ctxs: CommandContext[]) {
  let draft: Draft | null = null;
  const requests: string[] = [];
  const did: Turn[] = [];
  lines.forEach((l, i) => {
    let turn: Turn = readTurn(l, draft, ctxs[Math.min(i, ctxs.length - 1)]);
    // Held while the balances load, and answered once they are in.
    if (turn.do === "wait") turn = readTurn(l, draft, loaded);
    if (turn.do === "ask_ai") requests.push(l);
    if (turn.do === "card" || turn.do === "say" || turn.do === "ask_ai") draft = turn.draft;
    did.push(turn);
  });
  return { did, draft: draft as Draft | null, requests };
}
const FOUR = [`send 1$ mSPCX  to ${X}`, `/send  1$ mSPCX  to ${X}`, "/send", X];
const SEND = { action: "send", params: { to: { kind: "typed_address" }, asset: "mSPCX", amount: "1", unit: "usdc", from: "auto" } };

test("the founder's four messages in one chat: two cards, a question, the recipient kept, and nothing for the AI", () => {
  for (const ctxs of [[loaded], [loading, loaded], [loading]]) {
    const c = chat(FOUR, ctxs);
    for (const t of c.did.slice(0, 2)) {
      assert.ok(t.do === "card");
      assert.deepEqual(t.intent, SEND);
      assert.deepEqual(addressesIn(t.text), [X]);
      assert.equal(t.draft, null);
    }
    const [, , q, a] = c.did;
    assert.ok(q.do === "say" && q.msgs[1].text.startsWith("Send ? of ? to ?"), JSON.stringify(q));
    assert.ok(a.do === "say" && a.msgs[1].text.startsWith("Send ? of ? to 0x582f...D34C. What do you want to send, and how much?"), JSON.stringify(a));
    const left = c.draft;
    assert.ok(left && left.command === "send" && left.sourceText === X);
    assert.deepEqual(c.requests, []);
    // And the missing pieces make the same card.
    const end = readTurn("1$ of mSPCX", left, loaded);
    assert.ok(end.do === "card");
    assert.deepEqual(end.intent, SEND);
    assert.deepEqual(addressesIn(end.text), [X]);
  }
});

test("the typed lines and the app's answers to them never go along with a later question", () => {
  const kept = chat(FOUR, [loaded]).did.flatMap((t) => (t.do === "card" ? [t.own] : t.do === "say" ? t.msgs : []));
  assert.equal(kept.length, 6);
  assert.ok(kept.every((m) => m.local));
  const sent = JSON.stringify(forModel([...kept, msg({ role: "user", text: "what are the fees?" })]));
  assert.ok(sent.includes("fees") && !sent.includes(X) && !sent.includes("SPCX"));
});

test("while balances load only what needs them waits; a cancel or a drop is answered at once", () => {
  for (const t of [FOUR[0], "/balance", "$NVDA", "/borrow $NVDA"]) assert.equal(readTurn(t, null, loading).do, "wait", t);
  const open = readTurn("/send", null, loading);
  assert.ok(open.do === "say" && open.draft);
  for (const t of ["cancel", "no, not that"]) {
    const r = readTurn(t, open.draft, loading);
    assert.ok(r.do === "say" && r.draft === null && r.msgs[1].text.length > 0, t);
  }
  assert.equal(readTurn("what are the fees?", null, loading).do, "ask_ai");
});

test("while balances load nothing is said to be empty", () => {
  for (const t of ["/sell", "/unlock"]) {
    const r = readTurn(t, null, loading);
    assert.ok(r.do === "say" && !/nothing/i.test(r.msgs[1].text), JSON.stringify(r));
  }
});

test("a dropped order is a note, and the null draft is the one to keep; a bare name is an error with no draft", () => {
  const open = readTurn("/send 1$ mSPCX", null, loaded);
  assert.ok(open.do === "say" && open.draft);
  const dropped = readTurn("actually 2$", open.draft, loaded);
  assert.ok(dropped.do === "say" && dropped.draft === null && !dropped.msgs[1].problem && dropped.msgs[1].text === DROPPED);
  const name = readTurn("send 1$ mSPCX to maria", null, loaded);
  assert.ok(name.do === "say" && name.draft === null && name.msgs[1].problem && name.msgs[1].text.includes("Did you mean @maria?"));
});

test("balances that could not be read: nothing is prepared", () => {
  const failed: CommandContext = { held: [], failed: true, wallet: ME, now: loaded.now };
  for (const t of [FOUR[0], "/balance"]) assert.equal(readTurn(t, null, failed).do, "unread", t);
});

// ---- what must be typed on a card that sends to someone else ------------------------------------------

test("sends and gifts: Confirm needs the end of the address, or of the Stackday ID, and is never open without it", () => {
  const address = X as `0x${string}`;
  const typed = confirmEnd({ kind: "recipient", address, name: "@maria", id: "SD-MARA2345", confirmSuffix: "11D34C" })!;
  assert.equal(typed.label, "Type the last 6 characters of the address to confirm");
  for (const v of ["11d34c", " 11D34C "]) assert.equal(typed.matches(v), true, v);
  const id = confirmEnd({ kind: "recipient", address, name: "@maria", id: "SD-MARA2345", confirmSuffix: "2345" })!;
  assert.equal(id.label, "Type the last 4 characters of the Stackday ID to confirm");
  assert.equal(id.who, "@maria, SD-MARA2345");
  assert.equal(id.matches("2345"), true);
  for (const v of ["", " ", "234", "2346", "12345", "@maria", "SD-MARA2345"]) assert.equal(id.matches(v), false, v);
  assert.equal(confirmEnd({ kind: "recipient", address, id: "SD-MARA2345", confirmSuffix: "2345" })!.who, "SD-MARA2345");
  // A card to someone else with nothing to type, or with something that ends neither, can never be confirmed.
  for (const confirmSuffix of [undefined, "", " ", "9999"])
    for (const v of ["", "9999"]) assert.equal(confirmEnd({ kind: "recipient", address, id: "SD-MARA2345", confirmSuffix })!.matches(v), false);
  for (const kind of ["own_vault", "own_wallet", "none"] as const) assert.equal(confirmEnd({ kind }), null);
});

// ---- where the conversation is kept --------------------------------------------------------------------

/** A browser's storage, and what c8dc520 does with it: anything that is not an array becomes []. */
const storage = new Map<string, string>();
Object.assign(globalThis, { localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) } });
const oldTab = () => {
  const k = oldKey(ME);
  const data = JSON.parse(storage.get(k) ?? "[]");
  storage.set(k, JSON.stringify(Array.isArray(data) ? data : []));
};

test("receipts move to their own place once, and an old tab or a rollback cannot destroy them", () => {
  storage.clear();
  storage.set(oldKey(ME), JSON.stringify([{ role: "user", text: "hi" }, { role: "assistant", text: "Bought.", receipt }]));
  assert.deepEqual(receiptsOf(loadHistory(ME)), [receipt]);
  const before = storage.get(oldKey(ME));
  // Safe from the moment it was read, before anything was saved.
  storage.set(oldKey(ME), "[]");
  assert.deepEqual(receiptsOf(loadHistory(ME)), [receipt]);
  storage.set(oldKey(ME), before!);
  saveHistory(ME, loadHistory(ME));
  assert.equal(storage.get(oldKey(ME)), before, "the old copy is never written");
  oldTab();
  storage.set(oldKey(ME), "[]");
  assert.deepEqual(receiptsOf(loadHistory(ME)), [receipt]);
  assert.notEqual(storeKey(ME), oldKey(ME));
});

test("two tabs do not wipe each other's receipts", () => {
  storage.clear();
  const other = { ...receipt, hashes: [`0x${"cd".repeat(32)}` as const], at: receipt.at + 1 };
  saveHistory(ME, withReceipt([], receipt));
  saveHistory(ME, withReceipt([msg({ role: "user", text: "hi" })], other));
  assert.deepEqual(new Set(receiptsOf(loadHistory(ME)).map((r) => r.at)), new Set([receipt.at, other.at]));
  saveHistory(ME, loadHistory(ME));
  assert.equal(receiptsOf(loadHistory(ME)).length, 2, "never doubled");
});

test("storage that throws is an empty conversation", () => {
  const ls = (globalThis as unknown as { localStorage: { getItem: unknown } }).localStorage;
  const get = ls.getItem;
  ls.getItem = () => {
    throw new Error("blocked");
  };
  assert.deepEqual(loadHistory(ME), []);
  saveHistory(ME, []);
  ls.getItem = get;
});

// ---- a server that is older than the page ---------------------------------------------------------------

test("an older server that does not know cards in the history gets the question alone", async () => {
  const bodies: { messages: object[] }[] = [];
  const send = (async (_: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string);
    bodies.push(body);
    return body.messages.some((m: { card?: unknown }) => m.card) ? new Response('{"error":"bad"}', { status: 400 }) : new Response('{"text":"a"}');
  }) as unknown as typeof fetch;
  const r = await askServer([{ role: "assistant", text: "", card: { action: "send", outcome: "signed" } }, { role: "user", text: "hi" }], ME, send);
  assert.equal(r.outcome, "reply");
  assert.deepEqual(bodies[1], { messages: [{ role: "user", text: "hi" }] });
  // Without a card there is nothing to leave out: the 400 is the answer.
  assert.equal((await ask(400, { error: "bad" })).outcome, "failed");
});

test("a chip says that it prepares a card only when it does", () => {
  const chipsOf = (t: string, d: Draft | null = null) => {
    const r = readTurn(t, d, loaded);
    assert.ok(r.do === "say", t);
    return r.msgs[1].chips!;
  };
  for (const t of ["/send", "/send USDC", "/buy", "/buy NVDA", "/weekly NVDA 5$", "/cancel-plan", "/repay", "/unlend", "/lock", "sennd 1$ NVDA", "selll NVDA 5$", "buyy NVDA 5$", "/send NVDA 5 to @maria", "/gift @maria 5$", "/borrow"]) {
    for (const c of chipsOf(t)) {
      const opens = interpret(c.text, null, loaded).result?.kind;
      assert.equal(c.kind, opens === "intent" ? "action" : "question", `${t}: ${c.text}`);
    }
  }
  assert.ok(chipsOf("/buy NVDA").some((c) => c.kind === "action"));
  assert.ok(chipsOf("/buy").every((c) => c.kind === "question"));
});
