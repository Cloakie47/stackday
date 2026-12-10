/**
 * Re-audit of cf8b5ca (docs/audits/2026-12-09-mainnet/redteam-app.md, "Re-audit of cf8b5ca"). Fakes only, no network.
 * Focus: can the claim button's exact-amount quote be denied, and what floor is left when it is.
 *
 * Changed after the R-M1 / R-L1 / I-10 fixes (these two assertions encoded the vulnerable behaviour, so they are
 * INVERTED to assert the fix): RA-1 (a saturated display cap no longer refuses an exact request) and RA-1b (a steady
 * display flood no longer keeps the exact path shut). RA-1c keeps its meaning with a new reason. RA-2 is unchanged and
 * still describes a real limit (every visitor sharing one identity). RA-0, RA-3, RA-4 and RA-5 are unchanged.
 * New tests at the end: RA-6 to RA-10.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_CLIENT_EXACT_PER_MINUTE, MAX_CLIENT_FRESH_PER_MINUTE, MAX_EXACT_GLOBAL_PER_MINUTE, MAX_FRESH_PER_MINUTE, createQuoteService, type Deps } from "./service.ts";
import { DEADLINE_EXACT_MS, DEADLINE_MS, snapAmount, type Address, type QuoteAsset } from "./market.ts";
import { EXACT_TIMEOUT_MS, marketForFloor } from "./client.ts";
import { buyFloor } from "../buyFloor.ts";
import { NETWORKS } from "../network.ts";

const POOL = "0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6" as Address;
const asset: QuoteAsset = { symbol: "AAPLc", token: "0xb200000000000000000000C2e324d24d7eEcd1fb", pool: POOL, feed: "0x787f13dEa48Db0897CbCDD985de77809D837F988", decimals: 8 };
const T0 = 1_796_825_700_000;
const nowS = Math.floor(T0 / 1000);
const ORACLE_PRICE = 35_289_149_481n; // $352.89
const USDC_100 = 100_000_000n;
const VICTIM = 123_456_789n; // an exact claim amount: 123.456789 USDC
const mainnet = NETWORKS.base;

function setup(marketPrice8 = ORACLE_PRICE, oracleAgeS = 15 * 3600) {
  const clock = { t: T0 };
  const calls = { pool: 0 };
  const deps: Deps = {
    now: () => clock.t,
    poolQuote: async (_p, u) => {
      calls.pool++;
      return { paid: u, received: -((u * 10n ** 10n) / marketPrice8) };
    },
    oracle: async () => ({ price: ORACLE_PRICE, updatedAt: Math.floor(clock.t / 1000) - oracleAgeS }),
    fetchJson: async () => ({ status: 0, json: null }),
  };
  return { clock, calls, svc: createQuoteService(deps) };
}

/** Distinct snapped amounts: steps of 0.01 USDC at 6 digits are distinct after snapping to 4 significant figures. */
const amountN = (i: number) => 1_000_000n + BigInt(i) * 1_000n; // 1.000, 1.001, ... USDC

test("RA-0 positive: with no flood the claim's exact request gets an exact, checked quote that raises the floor", async () => {
  const { svc } = setup();
  const r = await svc.quote(asset, VICTIM, false, { exact: true, client: "victim" });
  assert.ok(r.ok && r.exact && r.usdcIn === VICTIM.toString());
  const m = marketForFloor(r, VICTIM, T0);
  assert.ok(m);
  const withM = buyFloor(VICTIM, ORACLE_PRICE, BigInt(nowS - 15 * 3600), 8, nowS, mainnet, 100n, m)!;
  const oracleOnly = buyFloor(VICTIM, ORACLE_PRICE, BigInt(nowS - 15 * 3600), 8, nowS, mainnet)!;
  assert.ok(withM > oracleOnly);
});

test("RA-1 (fixed): 3 client identities x 20 snapped amounts (60 requests) saturate the DISPLAY cap, and the victim's exact request still gets 200", async () => {
  assert.equal(MAX_FRESH_PER_MINUTE, 3 * MAX_CLIENT_FRESH_PER_MINUTE);
  const { svc, clock } = setup();
  let sent = 0;
  for (const id of ["a1", "a2", "a3"]) {
    for (let i = 0; i < MAX_CLIENT_FRESH_PER_MINUTE; i++) {
      const r = await svc.quote(asset, amountN(sent), false, { client: id });
      assert.ok(r.ok && !r.stale, `attacker request ${sent} was fresh`);
      sent++;
    }
  }
  assert.equal(sent, 60);
  // the display cap is now full: a further display request only gets a stand-in
  const display = await svc.quote(asset, USDC_100, false, { client: "viewer" });
  assert.ok(display.ok && display.stale === true, "display is capped, as designed");
  // the claim's exact request has its own budget: still exact, still checked, still raises the floor
  const victim = await svc.quote(asset, VICTIM, false, { exact: true, client: "victim" });
  assert.ok(victim.ok && victim.exact && !victim.stale && victim.usdcIn === VICTIM.toString());
  assert.ok(marketForFloor(victim, VICTIM, T0));
  // still true a minute later and at the edge of the window
  clock.t += 59_000;
  assert.ok((await svc.quote(asset, VICTIM + 1n, false, { exact: true, client: "victim" })).ok);
});

test("RA-1b (fixed): a steady display flood (1 request a second for 4 minutes) never keeps the exact path shut", async () => {
  const { svc, clock } = setup();
  let n = 0;
  const ids = ["a1", "a2", "a3"];
  for (let s = 0; s < 240; s++) {
    await svc.quote(asset, amountN(n++), false, { client: ids[s % 3] });
    if (s >= 60 && s % 7 === 0) {
      const v = await svc.quote(asset, VICTIM + BigInt(s), false, { exact: true, client: `victim${s}` });
      assert.ok(v.ok && v.exact, `victim served at ${s} s`);
    }
    clock.t += 1_000;
  }
});

test("RA-1c: exact requests from other identities do not stop the victim's exact quote while the exact ceiling is not reached", async () => {
  const { svc } = setup();
  let n = 0;
  for (const id of ["a1", "a2"]) {
    for (let i = 0; i < MAX_CLIENT_FRESH_PER_MINUTE; i++) await svc.quote(asset, amountN(n++), false, { client: id });
    for (let i = 0; i < MAX_CLIENT_EXACT_PER_MINUTE; i++) await svc.quote(asset, 5_000_000n + BigInt(n++), false, { exact: true, client: id });
  }
  const v = await svc.quote(asset, VICTIM, false, { exact: true, client: "victim" });
  assert.ok(v.ok && v.exact);
});

test("RA-2: when every visitor shares one identity (no trusted IP header: self-hosting, or VERCEL unset), 6 exact requests deny everyone's claim quote", async () => {
  const { svc } = setup();
  for (let i = 0; i < MAX_CLIENT_EXACT_PER_MINUTE; i++) {
    const r = await svc.quote(asset, 7_000_000n + BigInt(i), false, { exact: true, client: "local" });
    assert.ok(r.ok);
  }
  const v = await svc.quote(asset, VICTIM, false, { exact: true, client: "local" });
  assert.ok(!v.ok && v.reason === "busy");
  // and 20 snapped requests switch every visitor's display to stale stand-ins
  for (let i = 0; i < MAX_CLIENT_FRESH_PER_MINUTE; i++) await svc.quote(asset, amountN(i), false, { client: "local" });
  const d = await svc.quote(asset, USDC_100, false, { client: "local" });
  assert.ok(d.ok && d.stale === true);
});

test("RA-3: a stale stand-in is the last good quote for ANY amount (attacker's 10,000 USDC), is not cached, and never sets a floor", async () => {
  const { svc, clock, calls } = setup();
  await svc.quote(asset, 10_000_000_000n, false, { client: "a1" }); // the attacker's big amount becomes the last good quote
  for (let i = 0; i < 59; i++) await svc.quote(asset, amountN(i + 1), false, { client: `a${2 + (i % 3)}` });
  clock.t += 1_000;
  const d = await svc.quote(asset, USDC_100, false, { client: "v" });
  assert.ok(d.ok && d.stale === true);
  assert.notEqual(d.usdcIn, snapAmount(USDC_100).toString(), "the stand-in is for another amount");
  assert.equal(marketForFloor(d, USDC_100, clock.t), undefined);
  // older than 30 s: busy instead of a stand-in
  clock.t += 30_000;
  const late = await svc.quote(asset, USDC_100, false, { client: "v" });
  assert.ok(!late.ok && late.reason === "busy");
  // not cached: once the window empties a real read happens at once
  clock.t += 30_000;
  const before = calls.pool;
  const real = await svc.quote(asset, USDC_100, false, { client: "v" });
  assert.ok(real.ok && !real.stale && calls.pool === before + 1);
});

test("RA-4: the market quote can only close a gap of under about 3.5%; past the 3% rule the floor is oracle-only even without an attacker", async () => {
  const oracleAge = 15 * 3600;
  // market 2.9% cheaper than the oracle: quote accepted, floor raised
  const near = setup((ORACLE_PRICE * 9710n) / 10000n, oracleAge);
  const a = await near.svc.quote(asset, VICTIM, false, { exact: true, client: "v" });
  assert.ok(a.ok);
  const oracleOnly = buyFloor(VICTIM, ORACLE_PRICE, BigInt(nowS - oracleAge), 8, nowS, mainnet)!;
  const raised = buyFloor(VICTIM, ORACLE_PRICE, BigInt(nowS - oracleAge), 8, nowS, mainnet, 100n, marketForFloor(a, VICTIM, T0))!;
  const marketOut = BigInt((a as { out: string }).out);
  const gapOracleOnly = Number(((marketOut - oracleOnly) * 10_000n) / marketOut); // bps a sandwich could take
  const gapRaised = Number(((marketOut - raised) * 10_000n) / marketOut);
  assert.ok(gapOracleOnly > 380 && gapOracleOnly < 400, `oracle-only room ${gapOracleOnly} bps`);
  assert.ok(gapRaised >= 49 && gapRaised <= 51, `raised room ${gapRaised} bps`);
  // market 5% cheaper: rejected by the 3% rule, so the floor is oracle-only and the room is about 6%
  const far = setup((ORACLE_PRICE * 9500n) / 10000n, oracleAge);
  const b = await far.svc.quote(asset, VICTIM, false, { exact: true, client: "v" });
  assert.ok(!b.ok && b.reason === "far_from_oracle");
  assert.equal(marketForFloor(b, VICTIM, T0), undefined);
});

test("RA-5: exact answers are cached 12 s under the exact amount: a probe tells whether someone just quoted that exact amount, at no cost on a hit", async () => {
  const { svc, clock, calls } = setup();
  const first = await svc.quote(asset, VICTIM, false, { exact: true, client: "victim" });
  clock.t += 8_000;
  const probe = await svc.quote(asset, VICTIM, false, { exact: true, client: "attacker" });
  assert.ok(first.ok && probe.ok && probe.quotedAt === first.quotedAt, "same quotedAt: the exact amount was asked 8 s ago");
  assert.equal(calls.pool, 1, "the probe used no simulation and no slot");
});

// ---------- new tests for the fixes ----------

test("RA-6: exact requests never touch the display budget, and display requests never touch the exact budget", async () => {
  const { svc } = setup();
  // use up the whole exact budget of several clients: the display cap is untouched
  for (let c = 0; c < 10; c++) for (let i = 0; i < MAX_CLIENT_EXACT_PER_MINUTE; i++) assert.ok((await svc.quote(asset, 9_000_000n + BigInt(c * 100 + i), false, { exact: true, client: `e${c}` })).ok);
  for (let i = 0; i < MAX_FRESH_PER_MINUTE; i++) {
    const r = await svc.quote(asset, amountN(i), false, { client: `d${i % 3}` });
    assert.ok(r.ok && !r.stale, `display request ${i} still has its full budget`);
  }
});

test("RA-7: the exact budget still has limits: 6 a minute per client, and a separate global ceiling of 120", async () => {
  assert.equal(MAX_EXACT_GLOBAL_PER_MINUTE, 120);
  assert.ok(MAX_EXACT_GLOBAL_PER_MINUTE > MAX_FRESH_PER_MINUTE, "higher than the display cap");
  const { svc, clock } = setup();
  // one client: the 7th is refused (busy), never answered with a stand-in
  for (let i = 0; i < MAX_CLIENT_EXACT_PER_MINUTE; i++) assert.ok((await svc.quote(asset, 7_000_000n + BigInt(i), false, { exact: true, client: "one" })).ok);
  const over = await svc.quote(asset, 7_000_100n, false, { exact: true, client: "one" });
  assert.ok(!over.ok && over.reason === "busy");
  // 20 identities x 6 = 120 reach the global ceiling; the 21st identity is refused, the 20 others were served
  const { svc: s2 } = setup();
  let served = 0;
  for (let c = 0; c < MAX_EXACT_GLOBAL_PER_MINUTE / MAX_CLIENT_EXACT_PER_MINUTE; c++)
    for (let i = 0; i < MAX_CLIENT_EXACT_PER_MINUTE; i++) if ((await s2.quote(asset, 6_000_000n + BigInt(c * 100 + i), false, { exact: true, client: `id${c}` })).ok) served++;
  assert.equal(served, MAX_EXACT_GLOBAL_PER_MINUTE);
  const late = await s2.quote(asset, 6_900_000n, false, { exact: true, client: "id-new" });
  assert.ok(!late.ok && late.reason === "busy");
  clock.t += 61_000;
  assert.ok((await svc.quote(asset, 7_000_300n, false, { exact: true, client: "one" })).ok, "the window slides open again");
});

test("RA-8: a saturated display cap does not 429 an exact request (the R-M1 attack, end to end through the service)", async () => {
  const { svc } = setup();
  for (let i = 0; i < 80; i++) await svc.quote(asset, amountN(i), false, { client: `d${i % 4}` });
  const r = await svc.quote(asset, VICTIM, false, { exact: true, client: "victim" });
  assert.ok(r.ok && r.exact, "not busy");
});

test("RA-9: the server's exact deadline (3 s) is shorter than the browser's wait (4 s); display keeps 6 s", async () => {
  assert.ok(DEADLINE_EXACT_MS < EXACT_TIMEOUT_MS);
  assert.equal(DEADLINE_EXACT_MS, 3_000);
  assert.equal(EXACT_TIMEOUT_MS, 4_000);
  assert.equal(DEADLINE_MS, 6_000);
  // a hanging RPC: the exact request answers 'unavailable' at about 3 s, before the browser would give up
  const hang = createQuoteService({
    now: () => Date.now(),
    poolQuote: () => new Promise(() => {}),
    oracle: async () => ({ price: ORACLE_PRICE, updatedAt: nowS - 600 }),
    fetchJson: async () => ({ status: 0, json: null }),
  });
  const t0 = Date.now();
  const r = await hang.quote(asset, VICTIM, false, { exact: true, client: "v" });
  const took = Date.now() - t0;
  assert.ok(!r.ok && r.reason === "unavailable");
  assert.ok(took >= 2_900 && took < 3_800, `exact took ${took} ms`);
});

test("RA-10: an exact request does not use the aggregator fallback (an estimate can never set a floor)", async () => {
  let http = 0;
  const svc = createQuoteService({
    now: () => T0,
    poolQuote: async () => {
      throw new Error("no state override");
    },
    oracle: async () => ({ price: ORACLE_PRICE, updatedAt: nowS - 600 }),
    fetchJson: async () => {
      http++;
      return { status: 0, json: null };
    },
  });
  const r = await svc.quote(asset, VICTIM, false, { exact: true, client: "v" });
  assert.ok(!r.ok && r.reason === "unavailable");
  assert.equal(http, 0);
});
