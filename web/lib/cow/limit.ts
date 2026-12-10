/**
 * Limit buys, limit sells and take profit on Base mainnet as plain CoW Protocol limit orders (issue #137).
 *
 * The person's own wallet places each order. It is signed with an on-chain pre-signature (GPv2Settlement
 * setPreSignature), so it works the same for a normal wallet and a smart wallet, and the person can cancel it at any
 * time with invalidateOrder. No Stackday contract and no Stackday fee in between: CoW's solvers fill the order only at
 * the chosen price or better.
 *
 * - Limit buy: sell USDC from the wallet, receive the asset straight into the person's own vault.
 * - Limit sell and take profit: sell the asset from the wallet (the page first moves it out of the vault), receive
 *   USDC in the wallet. Take profit is a limit sell priced a chosen percent above today's price.
 *
 * Pure and tested (limit.test.ts). The order id is computed here and must equal the one CoW returns before the
 * wallet is asked to pre-sign it.
 */
import { hashTypedData, keccak256, stringToBytes } from "viem";
import { stringifyDeterministic } from "./appData.ts";
import { APP_CODE, APP_DATA_VERSION, COW, COW_CHAIN_ID, type Address, type Hex } from "./constants.ts";

/** The app data document of every Stackday limit order (no hooks, no partner fee). */
export const LIMIT_APP_DATA = stringifyDeterministic({
  appCode: APP_CODE,
  metadata: { orderClass: { orderClass: "limit" } },
  version: APP_DATA_VERSION,
});
export const LIMIT_APP_DATA_HASH: Hex = keccak256(stringToBytes(LIMIT_APP_DATA));

/** Shortest and longest life of an order. */
export const MIN_LIFE_S = 60 * 60;
export const MAX_LIFE_S = 90 * 24 * 60 * 60;
/** Largest order the app places, in USDC units (6 decimals): 1,000,000 USDC. */
export const MAX_USDC = 1_000_000n * 1_000_000n;

export type LimitSide = "buy" | "sell";

export type LimitOrder = {
  sellToken: Address;
  buyToken: Address;
  receiver: Address;
  sellAmount: bigint;
  buyAmount: bigint;
  validTo: number;
};

const ORDER_TYPES = {
  Order: [
    { name: "sellToken", type: "address" },
    { name: "buyToken", type: "address" },
    { name: "receiver", type: "address" },
    { name: "sellAmount", type: "uint256" },
    { name: "buyAmount", type: "uint256" },
    { name: "validTo", type: "uint32" },
    { name: "appData", type: "bytes32" },
    { name: "feeAmount", type: "uint256" },
    { name: "kind", type: "string" },
    { name: "partiallyFillable", type: "bool" },
    { name: "sellTokenBalance", type: "string" },
    { name: "buyTokenBalance", type: "string" },
  ],
} as const;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isAddr = (v: unknown): v is Address => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);

/** GPv2 order id: order digest (32 bytes) | owner (20) | validTo (4). */
export function limitUid(o: LimitOrder, owner: Address): Hex {
  const digest = hashTypedData({
    domain: { name: "Gnosis Protocol", version: "v2", chainId: COW_CHAIN_ID, verifyingContract: COW.settlement },
    types: ORDER_TYPES,
    primaryType: "Order",
    message: {
      sellToken: o.sellToken,
      buyToken: o.buyToken,
      receiver: o.receiver,
      sellAmount: o.sellAmount,
      buyAmount: o.buyAmount,
      validTo: o.validTo,
      appData: LIMIT_APP_DATA_HASH,
      feeAmount: 0n,
      kind: "sell",
      partiallyFillable: false,
      sellTokenBalance: "erc20",
      buyTokenBalance: "erc20",
    },
  });
  return `${digest}${owner.slice(2).toLowerCase()}${o.validTo.toString(16).padStart(8, "0")}` as Hex;
}

/** Asset units for `usdc` at `priceUsd8` (USD per whole token, 8 decimals), rounded down. */
export function assetForUsdc(usdc: bigint, priceUsd8: bigint, decimals: number): bigint {
  if (priceUsd8 <= 0n) throw new Error("price must be above zero");
  return (usdc * 10n ** BigInt(decimals) * 100n) / priceUsd8;
}

/** USDC units for `amount` of the asset at `priceUsd8`, rounded up (a sell never asks for less than the price). */
export function usdcForAsset(amount: bigint, priceUsd8: bigint, decimals: number): bigint {
  const num = amount * priceUsd8;
  const den = 10n ** BigInt(decimals) * 100n;
  return (num + den - 1n) / den;
}

/** Limit buy: spend `usdcIn`, get at least the asset that buys at `priceUsd8` or lower, into `vault`. */
export function buyOrder(a: { token: Address; decimals: number; usdcIn: bigint; priceUsd8: bigint; vault: Address; validTo: number }): LimitOrder {
  return { sellToken: COW.usdc, buyToken: a.token, receiver: a.vault, sellAmount: a.usdcIn, buyAmount: assetForUsdc(a.usdcIn, a.priceUsd8, a.decimals), validTo: a.validTo };
}

/** Limit sell: sell `amount` of the asset for at least `priceUsd8` each, USDC to `wallet`. */
export function sellOrder(a: { token: Address; decimals: number; amount: bigint; priceUsd8: bigint; wallet: Address; validTo: number }): LimitOrder {
  return { sellToken: a.token, buyToken: COW.usdc, receiver: a.wallet, sellAmount: a.amount, buyAmount: usdcForAsset(a.amount, a.priceUsd8, a.decimals), validTo: a.validTo };
}

/** Take profit: the price `percent` above `nowUsd8` (whole percent, 1 to 1,000). */
export function takeProfitPrice(nowUsd8: bigint, percent: number): bigint {
  if (!Number.isInteger(percent) || percent < 1 || percent > 1000) throw new Error("percent must be 1 to 1000");
  return (nowUsd8 * BigInt(100 + percent) + 99n) / 100n;
}

/** The price an order asks for, in USD per whole asset token (8 decimals). */
export function orderPriceUsd8(o: { sellAmount: bigint; buyAmount: bigint; sellToken: Address }, decimals: number): bigint {
  const usdcSide = same(o.sellToken, COW.usdc) ? o.sellAmount : o.buyAmount;
  const assetSide = same(o.sellToken, COW.usdc) ? o.buyAmount : o.sellAmount;
  if (assetSide === 0n) return 0n;
  return (usdcSide * 10n ** BigInt(decimals) * 100n) / assetSide;
}

/**
 * Why an order may not be placed, or null. Used by the page and again by the server. Exactly one side is USDC, the
 * other a listed asset; amounts positive and bounded; the life between one hour and 90 days; a buy goes to the
 * person's vault, a sell to the person's own wallet.
 */
export function limitProblem(o: LimitOrder, ctx: { owner: Address; vault: Address | null; assets: readonly Address[]; nowS: number }): string | null {
  if (!isAddr(o.sellToken) || !isAddr(o.buyToken) || !isAddr(o.receiver) || !isAddr(ctx.owner)) return "Bad address.";
  const buying = same(o.sellToken, COW.usdc);
  const selling = same(o.buyToken, COW.usdc);
  if (buying === selling) return "One side must be USDC.";
  const asset = buying ? o.buyToken : o.sellToken;
  if (!ctx.assets.some((a) => same(a, asset))) return "Not an asset Stackday lists.";
  if (buying) {
    if (!ctx.vault || !same(o.receiver, ctx.vault)) return "A limit buy must go into your own vault.";
  } else if (!same(o.receiver, ctx.owner)) {
    return "A sale must pay your own wallet.";
  }
  if (o.sellAmount <= 0n || o.buyAmount <= 0n) return "Amounts must be above zero.";
  const usdcSide = buying ? o.sellAmount : o.buyAmount;
  if (usdcSide > MAX_USDC) return "Too large for one order.";
  if (!Number.isInteger(o.validTo)) return "Bad expiry.";
  if (o.validTo < ctx.nowS + MIN_LIFE_S - 60) return "An order must last at least an hour.";
  if (o.validTo > ctx.nowS + MAX_LIFE_S + 60) return "An order can last at most 90 days.";
  return null;
}

/** The body CoW's POST /orders expects for this order, pre-signed by `owner`. */
export function orderBody(o: LimitOrder, owner: Address) {
  return {
    sellToken: o.sellToken,
    buyToken: o.buyToken,
    receiver: o.receiver,
    sellAmount: o.sellAmount.toString(),
    buyAmount: o.buyAmount.toString(),
    validTo: o.validTo,
    appData: LIMIT_APP_DATA,
    appDataHash: LIMIT_APP_DATA_HASH,
    feeAmount: "0",
    kind: "sell",
    partiallyFillable: false,
    sellTokenBalance: "erc20",
    buyTokenBalance: "erc20",
    signingScheme: "presign",
    signature: owner.toLowerCase(),
    from: owner,
  };
}

/** Reads the order fields a page sends to the server. Null when anything is missing or malformed. */
export function parseOrderInput(v: unknown): { order: LimitOrder; owner: Address } | null {
  const b = v as Record<string, unknown> | null;
  if (!b || typeof b !== "object") return null;
  const num = (x: unknown) => (typeof x === "string" && /^\d{1,40}$/.test(x) ? BigInt(x) : null);
  const sellAmount = num(b.sellAmount);
  const buyAmount = num(b.buyAmount);
  if (!isAddr(b.owner) || !isAddr(b.sellToken) || !isAddr(b.buyToken) || !isAddr(b.receiver)) return null;
  if (sellAmount === null || buyAmount === null || typeof b.validTo !== "number" || !Number.isInteger(b.validTo)) return null;
  return { owner: b.owner, order: { sellToken: b.sellToken, buyToken: b.buyToken, receiver: b.receiver, sellAmount, buyAmount, validTo: b.validTo } };
}

export type LimitStatus = "open" | "filled" | "cancelled" | "expired" | "waiting";

/** One of the person's Stackday limit orders, as CoW lists it. */
export type LimitRow = {
  uid: Hex;
  sellToken: Address;
  buyToken: Address;
  receiver: Address;
  sellAmount: string;
  buyAmount: string;
  executedBuyAmount: string;
  validTo: number;
  status: LimitStatus;
  createdAt: string;
};

/**
 * Parses CoW's GET /account/{owner}/orders answer, keeping only this owner's Stackday limit orders (our app data,
 * a USDC side) and only the fields the page shows. Null when the answer is not a list.
 */
export function parseAccountOrders(json: unknown, owner: Address): LimitRow[] | null {
  if (!Array.isArray(json)) return null;
  const rows: LimitRow[] = [];
  for (const o of json as Record<string, unknown>[]) {
    if (!o || typeof o !== "object") continue;
    if (typeof o.uid !== "string" || !/^0x[0-9a-fA-F]{112}$/.test(o.uid)) continue;
    if (!isAddr(o.owner) || !same(o.owner, owner)) continue;
    if (typeof o.appData !== "string" || !same(o.appData, LIMIT_APP_DATA_HASH)) continue;
    if (!isAddr(o.sellToken) || !isAddr(o.buyToken) || !isAddr(o.receiver)) continue;
    if (!same(o.sellToken, COW.usdc) && !same(o.buyToken, COW.usdc)) continue;
    const s = String(o.status);
    const status: LimitStatus =
      s === "fulfilled" ? "filled" : s === "cancelled" ? "cancelled" : s === "expired" ? "expired" : s === "presignaturePending" ? "waiting" : "open";
    const amt = (x: unknown) => (typeof x === "string" && /^\d{1,78}$/.test(x) ? x : "0");
    rows.push({
      uid: o.uid as Hex,
      sellToken: o.sellToken,
      buyToken: o.buyToken,
      receiver: o.receiver,
      sellAmount: amt(o.sellAmount),
      buyAmount: amt(o.buyAmount),
      executedBuyAmount: amt(o.executedBuyAmount),
      validTo: typeof o.validTo === "number" ? o.validTo : 0,
      status,
      createdAt: typeof o.creationDate === "string" ? o.creationDate.slice(0, 40) : "",
    });
  }
  return rows;
}

export const settlementPresignAbi = [
  { type: "function", name: "setPreSignature", stateMutability: "nonpayable", inputs: [{ name: "orderUid", type: "bytes" }, { name: "signed", type: "bool" }], outputs: [] },
  { type: "function", name: "invalidateOrder", stateMutability: "nonpayable", inputs: [{ name: "orderUid", type: "bytes" }], outputs: [] },
] as const;
