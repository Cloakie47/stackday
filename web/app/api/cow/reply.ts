import { clientIp } from "@/lib/server/rate-limit";
import { COW_CLOSED, cowClosedReason } from "@/lib/cow/gate";
import type { CowReply } from "@/lib/cow/server";

/**
 * CoW recurring buys exist on Base mainnet only, with the cowRecurring feature on and a real deployment file.
 * Otherwise these routes answer testnet / off (404) or not_deployed (503), like /api/routes.
 */
export const cowUnavailable = () => {
  const reason = cowClosedReason();
  if (!reason) return null;
  const c = COW_CLOSED[reason];
  return reply({ status: c.status, body: { ok: false, reason, error: c.error } });
};

export const clientOf = (request: Request) => clientIp(request.headers, { VERCEL: process.env.VERCEL });

/** Only a real answer may be cached (and only app data, whose content never changes). Failures never are. */
export function reply(r: CowReply) {
  const headers: Record<string, string> = { "Cache-Control": r.status === 200 && r.cacheable ? "public, max-age=300, s-maxage=3600" : "no-store" };
  if (r.status === 429) headers["Retry-After"] = "10";
  return Response.json(r.body, { status: r.status, headers });
}
