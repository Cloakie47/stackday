/**
 * Finding a shed's CoW plans on-chain, from ComposableCoW's own ConditionalOrderCreated logs (owner = the shed),
 * so Stop all and the approval count do not depend on CoW's indexer (which can lag, miss a plan made on another
 * device, or over-report what filled). Each log is decoded and its order hash computed here; whether a plan is still
 * live is then decided by ComposableCoW singleOrders alone (the caller reads it).
 *
 * Limits of free public RPCs on Base (checked December 10, 2026): mainnet.base.org refuses eth_getLogs, drpc allows
 * 100 blocks, publicnode allows 50,000 blocks per call and only recent history without a token. So the scan runs
 * newest first in 50,000-block chunks, from the shed's creation block (found with getCode, which public RPCs serve for
 * old blocks), up to a cap. It reports `complete` only when it reached the creation block; otherwise the page says
 * that plans older than the scan may not be covered. Pure, with injected reads; tested in scan.test.ts.
 */
import { decodeAbiParameters, decodeEventLog, type Log } from "viem";
import { COW, type Address, type Hex } from "./constants.ts";
import { TWAP_STRUCT, conditionalOrderId } from "./encode.ts";
import type { PartOrderFields } from "./manage.ts";

/** ComposableCoW's event, emitted by create(params, true). */
export const conditionalOrderCreatedEvent = {
  type: "event",
  name: "ConditionalOrderCreated",
  inputs: [
    { name: "owner", type: "address", indexed: true },
    {
      name: "params",
      type: "tuple",
      indexed: false,
      components: [
        { name: "handler", type: "address" },
        { name: "salt", type: "bytes32" },
        { name: "staticInput", type: "bytes" },
      ],
    },
  ],
} as const;

/** Block of the CoW Shed factory for ComposableCoW (no shed, so no plan, exists before it). */
export const SHED_FACTORY_BLOCK = 51_471_295n;
export const LOG_CHUNK = 50_000n;
/** At most 40 chunks (2,000,000 blocks, about 46 days on Base) per scan. */
export const MAX_LOG_CHUNKS = 40;

export type ChainPlan = { hash: Hex; fields: PartOrderFields; block: bigint };

type RawLog = Pick<Log, "topics" | "data" | "address"> & { blockNumber: bigint | null };

/**
 * A TWAP plan from one ConditionalOrderCreated log of this shed, or null (another contract, another owner, another
 * handler, another sell token, or anything that does not decode).
 */
export function decodeCreatedLog(log: RawLog, shed: Address, sellToken: Address = COW.usdc): ChainPlan | null {
  try {
    if (log.address.toLowerCase() !== COW.composableCow.toLowerCase()) return null;
    const ev = decodeEventLog({ abi: [conditionalOrderCreatedEvent], topics: log.topics as [Hex, ...Hex[]], data: log.data });
    if (ev.args.owner.toLowerCase() !== shed.toLowerCase()) return null;
    const params = ev.args.params;
    if (params.handler.toLowerCase() !== COW.twapHandler.toLowerCase()) return null;
    const [d] = decodeAbiParameters(TWAP_STRUCT, params.staticInput);
    if (d.sellToken.toLowerCase() !== sellToken.toLowerCase()) return null;
    const fields: PartOrderFields = { ...d, t0: Number(d.t0), n: Number(d.n), t: Number(d.t), span: Number(d.span) };
    return { hash: conditionalOrderId({ handler: params.handler, salt: params.salt, staticInput: params.staticInput }), fields, block: log.blockNumber ?? 0n };
  } catch {
    return null;
  }
}

/** First block at which `hasCodeAt` is true, in (lo, hi], given it is false at lo and true at hi. */
export async function firstBlockWithCode(hasCodeAt: (block: bigint) => Promise<boolean>, lo: bigint, hi: bigint): Promise<bigint> {
  if (await hasCodeAt(lo)) return lo;
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (await hasCodeAt(mid)) hi = mid;
    else lo = mid;
  }
  return hi;
}

export type ShedScan = { plans: ChainPlan[]; complete: boolean; scannedFrom: bigint };

/** Logs from `fromBlock` to `latest`, newest chunk first. A failed chunk stops the scan and marks it incomplete. */
export async function scanShedPlans(o: {
  shed: Address;
  getLogs: (fromBlock: bigint, toBlock: bigint) => Promise<RawLog[]>;
  latest: bigint;
  fromBlock: bigint;
  chunk?: bigint;
  maxChunks?: number;
}): Promise<ShedScan> {
  const chunk = o.chunk ?? LOG_CHUNK;
  const max = o.maxChunks ?? MAX_LOG_CHUNKS;
  const seen = new Map<string, ChainPlan>();
  let to = o.latest;
  let scannedFrom = o.latest + 1n;
  for (let i = 0; i < max && to >= o.fromBlock; i++) {
    const from = to - chunk + 1n > o.fromBlock ? to - chunk + 1n : o.fromBlock;
    let logs: RawLog[];
    try {
      logs = await o.getLogs(from, to);
    } catch {
      return { plans: [...seen.values()], complete: false, scannedFrom };
    }
    for (const l of logs) {
      const p = decodeCreatedLog(l, o.shed);
      if (p && !seen.has(p.hash.toLowerCase())) seen.set(p.hash.toLowerCase(), p);
    }
    scannedFrom = from;
    to = from - 1n;
  }
  return { plans: [...seen.values()], complete: scannedFrom <= o.fromBlock, scannedFrom };
}

/** All of a shed's USDC TWAP plans ever created, from the chain: none if the shed does not exist yet. */
export async function shedPlanHistory(o: {
  shed: Address;
  shedDeployed: boolean;
  latest: bigint;
  hasCodeAt: (block: bigint) => Promise<boolean>;
  getLogs: (fromBlock: bigint, toBlock: bigint) => Promise<RawLog[]>;
  createdAt?: bigint;
  chunk?: bigint;
  maxChunks?: number;
}): Promise<ShedScan & { createdAt?: bigint }> {
  if (!o.shedDeployed) return { plans: [], complete: true, scannedFrom: o.latest };
  let createdAt = o.createdAt;
  if (createdAt === undefined) {
    try {
      createdAt = await firstBlockWithCode(o.hasCodeAt, SHED_FACTORY_BLOCK, o.latest);
    } catch {
      createdAt = undefined;
    }
  }
  // Without the creation block the scan still runs from the factory's block, but cannot be complete unless it gets there.
  const r = await scanShedPlans({ shed: o.shed, getLogs: o.getLogs, latest: o.latest, fromBlock: createdAt ?? SHED_FACTORY_BLOCK, chunk: o.chunk, maxChunks: o.maxChunks });
  return { ...r, createdAt };
}
