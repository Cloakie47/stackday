import { test } from "node:test";
import assert from "node:assert/strict";
import { COW, type Address, type Hex } from "./constants.ts";
import { SHED_FACTORY_BLOCK, decodeCreatedLog, firstBlockWithCode, scanShedPlans, shedPlanHistory } from "./scan.ts";

/** ConditionalOrderCreated from the real CoW Swap EOA TWAP setup tx 0x909afedf... (block 68,260,062). */
const SHED = "0x1479044887c2C31706E4EB4a8d5cBCB51a861ebf" as Address;
const REAL_LOG = {
  address: COW.composableCow,
  blockNumber: 68_260_062n,
  topics: ["0x2cceac5555b0ca45a3744ced542f54b56ad2eb45e521962372eef212a2cbf361", "0x0000000000000000000000001479044887c2c31706e4eb4a8d5cbcb51a861ebf"] as [Hex, ...Hex[]],
  data: ("0x00000000000000000000000000000000000000000000000000000000000000200000000000000000000000006cf1e9ca41f7611def408122793c358a3d11e5a5c776262ae0f266bc4d6e7d6c4197f01d8d14d2a4a829a31f37ca1b1be14af033000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000001400000000000000000000000006bd83abc39391af1e24826e90237c4bd3468b5d2000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913000000000000000000000000bf49b454818783d12bf4f3375ff17c59015e66cb000000000000000000000000000000000000000000006533b8d24911c7d5576e000000000000000000000000000000000000000000000000000000000c27ed290000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000500000000000000000000000000000000000000000000000000000000000021c00000000000000000000000000000000000000000000000000000000000000000cf6b0e61470e5618d512b8e10b0275e775bbc9137dea6f913b422836b120f793") as Hex,
};
const SOLD = "0x6bd83abc39391af1e24826e90237c4bd3468b5d2" as Address;
const REAL_HASH = "0x4511f20ea071484cf88711c824ab8f31586f7258ce24531925fdf9a9ad87bf93";

test("a real ConditionalOrderCreated log decodes to the real order hash and TWAP fields", () => {
  const p = decodeCreatedLog(REAL_LOG, SHED, SOLD);
  assert.ok(p);
  assert.equal(p.hash, REAL_HASH);
  assert.equal(p.fields.n, 5);
  assert.equal(p.fields.receiver.toLowerCase(), "0xbf49b454818783d12bf4f3375ff17c59015e66cb");
  assert.equal(p.block, 68_260_062n);
});

test("logs of another sell token, owner, contract or handler, or junk, are ignored", () => {
  assert.equal(decodeCreatedLog(REAL_LOG, SHED), null, "sells another token than USDC");
  assert.equal(decodeCreatedLog(REAL_LOG, "0x0000000000000000000000000000000000000001", SOLD), null);
  assert.equal(decodeCreatedLog({ ...REAL_LOG, address: SOLD }, SHED, SOLD), null);
  assert.equal(decodeCreatedLog({ ...REAL_LOG, data: REAL_LOG.data.replace("6cf1e9ca41f7611def408122793c358a3d11e5a5", "1".repeat(40)) as Hex }, SHED, SOLD), null);
  assert.equal(decodeCreatedLog({ ...REAL_LOG, data: "0x1234" }, SHED, SOLD), null);
});

test("firstBlockWithCode finds the creation block", async () => {
  let calls = 0;
  const at = async (b: bigint) => (calls++, b >= 60_000_123n);
  assert.equal(await firstBlockWithCode(at, SHED_FACTORY_BLOCK, 68_000_000n), 60_000_123n);
  assert.ok(calls < 30);
});

test("the scan runs newest first in chunks, is complete only when it reaches the start, and stops on a failed chunk", async () => {
  const asked: [bigint, bigint][] = [];
  const getLogs = async (f: bigint, t: bigint) => (asked.push([f, t]), t >= 68_260_062n && f <= 68_260_062n ? [REAL_LOG, REAL_LOG] : []);
  const full = await scanShedPlans({ shed: SHED, getLogs, latest: 68_300_000n, fromBlock: 68_200_000n, chunk: 50_000n });
  assert.deepEqual(asked, [[68_250_001n, 68_300_000n], [68_200_001n, 68_250_000n], [68_200_000n, 68_200_000n]]);
  assert.equal(full.complete, true);
  assert.equal(full.plans.length, 0, "the fixture sells another token: filtered");
  const capped = await scanShedPlans({ shed: SHED, getLogs: async () => [], latest: 68_300_000n, fromBlock: 60_000_000n, chunk: 50_000n, maxChunks: 3 });
  assert.equal(capped.complete, false);
  assert.equal(capped.scannedFrom, 68_150_001n);
  let n = 0;
  const failing = await scanShedPlans({ shed: SHED, getLogs: async () => { if (n++ === 1) throw new Error("limit"); return []; }, latest: 68_300_000n, fromBlock: 68_200_000n, chunk: 50_000n });
  assert.equal(failing.complete, false);
  assert.equal(failing.scannedFrom, 68_250_001n);
});

test("an undeployed shed has no plans and is complete without any read; a known creation block skips the search", async () => {
  const none = await shedPlanHistory({ shed: SHED, shedDeployed: false, latest: 1n, hasCodeAt: async () => { throw new Error("no"); }, getLogs: async () => { throw new Error("no"); } });
  assert.deepEqual(none, { plans: [], complete: true, scannedFrom: 1n });
  let searched = false;
  const r = await shedPlanHistory({ shed: SHED, shedDeployed: true, latest: 68_300_000n, createdAt: 68_290_000n, hasCodeAt: async () => ((searched = true), true), getLogs: async () => [] });
  assert.equal(searched, false);
  assert.equal(r.complete, true);
});
