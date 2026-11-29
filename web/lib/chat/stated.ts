import { parseAmount } from "../format.ts";
import { assetAt, numberWord, scheduleAt, verbOf, weeksAt, wordsOf, type Amount, type Cmd, type Every } from "./stated-words.ts";
import type { Intent } from "./intent.ts";
import { cleanText } from "./recipient.ts";
import { stripLead, stripTail } from "./stated-words.ts";

/**
 * What a message states, word by word, skipping the words it does not know. Used only to check an
 * intent the MODEL proposes against the person's own latest message: it can refuse a card, never make
 * one. (The parser in grammar.ts reads orders, and accepts no unknown word.)
 */
export type Stated = {
  verb: { cmd: Cmd; weak: boolean } | null;
  /** Distinct assets. "USDC" is here when it is the asset, not only the unit of an amount in another one. */
  assets: string[];
  amounts: Amount[];
  /** An amount that cannot be read for sure ("5k", "5 euros", "five million"). */
  unclear: boolean;
  from?: "wallet" | "vault";
  boxes: ("my_mix" | "surprise" | "research_pick")[];
  every?: Every;
  weeks?: number;
};

const CUR = /^(?:usd|usdc|\$usdc|dollars?|bucks?|\$)$/i;
const TOKENS = /^(?:tokens?|shares?|coins?)$/i;
/** After a number: not an amount at all. */
const TIME = /^(?:days?|weeks?|months?|years?|hours?|minutes?|times?|am|pm|percent risk)$/i;
/** After a number: an amount in something this app does not have, or a multiple of it. */
const OTHER = /^(?:cents?|eur|euros?|gbp|pounds?|quid|yen|k|m|mil|mio|million|millions|thousand|thousands|billion|grand|dozen|sats?|satoshis?|gwei|wei)$/i;
const PLAIN = /^(?:\d{1,3}(?:,\d{3})+|\d+)?(?:\.\d+)?$/;

/** "twenty five" and "one hundred and five" as digits, so number words are compared like numbers. */
function digits(words: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < words.length; ) {
    const first = numberWord(words[i].toLowerCase());
    if (!first) {
      out.push(words[i++]);
      continue;
    }
    let n = 0;
    let j = i;
    for (; j < words.length; j++) {
      const l = words[j].toLowerCase();
      const v = numberWord(l);
      if (v === 100) n = (n || 1) * 100;
      else if (v) n += v;
      else if (!(l === "and" && n >= 100 && numberWord((words[j + 1] ?? "").toLowerCase()))) break;
    }
    // "the NVIDIA one" is not an amount; "one NVDA" and "one dollar" are.
    const next = words[j] ?? "";
    const alone = j === i + 1 && words[i].toLowerCase() === "one" && !CUR.test(next) && !TOKENS.test(next) && !OTHER.test(next) && !(next && assetAt(words, j));
    out.push(alone ? words[i] : String(n));
    i = j;
  }
  return out;
}

const clean = (v: string) => v.replace(/,/g, "").replace(/^\./, "0.");

export function stated(text: string): Stated {
  const s = stripTail(stripLead(cleanText(text))).replace(/^\/\s*/, "");
  const v = verbOf(s.replace(/^stop-earning/i, "stop earning"));
  // "NVDA?", "(20$)", "NVDA's" and "NVDA/AAPL" state what the plain words state.
  const t = digits(wordsOf(s.replace(/[/\u2013\u2014]/g, " ")).map((w) => w.replace(/^[^\w$@.+-]+|(?:'s)?[^\w$%]*$/g, "")).filter(Boolean));
  const out: Stated = { verb: v && { cmd: v.cmd, weak: v.weak }, assets: [], amounts: [], unclear: /\d\s*\/\s*\d/.test(s), boxes: [] };
  let usdcUnit = false;
  let usdcAlone = false;
  const add = (a: Amount) => {
    if (!out.amounts.some((x) => JSON.stringify(x) === JSON.stringify(a))) out.amounts.push(a);
  };
  for (let i = 0; i < t.length; i++) {
    const w = t[i];
    const l = w.toLowerCase();
    const n = (t[i + 1] ?? "").toLowerCase();
    if (/^(?:0x|sd-|@)/i.test(w)) continue;
    if (l === "from" || (l === "out" && n === "of")) {
      const f = t[i + (l === "out" ? 2 : 1) + (t[i + (l === "out" ? 2 : 1)]?.toLowerCase() === "my" ? 1 : 0)]?.toLowerCase();
      if (f === "wallet" || f === "vault") out.from = f;
    }
    try {
      const sch = scheduleAt(t, i);
      if (sch) {
        out.every = sch.every;
        i += sch.words - 1;
        continue;
      }
      const k = weeksAt(t, i);
      if (k) {
        out.weeks = k.weeks;
        i += k.words - 1;
        continue;
      }
    } catch {
      i++; // a length or schedule plans do not have
      continue;
    }
    if (l === "surprise") out.boxes.push("surprise");
    else if (l === "research" && n === "pick") out.boxes.push("research_pick");
    else if (l === "mix" && !out.boxes.includes("surprise")) out.boxes.push("my_mix");
    const a = assetAt(t, i);
    if (a) {
      if (!out.assets.includes(a.symbol)) out.assets.push(a.symbol);
      i += a.words - 1;
      continue;
    }
    if (CUR.test(l) && /\d/.test(n) && PLAIN.test(n)) {
      if (/usdc/.test(l)) usdcUnit = true;
      add({ k: "num", v: clean(n), unit: "usd" });
      if (OTHER.test(t[i + 2] ?? "")) out.unclear = true;
      i++;
      continue;
    }
    if (/^\$?usdc$/.test(l)) {
      usdcAlone = true;
      continue;
    }
    if (/^(?:all|everything|whole|entire)$/.test(l) || (l === "full" && i > 0 && t[i - 1].toLowerCase() === "in")) add({ k: "all" });
    else if (l === "half") add({ k: "percent", v: "50" });
    else if (l === "quarter") add({ k: "percent", v: "25" });
    else if (OTHER.test(l) && numberWord((t[i - 1] ?? "").toLowerCase())) out.unclear = true;
    if (!/^[-+]?\$?[-+]?\.?\d/.test(w)) continue;
    const pc = /^([\d.]+)%$/.exec(w);
    if (pc || (/^[\d.]+$/.test(w) && /^(?:%|percent|pct)$/.test(n))) {
      add({ k: "percent", v: pc ? pc[1] : w });
      if (!pc) i++;
      continue;
    }
    const m = /^(\$)?([\d.,]+)(\$|usdc?|dollars?|bucks?)?$/i.exec(w);
    if (!m || (m[1] && m[3]) || !PLAIN.test(m[2]) || OTHER.test(n)) {
      out.unclear = true;
      i += OTHER.test(n) ? 1 : 0;
      continue;
    }
    const v2 = clean(m[2]);
    if (/usdc/i.test(m[3] ?? "")) usdcUnit = true;
    if (m[1] || m[3] || CUR.test(n) || n === "worth") {
      if (/usdc/.test(n)) usdcUnit = true;
      if (CUR.test(n)) i++;
      if (OTHER.test(t[i + 1] ?? "")) out.unclear = true;
      add({ k: "num", v: v2, unit: "usd" });
      continue;
    }
    if (TIME.test(n)) {
      i++;
      continue;
    }
    if (TOKENS.test(n)) {
      add({ k: "num", v: v2, unit: "tokens" });
      i++;
      continue;
    }
    // A bare number: tokens right before an asset, dollars right before USDC, else unknown.
    let j = i + 1;
    while (/^(?:of|my|the)$/i.test(t[j] ?? "")) j++;
    const isUsdc = /^\$?usdc$/i.test(t[j] ?? "");
    add({ k: "num", v: v2, unit: isUsdc ? "usd" : t[j] !== undefined && assetAt(t, j) ? "tokens" : "bare" });
  }
  if (usdcAlone || (usdcUnit && !out.assets.length)) out.assets.push("USDC");
  return out;
}

const eq = (a: string, b: string) => parseAmount(a, 18) === parseAmount(b, 18);
type Of = { usdc?: string; amount?: string; unit?: string; asset?: string; all?: boolean };

/** True when the intent's amount is the stated one, unit included. `loose`: a number without a unit may be either. */
function sameAmount(a: Amount, p: Of, loose: boolean): boolean {
  const all = p.all === true || p.usdc === "all" || (p.unit === "percent" && eq(p.amount!, "100"));
  if (a.k === "all") return all;
  if (a.k === "percent") return p.unit === "percent" && eq(a.v, p.amount!);
  if (all || p.unit === "percent") return false;
  const cash = p.usdc !== undefined || p.unit === "usdc" || p.asset === "USDC";
  if (a.unit === "bare" ? !loose && p.asset !== "USDC" : a.unit === "usd" ? !cash : cash && p.asset !== "USDC") return false;
  return eq(a.v, p.usdc ?? p.amount!);
}

/** Verbs that can end in another action than their own ("take my USDC out" may be a withdraw or stop earning). */
const FAMILY: Partial<Record<Cmd, readonly string[]>> = {
  buy: ["buy", "recurring_buy"],
  weekly: ["recurring_buy"],
  withdraw: ["withdraw", "stop_earning", "unlock"],
  stop_earning: ["stop_earning", "withdraw"],
  sell: ["sell"],
  send: ["send"],
  gift: ["gift"],
  earn: ["earn"],
  borrow: ["borrow"],
  repay: ["repay"],
  lock: ["lock"],
  unlock: ["unlock", "withdraw"],
  cancel_plan: ["cancel_plan"],
};

const NEGATED = /\b(?:don't|dont|doesn't|didn't|won't|wont|wouldn't|shouldn't|can't|cant|cannot|couldn't|isn't|not|never|no|nope|none|nothing|neither|nor|without|avoid|refrain)\b/i;
const ADVICE = /\b(?:should|whether|how|why|maybe|perhaps|might|wonder|wondering|thinking|considering|if|unless|until|when|whenever)\b/i;
/** A question about an order. "can you", "could you" and "will you" are requests, taken off before. */
const ASKED = /^(?:is|are|am|was|were|do (?:i|you|u|we|they)|does|did|has|have|had|may|can|could|would|will|shall|what|which|who|where)\b/i;
const WOULD_YOU = /\bwould (?:you|u) (?!please\b|kindly\b|mind\b)/i;
const DONE = /\b(?:bought|sold|repaid|withdrew|was going to|were going to|used to|wants|wanted|says|said|told)\b|\b(?:i|we|he|she|they)(?:'ve|'d)?(?: (?:have|had|already|just))* (?:purchased|invested|borrowed|locked|unlocked|lent|withdrawn|earned|cancelled|canceled)\b/i;

/** Why a message is not itself asking for an action now, or null: a negation, advice, a report. */
function notAsked(latest: string): string | null {
  const s = cleanText(latest).replace(/(^|\s)@\w+/g, "$1x");
  if (NEGATED.test(s)) return "the latest user message has a negation";
  if (ADVICE.test(s)) return "the latest user message asks for advice or sets a condition";
  if (ASKED.test(stripLead(s))) return "the latest user message is a question about an action";
  if (WOULD_YOU.test(s)) return "the latest user message asks what the assistant would do";
  if (DONE.test(s)) return "the latest user message reports something";
  return null;
}

/**
 * Why the model's intent does not match what the latest message states, or null.
 * - A send or gift: the message must itself hold the fitting verb, exactly one amount and the asset (a
 *   gift without an asset is a mix box), and they must be the intent's.
 * - Any other action: the message must not negate, ask about or report an order, and the intent must not contradict an amount, unit, asset, schedule or verb that is stated.
 */
export function statedProblem(intent: Intent, latest: string): string | null {
  const s = stated(latest);
  const p = intent.params as Of & { from?: string; box?: string; every?: string; weeks?: number };
  const strict = intent.action === "send" || intent.action === "gift";
  const why = strict ? null : notAsked(latest);
  if (why) return why;
  if (strict && s.verb?.cmd !== intent.action) return `no ${intent.action} verb in the latest user message`;
  if (!strict && s.verb && !s.verb.weak && !(FAMILY[s.verb.cmd]?.includes(intent.action) ?? true)) return "the latest user message asks for another action";
  if (s.unclear) return "an amount in the latest user message is not clear";
  if (strict) {
    if (s.amounts.length !== 1) return "not exactly one amount in the latest user message";
    if (!sameAmount(s.amounts[0], p, intent.action === "gift")) return "the amount differs from the latest user message";
  } else if (intent.action !== "cancel_plan" && s.amounts.length && !s.amounts.some((a) => sameAmount(a, p, true))) return "the amount differs from the latest user message";
  if (intent.action === "send") {
    if (s.assets.length !== 1 || s.assets[0] !== p.asset) return "the asset differs from the latest user message";
    if (s.from && p.from !== "auto" && p.from !== s.from) return "the source differs from the latest user message";
    if (s.from && p.from === "auto") return "the source differs from the latest user message";
  } else if (intent.action === "gift") {
    const assets = s.assets.filter((a) => a !== "USDC");
    if (assets.length !== (p.asset ? 1 : 0) || (p.asset && assets[0] !== p.asset)) return "the asset differs from the latest user message";
    if ((s.boxes[0] ?? (p.asset ? "one_stock" : "my_mix")) !== p.box) return "the box differs from the latest user message";
  } else {
    // USDC is the asset only where it can be one; elsewhere it is the money a purchase or loan is in.
    const assets = intent.action === "withdraw" ? s.assets : s.assets.filter((a) => a !== "USDC");
    if (assets.length && !(p.asset && assets.includes(p.asset))) return "the asset differs from the latest user message";
  }
  if (intent.action === "recurring_buy" && ((s.every && s.every !== p.every) || (s.weeks && s.weeks !== p.weeks))) return "the schedule differs from the latest user message";
  return null;
}
