import { assetForUsdc } from "./format.ts";
import { NETWORK, priceUsable, type Network } from "./network.ts";
import type { QuoteResponse } from "./quote/market.ts";

/**
 * Pure rules behind the Payday page's warnings (tested in paydayNotices.test.ts). No React, no network calls.
 *
 * Payroll on Base mainnet refuses a buy at claim (issue #117, `_guardedMinOut` in src/Payroll.sol) when the oracle
 * price is older than `maxPriceAge` (26 hours) or when the swap would give less than the oracle amount minus
 * `maxBuySlippageBps`. A refused buy is paid in USDC (SipSkipped). The app does not read `maxBuySlippageBps` and the
 * deployment file does not record it, so this constant mirrors PAYROLL_BUY_SLIPPAGE_BPS = 50 in
 * script/DeployMainnet.s.sol and script/DeployMainnetFull.s.sol (immutable once deployed). The testnet Payroll is
 * deployed with no price adapter and a guard of 0 (script/Deploy.s.sol), so there is no guard there.
 */
export const MAINNET_BUY_GUARD_BPS = 50;

/** The price guard in basis points on this network, or null where Payroll has none (Base Sepolia). */
export function buyGuardBps(net: Network = NETWORK): number | null {
  return net.isMainnet ? MAINNET_BUY_GUARD_BPS : null;
}

/** "0.5%" for 50 bps. */
export function guardPctText(bps: number): string {
  return `${Number((bps / 100).toFixed(2))}%`;
}

/**
 * True when Payroll would refuse this buy because the market costs more than the guard above the oracle. Mirrors
 * `_guardedMinOut`: skipped when the pool's amount is strictly below the oracle amount less `guardBps`. Uses the
 * quote's own amount, output and oracle price together. Only a fresh quote with a fresh oracle counts (an old oracle
 * is the weekend case, handled by `marketClosed`). A quote rejected for being over 3% from the oracle also means a
 * skip when the market is the costlier side.
 */
export function guardSkips(q: QuoteResponse | undefined, decimals: number, guardBps: number | null): boolean {
  if (!q || guardBps === null) return false;
  if (!q.ok) return q.reason === "far_from_oracle" && !!q.oracle && !q.oracle.old && q.oracle.gapBps !== null && q.oracle.gapBps > guardBps;
  if (q.stale || q.oracle.old || q.oracle.future) return false;
  const oracle = BigInt(q.oracle.price || "0");
  const usdcIn = BigInt(q.usdcIn || "0");
  const out = BigInt(q.out || "0");
  if (oracle <= 0n || usdcIn <= 0n || out <= 0n) return false;
  const floor = (assetForUsdc(usdcIn, oracle, decimals) * BigInt(10_000 - guardBps)) / 10_000n;
  return out < floor;
}

/**
 * True when a known price is too old to buy with: on mainnet stock feeds stop from Friday close to Monday open
 * (gaps of about 58 hours), so the price passes the 26 hour limit. A missing, zero or future price is not "closed".
 */
export function marketClosed(updatedAt: bigint | number | undefined, nowS: number, net: Network = NETWORK): boolean {
  if (updatedAt === undefined || updatedAt === null || net.maxPriceAgeS === null) return false;
  const t = Number(updatedAt);
  if (!Number.isFinite(t) || t <= 0 || t > nowS + 60) return false;
  return !priceUsable(updatedAt, nowS, net);
}

/** "A", "A and B", "A, B and C". */
export function listNames(names: readonly string[]): string {
  const u = [...new Set(names)];
  if (u.length <= 1) return u[0] ?? "";
  return `${u.slice(0, -1).join(", ")} and ${u[u.length - 1]}`;
}

export function weekendLine(names: readonly string[]): string {
  return `Stock prices pause while US markets are closed (weekends and holidays). Buys of ${listNames(names)} at this claim are paid to you in USDC instead.`;
}

export function guardLine(name: string, bps: number): string {
  return `${name} costs more than ${guardPctText(bps)} above its reference price right now, so its share is paid in USDC.`;
}

export function noPriceLine(names: readonly string[]): string {
  return `No usable price for ${listNames(names)} right now, so ${names.length > 1 ? "those buys are" : "that buy is"} paid to you in USDC.`;
}
