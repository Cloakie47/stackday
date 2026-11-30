import { erc20Abi } from "viem";
import { limitOrdersAbi } from "./abis.ts";
import type { Address, Asset } from "./contracts.ts";
import type { Call } from "./useTx.ts";
import { fmtAsset, fmtUsdc } from "./format.ts";

/**
 * Limit buys, limit sells and take profit (issue #109, src/LimitOrders.sol). Pure helpers shared by the
 * Orders section on Invest and the keeper, unit tested in orders.test.ts. Every floor here mirrors the
 * contract's own math exactly, so the screen shows the number the contract will enforce.
 */

export const KIND = { None: 0, LimitBuy: 1, LimitSell: 2, TakeProfit: 3 } as const;
export const STATE = { None: 0, Open: 1, Reached: 2, Filled: 3, Cancelled: 4, Expired: 5 } as const;
export type Kind = (typeof KIND)[keyof typeof KIND];
export type State = (typeof STATE)[keyof typeof STATE];

export const STATE_LABEL: Record<number, string> = {
  0: "Unknown",
  1: "Open",
  2: "Target reached, selling",
  3: "Done",
  4: "Cancelled",
  5: "Expired",
};

/** Contract limits (LimitOrders.sol). */
export const MAX_DAYS = 90;
export const MAX_SLIPPAGE_BPS = 500;
export const DEFAULT_SLIPPAGE_BPS = 100;
/** Lowest slippage the screen offers. The testnet sell desk keeps a 0.5% spread and rounds down, so anything
 * below 1% would leave a take profit part that has not moved in price unable to sell. */
export const MIN_SLIPPAGE_BPS = 100;
export const TAKE_PROFIT_PRESETS = [10, 50, 100, 200] as const;
export const MIN_GAIN_PCT = 1;
export const MAX_GAIN_PCT = 1000;
const WAD = 10n ** 18n;
const BPS = 10_000n;
const USDC_UNIT = 10n ** 6n;

export type Leg = { asset: Address; amount: bigint; minUsdcOut: bigint };

export type Order = {
  id: bigint;
  owner: Address;
  kind: number;
  state: number;
  expiresAt: number;
  asset: Address;
  amountIn: bigint;
  minOut: bigint;
  /** USD per whole token, 18 decimals. */
  limitPrice: bigint;
  startValue: bigint;
  targetValue: bigint;
  legs: Leg[];
  soldMask: bigint;
};

const ceilDiv = (a: bigint, b: bigint) => (a === 0n ? 0n : (a - 1n) / b + 1n);

/** 8-decimal feed price (what the app reads) to the contract's 18-decimal price. */
export const priceToWad = (price8: bigint) => price8 * 10n ** 10n;
/** 18-decimal price to the app's 8-decimal price (rounded down, display only). */
export const wadToPrice8 = (wad: bigint) => wad / 10n ** 10n;

/** Least USDC a limit sell can pay (LimitOrders.placeLimitSell): amount x limit minus slippage, rounded up. */
export function sellFloor(amount: bigint, limitWad: bigint, decimals: number, slippageBps: number): bigint {
  return ceilDiv(amount * limitWad * USDC_UNIT * (BPS - BigInt(slippageBps)), 10n ** BigInt(decimals) * WAD * BPS);
}

/** Least asset a limit buy can deliver (LimitOrders.placeLimitBuy): usdc / limit minus slippage, rounded up. */
export function buyFloor(usdcIn: bigint, limitWad: bigint, decimals: number, slippageBps: number): bigint {
  if (limitWad === 0n) return 0n;
  return ceilDiv(usdcIn * (BPS - BigInt(slippageBps)) * 10n ** BigInt(decimals) * WAD, limitWad * USDC_UNIT * BPS);
}

/** USDC value of `amount` at an 18-decimal price, rounded down (the contract's _valueOf). */
export function valueAt(amount: bigint, priceWad: bigint, decimals: number): bigint {
  return (amount * priceWad * USDC_UNIT) / (10n ** BigInt(decimals) * WAD);
}

/** Take profit target: start x (1 + gain), rounded up (LimitOrders.placeTakeProfit). */
export function targetFor(start: bigint, gainPct: number): bigint {
  const gainBps = BigInt(Math.round(gainPct * 100));
  return ceilDiv(start * (BPS + gainBps), BPS);
}

/** A take profit leg's floor: its value today minus slippage, rounded up. */
export const legFloor = (value: bigint, slippageBps: number) => ceilDiv(value * (BPS - BigInt(slippageBps)), BPS);

/** Expiry as a unix time `days` from `now`, capped 10 minutes inside the contract's 90 days, so a computer clock
 * running ahead of the chain (or a slow signature) cannot make the order revert with BadExpiry. */
export const EXPIRY_MARGIN = 600;
export const expiryFrom = (now: number, days: number) => {
  const d = Math.min(MAX_DAYS, Math.max(1, Math.floor(days)));
  return now + d * 86_400 - (d === MAX_DAYS ? EXPIRY_MARGIN : 0);
};

/** Still able to fill (Open, or a take profit whose target was reached). */
export const isLive = (o: Pick<Order, "state">) => o.state === STATE.Open || o.state === STATE.Reached;

/**
 * What a live order may still pull from the owner's wallet, per token. The approval to LimitOrders is SET to
 * this total (never added on top), so it always equals exactly what the open orders can use.
 */
export function needs(orders: Order[], usdc: Address): Map<string, bigint> {
  const out = new Map<string, bigint>();
  const add = (t: Address, v: bigint) => out.set(t.toLowerCase(), (out.get(t.toLowerCase()) ?? 0n) + v);
  for (const o of orders) {
    if (!isLive(o)) continue;
    if (o.kind === KIND.LimitBuy) add(usdc, o.amountIn);
    else if (o.kind === KIND.LimitSell) add(o.asset, o.amountIn);
    else if (o.kind === KIND.TakeProfit)
      o.legs.forEach((l, i) => {
        if ((o.soldMask & (1n << BigInt(i))) === 0n) add(l.asset, l.amount);
      });
  }
  return out;
}

export const needOf = (n: Map<string, bigint>, token: Address) => n.get(token.toLowerCase()) ?? 0n;

/** Set the approval for `token` to exactly `total`. */
export const approveExactCall = (token: Address, spender: Address, total: bigint, label: string): Call => ({
  label,
  address: token,
  abi: erc20Abi,
  functionName: "approve",
  args: [spender, total],
});

/**
 * Approval steps after the open orders change: for every token touched, set the allowance to exactly what the
 * open orders still need, skipping tokens already at that number.
 */
export function syncApprovals(
  lo: Address,
  tokens: Address[],
  needAfter: Map<string, bigint>,
  allowance: (t: Address) => bigint | undefined,
  label: (t: Address, total: bigint) => string,
): Call[] {
  const seen = new Set<string>();
  const calls: Call[] = [];
  for (const t of tokens) {
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    const total = needOf(needAfter, t);
    if (allowance(t) === total) continue;
    calls.push(approveExactCall(t, lo, total, label(t, total)));
  }
  return calls;
}

export const placeLimitBuyCall = (lo: Address, asset: Asset, usdcIn: bigint, limitWad: bigint, slippageBps: number, expiresAt: number): Call => ({
  label: `Place a limit buy for ${asset.name}`,
  address: lo,
  abi: limitOrdersAbi,
  functionName: "placeLimitBuy",
  args: [asset.token, usdcIn, limitWad, slippageBps, expiresAt],
});

export const placeLimitSellCall = (lo: Address, asset: Asset, amount: bigint, limitWad: bigint, slippageBps: number, expiresAt: number): Call => ({
  label: `Place a limit sell for ${asset.name}`,
  address: lo,
  abi: limitOrdersAbi,
  functionName: "placeLimitSell",
  args: [asset.token, amount, limitWad, slippageBps, expiresAt],
});

export const placeTakeProfitCall = (
  lo: Address,
  legs: { asset: Asset; amount: bigint }[],
  gainPct: number,
  startValue: bigint,
  slippageBps: number,
  expiresAt: number,
): Call => ({
  label: "Place the take profit",
  address: lo,
  abi: limitOrdersAbi,
  functionName: "placeTakeProfit",
  args: [legs.map((l) => l.asset.token), legs.map((l) => l.amount), Math.round(gainPct * 100), startValue, slippageBps, expiresAt],
});

export const cancelCall = (lo: Address, id: bigint): Call => ({
  label: `Cancel order #${id}`,
  address: lo,
  abi: limitOrdersAbi,
  functionName: "cancel",
  args: [id],
});

/** The "Run now" steps for one order, sent from the person's own wallet (anyone may trigger). */
export function runCalls(lo: Address, o: Order): Call[] {
  if (o.kind === KIND.LimitBuy || o.kind === KIND.LimitSell)
    return [{ label: `Run order #${o.id}`, address: lo, abi: limitOrdersAbi, functionName: "fill", args: [o.id] }];
  if (o.kind !== KIND.TakeProfit) return [];
  return o.legs
    .map((_, i) => i)
    .filter((i) => (o.soldMask & (1n << BigInt(i))) === 0n)
    .map((i) => ({ label: `Sell part ${i + 1} of take profit #${o.id}`, address: lo, abi: limitOrdersAbi, functionName: "fillLeg", args: [o.id, BigInt(i)] }));
}

/** "$1,234.56" for a USD price with 18 decimals. */
export function fmtWadPrice(wad: bigint): string {
  return `$${fmtUsdc(wad / 10n ** 12n)}`;
}

/** The order in plain words, with the exact numbers the contract enforces. */
export function describe(o: Order, assetOf: (token: Address) => Asset | undefined): { title: string; detail: string } {
  if (o.kind === KIND.TakeProfit) {
    const names = o.legs.map((l) => assetOf(l.asset)?.symbol ?? "asset").join(", ");
    return {
      title: `Take profit: sells when these holdings are worth ${fmtUsdc(o.targetValue)} USDC`,
      detail: `${names}. Start value ${fmtUsdc(o.startValue)} USDC. Each sale pays at least its floor; the USDC goes to your vault.`,
    };
  }
  const a = assetOf(o.asset);
  const name = a?.name ?? "asset";
  const sym = a?.symbol ?? "";
  const dec = a?.decimals ?? 18;
  if (o.kind === KIND.LimitBuy)
    return {
      title: `Buy ${name} with ${fmtUsdc(o.amountIn)} USDC at ${fmtWadPrice(o.limitPrice)} or lower`,
      detail: `You get at least ${fmtAsset(o.minOut, dec)} ${sym}, into your vault.`,
    };
  return {
    title: `Sell ${fmtAsset(o.amountIn, dec)} ${sym} at ${fmtWadPrice(o.limitPrice)} or higher`,
    detail: `You get at least ${fmtUsdc(o.minOut)} USDC, into your vault.`,
  };
}

/** Raw getOrder tuple (viem returns the struct as an object) plus extras into an Order. */
export function toOrder(
  id: bigint,
  raw: {
    owner: Address;
    kind: number;
    expiresAt: number;
    asset: Address;
    amountIn: bigint;
    minOut: bigint;
    limitPrice: bigint;
    startValue: bigint;
    targetValue: bigint;
  },
  state: number,
  legs: readonly { asset: Address; amount: bigint; minUsdcOut: bigint }[],
  soldMask: bigint,
): Order {
  return {
    id,
    owner: raw.owner,
    kind: Number(raw.kind),
    state: Number(state),
    expiresAt: Number(raw.expiresAt),
    asset: raw.asset,
    amountIn: raw.amountIn,
    minOut: raw.minOut,
    limitPrice: raw.limitPrice,
    startValue: raw.startValue,
    targetValue: raw.targetValue,
    legs: legs.map((l) => ({ asset: l.asset, amount: l.amount, minUsdcOut: l.minUsdcOut })),
    soldMask,
  };
}

export type KeeperStep = { fn: "fill" | "latch" | "fillLeg"; args: bigint[]; tag: string };

/**
 * What the keeper should try for one order. It only simulates and sends these; the contract decides whether
 * the order is really due (oracle gate, floor, approvals), so a "not due" order just fails the simulation.
 */
export function keeperSteps(o: Order): KeeperStep[] {
  if (o.state === STATE.Open && (o.kind === KIND.LimitBuy || o.kind === KIND.LimitSell)) return [{ fn: "fill", args: [o.id], tag: `order-${o.id}` }];
  if (o.kind !== KIND.TakeProfit || !isLive(o)) return [];
  const legs: KeeperStep[] = o.legs
    .map((_, i) => i)
    .filter((i) => (o.soldMask & (1n << BigInt(i))) === 0n)
    .map((i) => ({ fn: "fillLeg", args: [o.id, BigInt(i)], tag: `order-${o.id}-leg-${i}` }));
  return o.state === STATE.Open ? [{ fn: "latch", args: [o.id], tag: `order-${o.id}-latch` }, ...legs] : legs;
}
