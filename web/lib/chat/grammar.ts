import { ASSETS } from "../contracts.ts";
import { UID_RE } from "./intent.ts";
import { symbolOfTicker, TICKER_ALIASES } from "./tickers.ts";

/**
 * Reads an order in two small steps (used by lib/chat/commands.ts):
 *
 * 1. tokenize() cuts the words into tokens. Each has a one-letter code: M dollars ("5$"), U dollars written
 *    as USDC ("5 usdc"), N a bare number, K tokens ("0.5 tokens"), P percent, L "all", A an asset, D USDC
 *    itself, R a recipient, Z "every loan", B a gift box, E a schedule, W a length in weeks. Every other word
 *    stays a lower-case word.
 * 2. SHAPES holds, for each command, the exact sequences of tokens it accepts. The filler words are written
 *    in the place where they may stand. A sequence that is not in the table is no order at all.
 *
 * Nothing is guessed, skipped or corrected: a wrong card is worse than no card.
 */

export type Cmd = "buy" | "weekly" | "cancel_plan" | "sell" | "send" | "earn" | "stop_earning" | "borrow" | "repay" | "lock" | "unlock" | "withdraw" | "gift" | "balance" | "positions" | "help";
/** "bare" is a number that could be dollars or tokens: it is asked about, never guessed. */
export type Amount = { k: "num"; v: string; unit: "usd" | "tokens" | "bare" } | { k: "percent"; v: string } | { k: "all" };
export type Recipient = { address: string } | { id: string };
export type Every = "weekly" | "every_2_weeks" | "every_4_weeks";
export type Pieces = {
  /** An app symbol, "USDC" (send, withdraw) or "every_loan" (repay). */
  asset?: string;
  amount?: Amount;
  to?: Recipient;
  from?: "wallet" | "vault";
  risk?: "low" | "mid" | "high";
  every?: Every;
  weeks?: number;
  box?: "my_mix" | "surprise" | "research_pick";
};
export type PieceName = keyof Pieces;
/** A piece that is written wrong (a typo in an address, "0,5"). */
export type Malformed = { piece: PieceName; message: string };
export type Token = { code: string; raw: string; amount?: Amount; asset?: string; to?: Recipient; every?: Every; weeks?: number; box?: Pieces["box"]; bad?: Malformed; /** "any token": an asset is meant, but not which. */ any?: true };

export const WRITE_AMOUNT = "Write the amount like 5$ or 0.5.";

// ---- Assets ---------------------------------------------------------------------------------------

const NAMES: Record<string, string> = {};
for (const a of ASSETS) NAMES[a.name.toLowerCase()] = a.symbol;
for (const [k, v] of Object.entries({
  "s&p": "mSPX", "s&p500": "mSPX", "s & p 500": "mSPX", "sp 500": "mSPX", sp500: "mSPX", "us treasuries": "mSGOV", "us treasury": "mSGOV", "us treasury bills": "mSGOV",
  treasuries: "mSGOV", "treasury bills": "mSGOV", "t-bills": "mSGOV", tbills: "mSGOV", bitcoin: "mcbBTC", ethereum: "mWETH", ether: "mWETH",
  google: "mGOOGL", goog: "mGOOGL", facebook: "mMETA", "space x": "mSPCX", microstrategy: "mMSTR",
}))
  if (ASSETS.some((a) => a.symbol === v)) NAMES[k] = v;
for (const [k, v] of Object.entries(TICKER_ALIASES)) if (ASSETS.some((a) => a.symbol === v)) NAMES[k.toLowerCase()] = v;
const LONGEST = Math.max(...Object.keys(NAMES).map((n) => n.split(" ").length));

function assetAt(w: readonly string[], i: number): { symbol: string; words: number } | null {
  for (let n = Math.min(LONGEST, w.length - i); n > 0; n--) {
    const name = w.slice(i, i + n).join(" ").toLowerCase();
    if (Object.hasOwn(NAMES, name)) return { symbol: NAMES[name], words: n };
  }
  const symbol = symbolOfTicker(w[i]);
  return symbol ? { symbol, words: 1 } : null;
}

// ---- Tokens ---------------------------------------------------------------------------------------

/** A number as people write it. A comma only counts as a true thousands separator. */
const NUMBER = /^(?:(?:0|[1-9]\d*)(?:\.\d+)?|\.\d+|[1-9]\d{0,2}(?:,\d{3})+(?:\.\d+)?)$/;
/** Fractions and number words: never an amount, but a word that tries to be one. */
const NUMBER_WORD =
  /^(?:half|quarter|third|whole|entire|full|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|dozen)$/;
const DOLLAR = /^(?:\$|usd|dollars?|bucks?)$/;

/** The amount in `x`, or why it cannot be read. */
function readNumber(x: string, kind: "usd" | "tokens" | "bare" | "percent"): { amount: Amount } | { bad: string } {
  if (!NUMBER.test(x)) return { bad: WRITE_AMOUNT };
  // "1.000$" or "1.250 nvda" is a thousand-something in some countries and one-something in others.
  if (/^[1-9]\d{0,2}\.\d{3}$/.test(x)) return { bad: `${x} can be read in two ways. ${WRITE_AMOUNT}` };
  const [whole, frac = ""] = x.replace(/,/g, "").split(".");
  if (whole.length > 9) return { bad: "That amount is too large." };
  if (kind === "percent") {
    const n = Number(x);
    return /^\d{1,3}(?:\.\d{1,2})?$/.test(x) && n >= 1 && n <= 100 ? { amount: { k: "percent", v: x } } : { bad: "A percent is between 1% and 100%." };
  }
  if (/^0*$/.test(whole + frac)) return { bad: "The amount must be above zero." };
  return { amount: { k: "num", v: (whole || "0") + (frac && `.${frac}`), unit: kind } };
}

function readRecipient(w: string): { to: Recipient } | { bad: string } | null {
  if (/^0x/i.test(w)) return /^0x[0-9a-fA-F]{40}$/.test(w) ? { to: { address: w } } : { bad: "That address is not complete. Type the whole 0x address (42 characters)." };
  if (/^sd-/i.test(w)) return UID_RE.test(w.toUpperCase()) ? { to: { id: w.toUpperCase() } } : { bad: "That is not a Stackday ID. IDs look like SD-7KQ2M9XA." };
  if (w.startsWith("@")) return /^@[a-z0-9_]{3,20}$/i.test(w) ? { to: { id: w.slice(1).toLowerCase() } } : { bad: "That is not a username. Usernames are 3 to 20 letters, numbers or _." };
  if (/\.eth$/i.test(w)) return { bad: "Names like maria.eth do not work here. Use a Stackday ID, @username or the whole 0x address." };
  return null;
}

/** The words of a message: a comma after a word, and brackets around a whole recipient, are dropped. */
const wordsOf = (s: string): string[] =>
  s
    .replace(/(^|\s)to:/gi, "$1to ")
    .split(/\s+/)
    .flatMap((w) => {
      // "5$nvda"
      const m = /^([\d.,]+\$)(\$?[a-z]+)$/i.exec(w);
      return m && (/^\$?usdc$/i.test(m[2]) || assetAt([m[2]], 0)) ? [m[1], m[2]] : [w];
    })
    .map((w) => (w.length > 1 && w.endsWith(",") ? w.slice(0, -1) : w).replace(/^(?:\((0x[0-9a-f]+|@\w+|sd-\w+)\)|<(0x[0-9a-f]+|@\w+|sd-\w+)>)$/i, "$1$2"))
    .filter(Boolean);

/** Words that may stand right before an exact recipient, for the form it has. */
const LABELS: [words: string, form: RegExp][] = [
  ["address", /^0x[0-9a-f]{40}$/],
  ["this address", /^0x[0-9a-f]{40}$/],
  ["wallet", /^0x[0-9a-f]{40}$/],
  ["wallet address", /^0x[0-9a-f]{40}$/],
  ["id", /^sd-[2-9a-hj-np-z]{8}$/],
  ["stackday id", /^sd-[2-9a-hj-np-z]{8}$/],
  ["user", /^@[a-z0-9_]{3,20}$/],
  ["username", /^@[a-z0-9_]{3,20}$/],
];

export function tokenize(cmd: Cmd | null, text: string): Token[] {
  const w = wordsOf(text);
  const low = w.map((x) => x.toLowerCase());
  const at = (i: number) => low[i] ?? "";
  const out: Token[] = [];
  const put = (code: string, n: number, i: number, more: Partial<Token> = {}) => {
    out.push({ code, raw: w.slice(i, i + n).join(" "), ...more });
    return n;
  };
  const num = (x: string, code: "M" | "U" | "N" | "K" | "P", n: number, i: number) => {
    const r = readNumber(x, code === "P" ? "percent" : code === "N" ? "bare" : code === "K" ? "tokens" : "usd");
    return put(code, n, i, "bad" in r ? { bad: { piece: "amount", message: r.bad } } : { amount: r.amount });
  };
  /** The number `x` at word i, with the unit that may follow it. */
  const withUnit = (x: string, i: number) => {
    const n = at(i + 1);
    if (DOLLAR.test(n)) return num(x, "M", 2, i);
    if (n === "usdc") return num(x, "U", 2, i);
    if (n === "%" || n === "percent") return num(x, "P", 2, i);
    if (/^(?:token|share|coin)s?$/.test(n)) return num(x, "K", 2, i);
    return num(x, "N", 1, i);
  };
  const step = (i: number): number => {
    const l = low[i];
    for (const n of [2, 1]) {
      const label = low.slice(i, i + n).join(" ");
      if (LABELS.some(([words, form]) => words === label && form.test(at(i + n)))) {
        const r = readRecipient(w[i + n]);
        if (r && "to" in r) return put("R", n + 1, i, { to: r.to });
      }
    }
    if (cmd === "send" && l === "any" && /^(?:token|asset|stock|coin)$/.test(at(i + 1))) return put("A", 2, i, { any: true });
    const r = readRecipient(w[i]);
    if (r) return put("R", 1, i, "bad" in r ? { bad: { piece: "to", message: r.bad } } : { to: r.to });
    if (cmd === "buy" || cmd === "weekly") {
      if (l === "weekly") return put("E", 1, i, { every: "weekly" });
      if ((l === "every" || l === "each") && at(i + 1) === "week") return put("E", 2, i, { every: "weekly" });
      if (l === "every" && (at(i + 1) === "2" || at(i + 1) === "4") && at(i + 2) === "weeks") return put("E", 3, i, { every: at(i + 1) === "2" ? "every_2_weeks" : "every_4_weeks" });
      const f = l === "for" ? 1 : 0;
      if (/^\d+$/.test(at(i + f)) && at(i + f + 1) === "weeks") {
        const weeks = Number(at(i + f));
        return put("W", f + 2, i, [4, 12, 26, 52].includes(weeks) && String(weeks) === at(i + f) ? { weeks } : { bad: { piece: "weeks", message: "A recurring buy runs 4, 12, 26 or 52 weeks." } });
      }
    }
    if (cmd === "gift") {
      if (l === "surprise") return put("B", at(i + 1) === "box" ? 2 : 1, i, { box: "surprise" });
      if (l === "my" && at(i + 1) === "mix") return put("B", 2, i, { box: "my_mix" });
      if (l === "research" && at(i + 1) === "pick") return put("B", 2, i, { box: "research_pick" });
    }
    if (cmd === "repay" && l === "every" && at(i + 1) === "loan") return put("Z", 2, i, { asset: "every_loan" });
    if (cmd === "repay" && l === "everything" && w.length === 1) return put("L", 1, i, { amount: { k: "all" } });
    const a = assetAt(w, i);
    // "s&p 500$": five hundred dollars, or the name?
    if (a && /^(?:s&p|sp)$/.test(l) && a.words === 1 && /^\$?500(?!\d)/.test(at(i + 1))) return put("N", 2, i, { bad: { piece: "amount", message: WRITE_AMOUNT } });
    if (a) return put("A", a.words, i, { asset: a.symbol });
    if (l === "usdc" || l === "$usdc") return put("D", 1, i, { asset: "USDC" });
    if (l === "all") return put("L", 1, i, { amount: { k: "all" } });
    // "$ 5" and "usd 5".
    if ((l === "$" || l === "usd") && /^[\d.]/.test(at(i + 1))) return num(at(i + 1), "M", 2, i);
    if (/^[-+]?\$?[-+]?[.,]?\d/.test(l)) {
      const m = /^(\$?)([\d.,]+)(\$|usdc|usd|dollars?|bucks?|%)?$/.exec(l);
      if (!m || (m[1] && m[3])) return put("N", 1, i, { bad: { piece: "amount", message: WRITE_AMOUNT } });
      if (m[1]) return num(m[2], "M", 1, i);
      if (m[3]) return num(m[2], m[3] === "%" ? "P" : m[3] === "usdc" ? "U" : "M", 1, i);
      return withUnit(m[2], i);
    }
    if (NUMBER_WORD.test(l)) return put("N", DOLLAR.test(at(i + 1)) || /^(?:usdc|percent|tokens?)$/.test(at(i + 1)) ? 2 : 1, i, { bad: { piece: "amount", message: WRITE_AMOUNT } });
    if (/^\$[a-z]{1,12}$/.test(l)) return put("A", 1, i, { bad: { piece: "asset", message: `There is no ${w[i].toUpperCase()} on Stackday.` } });
    return put(l, 1, i);
  };
  for (let i = 0; i < w.length; ) i += step(i);
  return out;
}

export const codesOf = (t: readonly Token[]) => t.map((x) => x.code).join(" ");

// ---- Shapes ---------------------------------------------------------------------------------------

/** An asset, with "my" or "the" right before it and what it is right after it. */
const A = "(?:my |the )?A(?: (?:stock|token|coin|share)s?)?";
const X = `(?:${A}|(?:my |the )?D)`;
const OF = "(?:worth )?(?:of )?";
const TO = "(?:to )?R";
const FROM = "from (?:my |the )?(?:wallet|vault)";
const RISK = "(?:(?:low|mid|high)(?: risk)?|at (?:low|mid|high) risk)";
const any = (...s: string[]) => `(?:${s.join("|")})`;

/** Amount and asset, in both orders, or only one of them: for sell, lock and unlock. */
const HOLDING = any(`[MU] ${OF}${A}`, `[NKPL] (?:of )?${A}`, `${A} [MUNKPL]`, `${A} worth [MU]`, A, "[MUNKPL]");
/** The same where the asset may be USDC. "5 usdc nvda" is not here: it names two assets. */
const CASH_OR_ASSET = any(`M ${OF}${X}`, `U (?:worth of|worth|of) ${A}`, `[NKPL] (?:of )?${X}`, `${A} [MNKPL]`, `${A} worth M`, "(?:my |the )?D [MNPL]", X, "[MUNKP]");
const SEND = any(CASH_OR_ASSET, `M in ${X}`);
const BUY = any(`[MU] ${OF}${A}`, `M in ${A}`, `[NK] (?:of )?${A}`, `${A} (?:for )?[MUN]`, `${A} (?:with|using|worth) [MU]`, `${A} K`, A, "[MUN]");
const GIFT = any(`[MU] ${OF}${A}`, `M in ${A}`, `N (?:of )?${A}`, `${A} [MUN]`, `${A} worth [MU]`, "[MU] B", "B [MU]", A, "B", "[MUN]");

const BODY: Partial<Record<Cmd, string>> = {
  buy: `(?:me )?${BUY}`,
  weekly: any(`(?:me )?(?:buy )?(?:of )?${BUY}(?: E)?(?: W)?`, "buy", "E(?: W)?", "W"),
  cancel_plan: `${A}(?: plan)?`,
  sell: HOLDING,
  lock: `${HOLDING}(?: as collateral)?`,
  unlock: HOLDING,
  withdraw: any(`${CASH_OR_ASSET}(?: from (?:my |the )?vault)?(?: to (?:my |the )?wallet)?`, "L"),
  send: any(
    `${SEND}(?: ${FROM})?(?: ${TO})?`,
    `${SEND} ${TO} ${FROM}`,
    `${TO}(?: ${SEND})?(?: ${FROM})?`,
    `${FROM}(?: ${SEND})?(?: ${TO})?`,
    // The recipient between the amount and the asset.
    `[MNK] ${TO} ${X}`,
    `${X} ${TO} [MNK]`,
    `money(?: ${TO})?`,
    "L",
  ),
  earn: any("(?:(?:interest )?on )?[MUN]", "(?:(?:interest )?on )?M D", "D [MN]", "D", "L(?: (?:of )?(?:my |the )?D)?"),
  stop_earning: any("[MUNL]", "M D", "D [MNL]", "D", "L (?:of )?(?:my |the )?D"),
  borrow: any(`${any(`[MUN] (?:against|on) ${A}`, `[MUN] (?:with|using) ${A} as collateral`, `[MN] ${A}`, `(?:against )?${A}(?: [MUN])?`, "[MUN]")}(?: ${RISK})?`, RISK),
  repay: any(`[MUN] (?:of )?${A}(?: loan)?`, `${A}(?: loan)?(?: [MUNL])?`, "L", `L (?:of )?${A}(?: loan)?`, "L (?:of )?(?:my |the )?loans", "[MUN]", "(?:my |the )?loans?", "Z(?: [MUNL])?", "[MUNL] (?:of )?Z"),
  gift: any(`${GIFT}(?: ${TO})?`, `${TO}(?: ${GIFT})?`, `[MU] ${TO} ${any(A, "B")}`, `${any(A, "B")} ${TO} [MU]`),
};
/** One anchored expression per command. An empty order ("/buy") is in every one of them. */
const SHAPES = Object.fromEntries(Object.entries(BODY).map(([k, v]) => [k, new RegExp(`^(?:${v})?$`)])) as Partial<Record<Cmd, RegExp>>;

/** Commands whose amount is always dollars. */
export const DOLLARS_ONLY: ReadonlySet<Cmd> = new Set(["buy", "weekly", "earn", "stop_earning", "borrow", "repay", "gift"]);

/** What a sequence of tokens says. `found` also names the pieces that are there but malformed. */
export type Read = { p: Pieces; found: PieceName[]; malformed?: Malformed };

/** "from wallet @maria", "from to @maria": the person may be the source, so they are never read as the one to pay. */
export function namedAsSource(t: readonly Token[]): boolean {
  const raw = t.map((x) => (x.to ? "R" : x.raw.toLowerCase().replace(/,$/, ""))).join(" ");
  return /(?:^| )from(?: (?:to|my|the|this|wallet|vault|address|id|stackday|user|username))* R(?: |$)/.test(raw) && !/(?:^| )from (?:(?:my|the) )?(?:wallet|vault) to (?:(?:this|the|wallet|address|id|stackday|user|username) )*R(?: |$)/.test(raw);
}

/** The pieces in a sequence of tokens, or null when the sequence is not in the table of shapes. */
export function readShape(cmd: Cmd, t: readonly Token[]): Read | null {
  const codes = codesOf(t);
  if (!SHAPES[cmd]?.test(codes) || namedAsSource(t)) return null;
  const p: Pieces = {};
  let malformed: Malformed | undefined;
  const has = (c: string) => t.some((x) => x.code === c);
  const asset = has("A");
  for (const x of t) {
    const c = x.code;
    if (x.bad) malformed ??= x.bad;
    else if (c === "A" || c === "Z") p.asset = x.asset;
    else if (c === "R") p.to = x.to;
    else if (c === "E") p.every = x.every;
    else if (c === "W") p.weeks = x.weeks;
    else if (c === "B") p.box = x.box;
    else if (/^[MUNKPL]$/.test(c)) p.amount = x.amount;
    else if (c === "low" || c === "mid" || c === "high") p.risk = c;
    else if (cmd === "send" && (c === "wallet" || c === "vault")) p.from = c;
  }
  // Where USDC can be the asset, "5 usdc" names it.
  if ((cmd === "send" || cmd === "withdraw") && !asset && (has("D") || has("U"))) p.asset = "USDC";
  const a = p.amount;
  if (a?.k === "num" && a.unit === "bare") {
    if (p.asset === "USDC" || (DOLLARS_ONLY.has(cmd) && !asset) || /N (?:against|on|with|using)|against .*N(?: |$)/.test(codes)) p.amount = { ...a, unit: "usd" };
    else if (!DOLLARS_ONLY.has(cmd) && p.asset && /N (?:of )?(?:my |the )?A/.test(codes)) p.amount = { ...a, unit: "tokens" };
  }
  if (p.amount?.k === "num" && p.amount.unit === "tokens" && p.asset === "USDC") p.amount = { ...p.amount, unit: "usd" };
  const found = (Object.keys(p) as PieceName[]).filter((k) => p[k] !== undefined);
  for (const x of t) if (x.bad && !found.includes(x.bad.piece)) found.push(x.bad.piece);
  return { p, found, ...(malformed ? { malformed } : {}) };
}

// ---- Verbs ----------------------------------------------------------------------------------------

const VERBS: Record<string, Cmd> = {
  buy: "buy", purchase: "buy", sell: "sell", send: "send", transfer: "send", pay: "send", gift: "gift", borrow: "borrow", repay: "repay", lock: "lock", unlock: "unlock",
  withdraw: "withdraw", "pay-back": "repay", lend: "earn", earn: "earn", unlend: "stop_earning", "stop-earning": "stop_earning", weekly: "weekly", "cancel-plan": "cancel_plan",
};

/** The command a message starts with, and the words after it. One fixed list, nothing else. */
export function verbOf(body: string): { cmd: Cmd; verb: string; rest: string } | null {
  const m = /^(stop earning|cancel plan|pay back|[a-z-]+)(?::\s*|\s+|$)/i.exec(body);
  if (!m) return null;
  const verb = m[1].toLowerCase().replace(" ", "-");
  return Object.hasOwn(VERBS, verb) ? { cmd: VERBS[verb], verb, rest: body.slice(m[0].length) } : null;
}

export const VERB_WORDS: readonly string[] = Object.keys(VERBS).filter((v) => /^[a-z]+$/.test(v));

/** True when two words differ by one letter (more, less or other) or by two neighbours swapped. */
export function near(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const rest = (x: number, y: number) => a.slice(i + x) === b.slice(i + y);
  return rest(1, 1) || rest(1, 0) || rest(0, 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && rest(2, 2));
}

/** The one asset a mistyped word of 4 letters or more is one slip away from, or null (none, or more than one). */
export function nearAsset(word: string): string | null {
  const w = word.toLowerCase().replace(/^\$/, "");
  if (!/^[a-z]{4,14}$/.test(w)) return null;
  const hits = new Set<string>();
  for (const [name, symbol] of Object.entries(NAMES)) if (/^[a-z]{4,}$/.test(name) && near(w, name)) hits.add(symbol);
  for (const a of ASSETS) for (const t of [a.symbol, a.symbol.replace(/^m/, "")]) if (t.length >= 4 && near(w, t.toLowerCase())) hits.add(a.symbol);
  return hits.size === 1 ? [...hits][0] : null;
}

/** A word that some order can hold. Any other one is named in "I did not understand". */
const KNOWN = /^(?:[A-Z]|my|the|stock|worth|of|to|from|for|against|wallet|vault|low|mid|high|risk|at|loans?|plan|money|buy|me|in|on|with|using|as|collateral|interest|(?:stock|token|coin|share)s?)$/;
export const unknownWord = (t: readonly Token[]): string | undefined => t.find((x) => !KNOWN.test(x.code))?.raw;

// ---- Courtesies -----------------------------------------------------------------------------------

const LEAD = /^(hey|hi|hello|ok|okay|yes|please|pls|kindly|just|i want to|i wanna|i need to|i would like to|i'd like to|let's|can you|can u|could you|help me)(?:,?\s+|$)/i;
/** A message without its opening courtesies (at most two). "would you" is a question, not one of them.
 * A comma may follow one directly ("hey, buy"), never stand before the verb ("could you ,lend"). */
export function stripLead(s: string): string {
  return readLead(s).rest;
}
/** The same, and whether one of them asks the app to do it ("can you"): only then may the order end in "?". */
export function readLead(s: string): { rest: string; asked: boolean } {
  let asked = false;
  for (let i = 0; i < 2; i++) {
    const m = LEAD.exec(s);
    if (!m) break;
    asked ||= /^(?:can|could) /i.test(m[1]);
    s = s.slice(m[0].length);
  }
  return { rest: s, asked };
}

/** A message without its closing full stop, "please", "now" or "thank you". */
export function stripTail(s: string): string {
  const cut = (x: string) => {
    let b = x.length;
    while (b > 0 && " \n.!,;".includes(x[b - 1])) b--;
    return x.slice(0, b);
  };
  s = cut(s);
  for (let i = 0; i < 2; i++) {
    const m = /(?:^|[\s,])(?:please|pls|thanks|thank you|now)$/i.exec(s.slice(-12));
    if (!m) break;
    s = cut(s.slice(0, s.length - m[0].length));
  }
  return s;
}
