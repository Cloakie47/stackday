import { decodeFunctionData, type Abi } from "viem";
import { vaultAbi } from "./abis.ts";
import { NETWORK, priceUsable, type Network } from "./network.ts";

/**
 * Mainnet pilot rules the app applies on top of the contracts (issue #114). Pure functions, unit tested in
 * pilot.test.ts. On Base Sepolia (`net.pilot` null) every function here allows everything, so testnet is unchanged.
 * These are app rules only: a person calling the contracts directly is not bound by them.
 */

const WAD = 10n ** 18n;

/** One lending market as the Borrow screen sees it. */
export type PilotLeg = {
  /** Debt at which this market liquidates the vault (USDC, 6 decimals). */
  maxDebt: bigint;
  /** USDC owed in this market. */
  debt: bigint;
  /** USDC the market can still lend right now (its free liquidity). Undefined: not read yet. */
  liquidity?: bigint;
  /** When this asset's price feed last updated (seconds). */
  priceUpdatedAt?: bigint;
  /** True when this leg has collateral or debt, so its price matters for a new loan. */
  exposed: boolean;
};

export type BorrowRoom = {
  /** Most USDC the app will offer to borrow now. null: no pilot limit (testnet). */
  room: bigint | null;
  /** Why the room is zero, in words for the person. */
  reason?: string;
  /** Free liquidity across the markets (USDC), for "available to borrow in this market". */
  marketFree?: bigint;
};

const min = (a: bigint, b: bigint) => (a < b ? a : b);

/**
 * The most a wallet may newly borrow on the mainnet pilot: the smallest of (1) the share of the liquidation
 * line allowed by both the vault's own cap and the pilot cap, (2) the per-wallet total, (3) the markets' free
 * liquidity. Zero while the kill switch is on, while any exposed market's price is older than the price age
 * (market closed, a Monday gap can liquidate), or while a market's liquidity is unknown.
 */
export function pilotBorrowRoom(legs: PilotLeg[], vaultCapBps: bigint, nowS: number, net: Network = NETWORK): BorrowRoom {
  const pilot = net.pilot;
  if (!pilot) return { room: null };
  const marketFree = legs.every((l) => l.liquidity !== undefined) ? legs.reduce((a, l) => a + (l.liquidity ?? 0n), 0n) : undefined;
  if (pilot.paused) return { room: 0n, marketFree, reason: "New borrows are paused on this pilot. Repay and withdraw still work." };
  if (legs.some((l) => l.exposed && !priceUsable(l.priceUpdatedAt, nowS, net)))
    return {
      room: 0n,
      marketFree,
      reason: "The stock price is older than 26 hours (the market is closed), so new borrows are off until it updates.",
    };
  if (marketFree === undefined) return { room: 0n, reason: "The market's free liquidity could not be read. Try again in a moment." };
  const capBps = min(vaultCapBps, pilot.maxCapBps);
  let capRoom = 0n;
  for (const l of legs) {
    const limit = (l.maxDebt * capBps) / 10_000n;
    const room = limit > l.debt ? limit - l.debt : 0n;
    capRoom += min(room, l.liquidity ?? 0n);
  }
  const totalDebt = legs.reduce((a, l) => a + l.debt, 0n);
  const walletRoom = pilot.walletDebtCapUsdc > totalDebt ? pilot.walletDebtCapUsdc - totalDebt : 0n;
  const room = min(min(capRoom, walletRoom), marketFree);
  let reason: string | undefined;
  if (room === 0n) {
    if (marketFree === 0n) reason = "The lending market has no USDC free to lend right now.";
    else if (walletRoom === 0n) reason = "You have reached this pilot's borrow limit per wallet.";
    else reason = "Lock more collateral to borrow.";
  }
  return { room, marketFree, reason };
}

/** Health a loan would have at a share of the liquidation line (WAD): 50% of the line is health 2.0. */
export const healthAtCapBps = (capBps: bigint) => (10_000n * WAD) / capBps;

/**
 * Contract functions that add new money or risk. Refused while the pilot kill switch is on. Not listed, so always
 * allowed: claim, repay, withdraw, removeCollateral, withdrawUnallocated, and what makes a loan safer (adding
 * collateral, lowering the borrow cap, setting or turning off the emergency rule). Releasing a due payday of an
 * existing schedule (runSchedule) stays allowed too: it pays salary already funded in the treasury.
 */
const NEW_RISK = new Set(["deposit", "depositAndCreateRun", "createRun", "createSchedule", "borrow", "earn", "invest", "setPlan"]);
/** A payday plan is new risk only when it is switched on (an empty plan or 0 bps turns it off). */
const isPlanOn = (name: string, args: readonly unknown[]) =>
  (name === "setSipPlanMany" && Array.isArray(args[0]) && args[0].length > 0) || (name === "setSipPlan" && BigInt((args[1] as number | bigint) ?? 0) > 0n);

type CallLike = { functionName: string; args?: readonly unknown[]; abi?: Abi | readonly unknown[] };

/** The function names a call runs, looking inside a vault `multicall`. */
function innerNames(c: CallLike): { name: string; args: readonly unknown[] }[] {
  if (c.functionName !== "multicall") return [{ name: c.functionName, args: c.args ?? [] }];
  const data = (c.args?.[0] as readonly `0x${string}`[] | undefined) ?? [];
  return data.map((d) => {
    try {
      const r = decodeFunctionData({ abi: vaultAbi as Abi, data: d });
      return { name: r.functionName, args: (r.args ?? []) as readonly unknown[] };
    } catch {
      return { name: "unknown", args: [] };
    }
  });
}

/**
 * Why a batch of calls must not be sent on the pilot, or null. Checked in useTx before any wallet prompt:
 * with the kill switch on, anything that adds new money or risk (claim, repay, withdraw stay allowed);
 * always, a borrow cap above the pilot's share of the liquidation line; anything unreadable inside a multicall.
 */
export function pilotRefusal(calls: CallLike[], net: Network = NETWORK): string | null {
  const pilot = net.pilot;
  if (!pilot) return null;
  for (const c of calls) {
    for (const { name, args } of innerNames(c)) {
      if (name === "unknown") return "This batch could not be checked against the pilot rules.";
      if (name === "setBorrowCapBps" && (args[0] === undefined || BigInt(args[0] as number | bigint) > pilot.maxCapBps))
        return `This pilot keeps loans at or below ${Number(pilot.maxCapBps) / 100}% of the liquidation line.`;
      if (pilot.paused && (NEW_RISK.has(name) || isPlanOn(name, args))) return "New deposits, borrows and buys are paused on this pilot. Claim, repay and withdraw still work.";
    }
  }
  return null;
}
