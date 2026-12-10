/**
 * AI re-audit tests for the CoW fixes (docs/audits/2026-12-10-aggregation/redteam.md, "Re-audit of the fixes").
 * Written independently of redteam-agg.test.ts. On-chain behaviour (pull into the shed, Cancel with sweep, Stop all
 * then a new plan, a plan missed by Stop all) was run on an anvil fork of Base; see the report. Tests named
 * "RESIDUAL" pin behaviour that is still weak after the fixes. NEW-1 and NEW-2 are fixed: their tests are "FIXED".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, erc20Abi } from "viem";
import { COW, composableCowAbi, settlementAbi, type Address, type Hex } from "./constants.ts";
import { cancelShedCalls, shedTxData } from "./encode.ts";
import {
  allowanceForNewPlan,
  cowPlanFields,
  endPlansShedCalls,
  isPlanPart,
  partOrderUid,
  partValidTos,
  remainingParts,
  liveForAllowance,
  stopAllMessage,
  stopTargets,
  sweepCall,
  type LivePlan,
} from "./manage.ts";
import { planView, type CowPlan } from "./orders.ts";
import { cowClosedReason } from "./gate.ts";
import { NETWORKS } from "../network.ts";
import BASE_PLACEHOLDER from "../test-fixtures/base-placeholder.json" with { type: "json" };

const ACCOUNT = "0xbF49B454818783D12Bf4f3375ff17C59015e66Cb" as Address;
const SHED = "0x1479044887c2C31706E4EB4a8d5cBCB51a861ebf" as Address;
const OTHER_SHED = "0x5BACF61EaEe6c323A18f65f8959EFd2263B4F528" as Address;
const VAULT = "0x2222222222222222222222222222222222222222" as Address;
const STRANGER = "0x0000000000000000000000000000000000bad0c2" as Address;
const AAPL = "0xb200000000000000000000C2e324d24d7eEcd1fb" as Address;
const NOW = Date.UTC(2026, 11, 10, 15, 0, 0) / 1000;
const WEEK = 604_800;

const plan = (o: Partial<CowPlan> = {}): CowPlan => ({
  eventId: "7",
  hash: ("0x" + "a7".repeat(32)) as Hex,
  owner: SHED,
  resolvedOwner: ACCOUNT,
  status: "Active",
  sellToken: COW.usdc,
  buyToken: AAPL,
  receiver: VAULT,
  partSellAmount: "5000000",
  minPartLimit: "1234",
  t0: NOW - 3_600, // first window open now
  n: 4,
  t: WEEK,
  span: 14_400,
  appData: ("0x" + "b7".repeat(32)) as Hex,
  executedSellAmount: "0",
  executedBuyAmount: "0",
  partOrdersCount: 1,
  createdAt: NOW - 7_200,
  ...o,
});
const live = (p: CowPlan, buysDone = 0): LivePlan => ({ ...cowPlanFields(p), hash: p.hash, buysDone });
const names = (calls: { callData: Hex }[]) =>
  calls.map((c) => decodeFunctionData({ abi: [...composableCowAbi, ...settlementAbi, ...erc20Abi], data: c.callData }).functionName);

/* M-2: USDC waiting in the shed ---------------------------------------------------------------------------- */

test("RE M-2 attack: the sweep can only pay the wallet it is built for; nothing to move is refused", () => {
  const s = sweepCall(COW.usdc, ACCOUNT, 5_000_000n);
  assert.equal(s.target, COW.usdc);
  assert.equal(s.allowFailure, false);
  assert.equal(s.isDelegateCall, false);
  assert.deepEqual(decodeFunctionData({ abi: erc20Abi, data: s.callData }).args, [ACCOUNT, 5_000_000n]);
  assert.throws(() => sweepCall(COW.usdc, ACCOUNT, 0n));
  assert.throws(() => sweepCall(COW.usdc, ACCOUNT, -1n));
});

test("RE M-2 control: Cancel removes the plan, invalidates its own open part and sweeps, in that order, in one shed tx", () => {
  const p = plan();
  const f = cowPlanFields(p);
  const uid = partOrderUid(f, SHED, partValidTos(f)[0]);
  const calls = cancelShedCalls(p.hash, uid, { token: COW.usdc, to: ACCOUNT, amount: 5_000_000n });
  assert.deepEqual(names(calls), ["remove", "invalidateOrder", "transfer"]);
  // The move back is best effort inside Cancel (NEW-2): a fill in between cannot stop the plan from ending.
  assert.deepEqual(calls.map((c) => c.allowFailure), [false, true, true]);
  assert.ok(calls.every((c) => !c.isDelegateCall && c.value === 0n));
  // Encodes as a call on the person's existing shed.
  assert.match(shedTxData(true, calls), /^0x[0-9a-f]+$/);
});

test("RE NEW-2 FIXED: a fill that lowers the shed balance no longer makes Cancel or Stop all revert; Move back alone stays strict", () => {
  // A shed call carries fixed calldata, so the amount is read right before signing. Inside Cancel and Stop all the
  // transfer is allowFailure: if the shed holds less by then, only the move back is skipped, and the page re-reads
  // the shed after the receipt before saying what moved.
  const calls = cancelShedCalls(plan().hash, undefined, { token: COW.usdc, to: ACCOUNT, amount: 5_000_000n });
  assert.deepEqual(names(calls), ["remove", "transfer"]);
  assert.equal(calls[0].allowFailure, false, "the plan must end");
  assert.equal(calls.at(-1)!.allowFailure, true, "the move back is best effort");
  assert.equal(endPlansShedCalls({ targets: [{ hash: plan().hash }], sweep: { token: COW.usdc, to: ACCOUNT, amount: 1n } }).at(-1)!.allowFailure, true);
  // Standalone Move back must succeed or show the wallet's clear error.
  assert.equal(sweepCall(COW.usdc, ACCOUNT, 1n).allowFailure, false);
  // The Stop all message never claims an amount moved (that is read after the receipt).
  assert.doesNotMatch(stopAllMessage({ removed: 1, sweptUsdc: null, allowanceCleared: true }), /moved/);
});

/* M-3: Stop all ---------------------------------------------------------------------------------------------- */

test("RE M-3 control: Stop all removes every target plan, with each open part best effort, then sweeps", () => {
  const a = plan();
  const b = plan({ eventId: "8", hash: ("0x" + "a8".repeat(32)) as Hex });
  const calls = endPlansShedCalls({ targets: [{ hash: a.hash }, { hash: b.hash, openPartUid: partOrderUid(cowPlanFields(b), SHED, partValidTos(cowPlanFields(b))[0]) }], sweep: { token: COW.usdc, to: ACCOUNT, amount: 1n } });
  assert.deepEqual(names(calls), ["remove", "remove", "invalidateOrder", "transfer"]);
  // After that, ComposableCoW holds no plan, so a new plan's allowance is exactly its own total.
  assert.deepEqual(allowanceForNewPlan({ newTotal: 20_000_000n, current: 0n, others: [], nowSec: NOW }), { mode: "exact", amount: 20_000_000n });
  assert.match(stopAllMessage({ removed: 2, sweptUsdc: "0.000001", allowanceCleared: true }), /^Done: ended 2 CoW plans/);
});

test("RE M-3 attack: a bad hash or order id in the list is refused before anything is encoded", () => {
  assert.throws(() => endPlansShedCalls({ targets: [{ hash: "0x1234" as Hex }] }));
  assert.throws(() => endPlansShedCalls({ targets: [{ hash: plan().hash, openPartUid: "0x12" as Hex }] }));
});

test("RE NEW-1 FIXED: Stop all removes every plan ComposableCoW still holds, even one the list calls finished or does not list", () => {
  const listed = plan({ executedSellAmount: "20000000" }); // CoW's list says 4 of 4 done, but the plan is still live
  assert.equal(planView(listed, NOW).buysDone, 4);
  const unlistedHash = ("0x" + "c9".repeat(32)) as Hex; // found only in the chain's own logs (made on another device)
  const removed = ("0x" + "d1".repeat(32)) as Hex; // in the list, but no longer in ComposableCoW
  const candidates = [
    { hash: listed.hash, plan: listed },
    { hash: unlistedHash, fields: cowPlanFields(plan({ hash: unlistedHash })) },
    { hash: removed, plan: plan({ hash: removed }) },
  ];
  const live = new Set([listed.hash.toLowerCase(), unlistedHash.toLowerCase()]);
  assert.deepEqual(stopTargets(candidates, live).map((c) => c.hash), [listed.hash, unlistedHash]);
  // The approval count uses time alone (not the list's buysDone): both live plans still need 4 buys each.
  const others = liveForAllowance(candidates, live, NOW);
  assert.equal(others.length, 2);
  assert.deepEqual(allowanceForNewPlan({ newTotal: 20_000_000n, current: 0n, others, nowSec: NOW }), { mode: "with_others", amount: 60_000_000n, othersNeed: 40_000_000n, others: 2 });
  // remainingParts by time alone still has 4 windows for the plan the list calls finished.
  assert.equal(remainingParts(cowPlanFields(listed), 0, NOW), 4);
});

/* L-5: cancel checks --------------------------------------------------------------------------------------- */

test("RE L-5 attack: order ids of another shed, another plan, another window, or with a wrong digest are not invalidated", () => {
  const f = cowPlanFields(plan());
  const vt = partValidTos(f);
  assert.equal(isPlanPart(partOrderUid(f, OTHER_SHED, vt[0]), f, SHED), false);
  assert.equal(isPlanPart(partOrderUid({ ...f, receiver: STRANGER }, SHED, vt[0]), f, SHED), false);
  assert.equal(isPlanPart(partOrderUid(f, SHED, vt[0] + 1), f, SHED), false);
  const good = partOrderUid(f, SHED, vt[2]);
  assert.equal(isPlanPart(("0x" + "00".repeat(32) + good.slice(66)) as Hex, f, SHED), false);
  // Upper-case hex for the same id still matches (no false refusal), lower-case owner compare.
  assert.equal(isPlanPart(("0x" + good.slice(2).toUpperCase()) as Hex, f, SHED), true);
});

test("RE L-5 control: every window's own part id is accepted, and the validTo is the window end minus one", () => {
  const f = cowPlanFields(plan());
  const vt = partValidTos(f);
  assert.deepEqual(vt, [0, 1, 2, 3].map((k) => f.t0 + k * f.t + f.span - 1));
  for (const v of vt) assert.equal(isPlanPart(partOrderUid(f, SHED, v), f, SHED), true);
});

/* L-6: allowance -------------------------------------------------------------------------------------------- */

test("RE L-6 attack: leftovers of cancelled or skipped parts no longer inflate a new plan's approval", () => {
  // 37 USDC approved (leftovers), one live plan with 2 windows still to come: 10 + 20, not 37 + 20.
  const p = plan({ t0: NOW - 2 * WEEK + 3_600 }); // windows 0 and 1 over, 2 and 3 to come
  const a = allowanceForNewPlan({ newTotal: 20_000_000n, current: 37_000_000n, others: [live(p)], nowSec: NOW });
  assert.deepEqual(a, { mode: "with_others", amount: 30_000_000n, othersNeed: 10_000_000n, others: 1 });
});

test("RE L-6 control: a part whose window is open counts once more (never too few); span 0 uses the interval", () => {
  assert.equal(remainingParts({ t0: NOW - 60, n: 4, t: WEEK, span: 14_400 }, 1, NOW), 3);
  assert.equal(remainingParts({ t0: NOW - 60, n: 4, t: WEEK, span: 14_400 }, 0, NOW), 4);
  assert.equal(remainingParts({ t0: NOW - WEEK - 60, n: 4, t: WEEK, span: 0 }, 0, NOW), 3);
  assert.throws(() => allowanceForNewPlan({ newTotal: 0n, current: 0n, others: [], nowSec: NOW }));
});

/* L-4: proxy gate ------------------------------------------------------------------------------------------- */

test("RE L-4 attack and control: the CoW proxy is closed before deployment and open only on a real mainnet file", () => {
  const base = { ...NETWORKS.base, deployment: BASE_PLACEHOLDER };
  const on = { ...base, features: { ...base.features, cowRecurring: true } };
  assert.equal(cowClosedReason(on), "not_deployed");
  assert.equal(cowClosedReason({ ...on, deployment: { ...base.deployment, placeholder: false, dryRun: true } }), "not_deployed");
  const real = { ...base.deployment, placeholder: false, payroll: STRANGER, vaultFactory: VAULT };
  assert.equal(cowClosedReason({ ...on, deployment: real }), null);
  assert.equal(cowClosedReason({ ...on, deployment: { ...real, chainId: 84532 } }), "not_deployed");
  assert.equal(cowClosedReason({ ...on, deployment: real, features: { ...on.features, cowRecurring: false } }), "off");
  assert.equal(cowClosedReason({ ...NETWORKS["base-sepolia"], features: { ...NETWORKS["base-sepolia"].features, cowRecurring: true } }), "testnet");
});
