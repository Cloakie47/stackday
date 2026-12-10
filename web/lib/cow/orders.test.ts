import { test } from "node:test";
import assert from "node:assert/strict";
import { openPart, ownPlans, parsePartOrders, parseTwapOrders, planView, type CowPlan } from "./orders.ts";
import type { Address } from "./constants.ts";

// Shape of a real indexer row (Base, December 10, 2026), with our own numbers.
const row = (o: Record<string, unknown> = {}, s: Record<string, unknown> = {}) => ({
  eventId: "179684238800000000000084530000000068260062000000000000001750000000000000025",
  chainId: 8453,
  hash: "0x4511f20ea071484cf88711c824ab8f31586f7258ce24531925fdf9a9ad87bf93",
  txHash: "0x909afedf6c72225536664facf4e19a6173240ab1657057fe127fd87a7b7df593",
  owner: "0x1479044887c2c31706e4eb4a8d5cbcb51a861ebf",
  resolvedOwner: "0xbf49b454818783d12bf4f3375ff17c59015e66cb",
  status: "Active",
  updatedAtBlock: "68260062",
  additionalData: { executedSellAmount: "20000000", executedBuyAmount: "6900000", executedFee: "0" },
  schedule: {
    sellToken: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    buyToken: "0xb200000000000000000000c2e324d24d7eecd1fb",
    receiver: "0x2222222222222222222222222222222222222222",
    partSellAmount: "10000000",
    minPartLimit: "3478261",
    t0: "1797264000",
    n: "4",
    t: "604800",
    span: "14400",
    appData: "0xcf6b0e61470e5618d512b8e10b0275e775bbc9137dea6f913b422836b120f793",
    ...s,
  },
  partOrdersCount: 2,
  createdAt: "1797000000",
  ...o,
});
const answer = (items: unknown[]) => ({ data: { twapOrders: { items, totalCount: items.length } } });

test("parses indexer rows and drops malformed ones", () => {
  const plans = parseTwapOrders(answer([row(), row({ hash: "0x12" }), row({}, { n: "x" }), null]))!;
  assert.equal(plans.length, 1);
  assert.equal(plans[0].n, 4);
  assert.equal(plans[0].span, 14400);
  assert.equal(plans[0].executedSellAmount, "20000000");
  assert.equal(parseTwapOrders({ errors: [{ message: "x" }] }), null);
  assert.equal(parseTwapOrders(null), null);
});

test("keeps only the wallet's own shed plans", () => {
  const plans = parseTwapOrders(answer([row(), row({ owner: "0xbf49b454818783d12bf4f3375ff17c59015e66cb" })]))!;
  const me = "0xbF49B454818783D12Bf4f3375ff17C59015e66Cb" as Address;
  assert.equal(ownPlans(plans, me, undefined).length, 1); // a Safe-style row (owner == wallet) is not ours
  assert.equal(ownPlans(plans, me, "0x1479044887c2C31706E4EB4a8d5cBCB51a861ebf").length, 1);
  assert.equal(ownPlans(plans, me, "0x3333333333333333333333333333333333333333").length, 0);
});

test("view: buys done, next buy, buying now, status", () => {
  const p = parseTwapOrders(answer([row()]))![0] as CowPlan;
  const t0 = p.t0;
  assert.deepEqual(planView(p, t0 - 10), { label: "Running", buysDone: 2, total: 4, nextBuyAt: t0, buyingNow: false, live: true });
  const mid = planView(p, t0 + 604800 + 100);
  assert.equal(mid.buyingNow, true);
  assert.equal(mid.nextBuyAt, t0 + 2 * 604800);
  assert.equal(planView(p, t0 + 604800 + 14400).buyingNow, false); // window closed
  const last = planView(p, t0 + 3 * 604800 + 10);
  assert.equal(last.nextBuyAt, undefined);
  assert.equal(last.label, "Running");
  assert.equal(planView(p, t0 + 3 * 604800 + 14400).label, "Ended");
  assert.equal(planView({ ...p, executedSellAmount: "40000000" }, t0).label, "Finished");
  assert.equal(planView({ ...p, status: "Cancelled" }, t0).label, "Cancelled");
  assert.equal(planView({ ...p, status: "Cancelled" }, t0).live, false);
});

test("parts: open part for cancel", () => {
  const uid = "0x" + "ab".repeat(56);
  const parts = parsePartOrders({ data: { partOrders: { items: [{ orderUid: uid, status: "open", sellAmount: "10000000", validTo: 2000, executedSellAmount: null }, { orderUid: "0x12", status: "open", sellAmount: "1" }] } } })!;
  assert.equal(parts.length, 1);
  assert.equal(openPart(parts, 1000)?.orderUid, uid);
  assert.equal(openPart(parts, 3000), undefined);
  assert.equal(parsePartOrders({}), null);
});

test("plans set up moments ago count as running until the indexer lists them", async () => {
  const { othersMayBeActive } = await import("./orders.ts");
  const p = parseTwapOrders(answer([row()]))![0];
  const now = p.t0 - 10;
  assert.equal(othersMayBeActive({ indexerOk: false, plans: [], nowSec: now, recentHashes: [] }), undefined);
  assert.equal(othersMayBeActive({ indexerOk: true, plans: [], nowSec: now, recentHashes: [] }), false);
  assert.equal(othersMayBeActive({ indexerOk: true, plans: [p], nowSec: now, recentHashes: [] }), true);
  const fresh = "0x" + "99".repeat(32);
  assert.equal(othersMayBeActive({ indexerOk: true, plans: [], nowSec: now, recentHashes: [fresh] }), true);
  // Listed now and cancelled: no longer counts.
  assert.equal(othersMayBeActive({ indexerOk: true, plans: [{ ...p, status: "Cancelled" }], nowSec: now, recentHashes: [p.hash.toUpperCase().replace("0X", "0x")] }), false);
});
