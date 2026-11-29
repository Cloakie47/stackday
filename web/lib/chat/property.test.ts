import { test } from "node:test";
import assert from "node:assert/strict";
import { interpret, type CommandContext, type CommandResult, type Draft } from "./commands.ts";
import type { Intent } from "./intent.ts";

/**
 * Generated orders and drafts. The oracle knows what was typed because it built the text from pieces; it
 * uses nothing of the parser (its own tickers, its own number texts, its own idea of what is missing).
 * Rule: a card's pieces are exactly the pieces typed in the last uninterrupted order, else there is no card.
 */

// A small seeded generator, so a failure can be repeated.
let seed = 20261129;
const rnd = (n: number) => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return Math.floor((seed / 4294967296) * n);
};
const pick = <T>(a: readonly T[]): T => a[rnd(a.length)];
const maybe = (p = 2) => rnd(p) === 0;

const ASSET: Record<string, string[]> = {
  mNVDA: ["NVDA", "$NVDA", "nvda", "mNVDA", "nvidia"],
  mAAPL: ["AAPL", "apple", "$aapl"],
  mSPCX: ["SPCX", "mSPCX", "SpaceX", "space x"],
  mTSLA: ["TSLA", "tesla"],
  mcbBTC: ["BTC", "bitcoin", "cbBTC"],
  mWETH: ["ETH", "ether", "WETH"],
  mSPX: ["S&P 500", "SPX", "sp500"],
  mSGOV: ["US Treasuries", "SGOV"],
};
const ALL_ASSETS = Object.keys(ASSET);
const LENDABLE = ALL_ASSETS.filter((a) => a !== "mTSLA" && a !== "mSGOV");
const X = "0x582fcE4Eb22Eb3DFA908cA397d16A4C6f511D34C";
const Y = "0x1234567890abcdef1234567890abcdef12345678";
const PEOPLE: [text: string, want: string][] = [[X, X], [Y, Y], ["SD-7KQ2M9XA", "SD-7KQ2M9XA"], ["sd-8kq2m9xb", "SD-8KQ2M9XB"], ["@maria", "maria"], ["@Bob_2", "bob_2"]];

type Typed = { asset?: string; n?: string; unit?: "usd" | "tokens" | "percent" | "all"; to?: string };
type Piece = { text: string; typed: Typed };

/** A dollar amount: [how it is typed, its value]. */
function dollars(max: number): { num: string; v: string } {
  const whole = 1 + rnd(max - 1);
  return maybe(3) ? { num: `${whole}.50`, v: `${whole}.5` } : maybe(6) ? { num: ".75", v: "0.75" } : { num: String(whole), v: String(whole) };
}
const money = (max: number): Piece => {
  const { num, v } = dollars(max);
  return { text: pick([`${num}$`, `$${num}`, `${num} $`, `$ ${num}`, `${num} dollars`, `${num} usd`, `${num} bucks`]), typed: { n: v, unit: "usd" } };
};
const usdcMoney = (max: number): Piece => {
  const { num, v } = dollars(max);
  return { text: pick([`${num} usdc`, `${num} USDC`, `${num}usdc`]), typed: { n: v, unit: "usd", asset: "USDC" } };
};
/** Tokens worth less than any cap, as a bare number before the asset. */
const tokens = (): Piece => pick([{ text: "0.0001", typed: { n: "0.0001", unit: "tokens" } }, { text: ".0005", typed: { n: "0.0005", unit: "tokens" } }, { text: "0.00025", typed: { n: "0.00025", unit: "tokens" } }] as Piece[]);
const percent = (): Piece => {
  const n = String(1 + rnd(100));
  return { text: `${n}%`, typed: { n, unit: "percent" } };
};
const all = (): Piece => ({ text: pick(["all", "ALL"]), typed: { unit: "all" } });
const asset = (list: readonly string[]): Piece => {
  const a = pick(list);
  return { text: pick(ASSET[a]), typed: { asset: a } };
};
const person = (gift = false): Piece => {
  const [text, want] = pick(gift ? PEOPLE.slice(2) : PEOPLE);
  return { text, typed: { to: want } };
};

type Order = { action: string; verb: string; words: Piece[]; /** text between and around the pieces */ text: string; typed: Typed };
const join = (verb: string, text: string) => {
  const lead = pick(["", "", "", "please ", "pls ", "can you ", "could you ", "I want to ", "i would like to ", "I'd like to "]);
  const slash = !lead && maybe(3) ? "/" : "";
  const tail = pick(["", "", "", ".", "!", " please", " pls", " thanks", ", please."]);
  return `${lead}${slash}${slash ? verb : pick([verb, verb.toUpperCase(), verb[0].toUpperCase() + verb.slice(1)])} ${text}${tail}`;
};
const of = () => pick(["", "of ", "worth of "]);
const bareOf = () => pick(["", "of "]);
const my = () => pick(["", "", "my ", "the "]);
const merge = (...p: Piece[]): Typed => Object.assign({}, ...p.map((x) => x.typed));
const make = (action: string, verb: string, text: string, ...words: Piece[]): Order => ({ action, verb, words, text: join(verb, text), typed: merge(...words) });

function order(): Order {
  const kind = pick(["buy", "sell", "lock", "unlock", "withdraw", "send", "send", "send", "borrow", "repay", "earn", "stop_earning", "gift"]);
  if (kind === "buy") {
    const a = asset(ALL_ASSETS);
    const m = money(400);
    return make("buy", pick(["buy", "purchase"]), maybe() ? `${m.text} ${of()}${a.text}` : `${a.text} ${pick(["", "for "])}${m.text}`, a, m);
  }
  if (kind === "sell" || kind === "lock" || kind === "unlock") {
    const a = asset(kind === "sell" ? ALL_ASSETS : LENDABLE);
    const q = pick([money(400), percent(), all(), tokens()]);
    const first = q.typed.unit === "tokens" || maybe();
    return make(kind, kind, first ? `${q.text} ${q.typed.unit === "usd" ? of() : bareOf()}${my()}${a.text}` : `${my()}${a.text} ${q.text}`, a, q);
  }
  if (kind === "withdraw") {
    if (maybe(3)) {
      const u = usdcMoney(400);
      return make("withdraw", "withdraw", u.text + pick(["", " to my wallet", " from my vault"]), u);
    }
    const a = asset(ALL_ASSETS);
    const q = pick([money(400), percent(), all(), tokens()]);
    return make("withdraw", "withdraw", `${q.text} ${bareOf()}${my()}${a.text}${pick(["", " to my wallet"])}`, a, q);
  }
  if (kind === "send") {
    const r = person();
    const to = () => pick(["to ", "to: "]) + r.text;
    const usdc = maybe(3);
    const a = asset(ALL_ASSETS);
    const q = usdc ? usdcMoney(99) : pick([money(99), tokens()]);
    const what = usdc ? q.text : q.typed.unit === "tokens" ? `${q.text} ${bareOf()}${a.text}` : maybe() ? `${q.text} ${of()}${a.text}` : `${a.text} ${q.text}`;
    const words = usdc ? [q, r] : [a, q, r];
    return make("send", pick(["send", "transfer", "pay"]), pick([() => `${what} ${to()}`, () => `${r.text} ${what}`, () => `${to()} ${what}`, () => `${what} ${r.text}`])(), ...words);
  }
  if (kind === "borrow") {
    const a = asset(LENDABLE);
    const m = money(400);
    return make("borrow", "borrow", pick([`${m.text} against ${my()}${a.text}`, `${a.text} ${m.text}`]), a, m);
  }
  if (kind === "repay") {
    const a = asset(LENDABLE);
    const q = pick([money(400), all()]);
    return make("repay", "repay", pick([`${q.text} ${bareOf()}${my()}${a.text}`, `${a.text} ${q.text}`, `${q.text} of my ${a.text} loan`]), a, q);
  }
  if (kind === "earn") {
    const q = pick([money(400), usdcMoney(400)]);
    return make("earn", pick(["earn", "lend"]), q.text, { text: q.text, typed: { n: q.typed.n, unit: "usd" } });
  }
  if (kind === "stop_earning") {
    const q = pick([money(400), all()]);
    return make("stop_earning", pick(["unlend", "stop-earning", "stop earning"]), q.text, q);
  }
  const r = person(true);
  const a = asset(ALL_ASSETS);
  const m = money(400);
  return make("gift", "gift", pick([`${m.text} ${of()}${a.text} to ${r.text}`, `${r.text} ${m.text} ${of()}${a.text}`, `${r.text} ${a.text} ${m.text}`]), a, m, r);
}

const n = (v: string) => String(Number(v));
/** What a card says, in the oracle's own words. */
function cardTyped(i: Intent, text: string): Typed & { action: string } {
  const p = i.params as unknown as Record<string, string> & { to?: { kind: string; id?: string }; all?: boolean };
  const out: Typed & { action: string } = { action: i.action };
  if (p.asset) out.asset = p.asset;
  if (i.action === "repay" && p.all) out.unit = "all";
  else if (p.usdc === "all" || (p.unit === "percent" && p.amount === "100")) out.unit = "all";
  else if (p.usdc) Object.assign(out, { n: n(p.usdc), unit: "usd" });
  else Object.assign(out, { n: n(p.amount), unit: { usdc: "usd", tokens: "tokens", percent: "percent" }[p.unit] });
  if (i.action === "gift") out.to = p.recipient_id;
  if (i.action === "send") {
    const found = text.match(/0x[0-9a-fA-F]{40}/g) ?? [];
    assert.ok(found.length === (p.to!.kind === "id" ? 0 : 1), text);
    out.to = p.to!.kind === "id" ? p.to!.id! : found[0];
  }
  return out;
}
const wanted = (o: { action: string; typed: Typed }): Typed & { action: string } => {
  const w = { action: o.action, ...o.typed };
  if (w.unit === "percent" && w.n === "100") return { ...w, unit: "all", n: undefined };
  return w;
};
const key = (t: Typed & { action: string }) => [t.action, t.asset ?? "", t.unit, t.unit === "all" ? "" : n(t.n!), t.to ?? ""].join("|");

const CTX: CommandContext = { held: ["mNVDA"], wallet: "0x1111111111111111111111111111111111111111", now: 1_800_000_000_000 };
const say = (m: string, d: Draft | null) => interpret(m, d, CTX);
const isCard = (r: CommandResult): r is Extract<CommandResult, { kind: "intent" }> => r?.kind === "intent";

/** Words no order may hold, wherever they stand. */
const JUNK =
  "not no never dont don't wait stop instead actually sorry wrong change cancel but except and or then out back maybe if when tomorrow monthly half quarter whole share shares a an one two twenty hundred some only just also me him ravi short puts calls leverage buy sell send tokens-ish euros rs k grand cents ? \" lol jk unless until after yesterday did should would doge $DOGE 0,050 1,5 1e3 5k 0x582f maria.eth @x -5 + / fees".split(" ");

test("30,000 generated orders make exactly the card that was typed", () => {
  for (let i = 0; i < 30_000; i++) {
    const o = order();
    const { result, draft } = say(o.text, null);
    assert.ok(isCard(result), `${o.text} => ${JSON.stringify(result)}`);
    assert.equal(key(cardTyped(result.intent, result.text)), key(wanted(o)), o.text);
    assert.equal(draft, null);
    // The text that goes with the card is itself an order for the same card.
    const again = say(result.text, null).result;
    assert.ok(isCard(again), result.text);
    assert.deepEqual(again.intent, result.intent);
  }
});

test("30,000 orders with one strange word, a second piece or a broken number make no card", () => {
  for (let i = 0; i < 30_000; i++) {
    const o = order();
    const words = o.text.split(" ");
    const verbAt = words.findIndex((w) => w.replace("/", "").toLowerCase() === o.verb.split(" ")[0]);
    let text: string;
    const how = rnd(3);
    if (how === 0) {
      const at = verbAt + 1 + rnd(words.length - verbAt);
      const junk = pick(JUNK);
      // "stop|earning" and "S&P|500" read as other words when split, which is fine: there is still a word too many.
      text = [...words.slice(0, at), junk, ...words.slice(at)].join(" ");
    } else if (how === 1) {
      // The same kind of piece a second time.
      const extra = pick([money(50).text, person().text, percent().text, asset(ALL_ASSETS).text, "all"]);
      text = `${o.text.replace(/[.!]+$/, "")} ${extra}`;
      // "lend 5$ ..." and the like stay short; a piece the order has no place for must not be dropped either.
      if (/(?:please|pls|thanks)/i.test(text)) text = text.replace(/,? (?:please|pls|thanks)\b/i, "");
    } else {
      const bad = pick(["0,050", "1,5", "1.000,50", "1e3", "5k", "0", "-5", "007", "1,00", "$5$", "1 000", "half", "twenty"]);
      if (!o.typed.n) continue;
      const amount = o.words.find((w) => w.typed.n)!.text;
      text = o.text.replace(amount, amount.replace(/[\d.]+/, bad));
    }
    const r = say(text, null).result;
    if (!isCard(r)) continue;
    // Only one thing is allowed: the extra piece was the missing one (there is none here), so never.
    assert.fail(`${JSON.stringify(text)} => ${JSON.stringify(r.intent)}`);
  }
});

test("40,000 drafts: a card only from an uninterrupted chain of missing pieces", () => {
  const NEEDS: Record<string, (keyof Typed)[]> = { send: ["asset", "n", "to"], buy: ["asset", "n"], sell: ["asset", "n"], lock: ["asset", "n"], borrow: ["asset", "n"], repay: ["asset", "n"], withdraw: ["asset", "n"], gift: ["asset", "n", "to"] };
  let cards = 0;
  for (let i = 0; i < 40_000; i++) {
    const action = pick(Object.keys(NEEDS));
    const have: Typed = {};
    let alive = true;
    const piece = (k: keyof Typed): Piece => (k === "asset" ? asset(LENDABLE) : k === "to" ? person(action === "gift") : money(99));
    const start = NEEDS[action].filter(() => maybe(3)).slice(0, NEEDS[action].length - 1);
    let text = pick(["", "/"]) + action;
    // The order of the pieces at the start is one the table has.
    const first = start.map((k) => [k, piece(k)] as const);
    const byKey = Object.fromEntries(first) as Partial<Record<keyof Typed, Piece>>;
    for (const p of [byKey.n, byKey.asset]) if (p) text += " " + p.text;
    if (byKey.to) text += " to " + byKey.to.text;
    for (const [, p] of first) Object.assign(have, p.typed);
    const log = [text];
    let { result, draft } = say(text, null);
    assert.ok(!isCard(result), text);
    assert.ok(draft, `${text} => ${JSON.stringify(result)}`);
    for (let step = 0; step < 6; step++) {
      const missing = NEEDS[action].filter((k) => have[k] === undefined);
      const roll = rnd(10);
      let m: string;
      if (roll < 6) {
        const k = pick(missing);
        const p = piece(k);
        if (alive) Object.assign(have, p.typed);
        m = k === "to" && maybe() ? `to ${p.text}` : p.text;
      } else if (roll === 6) {
        // A typo in a piece that is missing keeps the order and changes nothing.
        const k = pick(missing);
        m = k === "n" ? pick(["0,5", "0", "0$", "5k", "twenty"]) : k === "to" ? pick(["0x582f", "@x", "SD-12", "0x582fcE4Eb22Eb3DFA908cA397d16A4C6f511D34c"]) : pick(["$DOGE", "$XYZ"]);
      } else if (roll === 7) {
        // Info keeps the order.
        m = pick(["/balance", "balance", "what's my balance?", "nvda price", "/help", "what do i own"]);
      } else if (roll === 8) {
        // A piece that is already there, or a correction.
        const filled = NEEDS[action].filter((k) => have[k] !== undefined);
        const k = filled.length ? pick(filled) : null;
        m = k && maybe() ? pick(["", "no ", "actually ", "not ", "sorry i mean ", "change to "]) + piece(k).text : pick(["no", "wait", "dont", "stop", "never mind", "i changed my mind", "yes", "hmm", "wrong", "is that safe?", "no thanks", "nah"]);
        alive = false;
      } else {
        const k = pick(missing);
        m = pick(["no ", "not ", "never ", "maybe ", "use ", "make it ", "ok "]) + piece(k).text + pick(["", " instead", " please"]);
        alive = false;
      }
      log.push(m);
      ({ result, draft } = say(m, draft));
      if (isCard(result)) {
        cards++;
        assert.ok(alive, `a card after the order was dropped: ${log.join(" | ")}`);
        assert.deepEqual(NEEDS[action].filter((k) => have[k] === undefined), [], log.join(" | "));
        assert.equal(key(cardTyped(result.intent, result.text)), key({ action, ...have }), log.join(" | "));
        break;
      }
      if (alive && roll < 6) assert.ok(NEEDS[action].some((k) => have[k] === undefined), `no card for ${log.join(" | ")} => ${JSON.stringify(result)}`);
      if (!alive) {
        assert.equal(draft, null, log.join(" | "));
        break;
      }
      assert.ok(draft, log.join(" | "));
      if (result?.kind === "ask") for (const t of [have.to?.startsWith("0x") ? have.to.slice(-4) : have.to, have.n && n(have.n).split(".")[0]].filter(Boolean)) assert.ok(result.question.includes(t!), `${log.join(" | ")} => ${result.question}`);
    }
    // After a drop nothing of the old order can come back.
    if (!alive)
      for (const k of NEEDS[action]) {
        const r = say(piece(k).text, draft);
        draft = r.draft;
        if (isCard(r.result)) assert.ok((draft as Draft | null)?.command !== action, log.join(" | "));
        assert.ok(!isCard(r.result) || k === "to", log.join(" | "));
        if (r.draft) break; // an address or a name alone opens a new, empty send
      }
  }
  assert.ok(cards > 10_000, `only ${cards} cards`);
});

test("understanding is linear in the length of the message", () => {
  const rep = (s: string, len: number) => s.repeat(Math.ceil(len / s.length)).slice(0, len);
  const draft: Draft = { command: "send", pieces: { asset: "mNVDA" }, sourceText: "", wallet: CTX.wallet, at: CTX.now!, misses: 0 };
  for (const s of ["a", "1 ", " ", "!", ". ", "1,", "0x", "@", "please ", "pls.", "send ", "to ", "$", "every ", "half ", "​", "\u{1f600}", " \u{1f64f}", "(", ")", "`", ",", "[", "SD-", "0x582f", "ff", "my ", "ㅤ", ".!,"])
    for (const pre of ["", "send ", "/", "/send ", "cancel ", "gift "])
      for (const d of [null, draft]) {
        const t0 = performance.now();
        interpret(pre + rep(s, 4000) + "x", d, CTX);
        assert.ok(performance.now() - t0 < 250, `${JSON.stringify(pre + s)} took ${performance.now() - t0} ms`);
      }
});
