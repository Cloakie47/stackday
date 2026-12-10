import { ASSETS } from "@/lib/contracts";
import { FEATURES, NETWORK, deploymentProblem } from "@/lib/network";
import { routeAssets, type RouteAsset } from "@/lib/routes/core";
import { failMessage, statusFor, type Fail, type FailReason } from "@/lib/routes/service";

/** Assets routes may be fetched for: the mainnet deployment list only, with each asset's own decimals. */
export const assets = (): RouteAsset[] => routeAssets(NETWORK.deployment, (s) => ASSETS.find((a) => a.symbol === s)?.decimals);

/** Why this network answers no routes at all, or null. */
export function closedReason(): FailReason | null {
  if (!NETWORK.isMainnet) return "testnet";
  if (!FEATURES.aggregatorBuys) return "off";
  // Before the real deployment the file only holds placeholders: no routes (the route would be a free quote proxy).
  if (deploymentProblem() !== null) return "not_deployed";
  return null;
}

export function reply(body: { ok: boolean; reason?: FailReason }, cacheSeconds = 0) {
  const status = statusFor(body);
  const h: Record<string, string> = { "Cache-Control": body.ok && cacheSeconds > 0 ? `private, max-age=${cacheSeconds}` : "no-store" };
  if (status === 429) h["Retry-After"] = "5";
  return Response.json(body, { status, headers: h });
}

export const failReply = (reason: FailReason, message?: string) => {
  const body: Fail = { ok: false, reason, message: message ?? failMessage(reason) };
  return reply(body);
};
