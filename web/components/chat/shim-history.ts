// SHIM: the whole file. Package C exports these names from lib/chat/history.ts and lib/chat/version.ts.
// To remove: point the imports at those files and delete this one.
export const CHAT_CLIENT = 2;
export const CHAT_HEADER = "x-stackday-chat";

export type CardOutcome = "shown" | "signed" | "closed" | "expired" | "refused";
export type StoredMsg = { v: 2; role: "user" | "assistant"; text: string; untrusted?: boolean; local?: boolean; failed?: boolean; card?: { action: string; outcome: CardOutcome } };
export type WireMsg = { role: "user" | "assistant"; text: string; untrusted?: boolean; card?: { action: string; outcome: CardOutcome } };

export function forModel(msgs: StoredMsg[]): WireMsg[] {
  const out: WireMsg[] = [];
  msgs.forEach((m, i) => {
    if (m.v !== 2 || m.local || m.failed) return;
    if (m.role === "user" && i < msgs.length - 1) {
      const answer = msgs[i + 1];
      if (answer.role !== "assistant" || answer.failed || answer.local) return;
    }
    out.push({ role: m.role, text: m.text, ...(m.untrusted ? { untrusted: true } : {}), ...(m.card ? { card: m.card } : {}) });
  });
  return out;
}
