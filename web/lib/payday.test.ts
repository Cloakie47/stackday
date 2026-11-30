import { test } from "node:test";
import assert from "node:assert/strict";
import { alreadyPaid, clearAsked, decideMode, feeOutcome, newAttemptId, feeUnknown, hashUnknown, markOutcome, resolveAsked, resolveFeeAsked, setFee, isCall, isWalletRejection, itemOf, markAsking, loadOrStartPayday, loadPayday, markSent, markStatus, newPayday, paydayComplete, savePayday, storageWorks, unknownPayments, type Member } from "./payday.ts";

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

test("paydayComplete: never while any payment is unknown, even for someone removed from the team", () => {
  let p = newPayday(BOSS, 1);
  p = markStatus(markSent(p, { wallet: A }, 1n, "normal", "0x1"), A, "confirmed");
  p = markSent(p, { wallet: B }, 1n, "normal", "0x2");
  const onlyA = [team[0]!];
  assert.equal(paydayComplete(p, onlyA), false, "B removed from the team but still unknown");
  p = markStatus(p, B, "confirmed");
  assert.equal(paydayComplete(p, onlyA), true);
  assert.equal(paydayComplete(p, []), false, "an empty team is never a finished payday");
});

test("isCall: only the payment call counts, never a setup transaction sent first", () => {
  assert.equal(isCall("0xABCDEF12deadbeef", "0xabcdef12"), true);
  assert.equal(isCall("0x095ea7b3000000", "0xabcdef12"), false, "an approve is not the payment");
  assert.equal(isCall(undefined, "0xabcdef12"), false);
});

/** A fake browser storage for the storage helpers. */
function fakeStorage(opts: { broken?: boolean } = {}) {
  const m = new Map<string, string>();
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (k: string) => (opts.broken ? (() => { throw new Error("blocked"); })() : m.get(k) ?? null),
      setItem: (k: string, v: string) => {
        if (opts.broken) throw new Error("blocked");
        m.set(k, v);
      },
      removeItem: (k: string) => void m.delete(k),
    },
  };
  return m;
}

test("storage: a payday survives a reload; a broken or malformed copy is refused", () => {
  const m = fakeStorage();
  assert.equal(storageWorks(), true);
  const p = markSent(newPayday(BOSS, 7), { wallet: A }, 5n, "private", "0x9");
  assert.equal(savePayday(p, BOSS), true);
  assert.deepEqual(loadPayday(BOSS), JSON.parse(JSON.stringify(p)), "same payday after a reload");
  m.set(`stackday-payday-${BOSS.toLowerCase()}`, JSON.stringify({ id: "x", items: {} }));
  assert.equal(loadPayday(BOSS), null, "wrong shape is ignored");
  m.set(`stackday-payday-${BOSS.toLowerCase()}`, "{not json");
  assert.equal(loadPayday(BOSS), null);
  fakeStorage({ broken: true });
  assert.equal(storageWorks(), false);
  assert.equal(savePayday(p, BOSS), false, "the caller learns the save failed and stops paying");
  delete (globalThis as { window?: unknown }).window;
});

test("paydayComplete: a team member with no payment in the payday means it is not finished", () => {
  let p = newPayday(BOSS, 1);
  p = markStatus(markSent(p, { wallet: A }, 1n, "normal", "0x1"), A, "confirmed");
  assert.equal(paydayComplete(p, team), false, "B and C have no payment yet");
});

test("isCall: the selector must be at the start of the data", () => {
  assert.equal(isCall("0x00000000abcdef12", "0xabcdef12"), false);
});

test("loadOrStartPayday: continues the saved payday, starts one only when none is saved", () => {
  fakeStorage();
  const p = markSent(newPayday(BOSS, 42), { wallet: A }, 1n, "normal", "0x1");
  savePayday(p, BOSS);
  assert.equal(loadOrStartPayday(BOSS).id, 42, "a saved payday continues");
  savePayday(null, BOSS);
  const fresh = loadOrStartPayday(BOSS);
  assert.deepEqual(fresh.items, {});
  assert.ok(fresh.id > 42);
  delete (globalThis as { window?: unknown }).window;
});

test("a wallet that sends but returns no hash can never cause a second payment", () => {
  let p = newPayday(BOSS, 1);
  p = markAsking(p, { wallet: A }, 1n, "normal");
  assert.equal(alreadyPaid(p, A), true, "asked: not paid again");
  assert.equal(unknownPayments(p).length, 1, "blocks Pay all");
  assert.equal(hashUnknown(p.items[A.toLowerCase()]!), true);
  p = markSent(p, { wallet: A }, 1n, "normal", "0x1");
  assert.equal(hashUnknown(p.items[A.toLowerCase()]!), false, "the hash arrives");
});

test("a clear refusal in the wallet removes the entry; a retry of a failed payment goes back to failed", () => {
  let p = markAsking(newPayday(BOSS, 1), { wallet: A }, 1n, "private");
  p = clearAsked(p, A);
  assert.equal(itemOf(p, A), undefined, "first attempt refused: nothing recorded");
  let q = markStatus(markSent(newPayday(BOSS, 1), { wallet: A }, 1n, "private", "0x1"), A, "failed");
  q = markAsking(q, { wallet: A }, 1n, "private");
  q = clearAsked(q, A);
  assert.equal(itemOf(q, A)?.status, "failed");
  const confirmed = markStatus(markSent(newPayday(BOSS, 1), { wallet: A }, 1n, "normal", "0x1"), A, "confirmed");
  assert.equal(clearAsked(confirmed, A), confirmed, "never touches a confirmed payment");
});

test("isWalletRejection: only a clear refusal counts", () => {
  assert.equal(isWalletRejection({ code: 4001, message: "x" }), true);
  assert.equal(isWalletRejection({ code: "ACTION_REJECTED" }), true);
  assert.equal(isWalletRejection(new Error("User rejected the request.")), true);
  assert.equal(isWalletRejection({ cause: { code: 4001 } }), true);
  assert.equal(isWalletRejection(new Error("HTTP request failed")), false);
  assert.equal(isWalletRejection(new Error("transaction underpriced")), false);
  assert.equal(isWalletRejection(undefined), false);
});

test("Justin's repro: a retry of a failed payment that returns no hash stays unknown, so it is never paid twice", () => {
  let p = markStatus(markSent(newPayday(BOSS, 1), { wallet: A }, 1n, "normal", "0x1"), A, "failed");
  p = markAsking(p, { wallet: A }, 1n, "normal");
  const it = p.items[A.toLowerCase()]!;
  assert.equal(hashUnknown(it), true, "the old reverted hash 0x1 does not count for this attempt");
  assert.equal(alreadyPaid(p, A), true);
  assert.equal(unknownPayments(p).length, 1, "Pay all stays blocked");
  // "Check now" only looks up attempts that have their own hash, so nothing marks it failed again.
  const checkable = unknownPayments(p).filter((i) => !hashUnknown(i));
  assert.equal(checkable.length, 0);
  // When the new hash arrives, the attempt is known again and can be looked up.
  p = markSent(p, { wallet: A }, 1n, "normal", "0x2");
  assert.equal(hashUnknown(p.items[A.toLowerCase()]!), false);
  assert.deepEqual(p.items[A.toLowerCase()]!.txs, ["0x1", "0x2"]);
});

test("clearAsked only undoes an attempt that is still asking", () => {
  const sentWithHash = markSent(newPayday(BOSS, 1), { wallet: A }, 1n, "normal", "0x1");
  assert.equal(clearAsked(sentWithHash, A), sentWithHash, "a sent payment with its hash is never cleared");
});

test("a fee transfer asked with no hash blocks a second fee", () => {
  const p = setFee(newPayday(BOSS, 1), { amount: "10000", carried: [], status: "sent", txs: ["0xold"], asking: true });
  assert.equal(feeUnknown(p), true);
});

test("two tabs: a late result for the OLD attempt never fails the new one (no double pay)", () => {
  // A was sent as 0x1, which reverted; tab A retried and the wallet returned no hash.
  let p = markStatus(markSent(newPayday(BOSS, 1), { wallet: A }, 1n, "private", "0x1"), A, "failed");
  p = markAsking(p, { wallet: A }, 1n, "private");
  // Tab B's slow Check now on 0x1 comes back "reverted":
  const late = markOutcome(p, A, "0x1", "failed");
  assert.equal(late, p, "ignored: the stored entry is a newer attempt");
  assert.equal(alreadyPaid(late, A), true);
  // A stale "Mark as not paid" for 0x1 is ignored too.
  assert.equal(markOutcome(p, A, "0x1", "failed"), p);
});

test("markOutcome settles only the attempt whose hash it looked up", () => {
  let p = markSent(newPayday(BOSS, 1), { wallet: A }, 1n, "normal", "0x1");
  p = markSent(p, { wallet: A }, 1n, "normal", "0x2"); // a speed-up
  assert.equal(markOutcome(p, A, "0x1", "failed"), p, "the replaced hash does not decide");
  assert.equal(markOutcome(p, A, "0x2", "confirmed").items[A.toLowerCase()]!.status, "confirmed");
});

test("resolveAsked: the employer's answer applies only to the same hashless attempt", () => {
  let p = markStatus(markSent(newPayday(BOSS, 1), { wallet: A }, 1n, "private", "0x1"), A, "failed");
  p = markAsking(p, { wallet: A }, 1n, "private");
  const n = p.items[A.toLowerCase()]!.attempt;
  assert.equal(resolveAsked(p, A, n, true).items[A.toLowerCase()]!.status, "confirmed", "it went through: paid");
  assert.equal(resolveAsked(p, A, n, false).items[A.toLowerCase()]!.status, "failed", "not paid: can be paid again");
  assert.equal(resolveAsked(p, A, "some-other-attempt", false), p, "a click about a different attempt is ignored");
  const withHash = markSent(p, { wallet: A }, 1n, "private", "0x2");
  assert.equal(resolveAsked(withHash, A, n, false), withHash, "once the hash is known, the hashless answer no longer applies");
});

test("fee: a late result for an older fee hash never settles a newer asking fee", () => {
  const p = setFee(newPayday(BOSS, 1), { amount: "10000", carried: [], status: "sent", txs: ["0xold"], asking: true, attempt: "fee-2" });
  assert.equal(feeOutcome(p, "0xold", "failed"), p);
  assert.equal(resolveFeeAsked(p, "fee-2", false).fee!.status, "failed");
  assert.equal(resolveFeeAsked(p, "fee-2", true).fee!.status, "confirmed");
  assert.equal(resolveFeeAsked(p, "fee-1", false), p, "a click about the previous fee attempt is ignored");
  const hashed = setFee(newPayday(BOSS, 1), { amount: "10000", carried: [], status: "sent", txs: ["0xnew"], asking: false, attempt: "fee-2" });
  assert.equal(resolveFeeAsked(hashed, "fee-2", false), hashed, "once its hash arrived, the hashless answer no longer applies");
  const known = setFee(newPayday(BOSS, 1), { amount: "10000", carried: [], status: "sent", txs: ["0xf"] });
  assert.equal(feeOutcome(known, "0xf", "confirmed").fee!.status, "confirmed");
  assert.equal(feeOutcome(known, "0xother", "failed"), known);
});

test("a stale 'not paid' can never overturn a payment the employer recorded as paid", () => {
  let p = markStatus(markSent(newPayday(BOSS, 1), { wallet: A }, 1n, "private", "0x1"), A, "failed");
  p = markAsking(p, { wallet: A }, 1n, "private");
  p = resolveAsked(p, A, p.items[A.toLowerCase()]!.attempt, true); // "It went through"
  assert.equal(markOutcome(p, A, "0x1", "failed"), p, "confirmed stays confirmed");
  assert.equal(alreadyPaid(p, A), true);
  const fee = setFee(newPayday(BOSS, 1), { amount: "1", carried: [], status: "confirmed", txs: ["0xf"] });
  assert.equal(feeOutcome(fee, "0xf", "failed"), fee, "a confirmed fee stays confirmed");
});

test("two hashless attempts in a row are told apart by their number", () => {
  let p = markStatus(markSent(newPayday(BOSS, 1), { wallet: A }, 1n, "normal", "0x1"), A, "failed");
  p = markAsking(p, { wallet: A }, 1n, "normal"); // attempt 2, no hash
  const shownAttempt = p.items[A.toLowerCase()]!.attempt; // tab B shows this one
  p = resolveAsked(p, A, shownAttempt, false); // tab A: nothing was sent
  p = markAsking(p, { wallet: A }, 1n, "normal"); // attempt 3, again no hash, same txs
  const stale = resolveAsked(p, A, shownAttempt, false); // tab B's late click
  assert.equal(stale, p, "lands on nothing");
  assert.equal(alreadyPaid(stale, A), true);
});

test("attempt ids never repeat: not after a refused first attempt, not in a new payday", () => {
  let p = markAsking(newPayday(BOSS, 1), { wallet: A }, 1n, "private");
  const first = p.items[A.toLowerCase()]!.attempt; // tab B shows this one
  p = clearAsked(p, A); // refused in the wallet: the entry is removed
  p = markAsking(p, { wallet: A }, 1n, "private"); // a new attempt, no hash again
  assert.notEqual(p.items[A.toLowerCase()]!.attempt, first);
  assert.equal(resolveAsked(p, A, first, false), p, "tab B's late click lands on nothing");
  const next = markAsking(newPayday(BOSS, 2), { wallet: A }, 1n, "private");
  assert.equal(resolveAsked(next, A, first, false), next, "an old payday's dialog never touches the next payday");
  assert.notEqual(newAttemptId(), newAttemptId());
});

test("a hash arriving keeps the attempt id of that attempt", () => {
  let p = markAsking(newPayday(BOSS, 1), { wallet: A }, 1n, "normal");
  const id = p.items[A.toLowerCase()]!.attempt;
  p = markSent(p, { wallet: A }, 1n, "normal", "0x1");
  assert.equal(p.items[A.toLowerCase()]!.attempt, id);
});
