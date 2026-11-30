import { test } from "node:test";
import assert from "node:assert/strict";
import { feeUnknown, markSent, markStatus, newPayday, setFee } from "./payday.ts";
import { carriedTotal, carry, feeDue, feeToCarry, payrollFee, privatePaid, privatePartDone } from "./payrollFee.ts";

const BOSS = "0x00000000000000000000000000000000000B0551";
const A = "0x000000000000000000000000000000000000000A";
const B = "0x000000000000000000000000000000000000000B";
const C = "0x000000000000000000000000000000000000000C";
const U = 1_000_000n;

test("payrollFee: 0.1%, rounded up to a whole cent (Fairblock moves cents)", () => {
  assert.equal(payrollFee(1_000n * U), 1n * U, "1,000 USDC paid privately: 1 USDC");
  assert.equal(payrollFee(3n * U), 10_000n, "3 USDC: rounded up to 0.01");
  assert.equal(payrollFee(12_345_670_000n), 12_350_000n, "12,345.67 USDC: 12.35");
  assert.equal(payrollFee(10_000_000n), 10_000n, "10 USDC: exactly 0.01");
  assert.equal(payrollFee(0n), 0n);
  assert.equal(payrollFee(-5n), 0n);
});

test("only confirmed private payments count: normal and failed pay no fee", () => {
  let p = newPayday(BOSS, 1);
  p = markStatus(markSent(p, { wallet: A }, 1_000n * U, "private", "0xa"), A, "confirmed");
  p = markStatus(markSent(p, { wallet: B }, 5_000n * U, "normal", "0xb"), B, "confirmed");
  p = markStatus(markSent(p, { wallet: C }, 2_000n * U, "private", "0xc"), C, "failed");
  assert.equal(privatePaid(p), 1_000n * U);
  assert.equal(feeDue(p, [A, C]), 0n, "not due while a private payment is unfinished");
  p = markStatus(markSent(p, { wallet: C }, 2_000n * U, "private", "0xd"), C, "confirmed");
  assert.equal(feeDue(p, [A, C]), 3n * U, "due once every private payment is confirmed: 0.1% of 3,000");
});

test("a payday with no private pay owes nothing", () => {
  let p = newPayday(BOSS, 1);
  p = markStatus(markSent(p, { wallet: B }, 5_000n * U, "normal", "0xb"), B, "confirmed");
  assert.equal(feeDue(p, []), 0n);
});

test("the fee is charged once per payday: sent or confirmed means nothing more is due; failed or unpaid is due again", () => {
  let p = newPayday(BOSS, 1);
  p = markStatus(markSent(p, { wallet: A }, 1_000n * U, "private", "0xa"), A, "confirmed");
  for (const status of ["sent", "confirmed"] as const) assert.equal(feeDue(setFee(p, { amount: "1000000", carried: [], status, txs: ["0xf"] }), [A]), 0n, status);
  for (const status of ["failed", "unpaid"] as const) assert.equal(feeDue(setFee(p, { amount: "1000000", carried: [], status, txs: [] }), [A]), 1n * U, status);
});

test("unpaid fees are carried once per payday and collected together", () => {
  let list = carry([], 1, 10_000n);
  list = carry(list, 1, 10_000n);
  list = carry(list, 2, 2n * U);
  list = carry(list, 3, 0n);
  assert.deepEqual(list.map((f) => f.paydayId), [1, 2]);
  assert.equal(carriedTotal(list), 2_010_000n);
});

test("the fee waits until EVERY expected private person is paid, not just the ones recorded so far", () => {
  let p = newPayday(BOSS, 1);
  p = markStatus(markSent(p, { wallet: A }, 1_000n * U, "private", "0xa"), A, "confirmed");
  // C was meant to be paid privately but the payment was never sent (rejected or timed out).
  assert.equal(privatePartDone(p, [A, C]), false);
  assert.equal(feeDue(p, [A, C]), 0n, "no fee before C's salary");
  p = markStatus(markSent(p, { wallet: C }, 2_000n * U, "private", "0xc"), C, "confirmed");
  assert.equal(feeDue(p, [A, C]), 3n * U, "then one fee on both salaries");
});

test("closing a payday carries 0.1% of what it did pay privately, even if someone was never paid", () => {
  let p = newPayday(BOSS, 1);
  p = markStatus(markSent(p, { wallet: A }, 1_000n * U, "private", "0xa"), A, "confirmed");
  p = markStatus(markSent(p, { wallet: C }, 2_000n * U, "private", "0xc"), C, "failed");
  assert.equal(feeToCarry(p), 1n * U);
  assert.equal(feeToCarry(setFee(p, { amount: "1", carried: [], status: "confirmed", txs: ["0xf"] })), 0n, "never carried once paid");
  assert.equal(feeToCarry(setFee(p, { amount: "1", carried: [], status: "sent", txs: ["0xf"] })), 0n, "or while sent");
});

test("rounding is a ceiling at the unit and at the cent", () => {
  assert.equal(payrollFee(10_000_001n), 20_000n, "10.000001 USDC: 0.0100001 rounds up to 0.02");
});

test("a private payment that is only sent does not count as paid", () => {
  let p = newPayday(BOSS, 1);
  p = markSent(p, { wallet: A }, 1_000n * U, "private", "0xa");
  assert.equal(privatePaid(p), 0n);
});

test("feeUnknown: only a sent fee transfer is unknown", () => {
  const p = newPayday(BOSS, 1);
  assert.equal(feeUnknown(setFee(p, { amount: "1", carried: [], status: "sent", txs: ["0x1"] })), true);
  assert.equal(feeUnknown(setFee(p, { amount: "1", carried: [], status: "confirmed", txs: ["0x1"] })), false);
  assert.equal(feeUnknown(p), false);
});
