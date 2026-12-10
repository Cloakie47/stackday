import { parseBuildRequest, MAX_PAYLOAD_CHARS } from "@/lib/routes/core";
import { routesService } from "@/lib/routes/live";
import { clientIp } from "@/lib/server/rate-limit";
import { assets, closedReason, failReply, reply } from "../shared";

/**
 * POST /api/routes/build  { asset, amount, account, vault, provider, tool, payload }
 *
 * Builds the transaction for the ONE route the person picked, with their wallet as sender and their own Stackday
 * vault as receiver (checked against VaultFactory). The answer passed the router allowlist and the other checks in
 * lib/routes/core.ts; the browser checks it again and simulates it before the wallet opens. Never cached.
 */
export async function POST(request: Request) {
  const closed = closedReason();
  if (closed) return failReply(closed);
  const raw = await request.text().catch(() => "");
  if (raw.length === 0 || raw.length > MAX_PAYLOAD_CHARS + 2_000) return failReply("bad_request");
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return failReply("bad_request");
  }
  const parsed = parseBuildRequest(body, assets());
  if (!parsed.ok) return failReply("bad_request", parsed.message);
  const client = clientIp(request.headers, { VERCEL: process.env.VERCEL });
  return reply(await routesService.build(parsed, client));
}
