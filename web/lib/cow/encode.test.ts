import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeAbiParameters, decodeFunctionData } from "viem";
import { COW, composableCowAbi, settlementAbi, shedAbi, shedFactoryAbi, type Address, type Hex } from "./constants.ts";
import {
  TWAP_STRUCT,
  approvePollerCall,
  cancelShedCalls,
  conditionalOrderId,
  randomSalt,
  scheduleId,
  setupShedCalls,
  shedTx,
  shedTxData,
  stopAllCall,
  twapParams,
} from "./encode.ts";
import type { TwapData } from "./plan.ts";

/**
 * A real EOA TWAP placed by CoW Swap on Base: setup tx 0x909afedf6c72225536664facf4e19a6173240ab1657057fe127fd87a7b7df593
 * (factory executeOwnHooks), indexed by CoW as order hash 0x4511f20e..., app data 0xcf6b0e61... whose pre-hook is
 * pollFunds(0xb8084eb3...). Our encoders must reproduce its pieces byte for byte.
 */
const REAL = {
  funder: "0xbF49B454818783D12Bf4f3375ff17C59015e66Cb" as Address,
  shed: "0x1479044887c2C31706E4EB4a8d5cBCB51a861ebf" as Address,
  salt: "0xc776262ae0f266bc4d6e7d6c4197f01d8d14d2a4a829a31f37ca1b1be14af033" as Hex,
  twap: {
    sellToken: "0x6Bd83ABC39391Af1E24826E90237C4BD3468b5D2",
    buyToken: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    receiver: "0xbF49B454818783D12Bf4f3375ff17C59015e66Cb",
    partSellAmount: 477913116504982157612910n,
    minPartLimit: 203943209n,
    t0: 0n,
    n: 5n,
    t: 8640n,
    span: 0n,
    appData: "0xcf6b0e61470e5618d512b8e10b0275e775bbc9137dea6f913b422836b120f793",
  } as TwapData,
  orderHash: "0x4511f20ea071484cf88711c824ab8f31586f7258ce24531925fdf9a9ad87bf93",
  scheduleId: "0xb8084eb38ab2ec513753caf008ed35a9891a1c990351704af370c65ed5bd4bd0",
  registerCallData: "0x81b1b67700000000000000000000000000000000000000000000000000000000000000200000000000000000000000006cf1e9ca41f7611def408122793c358a3d11e5a50000000000000000000000000000000000000000000000000000000000000000000000000000000000000000bf49b454818783d12bf4f3375ff17c59015e66cb0000000000000000000000001479044887c2c31706e4eb4a8d5cbcb51a861ebfc776262ae0f266bc4d6e7d6c4197f01d8d14d2a4a829a31f37ca1b1be14af03300000000000000000000000000000000000000000000000000000000000000c000000000000000000000000000000000000000000000000000000000000001400000000000000000000000006bd83abc39391af1e24826e90237c4bd3468b5d2000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913000000000000000000000000bf49b454818783d12bf4f3375ff17c59015e66cb000000000000000000000000000000000000000000006533b8d24911c7d5576e000000000000000000000000000000000000000000000000000000000c27ed290000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000500000000000000000000000000000000000000000000000000000000000021c00000000000000000000000000000000000000000000000000000000000000000cf6b0e61470e5618d512b8e10b0275e775bbc9137dea6f913b422836b120f793",
  approveCallData: "0x095ea7b3000000000000000000000000c92e8bdf79f0507f65a392b0ab4667716bfe0110ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
};

test("schedule id matches the pollFunds id inside a real order's app data", () => {
  assert.equal(scheduleId({ funder: REAL.funder, handler: COW.twapHandler, owner: REAL.shed, salt: REAL.salt }), REAL.scheduleId);
});

test("order params hash matches CoW's indexed order hash", () => {
  assert.equal(conditionalOrderId(twapParams(REAL.twap, REAL.salt)), REAL.orderHash);
});

test("register and relayer approval calls match the real setup byte for byte", () => {
  const params = twapParams(REAL.twap, REAL.salt);
  const calls = setupShedCalls({ account: REAL.funder, shed: REAL.shed, params, sellToken: REAL.twap.sellToken, shedNeedsRelayerApproval: true });
  assert.equal(calls.length, 3);
  assert.equal(calls[0].target, COW.poller);
  assert.equal(calls[0].callData, REAL.registerCallData);
  assert.equal(calls[1].target, REAL.twap.sellToken);
  assert.equal(calls[1].callData, REAL.approveCallData);
  for (const c of calls) {
    assert.equal(c.allowFailure, false);
    assert.equal(c.isDelegateCall, false);
    assert.equal(c.value, 0n);
  }
  // The last call creates the order (explicit t0, so create rather than createWithContext) and dispatches it.
  assert.equal(calls[2].target, COW.composableCow);
  const d = decodeFunctionData({ abi: composableCowAbi, data: calls[2].callData });
  assert.equal(d.functionName, "create");
  assert.deepEqual(d.args, [params, true]);
});

test("the relayer approval is left out when the shed already has it", () => {
  const params = twapParams(REAL.twap, REAL.salt);
  const calls = setupShedCalls({ account: REAL.funder, shed: REAL.shed, params, sellToken: REAL.twap.sellToken, shedNeedsRelayerApproval: false });
  assert.deepEqual(calls.map((c) => c.target), [COW.poller, COW.composableCow]);
});

test("static input round-trips", () => {
  const p = twapParams(REAL.twap, REAL.salt);
  const [back] = decodeAbiParameters(TWAP_STRUCT, p.staticInput);
  assert.equal(back.partSellAmount, REAL.twap.partSellAmount);
  assert.equal(back.appData, REAL.twap.appData);
  assert.equal(p.handler, COW.twapHandler);
});

test("setup goes through the factory first, then straight to the shed", () => {
  const calls = setupShedCalls({ account: REAL.funder, shed: REAL.shed, params: twapParams(REAL.twap, REAL.salt), sellToken: REAL.twap.sellToken, shedNeedsRelayerApproval: true });
  const first = shedTx(REAL.shed, false, calls, "x");
  assert.equal(first.address, COW.shedFactory);
  assert.equal(first.functionName, "executeOwnHooks");
  const later = shedTx(REAL.shed, true, calls, "x");
  assert.equal(later.address, REAL.shed);
  assert.equal(later.functionName, "trustedExecuteHooks");
  assert.equal(decodeFunctionData({ abi: shedFactoryAbi, data: shedTxData(false, calls) }).functionName, "executeOwnHooks");
  assert.equal(decodeFunctionData({ abi: shedAbi, data: shedTxData(true, calls) }).functionName, "trustedExecuteHooks");
});

test("cancel removes the order and invalidates an open part", () => {
  const uid = ("0x" + "ab".repeat(56)) as Hex;
  const calls = cancelShedCalls(REAL.orderHash as Hex, uid);
  assert.equal(calls.length, 2);
  assert.deepEqual(decodeFunctionData({ abi: composableCowAbi, data: calls[0].callData }).args, [REAL.orderHash]);
  assert.equal(calls[1].target, COW.settlement);
  assert.deepEqual(decodeFunctionData({ abi: settlementAbi, data: calls[1].callData }).args, [uid]);
  assert.equal(cancelShedCalls(REAL.orderHash as Hex).length, 1);
  assert.throws(() => cancelShedCalls("0x12" as Hex));
  assert.throws(() => cancelShedCalls(REAL.orderHash as Hex, "0x1234" as Hex));
});

test("poller approvals are bounded; stop all sets zero", () => {
  assert.deepEqual(approvePollerCall(COW.usdc, 30_000_000n, "x").args, [COW.poller, 30_000_000n]);
  assert.throws(() => approvePollerCall(COW.usdc, 0n, "x"));
  assert.throws(() => approvePollerCall(COW.usdc, 2n ** 255n, "x"));
  assert.deepEqual(stopAllCall(COW.usdc).args, [COW.poller, 0n]);
});

test("salts are random 32-byte values", () => {
  const a = randomSalt();
  assert.match(a, /^0x[0-9a-f]{64}$/);
  assert.notEqual(a, randomSalt());
  assert.throws(() => twapParams(REAL.twap, "0x12" as Hex));
});
