/**
 * The chat dock's conversation, without React: what a message is, how the conversation is kept on this
 * device ({ v: 2, msgs }, per wallet), and what happens to a card's place when the card is done.
 */
import type { ResearchNote } from "../../lib/chat/agent.ts";
import type { InfoView } from "../../lib/chat/commands.ts";
import type { ChatReceipt } from "./receipt-card.tsx";
import type { StarterChip } from "./chips.tsx";
import type { CardOutcome, StoredMsg } from "../../lib/chat/history.ts";

/**
 * A chat message. The contract fields (role, text, local, failed, card) are what the model may be told,
 * through forModel(). Everything else stays on this device:
 * - `receipt`: a finished action. `local`: a command or its answer, worked out in code.
 * - `cleared`: a receipt from before "Clear", shown in Activity only.
 * - `refusal`: why a card could not be made, shown instead of the card and of its sentence.
 */
export type Msg = StoredMsg & {
  id: number;
  research?: ResearchNote[];
  receipt?: ChatReceipt;
  info?: InfoView;
  chips?: StarterChip[];
  note?: string;
  refusal?: string;
  /** An error worked out in code, drawn in the neutral refusal style. */
  problem?: boolean;
  cleared?: boolean;
};

export const MAX_KEPT = 40;
export const MAX_RECEIPTS = 100;
/** Where the conversation is kept. A name of its own: a page from before this version only knows OLD_KEY, and empties it. */
export const storeKey = (address: string) => `stackday-chat-v2:${address.toLowerCase()}`;
/** The earlier place. Read once, never written: an old tab, or a rollback, still finds its own data there. */
export const oldKey = (address: string) => `stackday-chat:${address.toLowerCase()}`;

let seq = 0;
/** A new message. Its id is only for this page load. */
export const msg = (m: Omit<Msg, "v" | "id">): Msg => ({ v: 2, id: ++seq, ...m });

/** The last messages, plus every older receipt (up to 100), so the Activity list outlives the chat. */
function trimmed(msgs: Msg[]): Msg[] {
  const older = msgs.slice(0, -MAX_KEPT).filter((m) => m.receipt);
  return [...older.slice(-MAX_RECEIPTS), ...msgs.slice(-MAX_KEPT)];
}

const isMsg = (m: unknown): m is Msg => {
  const x = m as Msg | null;
  return !!x && typeof x === "object" && (x.role === "user" || x.role === "assistant") && typeof x.text === "string";
};
const isReceipt = (r: unknown): r is ChatReceipt => {
  const x = r as ChatReceipt | null;
  return !!x && typeof x.title === "string" && Array.isArray(x.rows) && Array.isArray(x.hashes) && typeof x.at === "number";
};

const receiptMsg = (receipt: ChatReceipt, cleared: boolean): Msg => msg({ role: "assistant", text: receipt.headline ?? receipt.title, local: true, receipt, ...(cleared ? { cleared } : {}) });

/**
 * The kept conversation. From an older version (an array, or another number) only the receipts stay:
 * those conversations hold answers the app no longer gives, and must not reach the model again.
 */
export function parseHistory(raw: string | null): Msg[] {
  let data: unknown;
  try {
    data = raw ? JSON.parse(raw) : null;
  } catch {
    return [];
  }
  const stored = data as { v?: unknown; msgs?: unknown } | null;
  if (stored && !Array.isArray(stored) && stored.v === 2 && Array.isArray(stored.msgs)) {
    return trimmed(
      stored.msgs
        .filter(isMsg)
        .filter((m) => m.v === 2 && (m.receipt === undefined || isReceipt(m.receipt)))
        .map((m) => msg(m)),
    );
  }
  const list: unknown[] = Array.isArray(data) ? data : Array.isArray(stored?.msgs) ? stored.msgs : [];
  return list
    .map((m) => (m as Msg | null)?.receipt)
    .filter(isReceipt)
    .slice(-MAX_RECEIPTS)
    .map((r) => receiptMsg(r, true));
}

/**
 * What is kept. Look-up cards are not (their numbers go stale), nor the command that asked for them.
 * A question, an error and the command before it are kept, so reopening the panel shows the open question.
 */
export function formatHistory(msgs: Msg[]): string {
  const kept = msgs.filter((m, i) => !m.info && !(m.role === "user" && m.local && msgs[i + 1]?.info));
  return JSON.stringify({ v: 2, msgs: trimmed(kept).map((m) => ({ ...m, id: undefined, chips: undefined })) });
}

export function loadHistory(address: string): Msg[] {
  try {
    const kept = localStorage.getItem(storeKey(address));
    if (kept !== null) return parseHistory(kept);
    const moved = parseHistory(localStorage.getItem(oldKey(address)));
    // Copied at once, so whatever an old tab does to its own copy later, the receipts are here.
    localStorage.setItem(storeKey(address), formatHistory(moved));
    return moved;
  } catch {
    return [];
  }
}

const sameReceipt = (a: ChatReceipt, b: ChatReceipt) => a.at === b.at && a.hashes.join() === b.hashes.join();
/** Receipts another tab saved meanwhile stay (in Activity): nothing ever removes one. */
export function withKeptReceipts(msgs: Msg[], kept: Msg[]): Msg[] {
  const mine = receiptsOf(msgs);
  const missing = receiptsOf(kept).filter((r) => !mine.some((m) => sameReceipt(m, r)));
  return [...missing.map((r) => receiptMsg(r, true)), ...msgs];
}

export function saveHistory(address: string, msgs: Msg[]) {
  try {
    localStorage.setItem(storeKey(address), formatHistory(withKeptReceipts(msgs, parseHistory(localStorage.getItem(storeKey(address))))));
  } catch {
    // private window or storage blocked: the chat still works, it just is not kept
  }
}

/** The finished action's receipt. It takes the card's place: no separate "Done" message. */
export const withReceipt = (msgs: Msg[], receipt: ChatReceipt): Msg[] => [...msgs, receiptMsg(receipt, false)];

const NOTES: Record<CardOutcome, string> = { shown: "Card no longer open", signed: "Done", closed: "Card closed", expired: "Card expired", refused: "" };

/** Records what became of the card under message `id`, and the one quiet line that stays in its place. */
export function settleCard(msgs: Msg[], id: number, outcome: CardOutcome, note = NOTES[outcome]): Msg[] {
  return msgs.map((m) => {
    if (m.id !== id || !m.card) return m;
    // A finished card stays finished: closing a refusal does not turn it into a closed card.
    if (m.card.outcome !== "shown") return m;
    return { ...m, card: { ...m.card, outcome }, note };
  });
}

/** A card that cannot be made: the reason takes the place of the sentence that announced the card. */
export function refuseCard(msgs: Msg[], id: number, reason: string): Msg[] {
  return msgs.map((m) => (m.id === id && m.card ? { ...m, text: "The app could not prepare that card.", refusal: reason, note: undefined, card: { ...m.card, outcome: "refused" } } : m));
}

/** The line under a card's sentence once the card is gone. */
export const cardNote = (m: Msg): string => (m.card && m.card.outcome !== "refused" ? (m.note ?? NOTES[m.card.outcome]) : "");

/** What a card that leaves without being signed became, at this moment. */
export const leftAs = (expiresAt: number | undefined, nowMs: number): CardOutcome => (expiresAt !== undefined && Math.floor(nowMs / 1000) >= expiresAt ? "expired" : "closed");

/** "Clear": the conversation goes, the receipts stay (they are the record of what was signed), in Activity. */
export const clearChat = (msgs: Msg[]): Msg[] => msgs.filter((m) => m.receipt).map((m) => ({ ...m, cleared: true }));

/** The messages the conversation shows. None: the starter tiles are shown. */
export const visible = (msgs: Msg[]): Msg[] => msgs.filter((m) => !m.cleared);
export const receiptsOf = (msgs: Msg[]): ChatReceipt[] => msgs.flatMap((m) => (m.receipt ? [m.receipt] : []));
