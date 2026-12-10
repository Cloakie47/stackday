/**
 * Second independent AI re-audit of the CoW fixes after section 9 of docs/audits/2026-12-10-aggregation/redteam.md
 * (NEW-1 on-chain plan scan, NEW-2 best-effort move-back). Written without reusing the builders' tests. Tests named
 * "RESIDUAL" pin behaviour that is still weak; a later fix shows up as a failing test to flip.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, erc20Abi, type Hex } from "viem";
import { COW, type Address } from "./constants.ts";
import { LOG_CHUNK, MAX_LOG_CHUNKS, decodeCreatedLog, shedPlanHistory } from "./scan.ts";
import { allowanceForNewPlan, endPlansShedCalls, liveForAllowance, mergeCandidates, stopAllMessage, stopTargets, sweepCall } from "./manage.ts";
import { cancelShedCalls } from "./encode.ts";

const SHED = "0x1479044887c2C31706E4EB4a8d5cBCB51a861ebf" as Address;
const OWNER = "0x00000000000000000000000000000000a11ce0a1" as Address;
const OTHER_TOKEN = "6bd83abc39391af1e24826e90237c4bd3468b5d2";
const USDC_WORD = COW.usdc.slice(2).toLowerCase();
/** The real ConditionalOrderCreated log from scan.test.ts with sell and buy tokens swapped, so it sells USDC. */
const BASE_DATA =
  "0x00000000000000000000000000000000000000000000000000000000000000200000000000000000000000006cf1e9ca41f7611def408122793c358a3d11e5a5c776262ae0f266bc4d6e7d6c4197f01d8d14d2a4a829a31f37ca1b1be14af033000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000001400000000000000000000000006bd83abc39391af1e24826e90237c4bd3468b5d2000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913000000000000000000000000bf49b454818783d12bf4f3375ff17c59015e66cb000000000000000000000000000000000000000000006533b8d24911c7d5576e000000000000000000000000000000000000000000000000000000000c27ed290000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000500000000000000000000000000000000000000000000000000000000000021c00000000000000000000000000000000000000000000000000000000000000000cf6b0e61470e5618d512b8e10b0275e775bbc9137dea6f913b422836b120f793";
const USDC_LOG_DATA = BASE_DATA.replace(OTHER_TOKEN, "X").replace(USDC_WORD, OTHER_TOKEN).replace("X", USDC_WORD) as Hex;
const logAt = (blockNumber: bigint) => ({
  address: COW.composableCow,
  blockNumber,
  topics: ["0x2cceac5555b0ca45a3744ced542f54b56ad2eb45e521962372eef212a2cbf361", `0x000000000000000000000000${SHED.slice(2).toLowerCase()}`] as [Hex, ...Hex[]],
  data: USDC_LOG_DATA,
});
const LATEST = 68_291_624n; // Base mainnet, December 10, 2026
const WINDOW = LOG_CHUNK * BigInt(MAX_LOG_CHUNKS); // 2,000,000 blocks, about 46 days at 2 s
const daysToBlocks = (d: number) => BigInt(Math.round((d * 86400) / 2));

/** A shed created `ageDays` ago with one USDC plan created in that block; getLogs answers like a full-history RPC. */
function shedWithOldPlan(ageDays: number) {
  const createdAt = LATEST - daysToBlocks(ageDays);
  const log = logAt(createdAt);
  const getLogs = async (from: bigint, to: bigint) => (from <= createdAt && createdAt <= to ? [log] : []);
  return { createdAt, getLogs, hash: decodeCreatedLog(log, SHED)!.hash };
}

test("R2 setup: the USDC fixture log decodes as a plan of this shed", () => {
  const p = decodeCreatedLog(logAt(1n), SHED);
  assert.ok(p);
  assert.equal(p.fields.sellToken.toLowerCase(), COW.usdc.toLowerCase());
  assert.equal(WINDOW, 2_000_000n);
});

test("R2 NEW-1 control: a shed made 40 days ago is scanned completely and its plan is found", async () => {
  const s = shedWithOldPlan(40);
  const r = await shedPlanHistory({ shed: SHED, shedDeployed: true, latest: LATEST, createdAt: s.createdAt, hasCodeAt: async () => true, getLogs: s.getLogs });
  assert.equal(r.complete, true);
  assert.ok(r.plans.some((p) => p.hash === s.hash));
});

test("R2 NEW-1 RESIDUAL: from day 47 on, the scan is never complete and misses the plan, although publicnode serves about 319 days of logs", async () => {
  // A 12-week plan is in this state for its last 5 weeks, a 52-week plan for 45 of its 52 weeks.
  for (const age of [47, 84, 200, 300]) {
    const s = shedWithOldPlan(age);
    const r = await shedPlanHistory({ shed: SHED, shedDeployed: true, latest: LATEST, createdAt: s.createdAt, hasCodeAt: async () => true, getLogs: s.getLogs });
    assert.equal(r.complete, false, `age ${age} days`);
    assert.equal(r.plans.some((p) => p.hash === s.hash), false, `age ${age} days`);
    assert.equal(LATEST - r.scannedFrom + 1n, WINDOW, "the cap, not the RPC, ends the scan");
  }
  // The same RPC answers would be enough with a larger cap (smallest fix): 300 days fits in 260 chunks.
  const s = shedWithOldPlan(300);
  const big = await shedPlanHistory({ shed: SHED, shedDeployed: true, latest: LATEST, createdAt: s.createdAt, hasCodeAt: async () => true, getLogs: s.getLogs, maxChunks: 400 });
  assert.equal(big.complete, true);
  assert.ok(big.plans.some((p) => p.hash === s.hash));
});

test("R2 NEW-1 RESIDUAL: an old plan missing from CoW's list survives Stop all and the next approval adds onto zero", async () => {
  const s = shedWithOldPlan(60);
  const h = await shedPlanHistory({ shed: SHED, shedDeployed: true, latest: LATEST, createdAt: s.createdAt, hasCodeAt: async () => true, getLogs: s.getLogs });
  const live = new Set([s.hash.toLowerCase()]); // ComposableCoW still holds it
  // Stop all with no CoW list entry for it (indexer miss, or past its 50-plan page) and no session entry.
  const targets = stopTargets(mergeCandidates(h.plans.map((p) => ({ hash: p.hash, fields: p.fields })), [], []), live);
  assert.equal(targets.length, 0, "the old live plan is not removed");
  // The page then says so after the fact, and is right that nothing can pull at allowance 0.
  const msg = stopAllMessage({ removed: 0, sweptUsdc: null, allowanceCleared: true, listUnknown: !h.complete });
  assert.match(msg, /older plan not shown here may still exist/);
  // The next plan: history incomplete, so the approval is current (0 after Stop all) plus the new total. The old plan
  // can draw on it at its windows (shown on the anvil fork), and the approval text does not warn about that.
  const a = allowanceForNewPlan({ newTotal: 120_000_000n, current: 0n, others: h.complete ? liveForAllowance([], live, 0) : undefined, nowSec: 0 });
  assert.deepEqual(a, { mode: "add_to_current", amount: 120_000_000n, current: 0n });
});

test("R2 NEW-1 control: when the old plan is in CoW's list, Stop all removes it whatever the scan saw", async () => {
  const s = shedWithOldPlan(60);
  const h = await shedPlanHistory({ shed: SHED, shedDeployed: true, latest: LATEST, createdAt: s.createdAt, hasCodeAt: async () => true, getLogs: s.getLogs });
  const fields = decodeCreatedLog(logAt(1n), SHED)!.fields;
  const fromList = [{ hash: s.hash, fields }];
  const targets = stopTargets(mergeCandidates(h.plans.map((p) => ({ hash: p.hash, fields: p.fields })), fromList, []), new Set([s.hash.toLowerCase()]));
  assert.deepEqual(targets.map((t) => t.hash), [s.hash]);
});

test("R2 NEW-1: a failed creation-block search scans from the factory block and is never complete (no false 'complete')", async () => {
  const s = shedWithOldPlan(10);
  const r = await shedPlanHistory({ shed: SHED, shedDeployed: true, latest: LATEST, hasCodeAt: async () => { throw new Error("archive needs a token"); }, getLogs: s.getLogs });
  assert.equal(r.createdAt, undefined);
  assert.equal(r.complete, false);
  assert.ok(r.plans.some((p) => p.hash === s.hash), "recent plans are still found");
});

test("R2 NEW-2: inside Cancel and Stop all, remove is strict and first; only invalidate and the move back may fail; Move back alone is strict", () => {
  const h1 = `0x${"11".repeat(32)}` as Hex;
  const h2 = `0x${"22".repeat(32)}` as Hex;
  const uid = `0x${"33".repeat(32)}${SHED.slice(2)}ffffffff` as Hex;
  const calls = endPlansShedCalls({ targets: [{ hash: h1, openPartUid: uid }, { hash: h2 }], sweep: { token: COW.usdc, to: OWNER, amount: 5_000_000n } });
  const removes = calls.filter((c) => c.target.toLowerCase() === COW.composableCow.toLowerCase());
  assert.equal(removes.length, 2);
  assert.ok(removes.every((c) => c.allowFailure === false && c.isDelegateCall === false));
  const last = calls.at(-1)!;
  assert.equal(last.target.toLowerCase(), COW.usdc.toLowerCase());
  assert.equal(last.allowFailure, true);
  const d = decodeFunctionData({ abi: erc20Abi, data: last.callData });
  assert.equal(d.functionName, "transfer");
  assert.equal((d.args![0] as string).toLowerCase(), OWNER.toLowerCase(), "the move back goes to the wallet only");
  assert.ok(calls.indexOf(last) > calls.indexOf(removes[1]), "the move back runs after every remove");
  assert.equal(sweepCall(COW.usdc, OWNER, 1n).allowFailure, false, "Move back on its own stays strict");
  assert.equal(cancelShedCalls(h1, undefined, { token: COW.usdc, to: OWNER, amount: 1n }).at(-1)!.allowFailure, true);
  assert.equal(endPlansShedCalls({ targets: [{ hash: h1 }], sweep: { token: COW.usdc, to: OWNER, amount: 0n } }).length, 1, "no move back when nothing waits");
});
