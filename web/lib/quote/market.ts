/**
 * Market price for a buy: pure logic behind /api/quote. No network calls here, so every rule is unit
 * tested (market.test.ts). The calls themselves live in service.ts and the route.
 *
 * What the number means (issue #43): Stackday's contracts can only fill a buy through the ONE pool each
 * asset is fixed to in SlipstreamSwapAdapter. So the primary number is what that exact pool would give,
 * read with a simulated swap (lib/quote/PoolQuoter.sol). An all-DEX aggregator price is never shown as
 * the user's price, because the contract cannot fill it. Other apps' quotes (LI.FI, Relay) are a labelled
 * reference row only.
 */

export type Address = `0x${string}`;

/** Smallest and largest buy the quote route answers, in USDC base units (6 decimals): $1 and $10,000. */
export const MIN_QUOTE_USDC = 1_000_000n;
export const MAX_QUOTE_USDC = 10_000_000_000n;
/** A quote more than this far (in basis points) from the oracle is rejected, unless the oracle is old. */
export const MAX_ORACLE_GAP_BPS = 300n;
/** The oracle counts as old after this long (26 hours, the same limit as lib/network.ts and the deploy script). */
export const ORACLE_OLD_AFTER_S = 26 * 3600;
/** How long a pool quote is reused by the server. */
export const POOL_TTL_MS = 12_000;
/** How long the other apps' quotes are reused (their keyless limits are small). */
export const COMPARE_TTL_MS = 120_000;
/** A market quote older than this (seconds) is never used for a buy floor. */
export const FLOOR_MAX_QUOTE_AGE_S = 60;
/** Room under the market quote when it sets a buy floor, in basis points (0.5%). */
export const FLOOR_TOLERANCE_BPS = 50n;
/** One overall deadline for a whole display quote request (chain, fallback and reference calls together). */
export const DEADLINE_MS = 6_000;
/** The exact-amount request (the claim button) has a SHORTER server deadline than the browser's wait (EXACT_TIMEOUT_MS in client.ts), so a slow chain gives a clear failure, never a silent client timeout. */
export const DEADLINE_EXACT_MS = 3_000;
/** A last good quote may stand in for a refused one for this long, with its age shown. */
export const STALE_SERVE_S = 30;
/** Shared-cache amounts are floored to this many significant figures (4 is about 0.1% buckets). */
export const SNAP_DIGITS = 4;

/** An asset the route may quote: from the network's deployment file only. */
export type QuoteAsset = { symbol: string; token: Address; pool: Address; feed: Address; decimals: number };

const isAddress = (a: unknown): a is Address => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && !/^0x0{40}$/.test(a);

/**
 * Assets with a token, a feed and a pool in the deployment file (keys `SYMBOL`, `SYMBOLFeed`, `SYMBOLPool`).
 * `decimalsOf` gives the token's decimals; assets it does not know are left out.
 */
export function quoteAssets(deployment: Record<string, unknown>, decimalsOf: (symbol: string) => number | undefined): QuoteAsset[] {
  const symbols = Array.isArray(deployment.assetSymbols) ? (deployment.assetSymbols as unknown[]) : [];
  const out: QuoteAsset[] = [];
  for (const s of symbols) {
    if (typeof s !== "string") continue;
    const token = deployment[s];
    const pool = deployment[`${s}Pool`];
    const feed = deployment[`${s}Feed`];
    const decimals = decimalsOf(s);
    if (isAddress(token) && isAddress(pool) && isAddress(feed) && decimals !== undefined) out.push({ symbol: s, token, pool, feed, decimals });
  }
  return out;
}

export type ParsedRequest = { ok: true; asset: QuoteAsset; usdcIn: bigint; compare: boolean; exact: boolean } | { ok: false; status: number; message: string };

/**
 * Checks the query: `asset` (a symbol from the allowlist), `amount` (whole USDC base units), optional `compare=1`
 * and optional `exact=1` (the claim button asks for the exact amount; the polling display uses snapped amounts).
 */
export function parseRequest(params: URLSearchParams, assets: readonly QuoteAsset[]): ParsedRequest {
  const symbol = params.get("asset") ?? "";
  const asset = assets.find((a) => a.symbol === symbol);
  if (!asset) return { ok: false, status: 400, message: "That asset is not available for a market price." };
  const raw = params.get("amount") ?? "";
  if (!/^[1-9][0-9]{0,12}$/.test(raw)) return { ok: false, status: 400, message: "The amount must be a whole number of USDC base units (6 decimals)." };
  const usdcIn = BigInt(raw);
  if (usdcIn < MIN_QUOTE_USDC) return { ok: false, status: 400, message: "The smallest amount quoted is 1 USDC." };
  if (usdcIn > MAX_QUOTE_USDC) return { ok: false, status: 400, message: "The largest amount quoted is 10,000 USDC." };
  return { ok: true, asset, usdcIn, compare: params.get("compare") === "1", exact: params.get("exact") === "1" };
}

/**
 * The amount the shared cache is keyed on: floored to 4 significant figures (about 0.1%), never below $1. Many different
 * typed amounts share one simulation, and an outsider cannot tell whether an exact amount was asked.
 */
export function snapAmount(usdcIn: bigint): bigint {
  const digits = usdcIn.toString().length;
  if (digits <= SNAP_DIGITS) return usdcIn < MIN_QUOTE_USDC ? MIN_QUOTE_USDC : usdcIn;
  const unit = 10n ** BigInt(digits - SNAP_DIGITS);
  const s = (usdcIn / unit) * unit;
  return s < MIN_QUOTE_USDC ? MIN_QUOTE_USDC : s;
}

/** USD per whole token with 8 decimals (the feed's format) for `usdcIn` (6 decimals) buying `out` (token base units). */
export function impliedPrice(usdcIn: bigint, out: bigint, tokenDecimals: number): bigint {
  if (out <= 0n) return 0n;
  return (usdcIn * 10n ** BigInt(tokenDecimals) * 100n) / out;
}

export type Oracle = { price: bigint; updatedAt: number };

export type OracleCheck = {
  /** ok: close to the oracle. rejected: too far while the oracle is fresh. unchecked: no oracle price to compare with. */
  status: "ok" | "rejected" | "unchecked";
  /** Market price minus oracle price, in basis points of the oracle (negative: market cheaper). null when unchecked. */
  gapBps: number | null;
  oracleAgeS: number | null;
  /** The oracle is older than 26 hours (or from the future): the 3% rule is NOT applied. */
  oracleOld: boolean;
  /** The oracle timestamp is in the future (a bad feed or clock). Also counts as `oracleOld`. */
  oracleFuture: boolean;
};

/**
 * The 3% rule. A quote more than 3% from the oracle is rejected, unless the oracle is over 26 hours old
 * (market closed: the oracle is the thing that is wrong, so the pool price may still be right).
 */
export function checkAgainstOracle(price8: bigint, oracle: Oracle | undefined, nowS: number): OracleCheck {
  if (!oracle || oracle.price <= 0n || price8 <= 0n) return { status: "unchecked", gapBps: null, oracleAgeS: null, oracleOld: false, oracleFuture: false };
  const age = nowS - oracle.updatedAt;
  const oracleFuture = age < -60;
  const oracleOld = oracle.updatedAt <= 0 || age > ORACLE_OLD_AFTER_S || oracleFuture;
  const diff = price8 - oracle.price;
  const gapBps = Number((diff * 10_000n) / oracle.price);
  // Exact comparison (no rounding to whole basis points): more than 3.00% either way is rejected.
  const tooFar = (diff < 0n ? -diff : diff) * 10_000n > MAX_ORACLE_GAP_BPS * oracle.price;
  if (!oracleOld && tooFar) return { status: "rejected", gapBps, oracleAgeS: age, oracleOld, oracleFuture };
  return { status: "ok", gapBps, oracleAgeS: age, oracleOld, oracleFuture };
}

/** Round an amount down to two significant figures (at least 1 USDC): the other apps are asked in steps, so one answer serves many amounts. */
export function roundForCompare(usdcIn: bigint): bigint {
  if (usdcIn < MIN_QUOTE_USDC) return MIN_QUOTE_USDC;
  const digits = usdcIn.toString().length;
  const unit = 10n ** BigInt(digits - 2);
  return (usdcIn / unit) * unit;
}

// ---- Answers from other sources. Each parser returns null when the answer does not look as expected.

const big = (v: unknown): bigint | null => {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  if (typeof v === "string" && /^[0-9]{1,40}$/.test(v)) return BigInt(v);
  return null;
};
const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const lower = (a: unknown) => (typeof a === "string" ? a.toLowerCase() : "");

export type OtherQuote = { out: bigint; route: string; feeUsdc: bigint | null };

/** LI.FI (Jumper's backend) /v1/quote answer. The fee is the USDC "feeCosts" LI.FI adds on top. */
export function parseLifi(json: unknown, usdc: Address): OtherQuote | null {
  const j = rec(json);
  const est = rec(j?.estimate);
  const out = big(est?.toAmount);
  if (!est || out === null || out <= 0n) return null;
  const costs = Array.isArray(est.feeCosts) ? est.feeCosts : [];
  let fee = 0n;
  for (const c of costs) {
    const r = rec(c);
    const token = rec(r?.token);
    const amount = big(r?.amount);
    if (amount !== null && lower(token?.address) === usdc.toLowerCase()) fee += amount;
  }
  const steps = Array.isArray(j?.includedSteps) ? (j!.includedSteps as unknown[]) : [];
  const swap = steps.map(rec).find((s) => s?.type === "swap");
  return { out, route: typeof swap?.tool === "string" ? swap.tool : typeof j?.tool === "string" ? (j.tool as string) : "unknown", feeUsdc: fee };
}

/** Relay /quote/v2 answer. The fee is the "relayer" amount in USDC. */
export function parseRelay(json: unknown): OtherQuote | null {
  const j = rec(json);
  const details = rec(j?.details);
  const out = big(rec(rec(details?.currencyOut))?.amount);
  if (!details || out === null || out <= 0n) return null;
  const relayer = rec(rec(j?.fees)?.relayer);
  const route = rec(rec(details.route)?.origin);
  return { out, route: typeof route?.router === "string" ? route.router : "unknown", feeUsdc: big(relayer?.amount) };
}

/** What a fallback answer must be about: the amount asked and the two tokens, so an answer for another trade is refused. */
export type Expect = { usdcIn: bigint; tokenIn: Address; tokenOut: Address };

/**
 * KyberSwap route answer, accepted only when it is for the amount and tokens asked AND the WHOLE route is the
 * one allowed pool: every hop goes through `pool` and nothing else. Anything else the contract cannot fill.
 */
export function parseKyberSamePool(json: unknown, pool: Address, expect: Expect): bigint | null {
  const data = rec(rec(json)?.data);
  const summary = rec(data?.routeSummary);
  const out = big(summary?.amountOut);
  const route = summary?.route;
  if (!summary || out === null || out <= 0n || !Array.isArray(route) || route.length === 0) return null;
  if (big(summary.amountIn) !== expect.usdcIn) return null;
  if (lower(summary.tokenIn) !== expect.tokenIn.toLowerCase() || lower(summary.tokenOut) !== expect.tokenOut.toLowerCase()) return null;
  for (const path of route) {
    if (!Array.isArray(path) || path.length === 0) return null;
    for (const hop of path) if (lower(rec(hop)?.pool) !== pool.toLowerCase()) return null;
  }
  return out;
}

/** ParaSwap price answer, accepted only for the amount and tokens asked and when the whole route is one swap through `pool`. */
export function parseParaswapSamePool(json: unknown, pool: Address, expect: Expect): bigint | null {
  const pr = rec(rec(json)?.priceRoute);
  const out = big(pr?.destAmount);
  const routes = pr?.bestRoute;
  if (!pr || out === null || out <= 0n || !Array.isArray(routes) || routes.length !== 1) return null;
  if (big(pr.srcAmount) !== expect.usdcIn) return null;
  if (lower(pr.srcToken) !== expect.tokenIn.toLowerCase() || lower(pr.destToken) !== expect.tokenOut.toLowerCase()) return null;
  const swaps = rec(routes[0])?.swaps;
  if (!Array.isArray(swaps) || swaps.length !== 1) return null;
  const exchanges = rec(swaps[0])?.swapExchanges;
  if (!Array.isArray(exchanges) || exchanges.length !== 1) return null;
  const pools = rec(exchanges[0])?.poolAddresses;
  if (!Array.isArray(pools) || pools.length !== 1 || lower(pools[0]) !== pool.toLowerCase()) return null;
  return out;
}

// ---- The route's answer.

export type OtherRow = {
  name: string;
  status: "ok" | "unavailable" | "limited";
  /** Tokens out, base units, as a string. */
  out?: string;
  /** USD per token, 8 decimals, as a string. Includes the fee below. */
  price?: string;
  feeUsdc?: string;
  route?: string;
  quotedAt?: number;
  note: string;
};

/**
 * `checked` is true ONLY when the 3% rule actually ran and passed. `old` means the oracle was over 26 hours old or
 * from the future, so the rule was skipped (and `checked` is false).
 */
export type OracleInfo = { price: string; updatedAt: number; ageS: number | null; gapBps: number | null; checked: boolean; old: boolean; future?: boolean };

export type QuoteOk = {
  ok: true;
  asset: string;
  usdcIn: string;
  out: string;
  decimals: number;
  /** USD per token, 8 decimals, as a string. */
  price: string;
  pool: Address;
  /** pool: simulated swap on the exact pool. aggregator_same_pool: an aggregator limited to that same pool (estimate, used only when the simulation fails). */
  source: "pool" | "aggregator_same_pool";
  exact: boolean;
  /** When the number was read, milliseconds since 1970. */
  quotedAt: number;
  oracle: OracleInfo;
  others?: OtherRow[];
  /** True when this is the last good quote, served because a fresh one was not allowed right now. quotedAt is its real time. */
  stale?: boolean;
  notes: string[];
};

export type QuoteFailReason = "testnet" | "not_deployed" | "bad_request" | "far_from_oracle" | "partial_fill" | "unavailable" | "busy";

/** HTTP status for an answer. Only a real quote is 200 and may be cached by a CDN; a temporary failure is never cached. */
export function statusFor(r: { ok: boolean; reason?: QuoteFailReason }): number {
  if (r.ok) return 200;
  switch (r.reason) {
    case "busy":
      return 429;
    case "unavailable":
    case "not_deployed":
      return 503;
    case "testnet":
      return 404;
    case "bad_request":
      return 400;
    default:
      return 200; // far_from_oracle, partial_fill: a real answer about the pool, sent without caching
  }
}
export type QuoteFail = { ok: false; reason: QuoteFailReason; message: string; quotedAt: number; oracle?: OracleInfo };
export type QuoteResponse = QuoteOk | QuoteFail;

export const oracleInfo = (oracle: Oracle | undefined, check: OracleCheck): OracleInfo => ({
  price: (oracle?.price ?? 0n).toString(),
  updatedAt: oracle?.updatedAt ?? 0,
  ageS: check.oracleAgeS,
  gapBps: check.gapBps,
  checked: check.status === "ok" && !check.oracleOld,
  old: check.oracleOld,
  future: check.oracleFuture,
});

/** Plain-English reason shown when there is no usable market price. */
export function failMessage(reason: QuoteFailReason, gapBps?: number | null): string {
  switch (reason) {
    case "testnet":
      return "Market prices are not available on the test network.";
    case "not_deployed":
      return "Market prices start when Stackday is live on Base.";
    case "bad_request":
      return "That request could not be quoted.";
    case "far_from_oracle":
      return `The market price is ${gapBps === null || gapBps === undefined ? "far" : `${Math.abs(gapBps / 100).toFixed(1)}%`} away from the oracle price, which is more than the 3% safety limit, so it is not shown.`;
    case "partial_fill":
      return "The pool is too small to fill this whole amount at once.";
    case "busy":
      return "Too many price requests right now. Try again in a moment.";
    default:
      return "The market price could not be read right now.";
  }
}
