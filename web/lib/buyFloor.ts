import { assetForUsdc } from "./format.ts";
import { NETWORK, priceUsable, type Network } from "./network.ts";

/** A buy at claim refuses to fill more than 1% below the oracle amount (same rule as the Invest page). */
export const BUY_SLIPPAGE_BPS = 100n;

/**
 * The least amount of an asset a buy may return (its `minOut`): what `netUsdc` buys at the oracle price,
 * less `slippageBps`. Returns null when the price may not be used, and the buy must then not be sent:
 * on Base mainnet a missing price, or one older than 26 hours (market closed) or from the future.
 * On Base Sepolia it behaves as before: any price is used, and a missing price gives 0.
 */
export function buyFloor(
  netUsdc: bigint,
  price: bigint | undefined,
  updatedAt: bigint | undefined,
  decimals: number,
  nowS: number,
  net: Network = NETWORK,
  slippageBps: bigint = BUY_SLIPPAGE_BPS,
): bigint | null {
  if (!priceUsable(updatedAt, nowS, net)) return null;
  if (!price || price <= 0n) return net.maxPriceAgeS === null ? 0n : null;
  const floor = (assetForUsdc(netUsdc, price, decimals) * (10_000n - slippageBps)) / 10_000n;
  // On mainnet a buy too small to have a non-zero floor is refused rather than sent with minOut 0.
  return floor === 0n && net.maxPriceAgeS !== null ? null : floor;
}
