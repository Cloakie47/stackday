import { test } from "node:test";
import assert from "node:assert/strict";
import { activePlans, approvalIfNeeded, borrowCalls, buysFor, cancelPlanCall, investCall, lockCalls, minOutAfterSlippage, repayApprovalAmount, repayCalls, routerApprovalCalls, setPlanCall } from "./actions.ts";
import { ADDR, ASSETS, MAX_UINT } from "./contracts.ts";

/** The shared calls behind Invest, Borrow and the chat cards keep what the pages sent before. */

const aapl = ASSETS.find((a) => a.symbol === "mAAPL")!;
const VAULT = "0x2222222222222222222222222222222222222222" as const;
const ME = "0x1111111111111111111111111111111111111111" as const;

test("1% slippage floor matches the Invest page's old x * 99 / 100", () => {
  for (const q of [0n, 1n, 99n, 100n, 12_345_678n, 10n ** 20n + 7n]) assert.equal(minOutAfterSlippage(q, 100n), (q * 99n) / 100n);
});

test("plan length: N weeks at an interval, 0 weeks is no plan", () => {
  assert.equal(buysFor(12, 7), 12);
  assert.equal(buysFor(12, 14), 6);
  assert.equal(buysFor(4, 28), 1);
  assert.equal(buysFor(0, 7), 0);
});

test("router approval is set, never added: replace, cancel and one-time buy calls", () => {
  const nvda = ASSETS.find((a) => a.symbol === "mNVDA")!;
  const plans = activePlans([{ asset: aapl, recurring: { usdcPerBuy: 5_000_000n, interval: 7 * 86400, nextBuyAt: 0, slippageBps: 100 } }, { asset: nvda }]);
  assert.deepEqual(plans, [{ key: "mAAPL", usdcPerBuy: 5_000_000n, interval: 7 * 86400 }]);
  // Replace on a stacked 60: the approval is lowered to 20, before the plan call.
  const replace = routerApprovalCalls(60_000_000n, plans, { kind: "set", key: "mAAPL", usdcPerBuy: 5_000_000n, interval: 7 * 86400, weeks: 4 }, [setPlanCall(aapl, 5_000_000n, 7 * 86400, 100, 0)], "x");
  assert.deepEqual(replace.calls.map((c) => c.functionName), ["approve", "setPlan"]);
  assert.deepEqual(replace.calls[0].args, [ADDR.router, 20_000_000n]);
  // A new plan from 0: plan first, the approval (raise) last.
  const fresh = routerApprovalCalls(0n, [], { kind: "set", key: "mAAPL", usdcPerBuy: 5_000_000n, interval: 7 * 86400, weeks: 4 }, [setPlanCall(aapl, 5_000_000n, 7 * 86400, 100, 0)], "x");
  assert.deepEqual(fresh.calls.map((c) => c.functionName), ["setPlan", "approve"]);
  assert.deepEqual(fresh.calls[1].args, [ADDR.router, 20_000_000n]);
  // Cancel the last plan: approval to 0, first.
  const cancel = routerApprovalCalls(20_000_000n, plans, { kind: "cancel", key: "mAAPL" }, [cancelPlanCall(aapl)], "x");
  assert.deepEqual(cancel.calls.map((c) => c.functionName), ["approve", "cancelPlan"]);
  assert.deepEqual(cancel.calls[0].args, [ADDR.router, 0n]);
  // One-time buy with a plan: the approval adds this buy and comes before the buy.
  const buy = routerApprovalCalls(20_000_000n, plans, { kind: "buyOnce", usdc: 7_000_000n }, [investCall(aapl, 7_000_000n, 1n)], "x");
  assert.deepEqual(buy.calls.map((c) => c.functionName), ["approve", "invest"]);
  assert.deepEqual(buy.calls[0].args, [ADDR.router, 27_000_000n]);
  // One-time buy, no plan, approval already exact: no approval step.
  assert.deepEqual(routerApprovalCalls(7_000_000n, [], { kind: "buyOnce", usdc: 7_000_000n }, [investCall(aapl, 7_000_000n, 1n)], "x").calls.map((c) => c.functionName), ["invest"]);
});

test("approval only when the allowance is short", () => {
  assert.equal(approvalIfNeeded(ADDR.usdc, VAULT, 10n, 10n, "x").length, 0);
  assert.equal(approvalIfNeeded(ADDR.usdc, VAULT, 0n, 0n, "x").length, 0);
  assert.deepEqual(approvalIfNeeded(ADDR.usdc, VAULT, 10n, 9n, "x")[0].args, [VAULT, 10n]);
});

test("lock: deposit from the wallet only when needed, then lock everything chosen", () => {
  assert.deepEqual(lockCalls(VAULT, aapl, 5n, 0n, []).map((c) => c.functionName), ["addCollateral"]);
  const fromWallet = lockCalls(VAULT, aapl, 5n, 3n, approvalIfNeeded(aapl.token, VAULT, 3n, 0n, "a"));
  assert.deepEqual(fromWallet.map((c) => c.functionName), ["approve", "depositStock", "addCollateral"]);
  assert.deepEqual(fromWallet[2].args, [aapl.token, 8n]);
});

test("borrow: USDC to the given wallet, cap raise first, zero parts skipped", () => {
  const calls = borrowCalls(VAULT, [{ asset: aapl, usdc: 0n }, { asset: aapl, usdc: 7n }], ME, true);
  assert.deepEqual(calls.map((c) => c.functionName), ["setBorrowCapBps", "borrow"]);
  assert.deepEqual(calls[1].args, [aapl.token, 0n, 7n, ME]);
});

test("repay: padding for interest when repaying all, MAX sent per loan", () => {
  assert.equal(repayApprovalAmount(1_000_000n, true), 1_000_000n + 10_000n + 1000n);
  assert.equal(repayApprovalAmount(1_000_000n, false), 1_000_000n);
  assert.deepEqual(repayCalls(VAULT, [{ asset: aapl, usdc: 5n }], true)[0].args, [aapl.token, MAX_UINT]);
  assert.deepEqual(repayCalls(VAULT, [{ asset: aapl, usdc: 5n }], false)[0].args, [aapl.token, 5n]);
});
