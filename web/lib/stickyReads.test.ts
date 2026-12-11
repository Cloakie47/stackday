import { test } from "node:test";
import assert from "node:assert/strict";
import { callKey, mergeRecent, type ReadRow, type StickyMemory } from "./stickyReads.ts";

const calls = [
  { address: "0xAA", functionName: "debtOf", args: ["0x01"] },
  { address: "0xBB", functionName: "maxDebt", args: ["0x01"] },
];
const ok = (result: unknown): ReadRow => ({ status: "success", result });
const bad: ReadRow = { status: "failure", error: new Error("rpc") };

test("a failed row reuses the same call's good answer from the last 30 seconds", () => {
  const m: StickyMemory = new Map();
  mergeRecent(m, calls, [ok(5n), ok(9n)], 1_000);
  const out = mergeRecent(m, calls, [bad, ok(10n)], 11_000)!;
  assert.deepEqual(out.map((r) => r.status), ["success", "success"]);
  assert.equal(out[0].result, 5n);
  assert.equal(out[1].result, 10n);
});

test("an answer older than the limit is not reused, so pages still say Could not load", () => {
  const m: StickyMemory = new Map();
  mergeRecent(m, calls, [ok(5n), ok(9n)], 1_000);
  const out = mergeRecent(m, calls, [bad, bad], 40_000)!;
  assert.deepEqual(out.map((r) => r.status), ["failure", "failure"]);
});

test("a row is never borrowed from a different call (other address, function or arguments)", () => {
  const m: StickyMemory = new Map();
  mergeRecent(m, calls, [ok(5n), ok(9n)], 1_000);
  const other = [{ address: "0xAA", functionName: "debtOf", args: ["0x02"] }, calls[1]];
  const out = mergeRecent(m, other, [bad, ok(9n)], 2_000)!;
  assert.equal(out[0].status, "failure");
  assert.notEqual(callKey(other[0]), callKey(calls[0]));
});

test("a read that never succeeded stays a failure (for example SipRouter on mainnet)", () => {
  const m: StickyMemory = new Map();
  const out = mergeRecent(m, calls, [bad, bad], 1_000)!;
  assert.deepEqual(out.map((r) => r.status), ["failure", "failure"]);
});

test("rows that do not line up with the calls are passed through untouched", () => {
  const m: StickyMemory = new Map();
  const rows = [ok(1n)];
  assert.equal(mergeRecent(m, calls, rows, 1_000), rows);
  assert.equal(mergeRecent(m, calls, undefined, 1_000), undefined);
});
