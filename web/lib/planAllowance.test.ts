import test from "node:test";
import assert from "node:assert/strict";
import { buysLeft, isUnlimited, LEGACY_REMAINING_WEEKS, MAX_PLAN_WEEKS, needFor, nextRouterAllowance, ordered, weeksLeft, type ActivePlan } from "./planAllowance.ts";

const usd = (n: number) => BigInt(Math.round(n * 1e6));
const DAY = 86_400;
const MAX = 2n ** 256n - 1n;
const plan = (key: string, usdc: number, days = 7): ActivePlan => ({ key, usdcPerBuy: usd(usdc), interval: days * DAY });
const set = (key: string, usdc: number, weeks: number, days = 7) => ({ kind: "set" as const, key, usdcPerBuy: usd(usdc), interval: days * DAY, weeks });

test("Justin's reproduction: 5 x 4, cancel, set again, replace stays at 20, never 40 or 60", () => {
  let allowance = 0n;
  let plans: ActivePlan[] = [];
  // Set 5 USDC weekly for 4 weeks.
  allowance = nextRouterAllowance(allowance, plans, set("mAAPL", 5, 4));
  plans = [plan("mAAPL", 5)];
  assert.equal(allowance, usd(20));
  // Cancel: the approval goes to 0.
  allowance = nextRouterAllowance(allowance, plans, { kind: "cancel", key: "mAAPL" });
  plans = [];
  assert.equal(allowance, 0n);
  // Set again: 20, not 40.
  allowance = nextRouterAllowance(allowance, plans, set("mAAPL", 5, 4));
  plans = [plan("mAAPL", 5)];
  assert.equal(allowance, usd(20));
  // Replace with the same plan: still 20, not 60.
  allowance = nextRouterAllowance(allowance, plans, set("mAAPL", 5, 4));
  assert.equal(allowance, usd(20));
});

test("a wallet already stacked to 60 is lowered to 20 on the next replace, and to 0 on cancel", () => {
  const plans = [plan("mAAPL", 5)];
  assert.equal(nextRouterAllowance(usd(60), plans, set("mAAPL", 5, 4)), usd(20));
  assert.equal(nextRouterAllowance(usd(60), plans, { kind: "cancel", key: "mAAPL" }), 0n);
});

test("a cancel with no plan left drops a leftover approval", () => {
  assert.equal(nextRouterAllowance(usd(60), [], { kind: "cancel", key: "mAAPL" }), 0n);
});

test("replace with a smaller plan lowers, a larger plan raises, both exactly", () => {
  const plans = [plan("mAAPL", 5)];
  assert.equal(nextRouterAllowance(usd(20), plans, set("mAAPL", 2, 4)), usd(8));
  assert.equal(nextRouterAllowance(usd(20), plans, set("mAAPL", 10, 12)), usd(120));
});

test("two plans on two assets share one approval: set, replace, cancel", () => {
  // AAPL 5 a week for 4 weeks.
  let allowance = nextRouterAllowance(0n, [], set("mAAPL", 5, 4));
  assert.equal(allowance, usd(20));
  // NVDA 10 a week for 4 weeks: both plans together need 20 + 40.
  allowance = nextRouterAllowance(allowance, [plan("mAAPL", 5)], set("mNVDA", 10, 4));
  const both = [plan("mAAPL", 5), plan("mNVDA", 10)];
  assert.equal(allowance, usd(60));
  assert.equal(buysLeft(allowance, both, "mAAPL"), 4n);
  assert.equal(buysLeft(allowance, both, "mNVDA"), 4n);
  assert.equal(weeksLeft(allowance, both), 4n);
  // Replacing AAPL with the same plan does not stack.
  assert.equal(nextRouterAllowance(allowance, both, set("mAAPL", 5, 4)), usd(60));
  // Cancel NVDA: AAPL keeps its 20.
  assert.equal(nextRouterAllowance(allowance, both, { kind: "cancel", key: "mNVDA" }), usd(20));
  // One round of buys later (60 - 15 = 45), cancel AAPL: NVDA keeps its 3 buys.
  assert.equal(nextRouterAllowance(usd(45), both, { kind: "cancel", key: "mAAPL" }), usd(30));
});

test("plans on different intervals share one end date", () => {
  const plans = [plan("mAAPL", 5, 7), plan("mNVDA", 10, 14)];
  const allowance = needFor(plans, 4);
  assert.equal(allowance, usd(5 * 4 + 10 * 2));
  assert.equal(buysLeft(allowance, plans, "mAAPL"), 4n);
  assert.equal(buysLeft(allowance, plans, "mNVDA"), 2n);
  assert.equal(nextRouterAllowance(allowance, plans, { kind: "cancel", key: "mNVDA" }), usd(20));
});

test("audit finding 3: 26 weeks with an every-4-weeks plan rounds up per plan, and the screen and cancel agree", () => {
  // 26 weeks: a weekly plan makes 26 buys, an every-4-weeks plan ceil(182/28) = 7 buys.
  const plans = [plan("mAAPL", 10, 7), plan("mNVDA", 10, 28)];
  const allowance = nextRouterAllowance(0n, [plan("mAAPL", 10, 7)], set("mNVDA", 10, 26, 28));
  assert.equal(allowance, usd(260 + 70));
  assert.equal(buysLeft(allowance, plans, "mNVDA"), 7n);
  assert.equal(buysLeft(allowance, plans, "mAAPL"), 26n);
  assert.equal(nextRouterAllowance(allowance, plans, { kind: "cancel", key: "mAAPL" }), usd(70));
  assert.equal(nextRouterAllowance(allowance, plans, { kind: "cancel", key: "mNVDA" }), usd(260));
});

test("a part-spent or odd allowance: the leftover above whole buys is shared, parts never exceed it", () => {
  const plans = [plan("mAAPL", 5, 7), plan("mNVDA", 10, 14)];
  for (const a of [usd(44), usd(17.5), 1n, usd(1000.01)]) {
    const keepA = nextRouterAllowance(a, plans, { kind: "cancel", key: "mNVDA" });
    const keepN = nextRouterAllowance(a, plans, { kind: "cancel", key: "mAAPL" });
    assert.ok(keepA + keepN <= a, `${a}: ${keepA} + ${keepN}`);
    assert.ok(a - (keepA + keepN) < 2n, "rounding loses at most a unit or so");
  }
});

test("a cancel never raises the approval and never goes below zero", () => {
  const plans = [plan("a", 3, 7), plan("b", 7, 14), plan("c", 11, 28)];
  for (const a of [0n, 1n, usd(1), usd(17.33), usd(999.99), 10n ** 15n]) {
    for (const p of plans) {
      const next = nextRouterAllowance(a, plans, { kind: "cancel", key: p.key });
      assert.ok(next <= a && next >= 0n, `cancel ${p.key} from ${a} gave ${next}`);
    }
  }
});

test("saving a plan gives every plan the chosen length, capped at one year", () => {
  const plans = [plan("mAAPL", 5)];
  assert.equal(nextRouterAllowance(0n, plans, set("mNVDA", 10, 12)), usd(5 * 12 + 10 * 12));
  assert.equal(nextRouterAllowance(0n, [], set("mNVDA", 1, 520)), usd(MAX_PLAN_WEEKS));
  assert.throws(() => nextRouterAllowance(0n, [], set("mNVDA", 1, 0)));
  assert.equal(nextRouterAllowance(usd(3), plans, { kind: "renew", weeks: 4 }), usd(20));
});

test("several plans at once (a theme split) replace their own old plans and keep one shared end date", () => {
  const plans = [plan("mAAPL", 5), plan("mNVDA", 10)];
  const theme = { kind: "setMany" as const, plans: [plan("mNVDA", 2), plan("mMETA", 3)], weeks: 12 };
  // AAPL stays (5), NVDA is replaced by 2, META is new (3): 10 a week for 12 weeks.
  assert.equal(nextRouterAllowance(usd(500), plans, theme), usd(120));
  // Saving the same split again does not stack.
  assert.equal(nextRouterAllowance(usd(120), [plan("mAAPL", 5), plan("mNVDA", 2), plan("mMETA", 3)], theme), usd(120));
});

test("an old unlimited approval is replaced by a finite one on every change", () => {
  const plans = [plan("mAAPL", 5), plan("mNVDA", 10)];
  assert.ok(isUnlimited(MAX));
  assert.equal(nextRouterAllowance(MAX, plans, set("mAAPL", 5, 4)), usd(60));
  assert.equal(nextRouterAllowance(MAX, plans, { kind: "renew", weeks: 12 }), usd(180));
  assert.equal(nextRouterAllowance(MAX, plans, { kind: "cancel", key: "mAAPL" }), usd(10 * LEGACY_REMAINING_WEEKS));
  assert.equal(nextRouterAllowance(MAX, [plan("mAAPL", 5)], { kind: "cancel", key: "mAAPL" }), 0n);
  assert.equal(buysLeft(MAX, plans, "mAAPL"), undefined);
});

test("a one-time buy: exact amount with no plan, on top of the plans' budget with plans", () => {
  // Leftover approval with no plan is replaced by exactly the buy, which spends it.
  assert.equal(nextRouterAllowance(usd(60), [], { kind: "buyOnce", usdc: usd(7) }), usd(7));
  assert.equal(nextRouterAllowance(usd(20), [plan("mAAPL", 5)], { kind: "buyOnce", usdc: usd(7) }), usd(27));
  assert.equal(nextRouterAllowance(MAX, [plan("mAAPL", 5)], { kind: "buyOnce", usdc: usd(7) }), MAX);
});

test("approval order errs low: a lower approval goes first, a higher one last, none when equal", () => {
  const approve = (n: bigint) => `approve ${n}`;
  assert.deepEqual(ordered(60n, 20n, approve, ["setPlan"]), ["approve 20", "setPlan"]);
  assert.deepEqual(ordered(0n, 20n, approve, ["setPlan"]), ["setPlan", "approve 20"]);
  assert.deepEqual(ordered(20n, 20n, approve, ["setPlan"]), ["setPlan"]);
});
