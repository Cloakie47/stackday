/**
 * Managing running CoW plans: what each still needs from the shared poller allowance, checking an open part's order
 * id before invalidating it, moving USDC that waits in the shed back to the wallet, and Stop all.
 * Pure, tested in manage.test.ts and redteam-agg.test.ts. On-chain checks (ComposableCoW singleOrders) are done by the
 * caller; these functions only take their results.
 *
 * Why USDC can wait in the shed: the poller's pollFunds is permissionless. Anyone can call it once a buy window opens,
 * which moves that buy's USDC from the wallet to the person's shed. If the buy then does not fill (price above the
 * cap, no solver), the USDC stays in the shed. Only the person can move it (the shed obeys its owner only).
 */
import { encodeFunctionData, erc20Abi, hashTypedData } from "viem";
import { COW, COW_CHAIN_ID, composableCowAbi, settlementAbi, type Address, type Hex } from "./constants.ts";
import type { ShedCall } from "./encode.ts";
import type { TwapData } from "./plan.ts";
import type { CowPlan } from "./orders.ts";

const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const ORDER_UID = /^0x[0-9a-fA-F]{112}$/;

/** The schedule fields of a plan this module needs. */
export type PlanTimes = { t0: number; n: number; t: number; span: number };

/** A plan as far as the allowance is concerned. */
export type LivePlan = PlanTimes & { hash: Hex; partSellAmount: bigint; buysDone: number };

/**
 * Buys a plan may still pull: those whose window has not ended yet, less any already filled beyond that.
 * (A part whose window is open and was already pulled counts once more: at most one part too many, never too few.)
 */
export function remainingParts(p: PlanTimes, buysDone: number, nowSec: number): number {
  const window = p.span > 0 ? p.span : p.t;
  let ended = 0;
  for (let k = 0; k < p.n; k++) if (p.t0 + k * p.t + window <= nowSec) ended++;
  return Math.max(0, p.n - Math.max(ended, buysDone));
}

export type AllowancePlan =
  | { mode: "exact"; amount: bigint }
  | { mode: "with_others"; amount: bigint; othersNeed: bigint; others: number }
  | { mode: "add_to_current"; amount: bigint; current: bigint };

/**
 * The poller allowance to set when adding a plan. The allowance is per (wallet, USDC) and shared by every CoW plan of
 * the wallet, so it is set to what all of them still need:
 *   - `others` known (plans checked live on-chain): their remaining parts plus the new plan's total. With none, that is
 *     exactly the new plan's total.
 *   - `others` unknown (CoW's list could not be read): what is approved now plus the new total, so no running plan is
 *     starved. The page then says it adds to what is already approved.
 */
export function allowanceForNewPlan(o: { newTotal: bigint; current: bigint; others: LivePlan[] | undefined; nowSec: number }): AllowancePlan {
  if (o.newTotal <= 0n) throw new Error("plan total must be above zero");
  if (o.others === undefined) return { mode: "add_to_current", amount: o.current + o.newTotal, current: o.current };
  let othersNeed = 0n;
  let others = 0;
  for (const p of o.others) {
    const left = remainingParts(p, p.buysDone, o.nowSec);
    if (left > 0) {
      othersNeed += p.partSellAmount * BigInt(left);
      others++;
    }
  }
  return others === 0 ? { mode: "exact", amount: o.newTotal } : { mode: "with_others", amount: othersNeed + o.newTotal, othersNeed, others };
}

/** Owner address inside a CoW order id (digest 32 bytes | owner 20 | validTo 4). */
export function uidOwner(uid: Hex): Address {
  if (!ORDER_UID.test(uid)) throw new Error("bad order uid");
  return `0x${uid.slice(66, 106)}` as Address;
}

export function uidValidTo(uid: Hex): number {
  if (!ORDER_UID.test(uid)) throw new Error("bad order uid");
  return parseInt(uid.slice(106), 16);
}

const ORDER_TYPES = {
  Order: [
    { name: "sellToken", type: "address" },
    { name: "buyToken", type: "address" },
    { name: "receiver", type: "address" },
    { name: "sellAmount", type: "uint256" },
    { name: "buyAmount", type: "uint256" },
    { name: "validTo", type: "uint32" },
    { name: "appData", type: "bytes32" },
    { name: "feeAmount", type: "uint256" },
    { name: "kind", type: "string" },
    { name: "partiallyFillable", type: "bool" },
    { name: "sellTokenBalance", type: "string" },
    { name: "buyTokenBalance", type: "string" },
  ],
} as const;

export type PartOrderFields = PlanTimes & {
  sellToken: Address;
  buyToken: Address;
  receiver: Address;
  partSellAmount: bigint;
  minPartLimit: bigint;
  appData: Hex;
};

/** Order fields of a plan from CoW's list. */
export function cowPlanFields(p: CowPlan): PartOrderFields {
  return {
    sellToken: p.sellToken,
    buyToken: p.buyToken,
    receiver: p.receiver,
    partSellAmount: BigInt(p.partSellAmount),
    minPartLimit: BigInt(p.minPartLimit),
    appData: p.appData,
    t0: p.t0,
    n: p.n,
    t: p.t,
    span: p.span,
  };
}

/** Order fields of a plan this page just built. */
export function twapFields(d: TwapData): PartOrderFields {
  return { ...d, t0: Number(d.t0), n: Number(d.n), t: Number(d.t), span: Number(d.span) };
}

/** The order id the TWAP handler gives the part whose window ends at `validTo` (GPv2 order digest | owner | validTo). */
export function partOrderUid(p: PartOrderFields, owner: Address, validTo: number): Hex {
  const digest = hashTypedData({
    domain: { name: "Gnosis Protocol", version: "v2", chainId: COW_CHAIN_ID, verifyingContract: COW.settlement },
    types: ORDER_TYPES,
    primaryType: "Order",
    message: {
      sellToken: p.sellToken,
      buyToken: p.buyToken,
      receiver: p.receiver,
      sellAmount: p.partSellAmount,
      buyAmount: p.minPartLimit,
      validTo,
      appData: p.appData,
      feeAmount: 0n,
      kind: "sell",
      partiallyFillable: false,
      sellTokenBalance: "erc20",
      buyTokenBalance: "erc20",
    },
  });
  return `${digest}${owner.slice(2).toLowerCase()}${validTo.toString(16).padStart(8, "0")}` as Hex;
}

/** Valid-to times of every part of a plan (inclusive, as the TWAP handler sets them). */
export function partValidTos(p: PlanTimes): number[] {
  const window = p.span > 0 ? p.span : p.t;
  return Array.from({ length: p.n }, (_, k) => p.t0 + k * p.t + window - 1);
}

/**
 * True when `uid` is one of this plan's own part orders, owned by this shed. An order id from CoW's list is only
 * invalidated when this holds, so a wrong id can never be sent (and could never make a cancel fail).
 */
export function isPlanPart(uid: Hex | undefined, p: PartOrderFields, shed: Address): boolean {
  if (!uid || !ORDER_UID.test(uid)) return false;
  if (uidOwner(uid).toLowerCase() !== shed.toLowerCase()) return false;
  const validTo = uidValidTo(uid);
  if (!partValidTos(p).includes(validTo)) return false;
  return partOrderUid(p, shed, validTo).toLowerCase() === uid.toLowerCase();
}

const call = (target: Address, callData: Hex, allowFailure = false): ShedCall => ({ target, value: 0n, callData, allowFailure, isDelegateCall: false });

/**
 * The shed sends `amount` of `token` back to the wallet. A shed call carries fixed calldata, so the amount is the
 * balance read right before signing. On its own (Move back) it must succeed, so a changed balance shows the wallet's
 * clear "transfer amount exceeds balance" error; inside Cancel and Stop all it is best effort (see endPlansShedCalls).
 */
export function sweepCall(token: Address, to: Address, amount: bigint, allowFailure = false): ShedCall {
  if (amount <= 0n) throw new Error("nothing to move");
  return call(token, encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, amount] }), allowFailure);
}

export type StopTarget = { hash: Hex; openPartUid?: Hex };

/**
 * The shed's calls that end plans: `remove` each one in ComposableCoW (no more parts, and pollFunds then reverts
 * OrderNotLive), invalidate its open part (best effort: allowFailure, so a part that already settled or expired
 * cannot fail the batch), then move the shed's USDC back to the wallet. The move back is best effort too: if a part
 * fills between reading the balance and the transaction, the shed holds less, and the plans must still end. The page
 * re-reads the shed after the receipt before saying what moved. Used by Cancel (one plan) and Stop all.
 */
export function endPlansShedCalls(o: { targets: StopTarget[]; sweep?: { token: Address; to: Address; amount: bigint } }): ShedCall[] {
  const calls: ShedCall[] = [];
  for (const t of o.targets) {
    if (!BYTES32.test(t.hash)) throw new Error("order hash must be bytes32");
    calls.push(call(COW.composableCow, encodeFunctionData({ abi: composableCowAbi, functionName: "remove", args: [t.hash] })));
  }
  for (const t of o.targets) {
    if (!t.openPartUid) continue;
    if (!ORDER_UID.test(t.openPartUid)) throw new Error("bad order uid");
    calls.push(call(COW.settlement, encodeFunctionData({ abi: settlementAbi, functionName: "invalidateOrder", args: [t.openPartUid] }), true));
  }
  if (o.sweep && o.sweep.amount > 0n) calls.push(sweepCall(o.sweep.token, o.sweep.to, o.sweep.amount, true));
  return calls;
}

export type Candidate = { hash: Hex; fields?: PartOrderFields; plan?: CowPlan };

/** Candidates from every source (the chain's own logs, CoW's list, this session), one per order hash. Fields from the chain win. */
export function mergeCandidates(...lists: Candidate[][]): Candidate[] {
  const out = new Map<string, Candidate>();
  for (const list of lists)
    for (const c of list) {
      const k = c.hash.toLowerCase();
      const prev = out.get(k);
      out.set(k, { hash: prev?.hash ?? c.hash, fields: prev?.fields ?? c.fields, plan: prev?.plan ?? c.plan });
    }
  for (const c of out.values()) if (!c.fields && c.plan) c.fields = cowPlanFields(c.plan);
  return [...out.values()];
}

/**
 * Plans Stop all removes: every candidate ComposableCoW still holds for the shed (`live`, from singleOrders), whatever
 * CoW's list says about how many buys are done. Removing a plan with nothing left is harmless.
 */
export function stopTargets(candidates: Candidate[], live: Set<string>): Candidate[] {
  return mergeCandidates(candidates).filter((c) => live.has(c.hash.toLowerCase()));
}

/**
 * Live plans for the approval count: held by ComposableCoW and with windows still to come by time alone. CoW's list
 * of filled buys is not used (it can over-report and starve a plan); a window open right now counts once more.
 */
export function liveForAllowance(candidates: Candidate[], live: Set<string>, nowSec: number): LivePlan[] {
  const out: LivePlan[] = [];
  for (const c of stopTargets(candidates, live)) {
    if (!c.fields) continue;
    const p: LivePlan = { ...c.fields, hash: c.hash, buysDone: 0 };
    if (remainingParts(p, 0, nowSec) > 0) out.push(p);
  }
  return out;
}

/** What Stop all did, in plain words. */
export function stopAllMessage(o: { removed: number; sweptUsdc: string | null; allowanceCleared: boolean; listUnknown?: boolean }): string {
  // sweptUsdc must be what really left the shed (read after the receipt), not what was asked for.
  const parts: string[] = [];
  if (o.removed > 0) parts.push(`ended ${o.removed} CoW ${o.removed === 1 ? "plan" : "plans"}`);
  if (o.allowanceCleared) parts.push("set CoW Protocol's allowance to zero");
  if (o.sweptUsdc) parts.push(`moved ${o.sweptUsdc} USDC back to your wallet`);
  const note = o.listUnknown
    ? " Your full plan history could not be read from the chain, so an older plan not shown here may still exist; it cannot take USDC unless you approve CoW Protocol again."
    : "";
  if (parts.length === 0) return `Nothing to stop: no CoW plan, allowance or waiting USDC was found.${note}`;
  const text = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  return `Done: ${text}. No CoW buy can take USDC from your wallet now.${note}`;
}
