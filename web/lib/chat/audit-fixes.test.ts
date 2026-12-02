/** Fixes from the independent audits of November 30, 2026 (PR #111): each test fails without its fix. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { borrowCalls } from "../actions.ts";
import { ASSETS } from "../contracts.ts";
import { readTurn } from "../../components/chat/turn.ts";
import { buildPlan, type Plan } from "./buildCalls.ts";
import { interpret, type CommandContext } from "./commands.ts";
import { orderKey } from "./hold.ts";
import type { Intent } from "./intent.ts";
import { ctx, ME, positions, tokens, usd, VAULT } from "./test-fixtures.ts";

const X = "0x582fcE4Eb22Eb3DFA908cA397d16A4C6f511D34C";
const CTX: CommandContext = {
  held: ["mNVDA", "mAAPL", "mWETH", "mcbBTC"],
  info: { me: ME, vault: VAULT, predictedVault: VAULT, positions: positions({ mNVDA: { idle: tokens(1, 8) }, mAAPL: { idle: tokens(2, 8) }, mWETH: { idle: 10n ** 18n }, mcbBTC: { idle: tokens(1, 8) } }), borrowCapBps: 5000n, walletUsdc: usd(100), vaultUsdc: 0n, earning: 0n, nowSec: 1_800_000_000 },
  wallet: ME,
  now: 1_800_000_000_000,
};
const plan = (i: Intent) => buildPlan(i, ctx({ positions: CTX.info!.positions, recipient: { ok: true, typed: true, wallet: X }, quotes: { deskSpreadBps: 50n, deskReserve: usd(100_000) } })) as Plan;
const shown = (p: Plan) => [p.headline, ...p.rows.map((r) => `${r.label}: ${r.value}`)].join(" | ");

test("a card shows every decimal of the token amount its calls move", () => {
  for (const [i, units] of [
    [{ action: "sell", params: { asset: "mAAPL", amount: "1.23456789", unit: "tokens" } }, "1.23456789 mAAPL"],
    [{ action: "send", params: { to: { kind: "typed_address" }, asset: "mWETH", amount: "0.000000000000000001", unit: "tokens", from: "auto" } }, "0.000000000000000001 mWETH"],
    [{ action: "send", params: { to: { kind: "typed_address" }, asset: "mcbBTC", amount: "0.00000199", unit: "tokens", from: "auto" } }, "0.00000199 mcbBTC"],
    [{ action: "withdraw", params: { asset: "mWETH", amount: "0.000000000000000001", unit: "tokens" } }, "0.000000000000000001 mWETH"],
  ] as [Intent, string][]) {
    const p = plan(i);
    assert.ok("headline" in p, String((p as { reason?: string }).reason));
    assert.ok(shown(p).includes(units), `${units} not in: ${shown(p)}`);
  }
});

test("a borrow step is labelled with the exact amount", () => {
  const nvda = ASSETS.find((a) => a.symbol === "mNVDA")!;
  const [c] = borrowCalls(VAULT, [{ asset: nvda, usdc: 12_345_678n }], ME, false);
  assert.match(c.label, /^Borrow \$12\.345678 against/);
});

test('a "?" after a command name is a question, never a card', () => {
  for (const m of ["/send? 5 usdc to @maria", "/repay? all", "/sell? all nvda", "/buy?? 5$ nvda", "/buy? nvda 5$"]) {
    assert.notEqual(interpret(m, null, CTX).result?.kind, "intent", m);
    assert.notEqual(readTurn(m, null, CTX).do, "card", m);
  }
  assert.equal(interpret("/balance?", null, CTX).result?.kind, "info");
});

test("three decimals after a 1 to 3 digit whole are refused for tokens too", () => {
  for (const m of ["sell 1.250 nvda", "lock 1.125 nvda", "send 1.250 nvda to @maria", "withdraw 2.500 aapl", "sell 12.345 nvda"]) assert.notEqual(interpret(m, null, CTX).result?.kind, "intent", m);
  assert.equal(interpret("sell 0.125 nvda", null, CTX).result?.kind, "intent");
});

test('"12" while "Is that 5 dollars?" is open is not the number of weeks', () => {
  const open = interpret("/weekly nvda 5", null, CTX);
  assert.equal(open.result?.kind, "ask");
  const after = interpret("12", open.draft, CTX);
  if (after.draft) assert.equal((after.draft.pieces as { weeks?: number }).weeks, undefined);
});

test("the hold key is the same for the same order however the numbers and names are written", () => {
  const send = (amount: string, id = "maria") => orderKey({ action: "send", params: { to: { kind: "id", id }, asset: "USDC", amount, unit: "usdc", from: "auto" } } as Intent, "");
  assert.equal(new Set([send("5"), send("5.0"), send("5.00"), send("05"), send("5", "Maria")]).size, 1);
  assert.notEqual(send("5"), send("50"));
  assert.notEqual(send("0.5"), send("5"));
  const buy = (usdc: string) => orderKey({ action: "buy", params: { asset: "mNVDA", usdc } } as Intent, "");
  assert.equal(buy("5"), buy("5.00"));
  assert.equal(
    orderKey({ action: "send", params: { to: { kind: "typed_address" }, asset: "USDC", amount: "5", unit: "usdc", from: "auto" } } as Intent, `send 5 usdc to ${X}`),
    orderKey({ action: "send", params: { from: "auto", unit: "usdc", amount: "5.0", asset: "USDC", to: { kind: "typed_address" } } } as Intent, `/send USDC 5.0$ to ${X.toLowerCase()}`),
  );
});

test("every chip under an answer says 'action' only when its text prepares a card", () => {
  let seen = 0;
  for (const t of ["/repay", "/weekly", "/borrow", "/send", "/buy", "sennd 1$ NVDA", "/lock"]) {
    const turn = readTurn(t, null, CTX);
    if (turn.do !== "say") continue;
    for (const c of turn.msgs[1].chips ?? []) {
      seen++;
      assert.equal(c.kind, interpret(c.text, null, CTX).result?.kind === "intent" ? "action" : "question", `${t}: ${c.label}`);
    }
  }
  assert.ok(seen > 5);
});

test("every action schema refuses a field it does not know (an address can never ride along)", async () => {
  const { parseAction } = await import("./intent.ts");
  const valid: [string, Record<string, unknown>][] = [
    ["send", { to: { kind: "id", id: "maria" }, asset: "USDC", amount: "5", unit: "usdc", from: "auto" }],
    ["buy", { asset: "mNVDA", usdc: "5" }],
    ["borrow", { asset: "mNVDA", usdc: "5", risk: "mid" }],
    ["gift", { recipient_id: "maria", usdc: "5", box: "one_stock", asset: "mNVDA" }],
  ];
  for (const [name, params] of valid) {
    assert.equal(parseAction(name, params).ok, true, name);
    for (const extra of [{ address: X }, { to_address: X }, { recipient: X }]) assert.equal(parseAction(name, { ...params, ...extra }).ok, false, `${name} + ${Object.keys(extra)[0]}`);
  }
  assert.equal(parseAction("send", { ...valid[0][1], to: { kind: "id", id: "maria", address: X } }).ok, false, "nested");
});

test('no example shows "@name" in place of a recipient (someone may own that username)', () => {
  for (const m of ["send 1 usdc to SD-ABCD1234", `send 1 usdc to ${X} and 0x1234567890abcdef1234567890abcdef12345678`, "send 1 usdc to", "gift 5$ nvda to my friend", "send 5$ usdc to maria and john"]) {
    const r = interpret(m, null, CTX).result;
    const text = r && "message" in r ? r.message : r && "question" in r ? r.question : "";
    assert.doesNotMatch(text, /like this: .*@name/, `${m}: ${text}`);
  }
});

test("the 3-decimal rule covers 3-digit wholes and the explicit tokens unit", () => {
  for (const m of ["sell 123.456 nvda", "sell 1.250 nvda tokens", "sell 1.250 tokens of nvda", "send 1.250 tokens of nvda to @maria", "lock 12.500 nvda tokens", "withdraw 100.125 nvda tokens", "buy 123.456$ nvda"]) {
    const r = interpret(m, null, CTX).result;
    assert.notEqual(r?.kind, "intent", m);
    assert.match(r && "message" in r ? r.message : "", /two ways/, m);
  }
});

test("the last check on examples drops one with an amount or a person that was not typed", async () => {
  const { ownExample } = await import("./commands.ts");
  const CUT = /Type \/help to see how to write each order\.$/;
  assert.match(ownExample("1.234 can be read in two ways. Nothing was prepared. Type it like this: send 5 USDC to @bob", "send 1.234 usdc to @bob"), CUT);
  assert.match(ownExample("Nothing was prepared. Type it like this: send 1 USDC to @eve", "send 1 usdc to @bob"), CUT);
  assert.match(ownExample("Nothing was prepared. Type it like this: send 1 USDC to @name", "send 1 usdc to SD-ABCD1234"), CUT);
  assert.match(ownExample(`Nothing was prepared. Type it like this: send 1 USDC to ${X}`, "send 1 usdc to 0x1234567890abcdef1234567890abcdef12345678"), CUT);
  for (const [m, t] of [
    ["Nothing was prepared. Type it like this: send 1 USDC to @bob", "send 1 usdc to bob please"],
    ["Nothing was prepared. Type it like this: send 1000 USDC to @bob", "send 1,000 usdc to bob"],
    ["Nothing was prepared. Type it like this: buy 5$ of NVDA every week for 12 weeks", "weekly 5$ nvda for 12 weeks forever"],
    ["Nothing was prepared.", "anything"],
  ]) assert.equal(ownExample(m, t), m, t);
});

test("the hold key never merges two people whose names differ only by leading zeros", () => {
  const send = (id: string, amount = "5") => orderKey({ action: "send", params: { to: { kind: "id", id }, asset: "USDC", amount, unit: "usdc", from: "auto" } } as Intent, "");
  assert.notEqual(send("007"), send("0007"));
  assert.notEqual(send("007"), send("7"));
  assert.equal(send("007", "5"), send("007", "05.00"));
});

test("a chip whose text has no slash gets its kind from what its text does", async () => {
  const { readTurn: turnOf } = await import("../../components/chat/turn.ts");
  const turn = turnOf("/borrow", null, { ...CTX, info: { ...CTX.info!, positions: positions({ mNVDA: { idle: tokens(1, 8), collateral: tokens(1, 8), debt: usd(5) } }) } });
  const all = turn.do === "say" ? (turn.msgs[1].chips ?? []) : [];
  for (const c of all) assert.equal(c.kind, interpret(c.text, null, CTX).result?.kind === "intent" ? "action" : "question", c.label);
  // A plain-text chip that opens only a question is not an action.
  const r = readTurn("sennd 1$ NVDA", null, CTX);
  if (r.do === "say") for (const c of r.msgs[1].chips ?? []) if (!c.text.startsWith("/")) assert.equal(c.kind, interpret(c.text, null, CTX).result?.kind === "intent" ? "action" : "question", c.label);
});

test("chat fees come from the contracts, with the deployment file only for a read that failed (release audit 12)", async () => {
  const { feesFrom, FILE_FEES } = await import("./fees.ts");
  const { explanations } = await import("./tools.ts");
  assert.deepEqual(feesFrom({ payrollSip: 10, routerSip: 10, borrow: 0, earn: 0 }), { sip: 10n, borrow: 0n, earn: 0n });
  assert.equal(feesFrom({ payrollSip: 10, routerSip: 15 }).sip, 15n, "the higher recurring fee when they differ");
  assert.equal(feesFrom({ routerSip: 10 }).sip, 10n, "a chat card passes only the router's fee");
  assert.deepEqual(feesFrom({}), FILE_FEES);
  assert.deepEqual(feesFrom({ payrollSip: "x", borrow: -1, earn: 1.5 }), FILE_FEES);
  // The card shows the fee it is given.
  const after = { sip: 10n, borrow: 0n, earn: 0n };
  const weekly = buildPlan({ action: "recurring_buy", params: { asset: "mNVDA", usdc: "10", every: "weekly", weeks: 4 } } as Intent, ctx({ fees: after })) as Plan;
  assert.match(weekly.fee, /^0\.1% on each buy: 0\.01 USDC per buy/);
  const borrow = buildPlan({ action: "borrow", params: { asset: "mNVDA", usdc: "5", risk: "mid" } } as Intent, ctx({ fees: after, positions: positions({ mNVDA: { idle: tokens(1, 8) } }) }));
  // No borrow or earn fee on chain: no "0% a year" Stackday fee anywhere, just "No Stackday fee".
  if ("fee" in borrow) assert.match(borrow.fee, /^No Stackday fee\./);
  assert.match(explanations(after).fees, /Recurring buys: 0\.1%/);
  assert.match(explanations(after).fees, /Borrowing: no Stackday fee/);
  assert.match(explanations(after).fees, /Earning interest on idle USDC: no Stackday fee/);
  assert.match(explanations(after).fees, /Private payroll: .*0\.1%/);
  assert.doesNotMatch(explanations(after).fees, /0% a year|three small fees/);
  assert.match(explanations(after).earn, /No Stackday fee\./);
  // A deployment that does charge them still says so.
  const charged = { sip: 10n, borrow: 10n, earn: 10n };
  const borrowCharged = buildPlan({ action: "borrow", params: { asset: "mNVDA", usdc: "5", risk: "mid" } } as Intent, ctx({ fees: charged, positions: positions({ mNVDA: { idle: tokens(1, 8) } }) }));
  if ("fee" in borrowCharged) assert.match(borrowCharged.fee, /^0\.1% a year on the loan/);
  assert.match(explanations(charged).fees, /Borrowing: 0\.1% a year/);
  assert.match(explanations(charged).earn, /0\.1% a year Stackday fee/);
});

test("a \"Did you mean\" button says exactly what it types, also for an asset that cannot be borrowed against", () => {
  for (const m of ["locck 3 amazon", "unlck mstr 0.5 shares", "repay microsohft 7 dollars", "reppy all of us treasuries", "borrow 7 dollars with esla as collateral"]) {
    const r = interpret(m, null, CTX).result;
    assert.ok(r && r.kind === "error" && r.message.startsWith("Did you mean"), m);
    assert.equal(r.chips?.length, 1, m);
    const chip = r.chips![0];
    assert.doesNotMatch(`${r.message} ${chip.label}`, /NVDA/, m);
    assert.equal(r.message, `Did you mean: ${chip.label}`, m);
    for (const t of ["AMZN", "MSTR", "MSFT", "SGOV", "TSLA"]) assert.equal(chip.label.includes(t), (chip.text ?? "").includes(t), `${m}: ${t}`);
  }
});

test("a gift to an address gets no button, because gifts never go to an address", () => {
  const r = interpret(`gidft 9 $ amzn to ${X}`, null, CTX).result;
  assert.equal(r?.kind === "error" ? (r.chips ?? []).length : -1, 0);
});

test("an example never names a person the message left out, took back, or only named as the source", () => {
  for (const m of ["transfer except @maria 5$ btc", "send 5$ from @maria", "can you send $ 9 from SD-ABCD2345", "send 5$ nvda to everyone but @maria", "send 5 usdc not to @maria", "don't send 5 usdc to @maria", "send 5$ without @maria", `pay except 9 $ from ${X}`, "send 5 usdc instead of @maria", "send 5 usdc never to @maria", "send 5$ nahi @maria", "send 5$ nvda to @maria mat", "send 5$ nvda to @maria no", "send 5$ request from @maria", "gift 5$ nvda except @maria",
    // Found by the independent audit of ed396f9: a bare name or ID after "except to", "not to"... (#108).
    "send 5$ nvda except to maria", "gift 5$ nvda not to sdabcd2345", "send 5$ nvda never to maria", "transfer 5$ nvda but not to Maria", "pay 5$ nvda rather than to maria", "send 5$ nvda instead of to maria", "send 5$ nvda from to maria", "gift 5$ nvda nor to sd_abcd2345"]) {
    const r = interpret(m, null, CTX).result;
    const text = r && "message" in r ? r.message : "";
    assert.doesNotMatch(text, /type it like this:[^]*(@maria|SD-ABCD2345|0x582f)/i, `${m} => ${text}`);
    assert.doesNotMatch(text, /did you mean (@maria|SD-ABCD2345)/i, `${m} => ${text}`);
    assert.equal(r && "chips" in r ? (r.chips ?? []).length : 0, 0, m);
  }
  // A slip in the order's own words still gets the corrected order for the same person.
  const ok = interpret("sned 5$ nvda to @maria", null, CTX).result;
  assert.ok(ok && ok.kind === "error" && /send 5\$ of NVDA to @maria/.test(ok.message));
  // A bare name with nothing left out is still suggested.
  const plain = interpret("send 5$ nvda to maria", null, CTX).result;
  assert.ok(plain && "message" in plain && /did you mean @maria/i.test(plain.message), JSON.stringify(plain));
});

test("a person named after from is never the one to pay, unless a to comes between", () => {
  for (const m of ["send 5 usdc from wallet @john", "send 7 usd gold from vault @maria", "pay 5 usdc from my wallet SD-ABCD2345", "send 5 usdc from to @john", "$ 9 from wallet @john", "gift 5$ nvda from wallet @john", `send 5 usdc from wallet ${X}`]) {
    const r = interpret(m, null, CTX).result;
    assert.notEqual(r?.kind, "intent", m);
    assert.doesNotMatch(r && "message" in r ? r.message : "", /type it like this:[^]*(@john|@maria|SD-ABCD2345|0x582f)/i, m);
  }
  for (const start of ["send 5 usdc", "/send"]) {
    const d = interpret(start, null, CTX).draft;
    for (const a of ["from wallet @john", "from @john", "from to @john"]) assert.doesNotMatch(JSON.stringify(interpret(a, d, CTX)), /"to":\{/, `${start} / ${a}`);
  }
  for (const m of ["send 5 usdc from my wallet to @john", "send from my wallet 5 usdc to @john", "send 5 usdc to @john from my wallet", "send 5 usdc from wallet to @john"]) assert.equal(interpret(m, null, CTX).result?.kind, "intent", m);
});
