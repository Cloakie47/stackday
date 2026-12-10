import { parseListRequest } from "@/lib/routes/core";
import { routesService } from "@/lib/routes/live";
import { clientIp } from "@/lib/server/rate-limit";
import { assets, closedReason, failReply, reply } from "./shared";

/**
 * GET /api/routes?asset=AAPLc&amount=100000000[&side=sell]   (a sell amount is in the asset's own units)
 *
 * Routes for a one-time buy from several aggregators (LI.FI with its tools, KyberSwap, Velora), best first. Base
 * mainnet only, and only once the mainnet deployment file is real. Nothing about the person is sent: these are
 * address-free quotes. Pick one, then POST /api/routes/build. Failures are never cached. See lib/routes.
 */
export async function GET(request: Request) {
  const closed = closedReason();
  if (closed) return failReply(closed);
  const list = assets();
  if (list.length === 0) return failReply("unavailable");
  const parsed = parseListRequest(new URL(request.url).searchParams, list);
  if (!parsed.ok) return failReply("bad_request", parsed.message);
  const client = clientIp(request.headers, { VERCEL: process.env.VERCEL });
  return reply(await routesService.list(parsed.asset, parsed.amount, client, parsed.side), 5);
}
