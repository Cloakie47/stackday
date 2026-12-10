/**
 * The numbers of a CoW recurring buy (a TWAP order): how many buys, when, how much each, and the price cap.
 * Pure functions, unit tested in plan.test.ts.
 */
import { nextSlot } from "../slots.ts";
import type { Address, Hex } from "./constants.ts";

/** Least USDC per buy (6 decimals). A Stackday product rule (founder decision), not a CoW Protocol rule. */
// One minimum for every recurring path, defined once in actions.ts (5 USDC, founder decision).
export { MIN_RECURRING_USDC } from "../actions.ts";
import { MIN_RECURRING_USDC } from "../actions.ts";

/** Default headroom above today's price: a buy is skipped if the price is more than 15% above it. */
export const DEFAULT_HEADROOM_BPS = 1500;
/** Headroom limits the UI accepts. */
export const MIN_HEADROOM_BPS = 100;
export const MAX_HEADROOM_BPS = 5000;

/** Every buy is placed at 11:00 New York time on the chosen weekday (lib/slots.ts). */
export const COW_SLOT_TIME = "11:00";

/**
 * How long each buy stays open: 4 hours from its start (the TWAP `span`).
 *
 * Why not 0 (open for the whole interval)? With span 0 a weekly buy that misses its price would stay open all week and
 * could fill at night or at the weekend, when the stock's real market is closed and on-chain prices drift. Then the
 * promise "if the price is above $X when a buy is due, that buy is skipped" would not hold, and a buy could land days
 * after its slot.
 *
 * Why 4 hours? The interval is a fixed number of seconds, so when New York changes between winter and summer time a
 * slot moves by one hour (11:00 becomes 10:00 or 12:00). 11:00 + 4 h ends at 15:00, and even shifted by an hour the
 * window (10:00 to 14:00, or 12:00 to 16:00) stays inside market hours (9:30 to 16:00). It still leaves solvers hours
 * to fill. A buy that is not filled inside its window is skipped; the next one runs on schedule.
 */
export const TWAP_SPAN_S = 4 * 3600;

export const COW_FREQUENCIES = [
  { value: "7", label: "Weekly", days: 7 },
  { value: "14", label: "Every 2 weeks", days: 14 },
  { value: "28", label: "Every 4 weeks", days: 28 },
] as const;

/** "How long" choices in weeks. No "until I stop": that would need an unlimited approval. */
export const COW_DURATIONS = [
  { value: "4", label: "4 weeks", weeks: 4 },
  { value: "12", label: "12 weeks", weeks: 12 },
  { value: "26", label: "26 weeks", weeks: 26 },
  { value: "52", label: "1 year", weeks: 52 },
] as const;

/** Number of buys a plan makes: one per interval inside the chosen length, counting the first. */
export function buyCount(weeks: number, intervalDays: number): number {
  if (!Number.isInteger(weeks) || !Number.isInteger(intervalDays) || weeks <= 0 || intervalDays <= 0) return 0;
  return Math.floor((weeks * 7) / intervalDays);
}

/** The "how long" choices that give at least 2 buys at this frequency (a TWAP needs n > 1). */
export function durationOptions(intervalDays: number) {
  return COW_DURATIONS.filter((d) => buyCount(d.weeks, intervalDays) >= 2);
}

/** Price cap (USDC per token, 8 decimals, the format of lib/format.ts fmtPrice): today's price plus the headroom. */
export function priceCap(referencePrice: bigint, headroomBps: number): bigint {
  if (referencePrice <= 0n) throw new Error("price must be above zero");
  if (!Number.isInteger(headroomBps) || headroomBps < 0) throw new Error("bad headroom");
  return (referencePrice * BigInt(10_000 + headroomBps)) / 10_000n;
}

/**
 * Least tokens one buy must return (the TWAP `minPartLimit`, the part order's buyAmount) so that a buy never pays
 * more than `cap` per token. Rounded UP: the effective most-paid price is then at or below the cap, so the UI sentence
 * "if the price is above $cap, that buy is skipped" is exact.
 * tokens = usdc (6 dec) * 10^(decimals + 2) / price (8 dec).
 */
export function minPartLimitFor(partSellAmount: bigint, cap: bigint, tokenDecimals: number): bigint {
  if (partSellAmount <= 0n || cap <= 0n) throw new Error("amount and cap must be above zero");
  if (!Number.isInteger(tokenDecimals) || tokenDecimals < 0 || tokenDecimals > 36) throw new Error("bad decimals");
  const num = partSellAmount * 10n ** BigInt(tokenDecimals + 2);
  return (num + cap - 1n) / cap;
}

/** The TWAP order data (TWAPOrder.Data in composable-cow). */
export type TwapData = {
  sellToken: Address;
  buyToken: Address;
  receiver: Address;
  partSellAmount: bigint;
  minPartLimit: bigint;
  t0: bigint;
  n: bigint;
  t: bigint;
  span: bigint;
  appData: Hex;
};

const UINT32_MAX = 2n ** 32n - 1n;
const YEAR_S = 365n * 86_400n;
const ZERO = "0x0000000000000000000000000000000000000000";

/** The same checks as TWAPOrder.validate on-chain. Null when valid, else the failed rule. */
export function validateTwap(d: Omit<TwapData, "appData">): string | null {
  if (d.sellToken.toLowerCase() === d.buyToken.toLowerCase()) return "same token";
  if (d.sellToken.toLowerCase() === ZERO || d.buyToken.toLowerCase() === ZERO) return "zero token";
  if (!(d.partSellAmount > 0n)) return "part sell amount must be above zero";
  if (!(d.minPartLimit > 0n)) return "min part limit must be above zero";
  if (!(d.t0 < UINT32_MAX)) return "start time out of range";
  if (!(d.n > 1n && d.n <= UINT32_MAX)) return "need at least 2 buys";
  if (!(d.t > 0n && d.t <= YEAR_S)) return "interval out of range";
  if (!(d.span <= d.t)) return "span longer than the interval";
  return null;
}

export type PlanInput = {
  sellToken: Address;
  buyToken: Address;
  tokenDecimals: number;
  /** The person's Stackday vault: receives every buy. */
  receiver: Address;
  /** USDC per buy, 6 decimals. */
  perBuy: bigint;
  intervalDays: number;
  weeks: number;
  /** Weekday of the buys, 1 = Monday (lib/slots.ts). */
  day: number;
  nowSec: number;
  /** Today's price, USDC per token with 8 decimals. */
  referencePrice: bigint;
  headroomBps?: number;
};

export type Plan = Omit<TwapData, "appData"> & {
  /** USDC the whole plan can spend: exactly partSellAmount * n (the poller approval). */
  total: bigint;
  /** A buy is skipped when the price is above this (8 decimals). */
  cap: bigint;
  headroomBps: number;
  /** Unix seconds of the last buy's start. */
  lastBuyAt: number;
};

export type PlanResult = { ok: true; plan: Plan } | { ok: false; error: string };

export function buildPlan(i: PlanInput): PlanResult {
  const headroomBps = i.headroomBps ?? DEFAULT_HEADROOM_BPS;
  if (!Number.isInteger(headroomBps) || headroomBps < MIN_HEADROOM_BPS || headroomBps > MAX_HEADROOM_BPS) {
    return { ok: false, error: `Headroom must be between ${MIN_HEADROOM_BPS / 100}% and ${MAX_HEADROOM_BPS / 100}%.` };
  }
  if (i.perBuy < MIN_RECURRING_USDC) return { ok: false, error: "Each buy needs at least $5." };
  if (!COW_FREQUENCIES.some((f) => f.days === i.intervalDays)) return { ok: false, error: "Choose how often." };
  const n = buyCount(i.weeks, i.intervalDays);
  if (n < 2) return { ok: false, error: "Choose a length that gives at least 2 buys." };
  if (i.referencePrice <= 0n) return { ok: false, error: "Today's price is not available." };
  if (!/^0x[0-9a-fA-F]{40}$/.test(i.receiver) || i.receiver.toLowerCase() === ZERO) return { ok: false, error: "Your vault address is missing." };
  if (!Number.isInteger(i.day) || i.day < 1 || i.day > 5) return { ok: false, error: "Choose a weekday." };
  const t0 = nextSlot(i.day, COW_SLOT_TIME, i.nowSec);
  const t = i.intervalDays * 86_400;
  const cap = priceCap(i.referencePrice, headroomBps);
  const minPartLimit = minPartLimitFor(i.perBuy, cap, i.tokenDecimals);
  const plan: Plan = {
    sellToken: i.sellToken,
    buyToken: i.buyToken,
    receiver: i.receiver,
    partSellAmount: i.perBuy,
    minPartLimit,
    t0: BigInt(t0),
    n: BigInt(n),
    t: BigInt(t),
    span: BigInt(TWAP_SPAN_S),
    total: i.perBuy * BigInt(n),
    cap,
    headroomBps,
    lastBuyAt: t0 + (n - 1) * t,
  };
  const bad = validateTwap(plan);
  if (bad) return { ok: false, error: `This plan is not valid: ${bad}.` };
  return { ok: true, plan };
}

/**
 * The poller allowance to set when adding a plan. The allowance is per (wallet, token) and shared by all of the
 * wallet's CoW plans, so setting it to just this plan's total would starve plans already running.
 * - No other plan running (confirmed by the indexer): exactly this plan's total.
 * - Otherwise (or unknown): what is already approved plus this plan's total. Never unlimited.
 */
export function pollerAllowanceFor(current: bigint, planTotal: bigint, othersActive: boolean | undefined): bigint {
  if (planTotal <= 0n) throw new Error("plan total must be above zero");
  return othersActive === false ? planTotal : current + planTotal;
}
