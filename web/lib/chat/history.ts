import { ACTION_SCHEMAS } from "./intent.ts";

/**
 * What the browser keeps of a chat (per wallet) and the part of it that may go to the model. Pure and
 * shared by the browser (forModel) and the server, which cleans again (cleanWire) because it trusts
 * nothing sent to it.
 */

export const CARD_OUTCOMES = ["shown", "signed", "closed", "expired", "refused"] as const;
export type CardOutcome = (typeof CARD_OUTCOMES)[number];
export type CardMark = { action: string; outcome: CardOutcome };

/** A message as the browser stores it, in {v:2,msgs}. */
export type StoredMsg = { v: 2; role: "user" | "assistant"; text: string; untrusted?: boolean; local?: boolean; failed?: boolean; card?: CardMark };
/** A message as POST /api/chat takes it. A card is data only: the server writes its words. */
export type WireMsg = { role: "user" | "assistant"; text: string; untrusted?: boolean; card?: CardMark };

export const MAX_WIRE_MSGS = 20;
export const MAX_WIRE_CHARS = 4000;

/** Spaces, control and format characters, marks and fillers that draw nothing at the start of a message. */
const INVISIBLE_START = /^[\s\p{C}\p{M}ᅟᅠ⠀ㅤﾠ]+/u;
/** The slash, its full-width form and its look-alikes. */
const SLASH = /^[/／⁄∕⧸╱⟋〳]/;
/** The same behind signs or emoji (".. /send"), when a word follows. Quoting a command is not typing it. */
const SIGNS_FIRST = /^[^\p{L}\p{N}"'`‘-‟«»?(]{0,40}[/／⁄∕⧸╱⟋〳]\s{0,20}\p{L}/u;
/** A message that starts with "/" once everything invisible in front of it is gone. */
export const isCommandText = (text: string) => {
  const t = text.replace(INVISIBLE_START, "");
  return SLASH.test(t) || SIGNS_FIRST.test(t);
};

export const isCardMark = (c: unknown): c is CardMark => {
  if (!c || typeof c !== "object") return false;
  const { action, outcome } = c as Record<string, unknown>;
  return typeof action === "string" && Object.prototype.hasOwnProperty.call(ACTION_SCHEMAS, action) && (CARD_OUTCOMES as readonly unknown[]).includes(outcome);
};

/**
 * Pairs each message with its answer and drops the rest: failed answers with the message they
 * answered, command text with its answer, messages nobody answered and answers to nothing. Card
 * outcomes stay, as data. The last message is kept when it is the person's (the one asked now).
 */
export function cleanWire(msgs: readonly (WireMsg & { failed?: boolean; local?: boolean })[]): WireMsg[] {
  const out: WireMsg[] = [];
  /** The person's message waiting for its answer. */
  let asked: WireMsg | null = null;
  /** True once the current turn's message was kept, so a second answer to it may follow. */
  let kept = false;
  for (const [i, m] of msgs.entries()) {
    if (m.local) continue;
    if (m.role === "user") {
      kept = false;
      asked = m.failed || isCommandText(m.text) || m.text.trim() === "" ? null : { role: "user", text: m.text.slice(0, MAX_WIRE_CHARS) };
      if (asked && i === msgs.length - 1) out.push(asked);
      continue;
    }
    if (m.failed || (m.card !== undefined && !isCardMark(m.card))) {
      asked = null;
      continue;
    }
    if (!m.card && ((!asked && !kept) || (!m.untrusted && m.text.trim() === ""))) continue;
    if (asked) {
      out.push(asked);
      asked = null;
      kept = true;
    }
    out.push({
      role: "assistant",
      text: m.card || m.untrusted ? "" : m.text.slice(0, MAX_WIRE_CHARS),
      ...(m.untrusted ? { untrusted: true } : {}),
      ...(m.card ? { card: { action: m.card.action, outcome: m.card.outcome } } : {}),
    });
  }
  return out;
}

/** The conversation to send: this version only, cleaned, the last messages, and only the known fields. */
export function forModel(msgs: StoredMsg[]): WireMsg[] {
  if (!Array.isArray(msgs)) return [];
  const known = (m: StoredMsg) => !!m && m.v === 2 && (m.role === "user" || m.role === "assistant") && typeof m.text === "string";
  // Another version's message counts as a failed one, so whatever it belonged to goes with it.
  const valid = msgs.map((m): StoredMsg => (known(m) ? m : { v: 2, role: m?.role === "user" ? "user" : "assistant", text: "", failed: true }));
  return cleanWire(valid).slice(-MAX_WIRE_MSGS);
}
