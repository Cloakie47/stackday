/** One question to POST /api/chat, without React. Every way it can end is one value; it never throws. */
import type { ResearchNote } from "../../lib/chat/agent.ts";
import { MAX_WIRE_CHARS, MAX_WIRE_MSGS, type WireMsg } from "../../lib/chat/history.ts";
import { CHAT_CLIENT, CHAT_HEADER } from "../../lib/chat/version.ts";

export type ChatReply = { text: string; kind?: "answer" | "card" | "failed"; intent?: unknown; untrusted: boolean; research?: ResearchNote[]; tools: string[] };
export type Asked =
  | { outcome: "reply"; reply: ChatReply }
  /** The page is older than the server: only a refresh helps. */
  | { outcome: "refresh" }
  /** Not signed in any more, or signed in with another wallet. */
  | { outcome: "sign_in"; message: string }
  | { outcome: "failed"; message: string };

const NO_ANSWER = "The assistant could not answer.";

export async function askServer(messages: WireMsg[], me: string, send: typeof fetch = fetch): Promise<Asked> {
  let res: Response;
  try {
    res = await send("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", [CHAT_HEADER]: String(CHAT_CLIENT) },
      body: JSON.stringify({ messages: messages.slice(-MAX_WIRE_MSGS).map((m) => ({ ...m, text: m.text.slice(0, MAX_WIRE_CHARS) })) }),
    });
  } catch {
    return { outcome: "failed", message: "The assistant could not be reached. Check your connection." };
  }
  const body = ((await res.json().catch(() => null)) ?? {}) as { text?: unknown; kind?: ChatReply["kind"]; intent?: unknown; untrusted?: boolean; research?: ResearchNote[]; tools?: unknown; wallet?: string; error?: unknown; code?: unknown };
  const error = typeof body.error === "string" ? body.error : NO_ANSWER;
  // The code says what happened; two of the server's answers share the status 409.
  if (body.code === "refresh") return { outcome: "refresh" };
  if (res.status === 401) return { outcome: "sign_in", message: error };
  if (!res.ok) return { outcome: "failed", message: error };
  // The answer is about the signed-in wallet; a card must be for that same connected wallet.
  if (body.wallet && body.wallet.toLowerCase() !== me.toLowerCase()) return { outcome: "sign_in", message: "You are signed in with a different wallet. Sign in again with this one." };
  if (typeof body.text !== "string" && !body.intent) return { outcome: "failed", message: NO_ANSWER };
  return {
    outcome: "reply",
    reply: {
      text: typeof body.text === "string" ? body.text : "",
      kind: body.kind,
      intent: body.kind === "failed" ? undefined : (body.intent ?? undefined),
      untrusted: !!body.untrusted,
      research: Array.isArray(body.research) && body.research.length ? body.research : undefined,
      tools: Array.isArray(body.tools) ? body.tools.filter((t): t is string => typeof t === "string") : [],
    },
  };
}
