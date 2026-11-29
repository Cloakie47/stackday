import { ASSETS, type Asset } from "../contracts.ts";
import { assetValue, fmtAsset, parseAmount } from "../format.ts";
import { assetBySymbol, type PositionLike } from "./buildCalls.ts";
import { commandChip, type Chip } from "./chips.ts";
import { codesOf, DOLLARS_ONLY, readShape, stripLead, stripTail, tokenize, unknownWord, verbOf, type Amount, type Cmd, type PieceName, type Pieces, type Read, type Recipient } from "./grammar.ts";
import { borrowMaxView, helpView, tickerView, balanceView, positionsView, type InfoContext } from "./info.ts";
import { CARD_CAP_USDC, parseAction, SEND_CAP_UNITS, SEND_CAP_USDC, type Intent } from "./intent.ts";
import { addressesIn, bareWord, cleanText, explicitRecipients, typedAddress } from "./recipient.ts";
import { symbolOfTicker as symbolOf, TICKER_ALIASES, tickerOf as tickerOfSymbol } from "./tickers.ts";

/**
 * Every chat message goes through interpret() once, before anything else (docs/features/CHAT-AND-GIFTS.md).
 * It understands the slash commands and the same orders in plain words, in any order, and answers in
 * code: a card intent, an info view, one question, a note or an error. Null means "not an action": only
 * then may the message go to the model.
 *
 * - The words are read by grammar.ts: an exact table of shapes, every word accounted for, nothing guessed.
 *   Anything that is not one of them is no order, and drops the one that was being asked about.
 * - A message that starts with "/" is never null, and neither is one that holds an address or a Stackday
 *   ID together with an action word.
 * - Every action becomes an intent through parseAction() (intent.ts: strict schemas, caps, the asset allowlist). The person still checks and signs the card.
 * - No intent carries an address: a typed 0x address becomes to {kind:"typed_address"}, and the browser
 *   reads it from the result's `text`, which holds exactly the address the person typed and no other.
 * - A missing piece is asked for, one question at a time. The Draft keeps what is known; the caller
 *   stores it as is and passes it back with the next message.
 */

export type { PositionLike };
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
  repay: { names: ["/repay"], usage: "/repay $TICKER|every loan amount|all", description: "Repay a loan, or every loan.", example: "/repay $NVDA all", needs: ["amount", "asset"], forms: ["usdc", "all"] },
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
  gift: { names: ["/gift"], usage: "/gift SD-ID|@username amount $TICKER|my mix|surprise|research pick", description: "Send a gift box: one stock, your own mix, a surprise mix or a research pick.", example: "/gift @maria 10$ $AAPL", needs: ["to", "amount", "asset"], forms: ["usdc"], filter: "all" },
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
const assetText = (s: string) => (s === "USDC" ? "USDC" : s === "every_loan" ? "every loan" : `$${tickerOf(s)}`);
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

/** The order so far in one line, with "?" for what is missing: "Send 1$ of SPCX to ?". Every question starts with it. */
function soFar(cmd: Cmd, p: Pieces): string {
  const amount = p.amount ? amountText(p.amount) : "?";
  const asset = !p.asset ? "?" : p.asset === "USDC" || p.asset === "every_loan" ? assetText(p.asset) : tickerOf(p.asset);
  const what = p.asset === "USDC" && p.amount?.k === "num" ? `${p.amount.v} USDC` : `${amount} of ${asset}`;
  const to = !p.to ? "?" : "address" in p.to ? `${p.to.address.slice(0, 6)}...${p.to.address.slice(-4)}` : recipientText(p.to);
  const line = (() => {
    switch (cmd) {
      case "send":
        return `Send ${what} to ${to}${p.from ? ` from your ${p.from}` : ""}`;
      case "gift":
        return `Gift ${amount} of ${p.box ? BOX_TEXT[p.box] : asset} to ${to}`;
      case "weekly":
        return `Buy ${what} ${EVERY_TEXT[p.every ?? "weekly"]} for ${p.weeks ?? "?"} weeks`;
      case "cancel_plan":
        return `Stop the recurring buy of ${asset}`;
      case "earn":
        return `Earn interest on ${amount}`;
      case "stop_earning":
        return `Stop earning on ${amount}`;
      case "borrow":
        return `Borrow ${amount} against ${asset}${p.risk ? ` at ${p.risk} risk` : ""}`;
      default:
        return `${cmd[0].toUpperCase()}${cmd.slice(1)} ${what}`;
    }
  })();
  return line.endsWith("?") ? line : `${line}.`;
}

// ---- Asking ---------------------------------------------------------------------------------------

/** Where an interpretation stands: its result and the draft to keep. */
type State = { ctx: CommandContext; now: number };

const draftOf = (cmd: Cmd, p: Pieces, st: State): Draft => ({
  command: cmd,
  pieces: p,
  sourceText: p.to && "address" in p.to ? p.to.address : "",
  ...(st.ctx.wallet ? { wallet: st.ctx.wallet } : {}),
  at: st.now,
  misses: 0,
});

/** Kind of a chip for these pieces: /borrow without an amount only shows information. */
const chipKind = (cmd: Cmd, p: Pieces): Chip["kind"] => (cmd === "borrow" && !p.amount ? "question" : "action");

type Ask = Extract<CommandResult, { kind: "ask" }>;
const askWith = (need: Need, cmd: Cmd, p: Pieces, question: string, chips: Chip[]): Ask => ({ kind: "ask", need, question: `${soFar(cmd, p)} ${question}`, chips });

function askAsset(cmd: Cmd, p: Pieces, ctx: CommandContext): Ask {
  const with_ = (asset: string) => commandChip(assetText(asset), render(cmd, { ...p, asset }), chipKind(cmd, { ...p, asset }));
  if (cmd === "gift") {
    const boxes = (["my_mix", "surprise", "research_pick"] as const).map((box) => commandChip(BOX_TEXT[box], render(cmd, { ...p, box })));
    return askWith("asset", cmd, p, "What should the box hold? Type an asset like $AAPL, my mix, surprise or research pick.", boxes);
  }
  if (cmd === "repay") {
    const loans = !ready(ctx) ? [] : ctx.info.positions.filter((x) => x.debt > 0n).slice(0, 4);
    return askWith("asset", cmd, p, "Which loan? Type its asset, like $NVDA, or every loan.", [...loans.map((x) => with_(x.asset.symbol)), commandChip("Every loan", render(cmd, { ...p, asset: "every_loan" }))]);
  }
  const chips = suggestionsFor(ctx, DEFS[cmd].filter ?? "all").map((s) => with_(s.symbol));
  const what = { buy: "buy", weekly: "buy regularly", cancel_plan: "stop buying", sell: "sell", send: "send", borrow: "borrow against", lock: "lock", unlock: "unlock", withdraw: "take out" } as Partial<Record<Cmd, string>>;
  let question = `Which asset do you want to ${what[cmd] ?? "use"}?`;
  if (cmd === "send" && p.to && !p.amount) question = "What do you want to send, and how much? For example 5 USDC, or 1$ of NVDA.";
  else if (cmd === "unlock" && !chips.length && ready(ctx)) question += " Nothing is locked right now.";
  else if (cmd === "sell" && !chips.length && ready(ctx)) question += " There is nothing in your vault to sell right now.";
  else if (!chips.length) question += " Type its ticker, like $NVDA.";
  return askWith("asset", cmd, p, question, chips);
}

function askAmount(cmd: Cmd, p: Pieces, ctx: CommandContext): Ask {
  const { forms } = DEFS[cmd];
  const a = p.asset && p.asset !== "USDC" ? assetBySymbol(p.asset) : undefined;
  if (p.amount?.k === "num" && p.amount.unit === "bare" && a) {
    const v = p.amount.v;
    const chips = (["usd", "tokens"] as const)
      .map((unit) => ({ unit, p: { ...p, amount: { k: "num" as const, v, unit } } }))
      .filter((x) => !earlyProblem(cmd, x.p, ctx))
      .map((x) => commandChip(x.unit === "usd" ? `$${v}` : `${v} ${tickerOf(a.symbol)}`, render(cmd, x.p)));
    return askWith("amount", cmd, p, `Is that ${v} dollars of ${a.name}, or ${v} ${tickerOf(a.symbol)} tokens? Type dollars or tokens.`, chips);
  }
  const what = a ? `How much ${a.name}` : cmd === "repay" ? "How much do you want to repay" : "How much USDC";
  const more = [forms.includes("tokens") && a ? "a number of tokens like 0.5 tokens" : "", forms.includes("percent") ? "a percent like 25%" : "", forms.includes("all") ? "all" : ""].filter(Boolean);
  const list = more.length > 1 ? `, ${more.slice(0, -1).join(", ")} or ${more[more.length - 1]}` : more.length ? ` or ${more[0]}` : "";
  const question = p.asset === "USDC" && cmd === "send" ? "How much USDC do you want to send? Type an amount like 5$." : `${what}${more.length ? "" : a || cmd === "repay" ? ", in dollars" : ""}? Type an amount like 20$${list}.`;
  const base = { ...p };
  delete base.amount;
  const chips = [5, 10, 20, 50].map((n) => commandChip(`$${n}`, render(cmd, { ...base, amount: { k: "num", v: String(n), unit: "usd" } }), chipKind(cmd, { ...p, amount: { k: "all" } })));
  if (forms.includes("all")) chips.push(commandChip("All", render(cmd, { ...base, amount: { k: "all" } })));
  return askWith("amount", cmd, p, question, chips);
}

const askRecipient = (cmd: Cmd, p: Pieces): Ask => askWith("recipient", cmd, p, `Who is it for? ${cmd === "gift" ? "Type @name or a Stackday ID." : "Type a Stackday ID, @username or an address."}`, []);

const askWeeks = (p: Pieces): Ask =>
  askWith("weeks", "weekly", p, "For how many weeks? 4, 12, 26 or 52.", [4, 12, 26, 52].map((n) => commandChip(`${n} weeks`, render("weekly", { ...p, weeks: n }))));

/** An amount this command cannot use as it is (all of something for a send, tokens for a buy, ...). "" asks for the unit. */
function amountProblem(cmd: Cmd, p: Pieces): string | null {
  const a = p.amount;
  if (!a) return null;
  const { forms } = DEFS[cmd];
  if (a.k === "num") {
    if (a.unit === "bare") return !p.asset || p.asset === "USDC" ? null : forms.includes("tokens") ? "" : "That works in dollars only.";
    return a.unit === "tokens" && !forms.includes("tokens") ? "That works in dollars only." : null;
  }
  if (a.k === "all" ? forms.includes("all") : forms.includes("percent")) return null;
  return cmd === "send" ? "A send needs an exact amount." : "That works with an exact amount only.";
}

/** True when a piece this command needs is there. */
const filled = (cmd: Cmd, p: Pieces, k: PieceName): boolean => p[k] !== undefined || (k === "asset" && ((cmd === "gift" && p.box !== undefined) || (cmd === "repay" && p.amount?.k === "all")));

/** The next question for these pieces, or null when nothing is missing. */
function nextQuestion(cmd: Cmd, p: Pieces, ctx: CommandContext): { ask: Ask; p: Pieces } | null {
  for (const k of DEFS[cmd].needs) {
    if (k === "amount") {
      const problem = amountProblem(cmd, p);
      if (problem !== null) {
        const kept = { ...p };
        if (problem) delete kept.amount;
        const q = askAmount(cmd, kept, ctx);
        return { ask: problem ? { ...q, question: `${problem} ${q.question}` } : q, p: kept };
      }
    }
    if (filled(cmd, p, k)) continue;
    if (k === "amount" && cmd === "borrow") continue; // /borrow $NVDA shows how much can be borrowed
    return { ask: k === "asset" ? askAsset(cmd, p, ctx) : k === "amount" ? askAmount(cmd, p, ctx) : k === "weeks" ? askWeeks(p) : askRecipient(cmd, p), p };
  }
  return null;
}

// ---- Finishing ------------------------------------------------------------------------------------

const error = (message: string, chips?: Chip[]): CommandResult => ({ kind: "error", message, ...(chips ? { chips } : {}) });
const note = (message: string, chips?: Chip[]): CommandResult => ({ kind: "note", message, ...(chips ? { chips } : {}) });

/** What a question that needs balances gets while they load: the dock keeps the message and asks again. */
export const STILL_LOADING = "Still loading your balances...";
/** Balances that are not here: still loading, or the read failed. Never zeros. */
const noBalances = (ctx: CommandContext): CommandResult => (ctx.failed ? error("Your balances could not be read right now. Try again in a moment.") : note(STILL_LOADING));
const ready = (ctx: CommandContext): ctx is CommandContext & { info: InfoContext } => !ctx.failed && !ctx.loading && !!ctx.info;

const CAPPED: ReadonlySet<Cmd> = new Set(["buy", "weekly", "borrow", "gift", "earn"]);

/** Pieces to an intent, through parseAction (strict schemas, caps and the asset allowlist). */
function toIntent(cmd: Cmd, p: Pieces): CommandResult {
  const amt = p.amount;
  const usdc = amt?.k === "num" && amt.unit === "usd" ? amt.v : undefined;
  if (amt?.k === "num" && amt.unit === "bare") return error(`I could not prepare that card. ${usageLine(cmd)}`, [HELP]);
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
      params = { recipient_id: "id" in p.to! ? p.to!.id : "", usdc, box: p.box ?? "one_stock", ...(p.asset ? { asset: p.asset } : {}) };
      break;
    default:
      return error("Unknown command. Type /help to see the commands.", [HELP]);
  }
  const r = parseAction(cmd === "weekly" ? "recurring_buy" : cmd, params);
  if (!r.ok) return error(`I could not prepare that card. ${usageLine(cmd)}`, [HELP]);
  return { kind: "intent", intent: r.intent, text: render(cmd, p) };
}

/** Problems that can be seen before anything is asked: too much for one card, invest only, a bad address. */
function earlyProblem(cmd: Cmd, p: Pieces, ctx: CommandContext): string | null {
  const a = p.asset && p.asset !== "USDC" ? assetBySymbol(p.asset) : undefined;
  if (a && !a.borrowable && (cmd === "borrow" || cmd === "lock" || cmd === "unlock" || cmd === "repay")) {
    const what = cmd === "borrow" ? "borrow against it" : cmd === "lock" ? "lock it as collateral" : cmd === "unlock" ? "unlock it" : "repay a loan on it";
    return `${a.name} is invest only: it has no lending market, so you cannot ${what}.`;
  }
  const amt = p.amount;
  const usdc = amt?.k === "num" && amt.unit === "usd" ? amt.v : undefined;
  if (amt?.k === "num" && amt.unit === "tokens" && a && (amt.v.split(".")[1] ?? "").length > a.decimals) return `${a.name} has at most ${a.decimals} decimals.`;
  if (usdc && (usdc.split(".")[1] ?? "").length > 6) return "USDC has at most 6 decimals.";
  if (usdc && CAPPED.has(cmd) && Number(usdc) > CARD_CAP_USDC) return `One card can move at most ${CARD_CAP_USDC} test USDC. Try a smaller amount.`;
  if (cmd === "send") {
    // Until the balances are loaded, the asset's fixed test price stands in: buildPlan checks the cap again.
    const price = !a ? undefined : ready(ctx) ? ctx.info.positions.find((x) => x.asset.symbol === a.symbol)?.price : a.startPrice;
    const value = amt?.k === "num" && amt.unit === "tokens" && a && price ? assetValue(parseAmount(amt.v, a.decimals), price, a.decimals) : 0n;
    if ((usdc && Number(usdc) > SEND_CAP_USDC) || value > SEND_CAP_UNITS) return `A send can move at most ${SEND_CAP_USDC} test USDC a card. Try a smaller amount.`;
  }
  if (p.to && "address" in p.to) {
    if (cmd === "gift") return "Gift boxes go to a Stackday ID or @username, not an address.";
    const r = typedAddress(p.to.address, [ctx.wallet, ctx.info?.me, ctx.info?.vault, ctx.info?.predictedVault]);
    if (!r.ok) return r.reason;
  }
  return null;
}

function infoResult(cmd: "balance" | "positions" | "help", ctx: CommandContext): CommandResult {
  if (cmd === "help") return { kind: "info", view: helpView(COMMANDS) };
  if (!ready(ctx)) return noBalances(ctx);
  return { kind: "info", view: cmd === "balance" ? balanceView(ctx.info) : positionsView(ctx.info) };
}

/** Pieces that parsed: ask for what is missing, show info, or build the intent. */
function finish(cmd: Cmd, p: Pieces, st: State): Interpreted {
  const { ctx } = st;
  const problem = earlyProblem(cmd, p, ctx);
  if (problem) return { result: error(problem), draft: null };
  const q = nextQuestion(cmd, p, ctx);
  if (q) return { result: q.ask, draft: draftOf(cmd, q.p, st) };
  if (cmd === "borrow" && !p.amount) {
    const draft = draftOf(cmd, p, st);
    if (p.risk) return { result: askAmount(cmd, p, ctx), draft };
    if (!ready(ctx)) return { result: noBalances(ctx), draft };
    return { result: { kind: "info", view: borrowMaxView(p.asset!, ctx.info)! }, draft };
  }
  return { result: toIntent(cmd, p), draft: null };
}

// ---- Interpreting ---------------------------------------------------------------------------------

const nonAscii = (s: string) => /[^\x20-\x7e\n]/.test(s);
/** An order or an answer is short. Longer text is pasted from somewhere. */
const MAX_ORDER = 300;
const CANCEL = /^(?:cancel|stop|no|nope|abort|never ?mind|nvm|forget it|cancel (?:it|that|this)|stop it|quit|no thanks|no thank you)$/i;
const YES = /^(?:yes|yep|yeah|ok|okay|confirm|confirmed|i confirm|go ahead|do it|send it|yes please|sign|approve)$/i;
/** A slash, or a sign that looks like one, after signs that are not words: such a message never reaches the AI. */
const ODD_SLASH = /^(?:[^\p{L}\p{N}\s"'`@$<(>]|[ㅤᅟᅠﾠ\s]){0,20}[/／∕⁄⧸╱⟋]/u;
/** Words that make a message with an address or an ID an order, or talk about one. */
const ACTION_WORD =
  /\b(?:send|sent|transfer|transferred|pay|paid|give|gave|wire|move|moved|put|take|took|get|got|make|collect|charge|request|reach|go|goes|went|refund|reverse|undo|approve|buy|bought|purchase|invest|sell|sold|gift|withdraw|borrow|repay|lend|earn|lock|unlock|swap)(?:ing|s)?\b|\$|\busdc?\b|\bmoney\b/i;

export const DROPPED = "I dropped that order. Nothing was prepared. Start again when ready.";
const drop = (): Interpreted => ({ result: note(DROPPED), draft: null });

/** How a sentence that holds an order, but is not one, is answered when it must be answered in code. */
const EXPLAIN = "I did not prepare anything, because that does not read as one plain order. Type just the order, for example: send 5 USDC to @maria, with the address or ID in place of @maria.";
const dontKnow = (word: string | undefined) => (word ? `I did not understand "${word.replace(/0x[0-9a-f]{6,}/gi, "that address").slice(0, 24)}" there, so nothing was prepared.` : "I did not understand that order, so nothing was prepared.");

/** A refusal when a message names more than one recipient, whatever else it says. */
function twoRecipients(s: string): string | null {
  const r = explicitRecipients(s);
  const addresses = new Set([...r.address, ...addressesIn(s).map((x) => x.toLowerCase())]);
  if (addresses.size > 1) return "Your message has more than one address. Use just the one you mean.";
  if (addresses.size && r.id.length) return "Use either an address or a Stackday ID or @username, not both.";
  return r.id.length > 1 ? "Your message names more than one person. Use just the one you mean." : null;
}

const holdsRecipient = (s: string) => /0x[0-9a-f]{40}/i.test(s) || /\bsd-[a-z0-9]{6,}/i.test(s);

/** Text that is never an order: quoted, asked, too long, or with other letters than A to Z. */
const notPlain = (s: string) => s.length > MAX_ORDER || nonAscii(s) || /[?"`;]|(^|\s)'|'(\s|$)|(^|\n)\s*>/.test(s);

/** Exact phrases of the app's own chips that only open a question. */
const PHRASES: Record<string, [Cmd, Pieces]> = {
  "set up a weekly buy": ["weekly", {}],
  "repay my loan": ["repay", {}],
  "borrow against my holdings": ["borrow", {}],
  "earn interest on my idle usdc": ["earn", {}],
  "send usdc to a stackday id": ["send", { asset: "USDC" }],
};

/** Ordinary words that are never offered as "Did you mean @word?". */
const ORDINARY = new Set("him her them me you someone everyone anyone everybody somebody whoever wallet vault savings friend charity mom dad mum family home work bank nobody myself the that this who buy sell send".split(" "));

type Order = { cmd: Cmd; out: Interpreted; p: Pieces };

/** A message that is, word for word, one order of the table. Null when it is not. */
function wholeOrder(body: string, st: State, open: boolean): Order | null {
  if (notPlain(body)) return null;
  const phrase = PHRASES[body.toLowerCase()];
  if (phrase) return { cmd: phrase[0], p: phrase[1], out: finish(phrase[0], phrase[1], st) };
  let v = verbOf(body);
  // "cancel my NVDA plan"
  const plan = !v && /^cancel\s+((?:my\s+|the\s+)?\S.*\splan)$/i.exec(body);
  if (plan && !open) v = { cmd: "cancel_plan", verb: "cancel-plan", rest: plan[1] };
  // With a question open, "cancel ..." and "stop ..." speak about that order.
  if (!v || (open && /^(?:cancel|stop)\b/i.test(body))) return null;
  let { cmd } = v;
  let t = tokenize(cmd, v.rest);
  let r: Read | null = null;
  if (cmd === "buy" && t.some((x) => x.code === "E")) {
    cmd = "weekly";
    t = tokenize(cmd, v.rest);
  }
  r = readShape(cmd, t);
  if (!r) return null;
  const p = r.p;
  // "pay" needs to say who, so "pay 10$" and "pay" are nothing.
  if (v.verb === "pay" && (!r.found.includes("to") || !r.found.some((k) => k === "amount" || k === "asset"))) return null;
  if (r.malformed) return { cmd, p, out: { result: error(`${r.malformed.message} Nothing was prepared.`), draft: null } };
  // "sell all" does not say of what: "all" only counts right next to what it is about.
  if (p.amount?.k === "all" && !p.asset && cmd !== "repay" && cmd !== "stop_earning") delete p.amount;
  return { cmd, p, out: finish(cmd, p, st) };
}

/** Why a message that starts like an order is none, in code. Null when there is nothing useful to say. */
function explain(body: string): string | null {
  const two = twoRecipients(body);
  if (two) return two;
  if (notPlain(body)) return nonAscii(body) && /^(?:send|gift|transfer|pay|buy|sell)\b/i.test(body) ? "Plain letters and numbers only, please. Nothing was prepared." : null;
  const v = verbOf(body);
  if (!v) return null;
  const t = tokenize(v.cmd, v.rest);
  const bad = t.find((x) => x.bad)?.bad;
  if (bad) return `${bad.message} Nothing was prepared.`;
  const usage = usageLine(v.cmd);
  if (v.verb === "pay" && !t.some((x) => x.code === "R")) return null;
  if (v.cmd === "send" || v.cmd === "gift") {
    const i = t.findIndex((x, k) => x.code === "to" && t[k + 1] && t[k + 1].code !== "R");
    const who = i >= 0 ? t[i + 1].raw : t.length > 1 && /^[a-z0-9_]{3,20}$/.test(t[0].code) && !unknownWord(t.slice(1)) && t.some((x) => x.amount) ? t[0].raw : undefined;
    if (who !== undefined && t.some((x) => x.amount || x.asset || x.to)) {
      const name = who.toLowerCase();
      const forms = v.cmd === "gift" ? "@name or a Stackday ID" : "@name, a Stackday ID or an address";
      return /^[a-z0-9_]{3,20}$/.test(name) && !ORDINARY.has(name) && !symbolOf(name) && !t.some((x) => x.to)
        ? `Did you mean @${name}? Nothing was prepared. Type the whole order again with @${name}${v.cmd === "gift" ? " or a Stackday ID" : ", a Stackday ID or an address"}.`
        : `I need to know exactly who it is for, so nothing was prepared. Use ${forms}, and only one.`;
    }
    if (t.some((x) => x.code === "R")) return `${dontKnow(unknownWord(t))} ${usage}`;
    if (t[0]?.code === "me" && t.some((x) => x.amount)) return "A send goes to someone else. Nothing was prepared.";
  }
  return null;
}

/** The open question again, with the draft kept. */
function again(d: Draft, st: State, why: string): Interpreted {
  const cmd = d.command as Cmd;
  const q = nextQuestion(cmd, d.pieces as Pieces, st.ctx)?.ask ?? askAmount(cmd, d.pieces as Pieces, st.ctx);
  const misses = d.misses + 1;
  return { result: { kind: "error", message: `${why} ${q.question}${misses > 1 ? " Or type cancel." : ""}`, chips: q.chips }, draft: { ...d, misses } };
}

/**
 * The message as an answer to the open question. It may hold missing pieces and nothing else: one that is
 * already there, another word, a correction or a second recipient drops the order. A missing piece that is
 * written wrong keeps it and asks again.
 */
function answer(d: Draft, s: string, st: State): Interpreted {
  const cmd = d.command as Cmd;
  const had = d.pieces as Pieces;
  const body = stripTail(s.replace(/^`([^\s`]+)`$/, "$1").replace(/^(?:please|pls)[\s,]+/i, ""));
  if (notPlain(body)) return drop();
  const unit = /^(?:(dollars?|usd|bucks|\$)|tokens?)$/i.exec(body);
  const bare = had.amount?.k === "num" && had.amount.unit === "bare" && !!had.asset ? had.amount : undefined;
  if (bare && unit) return settle(d, { ...had, amount: { ...bare, unit: unit[1] ? "usd" : "tokens" } }, st);

  const t = tokenize(cmd, body);
  const missing = (k: PieceName) => (k === "box" ? !had.asset && !had.box : k === "asset" ? !had.asset && !had.box : had[k] === undefined);
  // "12" alone: the weeks, once the amount is there.
  if (cmd === "weekly" && t.length === 1 && t[0].code === "N" && had.amount && had.weeks === undefined) {
    const weeks = [4, 12, 26, 52].find((n) => String(n) === body);
    return weeks ? settle(d, { ...had, weeks }, st) : again(d, st, "A recurring buy runs 4, 12, 26 or 52 weeks.");
  }
  // One amount of a kind this command does not take ("all" for a buy).
  if (t.length === 1 && /^[NKPL]$/.test(t[0].code) && missing("amount") && DEFS[cmd].needs.includes("amount") && !readShape(cmd, t)) return again(d, st, t[0].bad?.message ?? (t[0].code === "K" ? "That works in dollars only." : "That works with an exact amount only."));
  const r = readShape(cmd, t);
  if (!r || !r.found.length || t.some((x) => x.code === "money" || x.code === "plan" || x.code === "buy")) return drop();
  const p = r.p;
  // The unit of an amount is not the asset again: "How much USDC?" "5 usdc".
  if (p.asset === "USDC" && had.asset === "USDC" && p.amount && t.length === 1) r.found.splice(r.found.indexOf("asset"), 1);
  if (bare && r.found.length === 1 && p.amount?.k === "num" && p.amount.v === bare.v && p.amount.unit !== "bare") return settle(d, { ...had, amount: p.amount }, st);
  if (!r.found.every(missing)) return drop();
  if (r.malformed) return again(d, st, r.malformed.message);
  const merged: Pieces = { ...had, ...p };
  const m = merged.amount;
  if (m?.k === "num") {
    if (merged.asset === "USDC" && m.unit !== "usd") merged.amount = { ...m, unit: "usd" };
    // Asked for an amount in dollars, a number alone is dollars.
    else if (m.unit === "bare" && DOLLARS_ONLY.has(cmd) && !p.asset) merged.amount = { ...m, unit: "usd" };
    // "send 5 tokens", then "USDC" or "NVDA": the unit stays as typed.
  }
  if (m?.k === "all" && !merged.asset && cmd !== "repay" && cmd !== "stop_earning") return again(d, st, "Type the asset first.");
  return settle(d, merged, st);
}

/** An answer's pieces together with the earlier ones. A refused one never loses what was already there. */
function settle(d: Draft, p: Pieces, st: State): Interpreted {
  const out = finish(d.command as Cmd, p, st);
  return out.result?.kind === "error" ? again(d, st, out.result.message) : out;
}

/** The same as a plain question, answered in code: balance, positions, help, a price, how much can be borrowed. */
function question(s: string, ctx: CommandContext): CommandResult | undefined {
  if (s.length > 80 || nonAscii(s)) return undefined;
  const body = stripTail(s.replace(/[?\s.!]+$/, ""));
  const low = body.toLowerCase().replace(/\s+/g, " ");
  const IS = "(?:whats|what's|what is)";
  if (/^(?:help|commands|show (?:me )?(?:the )?commands|what can you do)$/.test(low)) return infoResult("help", ctx);
  if (/^(?:(?:show (?:me )?)?(?:my )?balances?|(?:whats|what's|what is|what are) my balances?|how much (?:money|usdc|cash) do i have)$/.test(low)) return infoResult("balance", ctx);
  if (/^(?:(?:show (?:me )?)?(?:my )?(?:positions|portfolio|holdings)|(?:show (?:me )?my|show me|my) stocks|what do i (?:own|have|hold))$/.test(low)) return infoResult("positions", ctx);
  const t = tokenize(null, body);
  const asset = t.find((x) => x.code === "A" && x.asset);
  if (!asset || t.filter((x) => x.code === "A").length > 1) return undefined;
  const codes = codesOf(t);
  const price = new RegExp(`^(?:${IS} )?(?:the )?(?:A price|price of A)$|^how much is A$`).test(codes);
  const borrow = /^(?:how much can i borrow against|max borrow|borrow max against|max borrow against) (?:my )?A$/.test(codes);
  if (!price && !borrow) return undefined;
  if (!ready(ctx)) return noBalances(ctx);
  return { kind: "info", view: price ? tickerView(asset.asset!, ctx.info)! : borrowMaxView(asset.asset!, ctx.info)! };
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

/** A whole new order takes the place of the open one. A question it leads to says so when something was lost. */
function replace(o: Order, d: Draft | null): Interpreted {
  const lost = d && Object.entries(d.pieces as Pieces).some(([k, v]) => JSON.stringify((o.p as Record<string, unknown>)[k]) !== JSON.stringify(v));
  const r = o.out.result;
  return lost && r?.kind === "ask" ? { ...o.out, result: { ...r, question: `I dropped the earlier order. ${r.question}` } } : o.out;
}

function slashMessage(s: string, d: Draft | null, st: State): Interpreted {
  const body = stripTail(s.replace(/^[/\s]+/, ""));
  if (!body) return { result: { kind: "info", view: helpView(COMMANDS) }, draft: d };
  const name = /^\S+/.exec(body)![0].toLowerCase().replace(/\?+$/, "");
  const rest = body.slice(/^\S+/.exec(body)![0].length).trim();
  const cmd = cmdByName("/" + name);
  if (cmd && INFO_CMDS.has(cmd)) return { result: rest ? error(`That command has extra words. ${usageLine(cmd)}`, [HELP]) : infoResult(cmd as "balance", st.ctx), draft: rest ? null : d };
  if (nonAscii(body)) return { result: error("Commands use plain letters and numbers only. Type it again without special characters."), draft: null };
  if (CANCEL.test(body)) return cancel(d, st.ctx);
  if (YES.test(body)) return d ? drop() : yes(st);
  // "/recurring" and the other names of a command read as its first one ("stop earning" is two words).
  const order = wholeOrder(cmd && !verbOf(body) ? `${DEFS[cmd].names[0].slice(1)} ${rest}` : body, st, false);
  if (order) return replace(order, d);
  const v = verbOf(body);
  if (v) return { result: error(explain(body) ?? `${dontKnow(notPlain(body) ? undefined : unknownWord(tokenize(v.cmd, v.rest)))} ${usageLine(v.cmd)}`, [HELP]), draft: null };
  if (!rest && !d && symbolOf(name)) return { result: ticker(`$${name}`, st.ctx)!, draft: null };
  return { result: error("Unknown command. Type /help to see the commands.", [HELP]), draft: null };
}

const cancel = (d: Draft | null, ctx: CommandContext): Interpreted => ({
  result: note(d ? "Cancelled. Nothing was sent." : ctx.cardOpen ? "Use the Cancel button on the card. Nothing is sent unless you confirm it in your wallet." : "There is nothing to cancel. Nothing was sent."),
  draft: null,
});

const yes = (st: State): Interpreted => ({ result: note(st.ctx.cardOpen ? "Use the Confirm button on the card. I cannot confirm it for you." : "There is no card to confirm right now."), draft: null });

const knownDraft = (d: Draft | null, st: State): Draft | null =>
  d && st.now - d.at <= DRAFT_TTL_MS && (d.wallet ?? "").toLowerCase() === (st.ctx.wallet ?? "").toLowerCase() && CMDS.includes(d.command as Cmd) ? d : null;

function run(s: string, d: Draft | null, st: State): Interpreted {
  const led = s.length > MAX_ORDER ? s : stripLead(s);
  if (s.startsWith("/")) return slashMessage(s, d, st);
  if (led.startsWith("/")) return slashMessage(led, d, st);
  if (ODD_SLASH.test(s)) return { result: error("Start a command with a plain / and nothing before it. Type /help to see the commands.", [HELP]), draft: null };
  const plain = stripTail(s);
  if (CANCEL.test(plain) && (d || st.ctx.cardOpen || !/^(?:no|nope|no thanks|no thank you)$/i.test(plain))) return cancel(d, st.ctx);
  if (!d && YES.test(plain)) return st.ctx.cardOpen || /confirm|^sign$|^approve$/i.test(plain) ? yes(st) : { result: null, draft: null };
  const q = question(s, st.ctx);
  if (q !== undefined) return { result: q, draft: d };
  const t = d ? undefined : ticker(plain, st.ctx);
  if (t !== undefined) return { result: t, draft: null };

  const body = stripTail(led);
  const fresh = wholeOrder(body, st, !!d);
  if (fresh) return replace(fresh, d);
  if (d) return answer(d, s, st);

  const why = verbOf(body) ? explain(body) : null;
  if (why) return { result: error(why), draft: null };

  // An address, ID or @name on its own, with no open question.
  const r = explicitRecipients(body);
  if (!notPlain(body) && r.address.length + r.id.length === 1 && !verbOf(body)) {
    const tokens = tokenize("send", body);
    if (tokens.filter((x) => x.code === "R").length === 1 && /^(?:to )?R$/.test(codesOf(tokens)) && tokens.every((x) => !x.bad)) return finish("send", { to: tokens.find((x) => x.to)!.to }, st);
    const read = readShape("send", tokens);
    if (read?.p.to && read.p.amount) return { result: error('Start with the word "send" if you want to send it, for example: send 5 USDC to @maria. Nothing was prepared.'), draft: null };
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
  if (out.result === null && holdsRecipient(s) && ACTION_WORD.test(s)) return { result: error(twoRecipients(s) ?? EXPLAIN), draft: out.draft };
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
