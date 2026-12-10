import { assetForUsdc } from "./format.ts";
import { NETWORK, priceUsable, type Network } from "./network.ts";
import { FLOOR_MAX_QUOTE_AGE_S, FLOOR_TOLERANCE_BPS } from "./quote/market.ts";

/** A buy at claim refuses to fill more than 1% below the oracle amount (same rule as the Invest page). */
export const BUY_SLIPPAGE_BPS = 100n;

/** A market answer for exactly `netUsdc` (lib/quote/client.ts `marketForFloor`): tokens the pool would give, and when (seconds). */
export type MarketQuote = { out: bigint; atS: number };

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
  market?: MarketQuote,
): bigint | null {
  if (!priceUsable(updatedAt, nowS, net)) return null;
  if (!price || price <= 0n) return net.maxPriceAgeS === null ? 0n : null;
  let floor = (assetForUsdc(netUsdc, price, decimals) * (10_000n - slippageBps)) / 10_000n;
  // A fresh market answer can only RAISE the floor, never lower it: the oracle rule above stays the minimum.
  // This is a best-effort app-side layer, not a guarantee. It applies only when a fresh (under 60 s) EXACT pool quote
  // arrives in time and is within 3% of a fresh oracle (the server checks that). It does nothing when the oracle is
  // over 26 hours old (the buy is skipped anyway), when the pool is more than 3% from the oracle, when the quote
  // fails or times out (the floor then stays on the oracle rule), or for direct contract calls. The on-chain price
  // guard (#117, #118) is the real fix. If the price moves more than 0.5% before the block, the buy is skipped
  // and the share is paid in USDC.
  if (market && market.out > 0n && nowS - market.atS >= -60 && nowS - market.atS <= FLOOR_MAX_QUOTE_AGE_S) {
    const fromMarket = (market.out * (10_000n - FLOOR_TOLERANCE_BPS)) / 10_000n;
    if (fromMarket > floor) floor = fromMarket;
  }
  // On mainnet a buy too small to have a non-zero floor is refused rather than sent with minOut 0.
  return floor === 0n && net.maxPriceAgeS !== null ? null : floor;
}
