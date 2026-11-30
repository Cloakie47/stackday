/** What the dock does with one message, without React. Every message is read in code (interpret) first. */
import { interpret, STILL_LOADING, type CommandContext, type Draft } from "../../lib/chat/commands.ts";
import type { Intent } from "../../lib/chat/intent.ts";
import type { StarterChip } from "./chips.tsx";
import { msg, type Msg } from "./dock-state.ts";

export type Turn =
  /** The answer needs balances that are still on their way: keep the message and read it again when they are in. */
  | { do: "wait" }
  /** The answer needs balances that could not be read: nothing is prepared, the message and the draft stay. */
  | { do: "unread"; message: string }
  /** A card. `text` goes to usePlan: it holds the typed address and nothing else of the kind. */
  | { do: "card"; intent: Intent; text: string; own: Msg; draft: Draft | null }
  /** `closeCard`: the message was "cancel", so the card on screen is closed too. */
  | { do: "say"; msgs: [own: Msg, answer: Msg]; draft: Draft | null; closeCard?: boolean }
  /** Not an order, an answer or a look-up: the only messages that may be sent to the assistant. */
  | { do: "ask_ai"; draft: Draft | null };

export const UNREAD = "Could not read your balances.";
/** Longest text in a bubble and in the kept conversation. What is read and sent is never this shortened one. */
const MAX_SHOWN = 2000;
export const shortened = (t: string) => (t.length > MAX_SHOWN ? `${t.slice(0, MAX_SHOWN - 20).trimEnd()}... (shortened)` : t);
/** Says "prepares a card" only on a chip that does: its text is read the same way as if it were typed. */
const honest = (c: StarterChip, ctx: CommandContext): StarterChip => (c.text.startsWith("/") ? { ...c, kind: interpret(c.text, null, ctx).result?.kind === "intent" ? "action" : "question" } : c);
/** The /help chip under an error. */
const HELP_CHIP: StarterChip = { label: "/help", text: "/help", kind: "question" };

/** "cancel" in the ways people type it. With a card open it closes the card. */
const CANCEL = /^\s*[/]?\s*(?:cancel|stop|no|nope|abort|never ?mind|nvm|forget it|cancel (?:it|that|this)|stop it|quit|no thanks|no thank you)[\s.!]*$/i;
export const CARD_CLOSED = "I closed the card. Nothing new was sent.";

export function readTurn(text: string, kept: Draft | null, ctx: CommandContext): Turn {
  const { result: r, draft } = interpret(text, kept, ctx);
  if (!r) return { do: "ask_ai", draft };
  if (ctx.loading && (r.kind === "intent" || (r.kind === "note" && r.message === STILL_LOADING))) return { do: "wait" };
  if (ctx.failed && (r.kind === "intent" || (r.kind === "error" && /balances could not be read/i.test(r.message)))) return { do: "unread", message: r.kind === "error" ? r.message : UNREAD };
  const own = msg({ role: "user", text: shortened(text), local: true });
  if (r.kind === "intent") return { do: "card", intent: r.intent, text: r.text, own, draft };
  const say = (m: Pick<Msg, "text"> & Partial<Msg>): Turn => ({ do: "say", msgs: [own, msg({ ...m, ...(m.chips ? { chips: m.chips.map((c) => honest(c, ctx)) } : {}), role: "assistant", local: true })], draft });
  if (r.kind === "info") return say({ text: "", info: r.view });
  if (r.kind === "ask") return say({ text: r.question, chips: r.chips });
  if (r.kind === "note" && ctx.cardOpen && CANCEL.test(text)) return { ...say({ text: CARD_CLOSED }), closeCard: true } as Turn;
  if (r.kind === "note") return say({ text: r.message, chips: r.chips });
  return say({ text: r.message, failed: true, problem: true, chips: r.chips?.length ? r.chips : [HELP_CHIP] });
}
