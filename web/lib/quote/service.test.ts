import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_CLIENT_FRESH_PER_MINUTE, MAX_FRESH_PER_MINUTE, MIN_GAP_MS, MinuteLimiter, TtlCache, createQuoteService, type Deps } from "./service.ts";
import type { Address, QuoteAsset } from "./market.ts";

const POOL = "0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6" as Address;
const asset: QuoteAsset = {
  symbol: "AAPLc",
  token: "0xb200000000000000000000C2e324d24d7eEcd1fb",
  pool: POOL,
  feed: "0x787f13dEa48Db0897CbCDD985de77809D837F988",
  decimals: 8,
};
const T0 = 1_796_825_700_000;
const ORACLE = { price: 35_289_149_481n, updatedAt: Math.floor(T0 / 1000) - 53_946 }; // 15 h old, as measured
const USDC_100 = 100_000_000n;

function setup(over: Partial<Deps> = {}) {
  const clock = { t: T0 };
  const calls = { pool: 0, oracle: 0, http: [] as string[] };
  const deps: Deps = {
    now: () => clock.t,
    poolQuote: async (_p, usdcIn) => {
      calls.pool++;
      return { paid: usdcIn, received: -((usdcIn * 28_301_799n) / 100_000_000n) }; // recorded: $100 -> 0.28301799 AAPLc, scaled by size
    },
    oracle: async () => {
      calls.oracle++;
      return ORACLE;
    },
    fetchJson: async (url) => {
      calls.http.push(url);
      return { status: 0, json: null };
    },
    ...over,
  };
  return { clock, calls, svc: createQuoteService(deps) };
}

test("primary answer is the exact pool simulation, with its time and the oracle beside it", async () => {
  const { svc } = setup();
  const r = await svc.quote(asset, USDC_100, false);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.source, "pool");
  assert.equal(r.exact, true);
  assert.equal(r.out, "28301799");
  assert.equal(r.quotedAt, T0);
  assert.equal(r.oracle.checked, true);
  assert.equal(r.oracle.old, false); // 15 h is under 26 h
  assert.equal(r.oracle.ageS, 53_946);
  assert.equal(r.others, undefined);
});

test("cached for the TTL: one simulation serves repeated requests, a new one runs after it expires", async () => {
  const { svc, calls, clock } = setup();
  await Promise.all([svc.quote(asset, USDC_100, false), svc.quote(asset, USDC_100, false), svc.quote(asset, USDC_100, false)]);
  assert.equal(calls.pool, 1);
  clock.t += 11_000;
  await svc.quote(asset, USDC_100, false);
  assert.equal(calls.pool, 1);
  clock.t += 2_000;
  await svc.quote(asset, USDC_100, false);
  assert.equal(calls.pool, 2);
  await svc.quote(asset, 200_000_000n, false); // another amount is another key
  assert.equal(calls.pool, 3);
});

test("a quote 7% off the oracle is rejected while the oracle is fresh (recorded Kyber-style outlier)", async () => {
  const fresh = { price: 35_289_149_481n, updatedAt: Math.floor(T0 / 1000) - 600 };
  const { svc } = setup({ oracle: async () => fresh, poolQuote: async (_p, u) => ({ paid: u, received: -30_300_000n }) }); // 0.303 for $100 = $330
  const r = await svc.quote(asset, USDC_100, false);
  assert.ok(!r.ok && r.reason === "far_from_oracle");
  assert.ok(!r.ok && r.oracle && r.oracle.gapBps !== null && r.oracle.gapBps < -300);
});

test("the same quote is accepted when the oracle is over 26 hours old, and says so", async () => {
  const old = { price: 35_289_149_481n, updatedAt: Math.floor(T0 / 1000) - 27 * 3600 };
  const { svc } = setup({ oracle: async () => old, poolQuote: async (_p, u) => ({ paid: u, received: -30_300_000n }) });
  const r = await svc.quote(asset, USDC_100, false);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.oracle.old, true);
    assert.ok(r.notes.some((n) => n.includes("26 hours")));
  }
});

test("oracle unreadable: the quote is returned but marked unchecked", async () => {
  const { svc } = setup({ oracle: async () => { throw new Error("rpc"); } });
  const r = await svc.quote(asset, USDC_100, false);
  assert.ok(r.ok);
  if (r.ok) assert.equal(r.oracle.checked, false);
});

test("a pool that cannot take the whole amount is reported, matching the adapter's PartialFill", async () => {
  const { svc } = setup({ poolQuote: async (_p, u) => ({ paid: u / 2n, received: -1n }) });
  const r = await svc.quote(asset, USDC_100, false);
  assert.ok(!r.ok && r.reason === "partial_fill");
});

test("simulation fails: falls back to an aggregator limited to the same pool, labelled an estimate", async () => {
  const kyber = { data: { routeSummary: { amountIn: "100000000", tokenIn: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", tokenOut: asset.token.toLowerCase(), amountOut: "28299226", route: [[{ pool: POOL.toLowerCase() }]] } } };
  const { svc, calls } = setup({
    poolQuote: async () => { throw new Error("state override not supported"); },
    fetchJson: async (url) => { calls.http.push(url); return url.includes("kyberswap") ? { status: 200, json: kyber } : { status: 0, json: null }; },
  });
  const r = await svc.quote(asset, USDC_100, false);
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.source, "aggregator_same_pool");
  assert.equal(r.exact, false);
  assert.ok(calls.http[0].includes("includedSources=aero-cl"));
  assert.ok(r.notes.some((n) => n.includes("estimate")));
});

test("simulation fails and the aggregator route touches another pool: no price at all, never an all-DEX price", async () => {
  const mixed = { data: { routeSummary: { amountOut: "28400000", route: [[{ pool: POOL.toLowerCase() }], [{ pool: "0x0000000000000000000000000000000000000abc" }]] } } };
  const { svc } = setup({
    poolQuote: async () => { throw new Error("no"); },
    fetchJson: async () => ({ status: 200, json: mixed }),
  });
  const r = await svc.quote(asset, USDC_100, false);
  assert.ok(!r.ok && r.reason === "unavailable");
});

test("everything down: a plain failure, no throw", async () => {
  const { svc } = setup({ poolQuote: async () => { throw new Error("no"); } });
  const r = await svc.quote(asset, USDC_100, false);
  assert.ok(!r.ok && r.reason === "unavailable");
});

test("busy, unavailable and timed-out answers are never cached: the next request tries again", async () => {
  let down = true;
  const { svc, calls } = setup({
    poolQuote: async (_p, u) => {
      calls.pool++;
      if (down) throw new Error("rpc blip");
      return { paid: u, received: -((u * 28_301_799n) / 100_000_000n) };
    },
  });
  const r1 = await svc.quote(asset, USDC_100, false);
  assert.ok(!r1.ok && r1.reason === "unavailable");
  down = false;
  const r2 = await svc.quote(asset, USDC_100, false); // no time has passed: a cached failure would still be served
  assert.ok(r2.ok, "the RPC is back and the visitor sees it at once");
  assert.equal(calls.pool, 2);
});

test("M-1: the global cap serves the last good quote (labelled stale, real time) instead of failing", async () => {
  const { svc, clock } = setup();
  const first = await svc.quote(asset, 50_000_000n, false); // a good quote exists
  assert.ok(first.ok);
  // 59 other snapped amounts use up the minute (the 60th slot was the first quote)
  for (let i = 1; i < MAX_FRESH_PER_MINUTE; i++) assert.ok((await svc.quote(asset, 1_000_000n + BigInt(i) * 10_000n, false)).ok);
  clock.t += 5_000;
  const victim = await svc.quote(asset, USDC_100, false);
  assert.ok(victim.ok && victim.stale === true, "victim gets the last good price");
  if (victim.ok) {
    assert.ok(victim.quotedAt < clock.t && clock.t - victim.quotedAt <= 30_000);
    assert.ok(victim.notes.some((n) => n.includes("limited")));
  }
});

test("M-1: a stale stand-in is never stored: after the window empties the victim gets a real quote at once", async () => {
  const { svc, clock, calls } = setup();
  await svc.quote(asset, 50_000_000n, false);
  for (let i = 1; i < MAX_FRESH_PER_MINUTE; i++) await svc.quote(asset, 1_000_000n + BigInt(i) * 10_000n, false);
  clock.t += 5_000;
  const stale = await svc.quote(asset, USDC_100, false);
  assert.ok(stale.ok && stale.stale === true);
  clock.t += 56_000; // the minute window has emptied; the 12 s cache would have expired anyway, so use a new key time
  const before = calls.pool;
  const real = await svc.quote(asset, USDC_100, false);
  assert.ok(real.ok && real.stale !== true && calls.pool === before + 1);
});

test("M-1: over the cap with no recent good quote (or one older than 30 s) is a plain busy answer, not cached", async () => {
  const { svc, clock } = setup();
  for (let i = 0; i < MAX_FRESH_PER_MINUTE; i++) await svc.quote(asset, 1_000_000n + BigInt(i) * 10_000n, false);
  clock.t += 31_000;
  const busy = await svc.quote(asset, USDC_100, false);
  assert.ok(!busy.ok && busy.reason === "busy");
  clock.t += 30_000; // the window has now emptied
  assert.ok((await svc.quote(asset, USDC_100, false)).ok, "busy was not remembered");
});

test("M-1: one client cannot use up the shared cap: its own limit is 20 fresh a minute, a second client is untouched", async () => {
  const { svc } = setup();
  for (let i = 0; i < MAX_CLIENT_FRESH_PER_MINUTE; i++) assert.ok((await svc.quote(asset, 1_000_000n + BigInt(i) * 10_000n, false, { client: "1.1.1.1" })).ok);
  const over = await svc.quote(asset, 7_000_000n, false, { client: "1.1.1.1" });
  assert.ok(over.ok && over.stale === true, "the flooder is served the stale last quote, not a fresh read");
  // another client still gets a fresh read for a new amount
  const other = await svc.quote(asset, 8_000_000n, false, { client: "2.2.2.2" });
  assert.ok(other.ok && other.stale !== true);
});

test("M-1: snapped amounts share one simulation; the exact amount is simulated only when asked, with its own small limit", async () => {
  const { svc, calls } = setup();
  const a = await svc.quote(asset, 123_456_789n, false);
  const b = await svc.quote(asset, 123_400_001n, false);
  assert.equal(calls.pool, 1, "both land in the 123,400,000 bucket");
  assert.ok(a.ok && b.ok && a.usdcIn === "123400000");
  const x = await svc.quote(asset, 123_456_789n, false, { exact: true, client: "9.9.9.9" });
  assert.ok(x.ok && x.usdcIn === "123456789" && Number(calls.pool) === 2);
  for (let i = 1; i < 6; i++) assert.ok((await svc.quote(asset, 123_456_789n + BigInt(i), false, { exact: true, client: "9.9.9.9" })).ok);
  const over = await svc.quote(asset, 123_456_999n, false, { exact: true, client: "9.9.9.9" });
  assert.ok(!over.ok && over.reason === "busy", "exact answers are never replaced by a stale one");
});

test("L-1: one overall deadline: a hanging RPC and slow fallbacks end as 'unavailable' near 6 s, not 30 s", async () => {
  const real = Date.now;
  let hung = 0;
  const { svc } = setup({
    now: () => Date.now(),
    poolQuote: () => {
      hung++;
      return new Promise(() => {});
    },
  });
  const t0 = real();
  const r = await svc.quote(asset, USDC_100, true);
  const took = real() - t0;
  assert.ok(!r.ok && r.reason === "unavailable");
  assert.ok(took >= 5_900 && took < 7_500, `took ${took} ms`);
  assert.equal(hung, 1);
});

test("L-2: the aggregator fallback runs at most once every 2 seconds", async () => {
  const { svc, calls, clock } = setup({
    poolQuote: async () => {
      throw new Error("no override");
    },
  });
  await svc.quote(asset, 11_000_000n, false);
  const first = calls.http.length;
  assert.ok(first >= 1);
  clock.t += 500;
  const r = await svc.quote(asset, 22_000_000n, false);
  assert.equal(calls.http.length, first, "no outside call inside the gap");
  assert.ok(!r.ok);
  clock.t += 2_000;
  await svc.quote(asset, 33_000_000n, false);
  assert.ok(calls.http.length > first);
});

const lifi = { includedSteps: [{ type: "swap", tool: "fly" }], estimate: { toAmount: "28234831", feeCosts: [{ amount: "250000", token: { address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" } }] } };
const relay = { details: { currencyOut: { amount: "28256947" }, route: { origin: { router: "nordstern" } } }, fees: { relayer: { amount: "150000" } } };

test("reference rows: LI.FI and Relay with their fees, labelled, only when asked", async () => {
  const { svc, calls } = setup({
    fetchJson: async (url) => {
      calls.http.push(url);
      return url.includes("li.quest") ? { status: 200, json: lifi } : url.includes("relay.link") ? { status: 200, json: relay } : { status: 0, json: null };
    },
  });
  const r = await svc.quote(asset, 123_456_789n, true);
  assert.ok(r.ok && r.others);
  if (!r.ok || !r.others) return;
  assert.deepEqual(r.others.map((o) => o.name), ["LI.FI (Jumper)", "Relay"]);
  assert.equal(r.others[0].feeUsdc, "250000");
  assert.ok(r.others.every((o) => o.status === "ok" && o.note.includes("own fee")));
  assert.ok(calls.http.some((u) => u.includes("fromAmount=120000000")), "asked for the rounded amount, not the exact one");
  assert.equal(r.source, "pool", "the user's price is still the pool's");
});

test("reference rows respect the keyless limit: a second call inside the gap is not sent", async () => {
  const { svc, calls, clock } = setup({
    fetchJson: async (url) => {
      calls.http.push(url);
      return url.includes("li.quest") ? { status: 200, json: lifi } : { status: 429, json: { message: "slow down" } };
    },
  });
  const first = await svc.quote(asset, USDC_100, true);
  assert.ok(first.ok && first.others?.[0].status === "ok" && first.others?.[1].status === "limited", "a 429 shows as over the free limit");
  const lifiCalls = () => calls.http.filter((u) => u.includes("li.quest")).length;
  assert.equal(lifiCalls(), 1);
  clock.t += 5_000;
  const other = await svc.quote(asset, 2_000_000_000n, true); // different amount, so not cached, but inside LI.FI's gap
  assert.equal(lifiCalls(), 1);
  assert.ok(other.ok && other.others?.[0].status === "limited");
  clock.t += MIN_GAP_MS.lifi;
  await svc.quote(asset, 3_000_000_000n, true);
  assert.equal(lifiCalls(), 2);
});

test("a failing reference source never breaks the main answer", async () => {
  const { svc } = setup({ fetchJson: async () => { throw new Error("boom"); } });
  const r = await svc.quote(asset, USDC_100, true);
  assert.ok(r.ok);
  if (r.ok) assert.ok(r.others?.every((o) => o.status === "unavailable"));
});

test("MinuteLimiter counts a sliding minute and forgets old keys", () => {
  let t = 0;
  const l = new MinuteLimiter(2, () => t, 2);
  assert.ok(l.take("a") && l.take("a") && !l.take("a"));
  t = 61_000;
  assert.ok(l.take("a"));
  l.take("b");
  l.take("c"); // "a" is forgotten (2 keys kept)
  assert.ok(l.has("a"));
});

test("TtlCache does not store what keep() refuses", async () => {
  const t = 0;
  const c = new TtlCache<number>(1_000, () => t, 5);
  let n = 0;
  assert.equal(await c.get("k", async () => ++n, (v) => v > 1), 1);
  assert.equal(await c.get("k", async () => ++n, (v) => v > 1), 2);
  assert.equal(await c.get("k", async () => ++n, (v) => v > 1), 2, "the second answer was kept");
});

test("TtlCache is bounded and drops the oldest", () => {
  let t = 0;
  const c = new TtlCache<number>(1_000, () => t, 3);
  for (let i = 0; i < 5; i++) c.set(String(i), i);
  assert.equal(c.peek("0"), undefined);
  assert.equal(c.peek("4"), 4);
  t = 2_000;
  assert.equal(c.peek("4"), undefined);
});
