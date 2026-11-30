import { test } from "node:test";
import assert from "node:assert/strict";
import { alreadyPaid, decideMode, markSent, markStatus, newPayday, paydayComplete, unknownPayments, type Member } from "./payday.ts";

const BOSS = "0x00000000000000000000000000000000000B0551";
const A = "0x000000000000000000000000000000000000000A";
const B = "0x000000000000000000000000000000000000000B";
const C = "0x000000000000000000000000000000000000000C";
const team: Member[] = [A, B, C].map((w, i) => ({ wallet: w, name: `P${i}`, salary: "1" }));

test("pay all after a partial failure never pays anyone twice", () => {
  let p = newPayday(BOSS, 1);
  p = markSent(p, { wallet: A }, 1_000_000n, "normal", "0xa");
  p = markSent(p, { wallet: B }, 1_000_000n, "normal", "0xa");
  p = markStatus(markStatus(p, A, "confirmed"), B, "confirmed");
  p = markSent(p, { wallet: C }, 1_000_000n, "private", "0xc");
  p = markStatus(p, C, "failed");
  const second = team.filter((m) => !alreadyPaid(p, m.wallet)).map((m) => m.wallet);
  assert.deepEqual(second, [C], "only the failed payment is paid on the second click");
  assert.equal(paydayComplete(p, team), false);
});

test("a sent payment with an unknown outcome blocks, and is never paid again", () => {
  let p = newPayday(BOSS, 1);
  p = markSent(p, { wallet: A }, 1n, "private", "0x1");
  assert.equal(unknownPayments(p).length, 1);
  assert.equal(alreadyPaid(p, A), true);
  p = markStatus(p, A, "confirmed");
  assert.equal(unknownPayments(p).length, 0);
});

test("the payday is complete only when everyone is confirmed; wallet case does not matter", () => {
  let p = newPayday(BOSS, 1);
  for (const m of team) p = markStatus(markSent(p, { wallet: m.wallet.toUpperCase().replace("0X", "0x") }, 1n, "normal", "0x2"), m.wallet, "confirmed");
  assert.equal(paydayComplete(p, team), true);
});

test("a retry after a failure keeps the earlier hashes and adds the new one", () => {
  let p = newPayday(BOSS, 1);
  p = markStatus(markSent(p, { wallet: A }, 1n, "private", "0x1"), A, "failed");
  p = markSent(p, { wallet: A }, 1n, "private", "0x2");
  assert.deepEqual(p.items[A.toLowerCase()]!.txs, ["0x1", "0x2"]);
});

test("decideMode: a private-ready person is never moved to normal pay by a status or a failed read", () => {
  const base = { untickedByEmployer: false };
  assert.deepEqual(decideMode("Ana", { ...base, ready: true, employerStatus: "on" }), { mode: "private" });
  assert.ok("blocked" in decideMode("Ana", { ...base, ready: true, employerStatus: "processing" }), "Fairblock processing: blocked, not normal");
  assert.ok("blocked" in decideMode("Ana", { ...base, ready: true, employerStatus: "confirming" }));
  assert.ok("blocked" in decideMode("Ana", { ...base, ready: true, employerStatus: "off" }));
  assert.ok("blocked" in decideMode("Ana", { ...base, ready: undefined, employerStatus: "on" }), "readiness read failed: blocked, not normal");
  assert.ok("blocked" in decideMode("Ana", { ...base, ready: true, employerStatus: undefined }));
  assert.deepEqual(decideMode("Ana", { ...base, ready: false, employerStatus: "on" }), { mode: "normal" }, "not set up: normal pay");
  assert.deepEqual(decideMode("Ana", { untickedByEmployer: true, ready: true, employerStatus: "on" }), { mode: "normal" }, "explicit untick");
});

test("decideMode: a recorded private payment stays private on retry, even if unticked or not ready now", () => {
  const recorded = { wallet: A, amount: "1", mode: "private" as const, status: "failed" as const, txs: ["0x1"] };
  assert.deepEqual(decideMode("Ana", { untickedByEmployer: true, ready: false, employerStatus: "on", recorded }), { mode: "private" });
  assert.ok("blocked" in decideMode("Ana", { untickedByEmployer: true, ready: true, employerStatus: "processing", recorded }));
  const normal = { ...recorded, mode: "normal" as const };
  assert.deepEqual(decideMode("Ana", { untickedByEmployer: false, ready: true, employerStatus: "on", recorded: normal }), { mode: "normal" });
});
