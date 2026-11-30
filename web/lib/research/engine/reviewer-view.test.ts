import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sessionCookie, sessionWallet } from "../../server/backend.ts";
import { defaultAssets, runDaily } from "./daily.ts";
import { isReviewer, reviewerList } from "./reviewers.ts";
import { reviewReply, slotHourUtc, weeklyProgress, WEEKLY_SLOTS, type ReviewBody, type WeeklyProgress } from "./reviewer-view.ts";
import { approveReply, gradeReply, historyReply, snapshotReply, weeklyReply } from "./snapshot.ts";
import { memoryStore, type RunRow, type StoredSection } from "./store.ts";
import { fakeModel, goodDaily, makeInput, makeMarket, runWeekFully, weeklyAnswers } from "./test-helpers.ts";
import { runWeekly } from "./weekly.ts";

const REVIEWER = "0x" + "a".repeat(40);
const OTHER = "0x" + "c".repeat(40);
const WEEK = "2026-11-23";
const SIX = ["mAAPL", "mNVDA", "mMETA", "mGOOGL", "mcbBTC", "mWETH"].map((assetId) => ({ assetId }));
const allowed = async () => ({ allowed: true as const, consumesCredit: false });

const section = (assetId: string, o: { failed?: boolean; attempts?: number; cause?: "budget" | "unfinished" | "error"; notes?: string[] } = {}): StoredSection => ({
  assetId,
  runId: "r",
  failed: o.failed ?? false,
  attempts: o.attempts ?? 1,
  costUsd: 0.1,
  // Only the fields the progress reads matter here.
  result: { section: {} as never, approved: !o.failed, sentBack: 0, removed: 0, notes: o.notes ?? [], ...(o.cause ? { cause: o.cause } : {}) },
});
const run = (startedAt: string, status: RunRow["status"] = "ok", detail: string | null = null): RunRow => ({ runId: `r-${startedAt}`, status, startedAt, detail });
const progress = (now: string, sections: StoredSection[] = [], runs: RunRow[] = [], reportRunId: string | null = null): WeeklyProgress =>
  weeklyProgress({ weekOf: WEEK, now: new Date(now), assets: SIX, sections, reportRunId, runs });

test("the progress slots match the Monday cron entries in web/vercel.json", () => {
  const crons = (JSON.parse(readFileSync(new URL("../../../vercel.json", import.meta.url), "utf8")) as { crons: { path: string; schedule: string }[] }).crons;
  const weekly = crons.filter((c) => c.path.startsWith("/api/research/weekly/run"));
  assert.equal(weekly.length, WEEKLY_SLOTS);
  for (const c of weekly) {
    const slot = Number(new URL(c.path, "http://x").searchParams.get("slot"));
    assert.equal(c.schedule, `0 ${slotHourUtc(slot)} * * 1`, c.path);
  }
  assert.equal(slotHourUtc(1), 12);
  assert.equal(slotHourUtc(WEEKLY_SLOTS), 21);
});

test("progress before the Monday run: first step at 12:00 UTC", () => {
  const p = progress("2026-11-23T09:15:00Z");
  assert.equal(p.state, "not-started");
  assert.deepEqual(p.next, { slot: 1, from: "2026-11-23T12:00:00.000Z", to: "2026-11-23T13:00:00.000Z", step: "asset" });
  assert.equal(p.done, 0);
  assert.equal(p.total, 6);
  assert.deepEqual(p.waiting, SIX.map((a) => a.assetId));
  // The week before also counts as not started.
  assert.equal(progress("2026-11-20T09:00:00Z").state, "not-started");
});

test("progress mid-run: assets done, failures with retry, and the next hour", () => {
  const sections = [section("mAAPL"), section("mNVDA"), section("mMETA"), section("mGOOGL", { failed: true, attempts: 1, cause: "error", notes: ["mGOOGL: view had no valid fact"] })];
  // A step already ran in the 15:00 hour, so the next is the 16:00 hour (slot 5).
  const p = progress("2026-11-23T15:20:00Z", sections, [run("2026-11-23T15:04:00Z")]);
  assert.equal(p.state, "running");
  assert.equal(p.done, 3);
  assert.equal(p.total, 6);
  assert.deepEqual(p.waiting, ["mcbBTC", "mWETH"]);
  assert.deepEqual(p.next, { slot: 5, from: "2026-11-23T16:00:00.000Z", to: "2026-11-23T17:00:00.000Z", step: "asset" });
  assert.equal(p.failed.length, 1);
  assert.deepEqual(p.failed[0], { assetId: "mGOOGL", cause: "error", attempts: 1, retry: true, why: "No reading this week: the analysis did not pass our checks.", notes: ["mGOOGL: view had no valid fact"] });
  // No step yet in this hour: this hour's slot is still due.
  assert.equal(progress("2026-11-23T15:20:00Z", sections, [run("2026-11-23T14:30:00Z")]).next?.slot, 4);
  // A run that started this hour and has not finished is "running now"; an old one is not.
  assert.equal(progress("2026-11-23T15:20:00Z", sections, [run("2026-11-23T15:18:00Z", "running")]).runningNow, true);
  assert.equal(progress("2026-11-23T15:20:00Z", sections, [run("2026-11-23T14:00:00Z", "running")]).runningNow, false);
});

test("progress: a second failure or a budget failure is not retried; every asset done means the report is next", () => {
  const twice = section("mGOOGL", { failed: true, attempts: 2, cause: "error" });
  const budget = section("mWETH", { failed: true, attempts: 1, cause: "budget" });
  const p = progress("2026-11-23T14:30:00Z", [section("mAAPL"), section("mNVDA"), section("mMETA"), twice, section("mcbBTC"), budget], [run("2026-11-23T14:02:00Z")]);
  assert.deepEqual(p.failed.map((f) => [f.assetId, f.retry]), [["mGOOGL", false], ["mWETH", false]]);
  assert.equal(p.failed[1].why, "No reading this week: the research budget ran out before this asset was done.");
  assert.equal(p.next?.step, "report");
  assert.equal(p.next?.blocked, undefined);
  // One retry still due: the next step is that asset, not the report.
  const retry = progress("2026-11-23T14:30:00Z", [section("mAAPL"), section("mNVDA"), section("mMETA"), section("mGOOGL", { failed: true, cause: "error" }), section("mcbBTC"), section("mWETH")]);
  assert.equal(retry.next?.step, "asset");
});

test("progress: too many failed checks hold the report until the last slot, which always writes it", () => {
  const failedTwice = (id: string) => section(id, { failed: true, attempts: 2, cause: "error" });
  const sections = [section("mAAPL"), section("mNVDA"), failedTwice("mMETA"), failedTwice("mGOOGL"), failedTwice("mcbBTC"), section("mWETH")];
  const p = progress("2026-11-23T16:30:00Z", sections, [run("2026-11-23T16:01:00Z", "failed", "failed: final, 0 calls\n3 assets failed their checks (limit 2): nothing written")]);
  assert.equal(p.next?.step, "report");
  assert.match(p.next?.blocked ?? "", /3 assets failed their checks \(limit 2\).*20:00 UTC/);
  assert.deepEqual(p.problems, [{ startedAt: "2026-11-23T16:01:00Z", status: "failed", detail: "failed: final, 0 calls" }]);
  // Two failures are within the limit: not held.
  assert.equal(progress("2026-11-23T16:30:00Z", [...sections.slice(0, 4), section("mcbBTC"), section("mWETH")]).next?.blocked, undefined);
  // The last slot (20:00 hour) writes the report even with assets waiting, and is never "held".
  const last = progress("2026-11-23T20:10:00Z", [section("mAAPL"), failedTwice("mMETA"), failedTwice("mGOOGL"), failedTwice("mcbBTC")]);
  assert.equal(last.next?.slot, 9);
  assert.equal(last.next?.step, "report");
  assert.equal(last.next?.blocked, undefined);
});

test("progress after the last slot, and once the report is written", () => {
  const missed = progress("2026-11-23T22:05:00Z", [section("mAAPL")]);
  assert.equal(missed.state, "missed");
  assert.equal(missed.next, null);
  assert.equal(progress("2026-11-25T10:00:00Z").state, "missed");
  // Slot 10 already ran in its hour: nothing is left.
  assert.equal(progress("2026-11-23T21:40:00Z", [], [run("2026-11-23T21:10:00Z", "failed", "x")]).state, "missed");
  assert.equal(progress("2026-11-23T21:40:00Z", [], [run("2026-11-23T21:35:00Z", "running")]).state, "running");
  const written = progress("2026-11-23T17:00:00Z", [section("mAAPL")], [], "2026-11-23-weekly-abc");
  assert.equal(written.state, "written");
  assert.equal(written.next, null);
  // Only failed and cost-stopped runs are listed, newest three, first line only.
  const runs = [run("2026-11-23T16:00:00Z", "aborted-cost", "aborted-cost: asset mAAPL\ncost guard"), run("2026-11-23T15:00:00Z", "ok", "ok"), run("2026-11-23T14:00:00Z", "failed", "a"), run("2026-11-23T13:00:00Z", "failed", "b"), run("2026-11-23T12:00:00Z", "failed", "c")];
  assert.deepEqual(progress("2026-11-23T22:30:00Z", [], runs).problems.map((r) => r.detail), ["aborted-cost: asset mAAPL", "a", "b"]);
  // Sections for anything that is not a universe asset (such as the lease row) are ignored.
  assert.equal(progress("2026-11-23T13:30:00Z", [section("mLease", { failed: true })]).failed.length, 0);
});

test("review desk: reviewers get live notes, their saved grades and the week's progress", async () => {
  const { store } = memoryStore();
  await runDaily({ gather: async (a, d) => makeInput(a, d), model: fakeModel(() => goodDaily()).fn, store, maxRunCostUsd: 2, maxDayCostUsd: 6, now: () => new Date("2026-11-20T22:30:00Z") });
  assert.deepEqual((await gradeReply(store, REVIEWER, true, { date: "2026-11-20", assetId: "mAAPL", grade: 4 })).body, { ok: true });
  // One weekly step: one asset section, no report yet.
  const deps = { gather: async (a: string, d: string) => makeInput(a, d), gatherMarket: async (d: string) => makeMarket(d), model: fakeModel(weeklyAnswers()).fn, store, maxRunCostUsd: 4, maxDayCostUsd: 6, now: () => new Date("2026-11-23T12:10:00Z") };
  assert.equal((await runWeekly(deps)).step, "asset");

  const reply = await reviewReply(store, REVIEWER, true, WEEK, new Date("2026-11-23T12:30:00Z"));
  assert.equal(reply.status, 200);
  assert.equal(reply.publicCache, undefined);
  const body = reply.body as ReviewBody;
  assert.equal(body.wallet, REVIEWER);
  assert.equal(body.snapshot?.kind, "live");
  assert.equal(body.snapshot?.date, "2026-11-20");
  // The saved grade comes back after a reload, keyed like gradeScore writes it.
  assert.deepEqual(body.grades, { "2026-11-20|mAAPL": 4 });
  assert.equal(body.progress?.state, "running");
  assert.equal(body.progress?.total, defaultAssets().length);
  assert.equal(body.progress?.done + (body.progress?.failed.length ?? 0), 1);
  assert.deepEqual(body.problems, []);
  // Without weekOf it reads the week of `now`.
  assert.equal(((await reviewReply(store, REVIEWER, true, null, new Date("2026-11-25T08:00:00Z"))).body as ReviewBody).progress?.weekOf, WEEK);

  // Once the report is written the progress says so.
  await runWeekFully(deps);
  assert.equal(((await reviewReply(store, REVIEWER, true, WEEK, new Date("2026-11-23T18:00:00Z"))).body as ReviewBody).progress?.state, "written");

  // Refusals and bad input.
  assert.equal((await reviewReply(store, null, false, WEEK, new Date())).status, 401);
  assert.equal((await reviewReply(store, REVIEWER, true, "23-11-2026", new Date())).status, 400);
  assert.equal((await reviewReply(null, REVIEWER, true, WEEK, new Date())).status, 503);
  // A store that fails still answers, and says what could not be read.
  const broken = { ...store, latestSnapshot: async () => Promise.reject(new Error("db down")) };
  const b = (await reviewReply(broken, REVIEWER, true, WEEK, new Date("2026-11-23T12:30:00Z"))).body as ReviewBody;
  assert.equal(b.snapshot, null);
  assert.match(b.problems[0], /daily notes: db down/);
});

test("a signed-in wallet that is not a reviewer gets 403 on grade, approve and the desk, and never gets live notes", async () => {
  const saved = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = "test-only-secret";
  try {
    const { store, scores } = memoryStore();
    await runDaily({ gather: async (a, d) => makeInput(a, d), model: fakeModel(() => goodDaily()).fn, store, maxRunCostUsd: 2, maxDayCostUsd: 6, now: () => new Date("2026-11-20T22:30:00Z") });
    const deps = { gather: async (a: string, d: string) => makeInput(a, d), gatherMarket: async (d: string) => makeMarket(d), model: fakeModel(weeklyAnswers()).fn, store, maxRunCostUsd: 4, maxDayCostUsd: 6, now: () => new Date("2026-11-23T12:00:00Z") };
    const { last } = await runWeekFully(deps);
    assert.equal(last.status, "ok", last.problems.join("\n"));

    // The same steps as the routes: a real signed session cookie -> wallet -> RESEARCH_REVIEWERS.
    const request = new Request("https://stackday.test/api/research/scores/grade", { headers: { cookie: sessionCookie(OTHER).split(";")[0] } });
    const wallet = sessionWallet(request);
    assert.equal(wallet, OTHER);
    const reviewer = isReviewer(wallet, reviewerList(REVIEWER));
    assert.equal(reviewer, false);
    // The reviewer's own cookie does pass, so the check above is not refusing everyone.
    assert.equal(isReviewer(sessionWallet(new Request("https://stackday.test", { headers: { cookie: sessionCookie(REVIEWER).split(";")[0] } })), reviewerList(REVIEWER)), true);

    const grade = await gradeReply(store, wallet, reviewer, { date: "2026-11-20", assetId: "mAAPL", grade: 5 });
    assert.equal(grade.status, 403);
    assert.equal(scores.get("2026-11-20|mAAPL")?.humanGrade, undefined);
    const approve = await approveReply(store, wallet, reviewer, { weekOf: WEEK, runId: last.runId });
    assert.equal(approve.status, 403);
    assert.equal((await store.weekly(WEEK))?.approved, false);

    const desk = await reviewReply(store, wallet, reviewer, WEEK, new Date("2026-11-23T18:00:00Z"));
    assert.equal(desk.status, 403);
    assert.deepEqual(Object.keys(desk.body as object), ["error"]);
    // Daily notes and history: only the labelled sample.
    assert.equal(((await snapshotReply(store, reviewer)).body as { snapshot: { kind: string } }).snapshot.kind, "sample");
    assert.equal(((await historyReply(store, "mAAPL", reviewer)).body as { kind: string }).kind, "sample");
    // The unapproved weekly report stays hidden too.
    assert.equal(((await weeklyReply(store, { weekOf: WEEK, reviewer, access: allowed })).body as { report: { kind: string } }).report.kind, "sample");
    assert.equal(((await weeklyReply(store, { weekOf: null, reviewer, access: allowed })).body as { report: { kind: string } }).report.kind, "sample");
  } finally {
    if (saved === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = saved;
  }
});
