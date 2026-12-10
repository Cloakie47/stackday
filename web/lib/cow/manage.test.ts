import { test } from "node:test";
import assert from "node:assert/strict";
import { COW, type Address, type Hex } from "./constants.ts";
import { endPlansShedCalls, remainingParts, stopAllMessage, sweepCall, uidOwner, uidValidTo } from "./manage.ts";

const T = { t0: 1_000_000, n: 4, t: 604_800, span: 14_400 };

test("remainingParts counts buys whose window has not ended, never below what filled", () => {
  assert.equal(remainingParts(T, 0, T.t0 - 1), 4);
  assert.equal(remainingParts(T, 0, T.t0 + 60), 4, "first window open: still counted");
  assert.equal(remainingParts(T, 1, T.t0 + 60), 3, "first buy already filled");
  assert.equal(remainingParts(T, 0, T.t0 + T.span), 3, "first window over");
  assert.equal(remainingParts(T, 0, T.t0 + 3 * T.t + T.span), 0);
  assert.equal(remainingParts({ ...T, span: 0 }, 0, T.t0 + T.t - 1), 4, "span 0: the whole interval");
});

test("order uid parts, sweep and end-plans input checks", () => {
  const owner = "0x1479044887c2c31706e4eb4a8d5cbcb51a861ebf" as Address;
  const uid = `0x${"ab".repeat(32)}${owner.slice(2)}${(1_234_567).toString(16).padStart(8, "0")}` as Hex;
  assert.equal(uidOwner(uid), owner);
  assert.equal(uidValidTo(uid), 1_234_567);
  assert.throws(() => uidOwner("0x12" as Hex));
  assert.throws(() => sweepCall(COW.usdc, owner, 0n));
  assert.throws(() => endPlansShedCalls({ targets: [{ hash: "0x12" as Hex }] }));
  assert.throws(() => endPlansShedCalls({ targets: [{ hash: ("0x" + "aa".repeat(32)) as Hex, openPartUid: "0x12" as Hex }] }));
  assert.equal(endPlansShedCalls({ targets: [], sweep: { token: COW.usdc, to: owner, amount: 0n } }).length, 0);
});

test("stopAllMessage names each thing done, and says when nothing was found", () => {
  assert.equal(stopAllMessage({ removed: 1, sweptUsdc: null, allowanceCleared: false }), "Done: ended 1 CoW plan. No CoW buy can take USDC from your wallet now.");
  assert.match(stopAllMessage({ removed: 0, sweptUsdc: null, allowanceCleared: false }), /^Nothing to stop/);
});
