import { test } from "node:test";
import assert from "node:assert/strict";
import { cronAuthorized, keeperAuthorized, giftDecision, planDecision, refundExpiredGifts, scheduleDecision } from "./keeper.ts";

const plan = { usdcPerBuy: 10_000_000n, nextBuyAt: 1000, allowance: 30_000_000n, walletUsdc: 50_000_000n };

test("a due plan with approval and USDC runs", () => {
  assert.equal(planDecision(plan, 1000), "run");
});

test("a plan is left alone before it is due", () => {
  assert.equal(planDecision(plan, 999), "not-due");
});

test("a cancelled plan is dropped", () => {
  assert.equal(planDecision({ ...plan, usdcPerBuy: 0n }, 2000), "cancelled");
});

test("a plan whose approved buys are used up is finished (its 'how long' ran out)", () => {
  assert.equal(planDecision({ ...plan, allowance: 9_999_999n }, 2000), "finished");
});

test("a plan is skipped when the wallet lacks the USDC", () => {
  assert.equal(planDecision({ ...plan, walletUsdc: 1n }, 2000), "no-usdc");
});

const schedule = { active: true, nextPayAt: 500, total: 100n, employerBalance: 100n };

test("a due, funded schedule runs", () => {
  assert.equal(scheduleDecision(schedule, 500), "run");
});

test("paused, early or underfunded schedules do not run", () => {
  assert.equal(scheduleDecision({ ...schedule, active: false }, 600), "paused");
  assert.equal(scheduleDecision(schedule, 499), "not-due");
  assert.equal(scheduleDecision({ ...schedule, employerBalance: 99n }, 600), "underfunded");
});

test("cron calls need the exact secret, and a short or missing secret never authorizes", () => {
  const secret = "a-long-enough-secret-123";
  assert.equal(cronAuthorized(`Bearer ${secret}`, secret), true);
  assert.equal(cronAuthorized(`Bearer ${secret}x`, secret), false);
  assert.equal(cronAuthorized(null, secret), false);
  assert.equal(cronAuthorized("Bearer short", "short"), false);
  assert.equal(cronAuthorized("Bearer ", undefined), false);
});

test("a pending gift box is refunded only at or after its expiry", () => {
  assert.equal(giftDecision({ status: 1, expiresAt: 1000 }, 999), "not-expired");
  assert.equal(giftDecision({ status: 1, expiresAt: 1000 }, 1000), "refund");
  for (const status of [0, 2, 3, 4, 5]) assert.equal(giftDecision({ status, expiresAt: 1 }, 2000), "not-pending");
});

test("the gift step reads every box in chunks and refunds only expired pending ones", async () => {
  // 250 boxes: every 10th is pending and expired, every 7th pending and not yet expired, the rest closed.
  const boxes = new Map<bigint, { status: number; expiresAt: number }>();
  for (let id = 1n; id <= 250n; id++) {
    const n = Number(id);
    boxes.set(id, n % 10 === 0 ? { status: 1, expiresAt: 500 } : n % 7 === 0 ? { status: 1, expiresAt: 5000 } : { status: 2, expiresAt: 500 });
  }
  const reads: number[] = [];
  const refunded: bigint[] = [];
  const skipped: string[] = [];
  const tried = await refundExpiredGifts(
    {
      nextId: async () => 251n,
      giftsOf: async (ids) => {
        reads.push(ids.length);
        return ids.map((id) => boxes.get(id)!);
      },
      refund: async (id) => {
        refunded.push(id);
      },
      skip: (why) => skipped.push(why),
    },
    1000,
  );
  assert.deepEqual(reads, [100, 100, 50]);
  assert.equal(refunded.length, 25);
  assert.ok(refunded.every((id) => id % 10n === 0n));
  assert.deepEqual(tried, refunded);
  assert.equal(skipped.filter((s) => s === "gift-not-expired").length, 32, "pending but not expired: multiples of 7 that are not multiples of 10");
});

test("the gift step does nothing when no box was ever made", async () => {
  let reads = 0;
  const tried = await refundExpiredGifts({ nextId: async () => 1n, giftsOf: async () => (reads++, []), refund: async () => {}, skip: () => {} }, 1000);
  assert.deepEqual(tried, []);
  assert.equal(reads, 0);
});

test("limit orders: fills live orders, latches a take profit before its parts, stops at a failed latch", async () => {
  const { runDueOrders } = await import("./keeper.ts");
  const base = { owner: "0x1", expiresAt: 0, asset: "0x2", amountIn: 1n, minOut: 1n, limitPrice: 1n, startValue: 0n, targetValue: 0n, soldMask: 0n } as const;
  const legs = [{ asset: "0x2", amount: 1n, minUsdcOut: 1n }, { asset: "0x3", amount: 1n, minUsdcOut: 1n }] as never;
  const orders = {
    "4": { ...base, id: 4n, kind: 2, state: 1, legs: [] }, // open limit sell
    "3": { ...base, id: 3n, kind: 3, state: 1, legs }, // open take profit, target not reached
    "2": { ...base, id: 2n, kind: 3, state: 2, legs, soldMask: 1n }, // reached, part 0 sold
    "1": { ...base, id: 1n, kind: 1, state: 4, legs: [] }, // cancelled
  } as never as Record<string, import("../orders.ts").Order>;
  const tried: string[] = [];
  const skipped: string[] = [];
  const sent = await runDueOrders({
    nextId: async () => 5n,
    statesOf: async (ids) => ids.map((id) => orders[String(id)].state),
    start: 0,
    ordersOf: async (ids) => ids.map((id) => orders[String(id)]),
    attempt: async (s) => {
      tried.push(`${s.fn}:${s.args.join(",")}`);
      return s.fn === "latch" ? "not-due" : "sent"; // the latch simulation fails: target not reached
    },
    skip: (w) => skipped.push(w),
  });
  // every id is scanned; the cancelled one (1) is dropped by its state, the live ones are tried oldest first
  assert.deepEqual(tried, ["fillLeg:2,1", "latch:3", "fill:4"]);
  assert.equal(sent, 2);
  assert.deepEqual(skipped, ["order-not-live", "order-latch-not-due"]);
});

test("limit orders: a stop (time or budget) ends the step at once, a failed send is not counted", async () => {
  const { runDueOrders } = await import("./keeper.ts");
  const o = (id: bigint) => ({ id, owner: "0x1", kind: 2, state: 1, expiresAt: 0, asset: "0x2", amountIn: 1n, minOut: 1n, limitPrice: 1n, startValue: 0n, targetValue: 0n, legs: [], soldMask: 0n }) as never;
  const tried: bigint[] = [];
  const skipped: string[] = [];
  const results = ["failed", "sent", "stop", "sent"] as const;
  const sent = await runDueOrders({
    nextId: async () => 5n,
    statesOf: async (ids) => ids.map(() => 1),
    start: 0,
    ordersOf: async (ids) => ids.map(o),
    attempt: async (s) => {
      tried.push(s.args[0]);
      return results[tried.length - 1];
    },
    skip: (w) => skipped.push(w),
  });
  assert.deepEqual(tried, [1n, 2n, 3n]);
  assert.equal(sent, 1);
  assert.deepEqual(skipped, ["order-fill-failed", "order-run-limit"]);
});

test("limit orders: every id is scanned, only live ones are read in full, and the start rotates (spam cannot hide old orders)", async () => {
  const { runDueOrders, rotate } = await import("./keeper.ts");
  assert.deepEqual(rotate([1, 2, 3, 4], 1), [2, 3, 4, 1]);
  assert.deepEqual(rotate([1, 2, 3, 4], 9), [2, 3, 4, 1]);
  assert.deepEqual(rotate([1, 2, 3], -1), [3, 1, 2]);
  assert.deepEqual(rotate([], 5), []);
  // 2,500 orders: id 7 is the only real open order, ids 8..2500 are spam that is filled or cancelled except 2400
  const read: bigint[] = [];
  const tried: bigint[] = [];
  const mk = (id: bigint) => ({ id, owner: "0x1", kind: 2, state: 1, expiresAt: 0, asset: "0x2", amountIn: 1n, minOut: 1n, limitPrice: 1n, startValue: 0n, targetValue: 0n, legs: [], soldMask: 0n }) as never;
  await runDueOrders({
    nextId: async () => 2501n,
    statesOf: async (ids) => ids.map((id) => (id === 7n || id === 2400n ? 1 : 4)),
    ordersOf: async (ids) => (read.push(...ids), ids.map(mk)),
    attempt: async (s) => (tried.push(s.args[0]), "not-due"),
    skip: () => {},
    start: 1,
  });
  assert.deepEqual(read, [2400n, 7n], "only live orders are read in full, rotated by one");
  assert.deepEqual(tried, [2400n, 7n], "the oldest real order is still tried");
});

test("the trigger bot accepts Vercel's secret or its own, and neither is accepted when it is not set", () => {
  const env = { CRON_SECRET: "a".repeat(20), KEEPER_SECRET: "b".repeat(20) };
  assert.equal(keeperAuthorized(`Bearer ${env.CRON_SECRET}`, env), true);
  assert.equal(keeperAuthorized(`Bearer ${env.KEEPER_SECRET}`, env), true);
  assert.equal(keeperAuthorized(`Bearer ${"c".repeat(20)}`, env), false);
  assert.equal(keeperAuthorized(`Bearer ${env.KEEPER_SECRET}`, { CRON_SECRET: env.CRON_SECRET }), false);
  assert.equal(keeperAuthorized("Bearer undefined", {}), false);
  assert.equal(keeperAuthorized(null, env), false);
});

test("only the trigger bot reads KEEPER_SECRET, and the GitHub workflow never holds CRON_SECRET", async () => {
  const fs = await import("node:fs");
  const read = (p: string) => fs.readFileSync(new URL(p, import.meta.url), "utf8");
  for (const p of ["../../app/api/research/run/route.ts", "../../app/api/research/weekly/run/route.ts", "../../app/api/research/scores/run/route.ts"]) assert.doesNotMatch(read(p), /KEEPER_SECRET|keeperAuthorized/);
  assert.match(read("../../app/api/keeper/route.ts"), /keeperAuthorized\(/);
  assert.doesNotMatch(read("../../../.github/workflows/keeper.yml"), /CRON_SECRET/);
});
