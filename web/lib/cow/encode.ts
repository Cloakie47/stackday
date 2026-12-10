/**
 * Encoders for the CoW recurring-buy transactions. Pure, viem only, unit tested in encode.test.ts and cross-checked
 * against @cowprotocol/sdk-composable 1.8.20 and @cowprotocol/sdk-cow-shed 0.6.12.
 *
 * Setup (one transaction from the wallet, CoW Swap's placeEoaTwapOrder):
 *   shed.registerFromShed on the poller -> shed approves the vault relayer -> ComposableCoW.create(params, dispatch)
 * sent through the shed factory's `executeOwnHooks` (deploys the shed on first use) or, once the shed exists, through
 * the shed's own `trustedExecuteHooks`. The wallet approves the poller separately for exactly what the plan spends.
 */
import { encodeAbiParameters, encodeFunctionData, erc20Abi, keccak256, toHex } from "viem";
import {
  COW,
  MAX_UINT256,
  POLLER_INITIAL_AUTH_EPOCH,
  composableCowAbi,
  pollerAbi,
  shedAbi,
  shedFactoryAbi,
  type Address,
  type Hex,
} from "./constants.ts";
import type { TwapData } from "./plan.ts";
import { endPlansShedCalls } from "./manage.ts";

export const TWAP_STRUCT = [
  {
    type: "tuple",
    components: [
      { name: "sellToken", type: "address" },
      { name: "buyToken", type: "address" },
      { name: "receiver", type: "address" },
      { name: "partSellAmount", type: "uint256" },
      { name: "minPartLimit", type: "uint256" },
      { name: "t0", type: "uint256" },
      { name: "n", type: "uint256" },
      { name: "t", type: "uint256" },
      { name: "span", type: "uint256" },
      { name: "appData", type: "bytes32" },
    ],
  },
] as const;

const PARAMS_STRUCT = [
  {
    type: "tuple",
    components: [
      { name: "handler", type: "address" },
      { name: "salt", type: "bytes32" },
      { name: "staticInput", type: "bytes" },
    ],
  },
] as const;

/** ComposableCoW's ConditionalOrderParams. */
export type ConditionalOrderParams = { handler: Address; salt: Hex; staticInput: Hex };

/** The poller's Schedule struct. */
export type Schedule = { handler: Address; authEpoch: bigint; funder: Address; owner: Address; salt: Hex; staticInput: Hex };

/** One call the shed makes. */
export type ShedCall = { target: Address; value: bigint; callData: Hex; allowFailure: boolean; isDelegateCall: boolean };

const isBytes32 = (h: string) => /^0x[0-9a-fA-F]{64}$/.test(h);

/** A fresh random 32-byte salt (a new one per plan keeps plans on distinct schedule ids). */
export function randomSalt(): Hex {
  const b = new Uint8Array(32);
  crypto.getRandomValues(b);
  return toHex(b);
}

export const encodeTwapStaticInput = (d: TwapData): Hex => encodeAbiParameters(TWAP_STRUCT, [d]);

export function twapParams(d: TwapData, salt: Hex): ConditionalOrderParams {
  if (!isBytes32(salt)) throw new Error("salt must be bytes32");
  return { handler: COW.twapHandler, salt, staticInput: encodeTwapStaticInput(d) };
}

/** ComposableCoW's order hash (`singleOrders` key, used by `remove`): keccak256(abi.encode(params)). */
export const conditionalOrderId = (p: ConditionalOrderParams): Hex => keccak256(encodeAbiParameters(PARAMS_STRUCT, [p]));

/** The poller's appData-independent schedule id: keccak256(abi.encode(funder, handler, owner, salt)). */
export function scheduleId(s: { funder: Address; handler: Address; owner: Address; salt: Hex }): Hex {
  return keccak256(
    encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }, { type: "bytes32" }], [s.funder, s.handler, s.owner, s.salt]),
  );
}

const call = (target: Address, callData: Hex): ShedCall => ({ target, value: 0n, callData, allowFailure: false, isDelegateCall: false });

export type SetupInput = {
  account: Address;
  shed: Address;
  params: ConditionalOrderParams;
  sellToken: Address;
  /** False when the shed's vault relayer allowance already covers a part. */
  shedNeedsRelayerApproval: boolean;
};

/**
 * The shed's calls, in CoW Swap's order (getEoaTwapOrderShedCalls): register the schedule, approve the vault relayer,
 * create the order. None may fail, so a skipped create can never leave a registered, approved schedule behind.
 *
 * The shed's relayer approval is unlimited, as CoW Swap does: the shed only ever holds the one part the poller moved
 * in during that part's own settlement, and every plan of this wallet shares it. The wallet's own approval (to the
 * poller) is the bounded one.
 */
export function setupShedCalls(i: SetupInput): ShedCall[] {
  const schedule: Schedule = {
    handler: i.params.handler,
    authEpoch: POLLER_INITIAL_AUTH_EPOCH,
    funder: i.account,
    owner: i.shed,
    salt: i.params.salt,
    staticInput: i.params.staticInput,
  };
  const calls: ShedCall[] = [call(COW.poller, encodeFunctionData({ abi: pollerAbi, functionName: "registerFromShed", args: [schedule] }))];
  if (i.shedNeedsRelayerApproval) {
    calls.push(call(i.sellToken, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [COW.vaultRelayer, MAX_UINT256] })));
  }
  // `create` (not createWithContext): t0 is an explicit time, so the TWAP never reads the cabinet.
  calls.push(call(COW.composableCow, encodeFunctionData({ abi: composableCowAbi, functionName: "create", args: [i.params, true] })));
  return calls;
}

/** A contract call in the shape lib/useTx.ts takes. */
export type ContractCall = { label: string; address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[] };

/** The setup transaction: through the factory the first time, then straight to the shed (buildEoaTwapTrustedExecuteTx). */
export function shedTx(shed: Address, shedDeployed: boolean, calls: ShedCall[], label: string): ContractCall {
  return shedDeployed
    ? { label, address: shed, abi: shedAbi, functionName: "trustedExecuteHooks", args: [calls] }
    : { label, address: COW.shedFactory, abi: shedFactoryAbi, functionName: "executeOwnHooks", args: [calls] };
}

/** Raw calldata of `shedTx`, for simulation scripts and tests. */
export function shedTxData(shedDeployed: boolean, calls: ShedCall[]): Hex {
  return shedDeployed
    ? encodeFunctionData({ abi: shedAbi, functionName: "trustedExecuteHooks", args: [calls] })
    : encodeFunctionData({ abi: shedFactoryAbi, functionName: "executeOwnHooks", args: [calls] });
}

/**
 * Cancelling a plan, as CoW Swap's cancelEoaTwapOrder: the shed removes the order from ComposableCoW (no more parts,
 * and the poller's pollFunds then reverts OrderNotLive, so no more USDC can be pulled) and, if a part is open in the
 * order book, invalidates it in the settlement contract. The invalidation is best effort (allowFailure), so an order id
 * that already settled, expired or is wrong can never make the cancel fail; the page also only passes an id it has
 * checked (lib/cow/manage.ts isPlanPart). With `sweep`, USDC waiting in the shed is moved back to the wallet in the
 * same transaction. Needs the shed to exist (it does once a plan was created).
 */
export function cancelShedCalls(orderHash: Hex, openPartUid?: Hex, sweep?: { token: Address; to: Address; amount: bigint }): ShedCall[] {
  if (!isBytes32(orderHash)) throw new Error("order hash must be bytes32");
  if (openPartUid !== undefined && !/^0x[0-9a-fA-F]{112}$/.test(openPartUid)) throw new Error("bad order uid");
  return endPlansShedCalls({ targets: [{ hash: orderHash, openPartUid }], sweep });
}

/**
 * The wallet withdraws the poller's allowance. Part of "Stop all CoW buys", which also ends every live plan in the
 * shed (lib/cow/manage.ts endPlansShedCalls): an allowance of zero alone is only a pause, since the next approval for a
 * new plan would let the old plans pull again.
 */
export const stopAllCall = (sellToken: Address): ContractCall => ({
  label: "Stop all CoW buys",
  address: sellToken,
  abi: erc20Abi,
  functionName: "approve",
  args: [COW.poller, 0n],
});

export const approvePollerCall = (sellToken: Address, amount: bigint, label: string): ContractCall => {
  if (amount <= 0n || amount >= MAX_UINT256 / 2n) throw new Error("approval must be bounded");
  return { label, address: sellToken, abi: erc20Abi, functionName: "approve", args: [COW.poller, amount] };
};
