import { test } from "node:test";
import assert from "node:assert/strict";
import { nextSlot } from "../slots.ts";
import {
  COW_DURATIONS,
  COW_FREQUENCIES,
  DEFAULT_HEADROOM_BPS,
  MIN_RECURRING_USDC,
  TWAP_SPAN_S,
  buildPlan,
  buyCount,
  durationOptions,
  minPartLimitFor,
  pollerAllowanceFor,
  priceCap,
  validateTwap,
  type PlanInput,
} from "./plan.ts";
import type { Address } from "./constants.ts";

const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Address;
const AAPL = "0xb200000000000000000000C2e324d24d7eEcd1fb" as Address;
const VAULT = "0x1111111111111111111111111111111111111111" as Address;
// Wednesday December 10, 2026, 15:00 UTC (10:00 New York).
const NOW = Date.UTC(2026, 11, 10, 15, 0, 0) / 1000;

const input = (o: Partial<PlanInput> = {}): PlanInput => ({
  sellToken: USDC,
  buyToken: AAPL,
  tokenDecimals: 8,
  receiver: VAULT,
  perBuy: 10_000_000n,
  intervalDays: 7,
  weeks: 12,
  day: 1,
  nowSec: NOW,
  referencePrice: 250_00000000n, // $250.00
  ...o,
});

test("minimum per buy is $5", () => {
  assert.equal(MIN_RECURRING_USDC, 5_000_000n);
  assert.equal(buildPlan(input({ perBuy: 4_999_999n })).ok, false);
  assert.equal(buildPlan(input({ perBuy: 5_000_000n })).ok, true);
});

test("buy counts and the offered lengths (always at least 2 buys)", () => {
  assert.deepEqual(
    COW_FREQUENCIES.map((f) => COW_DURATIONS.map((d) => buyCount(d.weeks, f.days))),
    [
      [4, 12, 26, 52],
      [2, 6, 13, 26],
      [1, 3, 6, 13],
    ],
  );
  assert.deepEqual(durationOptions(28).map((d) => d.weeks), [12, 26, 52]);
  assert.deepEqual(durationOptions(7).map((d) => d.weeks), [4, 12, 26, 52]);
  for (const f of COW_FREQUENCIES) for (const d of durationOptions(f.days)) assert.ok(buyCount(d.weeks, f.days) >= 2);
  assert.equal(buildPlan(input({ intervalDays: 28, weeks: 4 })).ok, false);
  assert.equal(buildPlan(input({ intervalDays: 3 })).ok, false);
  assert.equal(buyCount(0, 7), 0);
  assert.equal(buyCount(4, 0), 0);
});

test("price cap is today's price plus the headroom (default 15%)", () => {
  assert.equal(DEFAULT_HEADROOM_BPS, 1500);
  assert.equal(priceCap(250_00000000n, 1500), 287_50000000n);
  assert.throws(() => priceCap(0n, 1500));
});

test("min part limit rounds up, so no buy pays more than the cap", () => {
  // $10 at a $287.50 cap, 8 decimals: 0.03478260869... AAPLc, rounded up.
  const m = minPartLimitFor(10_000_000n, 287_50000000n, 8);
  assert.equal(m, 3478261n);
  // Effective most-paid price (8 decimals) = usdc * 10^(dec+2) / tokens: at or below the cap.
  assert.ok((10_000_000n * 10n ** 10n) / m <= 287_50000000n);
  // An 18-decimal token, exact division stays exact.
  assert.equal(minPartLimitFor(1_000_000n, 1_00000000n, 18), 10n ** 18n);
  assert.equal(minPartLimitFor(1n, 10n ** 30n, 0), 1n); // never zero
  assert.throws(() => minPartLimitFor(0n, 1n, 8));
  assert.throws(() => minPartLimitFor(1n, 1n, -1));
});

test("a plan: first buy at the next chosen weekday 11:00 New York, 4-hour windows, exact total", () => {
  const r = buildPlan(input());
  assert.ok(r.ok);
  const p = r.plan;
  assert.equal(p.t0, BigInt(nextSlot(1, "11:00", NOW)));
  assert.equal(p.t0, BigInt(Date.UTC(2026, 11, 14, 16, 0, 0) / 1000)); // Monday Dec 14, 11:00 EST
  assert.equal(p.n, 12n);
  assert.equal(p.t, 604_800n);
  assert.equal(p.span, BigInt(TWAP_SPAN_S));
  assert.equal(p.total, 120_000_000n);
  assert.equal(p.receiver, VAULT);
  assert.equal(p.cap, 287_50000000n);
  assert.equal(p.minPartLimit, 3478261n);
  assert.equal(validateTwap(p), null);
});

test("every buy window stays inside US market hours across the summer time change", () => {
  // A one-year weekly plan starting in December crosses the March change: slots move from 11:00 to 12:00 local.
  const r = buildPlan(input({ weeks: 52 }));
  assert.ok(r.ok);
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hourCycle: "h23", hour: "2-digit", minute: "2-digit", weekday: "short" });
  const minutes = (s: number) => {
    const parts = fmt.formatToParts(new Date(s * 1000));
    const g = (t: string) => parts.find((x) => x.type === t)!.value;
    return { mins: Number(g("hour")) * 60 + Number(g("minute")), day: g("weekday") };
  };
  for (let k = 0n; k < r.plan.n; k++) {
    const start = Number(r.plan.t0 + k * r.plan.t);
    const a = minutes(start);
    const b = minutes(start + Number(r.plan.span) - 1);
    assert.equal(a.day, "Mon");
    assert.ok(a.mins >= 9 * 60 + 30, `part ${k} starts before the open`);
    assert.ok(b.mins < 16 * 60, `part ${k} ends after the close`);
  }
});

test("bad inputs are refused with a reason", () => {
  for (const o of [{ referencePrice: 0n }, { receiver: "0x0000000000000000000000000000000000000000" as Address }, { receiver: "0x12" as Address }, { day: 6 }, { headroomBps: 50 }, { headroomBps: 6000 }]) {
    const r = buildPlan(input(o));
    assert.equal(r.ok, false, JSON.stringify(o, (_, v) => (typeof v === "bigint" ? String(v) : v)));
  }
});

test("validateTwap mirrors TWAPOrder.validate", () => {
  const ok = { sellToken: USDC, buyToken: AAPL, receiver: VAULT, partSellAmount: 1n, minPartLimit: 1n, t0: 1n, n: 2n, t: 1n, span: 0n };
  assert.equal(validateTwap(ok), null);
  assert.notEqual(validateTwap({ ...ok, buyToken: USDC }), null);
  assert.notEqual(validateTwap({ ...ok, partSellAmount: 0n }), null);
  assert.notEqual(validateTwap({ ...ok, minPartLimit: 0n }), null);
  assert.notEqual(validateTwap({ ...ok, t0: 2n ** 32n - 1n }), null);
  assert.notEqual(validateTwap({ ...ok, n: 1n }), null);
  assert.notEqual(validateTwap({ ...ok, n: 2n ** 32n }), null);
  assert.notEqual(validateTwap({ ...ok, t: 0n }), null);
  assert.notEqual(validateTwap({ ...ok, t: 365n * 86400n + 1n }), null);
  assert.notEqual(validateTwap({ ...ok, t: 10n, span: 11n }), null);
});

test("poller allowance: exact total when alone, added on top when other plans run or it is unknown", () => {
  assert.equal(pollerAllowanceFor(7n, 100n, false), 100n);
  assert.equal(pollerAllowanceFor(7n, 100n, true), 107n);
  assert.equal(pollerAllowanceFor(7n, 100n, undefined), 107n);
  assert.throws(() => pollerAllowanceFor(0n, 0n, false));
});
