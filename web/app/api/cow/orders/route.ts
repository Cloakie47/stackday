import { cowService } from "@/lib/cow/live";
import { clientOf, cowUnavailable, reply } from "../reply";

/**
 * GET /api/cow/orders?owner=0x...    The wallet's CoW TWAP orders on Base (CoW's programmatic orders indexer).
 * GET /api/cow/orders?eventId=123...  The latest parts of one of them.
 *
 * Fixed queries only; the visitor supplies a checked address or event id. See lib/cow/server.ts.
 */
export async function GET(request: Request) {
  const off = cowUnavailable();
  if (off) return off;
  const q = new URL(request.url).searchParams;
  const client = clientOf(request);
  if (q.has("eventId")) return reply(await cowService.parts(q.get("eventId"), client));
  return reply(await cowService.plans(q.get("owner"), client));
}
