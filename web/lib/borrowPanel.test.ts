import { test } from "node:test";
import assert from "node:assert/strict";
import { LOW_LIQUIDITY_USDC, capAtLiquidity, firstMessage, isLowLiquidity, lockAmountOf } from "./borrowPanel.ts";

test("firstMessage picks the first set message", () => {
  assert.equal(firstMessage([]), undefined);
  assert.equal(firstMessage([false, null, undefined]), undefined);
  const a = { text: "a", tone: "danger" as const };
  const b = { text: "b", tone: "warn" as const };
  assert.deepEqual(firstMessage([false, a, b]), a);
  assert.deepEqual(firstMessage([undefined, b, a]), b);
});

test("low liquidity is under $1,000 and only when known", () => {
  assert.equal(isLowLiquidity(undefined), false);
  assert.equal(isLowLiquidity(11_000_000n), true);
  assert.equal(isLowLiquidity(LOW_LIQUIDITY_USDC - 1n), true);
  assert.equal(isLowLiquidity(LOW_LIQUIDITY_USDC), false);
});

test("lock max locks every free token, otherwise caps at free", () => {
  assert.equal(lockAmountOf(999n, 1_000n, true), 1_000n);
  assert.equal(lockAmountOf(0n, 1_000n, true), 1_000n);
  assert.equal(lockAmountOf(999n, 1_000n, false), 999n);
  assert.equal(lockAmountOf(2_000n, 1_000n, false), 1_000n);
});

test("borrow offers never exceed the markets' total free USDC", () => {
  assert.equal(capAtLiquidity(500n, [100n, 200n]), 300n);
  assert.equal(capAtLiquidity(250n, [100n, 200n]), 250n);
  assert.equal(capAtLiquidity(500n, [100n, undefined]), 500n);
  assert.equal(capAtLiquidity(500n, []), 500n);
});
