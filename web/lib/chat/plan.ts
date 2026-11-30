import type { Address } from "../contracts.ts";
import { buildPlan, type BuildContext, type BuildResult } from "./buildCalls.ts";
import type { Intent } from "./intent.ts";

/**
 * The one path from an intent to a card. usePlan calls it when a card is first shown AND when the
 * person presses "Refresh numbers" on an expired card: same stored intent, fresh chain reads, a fresh
 * expiry, and buildPlan's own limits (the card caps, the checkCalls allowlist, the receiver set to the
 * connected wallet or the one resolved recipient). No model call and no /api/chat request is involved in a refresh.
 */

/** The parts of usePortfolio the card needs (a Portfolio fits). */
export type PortfolioForCard = Pick<BuildContext, "vault" | "predictedVault" | "positions" | "borrowCapBps" | "walletUsdc" | "routerAllowance"> & {
  /** Idle USDC in the vault. */
  vaultUsdc?: bigint;
  /** Which portfolio reads arrived (usePortfolio). A card is never built on a number that failed to load. */
  known?: { wallet: boolean; allowance: boolean; vault: boolean; positions: boolean; plans: boolean };
  /** Reads of the portfolio that failed (usePortfolio). */
  unread?: ReadonlySet<string>;
};

/** Every card reads balances, loans, plans or the approval: refuse while any of them is missing (issue #108). */
export const NOT_LOADED_REASON = "Could not load your balances just now, so no card was made. Try again in a moment.";
const ready = (p: PortfolioForCard) => !p.known || (p.known.wallet && p.known.allowance && p.known.vault && p.known.positions && p.known.plans);

/** What usePlan reads from the chain (and the people lookup) for one intent. */
export type CardReads = {
  quotes: BuildContext["quotes"];
  /** The intent's asset allowance to the vault and to the sell desk. */
  toVault: bigint;
  toDesk: bigint;
  vaultUsdcAllowance: bigint;
  /** USDC allowance to SipRouter read for this card: null when that read failed, undefined when not read. */
  routerAllowance?: bigint | null;
  earning?: BuildContext["earning"];
  yieldAdapter?: Address;
  recipient?: BuildContext["recipient"];
  gift?: BuildContext["gift"];
  /** Fees read from the contracts for this card. */
  fees?: BuildContext["fees"];
  /** Names of these reads that failed. */
  unread?: readonly string[];
};

export function makeCard(intent: Intent, p: PortfolioForCard, me: Address, reads: CardReads, nowSec: number): BuildResult {
  if (!ready(p) || reads.routerAllowance === null) return { ok: false, reason: NOT_LOADED_REASON };
  return buildPlan(intent, {
    me,
    vault: p.vault,
    predictedVault: p.predictedVault,
    positions: p.positions,
    borrowCapBps: p.borrowCapBps,
    walletUsdc: p.walletUsdc,
    routerAllowance: reads.routerAllowance ?? p.routerAllowance,
    vaultUsdc: p.vaultUsdc,
    vaultUsdcAllowance: reads.vaultUsdcAllowance,
    assetAllowance: { toVault: reads.toVault, toDesk: reads.toDesk },
    quotes: reads.quotes,
    nowSec,
    earning: reads.earning,
    yieldAdapter: reads.yieldAdapter,
    recipient: reads.recipient,
    gift: reads.gift,
    fees: reads.fees,
    unread: new Set([...(p.unread ?? []), ...(reads.unread ?? [])]),
  });
}
