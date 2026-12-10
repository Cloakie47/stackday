import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeAbiParameters, decodeFunctionData } from "viem";
import { COW, pollerAbi, type Address, type Hex } from "./constants.ts";
import { TWAP_STRUCT } from "./encode.ts";
import { buildPlan } from "./plan.ts";
import { prepareTwap } from "./prepare.ts";
import { parseOwnAppData } from "./appData.ts";

test("one plan, end to end: schedule id in the app data, app data hash in the order, vault as receiver", () => {
  const account = "0xbF49B454818783D12Bf4f3375ff17C59015e66Cb" as Address;
  const shed = "0x1479044887c2C31706E4EB4a8d5cBCB51a861ebf" as Address;
  const vault = "0x2222222222222222222222222222222222222222" as Address;
  const r = buildPlan({
    sellToken: COW.usdc,
    buyToken: "0xb200000000000000000000C2e324d24d7eEcd1fb",
    tokenDecimals: 8,
    receiver: vault,
    perBuy: 5_000_000n,
    intervalDays: 14,
    weeks: 12,
    day: 3,
    nowSec: 1_797_000_000,
    referencePrice: 250_00000000n,
  });
  assert.ok(r.ok);
  const salt = ("0x" + "42".repeat(32)) as Hex;
  const p = prepareTwap({ account, shed, plan: r.plan, salt, shedNeedsRelayerApproval: true });
  assert.deepEqual(parseOwnAppData(p.appData.fullAppData), { scheduleId: p.scheduleId, slippageBips: 1500 });
  const [twap] = decodeAbiParameters(TWAP_STRUCT, p.params.staticInput);
  assert.equal(twap.appData, p.appData.hash);
  assert.equal(twap.receiver, vault);
  assert.equal(twap.n, 6n);
  const reg = decodeFunctionData({ abi: pollerAbi, data: p.shedCalls[0].callData });
  assert.equal(reg.functionName, "registerFromShed");
  const sched = (reg.args as readonly [{ funder: Address; owner: Address; salt: Hex; staticInput: Hex; authEpoch: bigint }])[0];
  assert.equal(sched.funder, account);
  assert.equal(sched.owner, shed);
  assert.equal(sched.salt, salt);
  assert.equal(sched.staticInput, p.params.staticInput);
  assert.equal(sched.authEpoch, 0n);
});
