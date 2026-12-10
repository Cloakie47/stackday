import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_APP_DATA_BYTES, appDataHash, buildAppData, parseOwnAppData, pollFundsCalldata, stringifyDeterministic } from "./appData.ts";
import type { Hex } from "./constants.ts";

/**
 * Two real EOA TWAP app data documents on Base, fetched from https://api.cow.fi/base/api/v1/app_data/<hash> on
 * December 10, 2026. The builder must rebuild them byte for byte from their inputs, and the hash must be CoW's.
 */
const REAL = [
  {
    hash: "0xcf6b0e61470e5618d512b8e10b0275e775bbc9137dea6f913b422836b120f793",
    scheduleId: "0xb8084eb38ab2ec513753caf008ed35a9891a1c990351704af370c65ed5bd4bd0" as Hex,
    slippageBips: 100,
    fullAppData:
      '{"appCode":"CoW Swap","environment":"production","metadata":{"hooks":{"pre":[{"callData":"0xf8374030b8084eb38ab2ec513753caf008ed35a9891a1c990351704af370c65ed5bd4bd0","dappId":"cow-swap://libs/hook-dapp-lib/twap/eoa-poll-funds","gasLimit":"350000","target":"0xd8088f0d57dB91AC6404FB3a9723A890100a6bB3"}]},"orderClass":{"orderClass":"twap"},"quote":{"slippageBips":100}},"version":"1.16.0"}',
  },
  {
    hash: "0x28d4ebbd4444b513e471be2c323d9e7f806a6d6dd0820ca0c2131d61f0020b75",
    scheduleId: "0x1ef1f9aa004e9541950358b2db21473a3499a05e2cb3ee67b22ef7350d27f3a6" as Hex,
    slippageBips: 500,
    fullAppData:
      '{"appCode":"CoW Swap","environment":"production","metadata":{"hooks":{"pre":[{"callData":"0xf83740301ef1f9aa004e9541950358b2db21473a3499a05e2cb3ee67b22ef7350d27f3a6","dappId":"cow-swap://libs/hook-dapp-lib/twap/eoa-poll-funds","gasLimit":"350000","target":"0xd8088f0d57dB91AC6404FB3a9723A890100a6bB3"}]},"orderClass":{"orderClass":"twap"},"quote":{"slippageBips":500}},"version":"1.16.0"}',
  },
];

test("rebuilds real CoW Swap EOA TWAP documents byte for byte, with CoW's hash", () => {
  for (const r of REAL) {
    const built = buildAppData({ scheduleId: r.scheduleId, slippageBips: r.slippageBips, appCode: "CoW Swap" });
    assert.equal(built.fullAppData, r.fullAppData);
    assert.equal(built.hash, r.hash);
    assert.equal(appDataHash(r.fullAppData), r.hash);
  }
});

test("our document differs only in appCode and is no bigger than the limit", () => {
  const ours = buildAppData({ scheduleId: REAL[0].scheduleId, slippageBips: 100 });
  assert.equal(ours.fullAppData, REAL[0].fullAppData.replace('"CoW Swap"', '"Stackday"'));
  assert.ok(ours.fullAppData.length < MAX_APP_DATA_BYTES);
  assert.ok(!ours.fullAppData.includes("partnerFee"));
});

test("deterministic stringify sorts keys at every level", () => {
  assert.equal(stringifyDeterministic({ b: 1, a: { d: [{ z: 1, y: "x" }], c: null } }), '{"a":{"c":null,"d":[{"y":"x","z":1}]},"b":1}');
});

test("pollFunds calldata", () => {
  assert.equal(pollFundsCalldata(REAL[0].scheduleId), "0xf8374030" + REAL[0].scheduleId.slice(2));
});

test("the proxy accepts only documents this app builds", () => {
  const ours = buildAppData({ scheduleId: REAL[0].scheduleId, slippageBips: 1500 });
  assert.deepEqual(parseOwnAppData(ours.fullAppData), { scheduleId: REAL[0].scheduleId, slippageBips: 1500 });
  // CoW Swap's own document (different appCode), reformatted JSON, extra hooks or fields, other calls: refused.
  assert.equal(parseOwnAppData(REAL[0].fullAppData), null);
  assert.equal(parseOwnAppData(JSON.stringify(JSON.parse(ours.fullAppData), null, 1)), null);
  const doc = JSON.parse(ours.fullAppData);
  doc.metadata.hooks.pre.push(doc.metadata.hooks.pre[0]);
  assert.equal(parseOwnAppData(stringifyDeterministic(doc)), null);
  const fee = JSON.parse(ours.fullAppData);
  fee.metadata.partnerFee = { bps: 100, recipient: "0x0000000000000000000000000000000000000001" };
  assert.equal(parseOwnAppData(stringifyDeterministic(fee)), null);
  const other = JSON.parse(ours.fullAppData);
  other.metadata.hooks.pre[0].callData = "0x095ea7b3" + "00".repeat(64);
  assert.equal(parseOwnAppData(stringifyDeterministic(other)), null);
  const target = JSON.parse(ours.fullAppData);
  target.metadata.hooks.pre[0].target = "0x0000000000000000000000000000000000000002";
  assert.equal(parseOwnAppData(stringifyDeterministic(target)), null);
  for (const bad of [undefined, 1, "", "{", "x".repeat(MAX_APP_DATA_BYTES + 1), "null", "[]"]) assert.equal(parseOwnAppData(bad), null);
});

test("builder refuses bad inputs", () => {
  assert.throws(() => buildAppData({ scheduleId: "0x12" as Hex, slippageBips: 1 }));
  assert.throws(() => buildAppData({ scheduleId: REAL[0].scheduleId, slippageBips: 1.5 }));
  assert.throws(() => buildAppData({ scheduleId: REAL[0].scheduleId, slippageBips: 10_001 }));
});
