/**
 * Aggregator buys on Base mainnet (Jumper style): pure logic behind /api/routes and the route picker.
 * No network calls here, so every rule is unit tested (core.test.ts). The calls live in service.ts (with
 * injected deps) and live.ts (real fetch and RPC).
 *
 * The person enters a USDC amount, sees routes from several aggregators side by side, picks one and signs in
 * their own wallet. The aggregator sends the stock straight to the person's own Stackday vault (the vault counts
 * any token sent to it). Stackday holds nothing and takes no fee on this path.
 *
 * Two phases:
 *   1. list:  address-free quotes (nothing about the person leaves the server). Cacheable for a few seconds.
 *   2. build: for the ONE route picked, the provider builds the transaction with the wallet as sender and the
 *             vault as receiver. The firm minimum comes from this step. Built routes go stale after 30 seconds.
 *
 * Safety (each one enforced here and tested):
 *   - `tx.to` and the approval spender must be that provider's allowlisted router on Base (checked against on-chain
 *     code and the provider's own docs, see ROUTERS), `value` must be 0, chain must be 8453.
 *   - Approve exactly the amount, never more.
 *   - Before signing, the client simulates [approve, swap] with eth_simulateV1 and `checkSimulation` refuses unless
 *     the vault's balance rises by at least the minimum and at most `amount` USDC leaves the wallet.
 *
 * Sells (side "sell") are the same path reversed: `amount` is in the asset's own units, the route spends the asset
 * and buys USDC, and the receiver is the person's own wallet (the browser first moves the asset out of the vault, in
 * the same signing flow). The oracle rule prices what is sold, and `checkSellSimulation` checks the wallet's USDC.
 */

import { decodeSwap } from "./decode.ts";

export type Address = `0x${string}`;

export const CHAIN_ID_BASE = 8453;
export const USDC_BASE: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

/** Smallest and largest buy answered, in USDC base units (6 decimals): $1 and $10,000 (same as /api/quote). */
export const MIN_ROUTE_USDC = 1_000_000n;
export const MAX_ROUTE_USDC = 10_000_000_000n;
/** Slippage we ask every provider for, in basis points (0.5%). */
export const SLIPPAGE_BPS = 50;
/** A built route whose minimum is further than this under its estimate is refused (a provider cannot hand back min=1). */
export const MAX_MIN_GAP_BPS = 100n;
/** A built route older than this must be built again before the person signs. */
export const MAX_BUILD_AGE_MS = 30_000;
/** Largest `payload` echoed back to /api/routes/build, in characters. */
export const MAX_PAYLOAD_CHARS = 120_000;

export type ProviderId = "lifi" | "kyberswap" | "velora";

/** "buy": USDC in, asset to the vault. "sell": asset in, USDC to the wallet. */
export type Side = "buy" | "sell";
export const sideOf = (v: unknown): Side => (v === "sell" ? "sell" : "buy");
/** Smallest and largest sale answered, in US dollars at the oracle price (the same limits as a buy). */
export const MIN_SELL_USDC = MIN_ROUTE_USDC;
export const MAX_SELL_USDC = MAX_ROUTE_USDC;

/**
 * Routers each provider may send the swap to, which are also the only approval spenders (spender must equal `to`).
 * Every address was checked on Base with `cast codesize` (December 10, 2026) and found in the provider's own list:
 *   - LI.FI Diamond: lifinance/contracts deployments/base.json "LiFiDiamond" (5,176 bytes, a diamond proxy).
 *   - KyberSwap MetaAggregationRouterV2 and KSAggregationRouterV3: docs.kyberswap.com aggregator contracts, Base
 *     (18,312 and 16,858 bytes).
 *   - Velora (ParaSwap) Augustus v6.2: velora.xyz/docs chains-and-contracts, "every Market-enabled chain"; v6.2 has
 *     no separate TokenTransferProxy, the spender is Augustus itself (24,562 bytes).
 */
export const ROUTERS: Record<ProviderId, readonly Address[]> = {
  lifi: ["0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE"],
  kyberswap: ["0x6131B5fae19EA4f9D964eAc0408E4408b66337b5", "0x6868d319c8c9a78f7d39dc3602c5c917315132d7"],
  velora: ["0x6a000f20005980200259b80c5102003040001068"],
};

export const PROVIDER_NAME: Record<ProviderId, string> = { lifi: "LI.FI", kyberswap: "KyberSwap", velora: "Velora (ParaSwap)" };

/** Names for LI.FI's tool keys we know; anything else is shown as LI.FI gives it. */
const TOOL_NAME: Record<string, string> = {
  "1inch": "1inch",
  okx: "OKX",
  kyberswap: "KyberSwap",
  paraswap: "Velora (ParaSwap)",
  odos: "Odos",
  "0x": "0x",
  openocean: "OpenOcean",
  sushiswap: "SushiSwap",
  bitget: "Bitget",
  fly: "Fly",
  nordstern: "Nordstern",
  lifidexaggregator: "LI.FI DEX Aggregator",
};

/** A readable name for a LI.FI tool key: our list first, then LI.FI's own name (letters, digits, spaces only). */
export function toolNameOf(tool: string, step?: unknown): string {
  if (TOOL_NAME[tool]) return TOOL_NAME[tool];
  const n = isRecord(step) && isRecord(step.toolDetails) ? step.toolDetails.name : undefined;
  return typeof n === "string" && /^[A-Za-z0-9 .()-]{1,40}$/.test(n) ? n : tool;
}

export const lower = (a: string) => a.toLowerCase();
export const sameAddr = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
export const isAddress = (a: unknown): a is Address => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && !/^0x0{40}$/.test(a);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const uint = (v: unknown): bigint | null => {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v !== "string" || !/^[0-9]{1,78}$/.test(v)) return null;
  return BigInt(v);
};
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
};

export function isAllowedRouter(provider: ProviderId, a: unknown): boolean {
  return ROUTERS[provider].some((r) => sameAddr(a, r));
}

/** A transaction value that is zero in any of the shapes providers use ("0", "0x0", 0, missing). */
export function isZeroValue(v: unknown): boolean {
  if (v === undefined || v === null) return true;
  if (typeof v === "number") return v === 0;
  if (typeof v === "bigint") return v === 0n;
  if (typeof v !== "string") return false;
  if (/^0x0*$/i.test(v)) return true;
  return /^0+$/.test(v);
}

/* ---------------------------------------------------------------------------------------------------------------
   Requests
--------------------------------------------------------------------------------------------------------------- */

/** An asset routes may be fetched for: from the network's deployment file only. */
export type RouteAsset = { symbol: string; token: Address; decimals: number; feed?: Address };

/** Assets named in `assetSymbols` with a token address in the deployment file; `decimalsOf` gives decimals. */
export function routeAssets(deployment: Record<string, unknown>, decimalsOf: (symbol: string) => number | undefined): RouteAsset[] {
  const symbols = Array.isArray(deployment.assetSymbols) ? (deployment.assetSymbols as unknown[]) : [];
  const out: RouteAsset[] = [];
  for (const s of symbols) {
    if (typeof s !== "string") continue;
    const token = deployment[s];
    const feed = deployment[`${s}Feed`];
    const decimals = decimalsOf(s);
    if (isAddress(token) && decimals !== undefined && Number.isInteger(decimals) && decimals >= 0 && decimals <= 36) {
      out.push({ symbol: s, token, decimals, feed: isAddress(feed) ? feed : undefined });
    }
  }
  return out;
}

function parseAmount(raw: unknown, side: Side = "buy"): { ok: true; amount: bigint } | { ok: false; message: string } {
  if (side === "sell") {
    // In the asset's own units (up to 36 decimals); the dollar limits are checked at the oracle price.
    if (typeof raw !== "string" || !/^[1-9][0-9]{0,40}$/.test(raw)) return { ok: false, message: "The amount must be a whole number of the asset's base units." };
    return { ok: true, amount: BigInt(raw) };
  }
  if (typeof raw !== "string" || !/^[1-9][0-9]{0,12}$/.test(raw)) return { ok: false, message: "The amount must be a whole number of USDC base units (6 decimals)." };
  const amount = BigInt(raw);
  if (amount < MIN_ROUTE_USDC) return { ok: false, message: "The smallest buy is 1 USDC." };
  if (amount > MAX_ROUTE_USDC) return { ok: false, message: "The largest buy is 10,000 USDC." };
  return { ok: true, amount };
}

export type ListRequest = { ok: true; asset: RouteAsset; amount: bigint; side: Side } | { ok: false; message: string };

/** GET /api/routes?asset=AAPLc&amount=100000000[&side=sell] */
export function parseListRequest(params: URLSearchParams, assets: readonly RouteAsset[]): ListRequest {
  const asset = assets.find((a) => a.symbol === (params.get("asset") ?? ""));
  if (!asset) return { ok: false, message: "That asset is not available here." };
  const sideRaw = params.get("side");
  if (sideRaw !== null && sideRaw !== "buy" && sideRaw !== "sell") return { ok: false, message: "Bad request." };
  const side = sideOf(sideRaw);
  const a = parseAmount(params.get("amount") ?? "", side);
  return a.ok ? { ok: true, asset, amount: a.amount, side } : a;
}

export type BuildRequest =
  | { ok: true; asset: RouteAsset; amount: bigint; account: Address; vault: Address; provider: ProviderId; tool: string; payload: unknown; side: Side }
  | { ok: false; message: string };

/**
 * POST /api/routes/build body: { asset, amount, account, vault, provider, tool, payload, side? }.
 * On a sell the receiver is the wallet itself, so `vault` in the answer is the account (any `vault` sent is ignored).
 */
export function parseBuildRequest(body: unknown, assets: readonly RouteAsset[]): BuildRequest {
  if (!isRecord(body)) return { ok: false, message: "Bad request." };
  const asset = assets.find((a) => a.symbol === body.asset);
  if (!asset) return { ok: false, message: "That asset is not available here." };
  if (body.side !== undefined && body.side !== "buy" && body.side !== "sell") return { ok: false, message: "Bad request." };
  const side = sideOf(body.side);
  const a = parseAmount(body.amount, side);
  if (!a.ok) return a;
  if (!isAddress(body.account)) return { ok: false, message: "The wallet address is not valid." };
  if (side === "sell") {
    if (sameAddr(body.account, asset.token) || sameAddr(body.account, USDC_BASE)) return { ok: false, message: "The wallet address is not valid." };
    const parsed = parseBuildTail(body);
    return parsed.ok ? { ok: true, asset, amount: a.amount, account: body.account, vault: body.account, side, ...parsed.v } : parsed;
  }
  if (!isAddress(body.vault)) return { ok: false, message: "The vault address is not valid." };
  if (sameAddr(body.vault, body.account)) return { ok: false, message: "The vault must be your Stackday vault, not your wallet." };
  if (sameAddr(body.vault, asset.token) || sameAddr(body.vault, USDC_BASE)) return { ok: false, message: "The vault address is not valid." };
  const parsed = parseBuildTail(body);
  return parsed.ok ? { ok: true, asset, amount: a.amount, account: body.account, vault: body.vault, side, ...parsed.v } : parsed;
}

function parseBuildTail(body: Record<string, unknown>): { ok: true; v: { provider: ProviderId; tool: string; payload: unknown } } | { ok: false; message: string } {
  const provider = body.provider;
  if (provider !== "lifi" && provider !== "kyberswap" && provider !== "velora") return { ok: false, message: "Unknown route provider." };
  const tool = typeof body.tool === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(body.tool) ? body.tool : null;
  if (!tool) return { ok: false, message: "Unknown route." };
  let size = 0;
  try {
    size = JSON.stringify(body.payload ?? null).length;
  } catch {
    return { ok: false, message: "Bad request." };
  }
  if (size > MAX_PAYLOAD_CHARS) return { ok: false, message: "Bad request." };
  return { ok: true, v: { provider, tool, payload: body.payload } };
}

/* ---------------------------------------------------------------------------------------------------------------
   Listed routes (phase 1)
--------------------------------------------------------------------------------------------------------------- */

export type ListedRoute = {
  /** Stable id within one list: provider plus tool. */
  id: string;
  provider: ProviderId;
  /** The aggregator that fills the trade (LI.FI's tool key, or the provider itself). */
  tool: string;
  /** "KyberSwap" */
  toolName: string;
  /** "LI.FI" when the route comes through LI.FI, else null. */
  via: string | null;
  /** Estimated tokens out (asset base units), after the provider's own fees. */
  out: string;
  /** Indicative minimum at 0.5% slippage. The firm minimum comes from the build. */
  minOut: string;
  /** Network cost estimate in US dollars, when the provider gives one. */
  gasUsd: number | null;
  /** A fee the provider takes out of the USDC (already counted in `out`), in USDC base units. */
  feeUsdc: string | null;
  /** Who takes that fee, in words ("LI.FI fixed fee 0.25%"). */
  feeLabel: string | null;
  /** Sent back unchanged to /api/routes/build. Checked there before use. */
  payload: unknown;
};

const minAt = (out: bigint, bps: number) => (out * BigInt(10_000 - bps)) / 10_000n;

type Expect = { asset: RouteAsset; amount: bigint; side?: Side };
/** The token the route spends and the token it buys. */
export const srcOf = (e: { asset: RouteAsset; side?: Side }): Address => (e.side === "sell" ? e.asset.token : USDC_BASE);
export const dstOf = (e: { asset: RouteAsset; side?: Side }): Address => (e.side === "sell" ? USDC_BASE : e.asset.token);

/** LI.FI POST /v1/advanced/routes: one row per tool. Only one-step, same-chain USDC -> asset swaps are kept. */
export function parseLifiRoutes(json: unknown, e: Expect): ListedRoute[] {
  if (!isRecord(json) || !Array.isArray(json.routes)) return [];
  const out: ListedRoute[] = [];
  const seen = new Set<string>();
  for (const r of json.routes) {
    if (!isRecord(r) || !Array.isArray(r.steps) || r.steps.length !== 1) continue;
    const step = r.steps[0];
    const checked = checkLifiStep(step, e);
    if (!checked) continue;
    const { tool, estimate } = checked;
    const amountOut = uint(estimate.toAmount);
    const amountMin = uint(estimate.toAmountMin);
    if (amountOut === null || amountOut <= 0n || amountMin === null || amountMin > amountOut) continue;
    if (!isAllowedRouter("lifi", estimate.approvalAddress)) continue;
    const id = `lifi:${tool}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const fee = lifiFee(estimate.feeCosts, srcOf(e));
    const gas = Array.isArray(estimate.gasCosts) ? estimate.gasCosts.reduce((a: number, g: unknown) => a + (isRecord(g) ? num(g.amountUSD) ?? 0 : 0), 0) : null;
    out.push({
      id,
      provider: "lifi",
      tool,
      toolName: toolNameOf(tool, step),
      via: "LI.FI",
      out: amountOut.toString(),
      minOut: amountMin.toString(),
      gasUsd: num(r.gasCostUSD) ?? gas,
      feeUsdc: fee && e.side !== "sell" ? fee.amount.toString() : null,
      feeLabel: fee ? fee.label : null,
      payload: step,
    });
  }
  return out;
}

/** The parts of a LI.FI step we rely on, or null when it is not a one-step swap on Base for `amount` (USDC -> asset, or asset -> USDC on a sell). */
export function checkLifiStep(step: unknown, e: Expect): { tool: string; estimate: Record<string, unknown> } | null {
  if (!isRecord(step) || step.type !== "lifi" && step.type !== "swap") return null;
  const tool = typeof step.tool === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(step.tool) ? step.tool : null;
  const a = step.action;
  const est = step.estimate;
  if (!tool || !isRecord(a) || !isRecord(est)) return null;
  if (Number(a.fromChainId) !== CHAIN_ID_BASE || Number(a.toChainId) !== CHAIN_ID_BASE) return null;
  if (!isRecord(a.fromToken) || !sameAddr(a.fromToken.address, srcOf(e))) return null;
  if (!isRecord(a.toToken) || !sameAddr(a.toToken.address, dstOf(e))) return null;
  if (uint(a.fromAmount) !== e.amount) return null;
  if (Array.isArray(step.includedSteps) && step.includedSteps.some((s) => !isRecord(s) || (s.type !== "swap" && s.type !== "protocol"))) return null;
  return { tool, estimate: est };
}

/** LI.FI's own fee (and any integrator fee), counted in the token spent (USDC on a buy). Stackday sets no integrator. */
export function lifiFee(feeCosts: unknown, token: Address = USDC_BASE): { amount: bigint; label: string } | null {
  if (!Array.isArray(feeCosts)) return null;
  let total = 0n;
  let pct = 0;
  for (const f of feeCosts) {
    if (!isRecord(f) || f.included !== true || !isRecord(f.token) || !sameAddr(f.token.address, token)) continue;
    const a = uint(f.amount);
    if (a === null) continue;
    total += a;
    pct += num(f.percentage) ?? 0;
  }
  if (total === 0n) return null;
  const p = Math.round(pct * 10_000) / 100;
  return { amount: total, label: `LI.FI fee${p > 0 ? ` ${p}%` : ""}` };
}

/** KyberSwap GET /base/api/v1/routes. */
export function parseKyberRoute(json: unknown, e: Expect): ListedRoute | null {
  if (!isRecord(json) || json.code !== 0 || !isRecord(json.data)) return null;
  const d = json.data;
  const s = d.routeSummary;
  if (!isRecord(s) || !isAllowedRouter("kyberswap", d.routerAddress)) return null;
  if (!sameAddr(s.tokenIn, srcOf(e)) || !sameAddr(s.tokenOut, dstOf(e)) || uint(s.amountIn) !== e.amount) return null;
  const amountOut = uint(s.amountOut);
  if (amountOut === null || amountOut <= 0n) return null;
  // An extra fee configured on the route would come out of our numbers; we never set one, so refuse any.
  if (isRecord(s.extraFee) && uint(s.extraFee.feeAmount) !== null && uint(s.extraFee.feeAmount) !== 0n) return null;
  return {
    id: "kyberswap:kyberswap",
    provider: "kyberswap",
    tool: "kyberswap",
    toolName: "KyberSwap",
    via: null,
    out: amountOut.toString(),
    minOut: minAt(amountOut, SLIPPAGE_BPS).toString(),
    gasUsd: num(s.gasUsd),
    feeUsdc: null,
    feeLabel: null,
    payload: s,
  };
}

/** Velora (ParaSwap) GET /prices, version 6.2, SELL. */
export function parseVeloraRoute(json: unknown, e: Expect): ListedRoute | null {
  if (!isRecord(json) || !isRecord(json.priceRoute)) return null;
  const p = json.priceRoute;
  if (!checkVeloraPriceRoute(p, e)) return null;
  const amountOut = veloraNetOut(p);
  if (amountOut === null || amountOut <= 0n) return null;
  const fee = veloraFeeLabel(p);
  return {
    id: "velora:velora",
    provider: "velora",
    tool: "velora",
    toolName: "Velora (ParaSwap)",
    via: null,
    out: amountOut.toString(),
    minOut: minAt(amountOut, SLIPPAGE_BPS).toString(),
    gasUsd: num(p.gasCostUSD),
    feeUsdc: null,
    feeLabel: fee,
    payload: p,
  };
}

export function checkVeloraPriceRoute(p: unknown, e: Expect): p is Record<string, unknown> {
  if (!isRecord(p)) return false;
  return (
    Number(p.network) === CHAIN_ID_BASE &&
    p.side === "SELL" &&
    p.version === "6.2" &&
    sameAddr(p.srcToken, srcOf(e)) &&
    sameAddr(p.destToken, dstOf(e)) &&
    uint(p.srcAmount) === e.amount &&
    isAllowedRouter("velora", p.contractAddress) &&
    isAllowedRouter("velora", p.tokenTransferProxy)
  );
}

/**
 * What Velora actually delivers: `destAmountAfterFee` (Velora takes a small fee out of the tokens, 0.01% in December
 * 2026, `partnerFee` in percent), else `destAmount` less that fee. Measured: the simulated receipt matched this exactly.
 */
export function veloraNetOut(p: Record<string, unknown>): bigint | null {
  const gross = uint(p.destAmount);
  if (gross === null) return null;
  const after = uint(p.destAmountAfterFee);
  const feeBps = BigInt(Math.round((num(p.partnerFee) ?? 0) * 100));
  const computed = gross - (gross * feeBps) / 10_000n;
  return after !== null && after <= gross ? (after < computed ? after : computed) : computed;
}

const veloraFeeLabel = (p: Record<string, unknown>): string | null => {
  const pct = num(p.partnerFee) ?? 0;
  return pct > 0 ? `Velora fee ${pct}%` : null;
};

/** Checks a Kyber routeSummary echoed back for a build. */
export function checkKyberSummary(s: unknown, e: Expect): s is Record<string, unknown> {
  return isRecord(s) && sameAddr(s.tokenIn, srcOf(e)) && sameAddr(s.tokenOut, dstOf(e)) && uint(s.amountIn) === e.amount;
}

/* ---------------------------------------------------------------------------------------------------------------
   Ranking
--------------------------------------------------------------------------------------------------------------- */

export type RankedRoute = ListedRoute & {
  /** Dollar value of `out` at `priceUsd8`, in USDC base units, when a price is known (on a sell, `out` itself). */
  valueUsdc: string | null;
  /** USDC paid (or, on a sell, received) per whole token, 6 decimals. */
  rateUsdc: string;
  best: boolean;
};

/**
 * Sorts routes by what the person ends up with: the dollar value of the tokens minus the network cost when a
 * price is known, else by tokens out. The first is marked best.
 */
export function rankRoutes(routes: readonly ListedRoute[], amount: bigint, decimals: number, priceUsd8: bigint | null, side: Side = "buy"): RankedRoute[] {
  const unit = 10n ** BigInt(decimals);
  if (side === "sell") {
    // `out` is USDC: rank by USDC received less the network cost.
    const ranked = routes.map((r) => {
      const out = BigInt(r.out);
      return { r: { ...r, valueUsdc: out.toString(), rateUsdc: amount > 0n ? ((out * unit) / amount).toString() : "0", best: false }, score: Number(out) / 1e6 - (r.gasUsd ?? 0) };
    });
    ranked.sort((a, b) => b.score - a.score || (BigInt(b.r.out) > BigInt(a.r.out) ? 1 : -1));
    if (ranked.length > 0) ranked[0].r.best = true;
    return ranked.map((x) => x.r);
  }
  const ranked = routes.map((r) => {
    const out = BigInt(r.out);
    const value = priceUsd8 !== null && priceUsd8 > 0n ? (out * priceUsd8) / unit / 100n : null; // 8 -> 6 decimals
    const score = value !== null ? Number(value) / 1e6 - (r.gasUsd ?? 0) : Number(out);
    return { r: { ...r, valueUsdc: value === null ? null : value.toString(), rateUsdc: out > 0n ? ((amount * unit) / out).toString() : "0", best: false }, score };
  });
  ranked.sort((a, b) => b.score - a.score || (BigInt(b.r.out) > BigInt(a.r.out) ? 1 : -1));
  if (ranked.length > 0) ranked[0].r.best = true;
  return ranked.map((x) => x.r);
}

/** A price string with up to 8 decimals ("351.37293501") as an 8-decimal integer, or null. */
export function priceToUsd8(v: unknown): bigint | null {
  if (typeof v !== "string" && typeof v !== "number") return null;
  const s = String(v);
  const m = /^([0-9]{1,12})(?:\.([0-9]+))?$/.exec(s);
  if (!m) return null;
  const p = BigInt(m[1]) * 10n ** 8n + BigInt((m[2] ?? "").slice(0, 8).padEnd(8, "0"));
  return p > 0n ? p : null;
}

/* ---------------------------------------------------------------------------------------------------------------
   Built routes (phase 2)
--------------------------------------------------------------------------------------------------------------- */

export type BuiltRoute = {
  provider: ProviderId;
  tool: string;
  toolName: string;
  via: string | null;
  chainId: number;
  /** Router the swap is sent to. */
  to: Address;
  data: `0x${string}`;
  /** Always "0". */
  value: string;
  /** Who the spent token (USDC, or the asset on a sell) is approved to, for exactly `amountIn`. Always equal to `to`. */
  spender: Address;
  account: Address;
  /** The receiver: the person's vault on a buy, their own wallet (the account) on a sell. */
  vault: Address;
  /** Missing means "buy" (routes built before sells existed). */
  side?: Side;
  token: Address;
  amountIn: string;
  out: string;
  /** The firm minimum the vault must receive (the simulation checks it). Never above `calldataMin`. */
  minOut: string;
  /** The floor written into the calldata itself (as one 32-byte word), which the router enforces on-chain. */
  calldataMin: string;
  feeUsdc: string | null;
  feeLabel: string | null;
  gasUsd: number | null;
  /** Server time of the build, milliseconds. */
  builtAt: number;
  /**
   * The oracle rule at build time (red-team M-1): "ok" (fresh price, 97% rule passed) or "stale" (market closed: the
   * last price, 26 hours to 7 days old, was used with the 90% rule and passed; the review says so). Set by the server;
   * the browser checks again.
   */
  oracleCheck?: "ok" | "stale";
};

type BuildCtx = { asset: RouteAsset; amount: bigint; account: Address; vault: Address; side?: Side };

/** LI.FI POST /v1/advanced/stepTransaction answer. */
export function parseLifiBuilt(json: unknown, c: BuildCtx, tool: string, toolName: string): Omit<BuiltRoute, "builtAt"> | null {
  if (!isRecord(json) || !isRecord(json.transactionRequest) || !isRecord(json.estimate)) return null;
  const step = checkLifiStep(json, c);
  if (!step || step.tool !== tool) return null;
  const t = json.transactionRequest;
  const fee = lifiFee(json.estimate.feeCosts, srcOf(c));
  const out = uint(json.estimate.toAmount);
  const min = uint(json.estimate.toAmountMin);
  if (out === null || min === null || typeof t.to !== "string" || typeof t.data !== "string") return null;
  return {
    provider: "lifi",
    tool,
    toolName,
    via: "LI.FI",
    chainId: Number(t.chainId),
    to: t.to as Address,
    data: t.data as `0x${string}`,
    value: isZeroValue(t.value) ? "0" : String(t.value),
    spender: json.estimate.approvalAddress as Address,
    account: c.account,
    vault: c.vault,
    token: c.asset.token,
    amountIn: c.amount.toString(),
    out: out.toString(),
    minOut: min.toString(),
    calldataMin: min.toString(),
    feeUsdc: fee && c.side !== "sell" ? fee.amount.toString() : null,
    feeLabel: fee ? fee.label : null,
    gasUsd: null,
    side: c.side ?? "buy",
  };
}

/** KyberSwap POST /base/api/v1/route/build answer. Kyber's minimum is its amountOut less our slippage. */
export function parseKyberBuilt(json: unknown, c: BuildCtx): Omit<BuiltRoute, "builtAt"> | null {
  if (!isRecord(json) || json.code !== 0 || !isRecord(json.data)) return null;
  const d = json.data;
  const out = uint(d.amountOut);
  if (out === null || uint(d.amountIn) !== c.amount || typeof d.routerAddress !== "string" || typeof d.data !== "string") return null;
  return {
    provider: "kyberswap",
    tool: "kyberswap",
    toolName: "KyberSwap",
    via: null,
    chainId: CHAIN_ID_BASE,
    to: d.routerAddress as Address,
    data: d.data as `0x${string}`,
    value: isZeroValue(d.transactionValue) ? "0" : String(d.transactionValue),
    spender: d.routerAddress as Address,
    account: c.account,
    vault: c.vault,
    token: c.asset.token,
    amountIn: c.amount.toString(),
    out: out.toString(),
    minOut: minAt(out, SLIPPAGE_BPS).toString(),
    calldataMin: minAt(out, SLIPPAGE_BPS).toString(),
    feeUsdc: null,
    feeLabel: null,
    gasUsd: num(d.gasUsd),
    side: c.side ?? "buy",
  };
}

/** Velora POST /transactions/8453 answer, with the priceRoute it was built from. */
export function parseVeloraBuilt(json: unknown, priceRoute: Record<string, unknown>, c: BuildCtx): Omit<BuiltRoute, "builtAt"> | null {
  if (!isRecord(json) || typeof json.to !== "string" || typeof json.data !== "string") return null;
  const gross = uint(priceRoute.destAmount);
  const out = veloraNetOut(priceRoute);
  if (gross === null || out === null) return null;
  return {
    provider: "velora",
    tool: "velora",
    toolName: "Velora (ParaSwap)",
    via: null,
    chainId: Number(json.chainId),
    to: json.to as Address,
    data: json.data as `0x${string}`,
    value: isZeroValue(json.value) ? "0" : String(json.value),
    spender: priceRoute.tokenTransferProxy as Address,
    account: c.account,
    vault: c.vault,
    token: c.asset.token,
    amountIn: c.amount.toString(),
    out: out.toString(),
    // Velora writes the floor on the amount before its fee; the vault's real floor is that less the fee.
    minOut: minAt(out, SLIPPAGE_BPS).toString(),
    calldataMin: minAt(gross, SLIPPAGE_BPS).toString(),
    feeUsdc: null,
    feeLabel: veloraFeeLabel(priceRoute),
    gasUsd: num(priceRoute.gasCostUSD),
    side: c.side ?? "buy",
  };
}

export type TxCheck = { ok: true } | { ok: false; reason: string };

/** True when `needle` (hex, no 0x) sits in the calldata as one whole 32-byte argument word (after the selector). */
export function hasWord(data: string, word64: string): boolean {
  const body = data.toLowerCase().slice(10);
  const w = word64.toLowerCase();
  for (let i = body.indexOf(w); i >= 0; i = body.indexOf(w, i + 1)) if (i % 64 === 0) return true;
  return false;
}
const addrWord = (a: string) => a.slice(2).toLowerCase().padStart(64, "0");
const uintWord = (n: bigint) => n.toString(16).padStart(64, "0");

/**
 * The checks a built route must pass, on the server before it is returned and again in the browser right before the
 * person signs:
 *   - allowlisted router and spender (spender equal to router), no ETH sent, Base only;
 *   - the exact request echoed (wallet, vault, token, amount);
 *   - the calldata DECODED with the router's own signature (decode.ts): receiver is the vault, it spends USDC, the
 *     whole amount, and buys the asset, and its floor equals `calldataMin` (red-team L-1). As an extra, the vault and
 *     the floor must also appear as whole, aligned 32-byte words;
 *   - a minimum that is positive, not above the estimate, not more than 1% under it, and not above the floor.
 * The oracle rule (`checkOracleFloor`) and the simulation (`checkSimulation`) are separate checks on top.
 */
export function validateBuiltTx(b: BuiltRoute | Omit<BuiltRoute, "builtAt">, req: { account: Address; vault: Address; token: Address; amount: bigint; side?: Side }): TxCheck {
  const no = (reason: string): TxCheck => ({ ok: false, reason });
  const side = req.side ?? "buy";
  if ((b.side ?? "buy") !== side) return no("buy and sell are mixed up");
  // On a sell the receiver is the wallet itself.
  if (side === "sell" && !sameAddr(req.vault, req.account)) return no("a sale must pay your own wallet");
  const src = side === "sell" ? req.token : USDC_BASE;
  const dst = side === "sell" ? USDC_BASE : req.token;
  if (b.provider !== "lifi" && b.provider !== "kyberswap" && b.provider !== "velora") return no("unknown provider");
  if (b.chainId !== CHAIN_ID_BASE) return no("wrong chain");
  if (!isAllowedRouter(b.provider, b.to)) return no("router not allowed");
  if (!isAllowedRouter(b.provider, b.spender) || !sameAddr(b.spender, b.to)) return no("spender not allowed");
  if (!isZeroValue(b.value)) return no("sends ETH");
  if (typeof b.data !== "string" || !/^0x[0-9a-fA-F]{8,}$/.test(b.data) || b.data.length % 2 !== 0) return no("bad calldata");
  if (!sameAddr(b.account, req.account) || !sameAddr(b.vault, req.vault) || !sameAddr(b.token, req.token)) return no("does not match the request");
  if (uint(b.amountIn) !== req.amount) return no("wrong amount");
  const out = uint(b.out);
  const min = uint(b.minOut);
  if (out === null || min === null || min <= 0n || min > out) return no("bad minimum");
  if (min * 10_000n < out * (10_000n - MAX_MIN_GAP_BPS)) return no("minimum too low");
  const floor = uint(b.calldataMin);
  if (floor === null || floor < min || floor * 10_000n < out * (10_000n - MAX_MIN_GAP_BPS) || floor > out) return no("bad calldata minimum");
  const d = decodeSwap(b.provider, b.data);
  if (!d) return no("calldata is not a known swap");
  if (!sameAddr(d.receiver, req.vault)) return no("vault is not the receiver");
  if (!sameAddr(d.srcToken, src) || !sameAddr(d.dstToken, dst)) return no("wrong tokens in the calldata");
  if (d.amountIn !== req.amount) return no("wrong amount in the calldata");
  if (d.minOut !== floor) return no("minimum is not in the calldata");
  // Extra: both as whole, aligned argument words too.
  if (!hasWord(b.data, addrWord(req.vault)) || !hasWord(b.data, uintWord(floor))) return no("calldata words do not line up");
  return { ok: true };
}

/** True when a built route is too old to sign. */
export const isStale = (builtAt: number, now: number) => !(now - builtAt <= MAX_BUILD_AGE_MS && builtAt <= now + 5_000);

/* ---------------------------------------------------------------------------------------------------------------
   Oracle floor (red-team M-1): the same 3% rule as /api/quote
--------------------------------------------------------------------------------------------------------------- */

/** The minimum, priced at a fresh oracle, must be worth at least this share of the USDC paid (97%). */
export const MIN_VALUE_BPS = 9_700n;
/** The oracle counts as fresh for this long (26 hours, as in lib/quote/market.ts and lib/network.ts). */
export const ORACLE_FRESH_S = 26 * 3600;
/**
 * Market closed (feed older than 26 hours, every weekend on Base): the same check runs against the last price with a
 * wider band, the minimum worth at least 90% of the USDC paid (re-audit M-1). Older than 7 days: refused.
 */
export const MIN_VALUE_LAST_PRICE_BPS = 9_000n;
export const ORACLE_MAX_AGE_S = 7 * 24 * 3600;

export type OracleFloor =
  /** Fresh price, 97% rule passed. */
  | { status: "ok"; valueUsdc: bigint }
  /** Market closed: the last price (26 hours to 7 days old) was used with the 90% rule, and it passed. */
  | { status: "stale"; valueUsdc: bigint; ageS: number }
  /** Callers refuse: the price could not be read. */
  | { status: "unreadable" }
  /** Callers refuse: the last price is more than 7 days old, or dated in the future. */
  | { status: "too_old" }
  /** Callers refuse: the minimum is worth less than `bps` of the USDC paid at the price used. */
  | { status: "refused"; valueUsdc: bigint; bps: bigint; lastPrice: boolean };

/**
 * Prices the route's minimum at the Chainlink price (8 decimals). Fresh price (26 hours or newer): refused under 97% of
 * the USDC paid, the same rule as `checkAgainstOracle` for /api/quote. Last price 26 hours to 7 days old (market
 * closed): refused under 90%. Older, future-dated or unreadable: refused. `minOut` is in the asset's own decimals.
 */
export function checkOracleFloor(p: { minOut: bigint; decimals: number; amount: bigint; oracle: { price: bigint; updatedAt: number } | undefined | null; nowS: number }): OracleFloor {
  const o = p.oracle;
  if (!o || typeof o.price !== "bigint" || o.price <= 0n || !Number.isFinite(o.updatedAt) || o.updatedAt <= 0) return { status: "unreadable" };
  const ageS = p.nowS - o.updatedAt;
  if (o.updatedAt > p.nowS + 60 || ageS > ORACLE_MAX_AGE_S) return { status: "too_old" };
  const lastPrice = ageS > ORACLE_FRESH_S;
  const bps = lastPrice ? MIN_VALUE_LAST_PRICE_BPS : MIN_VALUE_BPS;
  const valueUsdc = (p.minOut * o.price) / 10n ** BigInt(p.decimals) / 100n; // 8 -> 6 decimals
  if (valueUsdc * 10_000n < p.amount * bps) return { status: "refused", valueUsdc, bps, lastPrice };
  return lastPrice ? { status: "stale", valueUsdc, ageS: Math.max(0, ageS) } : { status: "ok", valueUsdc };
}

/**
 * The same rule for a sell: the USDC minimum must be at least 97% (fresh price) or 90% (market closed, last price up
 * to 7 days old) of what the sold amount is worth at the Chainlink price. `valueUsdc` is that worth.
 */
export function checkSellOracleFloor(p: { minOutUsdc: bigint; decimals: number; amount: bigint; oracle: { price: bigint; updatedAt: number } | undefined | null; nowS: number }): OracleFloor {
  const o = p.oracle;
  if (!o || typeof o.price !== "bigint" || o.price <= 0n || !Number.isFinite(o.updatedAt) || o.updatedAt <= 0) return { status: "unreadable" };
  const ageS = p.nowS - o.updatedAt;
  if (o.updatedAt > p.nowS + 60 || ageS > ORACLE_MAX_AGE_S) return { status: "too_old" };
  const lastPrice = ageS > ORACLE_FRESH_S;
  const bps = lastPrice ? MIN_VALUE_LAST_PRICE_BPS : MIN_VALUE_BPS;
  const valueUsdc = (p.amount * o.price) / 10n ** BigInt(p.decimals) / 100n; // 8 -> 6 decimals
  if (valueUsdc <= 0n || p.minOutUsdc * 10_000n < valueUsdc * bps) return { status: "refused", valueUsdc, bps, lastPrice };
  return lastPrice ? { status: "stale", valueUsdc, ageS: Math.max(0, ageS) } : { status: "ok", valueUsdc };
}

/** Plain words for an oracle refusal, shared by the server and the browser. Null when the route may go on. */
export function oracleRefusal(f: OracleFloor, side: Side = "buy"): string | null {
  if (f.status === "unreadable") return "The market price could not be read, so the route was not used. Try again.";
  if (f.status === "too_old") return "The last market price is more than 7 days old, so the route could not be checked and was not used.";
  if (f.status === "refused") {
    const what = side === "sell" ? "of what you sell is worth" : "of what you pay";
    return f.lastPrice
      ? `The market is closed. At the last market price, this route's minimum is worth less than 90% ${what}, so it was refused.`
      : `At the market price, this route's minimum is worth less than 97% ${what}, so it was refused.`;
  }
  return null;
}

/* ---------------------------------------------------------------------------------------------------------------
   Simulation check (client, before signing)
--------------------------------------------------------------------------------------------------------------- */

/**
 * Results of eth_simulateV1 over [vault balance, wallet USDC, approve, swap, vault balance, wallet USDC],
 * in that order. `ok` false or a missing number on any call means the simulation did not succeed.
 */
export type SimResult = { ok: boolean; value?: bigint }[];

/** One ERC-20 Transfer seen in the simulated approve and swap calls. */
export type Transfer = { token: Address; from: Address; to: Address; value: bigint };

export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/**
 * ERC-20 Transfer events out of raw logs. Returns null (fail closed) if a log with the Transfer topic cannot be read
 * as one (ERC-721 transfers, with the amount as a fourth topic, are not expected here and also give null).
 */
export function transfersFromLogs(logs: readonly { address: string; topics: readonly string[]; data: string }[]): Transfer[] | null {
  const out: Transfer[] = [];
  for (const l of logs) {
    if (!l.topics || l.topics.length === 0 || l.topics[0]?.toLowerCase() !== TRANSFER_TOPIC) continue;
    if (l.topics.length !== 3 || !/^0x[0-9a-fA-F]{64}$/.test(l.data ?? "")) return null;
    const a = (t: string) => ("0x" + t.slice(-40)) as Address;
    out.push({ token: l.address as Address, from: a(l.topics[1]), to: a(l.topics[2]), value: BigInt(l.data) });
  }
  return out;
}

/** Share of the vault's receipt other addresses may keep of the asset (a provider fee taken in the token: Velora 0.01%). */
export const OTHER_GAIN_BPS = 10n;

/**
 * The money-movement rules over the simulated Transfer events (red-team M-1):
 *   - the wallet sends nothing except USDC, and at most `amount` of it;
 *   - the asset ends up in the vault: no other address gains more than 0.1% of what the vault got (routers and pools
 *     pass it along and end at zero or below; a disclosed fee in the token, such as Velora's 0.01%, fits under it).
 */
export function checkTransfers(transfers: Transfer[] | null | undefined, p: { account: Address; vault: Address; token: Address; amount: bigint }): { ok: true } | { ok: false; reason: string } {
  if (!Array.isArray(transfers)) return { ok: false, reason: "The check before signing could not read the token transfers." };
  let usdcOut = 0n;
  const net = new Map<string, bigint>();
  for (const t of transfers) {
    if (sameAddr(t.from, p.account)) {
      if (!sameAddr(t.token, USDC_BASE)) return { ok: false, reason: "The trade would move another token out of your wallet, so it was refused." };
      usdcOut += t.value;
    }
    if (sameAddr(t.token, p.token)) {
      net.set(lower(t.to), (net.get(lower(t.to)) ?? 0n) + t.value);
      net.set(lower(t.from), (net.get(lower(t.from)) ?? 0n) - t.value);
    }
  }
  if (usdcOut > p.amount) return { ok: false, reason: "The trade would take more USDC than you entered, so it was refused." };
  const toVault = net.get(lower(p.vault)) ?? 0n;
  if (toVault <= 0n) return { ok: false, reason: "The stock would not arrive in your vault, so the route was refused." };
  let others = 0n;
  for (const [who, v] of net) if (who !== lower(p.vault) && who !== "0x0000000000000000000000000000000000000000" && v > 0n) others += v;
  if (others * 10_000n > toVault * OTHER_GAIN_BPS) return { ok: false, reason: "Part of the stock would go somewhere other than your vault, so the route was refused." };
  return { ok: true };
}

export type SimCheck = { ok: true; received: bigint; spent: bigint } | { ok: false; reason: string };

/** Index of each call in the simulated batch (see lib/routes/simulate.ts). */
export const SIM = { vaultBefore: 0, usdcBefore: 1, approve: 2, swap: 3, vaultAfter: 4, usdcAfter: 5 } as const;

/**
 * Refuses unless every simulated call succeeded, the vault's token balance rose by at least `minOut`, the wallet's
 * USDC fell by at most `amount`, and the Transfer events pass `checkTransfers` (nothing but USDC, up to the amount,
 * leaves the wallet; the asset lands in the vault). Fails closed: anything missing or odd is a refusal.
 */
export function checkSimulation(
  results: SimResult | null | undefined,
  p: { amount: bigint; minOut: bigint; account: Address; vault: Address; token: Address; transfers: Transfer[] | null | undefined },
): SimCheck {
  if (!Array.isArray(results) || results.length !== 6) return { ok: false, reason: "The check before signing could not run. Try again." };
  if (p.minOut <= 0n || p.amount <= 0n) return { ok: false, reason: "The route has no minimum, so it was refused." };
  if (!results[SIM.approve].ok) return { ok: false, reason: "The approval failed in the check before signing." };
  if (!results[SIM.swap].ok) return { ok: false, reason: "The trade failed in the check before signing. Try another route or refresh." };
  const v0 = results[SIM.vaultBefore];
  const v1 = results[SIM.vaultAfter];
  const u0 = results[SIM.usdcBefore];
  const u1 = results[SIM.usdcAfter];
  for (const r of [v0, v1, u0, u1]) if (!r.ok || typeof r.value !== "bigint" || r.value < 0n) return { ok: false, reason: "The check before signing could not read the balances." };
  const received = (v1.value as bigint) - (v0.value as bigint);
  const spent = (u0.value as bigint) - (u1.value as bigint);
  if (spent > p.amount) return { ok: false, reason: "The trade would take more USDC than you entered, so it was refused." };
  if (received < p.minOut) return { ok: false, reason: "Your vault would receive less than the minimum, so the route was refused." };
  const t = checkTransfers(p.transfers, p);
  if (!t.ok) return t;
  return { ok: true, received, spent };
}

/* ---------------------------------------------------------------------------------------------------------------
   Sell simulation check (client, before signing)
--------------------------------------------------------------------------------------------------------------- */

/**
 * The money-movement rules for a sell over the simulated Transfer events:
 *   - the wallet sends nothing but the asset, at most `amount` of it;
 *   - the Stackday vault (when the batch first moves the asset out of it) sends nothing but the asset, only to the
 *     wallet, and at most `amount`;
 *   - the USDC ends up in the wallet: no other address gains more than 0.1% of what the wallet got.
 */
export function checkSellTransfers(
  transfers: Transfer[] | null | undefined,
  p: { account: Address; stackVault: Address | null; token: Address; amount: bigint },
): { ok: true } | { ok: false; reason: string } {
  if (!Array.isArray(transfers)) return { ok: false, reason: "The check before signing could not read the token transfers." };
  let assetOut = 0n;
  let fromVault = 0n;
  const net = new Map<string, bigint>();
  for (const t of transfers) {
    if (sameAddr(t.from, p.account)) {
      if (!sameAddr(t.token, p.token)) return { ok: false, reason: "The sale would move another token out of your wallet, so it was refused." };
      assetOut += t.value;
    }
    if (p.stackVault && sameAddr(t.from, p.stackVault)) {
      if (!sameAddr(t.token, p.token) || !sameAddr(t.to, p.account)) return { ok: false, reason: "The sale would move something out of your vault other than to your wallet, so it was refused." };
      fromVault += t.value;
    }
    if (sameAddr(t.token, USDC_BASE)) {
      net.set(lower(t.to), (net.get(lower(t.to)) ?? 0n) + t.value);
      net.set(lower(t.from), (net.get(lower(t.from)) ?? 0n) - t.value);
    }
  }
  if (assetOut > p.amount) return { ok: false, reason: "The sale would take more than the amount you entered, so it was refused." };
  if (fromVault > p.amount) return { ok: false, reason: "More would leave your vault than you are selling, so the sale was refused." };
  const toWallet = net.get(lower(p.account)) ?? 0n;
  if (toWallet <= 0n) return { ok: false, reason: "The USDC would not arrive in your wallet, so the route was refused." };
  let others = 0n;
  for (const [who, v] of net) if (who !== lower(p.account) && who !== "0x0000000000000000000000000000000000000000" && v > 0n) others += v;
  if (others * 10_000n > toWallet * OTHER_GAIN_BPS) return { ok: false, reason: "Part of the USDC would go somewhere other than your wallet, so the route was refused." };
  return { ok: true };
}

export type SellSimResult = { before: SimResult; steps: SimResult; after: SimResult };

/**
 * A sell's simulated batch: wallet asset and USDC before, then the steps (an optional move out of the vault, the
 * approval, the swap), then wallet asset and USDC after. Refuses unless every step succeeded, the wallet's USDC rose by
 * at least `minOut`, and the transfers pass `checkSellTransfers`. Fails closed.
 */
export function checkSellSimulation(
  r: SellSimResult | null | undefined,
  p: { amount: bigint; minOut: bigint; account: Address; stackVault: Address | null; token: Address; transfers: Transfer[] | null | undefined },
): SimCheck {
  if (!r || r.before.length !== 2 || r.after.length !== 2 || r.steps.length < 2 || r.steps.length > 3) return { ok: false, reason: "The check before signing could not run. Try again." };
  if (p.minOut <= 0n || p.amount <= 0n) return { ok: false, reason: "The route has no minimum, so it was refused." };
  if (r.steps.some((x) => !x.ok)) return { ok: false, reason: "The sale failed in the check before signing. Try another route or refresh." };
  for (const x of [...r.before, ...r.after]) if (!x.ok || typeof x.value !== "bigint" || x.value < 0n) return { ok: false, reason: "The check before signing could not read the balances." };
  const received = (r.after[1].value as bigint) - (r.before[1].value as bigint);
  const spent = (r.before[0].value as bigint) - (r.after[0].value as bigint);
  if (received < p.minOut) return { ok: false, reason: "Your wallet would receive less USDC than the minimum, so the route was refused." };
  const t = checkSellTransfers(p.transfers, p);
  if (!t.ok) return t;
  return { ok: true, received, spent };
}
