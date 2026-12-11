/**
 * Small pure helpers for the Borrow panel (components/collateral-basket.tsx). Unit tested in borrowPanel.test.ts.
 */

/** A one-line message for the panel's reserved message slot. */
export type PanelMessage = { text: string; tone: "danger" | "warn" | "muted" };

/** The most important message: the first one that is set. Callers list them in priority order. */
export function firstMessage(list: (PanelMessage | false | null | undefined)[]): PanelMessage | undefined {
  for (const m of list) if (m) return m;
  return undefined;
}

/** Under this much free USDC (6 decimals) a market is flagged "Low liquidity": $1,000. */
export const LOW_LIQUIDITY_USDC = 1_000_000_000n;

/** True when a market's free USDC is known and under LOW_LIQUIDITY_USDC. */
export const isLowLiquidity = (liquidity: bigint | undefined) => liquidity !== undefined && liquidity < LOW_LIQUIDITY_USDC;

/**
 * Tokens to lock for one asset. `max` means "lock everything free": the dollar field shows cents, but the whole
 * free token amount is locked, so no dust is left behind. Otherwise the wanted amount, capped at what is free.
 */
export function lockAmountOf(wanted: bigint, free: bigint, max: boolean): bigint {
  if (max) return free;
  return wanted > free ? free : wanted;
}

/** Caps a borrow offer at the markets' total free USDC when every market's liquidity is known. */
export function capAtLiquidity(amount: bigint, liquidity: (bigint | undefined)[]): bigint {
  if (liquidity.length === 0 || liquidity.some((l) => l === undefined)) return amount;
  const total = liquidity.reduce<bigint>((a, l) => a + (l ?? 0n), 0n);
  return amount < total ? amount : total;
}
