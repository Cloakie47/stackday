/**
 * The logic behind /api/cow/limit (server only): place and list Stackday limit orders at CoW Protocol on Base.
 * Outside calls are passed in, so this is tested with fakes (limit.test.ts).
 *
 * Rules (the same as lib/cow/server.ts):
 *   - A fixed list of upstream calls: POST /orders and GET /account/{owner}/orders. Only a checked address is ever put
 *     into a URL.
 *   - Every order is checked again here (lib/cow/limit.ts limitProblem): a listed asset against USDC, a buy into the
 *     owner's own vault (read from the VaultFactory), a sale to the owner's own wallet, bounded amounts and life.
 *   - The order id is computed here and must equal CoW's answer, or the reply is an error.
 *   - An order placed here is inert until the owner's wallet sends setPreSignature on chain, so this proxy can never
 *     move anyone's money.
 *   - Per-client and global limits a minute, and a timeout on every outside call. Nothing is cached but the list (15 s).
 */
import { MinuteLimiter, TtlCache } from "../quote/service.ts";
import { COW_API_BASE, type Address } from "./constants.ts";
import { isAddress, UPSTREAM_TIMEOUT_MS, type CowDeps, type CowReply } from "./server.ts";
import { limitProblem, limitUid, orderBody, parseAccountOrders, parseOrderInput, type LimitRow } from "./limit.ts";

export type LimitDeps = CowDeps & {
  /** The owner's Stackday vault address (it may not exist yet), or null when the chain did not answer. */
  vaultOf: (owner: Address) => Promise<Address | null>;
  /** Tokens of the listed assets. */
  assets: readonly Address[];
};

export const LIMIT_LIMITS = { clientReads: 30, globalReads: 300, clientPlaces: 5, globalPlaces: 30 } as const;

const fail = (status: number, error: string): CowReply => ({ status, body: { ok: false, error } });
const BUSY = fail(429, "Too many requests. Wait a moment and try again.");
const UNAVAILABLE = fail(503, "CoW Protocol did not answer. Try again in a moment.");

export function createLimitService(deps: LimitDeps) {
  const readsGlobal = new MinuteLimiter(LIMIT_LIMITS.globalReads, deps.now, 1);
  const readsClient = new MinuteLimiter(LIMIT_LIMITS.clientReads, deps.now);
  const placesGlobal = new MinuteLimiter(LIMIT_LIMITS.globalPlaces, deps.now, 1);
  const placesClient = new MinuteLimiter(LIMIT_LIMITS.clientPlaces, deps.now);
  const listCache = new TtlCache<LimitRow[] | null>(15_000, deps.now);

  function take(client: string, mine: MinuteLimiter, all: MinuteLimiter): boolean {
    if (!mine.has(client)) return false;
    if (!all.take("all")) return false;
    mine.take(client);
    return true;
  }

  return {
    /** POST /api/cow/limit: place one order (inert until pre-signed on chain). Answers the order id. */
    async place(body: unknown, client: string): Promise<CowReply> {
      const input = parseOrderInput(body);
      if (!input) return fail(400, "Send owner, sellToken, buyToken, receiver, sellAmount, buyAmount and validTo.");
      if (!take(client, placesClient, placesGlobal)) return BUSY;
      const vault = await deps.vaultOf(input.owner);
      if (vault === null) return fail(503, "Could not read your vault address. Try again.");
      const problem = limitProblem(input.order, { owner: input.owner, vault, assets: deps.assets, nowS: Math.floor(deps.now() / 1000) });
      if (problem) return fail(400, problem);
      const uid = limitUid(input.order, input.owner);
      const r = await deps.fetchJson(
        `${COW_API_BASE}/orders`,
        { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify(orderBody(input.order, input.owner)) },
        UPSTREAM_TIMEOUT_MS,
      );
      if (r.status === 0 || r.status >= 500) return UNAVAILABLE;
      if (r.status !== 201 && r.status !== 200) {
        const desc = (r.json as { description?: unknown } | null)?.description;
        return fail(502, `CoW Protocol refused the order${typeof desc === "string" ? `: ${desc.slice(0, 160)}` : ` (HTTP ${r.status})`}.`);
      }
      if (typeof r.json !== "string" || r.json.toLowerCase() !== uid.toLowerCase()) return fail(502, "CoW Protocol answered a different order id. Nothing was signed.");
      listCache.set(input.owner.toLowerCase(), null);
      return { status: 200, body: { ok: true, uid } };
    },

    /** GET /api/cow/limit?owner=0x...: the owner's Stackday limit orders, newest first. */
    async list(owner: unknown, client: string): Promise<CowReply> {
      if (!isAddress(owner)) return fail(400, "owner must be an address");
      const key = owner.toLowerCase();
      const hit = listCache.peek(key);
      if (!hit && !take(client, readsClient, readsGlobal)) return BUSY;
      const rows =
        hit ??
        (await listCache.get(
          key,
          async () => {
            const r = await deps.fetchJson(`${COW_API_BASE}/account/${key}/orders?limit=100`, { headers: { accept: "application/json" } }, UPSTREAM_TIMEOUT_MS);
            return r.status === 200 ? parseAccountOrders(r.json, owner) : null;
          },
          (v) => v !== null,
        ));
      if (!rows) return UNAVAILABLE;
      return { status: 200, body: { ok: true, orders: rows } };
    },
  };
}
