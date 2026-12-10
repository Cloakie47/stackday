import { test } from "node:test";
import assert from "node:assert/strict";
import {
  MAX_QUOTE_USDC,
  checkAgainstOracle,
  impliedPrice,
  oracleInfo,
  parseKyberSamePool,
  parseLifi,
  parseParaswapSamePool,
  parseRelay,
  parseRequest,
  quoteAssets,
  roundForCompare,
  snapAmount,
  statusFor,
  type Address,
} from "./market.ts";

const POOL = "0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6" as Address;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const dep = {
  assetSymbols: ["AAPLc"],
  AAPLc: "0xb200000000000000000000C2e324d24d7eEcd1fb",
  AAPLcFeed: "0x787f13dEa48Db0897CbCDD985de77809D837F988",
  AAPLcPool: POOL,
};
const assets = quoteAssets(dep, (s) => (s === "AAPLc" ? 8 : undefined));

test("assets come only from the deployment file: token, feed and pool all present", () => {
  assert.equal(assets.length, 1);
  assert.equal(assets[0].pool, POOL);
  assert.equal(quoteAssets({ ...dep, AAPLcPool: "0x0000000000000000000000000000000000000000" }, () => 8).length, 0);
  assert.equal(quoteAssets({ ...dep, assetSymbols: ["AAPLc", "NOPE"] }, (s) => (s === "AAPLc" ? 8 : undefined)).length, 1);
  assert.equal(quoteAssets({}, () => 8).length, 0);
});

test("request: allowlisted asset, whole-number amount between 1 and 10,000 USDC", () => {
  const ok = parseRequest(new URLSearchParams("asset=AAPLc&amount=100000000&compare=1"), assets);
  assert.ok(ok.ok && ok.usdcIn === 100_000_000n && ok.compare);
  for (const q of [
    "asset=TSLAc&amount=100000000",
    "amount=100000000",
    "asset=AAPLc",
    "asset=AAPLc&amount=0",
    "asset=AAPLc&amount=-5",
    "asset=AAPLc&amount=1.5",
    "asset=AAPLc&amount=0x10",
    "asset=AAPLc&amount=999999",
    `asset=AAPLc&amount=${MAX_QUOTE_USDC + 1n}`,
    "asset=AAPLc&amount=99999999999999999999",
  ]) {
    const r = parseRequest(new URLSearchParams(q), assets);
    assert.equal(r.ok, false, q);
    if (!r.ok) assert.equal(r.status, 400);
  }
  const edge = parseRequest(new URLSearchParams(`asset=AAPLc&amount=${MAX_QUOTE_USDC}`), assets);
  assert.ok(edge.ok && !edge.compare);
});

test("implied price: 100 USDC for 0.28301799 AAPLc is about $353.34", () => {
  const p = impliedPrice(100_000_000n, 28_301_799n, 8);
  assert.ok(p > 35_330_000_000n && p < 35_340_000_000n);
  assert.equal(impliedPrice(1n, 0n, 8), 0n);
});

// Recorded 2026-12-09 14:11 to 14:23 UTC: Chainlink AAPL 352.89149481, updated 2026-12-08 23:15:54 UTC (15 h old).
const NOW_S = 1_796_825_700;
const AAPL_ORACLE = { price: 35_289_149_481n, updatedAt: 1_796_771_754 };

test("recorded AAPLc pool quote ($100 gave 0.28301799) passes the 3% rule against a 15 hour old oracle", () => {
  const c = checkAgainstOracle(impliedPrice(100_000_000n, 28_301_799n, 8), AAPL_ORACLE, NOW_S);
  assert.equal(c.status, "ok");
  assert.equal(c.oracleOld, false);
  assert.ok(c.gapBps !== null && c.gapBps > 0 && c.gapBps < 30); // about +0.1%
});

// Recorded outlier: KyberSwap, GOOGLc, $10, 2026-12-09 ~14:21 UTC returned 3,754,229 units (about 7% more than ParaSwap's 3,509,126
// for the same trade). The GOOGLc feed is not in the repo, so the oracle here is a stand-in: the price ParaSwap's quote implies.
test("recorded Kyber outlier (7% too good) is rejected while the oracle is fresh", () => {
  const stand = { price: impliedPrice(10_000_000n, 3_509_126n, 8), updatedAt: NOW_S - 600 };
  const outlier = checkAgainstOracle(impliedPrice(10_000_000n, 3_754_229n, 8), stand, NOW_S);
  assert.equal(outlier.status, "rejected");
  assert.ok(outlier.gapBps !== null && outlier.gapBps < -300);
  assert.equal(checkAgainstOracle(impliedPrice(10_000_000n, 3_509_126n, 8), stand, NOW_S).status, "ok");
});

test("exactly 3% is accepted, just over is rejected; both directions", () => {
  const o = { price: 10_000_000_000n, updatedAt: NOW_S };
  assert.equal(checkAgainstOracle(10_300_000_000n, o, NOW_S).status, "ok");
  assert.equal(checkAgainstOracle(10_300_100_000n, o, NOW_S).status, "rejected");
  assert.equal(checkAgainstOracle(9_700_000_000n, o, NOW_S).status, "ok");
  assert.equal(checkAgainstOracle(9_699_000_000n, o, NOW_S).status, "rejected");
});

test("the 3% rule is skipped when the oracle is over 26 hours old, or from the future", () => {
  const far = 10_800_000_000n; // 8% above
  assert.equal(checkAgainstOracle(far, { price: 10_000_000_000n, updatedAt: NOW_S - 26 * 3600 - 1 }, NOW_S).status, "ok");
  assert.equal(checkAgainstOracle(far, { price: 10_000_000_000n, updatedAt: NOW_S - 26 * 3600 - 1 }, NOW_S).oracleOld, true);
  assert.equal(checkAgainstOracle(far, { price: 10_000_000_000n, updatedAt: NOW_S - 26 * 3600 }, NOW_S).status, "rejected");
  assert.equal(checkAgainstOracle(far, { price: 10_000_000_000n, updatedAt: NOW_S + 3600 }, NOW_S).oracleOld, true);
});

test("no oracle price: unchecked, never silently trusted", () => {
  assert.equal(checkAgainstOracle(35_000_000_000n, undefined, NOW_S).status, "unchecked");
  assert.equal(checkAgainstOracle(35_000_000_000n, { price: 0n, updatedAt: NOW_S }, NOW_S).status, "unchecked");
});

test("comparison amounts are rounded down to two significant figures", () => {
  assert.equal(roundForCompare(1_234_567n), 1_200_000n);
  assert.equal(roundForCompare(100_000_000n), 100_000_000n);
  assert.equal(roundForCompare(1_999_999_999n), 1_900_000_000n);
  assert.equal(roundForCompare(10_000_000_000n), 10_000_000_000n);
  assert.equal(roundForCompare(5n), 1_000_000n);
});

// ---- parsers, with the shapes the services returned on 2026-12-09

test("LI.FI: output, swap tool and the USDC fee (0.25%)", () => {
  const json = {
    tool: "fly",
    includedSteps: [{ type: "protocol", tool: "feeCollection" }, { type: "swap", tool: "fly" }],
    estimate: { toAmount: "28252908", feeCosts: [{ name: "LIFI Fixed Fee", amount: "250000", token: { address: USDC } }] },
  };
  const q = parseLifi(json, USDC);
  assert.deepEqual(q, { out: 28_252_908n, route: "fly", feeUsdc: 250_000n });
  assert.equal(parseLifi({ message: "rate limited" }, USDC), null);
  assert.equal(parseLifi({ estimate: { toAmount: "0" } }, USDC), null);
});

test("Relay: output, router and the 0.15% relayer fee", () => {
  const json = {
    details: { currencyOut: { amount: "28256947" }, route: { origin: { router: "nordstern" } } },
    fees: { relayer: { amount: "150000" } },
  };
  assert.deepEqual(parseRelay(json), { out: 28_256_947n, route: "nordstern", feeUsdc: 150_000n });
  assert.equal(parseRelay({ message: "Could not process request" }), null);
});

const TOKEN = "0xb200000000000000000000C2e324d24d7eEcd1fb" as Address;
const EXPECT = { usdcIn: 100_000_000n, tokenIn: USDC, tokenOut: TOKEN };

test("Kyber answer counts only for the amount and tokens asked, and when every hop is the allowed pool", () => {
  const hop = (pool: string) => ({ pool, exchange: "aero-cl" });
  const summary = (over: Record<string, unknown> = {}, route: unknown = [[hop(POOL.toLowerCase())]]) => ({
    data: { routeSummary: { amountIn: "100000000", tokenIn: USDC.toLowerCase(), tokenOut: TOKEN.toLowerCase(), amountOut: "28299226", route, ...over } },
  });
  assert.equal(parseKyberSamePool(summary(), POOL, EXPECT), 28_299_226n);
  // recorded at $1,000: Aerodrome plus a market maker is a route the adapter cannot fill
  const mixed = summary({ amountOut: "282975337" }, [[hop(POOL.toLowerCase())], [hop("0xdeadbeef00000000000000000000000000000001")]]);
  assert.equal(parseKyberSamePool(mixed, POOL, EXPECT), null);
  assert.equal(parseKyberSamePool(summary({}, []), POOL, EXPECT), null);
  assert.equal(parseKyberSamePool({ code: 4008 }, POOL, EXPECT), null);
  // I-1: an answer for another amount or other tokens is refused
  assert.equal(parseKyberSamePool(summary({ amountIn: "1000000" }), POOL, EXPECT), null);
  assert.equal(parseKyberSamePool(summary({ amountIn: undefined }), POOL, EXPECT), null);
  assert.equal(parseKyberSamePool(summary({ tokenOut: USDC.toLowerCase() }), POOL, EXPECT), null);
  assert.equal(parseKyberSamePool(summary({ tokenIn: TOKEN.toLowerCase() }), POOL, EXPECT), null);
});

test("ParaSwap answer counts only for the amount and tokens asked, and for one swap through the allowed pool", () => {
  const route = (pools: string[], swaps = 1, over: Record<string, unknown> = {}) => ({
    priceRoute: {
      srcAmount: "100000000",
      srcToken: USDC,
      destToken: TOKEN,
      destAmount: "28298919",
      bestRoute: [{ percent: 100, swaps: Array.from({ length: swaps }, () => ({ swapExchanges: [{ exchange: "aerocl", poolAddresses: pools }] })) }],
      ...over,
    },
  });
  assert.equal(parseParaswapSamePool(route([POOL.toLowerCase()]), POOL, EXPECT), 28_298_919n);
  assert.equal(parseParaswapSamePool(route(["0x0000000000000000000000000000000000000001"]), POOL, EXPECT), null);
  assert.equal(parseParaswapSamePool(route([POOL.toLowerCase()], 2), POOL, EXPECT), null);
  assert.equal(parseParaswapSamePool({ error: "no route" }, POOL, EXPECT), null);
  assert.equal(parseParaswapSamePool(route([POOL.toLowerCase()], 1, { srcAmount: "1000000" }), POOL, EXPECT), null);
  assert.equal(parseParaswapSamePool(route([POOL.toLowerCase()], 1, { destToken: USDC }), POOL, EXPECT), null);
});

test("snapped amounts: 4 significant figures, never below $1, never above the asked amount; same bucket for nearby amounts", () => {
  assert.equal(snapAmount(123_456_789n), 123_400_000n);
  assert.equal(snapAmount(100_000_000n), 100_000_000n);
  assert.equal(snapAmount(100_049_999n), 100_000_000n);
  assert.equal(snapAmount(1_000_001n), 1_000_000n);
  assert.equal(snapAmount(9_999_999_999n), 9_999_000_000n);
  assert.equal(snapAmount(10_000_000_000n), 10_000_000_000n);
  assert.equal(snapAmount(1_500n), 1_000_000n);
  for (const a of [1_000_000n, 1_234_567n, 77_777_777n, 500_000_000n, 4_999_999_999n]) {
    const s = snapAmount(a);
    assert.ok(s <= a && a - s <= a / 1000n, String(a)); // within 0.1%
  }
  // 300 typed amounts between $100.00 and $100.99 land in one bucket
  const buckets = new Set<bigint>();
  for (let i = 0; i < 300; i++) buckets.add(snapAmount(100_000_000n + BigInt(i) * 3_000n));
  assert.ok(buckets.size <= 10);
});

test("L-3: oracle.checked is true only when the 3% rule ran and passed", () => {
  const price = 35_300_000_000n;
  const info = (updatedAt: number) => {
    const o = { price: 35_289_149_481n, updatedAt };
    return oracleInfo(o, checkAgainstOracle(price, o, NOW_S));
  };
  assert.equal(info(NOW_S - 600).checked, true);
  assert.equal(info(NOW_S - 600).old, false);
  const old = info(NOW_S - 27 * 3600);
  assert.deepEqual([old.checked, old.old], [false, true]);
  const future = info(NOW_S + 7200);
  assert.deepEqual([future.checked, future.old, future.future], [false, true, true]);
  assert.equal(oracleInfo(undefined, checkAgainstOracle(price, undefined, NOW_S)).checked, false);
});

test("HTTP status: only a real quote is 200 and cacheable; temporary failures are not", () => {
  assert.equal(statusFor({ ok: true }), 200);
  assert.equal(statusFor({ ok: false, reason: "busy" }), 429);
  assert.equal(statusFor({ ok: false, reason: "unavailable" }), 503);
  assert.equal(statusFor({ ok: false, reason: "not_deployed" }), 503);
  assert.equal(statusFor({ ok: false, reason: "testnet" }), 404);
  assert.equal(statusFor({ ok: false, reason: "bad_request" }), 400);
  assert.equal(statusFor({ ok: false, reason: "far_from_oracle" }), 200);
});
