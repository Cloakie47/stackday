// SHIM: the whole file. Package A exports `interpret`, `Draft` and `CommandResult` with these names and
// types from lib/chat/commands.ts. To remove: point the imports at "@/lib/chat/commands" and delete this file.
import type { Chip } from "../../lib/chat/chips.ts";
import { completeDraft, parseCommand, type CommandResult as OldResult, type Draft as OldDraft, type InfoView, type Need } from "../../lib/chat/commands.ts";
import type { InfoContext } from "../../lib/chat/info.ts";
import type { Intent } from "../../lib/chat/intent.ts";

export type Draft = { command: string; pieces: object; sourceText: string; wallet?: string; at: number; misses: number };
export type CommandResult =
  | { kind: "intent"; intent: Intent; text: string }
  | { kind: "info"; view: InfoView }
  | { kind: "ask"; need: Need; question: string; chips: Chip[] }
  | { kind: "note"; message: string; chips?: Chip[] }
  | { kind: "error"; message: string; chips?: Chip[] }
  | null;
export type CommandContext = { held: string[]; info?: InfoContext; loading?: boolean; failed?: boolean; cardOpen?: boolean; wallet?: string; now?: number };

/** The old parser behind the new contract: enough to drive the dock until package A lands. */
export function interpret(text: string, draft: Draft | null, ctx: CommandContext): { result: CommandResult; draft: Draft | null } {
  const now = ctx.now ?? Date.now();
  const live = draft && draft.wallet === ctx.wallet && now - draft.at < 600_000 ? draft : null;
  const old = live ? (live.pieces as OldDraft) : null;
  if (/^cancel$/i.test(text.trim()) && live) return { result: { kind: "note", message: "Cancelled." }, draft: null };
  if (/^yes$/i.test(text.trim()) && ctx.cardOpen) return { result: { kind: "note", message: "Use the Confirm button on the card." }, draft: live };
  let r: OldResult = old ? completeDraft(old, text, ctx) : null;
  if (!r && old && /^0x[0-9a-fA-F]{40}$/.test(text.trim())) r = parseCommand(`${old.partial} to ${text.trim()}`, ctx);
  if (!r) r = parseCommand(text.trim(), ctx);
  if (!r) return { result: null, draft: live };
  if (ctx.failed && r.kind === "info" && r.view.kind !== "help") return { result: { kind: "error", message: "Your balances could not be read from the chain." }, draft: live };
  if (ctx.loading && r.kind === "error" && /loading/.test(r.message)) return { result: { kind: "note", message: "Still loading your balances..." }, draft: live };
  if (r.kind === "ask") return { result: { kind: "ask", need: r.need, question: r.question, chips: r.chips }, draft: { command: r.draft.command, pieces: r.draft, sourceText: text, wallet: ctx.wallet, at: now, misses: 0 } };
  if (r.kind === "intent") return { result: { kind: "intent", intent: r.intent, text: r.text ?? text }, draft: null };
  return { result: r, draft: live };
}
