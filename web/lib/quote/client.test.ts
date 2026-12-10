import { test } from "node:test";
import assert from "node:assert/strict";
import { ageText, marketForFloor, oracleAgeText, parseQuoteResponse, quoteAgeS } from "./client.ts";
import type { QuoteOk } from "./market.ts";

const NOW = 1_796_825_700_000;
const ok = (over: Partial<QuoteOk> = {}): QuoteOk => ({
  ok: true,
  asset: "AAPLc",
  usdcIn: "100000000",
  out: "28301799",
  decimals: 8,
  price: "35334000000",
  pool: "0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6",
  source: "pool",
  exact: true,
  quotedAt: NOW - 5_000,
  oracle: { price: "35289149481", updatedAt: 1_796_771_754, ageS: 53_946, gapBps: 12, checked: true, old: false },
  notes: [],
  ...over,
});

test("ages for the labels", () => {
  assert.equal(quoteAgeS(NOW - 12_000, NOW), 12);
  assert.equal(quoteAgeS(NOW + 5_000, NOW), 0);
  assert.equal(ageText(12), "12 s ago");
  assert.equal(ageText(150), "3 min ago");
  assert.equal(ageText(3 * 3600), "3 h ago");
  assert.equal(oracleAgeText(53_946), "15 h old");
  assert.equal(oracleAgeText(2400), "40 min old");
  assert.equal(oracleAgeText(null), "age unknown");
});

test("a good answer is read; a malformed one becomes a plain failure, never a number", () => {
  const r = parseQuoteResponse(ok(), NOW);
  assert.ok(r.ok && r.out === "28301799" && r.exact);
  for (const bad of [null, "x", {}, { ok: true }, { ...ok(), out: "-5" }, { ...ok(), price: "abc" }, { ...ok(), oracle: undefined }]) {
    const p = parseQuoteResponse(bad, NOW);
    assert.equal(p.ok, false);
  }
  const f = parseQuoteResponse({ ok: false, reason: "far_from_oracle", message: "too far", quotedAt: NOW }, NOW);
  assert.ok(!f.ok && f.reason === "far_from_oracle");
});

test("only an exact, fresh, checked pool answer for exactly this amount may set a floor", () => {
  const m = marketForFloor(ok(), 100_000_000n, NOW);
  assert.deepEqual(m, { out: 28_301_799n, atS: Math.floor((NOW - 5_000) / 1000) });
  assert.equal(marketForFloor(ok(), 99_000_000n, NOW), undefined, "different amount");
  assert.equal(marketForFloor(ok({ quotedAt: NOW - 61_000 }), 100_000_000n, NOW), undefined, "older than 60 s");
  assert.ok(marketForFloor(ok({ quotedAt: NOW - 60_000 }), 100_000_000n, NOW));
  assert.equal(marketForFloor(ok({ exact: false, source: "aggregator_same_pool" }), 100_000_000n, NOW), undefined, "estimate");
  assert.equal(marketForFloor(ok({ oracle: { ...ok().oracle, checked: false } }), 100_000_000n, NOW), undefined, "unchecked");
  assert.equal(marketForFloor(undefined, 100_000_000n, NOW), undefined);
  assert.equal(marketForFloor({ ok: false, reason: "unavailable", message: "x", quotedAt: NOW }, 100_000_000n, NOW), undefined);
});

test("L-3: a stale stand-in, an old-oracle answer or an unchecked one never sets a floor", () => {
  assert.equal(marketForFloor(ok({ stale: true }), 100_000_000n, NOW), undefined);
  assert.equal(marketForFloor(ok({ oracle: { ...ok().oracle, old: true, checked: true } }), 100_000_000n, NOW), undefined);
  assert.equal(marketForFloor(ok({ oracle: { ...ok().oracle, old: true, checked: false } }), 100_000_000n, NOW), undefined);
  assert.ok(marketForFloor(ok({ stale: false }), 100_000_000n, NOW));
});

test("the snapped display answer (a different amount) is shown but cannot set a floor", () => {
  assert.equal(marketForFloor(ok({ usdcIn: "123400000", out: "35000000" }), 123_456_789n, NOW), undefined);
});
