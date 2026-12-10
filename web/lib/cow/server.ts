/**
 * The logic behind /api/cow (server only): a narrow proxy to CoW Protocol on Base, so the browser never calls cow.fi
 * (the mainnet content security policy blocks it). Outside calls are passed in, so this is tested with fakes
 * (server.test.ts).
 *
 * Rules:
 *   - Base only, and a fixed list of upstream calls: app data PUT and GET (orderbook API) and the two fixed indexer
 *     queries. Nothing from the request is ever put into a URL except a checked 32-byte hash.
 *   - Inputs are checked (address, hash, event id). An upload is accepted only if it is exactly a document this app
 *     builds (lib/cow/appData.ts parseOwnAppData), and the hash is computed here, never taken from the visitor.
 *   - An upload is confirmed by reading it back. Only a confirmed upload answers ok.
 *   - Per-client and global limits a minute, and a timeout on every outside call.
 *   - Only real answers are cached. A failure, a timeout or a busy answer never is.
 *   - The limits live in this server instance's memory (on a serverless host, one set per running instance).
 */
import { MinuteLimiter, TtlCache } from "../quote/service.ts";
import { appDataHash, parseOwnAppData } from "./appData.ts";
import { COW_API_BASE, COW_CHAIN_ID, PROGRAMMATIC_ORDERS_GRAPHQL, type Address, type Hex } from "./constants.ts";
import { EVENT_ID, TWAP_ORDERS_QUERY, TWAP_PART_ORDERS_QUERY, parsePartOrders, parseTwapOrders, type CowPart, type CowPlan } from "./orders.ts";

export type CowDeps = {
  now: () => number;
  /** JSON request with a timeout. Never throws: a network failure or timeout is `{ status: 0 }`. */
  fetchJson: (url: string, init: { method?: string; headers?: Record<string, string>; body?: string }, timeoutMs: number) => Promise<{ status: number; json: unknown }>;
};

export const UPSTREAM_TIMEOUT_MS = 5_000;
export const LIMITS = {
  clientReads: 30,
  globalReads: 300,
  clientUploads: 5,
  globalUploads: 30,
} as const;
const PLANS_TTL_MS = 15_000;
const PARTS_TTL_MS = 10_000;
/** A confirmed app data document never changes (its key is its own hash). */
const APP_DATA_TTL_MS = 60 * 60_000;

export type CowReply = { status: number; body: Record<string, unknown>; cacheable?: boolean };

const fail = (status: number, error: string): CowReply => ({ status, body: { ok: false, error } });
const BUSY = fail(429, "Too many requests. Wait a moment and try again.");
const UNAVAILABLE = fail(503, "CoW Protocol did not answer. Try again in a moment.");

export const isAddress = (v: unknown): v is Address => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
export const isHash = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);

export function createCowService(deps: CowDeps) {
  const readsGlobal = new MinuteLimiter(LIMITS.globalReads, deps.now, 1);
  const readsClient = new MinuteLimiter(LIMITS.clientReads, deps.now);
  const uploadsGlobal = new MinuteLimiter(LIMITS.globalUploads, deps.now, 1);
  const uploadsClient = new MinuteLimiter(LIMITS.clientUploads, deps.now);
  const plansCache = new TtlCache<CowPlan[] | null>(PLANS_TTL_MS, deps.now);
  const partsCache = new TtlCache<CowPart[] | null>(PARTS_TTL_MS, deps.now);
  const appDataCache = new TtlCache<string | null>(APP_DATA_TTL_MS, deps.now);

  /** One slot from the client's and the global budget, or neither. */
  function take(client: string, mine: MinuteLimiter, all: MinuteLimiter): boolean {
    if (!mine.has(client)) return false;
    if (!all.take("all")) return false;
    mine.take(client);
    return true;
  }

  const graphql = async (query: string, variables: Record<string, unknown>) => {
    const r = await deps.fetchJson(
      PROGRAMMATIC_ORDERS_GRAPHQL,
      { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ query, variables }) },
      UPSTREAM_TIMEOUT_MS,
    );
    return r.status === 200 ? r.json : undefined;
  };

  /** The stored document for `hash`, or null when CoW has none (404), or undefined when CoW did not answer. */
  async function fetchAppData(hash: Hex): Promise<string | null | undefined> {
    const r = await deps.fetchJson(`${COW_API_BASE}/app_data/${hash}`, { headers: { accept: "application/json" } }, UPSTREAM_TIMEOUT_MS);
    if (r.status === 404) return null;
    if (r.status !== 200) return undefined;
    const doc = (r.json as { fullAppData?: unknown } | null)?.fullAppData;
    // Only trust a document that really hashes to the key asked for.
    return typeof doc === "string" && appDataHash(doc) === hash ? doc : undefined;
  }

  return {
    /** GET /api/cow/orders?owner=0x...: the wallet's TWAP orders on Base. */
    async plans(owner: unknown, client: string): Promise<CowReply> {
      if (!isAddress(owner)) return fail(400, "owner must be an address");
      const key = owner.toLowerCase();
      const hit = plansCache.peek(key);
      if (!hit && !take(client, readsClient, readsGlobal)) return BUSY;
      const plans = hit ?? (await plansCache.get(key, async () => parseTwapOrders(await graphql(TWAP_ORDERS_QUERY, { resolvedOwner: key, chainId: COW_CHAIN_ID, limit: 50 })), (v) => v !== null));
      if (!plans) return UNAVAILABLE;
      return { status: 200, body: { ok: true, plans } };
    },

    /** GET /api/cow/orders?eventId=...: the latest parts of one plan (to find an open part when cancelling). */
    async parts(eventId: unknown, client: string): Promise<CowReply> {
      if (typeof eventId !== "string" || !EVENT_ID.test(eventId)) return fail(400, "eventId must be a decimal id");
      const hit = partsCache.peek(eventId);
      if (!hit && !take(client, readsClient, readsGlobal)) return BUSY;
      const parts = hit ?? (await partsCache.get(eventId, async () => parsePartOrders(await graphql(TWAP_PART_ORDERS_QUERY, { parentEventId: eventId, chainId: COW_CHAIN_ID, limit: 5 })), (v) => v !== null));
      if (!parts) return UNAVAILABLE;
      return { status: 200, body: { ok: true, parts } };
    },

    /** GET /api/cow/app-data?hash=0x...: is this document stored at CoW? */
    async getAppData(hash: unknown, client: string): Promise<CowReply> {
      if (!isHash(hash)) return fail(400, "hash must be 32 bytes of hex");
      const hit = appDataCache.peek(hash);
      if (hit) return { status: 200, body: { ok: true, hash, fullAppData: hit }, cacheable: true };
      if (!take(client, readsClient, readsGlobal)) return BUSY;
      const doc = await fetchAppData(hash);
      if (doc === undefined) return UNAVAILABLE;
      if (doc === null) return fail(404, "Not stored at CoW Protocol (yet).");
      appDataCache.set(hash, doc);
      return { status: 200, body: { ok: true, hash, fullAppData: doc }, cacheable: true };
    },

    /**
     * PUT /api/cow/app-data with { fullAppData }: stores the document at CoW, then reads it back. Ok only when the read
     * returns the exact same document. The page must not send the setup transaction otherwise.
     */
    async uploadAppData(body: unknown, client: string): Promise<CowReply> {
      const fullAppData = (body as { fullAppData?: unknown } | null)?.fullAppData;
      if (!parseOwnAppData(fullAppData)) return fail(400, "Not a Stackday recurring buy document.");
      const doc = fullAppData as string;
      const hash = appDataHash(doc);
      if (appDataCache.peek(hash) === doc) return { status: 200, body: { ok: true, hash, confirmed: true } };
      if (!take(client, uploadsClient, uploadsGlobal)) return BUSY;
      const put = await deps.fetchJson(
        `${COW_API_BASE}/app_data/${hash}`,
        { method: "PUT", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ fullAppData: doc }) },
        UPSTREAM_TIMEOUT_MS,
      );
      if (put.status !== 200 && put.status !== 201) {
        return put.status === 0 || put.status >= 500 ? UNAVAILABLE : fail(502, `CoW Protocol refused the document (HTTP ${put.status}).`);
      }
      const back = await fetchAppData(hash);
      if (back !== doc) return fail(502, "CoW Protocol did not confirm the document. Try again.");
      appDataCache.set(hash, doc);
      return { status: 200, body: { ok: true, hash, confirmed: true } };
    },
  };
}

export type CowService = ReturnType<typeof createCowService>;
