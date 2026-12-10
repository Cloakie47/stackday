/**
 * Red-team tests for /api/quote logic (docs/audits/2026-12-09-mainnet/redteam-app.md). Each block tries to break one control and
 * also shows normal use still works. Uses fakes only: no network.
 *
 * Changed after the fixes (the audit's "finding" tests now assert the fix): RT-1, RT-1b (failures are not cached, a
 * flood gets the last good quote), RT-3b, RT-3c (checked is false when the 3% rule was skipped, and never raises a
 * floor), RT-4 and RT-4b (strict aggregator answers), RT-7b (no quotes before a real deployment), RT-8 (strict
 * browser parser). Unchanged: RT-2, RT-3, RT-4c, RT-5, RT-5b, RT-6, RT-7.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_FRESH_PER_MINUTE, MIN_GAP_MS, createQuoteService, type Deps } from "./service.ts";
import { checkAgainstOracle, oracleInfo, parseKyberSamePool, parseRequest, quoteAssets, type Address, type QuoteAsset, type QuoteOk } from "./market.ts";
import { marketForFloor, parseQuoteResponse } from "./client.ts";
import { buyFloor } from "../buyFloor.ts";
import { NETWORKS, deploymentProblem } from "../network.ts";
import deploymentBase from "../deployment.base.json" with { type: "json" };
import BASE_PLACEHOLDER from "../test-fixtures/base-placeholder.json" with { type: "json" };

const POOL = "0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6" as Address;
const asset: QuoteAsset = { symbol: "AAPLc", token: "0xb200000000000000000000C2e324d24d7eEcd1fb", pool: POOL, feed: "0x787f13dEa48Db0897CbCDD985de77809D837F988", decimals: 8 };
const T0 = 1_796_825_700_000;
const nowS = Math.floor(T0 / 1000);
const FRESH_ORACLE = { price: 35_289_149_481n, updatedAt: nowS - 600 };
const USDC_100 = 100_000_000n;
const mainnet = NETWORKS.base;

function setup(over: Partial<Deps> = {}) {
  const clock = { t: T0 };
  const calls = { pool: 0, http: [] as { url: string; body?: string; headers?: Record<string, string> }[] };
  const deps: Deps = {
    now: () => clock.t,
    poolQuote: async (_p, usdcIn) => {
      calls.pool++;
      return { paid: usdcIn, received: -((usdcIn * 28_301_799n) / 100_000_000n) };
    },
    oracle: async () => FRESH_ORACLE,
    fetchJson: async (url, init) => {
      calls.http.push({ url, body: init.body, headers: init.headers });
      return { status: 0, json: null };
    },
    ...over,
  };
  return { clock, calls, svc: createQuoteService(deps) };
}

// ---------- RT-1: one client can exhaust the global fresh-simulation cap for everyone ----------

test("RT-1 (fixed): 60 distinct amounts from one client do not blank the price for the next visitor", async () => {
  const { svc, clock, calls } = setup();
  // attacker: many clients' worth of distinct amounts inside one minute, from many addresses (each under its own limit)
  for (let i = 0; i < MAX_FRESH_PER_MINUTE; i++) {
    const r = await svc.quote(asset, 1_000_000n + BigInt(i) * 10_000n, false, { client: `10.0.0.${i % 6}` });
    assert.ok(r.ok);
  }
  // victim: the normal Payday amount, from another address
  clock.t += 5_000;
  const victim = await svc.quote(asset, USDC_100, false, { client: "8.8.8.8" });
  assert.ok(victim.ok && victim.stale === true, "victim gets the last good quote, labelled");
  // the stand-in is not cached: once the minute window empties the victim reads a real price at once
  clock.t += 56_000;
  const before = calls.pool;
  const later = await svc.quote(asset, USDC_100, false, { client: "8.8.8.8" });
  assert.ok(later.ok && later.stale !== true && calls.pool === before + 1);
});

test("RT-1 positive: without the flood the same visitor gets a real quote, and repeats are cached", async () => {
  const { svc, calls } = setup();
  const r = await svc.quote(asset, USDC_100, false);
  assert.ok(r.ok && r.source === "pool");
  await svc.quote(asset, USDC_100, false);
  assert.equal(calls.pool, 1);
});

test("RT-1b (fixed): a transient failure ('unavailable') is not cached; the next request reads again", async () => {
  let down = true;
  const { svc, clock } = setup({
    poolQuote: async (_p, u) => {
      if (down) throw new Error("rpc blip");
      return { paid: u, received: -28_301_799n };
    },
  });
  const r1 = await svc.quote(asset, USDC_100, false);
  assert.ok(!r1.ok && r1.reason === "unavailable");
  down = false;
  clock.t += 1_000;
  assert.ok((await svc.quote(asset, USDC_100, false)).ok, "the RPC is back and the answer is real at once");
});

// ---------- RT-2: in-flight sharing ----------

test("RT-2: 25 concurrent requests for one key share one simulation; a different key runs its own", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { svc, calls } = setup({
    poolQuote: async (_p, u) => {
      calls.pool++;
      await gate;
      return { paid: u, received: -((u * 28_301_799n) / 100_000_000n) };
    },
  });
  const many = Array.from({ length: 25 }, () => svc.quote(asset, USDC_100, false));
  const other = svc.quote(asset, 200_000_000n, false);
  release();
  const all = await Promise.all([...many, other]);
  assert.equal(calls.pool, 2);
  assert.ok(all.every((r) => r.ok));
});

// ---------- RT-3: the 3% rule, and the 'checked' flag when it is skipped ----------

test("RT-3 negative: 3.01% away from a fresh oracle is rejected, either direction; positive: 2.99% passes", () => {
  const o = { price: 100_000_000_00n, updatedAt: nowS - 60 };
  assert.equal(checkAgainstOracle(103_010_000_00n, o, nowS).status, "rejected");
  assert.equal(checkAgainstOracle(96_990_000_00n, o, nowS).status, "rejected");
  assert.equal(checkAgainstOracle(102_990_000_00n, o, nowS).status, "ok");
  assert.equal(checkAgainstOracle(97_010_000_00n, o, nowS).status, "ok");
  assert.equal(checkAgainstOracle(103_000_000_00n, o, nowS).status, "ok"); // exactly 3% is allowed
});

test("RT-3b (fixed): when the oracle is old or from the future the 3% rule is skipped and oracle.checked is false", () => {
  const far = 150_000_000_00n; // 50% away
  for (const updatedAt of [nowS - 27 * 3600, nowS + 3600]) {
    const o = { price: 100_000_000_00n, updatedAt };
    const c = checkAgainstOracle(far, o, nowS);
    assert.equal(c.oracleOld, true);
    assert.equal(c.status, "ok");
    assert.equal(oracleInfo(o, c).checked, false, "'checked' is false because no check ran");
  }
  // positive: a fresh oracle and a close price is checked
  const fresh = { price: 100_000_000_00n, updatedAt: nowS - 60 };
  assert.equal(oracleInfo(fresh, checkAgainstOracle(101_000_000_00n, fresh, nowS)).checked, true);
});

test("RT-3c (fixed): a quote whose 3% check was skipped never raises a floor, not even in a clock-skew window", () => {
  const q: QuoteOk = {
    ok: true, asset: "AAPLc", usdcIn: "100000000", out: "56603598", decimals: 8, price: "17644574740", pool: POOL,
    source: "pool", exact: true, quotedAt: T0, notes: [],
    oracle: { price: "35289149481", updatedAt: nowS - 27 * 3600, ageS: 27 * 3600, gapBps: -5000, checked: false, old: true },
  };
  assert.equal(marketForFloor(q, USDC_100, T0 + 1000), undefined);
  // even a client that were handed checked: true together with old: true is refused
  assert.equal(marketForFloor({ ...q, oracle: { ...q.oracle, checked: true } }, USDC_100, T0 + 1000), undefined);
  // the clock-skew case from the audit: the floor stays the oracle rule alone
  const updatedAt = nowS - 26 * 3600 - 30;
  const floor = buyFloor(USDC_100, 35_289_149_481n, BigInt(updatedAt), 8, nowS - 60, mainnet, 100n, marketForFloor(q, USDC_100, T0));
  const oracleOnly = buyFloor(USDC_100, 35_289_149_481n, BigInt(updatedAt), 8, nowS - 60, mainnet, 100n);
  assert.equal(floor, oracleOnly);
});

// ---------- RT-4: aggregator fallback, outliers and malicious answers ----------

const kyber = (out: string, pools: string[][], amountIn = "100000000") => ({
  data: {
    routeSummary: {
      amountIn,
      tokenIn: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
      tokenOut: asset.token.toLowerCase(),
      amountOut: out,
      route: pools.map((p) => p.map((pool) => ({ pool, tokenIn: "x", tokenOut: "y" }))),
    },
  },
});
const EXPECT = { usdcIn: USDC_100, tokenIn: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address, tokenOut: asset.token };

test("RT-4 negative: a malicious aggregator answer 2x the pool, the same pool, is rejected while the oracle is fresh", async () => {
  const { svc } = setup({
    poolQuote: async () => { throw new Error("no state override"); },
    fetchJson: async (url) => (url.includes("kyberswap") ? { status: 200, json: kyber("56603598", [[POOL]]) } : { status: 0, json: null }),
  });
  const r = await svc.quote(asset, USDC_100, false);
  assert.ok(!r.ok && r.reason === "far_from_oracle");
});

test("RT-4 negative: a route that touches any other pool is refused; mixed case of the right pool is accepted", () => {
  assert.equal(parseKyberSamePool(kyber("28301799", [[POOL, "0x0000000000000000000000000000000000000bad"]]), POOL, EXPECT), null);
  assert.equal(parseKyberSamePool(kyber("28301799", [[POOL], ["0x0000000000000000000000000000000000000bad"]]), POOL, EXPECT), null);
  assert.equal(parseKyberSamePool(kyber("-1", [[POOL]]), POOL, EXPECT), null);
  assert.equal(parseKyberSamePool(kyber("1e30", [[POOL]]), POOL, EXPECT), null);
  assert.equal(parseKyberSamePool({ data: { routeSummary: { amountOut: 1e300, route: [[{ pool: POOL }]] } } }, POOL, EXPECT), null);
  assert.equal(parseKyberSamePool(kyber("28301799", [[POOL.toLowerCase()]]), POOL, EXPECT), 28_301_799n);
});

test("RT-4b (fixed): the same-pool parser checks amountIn; an answer for a different amount is refused", () => {
  // asked for 100 USDC, the answer is for 1 USDC
  assert.equal(parseKyberSamePool(kyber("283017", [[POOL]], "1000000"), POOL, EXPECT), null);
  assert.equal(parseKyberSamePool(kyber("28301799", [[POOL]], "100000000"), POOL, EXPECT), 28_301_799n);
});

test("RT-4c: with an old oracle a 2x aggregator outlier is shown (no 3% rule) but labelled estimate and never used for a floor", async () => {
  const { svc } = setup({
    oracle: async () => ({ price: 35_289_149_481n, updatedAt: nowS - 27 * 3600 }),
    poolQuote: async () => { throw new Error("no state override"); },
    fetchJson: async (url) => (url.includes("kyberswap") ? { status: 200, json: kyber("56603598", [[POOL]]) } : { status: 0, json: null }),
  });
  const r = await svc.quote(asset, USDC_100, false);
  assert.ok(r.ok && r.exact === false && r.source === "aggregator_same_pool");
  assert.equal(marketForFloor(r, USDC_100, T0), undefined);
});

// ---------- RT-5: reference rows (LI.FI, Relay) never feed a buy, and their limiter ----------

test("RT-5: a reference row with an absurd price changes nothing in the floor; only the pool answer is used", async () => {
  const lifi = { estimate: { toAmount: "999999999999", feeCosts: [] }, includedSteps: [{ type: "swap", tool: "<img src=x onerror=alert(1)>" }] };
  const { svc } = setup({ fetchJson: async (url) => (url.includes("li.quest") ? { status: 200, json: lifi } : { status: 0, json: null }) });
  const r = await svc.quote(asset, USDC_100, true);
  assert.ok(r.ok && r.others && r.others[0].status === "ok" && r.others[0].out === "999999999999");
  const m = marketForFloor(r, USDC_100, T0);
  assert.equal(m?.out, 28_301_799n, "floor input is the pool's own answer");
  const withRow = buyFloor(USDC_100, FRESH_ORACLE.price, BigInt(FRESH_ORACLE.updatedAt), 8, nowS, mainnet, 100n, m);
  const noRows: QuoteOk = { ...r, others: undefined };
  const without = buyFloor(USDC_100, FRESH_ORACLE.price, BigInt(FRESH_ORACLE.updatedAt), 8, nowS, mainnet, 100n, marketForFloor(noRows, USDC_100, T0));
  assert.equal(withRow, without);
});

test("RT-5b finding: one client using distinct amounts takes the global LI.FI slot; the next visitor's row says 'limited'", async () => {
  const lifi = { estimate: { toAmount: "28000000", feeCosts: [] }, includedSteps: [] };
  const { svc, clock } = setup({ fetchJson: async (url) => (url.includes("li.quest") ? { status: 200, json: lifi } : { status: 0, json: null }) });
  await svc.quote(asset, 5_000_000n, true); // attacker, a rounded amount nobody uses
  clock.t += 1_000;
  const victim = await svc.quote(asset, USDC_100, true);
  assert.ok(victim.ok && victim.others?.find((o) => o.name.startsWith("LI.FI"))?.status === "limited");
  // positive: after the gap the visitor's row is filled
  clock.t += MIN_GAP_MS.lifi + COMPARE_TTL;
  const later = await svc.quote(asset, USDC_100, true);
  assert.ok(later.ok && later.others?.find((o) => o.name.startsWith("LI.FI"))?.status === "ok");
});
const COMPARE_TTL = 120_001;

// ---------- RT-6: what leaves the server (third parties) ----------

test("RT-6: outbound calls go only to the five known hosts and carry no user data (only the 0x...dEaD placeholder)", async () => {
  const { svc, calls, clock } = setup({ poolQuote: async () => { throw new Error("force fallback"); } });
  await svc.quote(asset, 123_456_789n, true);
  clock.t += 200_000;
  const { svc: svc2, calls: calls2 } = setup();
  await svc2.quote(asset, 123_456_789n, true);
  const all = [...calls.http, ...calls2.http];
  const hosts = new Set(all.map((c) => new URL(c.url).host));
  for (const h of hosts) assert.ok(["aggregator-api.kyberswap.com", "api.paraswap.io", "li.quest", "api.relay.link"].includes(h), h);
  const blob = JSON.stringify(all);
  const addrs = new Set((blob.match(/0x[0-9a-fA-F]{40}/g) ?? []).map((a) => a.toLowerCase()));
  const allowed = new Set([asset.token, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "0x000000000000000000000000000000000000dEaD"].map((a) => a.toLowerCase()));
  for (const a of addrs) assert.ok(allowed.has(a), `unexpected address sent out: ${a}`);
  assert.ok(blob.includes("123456789") || blob.includes("120000000"), "the amount is sent (needed to quote)");
});

// ---------- RT-7: input validation ----------

test("RT-7: parseRequest refuses odd input and accepts the normal one", () => {
  const list = [asset];
  const bad = ["", "0", "-1", "0x10", "1.5", "1e8", "01000000", " 1000000", "1000000 ", "１０００００００", "99999999999999", "999999", "10000000001", "NaN", "Infinity"];
  for (const amount of bad) assert.equal(parseRequest(new URLSearchParams({ asset: "AAPLc", amount }), list).ok, false, amount);
  for (const a of ["aaplc", "AAPLc ", "__proto__", "toString", "constructor", "mAAPL", "AAPLcPool"]) assert.equal(parseRequest(new URLSearchParams({ asset: a, amount: "100000000" }), list).ok, false, a);
  const good = parseRequest(new URLSearchParams("asset=AAPLc&amount=100000000&pool=0xbad&code=0x00"), list);
  assert.ok(good.ok && good.usdcIn === USDC_100 && good.asset.pool === POOL, "extra params are ignored, the pool comes from the file");
  assert.ok(parseRequest(new URLSearchParams({ asset: "AAPLc", amount: "1000000" }), list).ok);
  assert.ok(parseRequest(new URLSearchParams({ asset: "AAPLc", amount: "10000000000" }), list).ok);
});

test("RT-7b (fixed): the mainnet placeholder file is a deployment problem, so /api/quote answers 'not_deployed' (no free quote proxy)", () => {
  assert.equal((BASE_PLACEHOLDER as Record<string, unknown>).placeholder, true);
  assert.ok(deploymentProblem({ ...mainnet, deployment: BASE_PLACEHOLDER }), "the route returns not_deployed while this is not null");
  // the allowlist itself still reads the file (it is the file's addresses); the route gate is what stops quotes before the deploy
  const list = quoteAssets(deploymentBase as Record<string, unknown>, (s) => (s === "AAPLc" ? 8 : undefined));
  assert.equal(list.length, 1);
  assert.equal(list[0].pool, POOL);
  // positive: a real deployment file passes the gate
  const real = { ...mainnet, deployment: { chainId: 8453, usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payroll: "0x1111111111111111111111111111111111111111", vaultFactory: "0x2222222222222222222222222222222222222222" } };
  assert.equal(deploymentProblem(real), null);
});

// ---------- RT-8: the browser parser ----------

test("RT-8 (fixed): parseQuoteResponse refuses a malformed oracle block or reference row instead of passing it to BigInt() in render", () => {
  const good = { ok: true, asset: "AAPLc", usdcIn: "100000000", out: "1", price: "1", decimals: 8, quotedAt: T0, oracle: { price: "35289149481", updatedAt: nowS, ageS: 5, gapBps: 3, checked: true, old: false } };
  assert.equal(parseQuoteResponse(good, T0).ok, true);
  for (const oracle of [{ price: "abc" }, { ...good.oracle, price: "<b>" }, { ...good.oracle, updatedAt: "x" }, { ...good.oracle, checked: "yes" }, { ...good.oracle, gapBps: "1" }, null, "x"]) {
    assert.equal(parseQuoteResponse({ ...good, oracle }, T0).ok, false, JSON.stringify(oracle));
  }
  // reference rows: a bad row is dropped, a good one kept, text is clipped
  const row = (over: Record<string, unknown>) => ({ name: "LI.FI", status: "ok", out: "5", price: "35000000000", note: "n", ...over });
  const q = parseQuoteResponse({ ...good, others: [row({}), row({ price: "<b>" }), row({ out: "-1" }), row({ feeUsdc: "x" }), row({ name: "x".repeat(500), note: "y".repeat(500) })] }, T0);
  assert.ok(q.ok && q.others);
  if (q.ok && q.others) {
    assert.equal(q.others.length, 2);
    assert.ok(q.others.every((r) => r.name.length <= 40 && r.note.length <= 200));
  }
  assert.equal(parseQuoteResponse({ ok: true, out: "x" }, T0).ok, false);
});
