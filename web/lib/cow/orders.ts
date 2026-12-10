/**
 * A person's CoW recurring buys, from CoW's programmatic orders indexer (the same GraphQL queries as
 * @cowprotocol/sdk-composable ProgrammaticOrderApi). Parsing and the derived view are pure, tested in orders.test.ts.
 * The server proxy (app/api/cow/orders) runs the fixed queries and returns only the parsed fields.
 */
import type { Address, Hex } from "./constants.ts";

export const TWAP_ORDERS_QUERY = `
  query TwapOrders($resolvedOwner: String, $chainId: Int!, $offset: Int! = 0, $limit: Int! = 50, $direction: String! = "desc") {
    twapOrders: programmaticOrders(
      where: { chainId: $chainId, orderType: TWAP, resolvedOwner: $resolvedOwner }
      offset: $offset
      limit: $limit
      orderBy: "eventId"
      orderDirection: $direction
    ) {
      items {
        eventId
        chainId
        hash
        txHash
        owner
        resolvedOwner
        status
        updatedAtBlock
        additionalData
        schedule: decodedParams
        partOrdersCount
        createdAt: creationDate
      }
      totalCount
    }
  }
`;

export const TWAP_PART_ORDERS_QUERY = `
  query TwapPartOrders($chainId: Int!, $parentEventId: String!, $offset: Int! = 0, $limit: Int! = 5, $direction: String! = "desc") {
    partOrders: partOrders(
      where: { chainId: $chainId, conditionalOrderGeneratorId: $parentEventId }
      offset: $offset
      limit: $limit
      orderBy: "sortKey"
      orderDirection: $direction
    ) {
      items {
        orderUid
        status
        sellAmount
        buyAmount
        validTo
        createdAt: creationDate
        executedSellAmount
        executedBuyAmount
      }
      totalCount
    }
  }
`;

export type PlanStatus = "Active" | "Cancelled" | "Completed";

/** One TWAP order as the proxy returns it. Amounts are decimal strings (JSON has no bigint). */
export type CowPlan = {
  eventId: string;
  hash: Hex;
  /** The order owner: the person's shed. */
  owner: Address;
  /** The wallet behind the shed. */
  resolvedOwner: Address;
  status: PlanStatus;
  sellToken: Address;
  buyToken: Address;
  receiver: Address;
  partSellAmount: string;
  minPartLimit: string;
  t0: number;
  n: number;
  t: number;
  span: number;
  appData: Hex;
  executedSellAmount: string;
  executedBuyAmount: string;
  partOrdersCount: number;
  createdAt: number;
};

export type CowPart = {
  orderUid: Hex;
  status: string;
  sellAmount: string;
  validTo: number | null;
  executedSellAmount: string | null;
};

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
const ORDER_UID = /^0x[0-9a-fA-F]{112}$/;
const UINT = /^\d{1,78}$/;
/** Event ids are long decimal strings (block, log index, chain). */
export const EVENT_ID = /^\d{1,100}$/;

const str = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : undefined);
const num = (v: unknown): number | undefined => {
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v : undefined;
  if (s === undefined || !/^\d{1,15}$/.test(s)) return undefined;
  return Number(s);
};

function parsePlan(x: unknown): CowPlan | null {
  if (!x || typeof x !== "object") return null;
  const o = x as Record<string, unknown>;
  const s = (o.schedule ?? {}) as Record<string, unknown>;
  const a = (o.additionalData ?? {}) as Record<string, unknown>;
  const status = o.status === "Active" || o.status === "Cancelled" || o.status === "Completed" ? o.status : undefined;
  const plan = {
    eventId: str(o.eventId, EVENT_ID),
    hash: str(o.hash, BYTES32),
    owner: str(o.owner, ADDRESS),
    resolvedOwner: str(o.resolvedOwner, ADDRESS),
    status,
    sellToken: str(s.sellToken, ADDRESS),
    buyToken: str(s.buyToken, ADDRESS),
    receiver: str(s.receiver, ADDRESS),
    partSellAmount: str(s.partSellAmount, UINT),
    minPartLimit: str(s.minPartLimit, UINT),
    t0: num(s.t0),
    n: num(s.n),
    t: num(s.t),
    span: num(s.span),
    appData: str(s.appData, BYTES32),
    executedSellAmount: str(a.executedSellAmount, UINT) ?? "0",
    executedBuyAmount: str(a.executedBuyAmount, UINT) ?? "0",
    partOrdersCount: num(o.partOrdersCount) ?? 0,
    createdAt: num(o.createdAt) ?? 0,
  };
  for (const v of Object.values(plan)) if (v === undefined) return null;
  return plan as CowPlan;
}

/** The plans in an indexer answer, or null when the answer is not the expected shape. Bad rows are dropped. */
export function parseTwapOrders(json: unknown): CowPlan[] | null {
  const items = (json as { data?: { twapOrders?: { items?: unknown } } })?.data?.twapOrders?.items;
  if (!Array.isArray(items)) return null;
  return items.map(parsePlan).filter((p): p is CowPlan => p !== null);
}

export function parsePartOrders(json: unknown): CowPart[] | null {
  const items = (json as { data?: { partOrders?: { items?: unknown } } })?.data?.partOrders?.items;
  if (!Array.isArray(items)) return null;
  const out: CowPart[] = [];
  for (const x of items) {
    const o = (x ?? {}) as Record<string, unknown>;
    const orderUid = str(o.orderUid, ORDER_UID);
    const sellAmount = str(o.sellAmount, UINT);
    if (!orderUid || !sellAmount || typeof o.status !== "string") continue;
    out.push({
      orderUid: orderUid as Hex,
      status: o.status.slice(0, 20),
      sellAmount,
      validTo: o.validTo === null ? null : (num(o.validTo) ?? null),
      executedSellAmount: o.executedSellAmount === null ? null : (str(o.executedSellAmount, UINT) ?? null),
    });
  }
  return out;
}

/** Only this wallet's plans placed through its shed (EOA TWAP), never a Safe's own TWAPs. */
export function ownPlans(plans: CowPlan[], account: Address, shed: Address | undefined): CowPlan[] {
  const a = account.toLowerCase();
  const s = shed?.toLowerCase();
  return plans.filter((p) => p.resolvedOwner.toLowerCase() === a && p.owner.toLowerCase() !== a && (!s || p.owner.toLowerCase() === s));
}

export type PlanView = {
  label: "Running" | "Finished" | "Cancelled" | "Ended";
  buysDone: number;
  total: number;
  /** Start of the next buy window, if any is left. */
  nextBuyAt?: number;
  /** A buy window is open right now. */
  buyingNow: boolean;
  /** Still able to pull USDC: not cancelled and not past the last window. */
  live: boolean;
};

export function planView(p: CowPlan, nowSec: number): PlanView {
  const part = BigInt(p.partSellAmount);
  const sold = BigInt(p.executedSellAmount);
  const buysDone = part > 0n ? Math.min(p.n, Number(sold / part)) : 0;
  const end = p.t0 + (p.n - 1) * p.t + (p.span > 0 ? p.span : p.t);
  const window = p.span > 0 ? p.span : p.t;
  let nextBuyAt: number | undefined;
  let buyingNow = false;
  if (nowSec < p.t0) nextBuyAt = p.t0;
  else {
    const k = Math.floor((nowSec - p.t0) / p.t);
    if (k < p.n && nowSec - (p.t0 + k * p.t) < window) buyingNow = true;
    if (k + 1 < p.n) nextBuyAt = p.t0 + (k + 1) * p.t;
  }
  let label: PlanView["label"];
  if (buysDone >= p.n) label = "Finished";
  else if (p.status === "Cancelled") label = "Cancelled";
  else if (p.status === "Completed" || nowSec >= end) label = "Ended";
  else label = "Running";
  const live = label === "Running";
  return { label, buysDone, total: p.n, nextBuyAt: live ? nextBuyAt : undefined, buyingNow: live && buyingNow, live };
}

/** The open part of a plan, if one is in the order book now (to invalidate it on cancel). */
export function openPart(parts: CowPart[], nowSec: number): CowPart | undefined {
  return parts.find((x) => x.status === "open" && (x.validTo === null || x.validTo >= nowSec));
}

/**
 * Whether other CoW plans of this wallet may still need the shared poller allowance. The indexer lags a new plan by
 * a while, so plans set up in this session that it does not list yet count as running.
 * undefined: the indexer could not be read (the caller then keeps the current allowance and adds on top).
 */
export function othersMayBeActive(o: { indexerOk: boolean; plans: CowPlan[]; nowSec: number; recentHashes: string[] }): boolean | undefined {
  if (!o.indexerOk) return undefined;
  if (o.plans.some((p) => planView(p, o.nowSec).live)) return true;
  const indexed = new Set(o.plans.map((p) => p.hash.toLowerCase()));
  return o.recentHashes.some((h) => !indexed.has(h.toLowerCase()));
}
