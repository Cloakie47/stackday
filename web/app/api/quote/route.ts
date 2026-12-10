import { ASSETS } from "@/lib/contracts";
import { NETWORK, deploymentProblem } from "@/lib/network";
import { failMessage, parseRequest, quoteAssets, statusFor, type QuoteFail, type QuoteResponse } from "@/lib/quote/market";
import { quoteService } from "@/lib/quote/live";
import { clientIp } from "@/lib/server/rate-limit";

/**
 * GET /api/quote?asset=AAPLc&amount=100000000[&compare=1][&exact=1]
 *
 * The market price of a buy: what the pool our contract is fixed to would give right now for `amount` USDC
 * (6 decimals), read by a simulated swap. Base mainnet only, and only once the mainnet deployment file is real
 * (not the placeholder). `compare=1` adds a reference row with what LI.FI (Jumper) and Relay quote, including
 * their own fees. `exact=1` is the claim button asking for the exact amount (a buy floor needs it); everything
 * else is answered for the amount snapped to about 0.1%. Public data only, no keys, nothing is sent.
 *
 * Only a real quote is HTTP 200 and cacheable. Busy (429), unavailable (503) and the other failures are never
 * cached, here or by a CDN. See lib/quote/market.ts and service.ts for the rules (allowlist, amount limits, 3%
 * oracle check, cache, per-client and global caps, deadline).
 */
const assets = () => quoteAssets(NETWORK.deployment, (s) => ASSETS.find((a) => a.symbol === s)?.decimals);

function reply(body: QuoteResponse | QuoteFail, exact = false) {
  const status = statusFor(body);
  // Only a fresh, snapped, real quote may sit in a shared cache. Exact amounts, stale stand-ins and every failure never do.
  const cacheable = body.ok && !body.stale && !exact;
  const h: Record<string, string> = { "Cache-Control": cacheable ? "public, max-age=0, s-maxage=10, stale-while-revalidate=20" : "no-store" };
  if (status === 429) h["Retry-After"] = "5";
  return Response.json(body, { status, headers: h });
}

export async function GET(request: Request) {
  const fail = (reason: QuoteFail["reason"], message?: string) => reply({ ok: false, reason, message: message ?? failMessage(reason), quotedAt: Date.now() });
  if (!NETWORK.isMainnet) return fail("testnet");
  // Before the real deployment the file only holds placeholders: no quotes (the route would be a free quote proxy).
  if (deploymentProblem() !== null) return fail("not_deployed");
  const list = assets();
  if (list.length === 0) return fail("unavailable");
  const parsed = parseRequest(new URL(request.url).searchParams, list);
  if (!parsed.ok) return fail("bad_request", parsed.message);
  const client = clientIp(request.headers, { VERCEL: process.env.VERCEL });
  const answer = await quoteService.quote(parsed.asset, parsed.usdcIn, parsed.compare, { exact: parsed.exact, client });
  return reply(answer, parsed.exact);
}
