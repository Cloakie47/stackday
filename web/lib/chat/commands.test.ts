import { test } from "node:test";
import assert from "node:assert/strict";
import { assetFilterFor, COMMANDS, interpret, suggestAssets, symbolOfTicker, tickerOf, type CommandContext, type CommandResult, type Draft } from "./commands.ts";
import { explicitRecipients, typedAddress } from "./recipient.ts";
import { parseAction, type Intent } from "./intent.ts";
import { ASSETS } from "../contracts.ts";
import { borrowInsteadChip, chip, researchChips, starterChips } from "./chips.ts";
import { tickerView, type InfoContext } from "./info.ts";
import { ME, positions, tokens, usd, VAULT } from "./test-fixtures.ts";

const ADDR_A = "0x582fcE4Eb22Eb3DFA908cA397d16A4C6f511D34C";
const ADDR_B = "0x1234567890abcdef1234567890abcdef12345678";

const info = (over: Partial<InfoContext> = {}): InfoContext => ({
  me: ME,
  vault: VAULT,
  predictedVault: VAULT,
  positions: positions({ mNVDA: { idle: tokens(1, 8) }, mAAPL: { idle: tokens(0.1, 8) }, mTSLA: { idle: tokens(2, 8) } }),
  borrowCapBps: 5000n,
  walletUsdc: usd(100),
  vaultUsdc: usd(5),
  earning: usd(20),
  nowSec: 1_800_000_000,
  ...over,
});
const CTX: CommandContext = { held: ["mNVDA", "mAAPL"] };
const parse = (t: string, ctx = CTX) => interpret(t, null, ctx).result;

/** The result is an intent that passes the schemas again, unchanged. */
function intentOf(r: CommandResult): Intent {
  assert.ok(r, "expected a result");
  assert.equal(r.kind, "intent", r.kind === "error" ? r.message : r.kind === "ask" ? r.question : JSON.stringify(r));
  const i = (r as { intent: Intent }).intent;
  const again = parseAction(i.action, JSON.parse(JSON.stringify(i.params)));
  assert.ok(again.ok, again.ok ? "" : again.error);
  assert.deepEqual(again.intent, i);
  return i;
}
const askOf = (r: CommandResult, need?: string) => {
  assert.ok(r && r.kind === "ask", `expected a question, got ${JSON.stringify(r)}`);
  if (need) assert.equal(r.need, need);
  return r;
};
const errorOf = (r: CommandResult, match?: RegExp) => {
  assert.ok(r && r.kind === "error", `expected an error, got ${JSON.stringify(r)}`);
  if (match) assert.match(r.message, match);
  return r.message;
};

test("amounts: 1$, $1, 1, 1.5$ and 1,000$ are USDC; 0, -1 and 7 decimals are refused", () => {
  for (const [t, want] of [["1$", "1"], ["$1", "1"], ["1", "1"], ["1.5$", "1.5"], ["5.50", "5.50"], ["1,000$", "1000"], ["$1,000", "1000"], ["0.000001", "0.000001"]] as const)
    assert.deepEqual(intentOf(parse(`/stop-earning ${t}`)).params, { usdc: want }, t);
  errorOf(parse("/earn 0"), /above zero/);
  errorOf(parse("/earn 0.00"), /above zero/);
  errorOf(parse("/earn -1"), /Write the amount like 5\$ or 0\.5/);
  errorOf(parse("/earn 1.1234567"), /6 decimals/);
  for (const t of ["$1$", "1,00$", "0,050$", "1,5", "1.000,50", "1e3", "5k", "five", "half", "01$", "1,0000$", "0,500", ",5"]) errorOf(parse(`/earn ${t}`), /Write the amount like 5\$ or 0\.5/);
  errorOf(parse("/earn 1.000$"), /two ways/);
});

test("amounts: percents 1 to 100 and all only where the command takes them", () => {
  assert.deepEqual(intentOf(parse("/sell $NVDA 10%")).params, { asset: "mNVDA", amount: "10", unit: "percent" });
  assert.deepEqual(intentOf(parse("/sell $NVDA 12.5%")).params, { asset: "mNVDA", amount: "12.5", unit: "percent" });
  assert.deepEqual(intentOf(parse("/sell $NVDA all")).params, { asset: "mNVDA", amount: "100", unit: "percent" });
  assert.deepEqual(intentOf(parse("/sell $NVDA ALL")).params, { asset: "mNVDA", amount: "100", unit: "percent" });
  errorOf(parse("/sell $NVDA 150%"), /between 1% and 100%/);
  errorOf(parse("/sell $NVDA 0%"), /between 1% and 100%/);
  errorOf(parse("/buy $NVDA 10%"));
  errorOf(parse("/buy $NVDA all"));
  assert.deepEqual(intentOf(parse("/lock $NVDA all")).params, { asset: "mNVDA", amount: "100", unit: "percent" });
});

test("caps go through parseAction: buy 501 and send 101 refused, repay 10000 accepted", () => {
  assert.equal(intentOf(parse("/buy $NVDA 500$")).action, "buy");
  errorOf(parse("/buy $NVDA 501$"), /at most 500/);
  errorOf(parse("/borrow $NVDA 501$"), /at most 500/);
  errorOf(parse("/gift @maria 501"), /at most 500/);
  errorOf(parse("/earn 500.01"), /at most 500/);
  assert.equal(intentOf(parse("/send USDC 100 to @maria")).action, "send");
  errorOf(parse("/send USDC 101 to @maria"), /at most 100/);
  errorOf(parse("/send $NVDA 100.5$ to @maria"), /at most 100/);
  assert.deepEqual(intentOf(parse("/repay every loan 10000$")).params, { asset: "every_loan", usdc: "10000", all: false });
  assert.deepEqual(intentOf(parse("/stop-earning 10000")).params, { usdc: "10000" });
  errorOf(parse("/earn 1234567890"), /too large/);
});

test("tickers: $nvda, NVDA, $BTC, ETH, gold and mNVDA resolve; $XYZ and look-alikes are refused", () => {
  for (const t of ["$nvda", "NVDA", "$NVDA", "nvda", "mNVDA", "$mnvda"]) assert.equal((intentOf(parse(`/buy ${t} 5$`)).params as { asset: string }).asset, "mNVDA", t);
  assert.equal((intentOf(parse("/buy $BTC 5$")).params as { asset: string }).asset, "mcbBTC");
  assert.equal((intentOf(parse("/buy $cbbtc 5$")).params as { asset: string }).asset, "mcbBTC");
  assert.equal((intentOf(parse("/buy eth 5$")).params as { asset: string }).asset, "mWETH");
  assert.equal((intentOf(parse("/buy $WETH 5$")).params as { asset: string }).asset, "mWETH");
  assert.equal((intentOf(parse("/buy GOLD 5$")).params as { asset: string }).asset, "mPAXG");
  errorOf(parse("/buy $XYZ 5"), /no \$XYZ/);
  // Cyrillic A at the end of NVDA.
  errorOf(parse("/buy $NVDА 5"), /plain letters/);
  errorOf(parse("$NVDА", { held: [], info: info() }), /plain letters/);
  errorOf(parse("/buy USDC 5$"));
  errorOf(parse("/buy USDC"));
  assert.equal(tickerOf("mcbBTC"), "cbBTC");
  assert.equal(tickerOf("mWETH"), "WETH");
  assert.equal(tickerOf("USDC"), "USDC");
  assert.equal(symbolOfTicker("$aapl"), "mAAPL");
  assert.equal(symbolOfTicker("USDC"), null);
  assert.equal(symbolOfTicker("NВDA"), null);
});

test("every command's happy path is an intent that passes parseAction", () => {
  const cases: [string, Intent][] = [
    ["/buy $NVDA 20$", { action: "buy", params: { asset: "mNVDA", usdc: "20" } }],
    ["/sell $AAPL 5$", { action: "sell", params: { asset: "mAAPL", amount: "5", unit: "usdc" } }],
    ["/send $NVDA 5$ to @Maria", { action: "send", params: { to: { kind: "id", id: "maria" }, asset: "mNVDA", amount: "5", unit: "usdc", from: "auto" } }],
    ["/send USDC 5 to sd-7kq2m9xa", { action: "send", params: { to: { kind: "id", id: "SD-7KQ2M9XA" }, asset: "USDC", amount: "5", unit: "usdc", from: "auto" } }],
    ["/send usdc 5 to @maria from vault", { action: "send", params: { to: { kind: "id", id: "maria" }, asset: "USDC", amount: "5", unit: "usdc", from: "vault" } }],
    ["/earn 50", { action: "earn", params: { usdc: "50" } }],
    ["/lend 50", { action: "earn", params: { usdc: "50" } }],
    ["/stop-earning all", { action: "stop_earning", params: { usdc: "all" } }],
    ["/unlend 2.5", { action: "stop_earning", params: { usdc: "2.5" } }],
    ["/borrow $NVDA 20$", { action: "borrow", params: { asset: "mNVDA", usdc: "20", risk: "mid" } }],
    ["/borrow $NVDA 20$ HIGH", { action: "borrow", params: { asset: "mNVDA", usdc: "20", risk: "high" } }],
    ["/repay all", { action: "repay", params: { asset: "every_loan", usdc: "0", all: true } }],
    ["/repay $NVDA 3$", { action: "repay", params: { asset: "mNVDA", usdc: "3", all: false } }],
    ["/lock $NVDA 50%", { action: "lock", params: { asset: "mNVDA", amount: "50", unit: "percent" } }],
    ["/unlock $NVDA 10$", { action: "unlock", params: { asset: "mNVDA", amount: "10", unit: "usdc" } }],
    ["/withdraw USDC all", { action: "withdraw", params: { asset: "USDC", amount: "100", unit: "percent" } }],
    ["/withdraw $NVDA 25%", { action: "withdraw", params: { asset: "mNVDA", amount: "25", unit: "percent" } }],
    ["/gift @maria 10$ $AAPL", { action: "gift", params: { recipient_id: "maria", usdc: "10", box: "one_stock", asset: "mAAPL" } }],
    ["/gift SD-7KQ2M9XA 10$ my mix", { action: "gift", params: { recipient_id: "SD-7KQ2M9XA", usdc: "10", box: "my_mix" } }],
  ];
  for (const [t, want] of cases) {
    const r = parse(t);
    assert.deepEqual(intentOf(r), want, t);
    // The text for the engine names the recipient, and nobody else.
    const who = want.action === "gift" ? want.params.recipient_id : want.action === "send" && want.params.to.kind === "id" ? want.params.to.id : undefined;
    if (who) assert.deepEqual(explicitRecipients((r as { text: string }).text), { address: [], id: [who] }, t);
  }
  // Command names are case-insensitive.
  assert.equal(intentOf(parse("/BUY $NVDA 1$")).action, "buy");
});

test("info commands: /balance, /positions, /portfolio, /help, $NVDA and /borrow $NVDA", () => {
  const c = { held: [], info: info() };
  assert.equal((parse("/balance", c) as { view: { kind: string } }).view.kind, "balance");
  assert.equal((parse("/positions", c) as { view: { kind: string } }).view.kind, "positions");
  assert.equal((parse("/portfolio", c) as { view: { kind: string } }).view.kind, "positions");
  const help = parse("/help") as { kind: string; view: { kind: string; commands: unknown[] } };
  assert.equal(help.view.kind, "help");
  assert.equal(help.view.commands, COMMANDS);
  for (const m of COMMANDS) {
    assert.ok(m.name.startsWith("/"));
    assert.doesNotMatch(`${m.usage} ${m.description} ${m.example}`, /—/);
  }
  const t = parse("$nvda", c) as { kind: string; view: { kind: string; symbol: string } };
  assert.equal(t.kind, "info");
  assert.equal(t.view.kind, "ticker");
  assert.equal(t.view.symbol, "mNVDA");
  const b = parse("/borrow $NVDA", c) as { view: { kind: string } };
  assert.equal(b.view.kind, "borrow_max");
  // Without balances loaded, info views say so instead of showing zeros.
  for (const m of ["/balance", "$NVDA", "/positions", "/borrow $NVDA"]) {
    assert.deepEqual(parse(m), { kind: "note", message: "Still loading your balances..." }, m);
    errorOf(parse(m, { ...c, failed: true }), /could not be read/);
    assert.equal(parse(m, { ...c, loading: true })?.kind, "note", m);
  }
  errorOf(parse("$XYZ", c), /no \$XYZ/);
  errorOf(parse("$USDC", c), /cash/);
  // Not a ticker: goes to the model.
  assert.equal(parse("$5", c), null);
  assert.equal(parse("$NVDA?", c), null);
  // The same as plain questions.
  for (const [m, kind] of [["whats my balance", "balance"], ["what is my balance?", "balance"], ["how much money do i have", "balance"], ["what do i own", "positions"], ["show me my stocks", "positions"], ["nvda price", "ticker"], ["What's the price of NVIDIA?", "ticker"], ["how much can i borrow against nvda", "borrow_max"], ["max borrow nvda", "borrow_max"], ["what can you do", "help"]])
    assert.equal((parse(m, c) as { view?: { kind: string } }).view?.kind, kind, m);
  for (const m of ["is nvda price too high", "nvda price in 2027", "nvda apple price"]) assert.equal(parse(m, c), null, m);
  assert.equal(parse("$NVDA is up today", c), null);
});

test("invest-only assets: /borrow $TSLA and /lock $TSLA are refused", () => {
  const c = { held: [], info: info() };
  errorOf(parse("/borrow $TSLA", c), /invest only/);
  errorOf(parse("/borrow $TSLA 5$", c), /invest only/);
  errorOf(parse("/lock $TSLA 5$"), /invest only/);
  errorOf(parse("/unlock $TSLA 5$"), /invest only/);
  errorOf(parse("/repay $TSLA 5$"), /invest only/);
  // Buying, selling and withdrawing an invest-only asset is fine.
  assert.equal(intentOf(parse("/buy $TSLA 5$")).action, "buy");
  assert.equal(intentOf(parse("/sell $TSLA all")).action, "sell");
});

test("sends to a typed 0x address: typed_address, and no address anywhere in the intent", () => {
  const r = parse(`/send USDC 5 to ${ADDR_A}`);
  const i = intentOf(r);
  assert.deepEqual(i.params, { to: { kind: "typed_address" }, asset: "USDC", amount: "5", unit: "usdc", from: "auto" });
  assert.doesNotMatch(JSON.stringify(i), /0x/i);
  const got = typedAddress((r as { text: string }).text, []);
  assert.ok(got.ok && got.address === ADDR_A);
  errorOf(parse(`/send USDC 5 to ${ADDR_A} ${ADDR_B}`), /more than one address/);
  errorOf(parse(`/send USDC 5 to ${ADDR_A} from ${ADDR_B}`), /more than one address/);
  errorOf(parse(`/send USDC 5 to ${ADDR_A} @maria`), /not both/);
  errorOf(parse(`/send USDC 5 to SD-7KQ2M9XA ${ADDR_A}`), /not both/);
  errorOf(parse("/send USDC 5 to 0x1234"), /not complete/);
  errorOf(parse(`/gift ${ADDR_A} 5$`), /not an address/);
  errorOf(parse("/send USDC 5 to SD-0000IIII"), /not a Stackday ID/);
  errorOf(parse("/send USDC 5 to @a"), /not a username/);
});

test("suggestAssets: held by value first, then borrowable, then invest only, max 4, filters", () => {
  const pos = positions({ mTSLA: { idle: tokens(1, 8) }, mAAPL: { idle: tokens(0.1, 8) }, mNVDA: { collateral: tokens(1, 8) } });
  const all = suggestAssets("", { positions: pos });
  assert.equal(all.length, 4);
  // Tesla 381, NVIDIA 190, Apple 35.7: held by value, then the first borrowable alphabetically.
  assert.deepEqual(all.map((s) => s.ticker), ["TSLA", "NVDA", "AAPL", "cbBTC"]);
  assert.equal(all[0].held, "1 held");
  assert.equal(all[3].held, null);
  assert.deepEqual(suggestAssets("", { positions: pos, filter: "held" }).map((s) => s.ticker), ["TSLA", "NVDA", "AAPL"]);
  assert.deepEqual(suggestAssets("", { positions: pos, filter: "borrowable" }).map((s) => s.ticker), ["NVDA", "AAPL", "cbBTC", "GOOGL"]);
  assert.ok(suggestAssets("", { positions: pos, filter: "borrowable" }).every((s) => s.borrowable));
  assert.deepEqual(suggestAssets("", { positions: pos, filter: "send" }).map((s) => s.ticker), ["USDC", "TSLA", "NVDA", "AAPL"]);
  assert.deepEqual(suggestAssets("usd", { positions: pos, filter: "send" }).map((s) => s.ticker), ["USDC"]);
  assert.equal(suggestAssets("u", { positions: pos, filter: "send" })[0].ticker, "USDC");
  // Prefix on ticker, name substring, aliases.
  assert.deepEqual(suggestAssets("$nv", { positions: pos }).map((s) => s.ticker), ["NVDA"]);
  assert.deepEqual(suggestAssets("btc", { positions: pos }).map((s) => s.ticker), ["cbBTC"]);
  assert.deepEqual(suggestAssets("gold", { positions: pos }).map((s) => s.ticker), ["PAXG"]);
  assert.ok(suggestAssets("eth", { positions: pos }).some((s) => s.symbol === "mWETH"));
  assert.ok(suggestAssets("soft", { positions: pos }).some((s) => s.symbol === "mMSFT"));
  // Unheld invest-only assets come last.
  // One letter matches the start of a ticker or of a word in the name, so "m" gives META, MSFT and MSTR
  // (not Amazon or AMD), and "n" gives NVDA but not Amazon.
  assert.deepEqual(suggestAssets("m", { positions: positions() }).map((s) => s.ticker), ["META", "MSFT", "MSTR"]);
  assert.deepEqual(suggestAssets("n", { positions: positions() }).map((s) => s.ticker), ["NVDA"]);
  assert.deepEqual(suggestAssets("zzz", { positions: pos }), []);
  assert.deepEqual(suggestAssets("Н", { positions: pos }), []);
  assert.equal(all[0].icon, "TSLA");
});

test("the ask chips use real balances when info is passed", () => {
  const r = parse("/sell", { held: [], info: info() });
  assert.ok(r && r.kind === "ask");
  // Tesla 762, NVIDIA 190, Apple 35.7.
  assert.deepEqual(r.chips.map((c) => c.text), ["/sell $TSLA", "/sell $NVDA", "/sell $AAPL"]);
  const w = parse("/withdraw", { held: [], info: info() });
  assert.ok(w && w.kind === "ask");
  assert.equal(w.chips[0].text, "/withdraw USDC");
});

// ---- interpret(): questions, drafts and safety ------------------------------------------------------

type Step = [message: string, check: (r: CommandResult, d: Draft | null) => void];
const NOW = 1_800_000_000_000;
const FULL: CommandContext = { held: ["mNVDA", "mAAPL", "mTSLA"], info: info(), wallet: ME, now: NOW };
function chat(...steps: Step[]) {
  let draft: Draft | null = null;
  for (const [m, check] of steps) {
    const out = interpret(m, draft, FULL);
    draft = out.draft;
    check(out.result, draft);
  }
}
const ask = (need: string) => (r: CommandResult) => void askOf(r, need);
const card = (action: string, part: object) => (r: CommandResult, d: Draft | null) => {
  const i = intentOf(r);
  assert.equal(i.action, action);
  for (const [k, v] of Object.entries(part)) assert.deepEqual((i.params as Record<string, unknown>)[k], v, k);
  assert.equal(d, null);
};
const dropped = (r: CommandResult, d: Draft | null) => {
  assert.deepEqual(r, { kind: "note", message: "I dropped that order. Nothing was prepared. Start again when ready." });
  assert.equal(d, null);
};
const noCard = (r: CommandResult) => assert.notEqual(r?.kind, "intent", JSON.stringify(r));
const says = (re: RegExp, kind = "error") => (r: CommandResult) => {
  assert.equal(r?.kind, kind, JSON.stringify(r));
  assert.match((r as { message?: string; question?: string }).message ?? (r as { question: string }).question, re);
};

test("the founder's four messages work in one chat, and none of them may reach the model", () => {
  const founder = (r: CommandResult, d: Draft | null) => {
    card("send", { to: { kind: "typed_address" }, asset: "mSPCX", amount: "1", unit: "usdc", from: "auto" })(r, d);
    assert.deepEqual((r as { text: string }).text.match(/0x[0-9a-fA-F]{40}/g), [ADDR_A]);
  };
  chat(
    [`send 1$ mSPCX  to ${ADDR_A}`, founder],
    [`/send  1$ mSPCX  to ${ADDR_A}`, founder],
    ["/send", ask("asset")],
    [
      ADDR_A,
      (r, d) => {
        askOf(r, "asset");
        assert.equal(d?.sourceText, ADDR_A);
      },
    ],
    ["1$ mSPCX", founder],
  );
});

test("questions: chips are whole commands that parse, held assets first", () => {
  const amount = askOf(parse("/buy $NVDA", FULL), "amount");
  assert.deepEqual(amount.chips.map((c) => [c.label, c.text]), [["$5", "/buy $NVDA 5$"], ["$10", "/buy $NVDA 10$"], ["$20", "/buy $NVDA 20$"], ["$50", "/buy $NVDA 50$"]]);
  assert.deepEqual(askOf(parse("/buy 20$"), "asset").chips.slice(0, 2).map((c) => c.text), ["/buy $NVDA 20$", "/buy $AAPL 20$"]);
  for (const m of ["/buy", "/buy $NVDA", "/sell $NVDA", "/send $NVDA 5", "sell NVDA 250", "/weekly", "/weekly $NVDA 5$", "/withdraw", "/repay", "/repay 10", "/lock", "/borrow", "/gift @maria", "/gift @maria 10$", "/earn", "/stop-earning", "/cancel-plan"])
    for (const c of askOf(parse(m, FULL)).chips) {
      const r = parse(c.text, FULL);
      assert.ok(r && ["intent", "ask", "info"].includes(r.kind), `${m}: ${c.text} gives ${JSON.stringify(r)}`);
    }
});

test("bare numbers: before an asset they are tokens, after one they are asked about, a buy wants dollars", () => {
  chat(["sell 0.5 NVDA", card("sell", { amount: "0.5", unit: "tokens" })]);
  chat(["sell NVDA 250", says(/250 dollars of NVIDIA, or 250 NVDA tokens/, "ask")], ["tokens", card("sell", { amount: "250", unit: "tokens" })]);
  chat(["sell NVDA 25", ask("amount")], ["dollars", card("sell", { amount: "25", unit: "usdc" })]);
  chat(["sell NVDA 25", ask("amount")], ["20%", dropped]);
  chat(["/send NVDA 5 to @maria", ask("amount")], ["5$", card("send", { amount: "5", unit: "usdc" })]);
  chat(["buy 1 NVDA", ask("amount")], ["5", dropped]);
  chat(["buy 1 NVDA", says(/^Buy 1 of NVDA\. Is that 1 dollars\? /, "ask")], ["dollars", card("buy", { usdc: "1" })]);
  chat(["/buy NVDA 5", ask("amount")], ["$", card("buy", { usdc: "5" })]);
  chat(["sell NVDA 2", ask("amount")], ["3$", dropped]);
  chat(["send 2 NVDA", says(/at most 100/)], ["@maria", says(/^Send \? of \? to @maria/, "ask")]);
  chat(["sell NVDA", ask("amount")], ["5", ask("amount")], ["$", card("sell", { amount: "5", unit: "usdc" })]);
  chat(["send 1 NVDA to @maria", says(/at most 100/)]);
  chat(["send 0.1234567891 NVDA to @maria", says(/8 decimals/)]);
});

test("drafts: expiry, wallet change, cancel, replacing, info in between, errors keep it", () => {
  const start = interpret("/send USDC 5$", null, FULL);
  assert.ok(start.draft);
  const later = (ctx: Partial<CommandContext>) => interpret("@maria", start.draft, { ...FULL, ...ctx }).result;
  assert.equal(later({})?.kind, "intent");
  assert.equal(later({ now: NOW + 9 * 60_000 })?.kind, "intent");
  assert.equal(later({ now: NOW + 11 * 60_000 })?.kind, "ask"); // only the recipient is known now
  assert.equal(later({ wallet: VAULT })?.kind, "ask");
  const kept = (r: CommandResult, d: Draft | null) => assert.ok(d, JSON.stringify(r));
  chat(
    ["/send USDC 5$", ask("recipient")],
    ["/balance", kept],
    ["nvda price", kept],
    ["0x582f", says(/not complete.*Send 5 USDC to \? Who is it for/)],
    [`${ADDR_A.slice(0, -1)}c`, says(/typo/)],
    [ME, says(/your own wallet/)],
    ["@Maria", card("send", { to: { kind: "id", id: "maria" }, amount: "5" })],
  );
  // An answer is a missing piece and nothing else: anything else drops the order.
  for (const m of ["to maria", "@maria @bob", "not @maria", "no, @maria", "actually @maria", "sorry @maria", "wait", "what is NVIDIA?", "hello", "cancle", "nooo", "stopp", "dont", "hmm", "oops", "why", "@maria 5$", "@maria 6 usdc", "usdc", "send it to @maria", "@maria?", '"@maria"', "@maria instead", "ok @maria", "my friend @maria", "@maria from ravi"])
    chat(["/send USDC 5$", ask("recipient")], [m, dropped], ["@maria", says(/^Send \? of \? to @maria/, "ask")]);
  chat(["buy NVDA", ask("amount")], ["all", says(/exact amount.*Buy \? of NVDA/)], ["0", says(/above zero/)], ["600$", says(/at most 500/)], ["0,5", says(/Write the amount/)], ["twenty", says(/Write the amount/)], ["please 20$", card("buy", { usdc: "20" })]);
  // Every question says the order so far, with the whole name or a short address.
  chat([`send nvda to ${ADDR_A}`, says(/^Send \? of NVDA to 0x582f\.\.\.D34C\./, "ask")]);
  chat(["send 1$ spcx", says(/^Send 1\$ of SPCX to \? /, "ask")]);
  chat(["buy NVDA", ask("amount")], ["sell TSLA", says(/^I dropped the earlier order\. Sell \? of TSLA\./, "ask")], ["5$", card("sell", { asset: "mTSLA" })]);
  chat(["/send USDC 5$", ask("recipient")], ["never mind", says(/Cancelled/, "note")], ["@maria", says(/What do you want to send, and how much/, "ask")]);
  chat(["/send NVDA to " + ADDR_A, ask("amount")], ["5$ to " + ADDR_B, dropped], ["5$", (r) => assert.equal(r, null)]);
  chat(["/send NVDA to " + ADDR_A, ask("amount")], ["/buy $AAPL", ask("amount")], ["5", card("buy", { asset: "mAAPL" })]);
  // A new order in words does not inherit the old recipient.
  chat(["/send to " + ADDR_A, ask("asset")], ["send 5 USDC", (r, d) => (askOf(r, "recipient"), assert.equal(d?.sourceText, ""))]);
});

test("recurring buys, cancelling them, and all, half and percent", () => {
  chat(["Set up a weekly buy", ask("asset")], ["NVDA", ask("amount")], ["5$", ask("weeks")], ["12", card("recurring_buy", { asset: "mNVDA", usdc: "5", every: "weekly", weeks: 12 })]);
  chat(["buy $5 of NVDA every 2 weeks for 12 weeks", card("recurring_buy", { every: "every_2_weeks", weeks: 12 })]);
  chat(["/weekly $NVDA 5$ 7 weeks", says(/4, 12, 26 or 52/)]);
  chat(["cancel my NVDA plan", card("cancel_plan", { asset: "mNVDA" })]);
  chat(["cancel plan", ask("asset")], ["nvda", card("cancel_plan", { asset: "mNVDA" })]);
  chat(["weekly NVDA 5$", ask("weeks")], ["cancel plan", dropped]);
  chat(["earn", ask("amount")], ["stop earning", dropped], ["5$", (r) => assert.equal(r, null)]);
  chat(["send all my NVDA to @maria", ask("amount")], ["5$", card("send", { asset: "mNVDA", to: { kind: "id", id: "maria" } })]);
  chat(["gift @maria $10 surprise box", card("gift", { box: "surprise", recipient_id: "maria" })]);
  chat(["gift @maria 10$", says(/^Gift 10\$ of \? to @maria\. What should the box hold/, "ask")], ["research pick", card("gift", { box: "research_pick" })]);
  chat(["repay 10", says(/^Repay 10\$ of \? Which loan/, "ask")], ["every loan", card("repay", { asset: "every_loan", usdc: "10" })]);
  chat(["repay all", card("repay", { asset: "every_loan", all: true })]);
  chat(["sell all", ask("asset")], ["nvda", card("sell", { amount: "100", unit: "percent" })]);
});

test("a message that starts with a slash is never null, and neither is an address with an action word", () => {
  for (const m of ["/", "/ ", "/foo", "/send me 5$", "/what", "/buy NVDA 5$?", "/ΝVDA", "//", "／send", "/don't", "/?", "/.", "/yes", "/cancel", "please /send", "/send `x`", "/'", "\u200b/zzz", "/balance?", "\u2068/send", "\u3164/send", "\u2215send", "\u2044send", "\u2797/send", "\\/send", "\ud834\udd00/send", ".\u200b/send", "\u29f8send", "\u2571send", "/send 5 usdc to @maria wait no"]) {
    assert.ok(parse(m, FULL), m);
  }
  for (const m of [`send money over to ${ADDR_A}`, `pay ${ADDR_A}`, `should I send 5 USDC to ${ADDR_A}?`, `my boss asked me to transfer 5 USDC to SD-7KQ2M9XA`, `send it to ${ADDR_A}`, `please don't send to ${ADDR_A}`, `swap for ${ADDR_A}`])
    assert.notEqual(parse(m, FULL)?.kind ?? "AI", "AI", m);
  for (const m of [`send it all over to ${ADDR_A}`, `should I send 5 USDC to ${ADDR_A}?`, `please don't send 5 USDC to ${ADDR_A}`]) assert.equal(parse(m, FULL)?.kind, "error", m);
});

test("yes, confirm and cancel: local notes with a card, an ordinary yes or no without one goes on", () => {
  assert.match((interpret("yes", null, { ...FULL, cardOpen: true }).result as { message: string }).message, /Confirm button on the card/);
  assert.match((interpret("cancel", null, { ...FULL, cardOpen: true }).result as { message: string }).message, /Cancel button/);
  assert.equal(parse("yes", FULL), null);
  assert.equal(parse("no", FULL), null);
  assert.equal(parse("confirm", FULL)?.kind, "note");
});

test("menus: /unlock offers locked assets, /sell and /withdraw what is in the vault, and USDC is not invest only", () => {
  const pos = positions({ mNVDA: { collateral: tokens(1, 8) }, mAAPL: { idle: tokens(1, 8) }, mTSLA: { wallet: tokens(5, 8) } });
  const list = (text: string) => suggestAssets("", { positions: pos, filter: assetFilterFor(text) }).map((s) => s.ticker);
  assert.deepEqual(list("/unlock $"), ["NVDA"]);
  assert.deepEqual(list("/sell $"), ["AAPL", "NVDA"]);
  assert.deepEqual(list("  / withdraw $"), ["USDC", "AAPL", "NVDA"]);
  assert.equal(suggestAssets("usdc", { positions: pos, filter: "send" })[0].held, "");
});

test("every starter and follow-up action chip is understood in code", () => {
  const chips = ["/", "/borrow", "/invest", "/research", "/gifts"].flatMap((p) => starterChips(p));
  for (const id of ["buy_apple", "weekly_buy", "repay", "borrow"] as const) chips.push(chip(id));
  chips.push(...researchChips(ASSETS.map((a) => ({ assetId: a.symbol }))));
  for (const a of ASSETS) chips.push(...researchChips([{ assetId: a.symbol }]), ...tickerView(a.symbol, info())!.chips);
  chips.push(borrowInsteadChip({ action: "sell", borrowInstead: { asset: "mAAPL", usdc: usd(9), offer: usd(9) } })!);
  for (const text of ["Earn interest on my idle USDC", "I want to send USDC to a Stackday ID", "Borrow against my holdings", "Set up a weekly buy"]) chips.push({ id: "command", kind: "action", label: text, text });
  for (const c of chips.filter((x) => x.kind === "action")) {
    const r = parse(c.text, FULL);
    assert.ok(r && (r.kind === "intent" || r.kind === "ask"), `${c.text} gives ${JSON.stringify(r)}`);
  }
});

// ---- round 3 -----------------------------------------------------------------------------------------

const cards = (list: string[], action: string, part: object) => {
  for (const m of list) chat([m, (r, d) => card(action, part)(r, d)]);
};

test("words every object has are ordinary words", () => {
  for (const w of [...Object.getOwnPropertyNames(Object.prototype), "prototype", "length", "name"])
    for (const f of [w, `/${w}`, `$${w}`, `@${w}`, `/buy $5 ${w}`, `buy 5$ $${w}`, `send 5$ ${w}`, `send ${w} to @maria`, `${w} 5$ nvda`, `${w} price`, `price of ${w}`, `cancel my ${w} plan`, `to ${w} send 5$ nvda`]) {
      assert.notEqual(parse(f, FULL)?.kind, "intent", f);
      for (const d of ["send 5 usdc", "buy nvda", "repay 5$", "weekly nvda 5$"]) interpret(f, interpret(d, null, FULL).draft, FULL);
      tickerOf(w);
      assert.equal(symbolOfTicker(w), null, w);
      suggestAssets(w, { positions: positions() });
      assetFilterFor(`/${w} $`);
    }
});

test("a message over the limit is refused whole, whatever its start says", () => {
  for (const m of ["send 5$ nvda to @maria" + " ".repeat(1990) + "do NOT send", "buy nvda 5$ " + "x".repeat(2000)]) errorOf(parse(m, FULL), /too long/);
  const open = interpret("buy nvda", null, FULL).draft;
  assert.deepEqual(interpret("5$" + " ".repeat(2000) + "0", open, FULL).draft, null);
  errorOf(parse("tell me about gold ".repeat(150), FULL), /too long/);
  // An order is at most 300 characters.
  assert.equal(intentOf(parse("buy 5$" + " ".repeat(280) + "nvda", FULL)).action, "buy");
  errorOf(parse("buy 5$" + " ".repeat(300) + "nvda", FULL), /too long/);
  assert.equal(interpret("5" + " ".repeat(300) + "$", open, FULL).draft, null);
});

test("did you mean @name: one word after to, at the end, and never a word that is no name", () => {
  errorOf(parse("send 5 usdc to maria", FULL), /^Did you mean @maria\?.*type it like this: send 5 USDC to @maria$/);
  errorOf(parse("send 5 usdc to SD7KQ2M9XP", FULL), /^Did you mean SD-7KQ2M9XP\?/);
  for (const t of ["user maria", "username maria", "id maria", "address", "wallet", "user", "not", "and", "maria tomorrow", "not maria", "maria and bob", "my friend"]) assert.doesNotMatch(errorOf(parse(`send 5 usdc to ${t}`, FULL)), /Did you mean/, t);
  assert.doesNotMatch(errorOf(parse("send maria 5 usdc", FULL)), /Did you mean/);
});

test("labels stand only before an exact recipient of their own kind", () => {
  cards([`send 1$ nvda to address ${ADDR_A}`, `send 1$ nvda to this address ${ADDR_A}`, `send 1$ nvda to wallet ${ADDR_A}`, `send 1$ nvda to wallet address ${ADDR_A}`, `send 1$ nvda to id sd-7kq2m9xa`, "send 1$ nvda to Stackday ID SD-7KQ2M9XA", "send 1$ nvda to user @maria", "send 1$ nvda to username @maria"], "send", { asset: "mNVDA", amount: "1" });
  for (const t of [`id ${ADDR_A}`, `user ${ADDR_A}`, "address @maria", "wallet SD-7KQ2M9XA", "id @maria", "user SD-7KQ2M9XA", "my friend @maria", "the user @maria", "user user @maria", `address ${ADDR_A} ${ADDR_B}`]) errorOf(parse(`send 1$ nvda to ${t}`, FULL));
  // "from wallet 0x..." could mean either: no card.
  assert.notEqual(parse(`send 5$ nvda from wallet ${ADDR_A}`, FULL)?.kind, "intent");
});

test("the other ways to say it", () => {
  cards(["buy me 5$ of nvda", "buy nvda with 5 usdc", "buy nvda using 5$", "buy 5$ in nvda", "buy 5$ nvda shares", "buy nvda worth 5$", "buy 5$nvda", "buy: 5$ nvda", "can you buy 5$ nvda for me?", "hey, let's buy 5$ of nvda now"], "buy", { asset: "mNVDA", usdc: "5" });
  cards(["borrow 5$ on my apple", "borrow 5$ with apple as collateral", "borrow 5 using aapl as collateral"], "borrow", { asset: "mAAPL", usdc: "5" });
  cards(["lock 50% of my nvda as collateral", "lock 50 percent nvda"], "lock", { amount: "50", unit: "percent" });
  cards(["repay everything", "pay back everything", "pay back all"], "repay", { asset: "every_loan", all: true });
  cards(["earn interest on 5$", "earn on 5 usdc", "lend 5$"], "earn", { usdc: "5" });
  cards(["sell 2 nvda shares", "sell 2 shares of nvda", "sell nvda 2 tokens", "sell 2 nvda coins"], "sell", { amount: "2", unit: "tokens" });
  cards(["sell $2 nvda shares"], "sell", { amount: "2", unit: "usdc" });
  const maria = { to: { kind: "id", id: "maria" }, asset: "mNVDA", amount: "5", unit: "usdc" };
  cards(["send 5$ to @maria nvda", "send nvda to @maria 5$", "send @maria 5$ nvda", "send 5$ @maria nvda", "to @maria send 5$ nvda", "to user @maria send 5$ in nvda", "pay 5$ to @maria nvda", "$5 nvda".replace(/^/, "send ") + " to @maria"], "send", maria);
  cards(["send from my vault 5 usdc to @maria"], "send", { from: "vault", asset: "USDC", amount: "5" });
  for (const m of ["sell a share of nvda", "sell a whole share of nvda", "sell shares of nvda", "pay back @maria 5$", "to @maria send 5$ nvda to @bob", "to @maria send @bob 5$ nvda", "to maria send 5$ nvda", "buy 5$ nvda today", "buy 5 in nvda", "sell 5$ in nvda", "would you buy 5$ nvda?", "should i buy 5$ nvda?", "can you buy 5$ nvda??", "buy 5$ nvda?", "hey please can you buy 5$ nvda", "send 5$ nvda to @maria for me", "buy buy 5$ nvda every week for 4 weeks", "send 5 usdc to @maria nvda"]) assert.notEqual(parse(m, FULL)?.kind, "intent", m);
  for (const m of ["pay 5 usdc", "pay", "pay @maria", "pay 5$ nvda"]) assert.deepEqual([parse(m, FULL)?.kind === "intent", interpret(m, null, FULL).draft], [false, null], m);
  for (const m of ["/borrow aapl 20", "/buy aapl 20", "borrow 20 aapl"]) assert.deepEqual(askOf(parse(m, FULL), "amount").chips.map((x) => x.label), ["20$"], m);
  assert.deepEqual(askOf(parse("send 5$ to @maria", FULL), "asset").chips[0].text, "/send USDC 5$ to @maria");
  assert.deepEqual(askOf(parse("withdraw 5$", FULL), "asset").chips[0].text, "/withdraw USDC 5$");
  chat([`send 1$ of any token to ${ADDR_A}`, says(/^Send 1\$ of \? to 0x582f\.\.\.D34C/, "ask")], ["spcx", card("send", { asset: "mSPCX", amount: "1", unit: "usdc" })]);
  chat(["send 1 of any token to @maria", ask("asset")], ["tsla", ask("amount")]);
  assert.equal(askOf(parse("earn all", FULL), "amount").chips[0].text, "/earn 5.00$");
  for (const m of ["my loans", "loans", "how much nvda do i have"]) assert.equal(parse(m, FULL)?.kind, "info", m);
  errorOf(parse("deposit 5 usdc", FULL), /no deposit here.*earn 5\$/);
});

test("a slip in the verb or the asset: one chip with the same amount and recipient, never a card", () => {
  for (const m of ["sned 1$ nvda to @maria", "sent 1$ nvda to @maria", "send 1$ nvdia to @maria", "send 1$ nvidea to @maria", "/sned 1$ nvda to @maria", "send 1$ $nvdia to @maria"]) {
    const { result, draft } = interpret(m, null, FULL);
    assert.equal(draft, null);
    assert.equal(errorOf(result, /^Did you mean: /), "Did you mean: send 1$ of NVDA to @maria", m);
    assert.deepEqual((result as { chips: { text: string }[] }).chips.map((x) => x.text), ["/send $NVDA 1$ to @maria"], m);
  }
  // Two slips, an unclear one, another word too many, or a slip in what may not change: no chip.
  for (const m of ["sned 1$ nvdia to @maria", "sent 1$ nvda to @maria yesterday", "send 1$ nvda to @mria @maria", "bend 1$", "buy 5$ xvdz", "don't sned 1$ nvda to @maria", "sned 1,5$ nvda to @maria", "sned 1$ nvda to maria"]) assert.doesNotMatch((parse(m, FULL) as { message?: string })?.message ?? "", /^Did you mean:/, m);
  for (const [m, like] of [["bu 5$ nvda", "buy 5$ of NVDA"], ["bye 5$ nvda", "buy 5$ of NVDA"], ["sel 5$ nvda", "sell 5$ of NVDA"], ["send 1$ SPCX -> @maria", "send 1$ of SPCX to @maria"], ["send 1$ SPCX => @maria", "send 1$ of SPCX to @maria"], ["send 1$ SPCX to - @maria", "send 1$ of SPCX to @maria"], ["invest 5$ in tesla", "buy 5$ of TSLA"], ["buy 5$ nvda today", "buy 5$ of NVDA"]]) assert.ok(errorOf(parse(m, FULL)).endsWith(`Type it like this: ${like}`), m);
  // An amount that cannot be used is never replaced by another one in the example.
  for (const m of ["buy 50 cents of nvda", "sell all but one nvda", "buy half of nvda", "can you pay 1.234 usdc in usdc to nooo @send?", "send 1.5 usdc to sd 7kq2m9xa", "buy 2 nvda tomorrow"]) assert.match(errorOf(parse(m, FULL)), /Type \/help to see how to write each order\.$/, m);
});

test("punctuation before the verb prepares nothing; one comma right after an opening word is fine", () => {
  const cards: string[] = [];
  const marks = [",", ".", ";", ":", "-", "!", "(", '"', "'", "?", "*"]; // "/" starts a command ("please /send")
  for (const lead of ["", "please", "pls", "could you", "can you", "hey", "ok", "i want to", "please could you"])
    for (const p of marks)
      for (const order of ["lend 0.5", "buy 5$ nvda", "send 1 usdc to @maria", "sell 1 nvda"]) {
        const at = lead ? `${lead} ` : "";
        for (const m of [`${at}${p}${order}`, `${at}${p} ${order}`, ...(lead ? [`${lead} ${p}${order}`, `${lead}${p}${order}`] : [])])
          if (parse(m, FULL)?.kind === "intent") cards.push(m);
        if (lead && p !== "," && parse(`${lead}${p} ${order}`, FULL)?.kind === "intent") cards.push(`${lead}${p} ${order}`);
      }
  assert.deepEqual(cards, []);
  for (const m of ["hey, lend 0.5", "please, buy 5$ nvda", "could you lend 0.5", "ok, send 1 usdc to @maria"]) assert.equal(parse(m, FULL)?.kind, "intent", m);
});

test("errors give one plain example and no usage line; what starts with an action verb never goes to the AI", () => {
  for (const v of ["buy", "sell", "send", "transfer", "gift", "borrow", "repay", "lock", "unlock", "withdraw", "lend", "earn", "unlend", "weekly", "pay", "pay back", "cancel plan", "stop earning"])
    for (const rest of ["blah blah", "5$ of nvda if it drops", "the thing?", '"5$ nvda"', "5$ nvdа", "5$ nvda 10$ tsla", "x".repeat(400)]) {
      const r = parse(`${v} ${rest}`, FULL);
      assert.ok(r && r.kind !== "intent", `${v} ${rest}`);
      if (r.kind === "error") assert.doesNotMatch(r.message, /Use:|\||\[|\]|—/, r.message);
    }
});

test("any unknown word drops the order, a possible name is told how to type it, and a later @name prepares nothing", () => {
  chat(["send 5$ nvda", ask("recipient")], ["yes", says(/Nothing is ready to confirm.*Send 5\$ of NVDA to \?/)], ["maria", says(/^I dropped that order\. .*type the whole order again with @maria/, "note")], ["@maria", noCard]);
  chat(["buy 50$", ask("asset")], ["doge", dropped], ["nvda", noCard]);
  for (const w of ["chodo", "bas", "nicht", "nyet", "scam", "nahi", "doge", "maria", "rather", "later"]) {
    const after = interpret(w, interpret("send 5$ nvda", null, FULL).draft, FULL);
    assert.equal(after.draft, null, w);
    assert.notEqual(interpret("@maria", after.draft, FULL).result?.kind, "intent", w);
  }
  for (const w of ["no", "noo", "cancel", "cancle", "cancelled", "stop", "wait", "waait", "actually", "wrong", "sorry", "oops", "undo", "never", "dont", "hmm", "why", "not", "invest", "tokens", "my", "usdc", "nvda", "5$", "sell"]) assert.notEqual(interpret("@maria", interpret(w, interpret("send 5$ nvda", null, FULL).draft, FULL).draft, FULL).result?.kind, "intent", w);
  // "/yes" is no answer.
  chat(["buy nvda", ask("amount")], ["/yes", dropped]);
});

test("a draft from the future is expired, and a look-up never swallows the next question", () => {
  const d = interpret("send 5$ nvda", null, FULL).draft!;
  assert.equal(interpret("@maria", { ...d, at: NOW + 1 }, FULL).result?.kind, "ask");
  for (const ctx of [FULL, { ...FULL, info: undefined, loading: true }]) {
    const open = interpret("/borrow $NVDA", null, ctx).draft;
    for (const q of ["What are the fees?", "hello", "is NVDA safe?"]) assert.deepEqual(interpret(q, open, ctx), { result: null, draft: null }, q);
    assert.equal(interpret("20", open, ctx).result?.kind, "intent");
  }
  // A real order is still dropped with a word about it.
  assert.equal(interpret("What are the fees?", interpret("/borrow $NVDA low", null, FULL).draft, FULL).result?.kind, "note");
});

test("three decimals are read in two ways, so dollars and tokens refuse them everywhere", () => {
  for (const m of ["send 1.250$ nvda to @maria", "send 1.250 usdc to @maria", "send USDC 1.250 to @maria", "withdraw usdc 1.250", "earn 1.250", "lend 1.250$", "borrow 1.250 against nvda", "unlend 1.250", "repay 1.250", "withdraw usdc 1.250$", "send 1.250 tokens of usdc to @maria", "sell 1.500 nvda", "sell 12.300 nvda", "buy s&p 500$", "buy sp 500$", "buy nvda 0.1234567$", "earn 0.1234567", "buy 0.1234567$", "send 0.1234567$ to @maria", "send usdc 0.1234567 to @maria"]) {
    const { result, draft } = interpret(m, null, FULL);
    assert.deepEqual([result?.kind, draft], ["error", null], m);
  }
  chat(["buy nvda", ask("amount")], ["1.250", says(/two ways.*Buy \? of NVDA/)], ["0.1234567", says(/6 decimals/)], ["1.25", card("buy", { usdc: "1.25" })]);
  chat(["sell nvda 1.250", says(/two ways/)]);
  cards(["earn 0.125"], "earn", { usdc: "0.125" });
  cards(["earn 1.2500"], "earn", { usdc: "1.2500" });
  assert.equal(interpret("sell 1.125 nvda", null, FULL).result?.kind, "error");
  cards(["sell 0.125 nvda"], "sell", { amount: "0.125", unit: "tokens" });
  cards(["buy s&p 500 5$"], "buy", { asset: "mSPX", usdc: "5" });
});

test("once balances are in, /cancel-plan, /unlend and /repay offer only what applies", () => {
  const labels = (t: string, c: CommandContext) => askOf(interpret(t, null, c).result).chips.map((x) => x.label);
  const q = (t: string, c: CommandContext) => askOf(interpret(t, null, c).result).question;
  const none = { held: [], info: info({ earning: 0n }) };
  for (const t of ["/cancel-plan", "/unlend", "/repay"]) assert.deepEqual(labels(t, none), [], t);
  assert.match(q("/cancel-plan", none), /You have no recurring buy right now\./);
  assert.match(q("/unlend", none), /Nothing is earning interest right now\./);
  assert.match(q("/repay", none), /You have no loan right now\./);
  assert.deepEqual(labels("/repay 5$", none), []);
  const recurring = { usdcPerBuy: usd(5), interval: 604800, nextBuyAt: 0, slippageBps: 100 };
  const some = { held: [], info: info({ earning: usd(12), positions: positions({ mTSLA: { recurring }, mNVDA: { collateral: tokens(1, 8), debt: usd(20), fee: usd(1) } }) }) };
  assert.deepEqual(labels("/cancel-plan", some), ["$TSLA"]);
  assert.deepEqual(labels("/unlend", some), ["$5", "$10", "All"]);
  assert.deepEqual(labels("/repay", some), ["$5", "$10", "$20", "All"]);
  assert.deepEqual(labels("/repay NVDA", some), ["$5", "$10", "$20", "All"]);
  assert.deepEqual(labels("/repay AAPL", some), []);
  assert.deepEqual(labels("/repay 5$", some), ["$NVDA", "Every loan"]);
  // Before they are in nothing is known, so nothing is said to be missing.
  for (const t of ["/cancel-plan", "/unlend", "/repay"]) assert.doesNotMatch(q(t, { held: [], loading: true }), /right now/, t);
  assert.equal(assetFilterFor("/cancel-plan "), "plan");
  assert.deepEqual(suggestAssets("", { positions: some.info.positions, filter: "plan" }).map((x) => x.ticker), ["TSLA"]);
});
