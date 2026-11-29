// SHIM: the round 1 word reader, used ONLY by the model guards (stated.ts, recipientProblem, orderLike).
// No card is made with it: interpret() reads with grammar.ts. Delete this file together with stated.ts and
// typed.ts once the model can no longer propose actions (R2-C).
import { ASSETS } from "../contracts.ts";
import { UID_RE } from "./intent.ts";
import { bareWord, cleanText } from "./recipient.ts";
import { symbolOfTicker, TICKER_ALIASES } from "./tickers.ts";

/**
 * The words people use for an action, read into pieces (used by lib/chat/commands.ts). Fixed lists
 * only: a command acts only when every word of it is a piece (asset, amount, recipient, ...) or on that
 * command's own list of fillers. Anything else is refused, so a sentence that merely contains an order
 * never becomes one.
 */

export type Cmd = "buy" | "weekly" | "cancel_plan" | "sell" | "send" | "earn" | "stop_earning" | "borrow" | "repay" | "lock" | "unlock" | "withdraw" | "gift" | "balance" | "positions" | "help";
/** "bare" is a number that could be dollars or tokens: it is asked about, never guessed. */
export type Amount = { k: "num"; v: string; unit: "usd" | "tokens" | "bare" } | { k: "percent"; v: string } | { k: "all" };
export type Recipient = { address: string } | { id: string };
export type Every = "weekly" | "every_2_weeks" | "every_4_weeks";
export type Pieces = {
  asset?: string;
  amount?: Amount;
  to?: Recipient;
  from?: "wallet" | "vault";
  risk?: "low" | "mid" | "high";
  every?: Every;
  weeks?: number;
  box?: "my_mix" | "surprise" | "research_pick";
};
/** What a reading found besides the pieces. */
export type Reading = { p: Pieces; hint?: string /* a bare word where a recipient belongs */; found: (keyof Pieces)[] };

/** A word this command does not know. */
export class Unknown extends Error {}
/** A refusal with a message for the person. */
export class Bad extends Error {}
const bad = (m: string): never => {
  throw new Bad(m);
};

// ---- Assets ---------------------------------------------------------------------------------------

const NAMES: Record<string, string> = {};
for (const a of ASSETS) NAMES[a.name.toLowerCase()] = a.symbol;
for (const [k, v] of Object.entries({
  "s&p": "mSPX", "s&p500": "mSPX", "s & p 500": "mSPX", "sp 500": "mSPX", sp500: "mSPX", "us treasuries": "mSGOV", "us treasury": "mSGOV", "us treasury bills": "mSGOV",
  treasuries: "mSGOV", "treasury bills": "mSGOV", "t-bills": "mSGOV", tbills: "mSGOV", bitcoin: "mcbBTC", bitcoins: "mcbBTC", ethereum: "mWETH", ether: "mWETH",
  google: "mGOOGL", goog: "mGOOGL", facebook: "mMETA", "space x": "mSPCX", microstrategy: "mMSTR", "micro strategy": "mMSTR", "advanced micro devices": "mAMD",
}))
  if (ASSETS.some((a) => a.symbol === v)) NAMES[k] = v;
for (const [k, v] of Object.entries(TICKER_ALIASES)) if (ASSETS.some((a) => a.symbol === v)) NAMES[k.toLowerCase()] = v;
const LONGEST = Math.max(...Object.keys(NAMES).map((n) => n.split(" ").length));

/** The asset that starts at word `i`, longest name first, and how many words it takes. */
export function assetAt(t: readonly string[], i: number): { symbol: string; words: number } | null {
  for (let n = Math.min(LONGEST, t.length - i); n > 0; n--) {
    const name = t.slice(i, i + n).join(" ").toLowerCase().replace(/^\$/, "");
    if (Object.hasOwn(NAMES, name)) return { symbol: NAMES[name], words: n };
  }
  const symbol = symbolOfTicker(t[i]);
  return symbol ? { symbol, words: 1 } : null;
}

// ---- Verbs ----------------------------------------------------------------------------------------

type Verb = { cmd: Cmd; re: RegExp; weak?: boolean };
/** Tried in order on the lower-case message. A weak verb acts only when every piece is there. */
const VERBS: Verb[] = [
  { cmd: "cancel_plan", re: /^(?:stop|cancel|end|delete|remove)\s(?=.*\b(?:plan|plans|recurring|weekly|monthly)\b)/ },
  { cmd: "cancel_plan", re: /^cancel[- ]plan\b/ },
  { cmd: "stop_earning", re: /^(?:stop[ -]earning|stop[ -]lending|unlend)(?=\s|$)/ },
  { cmd: "stop_earning", re: /^(?:take|pull|get|withdraw)\s(?=.*\b(?:out of|from) earning$)/ },
  { cmd: "weekly", re: /^(?:set ?up|start|create|make|schedule)\s(?=.*\b(?:weekly|monthly|biweekly|recurring)\b)/ },
  { cmd: "weekly", re: /^(?:weekly buy|recurring buy|weekly|recurring)(?=\s|$)/ },
  { cmd: "unlock", re: /^take\s(?=.*\bout of collateral$)/, weak: true },
  { cmd: "repay", re: /^(?:repay|pay back|payback|pay off|pay down|settle)(?=\s|$)/ },
  { cmd: "repay", re: /^pay\s(?=.*\b(?:loan|loans|debt)$)/, weak: true },
  { cmd: "withdraw", re: /^(?:withdraw|take out|pull out)(?=\s|$)/ },
  { cmd: "withdraw", re: /^(?:move|transfer|send|take)\s(?=.*\bto my (?:own )?wallet$)/, weak: true },
  { cmd: "sell", re: /^(?:sell off|sell|cash out)(?=\s|$)/ },
  { cmd: "earn", re: /^(?:put|deposit|start)\s(?=.*\b(?:to work|to earn|into earning|earning|earning interest|earn interest)$)/ },
  { cmd: "earn", re: /^(?:earn|lend)(?=\s|$)/ },
  { cmd: "lock", re: /^(?:add|post|use|put)\s(?=.*\b(?:collateral)$)/, weak: true },
  { cmd: "buy", re: /^(?:put|place)\s(?=.*\b(?:in|into)\b)/, weak: true },
  { cmd: "buy", re: /^(?:buy|purchase|invest)(?=\s|$)/ },
  { cmd: "buy", re: /^(?:get|grab|pick up)(?=\s|$)/, weak: true },
  { cmd: "gift", re: /^(?:gift)(?=\s|$)/ },
  { cmd: "gift", re: /^(?:send|give)\s(?=.*\bgift\b)/ },
  { cmd: "send", re: /^(?:send|transfer)(?=\s|$)/ },
  { cmd: "send", re: /^(?:pay|give|wire|move)(?=\s|$)/, weak: true },
  { cmd: "borrow", re: /^borrow(?=\s|$)/ },
  { cmd: "borrow", re: /^(?:take|get)(?: out)? a loan(?=\s|$)/, weak: true },
  { cmd: "unlock", re: /^unlock(?=\s|$)/ },
  { cmd: "lock", re: /^lock(?: up)?(?=\s|$)/ },
  { cmd: "positions", re: /^(?:show(?: me)? )?(?:my )?(?:positions|portfolio|holdings)$/ },
  { cmd: "balance", re: /^(?:show(?: me)? )?(?:my )?(?:balance|balances)$/ },
  { cmd: "help", re: /^(?:help|commands|show(?: me)? (?:the )?commands)$/ },
];

/** The command a message starts with, and the words after the verb. Null when it starts with none. */
export function verbOf(body: string): { cmd: Cmd; weak: boolean; rest: string } | null {
  const low = body.toLowerCase();
  for (const v of VERBS) {
    const m = v.re.exec(low);
    if (m) return { cmd: v.cmd, weak: !!v.weak, rest: body.slice(m[0].length).trim() };
  }
  return null;
}

/** An action word anywhere in a text (rule: with an address or an ID, such a message is answered in code). */
export const ACTION_WORD = /\b(?:send|transfer|pay|give|wire|move|buy|purchase|invest|sell|gift|withdraw|borrow|repay|lend|earn|lock|unlock|swap)(?:ing)?\b/i;

// ---- Fillers --------------------------------------------------------------------------------------

const ANY = "please of my the some worth about around exactly just a an out now today".split(" ");
const FILL: Partial<Record<Cmd, string[]>> = {
  buy: "for into in me shares share stock stocks coin coins more with using on".split(" "),
  weekly: "for into in me shares share stock stocks buy buys purchase plan recurring of on up auto automatic order new".split(" "),
  cancel_plan: "plan plans recurring weekly monthly buy buys purchase for on".split(" "),
  sell: "position shares share stock stocks holdings holding in tokens token coins coin".split(" "),
  earn: "interest on to work earn earning into idle in with usdc start money cash".split(" "),
  stop_earning: "out earning interest from back to wallet usdc money on it".split(" "),
  borrow: "against on at risk from using with loan holdings stocks assets me position shares as collateral".split(" "),
  repay: "loan loans debt on back against towards".split(" "),
  lock: "as collateral to for in shares share stock tokens token position".split(" "),
  unlock: "as collateral in from shares share stock tokens token position".split(" "),
  withdraw: "to into wallet own back shares share stock tokens token position usdc from money it".split(" "),
  send: "money cash in over shares share stock stocks tokens token coin coins".split(" "),
  gift: "gift box boxes with holding containing for shares share stock".split(" "),
};
/** Extra words an answer to a question may carry ("make it $5", "the NVDA one", "it's @maria"). */
const ANSWER = "make it about it's its that's is one id worth send gift buy sell use try pay address id username name ok okay sure yes for please instead".split(" ");
/** Where these commands already take the money from or to: said or not, it changes nothing. */
const FROM_VAULT: ReadonlySet<Cmd> = new Set(["sell", "withdraw", "lock"]);
const FROM_WALLET: ReadonlySet<Cmd> = new Set(["buy", "weekly", "repay", "gift"]);

/** Ordinary words that are never offered as "Did you mean @word?". */
export const ORDINARY = new Set(
  "why wait what help hello sure thanks confirm balance later usdc nvda nothing who hmm maybe none myself abort undo exit him her them me you someone everyone anyone everybody somebody whoever wallet vault savings friend charity mom dad mum family home work bank cancel stop yes yeah yep okay never money cash the this that fees help price limits gift".split(" "),
);

const CUR = /^(?:usd|usdc|\$usdc|dollars?|bucks?|\$)$/i;
const TOKENS = /^(?:tokens?|shares?|coins?)$/i;
const WORDS = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty".split(" ");
const TENS: Record<string, number> = { thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100 };
export const numberWord = (w: string) => TENS[w] ?? (WORDS.indexOf(w) > 0 ? WORDS.indexOf(w) : undefined);
const NUM = /^(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?$/;

/** A plain number as written ("1,000.50", ".5") to a decimal, or a refusal. */
function decimal(x: string): string {
  if (!/\d/.test(x) || !NUM.test(x)) return bad("Amounts are positive numbers, like 5$, $5 or 5.50.");
  const [whole, frac = ""] = x.replace(/,/g, "").split(".");
  const w = whole.replace(/^0+(?=\d)/, "") || "0";
  if (w.length > 9) return bad("That amount is too large.");
  if (/^0*$/.test(w + frac)) return bad("The amount must be above zero.");
  return frac ? `${w}.${frac}` : w;
}
const usd = (x: string): Amount => {
  const v = decimal(x);
  if ((v.split(".")[1] ?? "").length > 6) bad("USDC has at most 6 decimals.");
  return { k: "num", v, unit: "usd" };
};
const percent = (x: string): Amount => {
  const n = Number(x);
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(x) || !(n >= 1 && n <= 100)) bad("A percent is between 1% and 100%.");
  return { k: "percent", v: x.replace(/^0+(?=\d)/, "") };
};

/** Splits a message into words, without the punctuation around them. */
export const wordsOf = (s: string) => s.replace(/\bto:\s*/gi, "to ").split(/\s+/).map(bareWord).filter(Boolean);

/** Reads a recipient word, or null when it does not look like one. */
export function recipientWord(w: string): Recipient | null {
  if (/^0x/i.test(w)) return /^0x[0-9a-f]{40}$/i.test(w) ? { address: "0x" + w.slice(2) } : bad("That address is not complete. Type the whole 0x address (42 characters).");
  if (/^sd-/i.test(w)) return UID_RE.test(w.toUpperCase()) ? { id: w.toUpperCase() } : bad("That is not a Stackday ID. IDs look like SD-7KQ2M9XA.");
  if (w.startsWith("@")) return /^@[a-z0-9_]{3,20}$/i.test(w) ? { id: w.slice(1).toLowerCase() } : bad("That is not a username. Usernames are 3 to 20 letters, numbers or _.");
  if (/\.eth$/i.test(w)) return bad("Names like maria.eth do not work here. Use a Stackday ID, @username or the whole 0x address.");
  return null;
}

const PERSON = /\b(?:to|for) (?:a|an|another|my|the)(?: good)? ?(?:stackday (?:id|user)|id|user|address|wallet address|person|username|friend|brother|sister|mom|mum|mother|dad|father|wife|husband|partner|buddy|colleague|coworker|son|daughter)(?=\s|$)/gi;

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Reads the words after a verb (or an answer, with `had` the pieces already known) into pieces. Throws
 * Unknown for a word the command does not know and Bad for a piece that cannot be right or is given twice.
 */
export function read(cmd: Cmd, rest: string, opts: { had?: Pieces; answer?: boolean } = {}): Reading {
  const p: Pieces = { ...opts.had };
  const found: (keyof Pieces)[] = [];
  const takesTo = cmd === "send" || cmd === "gift";
  let text = rest;
  if (takesTo) text = text.replace(PERSON, " ").replace(/\bmy (?:friend|brother|sister|mom|mum|dad|wife|husband|partner) (?=@|0x|sd-)/gi, "");
  else text = text.replace(/\b(all|everything) (?:that )?i (?:have|own|hold)(?=\s|$)/gi, "$1");
  if (cmd === "repay") text = text.replace(/\bin full$/i, "all");
  if (cmd === "gift") text = text.replace(/\bas an? gift\b/gi, " ").replace(/\b(?:an? )?(?:gift|stock|surprise gift) box(?:es)?\b/gi, (m) => (/surprise/i.test(m) ? "surprise" : " "));
  const t = wordsOf(text);
  const fill = new Set([...ANY, ...(FILL[cmd] ?? []), ...(opts.answer ? ANSWER : [])]);
  let hint: string | undefined;
  let loose: string | undefined; // an unknown first word, which may be a name without its @
  let usdc = 0; // 1: as the unit of a number, 2: on its own
  let open = false; // a number with no unit, waiting for the asset right after it
  const set = <K extends keyof Pieces>(k: K, v: NonNullable<Pieces[K]>) => {
    const old = p[k];
    const bareOld = k === "amount" && (old as Amount | undefined)?.k === "num" && (old as { unit: string }).unit === "bare" && !found.includes("amount");
    if (old !== undefined && !bareOld && !same(old, v)) {
      const what = { asset: "assets", amount: "amounts", to: "recipients", from: "sources", risk: "risk levels", every: "schedules", weeks: "lengths", box: "boxes" }[k];
      bad(found.includes(k) ? `That has two different ${what}. Use just one.` : `You already gave another one of the ${what}. Type cancel to start again.`);
    }
    p[k] = v;
    if (!found.includes(k)) found.push(k);
  };
  const amount = (a: Amount) => {
    if (found.includes("amount") && !same(p.amount, a)) bad("That has two different amounts. Use just one.");
    set("amount", a);
  };
  for (let i = 0; i < t.length; i++) {
    const w = t[i];
    const l = w.toLowerCase();
    const n = (t[i + 1] ?? "").toLowerCase();
    const wasOpen = open;
    open = false;

    const r = recipientWord(w);
    if (r) {
      if (!takesTo) throw new Unknown(w);
      if (cmd === "gift" && "address" in r) bad("Gift boxes go to a Stackday ID or @username, not an address.");
      set("to", r);
      continue;
    }
    // "from my wallet": a piece for a send, a filler where it is the only possible source.
    if (l === "from" || ((l === "with" || l === "using") && n === "my") || (l === "out" && n === "of")) {
      let j = l === "out" ? i + 2 : i + 1;
      if (t[j]?.toLowerCase() === "my") j++;
      const f = t[j]?.toLowerCase();
      if (f === "wallet" || f === "vault") {
        if (cmd === "send" && l !== "with" && l !== "using") set("from", f);
        else if (!(f === "vault" ? FROM_VAULT : FROM_WALLET).has(cmd)) throw new Unknown(w);
        i = j;
        continue;
      }
      if (cmd === "send" && l === "from") return bad('Say "from wallet" or "from vault".');
    }
    if (l === "to" && takesTo) {
      if (!n || n === "from" || recipientWord(t[i + 1])) continue;
      const j = n === "my" && t[i + 2] ? i + 2 : i + 1;
      const word = t[j].toLowerCase();
      // A bare word never becomes a recipient: it only shapes the question.
      if (!/^[a-z0-9_]{2,20}$/.test(word) || (t[j + 1] !== undefined && t[j + 1].toLowerCase() !== "from")) throw new Unknown(t[j]);
      hint = word;
      i = j;
      continue;
    }
    if (cmd === "weekly" || cmd === "buy") {
      const s = scheduleAt(t, i);
      if (s) {
        if (cmd === "buy") throw new Unknown(w);
        set("every", s.every);
        i += s.words - 1;
        continue;
      }
      if (cmd === "weekly") {
        const k = weeksAt(t, i);
        if (k) {
          set("weeks", k.weeks);
          i += k.words - 1;
          continue;
        }
        if (opts.answer && p.weeks === undefined && p.amount && /^\d{1,2}$/.test(l) && t.length === 1) {
          set("weeks", okWeeks(Number(l)));
          continue;
        }
      }
    }
    if (cmd === "gift") {
      if (l === "surprise" || (l === "my" && n === "mix") || l === "mix" || (l === "research" && n === "pick")) {
        set("box", l === "surprise" ? "surprise" : l === "research" ? "research_pick" : "my_mix");
        i += (l === "surprise" && n === "mix") || l === "my" || l === "research" ? 1 : 0;
        continue;
      }
    }
    const a = assetAt(t, i);
    if (a) {
      if (cmd === "earn" || cmd === "stop_earning") throw new Unknown(w);
      set("asset", a.symbol);
      if (wasOpen && p.amount?.k === "num") p.amount = { ...p.amount, unit: "tokens" };
      i += a.words - 1;
      continue;
    }
    if (cmd === "borrow" && /^(?:low|mid|medium|high)$/.test(l)) {
      set("risk", l === "medium" ? "mid" : (l as "low"));
      continue;
    }
    // Currency before the number: "USDC 5", "$ 5", "usd 1".
    if (CUR.test(l) && NUM.test(n) && /\d/.test(n)) {
      amount(usd(n));
      if (/usdc/.test(l)) usdc ||= 1;
      i++;
      continue;
    }
    if (/^\$?usdc$/.test(l)) {
      // "10 of my USDC": the number before it is dollars.
      if (wasOpen && p.amount?.k === "num") p.amount = { ...p.amount, unit: "usd" };
      else if (opts.had?.amount?.k === "num" && opts.had.amount.unit === "bare" && p.asset && p.asset !== "USDC") {
        p.amount = { ...opts.had.amount, unit: "usd" };
        found.push("amount");
        continue;
      }
      usdc = 2;
      continue;
    }
    if (/^(?:all|everything|whole|entire|full)$/.test(l)) {
      amount({ k: "all" });
      continue;
    }
    if (l === "half" || l === "quarter") {
      amount({ k: "percent", v: l === "half" ? "50" : "25" });
      continue;
    }
    const nw = numberWord(l);
    if (nw && (CUR.test(n) || n === "percent")) {
      if (/usdc/.test(n)) usdc ||= 1;
      amount(n === "percent" ? percent(String(nw)) : usd(String(nw)));
      i++;
      continue;
    }
    if (/^[-+]?\$?[-+]?\.?\d/.test(w)) {
      const pc = /^([\d.]+)%$/.exec(w);
      if (pc || (/^[\d.]+$/.test(w) && /^(?:%|percent|pct)$/.test(n))) {
        amount(percent(pc ? pc[1] : w));
        if (!pc) i++;
        continue;
      }
      const m = /^(\$)?([\d.,]+)(\$|usdc?|dollars?|bucks?)?$/i.exec(w);
      if (!m || (m[1] && m[3])) bad("Amounts are positive numbers, like 5$, $5 or 5.50.");
      let unit = m![1] || m![3];
      if (/usdc/i.test(m![3] ?? "")) usdc ||= 1;
      if (CUR.test(n)) {
        // "$5 USDC" and "5 USDC" are both five dollars, in USDC.
        if (/usdc/.test(n)) usdc ||= 1;
        unit ||= n;
        i++;
      }
      if (unit) {
        amount(usd(m![2]));
        continue;
      }
      if (n === "worth") {
        amount(usd(m![2]));
        i++;
        continue;
      }
      if (TOKENS.test(n)) {
        amount({ k: "num", v: decimal(m![2]), unit: "tokens" });
        i++;
        continue;
      }
      amount({ k: "num", v: decimal(m![2]), unit: "bare" });
      open = true;
      continue;
    }
    // "one twenty" is not twenty.
    if (l === "one" && numberWord(n)) throw new Unknown(w);
    // The unit of a number already given: "dollars" or "tokens".
    if (opts.answer && p.amount?.k === "num" && p.amount.unit === "bare" && (CUR.test(l) || TOKENS.test(l))) {
      p.amount = { ...p.amount, unit: CUR.test(l) ? "usd" : "tokens" };
      if (!found.includes("amount")) found.push("amount");
      continue;
    }
    if (wasOpen && /^(?:of|my|the)$/.test(l)) {
      open = true;
      continue;
    }
    if (takesTo && i === 0 && !opts.answer && /^[a-z0-9_]{3,20}$/.test(l) && !fill.has(l)) {
      hint = loose = l;
      continue;
    }
    if (!fill.has(l)) throw new Unknown(w);
  }
  // "gift ideas for @maria": with a real recipient there, the loose word was not a name.
  if (loose && p.to) throw new Unknown(loose);
  // What does USDC mean here?
  if (usdc && (cmd === "send" || cmd === "withdraw")) {
    if (p.asset && p.asset !== "USDC" && usdc === 2) bad("That has two different assets. Use just one.");
    if (!p.asset) set("asset", "USDC");
  } else if (usdc === 2 && cmd !== "earn" && cmd !== "stop_earning" && cmd !== "repay" && !p.amount && !p.asset) bad("USDC is cash, not an asset you can use here. Name an asset, like $NVDA.");
  // A number without a unit is dollars wherever only dollars make sense.
  if (p.amount?.k === "num" && p.amount.unit === "bare" && (p.asset === "USDC" || DOLLARS_ONLY.has(cmd))) {
    p.amount = { ...p.amount, unit: "usd" };
    if (found.includes("amount")) usd(p.amount.v);
  }
  if (p.amount?.k === "num" && p.amount.unit === "tokens" && p.asset === "USDC") p.amount = { ...p.amount, unit: "usd" };
  return { p, ...(hint && !p.to ? { hint } : {}), found };
}

/** Commands whose amount is always dollars (a number right before an asset is still asked about). */
export const DOLLARS_ONLY: ReadonlySet<Cmd> = new Set(["buy", "weekly", "earn", "stop_earning", "borrow", "repay", "gift"]);

const okWeeks = (n: number): number => ([4, 12, 26, 52].includes(n) ? n : bad("A recurring buy runs 4, 12, 26 or 52 weeks."));

/** "weekly", "every 2 weeks", "a month" starting at word `i`. */
export function scheduleAt(t: readonly string[], i: number): { every: Every; words: number } | null {
  const at = (k: number) => (t[i + k] ?? "").toLowerCase();
  if (at(0) === "weekly") return { every: "weekly", words: 1 };
  if (/^(?:biweekly|fortnightly)$/.test(at(0))) return { every: "every_2_weeks", words: 1 };
  if (at(0) === "monthly") return { every: "every_4_weeks", words: 1 };
  if (at(0) === "daily" || (at(0) === "every" && at(1) === "day")) return bad("Recurring buys run weekly, every 2 weeks or every 4 weeks.");
  if (!/^(?:every|each|per|a)$/.test(at(0))) return null;
  if (at(1) === "week") return { every: "weekly", words: 2 };
  if (at(1) === "month") return { every: "every_4_weeks", words: 2 };
  if (at(0) !== "every") return null;
  if (/^(?:2|two|other|second)$/.test(at(1)) && /^weeks?$/.test(at(2))) return { every: "every_2_weeks", words: 3 };
  if (/^(?:4|four)$/.test(at(1)) && at(2) === "weeks") return { every: "every_4_weeks", words: 3 };
  return null;
}

/** "12 weeks", "3 months", "a year" starting at word `i`. */
export function weeksAt(t: readonly string[], i: number): { weeks: number; words: number } | null {
  const a = t[i].toLowerCase();
  const b = (t[i + 1] ?? "").toLowerCase();
  const n = /^\d{1,2}$/.test(a) ? Number(a) : a === "a" || a === "one" ? 1 : numberWord(a);
  if (!n) return null;
  if (/^weeks?$/.test(b)) return { weeks: okWeeks(n), words: 2 };
  if (/^months?$/.test(b)) return { weeks: { 1: 4, 3: 12, 6: 26, 12: 52 }[n] ?? okWeeks(n * 100), words: 2 };
  if (/^years?$/.test(b)) return { weeks: okWeeks(n * 52), words: 2 };
  return null;
}

/** True when a message names a schedule, so a buy is really a recurring buy. */
export function hasSchedule(text: string): boolean {
  const t = wordsOf(text);
  return t.some((_, i) => {
    try {
      return scheduleAt(t, i) !== null;
    } catch {
      return true;
    }
  });
}

// ---- moved from recipient.ts

const LEAD = /^(?:(?:please|pls|plz|kindly|hey|hi|hello|yo|ok|okay|alright|sure|yes|yeah|now|so|just|quickly|stackday|go ahead and|(?:can|could|will|would) (?:you|u)|i want you to|i(?:'d| would) like you to|i want to|(?:i )?wanna|i need to|i(?:'d| would) like to|i(?:'d| would) love to|let's|lets|let me|help me(?: to)?)(?:[\s,.!]+|$))+/i;
/** A message without its opening courtesies ("hey, can you please ..."). */
export const stripLead = (s: string) => s.replace(LEAD, "");
const TAIL = /[\s,.!]*(?:\b(?:please|pls|plz|thanks|thank you|thx|cheers|right now|now|today|asap)[\s.!]*)+$/i;
/** A message without its closing courtesies and full stop. */
export const stripTail = (s: string) => s.replace(/[\s.!,;]+$/, "").replace(TAIL, "").replace(/[\s.!,;]+$/, "");

const NOT_ORDER =
  /\b(?:don't|dont|doesn't|didn't|won't|wouldn't|can't|cannot|not|never|no|none|nothing|nobody|anyone|anything|anybody|except|unless|until|if|when|whenever|while|once|before|after|because|since|tomorrow|yesterday|later|tonight|next|should|would|could|might|maybe|perhaps|may|what|why|how|who|whom|whose|which|where|whether|or|then|but|and|rather|avoid|refuse|refrain|said|says|say|told|wants|wanted|want|was|were|used to|already|going to|thinking|think|sent|bought|sold|paid|gave|repaid|supposed|pretend|imagine|suppose|example|article|summary)\b/i;

/**
 * True when nothing in a message speaks against reading it as one plain order or answer: not a question, a negation, a condition, a quote,
 * a report of something, several sentences, or pasted text. It only ever rules things out.
 */
export function plainWords(text: string): boolean {
  const s = cleanText(text);
  if (!s || s.length > 300 || /[?"`]|(^|\s)'|(^|\n)\s*>|[^\x20-\x7e\n]/.test(s)) return false;
  // Names and addresses are not words of the sentence ("@no_one"). "to:" is not a sentence break.
  const body = stripTail(stripLead(s)).replace(/(^|\s)@\w+/g, "$1x").replace(/0x[0-9a-f]+|sd-\w+/gi, "x").replace(/\bto:\s/gi, "to ");
  if (/^(?:is|are|was|were|do|does|did|can|could|may|will|has|have|had|am)\b/i.test(body)) return false;
  return !NOT_ORDER.test(body) && !/[.!:;]\s+\S/.test(body);
}

/**
 * True when a message is one plain order: plain words (above) that start with an action verb and say
 * something after it. A recipient, an amount or an asset on its own is an answer, not an order.
 */
export function orderLike(text: string): boolean {
  if (!plainWords(text)) return false;
  const v = verbOf(stripTail(stripLead(cleanText(text))).replace(/^\/\s*/, ""));
  return !!v && !!v.rest && !["balance", "positions", "help"].includes(v.cmd);
}

