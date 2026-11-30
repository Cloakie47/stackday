import { chatBody, runChat, type ChatTurn } from "@/lib/chat/agent";
import { readSnapshot } from "@/lib/chat/chain";
import { isCommandText } from "@/lib/chat/history";
import { chatError, createMessage, limitError } from "@/lib/chat/model";
import { loanText, portfolioText, pricesText, weeklyAnswer, type Snapshot } from "@/lib/chat/summary";
import { explanations, READ_TOOL_NAMES } from "@/lib/chat/tools";
import { CHAT_HEADER, CHAT_OFF, CHAT_ON, currentClient } from "@/lib/chat/version";
import type { Address } from "@/lib/contracts";
import { researchFlags } from "@/lib/research/flags";
import { supabaseStore } from "@/lib/research/engine/store";
import { configured, db, json, needSignIn, notConfigured, sessionWallet } from "@/lib/server/backend";
import { limitWallet } from "@/lib/server/rate-limit";
import { dbRateLimitStore } from "@/lib/server/rate-limit-store";

/**
 * POST /api/chat { messages: [{ role, text, untrusted?, card? }] }
 *   -> { kind: "answer" | "failed", text, untrusted, research, tools, wallet }
 *   or { kind: "failed", error, code }
 *
 * Only on Base Sepolia (CHAT_ON, from the app's CHAIN_ID): anywhere else it answers 403 code "off" first.
 * The header x-stackday-chat must name this version (lib/chat/version.ts): a page from before an update
 * is asked to refresh, before any limit or model call. A message that is a command is refused the same
 * way: the app answers those itself.
 *
 * The chat assistant (docs/features/CHAT-AND-GIFTS.md, section 1). Needs the wallet sign-in session
 * and is limited per wallet. The model gets read tools for the signed-in wallet's own data and answers in
 * text. It has no action tool and this response has no field for an action: cards are built in the
 * browser, in code, from what the person types. Nothing here signs, sends or holds a key.
 */
export const maxDuration = 60;

export async function POST(request: Request) {
  // Test network only (issue #108), checked first: no limit, no database, no model on any other network.
  if (!CHAT_ON) return json({ kind: "failed", error: CHAT_OFF, code: "off" }, 403);
  if (!currentClient(request.headers.get(CHAT_HEADER))) return json({ kind: "failed", error: "Stackday was updated. Refresh the page.", code: "refresh" }, 409);
  if (!configured()) return notConfigured();
  const wallet = sessionWallet(request);
  if (!wallet) return needSignIn();
  if (!process.env.ANTHROPIC_API_KEY) return json({ kind: "failed", error: "The assistant is not switched on for this site yet.", code: "setup" }, 503);

  const parsed = chatBody.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return json({ kind: "failed", error: "That message could not be read.", code: "bad_message" }, 400);
  const history: ChatTurn[] = parsed.data.messages;
  if (isCommandText(history[history.length - 1].text))
    return json({ kind: "failed", error: "Commands are answered by the app, not the assistant. Type it again with the / first.", code: "command" }, 409);

  let outage = false;
  const limited = await limitWallet({
    wallet,
    secret: process.env.SESSION_SECRET || process.env.SUPABASE_JWT_SECRET || "",
    store: dbRateLimitStore,
    now: new Date(),
    onError: (e) => {
      outage = true;
      console.error("chat rate limit unavailable:", e instanceof Error ? e.message : e);
    },
  });
  if (limited.limited) {
    const { status, code, message } = limitError({ rule: limited.rule, retryAfter: limited.retryAfter, outage });
    return json({ kind: "failed", error: message, code }, status, { "Retry-After": String(limited.retryAfter) });
  }

  let snap: Snapshot | null = null;
  try {
    snap = await readSnapshot(wallet as Address);
  } catch (e) {
    console.error("chat chain read failed:", e instanceof Error ? e.message.slice(0, 120) : e);
  }
  const noChain = "Could not read the chain right now. Say so.";

  try {
    const result = await runChat({
      history,
      portfolio: snap ? portfolioText(snap) : undefined,
      create: createMessage,
      read: {
        portfolio: async () => (snap ? portfolioText(snap) : noChain),
        loan: async (asset) => (snap ? loanText(snap, asset) : noChain),
        prices: async (assets) => (snap ? pricesText(snap, assets) : noChain),
        weekly: async (asset) => {
          if (researchFlags().paywallEnabled) return { text: "The weekly report is behind the research paywall. Point the person to the Research page.", notes: [] };
          // Approved reports only: never a draft, never the sample.
          const found = await supabaseStore(db()).latestWeekly(true);
          return weeklyAnswer(found?.approved ? found.report : null, asset);
        },
        explain: (topic) => explanations(snap?.fees)[topic],
      },
    });
    // Log: tool calls only. No wallet, no message text, no keys.
    console.info("chat turn", JSON.stringify({ kind: result.kind, tools: result.log, untrusted: result.untrusted }));
    // Names of the read tools that ran (fixed list only), so the dock can pick follow-up chips in code.
    const tools = [...new Set(result.log.filter((l) => l.ok && (READ_TOOL_NAMES as readonly string[]).includes(l.tool)).map((l) => l.tool))];
    return json({ kind: result.kind, text: result.text, untrusted: result.untrusted, research: result.research, tools, wallet });
  } catch (e) {
    const { status, code, message } = chatError(e);
    console.error("chat model call failed:", status, code, e instanceof Error ? e.name : "error");
    return json({ kind: "failed", error: message, code }, status);
  }
}
