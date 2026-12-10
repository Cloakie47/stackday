/**
 * AI red-team tests for CoW recurring buys (docs/audits/2026-12-10-aggregation/redteam.md). Each control has an
 * attack and a normal-use test. On-chain behaviour (permissionless pollFunds, cancel, Stop all) was tested on an anvil
 * fork of Base; see the report. Tests named "FINDING" pin today's behaviour so a fix shows up here: flip them then.
 * M-2, M-3, L-4, L-5 and L-6 are fixed; their tests are named "FIXED" and prove the fix.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeAbiParameters, decodeFunctionData, encodeFunctionData, keccak256, stringToBytes } from "viem";
import { APP_CODE, COW, MAX_UINT256, pollerAbi, type Address, type Hex } from "./constants.ts";
import { appDataHash, buildAppData, parseOwnAppData, pollFundsCalldata, stringifyDeterministic } from "./appData.ts";
import { TWAP_STRUCT, approvePollerCall, cancelShedCalls, conditionalOrderId, shedTx, stopAllCall } from "./encode.ts";
import { MIN_RECURRING_USDC, buildPlan, pollerAllowanceFor, type PlanInput } from "./plan.ts";
import { allowanceForNewPlan, cowPlanFields, endPlansShedCalls, isPlanPart, partOrderUid, partValidTos, stopAllMessage, uidOwner } from "./manage.ts";
import { cowClosedReason } from "./gate.ts";
import { composableCowAbi, settlementAbi } from "./constants.ts";
import { MIN_RECURRING_USDC as ACTIONS_MIN } from "../actions.ts";
import { prepareTwap } from "./prepare.ts";
import { createCowService, type CowDeps } from "./server.ts";
import { uploadAndConfirmAppData } from "./client.ts";
import { ownPlans, type CowPlan } from "./orders.ts";
import { accountKind, canUseCowRecurring } from "./wallet.ts";
import { buildPlan as chatPlan } from "../chat/buildCalls.ts";
import { ctx as chatCtx } from "../chat/test-fixtures.ts";
import { pilotRefusal } from "../pilot.ts";
import { NETWORKS } from "../network.ts";
import BASE_PLACEHOLDER from "../test-fixtures/base-placeholder.json" with { type: "json" };

const ACCOUNT = "0xbF49B454818783D12Bf4f3375ff17C59015e66Cb" as Address;
const SHED = "0x1479044887c2C31706E4EB4a8d5cBCB51a861ebf" as Address;
const VAULT = "0x2222222222222222222222222222222222222222" as Address;
const STRANGER = "0x0000000000000000000000000000000000bad001" as Address;
const AAPL = "0xb200000000000000000000C2e324d24d7eEcd1fb" as Address;
const ID = "0xb8084eb38ab2ec513753caf008ed35a9891a1c990351704af370c65ed5bd4bd0" as Hex;
const NOW = Date.UTC(2026, 11, 10, 15, 0, 0) / 1000;

const input = (o: Partial<PlanInput> = {}): PlanInput => ({
  sellToken: COW.usdc,
  buyToken: AAPL,
  tokenDecimals: 8,
  receiver: VAULT,
  perBuy: 5_000_000n,
  intervalDays: 7,
  weeks: 12,
  day: 1,
  nowSec: NOW,
  referencePrice: 250_00000000n,
  ...o,
});

const prepared = () => {
  const r = buildPlan(input());
  assert.ok(r.ok);
  return { plan: r.plan, p: prepareTwap({ account: ACCOUNT, shed: SHED, plan: r.plan, salt: ("0x" + "42".repeat(32)) as Hex, shedNeedsRelayerApproval: true }) };
};

/* C-1 app data: only our document --------------------------------------------------------------------------- */

test("C-1 attack: any change to the document (extra hook, other target, partner fee, other appCode, spacing, order) is refused", () => {
  const { fullAppData } = buildAppData({ scheduleId: ID, slippageBips: 1500 });
  const doc = JSON.parse(fullAppData);
  const variants: unknown[] = [];
  const v1 = structuredClone(doc);
  v1.metadata.hooks.pre.push({ callData: "0xa9059cbb", dappId: "x", gasLimit: "1", target: STRANGER });
  variants.push(v1);
  const v2 = structuredClone(doc);
  v2.metadata.hooks.pre[0].target = STRANGER;
  variants.push(v2);
  const v3 = structuredClone(doc);
  v3.metadata.partnerFee = { bps: 50, recipient: STRANGER };
  variants.push(v3);
  const v4 = structuredClone(doc);
  v4.appCode = "Stackday2";
  variants.push(v4);
  const v5 = structuredClone(doc);
  v5.metadata.hooks.post = [{ callData: pollFundsCalldata(ID), dappId: "x", gasLimit: "1", target: COW.poller }];
  variants.push(v5);
  const v6 = structuredClone(doc);
  v6.metadata.hooks.pre[0].callData = encodeFunctionData({ abi: pollerAbi, functionName: "schedules", args: [ID] });
  variants.push(v6);
  for (const v of variants) assert.equal(parseOwnAppData(stringifyDeterministic(v as Parameters<typeof stringifyDeterministic>[0])), null, JSON.stringify(v).slice(0, 120));
  assert.equal(parseOwnAppData(JSON.stringify(doc, null, 1)), null, "whitespace");
  assert.equal(parseOwnAppData(fullAppData + " "), null, "trailing space");
  assert.equal(parseOwnAppData(fullAppData.replace(`"appCode":"${APP_CODE}","environment":"production"`, `"environment":"production","appCode":"${APP_CODE}"`)), null, "key order");
  assert.equal(parseOwnAppData({ fullAppData }), null, "not a string");
  assert.equal(parseOwnAppData("x".repeat(3_000)), null, "too long");
});

test("C-1 control: our own document is accepted and its hash is keccak256 of the exact string", () => {
  const d = buildAppData({ scheduleId: ID, slippageBips: 1500 });
  assert.deepEqual(parseOwnAppData(d.fullAppData), { scheduleId: ID, slippageBips: 1500 });
  assert.equal(d.hash, keccak256(stringToBytes(d.fullAppData)));
});

/* C-2 upload integrity ------------------------------------------------------------------------------------- */

function fakeCow(handler: (url: string, method: string, body?: string) => { status: number; json: unknown }) {
  let t = 1_000_000;
  const calls: { url: string; method: string }[] = [];
  const deps: CowDeps = {
    now: () => t,
    async fetchJson(url, init) {
      calls.push({ url, method: init.method ?? "GET" });
      return handler(url, init.method ?? "GET", init.body);
    },
  };
  return { svc: createCowService(deps), calls, advance: (ms: number) => (t += ms) };
}

test("C-2 attack: CoW stores something else under the hash, or the browser is told a different hash; nothing confirms", async () => {
  const d = buildAppData({ scheduleId: ID, slippageBips: 1500 });
  const other = buildAppData({ scheduleId: ("0x" + "11".repeat(32)) as Hex, slippageBips: 1500 });
  // Upstream answers the readback with another (valid) document: refused, and not cached.
  const s = fakeCow((url, method) => (method === "PUT" ? { status: 201, json: {} } : { status: 200, json: { fullAppData: other.fullAppData } }));
  const r = await s.svc.uploadAppData({ fullAppData: d.fullAppData }, "c");
  assert.notEqual(r.status, 200);
  const r2 = await s.svc.uploadAppData({ fullAppData: d.fullAppData }, "c");
  assert.notEqual(r2.status, 200);
  assert.equal(s.calls.filter((c) => c.method === "PUT").length, 2, "a failed upload is tried again, not served from cache");
  // A visitor-supplied hash is ignored: the server hashes the document itself.
  const ok = fakeCow((url, method) => (method === "PUT" ? { status: 201, json: {} } : { status: 200, json: { fullAppData: d.fullAppData } }));
  const r3 = await ok.svc.uploadAppData({ fullAppData: d.fullAppData, hash: other.hash }, "c");
  assert.equal(r3.body.hash, d.hash);
  assert.ok(ok.calls.every((c) => c.url.endsWith(d.hash)));
  // The browser refuses when the proxy answers with another hash or another document.
  const lying = (async (u: string, init?: RequestInit) =>
    new Response(JSON.stringify(init?.method === "PUT" ? { ok: true, confirmed: true, hash: other.hash } : { ok: true, fullAppData: d.fullAppData }), { status: 200 })) as typeof fetch;
  await assert.rejects(uploadAndConfirmAppData(d.fullAppData, d.hash, lying));
  const swapped = (async (u: string, init?: RequestInit) =>
    new Response(JSON.stringify(init?.method === "PUT" ? { ok: true, confirmed: true, hash: d.hash } : { ok: true, fullAppData: other.fullAppData }), { status: 200 })) as typeof fetch;
  await assert.rejects(uploadAndConfirmAppData(d.fullAppData, d.hash, swapped));
});

test("C-2 control: a stored and read-back document confirms in the browser", async () => {
  const d = buildAppData({ scheduleId: ID, slippageBips: 1500 });
  const good = (async (u: string, init?: RequestInit) =>
    new Response(JSON.stringify(init?.method === "PUT" ? { ok: true, confirmed: true, hash: d.hash } : { ok: true, fullAppData: d.fullAppData }), { status: 200 })) as typeof fetch;
  await uploadAndConfirmAppData(d.fullAppData, d.hash, good);
});

/* C-3 what gets signed: receiver, appData, schedule -------------------------------------------------------- */

test("C-3 attack: the order cannot point at another receiver or app data without changing its hash", () => {
  const { p } = prepared();
  const [twap] = decodeAbiParameters(TWAP_STRUCT, p.params.staticInput);
  assert.equal(twap.receiver, VAULT);
  assert.equal(twap.appData, p.appData.hash);
  // The app data names this plan's own schedule id.
  assert.deepEqual(parseOwnAppData(p.appData.fullAppData)?.scheduleId, p.scheduleId);
  const evil = prepareTwap({ account: ACCOUNT, shed: SHED, plan: { ...prepared().plan, receiver: STRANGER }, salt: ("0x" + "42".repeat(32)) as Hex, shedNeedsRelayerApproval: true });
  assert.notEqual(evil.orderHash, p.orderHash);
  assert.notEqual(conditionalOrderId({ ...p.params, staticInput: evil.params.staticInput }), p.orderHash);
  // A plan without a vault is refused before anything is built.
  assert.equal(buildPlan(input({ receiver: "0x0000000000000000000000000000000000000000" as Address })).ok, false);
});

test("C-3 control: the shed's calls register the schedule for this wallet and shed, then create the same order", () => {
  const { p } = prepared();
  const reg = decodeFunctionData({ abi: pollerAbi, data: p.shedCalls[0].callData });
  const s = (reg.args as readonly [{ funder: Address; owner: Address; staticInput: Hex }])[0];
  assert.equal(s.funder, ACCOUNT);
  assert.equal(s.owner, SHED);
  assert.equal(s.staticInput, p.params.staticInput);
  assert.ok(p.shedCalls.every((c) => c.allowFailure === false && c.isDelegateCall === false && c.value === 0n));
});

/* C-4 approvals -------------------------------------------------------------------------------------------- */

test("C-4 attack: an unlimited or zero poller approval is refused by the encoder", () => {
  assert.throws(() => approvePollerCall(COW.usdc, MAX_UINT256, "x"));
  assert.throws(() => approvePollerCall(COW.usdc, MAX_UINT256 / 2n, "x"));
  assert.throws(() => approvePollerCall(COW.usdc, 0n, "x"));
});

test("C-4 control: the wallet approves exactly the plan total when it has no other plan", () => {
  const { plan } = prepared();
  assert.equal(plan.total, 5_000_000n * plan.n);
  assert.equal(pollerAllowanceFor(7_000_000n, plan.total, false), plan.total);
  assert.equal(pollerAllowanceFor(7_000_000n, plan.total, true), 7_000_000n + plan.total);
  assert.equal(pollerAllowanceFor(7_000_000n, plan.total, undefined), 7_000_000n + plan.total);
});

test("C-4 FINDING (I-4): the shed's approval to the CoW vault relayer is unlimited (as in CoW Swap)", () => {
  const { p } = prepared();
  const appr = decodeFunctionData({ abi: [{ type: "function", name: "approve", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }], stateMutability: "nonpayable" }] as const, data: p.shedCalls[1].callData });
  assert.equal(appr.args[0], COW.vaultRelayer);
  assert.equal(appr.args[1], MAX_UINT256);
});

/* C-5 Stop all and the shared allowance --------------------------------------------------------------------- */

const row = (o: Partial<CowPlan> = {}): CowPlan => ({
  eventId: "1",
  hash: ("0x" + "aa".repeat(32)) as Hex,
  owner: SHED,
  resolvedOwner: ACCOUNT,
  status: "Active",
  sellToken: COW.usdc,
  buyToken: AAPL,
  receiver: VAULT,
  partSellAmount: "5000000",
  minPartLimit: "1",
  t0: NOW + 3_600,
  n: 4,
  t: 604_800,
  span: 14_400,
  appData: ("0x" + "bb".repeat(32)) as Hex,
  executedSellAmount: "0",
  executedBuyAmount: "0",
  partOrdersCount: 0,
  createdAt: NOW,
  ...o,
});

const erc20 = [{ type: "function", name: "transfer", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }], stateMutability: "nonpayable" }] as const;

test("C-5 FIXED (M-3): Stop all ends every live plan in the same transaction, so a later approval cannot restart them", () => {
  const a = row();
  const b = row({ eventId: "2", hash: ("0x" + "ab".repeat(32)) as Hex });
  const uid = partOrderUid(cowPlanFields(a), SHED, partValidTos(cowPlanFields(a))[0]);
  const calls = endPlansShedCalls({ targets: [{ hash: a.hash, openPartUid: uid }, { hash: b.hash }], sweep: { token: COW.usdc, to: ACCOUNT, amount: 10_000_000n } });
  // remove(a), remove(b), invalidate a's open buy (best effort), move the shed's USDC back.
  assert.deepEqual(calls.map((c) => c.target), [COW.composableCow, COW.composableCow, COW.settlement, COW.usdc]);
  assert.deepEqual(calls.map((c) => decodeFunctionData({ abi: [...composableCowAbi, ...settlementAbi, ...erc20], data: c.callData }).functionName), ["remove", "remove", "invalidateOrder", "transfer"]);
  assert.deepEqual(calls.map((c) => c.allowFailure), [false, false, true, true]);
  assert.deepEqual(decodeFunctionData({ abi: erc20, data: calls[3].callData }).args, [ACCOUNT, 10_000_000n]);
  // After Stop all the removed plans are no longer in ComposableCoW, so a new plan sees no others: exact total.
  assert.deepEqual(allowanceForNewPlan({ newTotal: 20_000_000n, current: 0n, others: [], nowSec: NOW }), { mode: "exact", amount: 20_000_000n });
  // The message says what happened.
  assert.equal(
    stopAllMessage({ removed: 2, sweptUsdc: "10", allowanceCleared: true }),
    "Done: ended 2 CoW plans, set CoW Protocol's allowance to zero and moved 10 USDC back to your wallet. No CoW buy can take USDC from your wallet now.",
  );
  assert.match(stopAllMessage({ removed: 0, sweptUsdc: null, allowanceCleared: true, listUnknown: true }), /could not be read/);
});

test("C-6 FIXED (L-6): the allowance is exactly what the live plans still need plus the new total, not leftovers", () => {
  // A live plan with 4 buys of 5 USDC, the first window already over: it still needs 3 buys (15 USDC).
  const live = { ...cowPlanFields(row({ t0: NOW - 20_000 })), hash: row().hash, buysDone: 0 };
  const a = allowanceForNewPlan({ newTotal: 20_000_000n, current: 37_000_000n, others: [live], nowSec: NOW });
  assert.deepEqual(a, { mode: "with_others", amount: 35_000_000n, othersNeed: 15_000_000n, others: 1 });
  // A finished plan needs nothing: exact.
  const done = { ...live, t0: NOW - 10 * 604_800 };
  assert.deepEqual(allowanceForNewPlan({ newTotal: 20_000_000n, current: 37_000_000n, others: [done], nowSec: NOW }), { mode: "exact", amount: 20_000_000n });
  // The list could not be read: the total is added to what is approved, and the page says so.
  assert.deepEqual(allowanceForNewPlan({ newTotal: 20_000_000n, current: 7_000_000n, others: undefined, nowSec: NOW }), { mode: "add_to_current", amount: 27_000_000n, current: 7_000_000n });
});

test("C-7 FIXED (L-5): an open-order id is only invalidated when it is this plan's own part, owned by this shed", () => {
  const f = cowPlanFields(row());
  const good = partOrderUid(f, SHED, partValidTos(f)[1]);
  assert.equal(uidOwner(good).toLowerCase(), SHED.toLowerCase());
  assert.equal(isPlanPart(good, f, SHED), true);
  // Another owner, another plan's order, a validTo that is not one of the plan's, junk, nothing.
  assert.equal(isPlanPart(partOrderUid(f, STRANGER, partValidTos(f)[1]), f, SHED), false);
  assert.equal(isPlanPart(good, { ...f, minPartLimit: 2n }, SHED), false);
  assert.equal(isPlanPart(partOrderUid(f, SHED, partValidTos(f)[1] + 1), f, SHED), false);
  assert.equal(isPlanPart(("0x" + "cd".repeat(56)) as Hex, f, SHED), false);
  assert.equal(isPlanPart(undefined, f, SHED), false);
  // Even a passed id can never fail the cancel: the invalidation is allowFailure.
  const calls = cancelShedCalls(row().hash, good);
  assert.equal(calls[1].allowFailure, true);
  assert.equal(calls[0].allowFailure, false);
});

test("C-11 FIXED (M-2): Cancel moves USDC waiting in the shed back to the wallet in the same transaction", () => {
  const calls = cancelShedCalls(row().hash, undefined, { token: COW.usdc, to: ACCOUNT, amount: 5_000_000n });
  assert.deepEqual(calls.map((c) => c.target), [COW.composableCow, COW.usdc]);
  assert.deepEqual(decodeFunctionData({ abi: erc20, data: calls[1].callData }).args, [ACCOUNT, 5_000_000n]);
  // No sweep when nothing waits.
  assert.equal(cancelShedCalls(row().hash, undefined, { token: COW.usdc, to: ACCOUNT, amount: 0n }).length, 1);
});

test("G-2 FIXED (L-4): the CoW proxy answers not_deployed on a mainnet build before deployment", () => {
  // Before the deploy the mainnet file was a placeholder (kept as a fixture): the closed reason is not_deployed.
  const base = { ...NETWORKS.base, deployment: BASE_PLACEHOLDER };
  assert.equal(cowClosedReason({ ...base, features: { ...base.features, cowRecurring: true } }), "not_deployed");
  assert.equal(cowClosedReason({ ...base, features: { ...base.features, cowRecurring: false } }), "off");
  assert.equal(cowClosedReason(NETWORKS["base-sepolia"]), "testnet");
});

test("C-5 control: Stop all is approve(poller, 0) and cancel removes the order (and invalidates an open part)", () => {
  const s = stopAllCall(COW.usdc);
  assert.deepEqual([s.functionName, s.args[0], s.args[1]], ["approve", COW.poller, 0n]);
  const calls = cancelShedCalls(("0x" + "aa".repeat(32)) as Hex, ("0x" + "cd".repeat(56)) as Hex);
  assert.equal(calls[0].target, COW.composableCow);
  assert.equal(calls[1].target, COW.settlement);
  assert.throws(() => cancelShedCalls("0x1234" as Hex));
  assert.throws(() => cancelShedCalls(("0x" + "aa".repeat(32)) as Hex, "0x1234" as Hex));
});

test("C-5 attack: a plan placed by someone else's shed, or a Safe's own TWAP, is not listed as the wallet's", () => {
  assert.equal(ownPlans([row({ owner: STRANGER })], ACCOUNT, SHED).length, 0);
  assert.equal(ownPlans([row({ owner: ACCOUNT })], ACCOUNT, SHED).length, 0);
  assert.equal(ownPlans([row({ resolvedOwner: STRANGER })], ACCOUNT, SHED).length, 0);
  assert.equal(ownPlans([row()], ACCOUNT, SHED).length, 1);
});

/* C-6 smart wallet detection ------------------------------------------------------------------------------- */

test("C-6 attack: contract wallets (Safe proxy, Coinbase Smart Wallet proxy, any other code) are refused", () => {
  const safeProxy = "0x608060405273ffffffffffffffffffffffffffffffffffffffff600054167fa619486e";
  const cbsw = "0x363d3d373d3d363d7f360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc545af43d6000803e6038573d6000fd5b3d6000f3";
  for (const code of [safeProxy, cbsw, "0x00ff", "0xef01"]) assert.equal(canUseCowRecurring(accountKind(code, ACCOUNT)), false, code);
});

test("C-6 control: plain wallets and EIP-7702 delegated wallets are allowed", () => {
  for (const code of [undefined, null, "0x", "0x0", "0x00"]) assert.equal(accountKind(code, ACCOUNT), "eoa");
  assert.equal(accountKind("0xef0100" + "63c0c19a282a1b52b07dd5a65b58948a07dae32b", ACCOUNT), "eip7702");
});

/* C-7 proxy server: input validation, no open proxy --------------------------------------------------------- */

test("C-7 attack: bad owner, event id or hash never reach CoW; GraphQL text is fixed", async () => {
  const s = fakeCow(() => ({ status: 200, json: { data: { twapOrders: { items: [] }, partOrders: { items: [] } } } }));
  for (const owner of ["0x123", "abc", `${ACCOUNT}"}`, { toString: () => ACCOUNT }]) assert.equal((await s.svc.plans(owner, "c")).status, 400);
  for (const id of ["1 OR 1=1", "-1", "1e5", "0x10", "1".repeat(101)]) assert.equal((await s.svc.parts(id, "c")).status, 400, id);
  for (const h of ["0x12", ID + "00", "../app_data"]) assert.equal((await s.svc.getAppData(h, "c")).status, 400, h);
  assert.equal(s.calls.length, 0);
});

test("C-7 control: a checked owner is queried at CoW's indexer only", async () => {
  const s = fakeCow(() => ({ status: 200, json: { data: { twapOrders: { items: [] } } } }));
  assert.equal((await s.svc.plans(ACCOUNT, "c")).status, 200);
  assert.deepEqual(s.calls.map((c) => c.url), ["https://programmatic-orders.cow.fi/graphql"]);
});

/* C-8 the 5 USDC minimum on every recurring path ------------------------------------------------------------ */

test("C-8 attack: 4.99 USDC is refused on the CoW plan and in the chat card", () => {
  assert.equal(buildPlan(input({ perBuy: 4_999_999n })).ok, false);
  const r = chatPlan({ action: "recurring_buy", params: { asset: "mNVDA", usdc: "4.99", every: "weekly", weeks: 12 } }, chatCtx());
  assert.equal(r.ok, false);
});

test("C-8 control: one constant, 5 USDC, accepted on both", () => {
  assert.equal(MIN_RECURRING_USDC, ACTIONS_MIN);
  assert.equal(MIN_RECURRING_USDC, 5_000_000n);
  assert.equal(buildPlan(input({ perBuy: 5_000_000n })).ok, true);
  assert.equal(chatPlan({ action: "recurring_buy", params: { asset: "mNVDA", usdc: "5", every: "weekly", weeks: 12 } }, chatCtx()).ok, true);
});

/* C-9 app data hash helper --------------------------------------------------------------------------------- */

test("C-9 attack and control: a document that does not hash to the key is never trusted on lookup", async () => {
  const d = buildAppData({ scheduleId: ID, slippageBips: 1500 });
  const bad = fakeCow(() => ({ status: 200, json: { fullAppData: d.fullAppData + " " } }));
  assert.notEqual((await bad.svc.getAppData(d.hash, "c")).status, 200);
  const good = fakeCow(() => ({ status: 200, json: { fullAppData: d.fullAppData } }));
  const g = await good.svc.getAppData(d.hash, "c");
  assert.equal(g.status, 200);
  assert.equal(appDataHash(String(g.body.fullAppData)), d.hash);
});

/* C-10 pilot pause ---------------------------------------------------------------------------------------------- */

const pausedMainnet = { ...NETWORKS.base, pilot: { walletDebtCapUsdc: 100_000_000n, maxCapBps: 5000n, paused: true } };

test("C-10 FINDING (I-5): with the pilot paused, the shared send check (pilotRefusal) does not know the CoW setup calls; only the card's own check stops a new plan", () => {
  const { plan, p } = prepared();
  const setup = [approvePollerCall(COW.usdc, plan.total, "approve"), shedTx(SHED, false, p.shedCalls, "setup")];
  assert.equal(pilotRefusal(setup, pausedMainnet), null);
});

test("C-10 control: with the pilot paused, Cancel and Stop all are still allowed, as the card says", () => {
  assert.equal(pilotRefusal([stopAllCall(COW.usdc)], pausedMainnet), null);
  assert.equal(pilotRefusal([shedTx(SHED, true, cancelShedCalls(("0x" + "aa".repeat(32)) as Hex), "cancel")], pausedMainnet), null);
  // The same check does stop SipRouter buys while paused (the path the pause was written for).
  assert.notEqual(pilotRefusal([{ functionName: "invest", args: [] }], pausedMainnet), null);
});
