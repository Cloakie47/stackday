import { test } from "node:test";
import assert from "node:assert/strict";
import {
  KIND,
  STATE,
  buyFloor,
  describe,
  expiryFrom,
  keeperSteps,
  legFloor,
  needOf,
  needs,
  priceToWad,
  runCalls,
  sellFloor,
  syncApprovals,
  targetFor,
  valueAt,
  type Order,
} from "./orders.ts";
import type { Address, Asset } from "./contracts.ts";

const USDC = "0x00000000000000000000000000000000000000a1" as Address;
const AAPL = "0x00000000000000000000000000000000000000b1" as Address;
const WETH = "0x00000000000000000000000000000000000000c1" as Address;
const LO = "0x00000000000000000000000000000000000000d1" as Address;
const U = 1_000_000n;

const base: Order = {
  id: 1n,
  owner: "0x00000000000000000000000000000000000000e1",
  kind: KIND.LimitSell,
  state: STATE.Open,
  expiresAt: 0,
  asset: AAPL,
  amountIn: 2n * 10n ** 8n,
  minOut: 0n,
  limitPrice: 400n * 10n ** 18n,
  startValue: 0n,
  targetValue: 0n,
  legs: [],
  soldMask: 0n,
};

// The same numbers as test/LimitOrders.t.sol, so screen and contract agree.
test("sell floor: 2 tokens at 400 minus 1% is 792 USDC, rounded up", () => {
  assert.equal(sellFloor(2n * 10n ** 8n, 400n * 10n ** 18n, 8, 100), 792n * U);
  assert.equal(sellFloor(2n * 10n ** 8n, 350n * 10n ** 18n, 8, 100), 693n * U);
  // rounding up: a tiny amount never floors to less than the exact value
  assert.equal(sellFloor(1n, 350n * 10n ** 18n, 8, 0), 4n); // 0.0000035 USDC -> 4 units (3.5 rounded up)
});

test("buy floor: 700 USDC at 350 minus 1% is 1.98 tokens, across decimals", () => {
  assert.equal(buyFloor(700n * U, 350n * 10n ** 18n, 8, 100), 198_000_000n);
  assert.equal(buyFloor(700n * U, 3500n * 10n ** 18n, 18, 100), 198n * 10n ** 15n);
  assert.equal(buyFloor(10n * U, 2n * 10n ** 18n, 6, 0), 5_000_000n);
  assert.equal(buyFloor(10n * U, 0n, 6, 0), 0n);
});

test("value, target and leg floor match the contract", () => {
  assert.equal(valueAt(2n * 10n ** 8n, priceToWad(350n * 10n ** 8n), 8), 700n * U);
  assert.equal(targetFor(1050n * U, 10), 1155n * U);
  assert.equal(targetFor(1000n * U, 200), 3000n * U);
  assert.equal(legFloor(700n * U, 100), 693n * U);
  assert.equal(legFloor(350n * U, 100), 346_500_000n);
});

test("expiry is capped inside 90 days and at least one", () => {
  assert.equal(expiryFrom(0, 500), 90 * 86_400 - 600, "10 minutes inside the contract's 90 days");
  assert.equal(expiryFrom(0, 0), 86_400);
  assert.equal(expiryFrom(100, 30), 100 + 30 * 86_400);
});

test("needs: only live orders count, and sold take profit legs drop out", () => {
  const orders: Order[] = [
    { ...base, id: 1n, kind: KIND.LimitBuy, amountIn: 100n * U },
    { ...base, id: 2n, kind: KIND.LimitBuy, amountIn: 50n * U, state: STATE.Cancelled },
    { ...base, id: 3n, kind: KIND.LimitSell, amountIn: 3n },
    { ...base, id: 4n, kind: KIND.LimitSell, amountIn: 4n, state: STATE.Expired },
    {
      ...base,
      id: 5n,
      kind: KIND.TakeProfit,
      state: STATE.Reached,
      legs: [
        { asset: AAPL, amount: 10n, minUsdcOut: 1n },
        { asset: WETH, amount: 20n, minUsdcOut: 1n },
      ],
      soldMask: 2n, // weth sold
    },
  ];
  const n = needs(orders, USDC);
  assert.equal(needOf(n, USDC), 100n * U);
  assert.equal(needOf(n, AAPL), 13n);
  assert.equal(needOf(n, WETH), 0n);
});

test("approvals are set to the exact total, never added on top, and skipped when already right", () => {
  const n = new Map([[AAPL.toLowerCase(), 13n]]);
  const allowances: Record<string, bigint> = { [AAPL]: 99n, [WETH]: 0n };
  const calls = syncApprovals(LO, [AAPL, WETH, AAPL], n, (t) => allowances[t], () => "approve");
  assert.equal(calls.length, 1, "weth already 0, aapl listed twice");
  assert.deepEqual(calls[0].args, [LO, 13n]);
  assert.equal(calls[0].address, AAPL);
});

test("run now: a limit order fills; a take profit sells each unsold part separately", () => {
  assert.deepEqual(runCalls(LO, base).map((c) => c.functionName), ["fill"]);
  const tp: Order = {
    ...base,
    kind: KIND.TakeProfit,
    legs: [
      { asset: AAPL, amount: 1n, minUsdcOut: 1n },
      { asset: WETH, amount: 1n, minUsdcOut: 1n },
      { asset: USDC, amount: 1n, minUsdcOut: 1n },
    ],
    soldMask: 1n,
  };
  const calls = runCalls(LO, tp);
  assert.deepEqual(calls.map((c) => c.args), [[1n, 1n], [1n, 2n]]);
});

test("keeper: tries open orders only, latches an open take profit before its legs", () => {
  assert.deepEqual(keeperSteps(base).map((s) => s.fn), ["fill"]);
  assert.deepEqual(keeperSteps({ ...base, state: STATE.Filled }), []);
  assert.deepEqual(keeperSteps({ ...base, state: STATE.Cancelled }), []);
  assert.deepEqual(keeperSteps({ ...base, state: STATE.Expired }), []);
  const tp: Order = { ...base, kind: KIND.TakeProfit, legs: [{ asset: AAPL, amount: 1n, minUsdcOut: 1n }, { asset: WETH, amount: 1n, minUsdcOut: 1n }] };
  assert.deepEqual(keeperSteps(tp).map((s) => s.fn), ["latch", "fillLeg", "fillLeg"]);
  assert.deepEqual(keeperSteps({ ...tp, state: STATE.Reached, soldMask: 1n }).map((s) => s.args), [[1n, 1n]]);
  assert.deepEqual(keeperSteps({ ...tp, state: STATE.Expired }), []);
});

test("describe: honest words with the exact enforced numbers", () => {
  const asset = { name: "Apple", symbol: "mAAPL", decimals: 8 } as Asset;
  const d = describe({ ...base, minOut: 792n * U }, () => asset);
  assert.equal(d.title, "Sell 2 mAAPL at $400.00 or higher");
  assert.match(d.detail, /at least 792\.00 USDC, into your vault/);
  const tp = describe({ ...base, kind: KIND.TakeProfit, targetValue: 1500n * U, startValue: 1000n * U, legs: [{ asset: AAPL, amount: 1n, minUsdcOut: 1n }] }, () => asset);
  assert.equal(tp.title, "Take profit: sells when these holdings are worth 1,500.00 USDC");
});
