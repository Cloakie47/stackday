import { ASSETS, type Asset } from "../contracts.ts";
import { assetValue, fmtAsset, parseAmount } from "../format.ts";
import { assetBySymbol, type PositionLike } from "./buildCalls.ts";
import { commandChip, type Chip } from "./chips.ts";
import { ACTION_WORD, Bad, hasSchedule, ORDINARY, read, Unknown, verbOf, wordsOf, type Amount, type Cmd, type Pieces, type Reading, type Recipient } from "./grammar.ts";
import { borrowMaxView, helpView, symbolOfTicker as symbolOf, TICKER_ALIASES, tickerOf as tickerOfSymbol, tickerView, balanceView, positionsView, type InfoContext } from "./info.ts";
import { CARD_CAP_USDC, parseAction, SEND_CAP_UNITS, SEND_CAP_USDC, type Intent } from "./intent.ts";
import { addressesIn, bareWord, cleanText, explicitRecipients, orderLike, stripLead, stripTail, typedAddress } from "./recipient.ts";

/**
 * Every chat message goes through interpret() once, before anything else (docs/features/CHAT-AND-GIFTS.md).
 * It understands the slash commands and the same orders in plain words, in any order, and answers in
 * code: a card intent, an info view, one question, a note or an error. Null means "not an action": only
 * then may the message go to the model.
 *
 * - The words are read by grammar.ts: fixed lists, every word accounted for, nothing guessed.
 * - A message that starts with "/" is never null, and neither is one that holds an address or a Stackday
 *   ID together with an action word.
 * - Every action becomes an intent through the same parseAction() as a model's tool call, so caps, the
 *   asset allowlist and normalization are identical. The person still checks and signs the card.
 * - No intent carries an address: a typed 0x address becomes to {kind:"typed_address"}, and the browser
 *   reads it from the result's `text`, which holds exactly the address the person typed and no other.
 * - A missing piece is asked for, one question at a time. The Draft keeps what is known; the caller
 *   stores it as is and passes it back with the next message.
 */

export type { PositionLike };
export { orderLike };
export type Need = "amount" | "asset" | "recipient" | "weeks";
/** An open question. `pieces` is opaque to callers; `sourceText` held the recipient address the person typed. */
export type Draft = { command: string; pieces: object; sourceText: string; wallet?: string; at: number; misses: number };
export type CommandContext = {
  held: string[] /* app symbols the person holds */;
  info?: InfoContext;
  loading?: boolean;
  failed?: boolean /* chain read failed */;
  cardOpen?: boolean;
  wallet?: string;
  now?: number;
};
export type CommandMeta = { name: string; aliases: string[]; usage: string; description: string; example: string };
export type AssetSuggestion = { symbol: string /* mNVDA */; ticker: string /* NVDA */; name: string; held: string | null /* "0.12 held" */; borrowable: boolean; icon: string };
export type InfoView =
  | { kind: "balance"; walletUsdc: string; vaultUsdc: string; earning: string; total: string }
  | {
      kind: "positions";
      holdings: { ticker: string; name: string; wallet: string; free: string; locked: string; value: string }[];
      loans: { ticker: string; owed: string; health: number | null; liquidationPrice: string | null }[];
      earning: string;
      total: string;
    }
  | { kind: "ticker"; ticker: string; symbol: string; name: string; price: string | null; wallet: string; vault: string; locked: string; value: string; borrowable: boolean; chips: Chip[] }
  | { kind: "borrow_max"; ticker: string; symbol: string; name: string; levels: { risk: "low" | "mid" | "high"; max: string; chip: Chip | null; note?: string }[]; reason?: string }
  | { kind: "help"; commands: CommandMeta[] };
export type CommandResult =
  | { kind: "intent"; intent: Intent; text: string /* pass to usePlan as userText */ }
  | { kind: "info"; view: InfoView }
  | { kind: "ask"; need: Need; question: string; chips: Chip[] }
  | { kind: "note"; message: string; chips?: Chip[] }
  | { kind: "error"; message: string; chips?: Chip[] }
  | null; // not an action: may go to the AI
export type Interpreted = { result: CommandResult; draft: Draft | null };

/** A draft older than this is dropped. */
export const DRAFT_TTL_MS = 10 * 60_000;

// ---- Commands -------------------------------------------------------------------------------------

type Filter = "all" | "borrowable" | "held" | "send" | "vault" | "locked" | "withdraw";
type Form = "usdc" | "tokens" | "percent" | "all";
type Def = {
  names: string[];
  usage: string;
  description: string;
  example: string;
  /** What a card needs, in the order it is asked for. */
  needs: ("asset" | "amount" | "to" | "weeks")[];
  forms: Form[];
  /** Assets offered for this command. */
  filter?: Filter;
};

const DEFS: Record<Cmd, Def> = {
  buy: { names: ["/buy"], usage: "/buy $TICKER amount", description: "Buy an asset with USDC from your wallet, into your vault.", example: "/buy $NVDA 20$", needs: ["asset", "amount"], forms: ["usdc"], filter: "all" },
  weekly: {
    names: ["/weekly", "/recurring"],
    usage: "/weekly $TICKER amount [every 2 weeks] [for 12 weeks]",
    description: "Set up a recurring buy: every week, every 2 weeks or every 4 weeks.",
    example: "/weekly $NVDA 5$ for 12 weeks",
    needs: ["asset", "amount", "weeks"],
    forms: ["usdc"],
    filter: "all",
  },
  cancel_plan: { names: ["/cancel-plan"], usage: "/cancel-plan $TICKER", description: "Stop the recurring buy of an asset.", example: "/cancel-plan $NVDA", needs: ["asset"], forms: [], filter: "all" },
  sell: { names: ["/sell"], usage: "/sell $TICKER amount|percent|all", description: "Sell an asset in your vault for USDC (test sell desk).", example: "/sell $NVDA 25%", needs: ["asset", "amount"], forms: ["usdc", "tokens", "percent", "all"], filter: "vault" },
  send: {
    names: ["/send"],
    usage: "/send $TICKER|USDC amount to SD-ID|@username|0x address [from wallet|vault]",
    description: `Send USDC or an asset to someone else (up to ${SEND_CAP_USDC} test USDC a card).`,
    example: "/send USDC 5$ to @maria",
    needs: ["asset", "amount", "to"],
    forms: ["usdc", "tokens"],
    filter: "send",
  },
  earn: { names: ["/earn", "/lend"], usage: "/earn amount", description: "Put idle USDC to work earning interest.", example: "/earn 50$", needs: ["amount"], forms: ["usdc"] },
  stop_earning: { names: ["/stop-earning", "/unlend"], usage: "/stop-earning amount|all", description: "Take earning USDC back to your wallet.", example: "/stop-earning all", needs: ["amount"], forms: ["usdc", "all"] },
  borrow: {
    names: ["/borrow"],
    usage: "/borrow $TICKER [amount] [low|mid|high]",
    description: "See how much you can borrow against an asset, or borrow USDC against it (mid risk if you do not say).",
    example: "/borrow $NVDA 20$ low",
    needs: ["asset", "amount"],
    forms: ["usdc"],
    filter: "borrowable",
  },
  repay: { names: ["/repay"], usage: "/repay [$TICKER] amount|all", description: "Repay a loan, or every loan when you do not name an asset.", example: "/repay $NVDA all", needs: ["amount"], forms: ["usdc", "all"] },
  lock: { names: ["/lock"], usage: "/lock $TICKER amount|percent|all", description: "Lock free assets in your vault as collateral.", example: "/lock $NVDA 50%", needs: ["asset", "amount"], forms: ["usdc", "tokens", "percent", "all"], filter: "borrowable" },
  unlock: { names: ["/unlock"], usage: "/unlock $TICKER amount|percent|all", description: "Unlock collateral so it is free again.", example: "/unlock $NVDA 10$", needs: ["asset", "amount"], forms: ["usdc", "tokens", "percent", "all"], filter: "locked" },
  withdraw: {
    names: ["/withdraw"],
    usage: "/withdraw $TICKER|USDC amount|percent|all",
    description: "Move an asset or idle USDC from your vault to your wallet.",
    example: "/withdraw USDC all",
    needs: ["asset", "amount"],
    forms: ["usdc", "tokens", "percent", "all"],
    filter: "withdraw",
  },
  gift: { names: ["/gift"], usage: "/gift SD-ID|@username amount [$TICKER]", description: "Send a gift box: one stock if you name it, otherwise your own mix.", example: "/gift @maria 10$ $AAPL", needs: ["to", "amount"], forms: ["usdc"], filter: "all" },
  balance: { names: ["/balance"], usage: "/balance", description: "Your USDC: wallet, vault and earning.", example: "/balance", needs: [], forms: [] },
  positions: { names: ["/positions", "/portfolio"], usage: "/positions", description: "Your holdings, loans and earning USDC.", example: "/positions", needs: [], forms: [] },
  help: { names: ["/help"], usage: "/help", description: "Show the commands.", example: "/help", needs: [], forms: [] },
};
const CMDS = Object.keys(DEFS) as Cmd[];
const INFO_CMDS: ReadonlySet<Cmd> = new Set(["balance", "positions", "help"]);

/** Every command, for /help and the command menu. `name` and `aliases` include the leading slash. */
export const COMMANDS: CommandMeta[] = CMDS.map((c) => ({ name: DEFS[c].names[0], aliases: DEFS[c].names.slice(1), usage: DEFS[c].usage, description: DEFS[c].description, example: DEFS[c].example }));

const cmdByName = (name: string): Cmd | undefined => CMDS.find((c) => DEFS[c].names.includes(name.toLowerCase()));
const usageLine = (cmd: Cmd) => `Use: ${DEFS[cmd].usage} (for example ${DEFS[cmd].example}).`;
const HELP: Chip = commandChip("/help", "/help", "question");

export const tickerOf = tickerOfSymbol;
export const symbolOfTicker = symbolOf;

/** Which assets the menu should offer for what is typed so far ("/sell ..." offers what is in the vault). */
export function assetFilterFor(text: string): Filter {
  const m = /^\s*\/\s*(\S+)/.exec(text);
  const cmd = m && cmdByName("/" + m[1]);
  return (cmd && DEFS[cmd].filter) || "all";
}

// ---- Pieces to text -------------------------------------------------------------------------------

const amountText = (a: Amount) => (a.k === "all" ? "all" : a.k === "percent" ? `${a.v}%` : a.unit === "usd" ? `${a.v}$` : a.unit === "tokens" ? `${a.v} tokens` : a.v);
const assetText = (s: string) => (s === "USDC" ? "USDC" : `$${tickerOf(s)}`);
const recipientText = (r: Recipient) => ("address" in r ? r.address : /^SD-/.test(r.id) ? r.id : `@${r.id}`);
const EVERY_TEXT = { weekly: "every week", every_2_weeks: "every 2 weeks", every_4_weeks: "every 4 weeks" } as const;
const BOX_TEXT = { my_mix: "my mix", surprise: "surprise", research_pick: "research pick" } as const;

/** The canonical command for some pieces: what a chip sends, and the text of a typed-address card. */
function render(cmd: Cmd, p: Pieces): string {
  const out: string[] = [DEFS[cmd].names[0]];
  if (cmd === "gift" && p.to) out.push(recipientText(p.to));
  if (p.asset && cmd !== "gift") out.push(assetText(p.asset));
  if (p.amount) out.push(amountText(p.amount));
  if (p.asset && cmd === "gift") out.push(assetText(p.asset));
  if (p.box) out.push(BOX_TEXT[p.box]);
  if (cmd === "send" && p.to) out.push("to", recipientText(p.to));
  if (p.from) out.push("from", p.from);
  if (p.risk) out.push(p.risk);
  if (cmd === "weekly" && p.every && p.every !== "weekly") out.push(EVERY_TEXT[p.every]);
  if (cmd === "weekly" && p.weeks) out.push("for", String(p.weeks), "weeks");
  return out.join(" ");
}

// ---- Asking ---------------------------------------------------------------------------------------

/** Where an interpretation stands: its result and the draft to keep. */
type State = { ctx: CommandContext; now: number };

const draftOf = (cmd: Cmd, p: Pieces, st: State, misses = 0): Draft => ({
  command: cmd,
  pieces: p,
  sourceText: p.to && "address" in p.to ? p.to.address : "",
  ...(st.ctx.wallet ? { wallet: st.ctx.wallet } : {}),
  at: st.now,
  misses,
});

/** Kind of a chip for these pieces: /borrow without an amount only shows information. */
const chipKind = (cmd: Cmd, p: Pieces): Chip["kind"] => (cmd === "borrow" && !p.amount ? "question" : "action");
const nameOf = (s: string) => (s === "USDC" ? "USDC" : (assetBySymbol(s)?.name ?? s));

type Ask = Extract<CommandResult, { kind: "ask" }>;

function askAsset(cmd: Cmd, p: Pieces, ctx: CommandContext): Ask {
  const list = suggestionsFor(ctx, DEFS[cmd].filter ?? "all");
  const chips = list.map((s) => commandChip(assetText(s.symbol), render(cmd, { ...p, asset: s.symbol }), chipKind(cmd, { ...p, asset: s.symbol })));
  const what = { buy: "buy", weekly: "buy regularly", cancel_plan: "stop buying", sell: "sell", send: "send", borrow: "borrow against", lock: "lock", unlock: "unlock", withdraw: "take out" } as Partial<Record<Cmd, string>>;
  let question = `Which asset do you want to ${what[cmd] ?? "use"}?`;
  if (cmd === "send" && p.to && !p.amount) question = "What do you want to send, and how much? For example 5 USDC, or 1$ of NVDA.";
  else if (cmd === "unlock" && !chips.length) question += " Nothing is locked right now.";
  else if (cmd === "sell" && !chips.length) question += " There is nothing in your vault to sell right now.";
  else if (!chips.length) question += " Type its ticker, like $NVDA.";
  return { kind: "ask", need: "asset", question, chips };
}

function askAmount(cmd: Cmd, p: Pieces, ctx: CommandContext): Ask {
  const { forms } = DEFS[cmd];
  const a = p.asset && p.asset !== "USDC" ? assetBySymbol(p.asset) : undefined;
  if (p.amount?.k === "num" && p.amount.unit === "bare" && a) {
    const v = p.amount.v;
    const as = (unit: "usd" | "tokens") => render(cmd, { ...p, amount: { k: "num", v, unit } });
    return { kind: "ask", need: "amount", question: `Is that ${v} dollars of ${a.name}, or ${v} ${tickerOf(a.symbol)} tokens? Type dollars or tokens.`, chips: [commandChip(`$${v}`, as("usd")), commandChip(`${v} ${tickerOf(a.symbol)}`, as("tokens"))] };
  }
  const what = a ? `How much ${a.name}` : cmd === "repay" ? "How much do you want to repay" : "How much USDC";
  const more = [forms.includes("tokens") && a ? "a number of tokens like 0.5 tokens" : "", forms.includes("percent") ? "a percent like 25%" : "", forms.includes("all") ? "all" : ""].filter(Boolean);
  const list = more.length > 1 ? `, ${more.slice(0, -1).join(", ")} or ${more[more.length - 1]}` : more.length ? ` or ${more[0]}` : "";
  const question = p.asset === "USDC" && cmd === "send" ? "How much USDC do you want to send? Type an amount like 5$." : `${what}${more.length ? "" : a || cmd === "repay" ? ", in dollars" : ""}? Type an amount like 20$${list}.`;
  const base = { ...p };
  delete base.amount;
  const chips = [5, 10, 20, 50].map((n) => commandChip(`$${n}`, render(cmd, { ...base, amount: { k: "num", v: String(n), unit: "usd" } }), chipKind(cmd, { ...p, amount: { k: "all" } })));
  if (forms.includes("all")) chips.push(commandChip("All", render(cmd, { ...base, amount: { k: "all" } })));
  void ctx;
  return { kind: "ask", need: "amount", question, chips };
}

const askRecipient = (cmd: Cmd, hint?: string): Ask => {
  const forms = cmd === "gift" ? "Type @name or a Stackday ID." : "Type a Stackday ID, @username or an address.";
  if (hint && !ORDINARY.has(hint) && /^[a-z0-9_]{3,20}$/.test(hint) && !symbolOf(hint))
    return { kind: "ask", need: "recipient", question: cmd === "gift" ? `Did you mean @${hint}? Type @${hint} or a Stackday ID.` : `Did you mean @${hint}? Type @${hint}, a Stackday ID or an address.`, chips: [] };
  return { kind: "ask", need: "recipient", question: `Who is it for? ${forms}`, chips: [] };
};

const askWeeks = (p: Pieces): Ask => ({
  kind: "ask",
  need: "weeks",
  question: `For how many weeks should it buy ${EVERY_TEXT[p.every ?? "weekly"]}? 4, 12, 26 or 52.`,
  chips: [4, 12, 26, 52].map((n) => commandChip(`${n} weeks`, render("weekly", { ...p, weeks: n }))),
});

/** An amount this command cannot use as it is (all of something for a send, tokens for a buy, ...). */
function amountProblem(cmd: Cmd, p: Pieces): string | null {
  const a = p.amount;
  if (!a) return null;
  const { forms } = DEFS[cmd];
  if (a.k === "num") {
    if (a.unit === "bare") return p.asset && p.asset !== "USDC" ? "" : null;
    return a.unit === "tokens" && !forms.includes("tokens") ? "That works in dollars only." : null;
  }
  if (a.k === "all" ? forms.includes("all") : forms.includes("percent")) return null;
  return cmd === "send" ? "A send needs an exact amount." : "That works with an exact amount only.";
}

/** The next question for these pieces, or null when nothing is missing. */
function nextQuestion(cmd: Cmd, p: Pieces, ctx: CommandContext, hint?: string): { ask: Ask; p: Pieces } | null {
  if (hint && !p.to && (cmd === "send" || cmd === "gift") && DEFS[cmd].needs.every((k) => k === "to" || p[k] !== undefined) && amountProblem(cmd, p) === null) return { ask: askRecipient(cmd, hint), p };
  for (const k of DEFS[cmd].needs) {
    if (k === "amount") {
      const problem = amountProblem(cmd, p);
      if (problem !== null) {
        const q = askAmount(cmd, p, ctx);
        const kept = { ...p };
        if (problem) delete kept.amount;
        return { ask: problem ? { ...q, question: `${problem} ${q.question}` } : q, p: kept };
      }
    }
    if (p[k] !== undefined) continue;
    if (k === "amount" && cmd === "borrow") continue; // /borrow $NVDA shows how much can be borrowed
    return { ask: k === "asset" ? askAsset(cmd, p, ctx) : k === "amount" ? askAmount(cmd, p, ctx) : k === "weeks" ? askWeeks(p) : askRecipient(cmd, hint), p };
  }
  return null;
}

// ---- Finishing ------------------------------------------------------------------------------------

const error = (message: string, chips?: Chip[]): CommandResult => ({ kind: "error", message, ...(chips ? { chips } : {}) });
const note = (message: string, chips?: Chip[]): CommandResult => ({ kind: "note", message, ...(chips ? { chips } : {}) });

/** Balances that are not here: still loading, or the read failed. Never zeros. */
const noBalances = (ctx: CommandContext): CommandResult => (ctx.failed ? error("Your balances could not be read right now. Try again in a moment.") : note("Still loading your balances..."));
const ready = (ctx: CommandContext): ctx is CommandContext & { info: InfoContext } => !ctx.failed && !ctx.loading && !!ctx.info;

const CAPPED: ReadonlySet<Cmd> = new Set(["buy", "weekly", "borrow", "gift", "earn"]);

/** Pieces to an intent, through parseAction (the same checks as the model's tool calls). */
function toIntent(cmd: Cmd, p: Pieces, ctx: CommandContext): CommandResult {
  const a = p.asset && p.asset !== "USDC" ? assetBySymbol(p.asset) : undefined;
  const amt = p.amount;
  const usdc = amt?.k === "num" && amt.unit === "usd" ? amt.v : undefined;
  if (usdc && (usdc.split(".")[1] ?? "").length > 6) return error("USDC has at most 6 decimals.");
  if (amt?.k === "num" && amt.unit === "tokens" && a && (amt.v.split(".")[1] ?? "").length > a.decimals) return error(`${a.name} has at most ${a.decimals} decimals.`);
  if (usdc && CAPPED.has(cmd) && Number(usdc) > CARD_CAP_USDC) return error(`One card can move at most ${CARD_CAP_USDC} test USDC. Try a smaller amount.`);
  if (cmd === "send") {
    const price = a && ready(ctx) ? ctx.info.positions.find((x) => x.asset.symbol === a.symbol)?.price : undefined;
    const value = amt?.k === "num" && amt.unit === "tokens" && a && price ? assetValue(parseAmount(amt.v, a.decimals), price, a.decimals) : 0n;
    if ((usdc && Number(usdc) > SEND_CAP_USDC) || value > SEND_CAP_UNITS) return error(`A send can move at most ${SEND_CAP_USDC} test USDC a card. Try a smaller amount.`);
  }
  const assetAmount = () => (amt!.k === "all" ? { amount: "100", unit: "percent" } : { amount: amt!.v, unit: amt!.k === "percent" ? "percent" : usdc ? "usdc" : "tokens" });
  let params: Record<string, unknown>;
  switch (cmd) {
    case "buy":
      params = { asset: p.asset, usdc };
      break;
    case "weekly":
      params = { asset: p.asset, usdc, every: p.every ?? "weekly", weeks: p.weeks };
      break;
    case "cancel_plan":
      params = { asset: p.asset };
      break;
    case "sell":
    case "withdraw":
    case "lock":
    case "unlock":
      params = { asset: p.asset, ...assetAmount() };
      break;
    case "send":
      params = { to: "address" in p.to! ? { kind: "typed_address" } : { kind: "id", id: p.to!.id }, asset: p.asset, ...assetAmount(), from: p.from ?? "auto" };
      break;
    case "earn":
      params = { usdc };
      break;
    case "stop_earning":
      params = { usdc: amt!.k === "all" ? "all" : usdc };
      break;
    case "borrow":
      params = { asset: p.asset, usdc, risk: p.risk ?? "mid" };
      break;
    case "repay":
      params = { asset: p.asset ?? "every_loan", usdc: amt!.k === "all" ? "0" : usdc, all: amt!.k === "all" };
      break;
    case "gift":
      if (p.asset && p.box) return error("A gift box holds one stock or a mix, not both. Use just one.");
      params = { recipient_id: "id" in p.to! ? p.to!.id : "", usdc, box: p.box ?? (p.asset ? "one_stock" : "my_mix"), ...(p.asset ? { asset: p.asset } : {}) };
      break;
    default:
      return error("Unknown command. Type /help to see the commands.", [HELP]);
  }
  const r = parseAction(cmd === "weekly" ? "recurring_buy" : cmd, params);
  if (!r.ok) return error(`I could not prepare that card. ${usageLine(cmd)}`, [HELP]);
  return { kind: "intent", intent: r.intent, text: render(cmd, p) };
}

/** Problems that can be seen before anything is asked: invest only, a bad address. */
function earlyProblem(cmd: Cmd, p: Pieces, ctx: CommandContext): string | null {
  const a = p.asset && p.asset !== "USDC" ? assetBySymbol(p.asset) : undefined;
  if (a && !a.borrowable && (cmd === "borrow" || cmd === "lock" || cmd === "unlock" || cmd === "repay")) {
    const what = cmd === "borrow" ? "borrow against it" : cmd === "lock" ? "lock it as collateral" : cmd === "unlock" ? "unlock it" : "repay a loan on it";
    return `${a.name} is invest only: it has no lending market, so you cannot ${what}.`;
  }
  if (p.to && "address" in p.to) {
    const r = typedAddress(p.to.address, [ctx.wallet, ctx.info?.me, ctx.info?.vault, ctx.info?.predictedVault]);
    if (!r.ok) return r.reason;
  }
  return null;
}

/** Pieces that parsed: ask for what is missing, show info, or build the intent. */
function finish(cmd: Cmd, p: Pieces, st: State, hint?: string): Interpreted {
  const { ctx } = st;
  if (cmd === "help") return { result: { kind: "info", view: helpView(COMMANDS) }, draft: null };
  if (cmd === "balance" || cmd === "positions") {
    if (!ready(ctx)) return { result: noBalances(ctx), draft: null };
    return { result: { kind: "info", view: cmd === "balance" ? balanceView(ctx.info) : positionsView(ctx.info) }, draft: null };
  }
  const problem = earlyProblem(cmd, p, ctx);
  if (problem) return { result: error(problem), draft: null };
  const q = nextQuestion(cmd, p, ctx, hint);
  if (q) return { result: q.ask, draft: draftOf(cmd, q.p, st) };
  if (cmd === "borrow" && !p.amount) {
    const draft = draftOf(cmd, p, st);
    if (p.risk) return { result: askAmount(cmd, p, ctx), draft };
    if (!ready(ctx)) return { result: noBalances(ctx), draft };
    return { result: { kind: "info", view: borrowMaxView(p.asset!, ctx.info)! }, draft };
  }
  return { result: toIntent(cmd, p, ctx), draft: null };
}

// ---- Interpreting ---------------------------------------------------------------------------------

const nonAscii = (s: string) => /[^\x20-\x7e\n]/.test(s);
const CANCEL = /^(?:cancel|stop|no|nope|abort|never ?mind|nvm|forget it|cancel (?:it|that|this)|stop it|quit|no thanks|no thank you)$/i;
const YES = /^(?:yes|yep|yeah|ok|okay|confirm|confirmed|i confirm|go ahead|do it|send it|yes please|sign|approve)$/i;

/** How a sentence that holds an order, but is not one, is answered when it must be answered in code. */
const EXPLAIN = "I did not prepare anything, because that does not read as one plain order. Type just the order, for example: send 5 USDC to @maria, with the address or ID in place of @maria.";
const dontKnow = (word: string) => `I did not understand "${word.replace(/0x[0-9a-f]{6,}/gi, "that address").slice(0, 24)}" there, so nothing was prepared.`;

/** A refusal when a message names more than one recipient, whatever else it says. */
function twoRecipients(s: string): string | null {
  const r = explicitRecipients(s);
  const addresses = new Set([...r.address, ...addressesIn(s).map((x) => x.toLowerCase())]);
  if (addresses.size > 1) return "Your message has more than one address. Use just the one you mean.";
  if (addresses.size && r.id.length) return "Use either an address or a Stackday ID or @username, not both.";
  return r.id.length > 1 ? "Your message names more than one person. Use just the one you mean." : null;
}

const holdsRecipient = (s: string) => /0x[0-9a-f]{40}/i.test(s) || /\bsd-[a-z0-9]{6,}/i.test(s);

/** One order in plain words, or null when it does not start like one. Errors are only for orders. */
function order(body: string, slash: boolean, st: State): (Interpreted & { cmd: Cmd; reading?: Reading }) | null {
  const low = body.toLowerCase();
  let v: ReturnType<typeof verbOf> = null;
  const named = slash ? cmdByName("/" + low.split(/\s/)[0]) : undefined;
  if (named && !(named === "send" && verbOf(body)?.cmd === "gift")) v = { cmd: named, weak: false, rest: body.slice(low.split(/\s/)[0].length).trim() };
  v ??= verbOf(body);
  if (!v) return null;
  let { cmd } = v;
  const { weak, rest } = v;
  if (cmd === "buy" && hasSchedule(rest)) cmd = "weekly";
  const fail = (message: string, chips?: Chip[]) => ({ cmd, result: error(message, chips), draft: null });
  if (INFO_CMDS.has(cmd)) return rest ? fail(`That command has extra words. ${usageLine(cmd)}`, [HELP]) : { cmd, ...finish(cmd, {}, st) };
  if (cmd === "send" || cmd === "gift") {
    const two = twoRecipients(body);
    if (two) return fail(two);
  }
  if (!orderLike(body)) return slash ? fail(`Type one plain order per message. ${usageLine(cmd)}`, [HELP]) : null;
  let reading: Reading;
  try {
    reading = read(cmd, rest);
  } catch (e) {
    if (e instanceof Bad) return weak && !slash ? null : fail(e.message);
    if (!(e instanceof Unknown)) throw e;
    if (!slash) return null;
    const bare = e.message.replace(/^\$/, "");
    if (e.message.startsWith("$") && /^[a-z]{1,12}$/i.test(bare)) return fail(`There is no $${bare.toUpperCase()} on Stackday.`);
    if (cmd === "send" && /^(?:me|us)$/i.test(bare)) return fail("A send goes to someone else. Type who it is for.");
    return fail(`${dontKnow(e.message)} ${usageLine(cmd)}`, [HELP]);
  }
  const { p, hint } = reading;
  // "pay off my loan" means all of it.
  if (cmd === "repay" && /^pay off\b/.test(low) && !p.amount) p.amount = { k: "all" };
  if (weak && !slash && DEFS[cmd].needs.some((k) => p[k] === undefined)) return null;
  // "send help": a loose word right after the verb is only a name when the rest is a whole order.
  if (hint && !slash && !p.to && !/\bto\b/i.test(rest) && (!p.amount || (cmd === "send" && !p.asset))) return null;
  // "send NVDA price" never gets here (unknown word); "send" alone asks.
  return { cmd, reading, ...finish(cmd, p, st, hint) };
}

/** The open question again, with the draft kept. */
function again(d: Draft, st: State, why?: string): Interpreted {
  const cmd = d.command as Cmd;
  const q = nextQuestion(cmd, d.pieces as Pieces, st.ctx)?.ask ?? askAmount(cmd, d.pieces as Pieces, st.ctx);
  const misses = d.misses + 1;
  const tail = misses > 1 ? " Or type cancel." : "";
  const draft = { ...d, misses };
  if (why) return { result: { kind: "error", message: `${why} ${q.question}${tail}`, chips: q.chips }, draft };
  return { result: { ...q, question: q.question + tail }, draft };
}

/** The message as an answer to the open question. Null when it is not one. */
function answer(d: Draft, s: string, st: State): Interpreted | null {
  const cmd = d.command as Cmd;
  const had = d.pieces as Pieces;
  const wrapped = s.replace(/^[`<("']+(?=\S+$)|[`>)"']+$/g, "").trim();
  const body = stripTail(wrapped);
  const person = /(?:^|\s)@\w/.test(s) || holdsRecipient(s);
  if (nonAscii(body)) return s.length <= 80 || person ? again(d, st, "Plain letters and numbers only, please.") : null;
  const two = twoRecipients(body);
  if (two) return again(d, st, two);
  if (!orderLike(body)) return person ? again(d, st) : null;
  let r: Reading;
  try {
    r = read(cmd, body, { had, answer: true });
  } catch (e) {
    if (e instanceof Bad) return again(d, st, e.message);
    if (!(e instanceof Unknown)) throw e;
    const words = wordsOf(body);
    const missing = nextQuestion(cmd, had, st.ctx)?.ask.need ?? "amount";
    if (missing === "asset" && words.length === 1 && /^\$?[a-z]{2,8}$/i.test(words[0]) && (words[0].startsWith("$") || words[0] === words[0].toUpperCase())) return again(d, st, `There is no ${words[0].toUpperCase()} on Stackday.`);
    if (person) return again(d, st, dontKnow(e.message));
    const word = /^(?:to |its |it's )?([a-z0-9_]{3,20})$/i.exec(body)?.[1].toLowerCase();
    if (missing === "recipient" && word && !ORDINARY.has(word)) {
      const q = askRecipient(cmd, word);
      return { result: q, draft: { ...d, misses: d.misses + 1 } };
    }
    if (word && words.length <= 2) return /^(?:what|why|how|who|when|hello|hi|hey|thanks)$/.test(word) ? null : again(d, st);
    return null;
  }
  if (!r.found.length) return r.hint ? { result: askRecipient(cmd, r.hint), draft: { ...d, misses: d.misses + 1 } } : again(d, st);
  const out = finish(cmd, r.p, st, r.hint);
  // A refused answer never loses what was already there.
  if (out.result?.kind === "error") return again(d, st, out.result.message);
  return out;
}

/** "$NVDA" alone: that asset. */
function ticker(s: string, ctx: CommandContext): CommandResult | undefined {
  if (!/^\$[^\s\d.,$]\S*$/.test(s)) return undefined;
  const bare = bareWord(s.slice(1));
  if (nonAscii(bare)) return error("Tickers use plain letters A to Z, like $NVDA.");
  if (!/^[A-Za-z]{1,12}$/.test(bare)) return undefined;
  if (bare.toUpperCase() === "USDC") return error("USDC is cash, not an asset. Type /balance to see your USDC.");
  const symbol = symbolOf(bare);
  if (!symbol) return error(`There is no $${bare.toUpperCase()} on Stackday. Type /help to see the commands.`, [HELP]);
  return ready(ctx) ? { kind: "info", view: tickerView(symbol, ctx.info)! } : noBalances(ctx);
}

function slashMessage(s: string, d: Draft | null, st: State): Interpreted {
  const body = stripTail(s.replace(/^[/\s]+/, ""));
  if (!body) return { result: { kind: "info", view: helpView(COMMANDS) }, draft: d };
  if (nonAscii(body)) return { result: error("Commands use plain letters and numbers only. Type it again without special characters."), draft: d };
  if (CANCEL.test(body)) return cancel(d, st.ctx);
  if (YES.test(body)) return yes(d, st)!;
  const r = order(body.replace(/\?+$/, (q) => (INFO_CMDS.has(cmdByName("/" + body.split(/\s/)[0].replace(/\?+$/, "")) ?? "buy") ? "" : q)), true, st);
  if (!r) return { result: error("Unknown command. Type /help to see the commands.", [HELP]), draft: d };
  // Info keeps the open question; any other command replaces it.
  return { result: r.result, draft: INFO_CMDS.has(r.cmd) ? d : r.draft };
}

const cancel = (d: Draft | null, ctx: CommandContext): Interpreted => ({
  result: note(d ? "Cancelled. Nothing was sent." : ctx.cardOpen ? "Use the Cancel button on the card. Nothing is sent unless you confirm it in your wallet." : "There is nothing to cancel. Nothing was sent."),
  draft: null,
});

function yes(d: Draft | null, st: State): Interpreted | null {
  if (d) return again(d, st);
  return { result: note(st.ctx.cardOpen ? "Use the Confirm button on the card. I cannot confirm it for you." : "There is no card to confirm right now."), draft: null };
}

const knownDraft = (d: Draft | null, st: State): Draft | null =>
  d && st.now - d.at <= DRAFT_TTL_MS && (d.wallet ?? "").toLowerCase() === (st.ctx.wallet ?? "").toLowerCase() && CMDS.includes(d.command as Cmd) ? d : null;

function run(s: string, d: Draft | null, st: State): Interpreted {
  const led = stripLead(s);
  if (s.startsWith("/")) return slashMessage(s, d, st);
  if (led.startsWith("/")) return slashMessage(led, d, st);
  const plain = stripTail(s);
  if (CANCEL.test(plain) && (d || st.ctx.cardOpen || !/^(?:no|nope|no thanks|no thank you)$/i.test(plain))) return cancel(d, st.ctx);
  if (d && d.command === "weekly" && /^cancel (?:the|my) (?:plan|buy)$/i.test(plain)) return cancel(d, st.ctx);
  if (YES.test(plain)) {
    if (d || st.ctx.cardOpen || /confirm|^sign$|^approve$/i.test(plain)) return yes(d, st)!;
    return { result: null, draft: d };
  }
  const body = stripTail(led);
  const t = ticker(plain, st.ctx);
  if (t !== undefined && !(d && DEFS[d.command as Cmd].needs.includes("asset") && !(d.pieces as Pieces).asset)) return { result: t, draft: d };

  // A fresh order replaces the open question, except a recipient given for the open send ("send it to @maria").
  const quoted = /["`]|(^|\s)'|(^|\n)\s*>/.test(s);
  const fresh = quoted || nonAscii(body) ? null : order(body, false, st);
  if (fresh) {
    if (INFO_CMDS.has(fresh.cmd)) return { result: fresh.result, draft: d };
    const only = fresh.reading?.found ?? [];
    if (d && d.command === fresh.cmd && only.length === 1 && only[0] === "to" && !(d.pieces as Pieces).to) {
      const a = answer(d, s, st);
      if (a) return a;
    }
    return { result: fresh.result, draft: fresh.draft };
  }
  if (d) {
    const a = answer(d, s, st);
    if (a) return a;
    return { result: null, draft: d };
  }
  if (nonAscii(body) && /^(?:send|gift|transfer)\b/i.test(body)) return { result: error("Plain letters and numbers only, please. Nothing was prepared."), draft: null };

  // An address, ID or @name on its own, with no open question.
  if (!quoted && !nonAscii(body) && orderLike(s) && !twoRecipients(body) && (explicitRecipients(body).address.length || explicitRecipients(body).id.length)) {
    try {
      const { p, found } = read("send", body, { answer: true });
      if (found.length === 1 && p.to) return finish("send", p, st);
      if (p.to && p.asset && p.amount && !verbOf(body)) return { result: error('Start with the word "send" if you want to send it, for example: send 5 USDC to @maria. Nothing was prepared.'), draft: null };
    } catch (e) {
      if (e instanceof Bad) return { result: error(e.message), draft: null };
      if (!(e instanceof Unknown)) throw e;
    }
  }
  return { result: null, draft: null };
}

/**
 * The one entry point for a typed message. Returns what to show and the draft to keep (store it as is).
 * A null result is not an action: the message may go to the AI.
 */
export function interpret(text: string, draft: Draft | null, ctx: CommandContext): Interpreted {
  const st: State = { ctx, now: ctx.now ?? Date.now() };
  const d = knownDraft(draft, st);
  const s = cleanText(text);
  if (!s) return { result: null, draft: d };
  const out = run(s, d, st);
  if (out.result === null && holdsRecipient(s) && (ACTION_WORD.test(s) || s.startsWith("/"))) {
    const two = twoRecipients(s);
    let message = two ?? EXPLAIN;
    if (!two && orderLike(s)) {
      const v = verbOf(stripTail(stripLead(s)));
      try {
        if (v) read(v.cmd, v.rest);
      } catch (e) {
        message = e instanceof Unknown ? `${dontKnow(e.message)} ${usageLine(v!.cmd)}` : e instanceof Bad ? e.message : EXPLAIN;
      }
    }
    return { result: error(message), draft: out.draft };
  }
  return out;
}

// ---- Suggestions ----------------------------------------------------------------------------------

type Entry = { asset: Asset; units: bigint; value: bigint; vault: bigint; locked: bigint };

function usdcSuggestion(): AssetSuggestion {
  // held "" (not null): USDC is cash, so the menu shows no label for it, and never "Invest only".
  return { symbol: "USDC", ticker: "USDC", name: "USDC", held: "", borrowable: false, icon: "$" };
}

function rank(query: string, entries: Entry[], filter: Filter): AssetSuggestion[] {
  const q = query.trim().replace(/^\$/, "").toLowerCase();
  if (nonAscii(q)) return [];
  const aliasHits = Object.entries(TICKER_ALIASES)
    .filter(([k]) => q && k.toLowerCase().startsWith(q))
    .map(([, v]) => v);
  const matches = (a: Asset) =>
    !q || tickerOf(a.symbol).toLowerCase().startsWith(q) || (q.length > 1 && a.symbol.toLowerCase().startsWith(q)) || (q.length > 1 ? a.name.toLowerCase().includes(q) : a.name.toLowerCase().split(/[^a-z0-9]+/).some((w) => w.startsWith(q))) || aliasHits.includes(a.symbol);
  const group = (e: Entry) => (e.units > 0n ? 0 : e.asset.borrowable ? 1 : 2);
  const list = entries
    .filter((e) => matches(e.asset))
    .filter((e) => (filter === "borrowable" ? e.asset.borrowable : filter === "held" ? e.units > 0n : filter === "vault" || filter === "withdraw" ? e.vault > 0n : filter === "locked" ? e.locked > 0n : true))
    .sort((x, y) => group(x) - group(y) || (group(x) === 0 && x.value !== y.value ? (y.value > x.value ? 1 : -1) : 0) || tickerOf(x.asset.symbol).toLowerCase().localeCompare(tickerOf(y.asset.symbol).toLowerCase()))
    .map((e) => ({
      symbol: e.asset.symbol,
      ticker: tickerOf(e.asset.symbol),
      name: e.asset.name,
      held: e.units > 0n ? `${fmtAsset(e.units, e.asset.decimals)} held` : null,
      borrowable: e.asset.borrowable,
      icon: e.asset.icon,
    }));
  const out = (filter === "send" || filter === "withdraw") && (!q || "usdc".startsWith(q)) ? [usdcSuggestion(), ...list] : list;
  return out.slice(0, 4);
}

const entryOf = (p: PositionLike): Entry => {
  const units = p.idle + p.collateral + p.wallet;
  return { asset: p.asset, units, value: p.price ? (units * p.price) / 10n ** BigInt(p.asset.decimals + 2) : 0n, vault: p.idle + p.collateral, locked: p.collateral };
};

/**
 * Up to 4 assets for the menu after "$" or a command: ticker prefix or name match ("btc", "gold" and
 * "eth" match by alias or name), held first (largest value first), then borrowable, then invest only,
 * alphabetical within. Filters
 * (assetFilterFor picks one): borrowable (/borrow, /lock), vault (/sell), locked (/unlock), withdraw (vault
 * plus USDC), send (adds USDC), held (anything the person has).
 */
export function suggestAssets(query: string, ctx: { positions: PositionLike[]; filter?: Filter }): AssetSuggestion[] {
  return rank(query, ctx.positions.map(entryOf), ctx.filter ?? "all");
}

/** Suggestions from the command context: real balances when `info` is there, else the held list. */
function suggestionsFor(ctx: CommandContext, filter: Filter): AssetSuggestion[] {
  if (ctx.failed) return rank("", [], filter);
  if (ctx.info) return suggestAssets("", { positions: ctx.info.positions, filter });
  const order = ctx.held.filter((s) => assetBySymbol(s));
  const entries = ASSETS.map((asset) => ({ asset, units: order.includes(asset.symbol) ? 1n : 0n, value: BigInt(order.length - order.indexOf(asset.symbol)), vault: order.includes(asset.symbol) ? 1n : 0n, locked: 0n }));
  return rank("", entries, filter).map((s) => ({ ...s, held: null }));
}
