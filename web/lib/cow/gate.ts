/**
 * Whether the CoW proxy (/api/cow) answers at all on this build. Same order as /api/routes (app/api/routes/shared.ts):
 * Base mainnet only, the cowRecurring feature on, and a real deployment file (before deployment the proxy would be a
 * free relay to CoW for anyone). Pure, tested in redteam-agg.test.ts.
 */
import { NETWORK, deploymentProblem, type Network } from "../network.ts";

export type CowClosedReason = "testnet" | "off" | "not_deployed";

export function cowClosedReason(net: Network = NETWORK): CowClosedReason | null {
  if (!net.isMainnet) return "testnet";
  if (!net.features.cowRecurring) return "off";
  if (deploymentProblem(net) !== null) return "not_deployed";
  return null;
}

/** Same as cowClosedReason, for limit orders (the cowLimits switch). */
export function cowLimitsClosedReason(net: Network = NETWORK): CowClosedReason | null {
  if (!net.isMainnet) return "testnet";
  if (!net.features.cowLimits) return "off";
  if (deploymentProblem(net) !== null) return "not_deployed";
  return null;
}

export const COW_CLOSED: Record<CowClosedReason, { status: number; error: string }> = {
  testnet: { status: 404, error: "CoW recurring buys run on Base mainnet only." },
  off: { status: 404, error: "CoW recurring buys are switched off." },
  not_deployed: { status: 503, error: "Stackday is not deployed on Base mainnet yet." },
};
