import { ASSETS } from "../contracts.ts";
import { usdcText, type Plan } from "./buildCalls.ts";
import { CARD_CAP_UNITS, type ActionName } from "./intent.ts";
import { READ_TOOL_NAMES, type ReadToolName } from "./tools.ts";

/**
 * Suggestion chips in the chat dock. Every chip comes from the fixed catalogue below, chosen by code
 * from the page, the intent type or the read tools a turn used. Never from model output or research
 * text. A chip only sends a message, the same as typing it: the app reads it in code, and a card is still one the person
 * checks and signs. After a turn that included untrusted research text, the catalogue offers only
 * question chips, plus at most two code-built "Buy $20 of <asset>" chips for the researched assets.
 */

export type ChipKind = "question" | "action";
export type Chip = { id: ChipId; label: string; text: string; kind: ChipKind };

const q = (label: string, text = label) => ({ label, text, kind: "question" as const });
const a = (label: string, text = label) => ({ label, text, kind: "action" as const });

export const CHIP_CATALOGUE = {
  portfolio: q("What do I have?"),
  loan: q("How is my loan?"),
  fees: q("What are the fees?"),
  plans: q("Which recurring buys do I have?"),
  prices: q("Test prices", "What are the test prices of Apple, NVIDIA and gold?"),
  weekly: q("This week's research", "What is Stackday's general research view this week?"),
  gold_view: q("Gold this week", "What does Stackday think about gold this week?"),
  how_borrowing: q("How does borrowing work?"),
  how_recurring: q("How do recurring buys work?"),
  how_selling: q("How does selling work here?"),
  how_gifts: q("How do gift boxes work?"),
  how_testnet: q("What is real here?", "What is real and what is a test here?"),
  earning: q("How much am I earning?", "How much interest am I earning on my USDC?"),
  how_earn: q("How does earning interest work?"),
  how_send: q("How does sending work?"),
  buy_apple: a("Buy $20 of Apple"),
  weekly_buy: a("Set up a weekly buy"),
  repay: a("Repay my loan"),
  borrow: a("Borrow against my holdings"),
  /** Its label and text carry an amount computed in code (borrowInsteadChip); this entry is the template. */
  borrow_instead: a("Borrow instead"),
  /** Template: researchChips writes "Buy $20 of <asset>" for an asset in the turn's research notes. */
  research_buy: a("Buy $20"),
  /**
   * Template for a slash-command chip (lib/chat/commands.ts): its text is a command such as
   * "/buy $NVDA 20$", built in code from the fixed command grammar, and its label is built in code too.
   * Picking it is the same as typing the command. Kind "action" when the command prepares a card,
   * "question" when it only shows information (see commandChip).
   */
  command: a("/help"),
  /** Template: tickerView writes "This week's research on <asset>", a question sent to the model. */
  ticker_research: q("This week's research"),
} as const;
export type ChipId = keyof typeof CHIP_CATALOGUE;

export const chip = (id: ChipId): Chip => ({ id, ...CHIP_CATALOGUE[id] });

/** Templates whose label and text are computed in code; never offered as they are. */
export const TEMPLATE_CHIPS: readonly ChipId[] = ["borrow_instead", "research_buy", "command", "ticker_research"];

/**
 * A chip whose text is a slash command (lib/chat/commands.ts). The command is built in code from the
 * command grammar, never from model output or research text. An info command (for example
 * "/borrow $NVDA") is a question chip; a command that prepares a card is an action chip.
 */
export function commandChip(label: string, command: string, kind: ChipKind = "action"): Chip {
  if (!command.startsWith("/")) throw new Error("a command chip's text is a slash command");
  return { id: "command", kind, label, text: command };
}

/** "This week's research on NVIDIA": a question to the model about one listed asset, built in code. */
export function tickerResearchChip(assetName: string): Chip {
  return { id: "ticker_research", kind: "question", label: `This week's research on ${assetName}`, text: `What does Stackday's research say about ${assetName} this week?` };
}
const pick = (ids: ChipId[]) => ids.map(chip);

/** Starter chips for the empty dock, by the page it was opened on. */
export function starterChips(pathname: string | null | undefined): Chip[] {
  const path = (pathname ?? "").toLowerCase();
  const on = (segment: string) => path === `/${segment}` || path.startsWith(`/${segment}/`);
  if (on("borrow") || on("risk")) return pick(["loan", "repay", "how_borrowing"]);
  if (on("invest")) return pick(["buy_apple", "weekly_buy", "fees"]);
  if (on("research") || on("themes")) return pick(["weekly", "gold_view", "portfolio"]);
  if (on("gifts")) return pick(["how_gifts", "portfolio", "fees"]);
  return pick(["portfolio", "fees", "weekly", "buy_apple"]);
}

/** What code knows about the turn that just ended. Nothing in here is model text. */
export type TurnFacts = {
  /** The action on the card, when the message made one (always in code, never in an answer of the assistant). */
  action?: ActionName;
  /** Read tools the server ran in the turn (anything else is ignored). */
  tools?: readonly string[];
  /** The turn included untrusted research text. */
  untrusted?: boolean;
  /**
   * The research notes the server returned for the turn (built in code from the approved report).
   * Only `assetId` is used, and only when it is exactly a listed asset symbol.
   */
  research?: readonly { assetId: string }[];
};

/** Most research follow-up buy chips after one turn. */
const MAX_RESEARCH_CHIPS = 2;

/**
 * The assistant cannot prepare an action, so after a research turn the next step is offered as a
 * code-built chip: "Buy $20 of NVIDIA" for each researched asset, in the order the
 * notes came. The amount and wording are fixed here; only an exact symbol match picks the asset. A chip
 * only sends that message, which the app reads in code and turns into a card the person checks and signs.
 */
export function researchChips(research: readonly { assetId: string }[] | undefined): Chip[] {
  const out: Chip[] = [];
  for (const n of research ?? []) {
    const a = ASSETS.find((x) => x.symbol === n.assetId);
    if (!a || out.some((c) => c.label.endsWith(` of ${a.name}`))) continue;
    out.push({ id: "research_buy", kind: "action", label: `Buy $20 of ${a.name}`, text: `Buy $20 of ${a.name}` });
    if (out.length === MAX_RESEARCH_CHIPS) break;
  }
  return out;
}

const BY_ACTION: Record<ActionName, ChipId[]> = {
  buy: ["portfolio", "weekly_buy", "fees"],
  recurring_buy: ["plans", "how_recurring", "fees"],
  cancel_plan: ["plans", "portfolio"],
  sell: ["portfolio", "how_selling", "how_borrowing"],
  withdraw: ["portfolio", "how_testnet"],
  borrow: ["loan", "how_borrowing", "fees"],
  repay: ["loan", "portfolio"],
  lock: ["loan", "how_borrowing", "portfolio"],
  unlock: ["portfolio", "loan"],
  gift: ["how_gifts", "portfolio"],
  earn: ["earning", "how_earn", "fees"],
  stop_earning: ["portfolio", "earning"],
  send: ["portfolio", "how_send"],
};

const BY_TOOL: Record<ReadToolName, ChipId[]> = {
  get_portfolio: ["loan", "buy_apple", "fees"],
  get_loan: ["repay", "how_borrowing", "fees"],
  get_prices: ["buy_apple", "portfolio"],
  get_weekly_view: ["portfolio", "how_borrowing", "fees"],
  explain: ["portfolio", "fees", "how_testnet"],
};

const DEFAULT_FOLLOW_UPS: ChipId[] = ["portfolio", "fees", "weekly"];
const QUESTION_FALLBACK: ChipId[] = ["portfolio", "fees", "how_borrowing", "how_testnet"];

/**
 * 2 or 3 follow-up chips for the turn that just ended. After untrusted text, the only action chips are
 * the code-built research buy chips (researchChips); every catalogue chip is then a question.
 */
export function followUpChips(turn: TurnFacts, lastUserText = ""): Chip[] {
  const tools = (turn.tools ?? []).filter((t): t is ReadToolName => (READ_TOOL_NAMES as readonly string[]).includes(t));
  const ids: ChipId[] = turn.action ? [...BY_ACTION[turn.action]] : tools.length ? tools.flatMap((t) => BY_TOOL[t]) : [...DEFAULT_FOLLOW_UPS];
  const asked = lastUserText.trim().toLowerCase();
  const research = turn.action ? [] : researchChips(turn.research).filter((c) => c.text.toLowerCase() !== asked);
  const keep = (id: ChipId) =>
    CHIP_CATALOGUE[id].text.toLowerCase() !== asked && !TEMPLATE_CHIPS.includes(id) && (!turn.untrusted || CHIP_CATALOGUE[id].kind === "question");
  const out: ChipId[] = [];
  for (const id of [...ids, ...QUESTION_FALLBACK]) {
    if (out.length + research.length === 3) break;
    if (!out.includes(id) && keep(id)) out.push(id);
  }
  return [...research, ...pick(out)];
}

/**
 * On a sell card, when its "you could borrow against it instead" amount is above zero: "Or borrow X USDC
 * instead", where X is the largest amount a Mid risk borrow card accepts right now (worked out by the
 * same builder, so the card the chip leads to is not refused for the amount). Worded as an option.
 * Null when there is nothing to offer.
 */
export function borrowInsteadChip(plan: Pick<Plan, "action" | "borrowInstead"> | null | undefined): Chip | null {
  const b = plan?.action === "sell" ? plan.borrowInstead : undefined;
  if (!b || b.usdc <= 0n) return null;
  const asset = ASSETS.find((x) => x.symbol === b.asset);
  if (!asset?.borrowable) return null;
  const units = b.offer < CARD_CAP_UNITS ? b.offer : CARD_CAP_UNITS;
  if (units < 10_000n) return null; // under one cent
  const amount = usdcText(units);
  return {
    id: "borrow_instead",
    kind: "action",
    label: `Or borrow ${amount} USDC instead`,
    text: `/borrow $${asset.symbol.replace(/^m/, "")} ${amount}$ mid`,
  };
}
/** Error ladder: the first failure says what went wrong; later ones say it again differently and offer choices. */
export function errorStep(failuresInARow: number, message: string): { text: string; chips: Chip[] } {
  if (failuresInARow <= 1) return { text: message, chips: [] };
  return {
    text: `That did not work again (${failuresInARow} times in a row). ${message} You can pick a question below, or try again in a minute.`,
    chips: pick(["portfolio", "fees", "how_testnet"]),
  };
}
