import { limitService } from "@/lib/cow/live";
import { COW_CLOSED, cowLimitsClosedReason } from "@/lib/cow/gate";
import { clientOf, reply } from "../reply";

/**
 * GET  /api/cow/limit?owner=0x...   The wallet's Stackday limit orders at CoW Protocol (Base).
 * POST /api/cow/limit { owner, sellToken, buyToken, receiver, sellAmount, buyAmount, validTo }   Place one order.
 *
 * An order placed here does nothing until the owner's wallet pre-signs it on chain. See lib/cow/limitServer.ts.
 */
const closed = () => {
  const reason = cowLimitsClosedReason();
  if (!reason) return null;
  const c = COW_CLOSED[reason];
  return reply({ status: c.status, body: { ok: false, reason, error: c.error.replace("CoW recurring buys", "CoW limit orders") } });
};

export async function GET(request: Request) {
  const off = closed();
  if (off) return off;
  return reply(await limitService.list(new URL(request.url).searchParams.get("owner"), clientOf(request)));
}

export async function POST(request: Request) {
  const off = closed();
  if (off) return off;
  const text = await request.text().catch(() => "");
  if (text.length > 2_000) return reply({ status: 413, body: { ok: false, error: "Too large." } });
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    return reply({ status: 400, body: { ok: false, error: "Send JSON." } });
  }
  return reply(await limitService.place(body, clientOf(request)));
}
