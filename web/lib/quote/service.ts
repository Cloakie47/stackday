/**
 * The calls behind /api/quote, with every outside dependency passed in so the logic is tested with fakes
 * (service.test.ts). Server only.
 *
 * Order of work for one quote:
 *   1. the exact pool, by a simulated swap (PoolQuoter, eth_call with a state override). This is the number the
 *      contract can fill, and the only number that is the user's price.
 *   2. only if that fails: KyberSwap, then ParaSwap, each LIMITED to the same pool and rejected if the route
 *      touches anything else or is for another amount. Labelled as an estimate. At most one fallback round
 *      every 2 seconds.
 *   3. the 3% rule against the oracle (market.ts).
 *   4. optionally, a reference row with what LI.FI (Jumper) and Relay quote. They include their own fees and use
 *      routes Stackday cannot use. No API keys; the cache and a minimum gap between calls keep within their
 *      keyless limits (LI.FI: 75 quotes per 2 hours).
 *
 * Availability rules (docs/audits/2026-12-09-mainnet/redteam-app.md, M-1 and L-1):
 *   - Only real answers are cached. A busy, unavailable or timed-out answer is never stored.
 *   - The shared cache is keyed on a SNAPPED amount (about 0.1% steps), so many typed amounts share one simulation.
 *     The exact amount is simulated only when the claim button asks for it (`exact`), and a buy floor may only use
 *     an exact answer.
 *   - Fresh simulations are capped per client and for everyone. Over a cap, the last good quote for the asset is
 *     served instead (labelled stale, with its real time) while it is under 30 seconds old.
 *   - Exact-amount requests (the claim button) have their OWN budget: a per-client limit and a separate, higher global
 *     ceiling. Display traffic can never use it up, and an exact request is never answered with a stale stand-in.
 *   - One deadline covers the whole request: 6 s for display, 3 s for exact (the browser waits 4 s). An exact request
 *     does not use the aggregator fallback (it could never set a floor).
 *   - All of these limits live in this server instance's memory. On a serverless host each instance has its own
 *     counters, so the real total is the cap times the number of running instances.
 */
import {
  COMPARE_TTL_MS,
  DEADLINE_EXACT_MS,
  DEADLINE_MS,
  POOL_TTL_MS,
  STALE_SERVE_S,
  checkAgainstOracle,
  failMessage,
  impliedPrice,
  oracleInfo,
  parseKyberSamePool,
  parseLifi,
  parseParaswapSamePool,
  parseRelay,
  roundForCompare,
  snapAmount,
  type Address,
  type OtherQuote,
  type OtherRow,
  type Oracle,
  type QuoteAsset,
  type QuoteFail,
  type QuoteFailReason,
  type QuoteOk,
  type QuoteResponse,
} from "./market.ts";

export const USDC_MAINNET: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

export type Deps = {
  /** Milliseconds since 1970. */
  now: () => number;
  /** Simulated swap on `pool` for `usdcIn`: USDC the pool takes and tokens it sends. Throws when the simulation cannot run. */
  poolQuote: (pool: Address, usdcIn: bigint) => Promise<{ paid: bigint; received: bigint }>;
  /** Latest oracle price (8 decimals) and its update time (seconds), or undefined when it cannot be read. */
  oracle: (feed: Address) => Promise<Oracle | undefined>;
  /** GET or POST JSON with a timeout. Never throws: a failure is `{ status: 0 }`. */
  fetchJson: (url: string, init: { method?: string; headers?: Record<string, string>; body?: string }, timeoutMs: number) => Promise<{ status: number; json: unknown }>;
};

export const SOURCE_TIMEOUT_MS = 3_500;

/** Thrown inside a reference call when the service answers 429. */
class OverLimit extends Error {}

/** Entries kept per cache. Amounts come from visitors, so the caches must not grow without end. */
const MAX_ENTRIES = 300;
/** At most this many fresh simulations a minute for everyone, and per client for snapped and for exact amounts. */
export const MAX_FRESH_PER_MINUTE = 60;
export const MAX_CLIENT_FRESH_PER_MINUTE = 20;
export const MAX_CLIENT_EXACT_PER_MINUTE = 6;
/** Exact-amount requests for everyone, a minute, on top of the per-client limit. Separate from the 60 above. */
export const MAX_EXACT_GLOBAL_PER_MINUTE = 120;
/** Clients remembered by the per-client limiter. */
const MAX_CLIENTS = 2_000;
/** Minimum gap between real calls to each outside source, milliseconds. LI.FI allows 75 per 2 hours without a key: one per 100 s. */
export const MIN_GAP_MS = { lifi: 100_000, relay: 15_000, fallback: 2_000 } as const;

type Entry<T> = { at: number; value: T };

/** A small time-limited cache that also shares one in-flight request between callers. Failures are not stored. */
export class TtlCache<T> {
  private map = new Map<string, Entry<T>>();
  private flights = new Map<string, Promise<T>>();
  private ttlMs: number;
  private now: () => number;
  private max: number;
  constructor(ttlMs: number, now: () => number, max = MAX_ENTRIES) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.max = max;
  }
  peek(key: string): T | undefined {
    const e = this.map.get(key);
    return e && this.now() - e.at <= this.ttlMs ? e.value : undefined;
  }
  /** Last value even when expired (used to show an older reference answer when a source is rate limited). */
  stale(key: string): Entry<T> | undefined {
    return this.map.get(key);
  }
  /** Cached value, or the running request for the key, or a new one. Only values `keep` accepts are stored. */
  async get(key: string, load: () => Promise<T>, keep: (v: T) => boolean = () => true): Promise<T> {
    const hit = this.peek(key);
    if (hit !== undefined) return hit;
    const running = this.flights.get(key);
    if (running) return running;
    const p = load()
      .then((value) => {
        if (keep(value)) this.set(key, value);
        return value;
      })
      .finally(() => this.flights.delete(key));
    this.flights.set(key, p);
    return p;
  }
  set(key: string, value: T) {
    this.map.delete(key);
    this.map.set(key, { at: this.now(), value });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value as string);
  }
}

/** Counts events in a sliding one-minute window, per key. Bounded: the oldest keys are forgotten. */
export class MinuteLimiter {
  private hits = new Map<string, number[]>();
  private now: () => number;
  private limit: number;
  private maxKeys: number;
  constructor(limit: number, now: () => number, maxKeys = MAX_CLIENTS) {
    this.limit = limit;
    this.now = now;
    this.maxKeys = maxKeys;
  }
  /** True (and counts one) when the key is under its limit. */
  take(key: string): boolean {
    const t = this.now();
    const list = (this.hits.get(key) ?? []).filter((x) => t - x < 60_000);
    if (list.length >= this.limit) {
      this.hits.set(key, list);
      return false;
    }
    list.push(t);
    this.hits.delete(key);
    this.hits.set(key, list);
    while (this.hits.size > this.maxKeys) this.hits.delete(this.hits.keys().next().value as string);
    return true;
  }
  /** True when `take` would succeed, without counting. */
  has(key: string): boolean {
    const t = this.now();
    return (this.hits.get(key) ?? []).filter((x) => t - x < 60_000).length < this.limit;
  }
}

const fail = (reason: QuoteFailReason, now: number, oracle?: QuoteFail["oracle"], gapBps?: number | null): QuoteFail => ({
  ok: false,
  reason,
  message: failMessage(reason, gapBps),
  quotedAt: now,
  oracle,
});

/** Resolves with `fallback` when `p` takes longer than `ms`. The work behind `p` keeps going and still fills the cache. */
async function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), Math.max(0, ms));
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Only a real quote or a real "too far from the oracle / pool too small" answer is stored. Busy, unavailable and timeouts never are. */
const keepAnswer = (r: QuoteResponse) => (r.ok ? !r.stale : r.reason === "far_from_oracle" || r.reason === "partial_fill");

export type QuoteOptions = {
  /** The claim button's request: simulate this exact amount (no snapping). Needed for a buy floor. */
  exact?: boolean;
  /** Who is asking (an address string from the request), for the per-client limit. Never logged. */
  client?: string;
};

export function createQuoteService(deps: Deps) {
  const quotes = new TtlCache<QuoteResponse>(POOL_TTL_MS, deps.now);
  const compareCache = new TtlCache<OtherRow[]>(COMPARE_TTL_MS, deps.now, 100);
  const lastGood = new Map<string, QuoteOk>();
  const lastCall: Record<keyof typeof MIN_GAP_MS, number> = { lifi: 0, relay: 0, fallback: 0 };
  const globalLimit = new MinuteLimiter(MAX_FRESH_PER_MINUTE, deps.now, 1);
  const clientLimit = new MinuteLimiter(MAX_CLIENT_FRESH_PER_MINUTE, deps.now);
  const clientExactLimit = new MinuteLimiter(MAX_CLIENT_EXACT_PER_MINUTE, deps.now);
  const exactGlobalLimit = new MinuteLimiter(MAX_EXACT_GLOBAL_PER_MINUTE, deps.now, 1);

  /** The last good quote for the asset while it is under 30 s old, marked stale; otherwise a plain busy answer. */
  function staleOrBusy(asset: QuoteAsset, allowStale: boolean): QuoteResponse {
    const now = deps.now();
    const good = lastGood.get(asset.symbol);
    if (allowStale && good && now - good.quotedAt <= STALE_SERVE_S * 1000) {
      return { ...good, stale: true, notes: [...good.notes, "Showing the last price, because new price reads are limited right now."] };
    }
    return fail("busy", now);
  }

  /**
   * Takes one fresh-simulation slot for this client and one global slot, or neither. Exact requests draw only on the
   * exact budget (per client and its own global ceiling); display requests draw only on the display budget. The two
   * never compete.
   */
  function takeSlot(client: string | undefined, exact: boolean): boolean {
    const mine = exact ? clientExactLimit : clientLimit;
    const global = exact ? exactGlobalLimit : globalLimit;
    if (client !== undefined && !mine.has(client)) return false;
    if (!global.take("all")) return false;
    if (client !== undefined) mine.take(client);
    return true;
  }

  async function sameAggregator(asset: QuoteAsset, usdcIn: bigint): Promise<bigint | null> {
    const t = deps.now();
    if (t - lastCall.fallback < MIN_GAP_MS.fallback) return null; // one fallback round every 2 s
    lastCall.fallback = t;
    const expect = { usdcIn, tokenIn: USDC_MAINNET, tokenOut: asset.token };
    const kyber = await deps.fetchJson(
      `https://aggregator-api.kyberswap.com/base/api/v1/routes?tokenIn=${USDC_MAINNET}&tokenOut=${asset.token}&amountIn=${usdcIn}&includedSources=aero-cl`,
      { headers: { "x-client-id": "stackday-quote" } },
      SOURCE_TIMEOUT_MS,
    );
    const k = kyber.status === 200 ? parseKyberSamePool(kyber.json, asset.pool, expect) : null;
    if (k !== null) return k;
    const para = await deps.fetchJson(
      `https://api.paraswap.io/prices?srcToken=${USDC_MAINNET}&destToken=${asset.token}&amount=${usdcIn}&srcDecimals=6&destDecimals=${asset.decimals}&side=SELL&network=8453&includeDEXS=aerocl`,
      {},
      SOURCE_TIMEOUT_MS,
    );
    return para.status === 200 ? parseParaswapSamePool(para.json, asset.pool, expect) : null;
  }

  async function compute(asset: QuoteAsset, usdcIn: bigint, opts: QuoteOptions): Promise<QuoteResponse> {
    const exact = opts.exact === true;
    if (!takeSlot(opts.client, exact)) return staleOrBusy(asset, !exact);
    const now = deps.now();
    const oraclePromise = deps.oracle(asset.feed).catch(() => undefined);

    let out: bigint | null = null;
    let source: QuoteOk["source"] = "pool";
    let partial = false;
    try {
      const r = await deps.poolQuote(asset.pool, usdcIn);
      if (r.paid === usdcIn && r.received < 0n) out = -r.received;
      else partial = true; // the adapter would revert with PartialFill
    } catch {
      // An estimate from an aggregator can never set a floor, so the exact (claim) path does not spend time or calls on it.
      out = exact ? null : await sameAggregator(asset, usdcIn).catch(() => null);
      source = "aggregator_same_pool";
    }
    const oracle = await oraclePromise;
    if (partial) return fail("partial_fill", now);
    if (out === null || out <= 0n) return fail("unavailable", now);

    const price = impliedPrice(usdcIn, out, asset.decimals);
    const check = checkAgainstOracle(price, oracle, Math.floor(now / 1000));
    const info = oracleInfo(oracle, check);
    if (check.status === "rejected") return fail("far_from_oracle", now, info, check.gapBps);

    const notes: string[] = [];
    if (source === "aggregator_same_pool") notes.push("The simulation was not available, so this is an estimate from an aggregator limited to the same pool.");
    if (check.status === "unchecked") notes.push("The oracle price could not be read, so this market price is not checked against it.");
    else if (check.oracleFuture) notes.push("The oracle timestamp is in the future, so the 3% check was not applied.");
    else if (check.oracleOld) notes.push("The oracle price is more than 26 hours old, so the 3% check was not applied.");
    const answer: QuoteOk = {
      ok: true,
      asset: asset.symbol,
      usdcIn: usdcIn.toString(),
      out: out.toString(),
      decimals: asset.decimals,
      price: price.toString(),
      pool: asset.pool,
      source,
      exact: source === "pool",
      quotedAt: now,
      oracle: info,
      notes,
    };
    lastGood.set(asset.symbol, answer);
    return answer;
  }

  /** What the reference sources would give for a rounded amount. Never throws. */
  async function compare(asset: QuoteAsset, usdcIn: bigint): Promise<OtherRow[]> {
    const amount = roundForCompare(usdcIn);
    const key = `${asset.symbol}:${amount}`;
    return compareCache.get(key, async () => {
      const t = deps.now();
      const row = async (
        name: string,
        gap: "lifi" | "relay",
        call: () => Promise<OtherQuote | null>,
        note: string,
      ): Promise<OtherRow> => {
        if (t - lastCall[gap] < MIN_GAP_MS[gap]) {
          return { name, status: "limited", note: "Skipped to stay within this service's free limit. It will show again shortly." };
        }
        lastCall[gap] = t;
        let over = false;
        const q = await call().catch((e) => {
          over = e instanceof OverLimit;
          return null;
        });
        if (over) return { name, status: "limited", note: "This service is limiting requests from servers right now. It will show again later." };
        if (!q) return { name, status: "unavailable", note: "No answer from this service right now." };
        return {
          name,
          status: "ok",
          out: q.out.toString(),
          price: impliedPrice(amount, q.out, asset.decimals).toString(),
          feeUsdc: q.feeUsdc?.toString(),
          route: q.route,
          quotedAt: deps.now(),
          note,
        };
      };
      const dead = "0x000000000000000000000000000000000000dEaD";
      const [lifi, relay] = await Promise.all([
        row(
          "LI.FI (Jumper)",
          "lifi",
          async () => {
            const r = await deps.fetchJson(
              `https://li.quest/v1/quote?fromChain=8453&toChain=8453&fromToken=${USDC_MAINNET}&toToken=${asset.token}&fromAmount=${amount}&fromAddress=${dead}`,
              {},
              SOURCE_TIMEOUT_MS,
            );
            if (r.status === 429) throw new OverLimit();
            return r.status === 200 ? parseLifi(r.json, USDC_MAINNET) : null;
          },
          "Includes its own fee and may use routes Stackday cannot. Shown for reference only.",
        ),
        row(
          "Relay",
          "relay",
          async () => {
            const r = await deps.fetchJson(
              "https://api.relay.link/quote/v2",
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  user: dead,
                  originChainId: 8453,
                  originCurrency: USDC_MAINNET,
                  destinationChainId: 8453,
                  destinationCurrency: asset.token,
                  amount: amount.toString(),
                  tradeType: "EXACT_INPUT",
                }),
              },
              SOURCE_TIMEOUT_MS,
            );
            // Relay's free endpoint answers 429 to server calls (no Origin header) in on-off windows, while the same
            // call from a browser page passes. We do not pretend to be a browser. A key (quote v3) is the real fix.
            if (r.status === 429) throw new OverLimit();
            return r.status === 200 ? parseRelay(r.json) : null;
          },
          "Includes its own fee and may use routes Stackday cannot. Shown for reference only. Relay's free quote service is being retired in February 2027.",
        ),
      ]);
      const rows = [lifi, relay];
      // A skipped source falls back to its last answer (if any) so the row does not flicker.
      return rows.map((r) => {
        if (r.status !== "limited") return r;
        const old = (compareCache.stale(key)?.value ?? []).find((x) => x.name === r.name && x.status === "ok");
        return old ?? r;
      });
    });
  }

  return {
    /**
     * The answer for one request. A real answer is cached (12 s) under the snapped amount; the exact amount is only
     * simulated when `opts.exact` is set. The reference rows are added when `withOthers` is true. The whole request
     * has one 6 second deadline.
     */
    async quote(asset: QuoteAsset, usdcIn: bigint, withOthers: boolean, opts: QuoteOptions = {}): Promise<QuoteResponse> {
      const started = deps.now();
      const exact = opts.exact === true;
      const amount = exact ? usdcIn : snapAmount(usdcIn);
      const key = `${asset.symbol}:${amount}${exact ? ":x" : ""}`;
      const deadline = exact ? DEADLINE_EXACT_MS : DEADLINE_MS;
      const base = await within(
        quotes.get(key, () => compute(asset, amount, opts), keepAnswer),
        deadline,
        fail("unavailable", started),
      );
      if (!base.ok || !withOthers) return base;
      const left = deadline - (deps.now() - started);
      const others = await within<OtherRow[] | undefined>(compare(asset, usdcIn), left, undefined);
      return others ? { ...base, others } : base;
    },
  };
}
