/**
 * The calls behind /api/routes (list) and /api/routes/build, with every outside dependency passed in so the logic
 * is tested with fakes (service.test.ts). Server only. Real deps are in live.ts.
 *
 * Rules (same spirit as lib/quote/service.ts):
 *   - Sources are asked in parallel, each with its own timeout, under one overall deadline. Partial results are fine.
 *   - Only a list with at least one route is cached (a few seconds, exact amount). Failures are never cached.
 *   - Fresh lists and builds are capped per client and for everyone, per minute.
 *   - LI.FI without a key allows about 75 quotes per 2 hours, so list and build calls each have their own budget
 *     well under that. With LIFI_API_KEY the budgets are larger. A spent budget shows LI.FI as "limited".
 *   - The list sends no address to anyone. A build sends the wallet (as sender) and the vault (as receiver) to the
 *     ONE provider picked, because its API needs them to build the transaction.
 *   - Every built transaction passes `validateBuiltTx` before it is returned.
 *   - All limits live in this server instance's memory (on serverless, per instance).
 */
import { MinuteLimiter, TtlCache } from "../quote/service.ts";
import {
  CHAIN_ID_BASE,
  PROVIDER_NAME,
  SLIPPAGE_BPS,
  checkKyberSummary,
  checkOracleFloor,
  checkSellOracleFloor,
  dstOf,
  MAX_SELL_USDC,
  MIN_SELL_USDC,
  oracleRefusal,
  srcOf,
  checkLifiStep,
  checkVeloraPriceRoute,
  parseKyberBuilt,
  parseKyberRoute,
  parseLifiBuilt,
  parseLifiRoutes,
  parseVeloraBuilt,
  parseVeloraRoute,
  priceToUsd8,
  rankRoutes,
  sameAddr,
  toolNameOf,
  validateBuiltTx,
  type Address,
  type BuiltRoute,
  type ListedRoute,
  type ProviderId,
  type RankedRoute,
  type RouteAsset,
  type Side,
} from "./core.ts";

export type FetchJson = (
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
  timeoutMs: number,
) => Promise<{ status: number; json: unknown }>;

export type Deps = {
  now: () => number;
  /** Never throws: a failure is `{ status: 0 }`. */
  fetchJson: FetchJson;
  /** Latest oracle price (8 decimals) for the asset's feed, or undefined. Used only to show dollar values. */
  oracle?: (feed: Address) => Promise<{ price: bigint; updatedAt: number } | undefined>;
  /**
   * The Stackday vault of `account` from VaultFactory, or undefined when it cannot be read. When given, a build is
   * refused unless the vault in the request is that account's own vault.
   */
  vaultOf?: (account: Address) => Promise<Address | undefined>;
  /** Optional LI.FI key (server env LIFI_API_KEY): raises LI.FI's limits. */
  lifiKey?: string;
};

export type SourceStatus = { name: string; status: "ok" | "none" | "limited" | "unavailable" };

export type ListOk = {
  ok: true;
  asset: string;
  /** "sell" when the routes spend the asset for USDC. */
  side: Side;
  amount: string;
  decimals: number;
  routes: RankedRoute[];
  sources: SourceStatus[];
  /** Price used for dollar values (8 decimals), null when none could be read. */
  priceUsd8: string | null;
  quotedAt: number;
};
export type BuildOk = { ok: true; route: BuiltRoute };
export type FailReason = "bad_request" | "busy" | "unavailable" | "refused" | "testnet" | "off" | "not_deployed";
export type Fail = { ok: false; reason: FailReason; message: string };

export const failMessage = (r: FailReason): string =>
  ({
    bad_request: "That request was not valid.",
    busy: "Too many route requests right now. Try again in a few seconds.",
    unavailable: "No route is available right now. Try again shortly.",
    refused: "That route failed a safety check, so it was refused. Try another route.",
    testnet: "Aggregator routes are only available on Base mainnet.",
    off: "Aggregator buys are off on this network.",
    not_deployed: "Stackday is not deployed on Base mainnet yet.",
  })[r];

export const statusFor = (b: { ok: boolean; reason?: FailReason }) =>
  b.ok ? 200 : b.reason === "bad_request" ? 400 : b.reason === "busy" ? 429 : b.reason === "refused" ? 422 : b.reason === "testnet" || b.reason === "off" ? 404 : 503;

export const SOURCE_TIMEOUT_MS = 3_500;
export const LIST_DEADLINE_MS = 6_000;
export const BUILD_DEADLINE_MS = 8_000;
export const LIST_TTL_MS = 10_000;
export const MAX_LIST_PER_MINUTE = 60;
export const MAX_CLIENT_LIST_PER_MINUTE = 12;
export const MAX_BUILD_PER_MINUTE = 60;
export const MAX_CLIENT_BUILD_PER_MINUTE = 6;
/** LI.FI calls per 2 hours, without and with a key. List and build budgets are separate so lists never starve builds. */
export const LIFI_BUDGET = { keyless: { list: 30, build: 36 }, keyed: { list: 600, build: 600 } } as const;
/**
 * Each client's share of the LI.FI budget per 2 hours (red-team L-3), so one visitor cannot spend it for everyone.
 * Past it, that client still gets KyberSwap and Velora; LI.FI shows as "limited" for them only.
 */
export const LIFI_CLIENT_BUDGET = { list: 8, build: 6 } as const;
/** A build whose minimum is this far under the same route's listed estimate (server's own cache) is refused. */
export const MAX_UNDER_LIST_BPS = 200n;
const TWO_HOURS = 2 * 3600 * 1000;

/** At most `limit` uses in a rolling window. */
export class WindowBudget {
  private uses: number[] = [];
  private limit: number;
  private windowMs: number;
  private now: () => number;
  constructor(limit: number, windowMs: number, now: () => number) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
  }
  take(): boolean {
    const t = this.now();
    this.uses = this.uses.filter((x) => t - x < this.windowMs);
    if (this.uses.length >= this.limit) return false;
    this.uses.push(t);
    return true;
  }
}

/** `WindowBudget` per client, bounded: the oldest clients are forgotten. */
export class ClientBudget {
  private uses = new Map<string, number[]>();
  private limit: number;
  private windowMs: number;
  private now: () => number;
  private maxKeys: number;
  constructor(limit: number, windowMs: number, now: () => number, maxKeys = 5_000) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.now = now;
    this.maxKeys = maxKeys;
  }
  has(key: string): boolean {
    const t = this.now();
    return (this.uses.get(key) ?? []).filter((x) => t - x < this.windowMs).length < this.limit;
  }
  take(key: string): boolean {
    const t = this.now();
    const list = (this.uses.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (list.length >= this.limit) return false;
    list.push(t);
    this.uses.delete(key);
    this.uses.set(key, list);
    while (this.uses.size > this.maxKeys) this.uses.delete(this.uses.keys().next().value as string);
    return true;
  }
}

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

const fail = (reason: FailReason, message?: string): Fail => ({ ok: false, reason, message: message ?? failMessage(reason) });
const JSON_HEADERS = { "content-type": "application/json" };
const KYBER = "https://aggregator-api.kyberswap.com/base/api/v1";
const KYBER_HEADERS = { "x-client-id": "stackday" };

export function createRoutesService(deps: Deps) {
  const lists = new TtlCache<ListOk>(LIST_TTL_MS, deps.now, 200);
  const listGlobal = new MinuteLimiter(MAX_LIST_PER_MINUTE, deps.now, 1);
  const listClient = new MinuteLimiter(MAX_CLIENT_LIST_PER_MINUTE, deps.now);
  const buildGlobal = new MinuteLimiter(MAX_BUILD_PER_MINUTE, deps.now, 1);
  const buildClient = new MinuteLimiter(MAX_CLIENT_BUILD_PER_MINUTE, deps.now);
  const budget = deps.lifiKey ? LIFI_BUDGET.keyed : LIFI_BUDGET.keyless;
  const lifiList = new WindowBudget(budget.list, TWO_HOURS, deps.now);
  const lifiBuild = new WindowBudget(budget.build, TWO_HOURS, deps.now);
  const lifiClientList = new ClientBudget(LIFI_CLIENT_BUDGET.list, TWO_HOURS, deps.now);
  const lifiClientBuild = new ClientBudget(LIFI_CLIENT_BUDGET.build, TWO_HOURS, deps.now);
  /** Takes one LI.FI call from this client's share and from the shared budget, or neither. */
  const takeLifi = (shared: WindowBudget, mine: ClientBudget, client: string | undefined) => {
    const key = client ?? "anonymous";
    if (!mine.has(key) || !shared.take()) return false;
    mine.take(key);
    return true;
  };
  const lifiHeaders = (): Record<string, string> => (deps.lifiKey ? { ...JSON_HEADERS, "x-lifi-api-key": deps.lifiKey } : JSON_HEADERS);

  function slot(global: MinuteLimiter, mine: MinuteLimiter, client: string | undefined): boolean {
    if (client !== undefined && !mine.has(client)) return false;
    if (!global.take("all")) return false;
    if (client !== undefined) mine.take(client);
    return true;
  }

  type SourceAnswer = { name: string; routes: ListedRoute[]; status: SourceStatus["status"]; priceUsd8?: bigint | null };

  async function fromLifi(asset: RouteAsset, amount: bigint, client: string | undefined, side: Side): Promise<SourceAnswer> {
    const name = "LI.FI";
    if (!takeLifi(lifiList, lifiClientList, client)) return { name, routes: [], status: "limited" };
    const r = await deps.fetchJson(
      "https://li.quest/v1/advanced/routes",
      {
        method: "POST",
        headers: lifiHeaders(),
        body: JSON.stringify({
          fromChainId: CHAIN_ID_BASE,
          toChainId: CHAIN_ID_BASE,
          fromTokenAddress: srcOf({ asset, side }),
          toTokenAddress: dstOf({ asset, side }),
          fromAmount: amount.toString(),
          options: { order: "CHEAPEST", slippage: SLIPPAGE_BPS / 10_000, allowSwitchChain: false },
        }),
      },
      SOURCE_TIMEOUT_MS,
    );
    if (r.status === 429) return { name, routes: [], status: "limited" };
    if (r.status !== 200) return { name, routes: [], status: "unavailable" };
    const routes = parseLifiRoutes(r.json, { asset, amount, side });
    // LI.FI's own price for the token, used only if the oracle cannot be read.
    let price: bigint | null = null;
    const first = routes[0]?.payload as { action?: { toToken?: { priceUSD?: unknown }; fromToken?: { priceUSD?: unknown } } } | undefined;
    const tok = side === "sell" ? first?.action?.fromToken : first?.action?.toToken;
    if (tok) price = priceToUsd8(tok.priceUSD);
    return { name, routes, status: routes.length ? "ok" : "none", priceUsd8: price };
  }

  async function fromKyber(asset: RouteAsset, amount: bigint, side: Side): Promise<SourceAnswer> {
    const name = "KyberSwap";
    const r = await deps.fetchJson(`${KYBER}/routes?tokenIn=${srcOf({ asset, side })}&tokenOut=${dstOf({ asset, side })}&amountIn=${amount}`, { headers: KYBER_HEADERS }, SOURCE_TIMEOUT_MS);
    if (r.status === 429) return { name, routes: [], status: "limited" };
    if (r.status !== 200) return { name, routes: [], status: "unavailable" };
    const route = parseKyberRoute(r.json, { asset, amount, side });
    return { name, routes: route ? [route] : [], status: route ? "ok" : "none" };
  }

  async function fromVelora(asset: RouteAsset, amount: bigint, side: Side): Promise<SourceAnswer> {
    const name = "Velora (ParaSwap)";
    const [srcDec, dstDec] = side === "sell" ? [asset.decimals, 6] : [6, asset.decimals];
    const r = await deps.fetchJson(
      `https://api.paraswap.io/prices?srcToken=${srcOf({ asset, side })}&destToken=${dstOf({ asset, side })}&amount=${amount}&srcDecimals=${srcDec}&destDecimals=${dstDec}&side=SELL&network=${CHAIN_ID_BASE}&version=6.2`,
      {},
      SOURCE_TIMEOUT_MS,
    );
    if (r.status === 429) return { name, routes: [], status: "limited" };
    if (r.status !== 200) return { name, routes: [], status: "unavailable" };
    const route = parseVeloraRoute(r.json, { asset, amount, side });
    return { name, routes: route ? [route] : [], status: route ? "ok" : "none" };
  }

  async function computeList(asset: RouteAsset, amount: bigint, client: string | undefined, side: Side): Promise<ListOk | Fail> {
    const now = deps.now();
    const guard = (name: string, p: Promise<SourceAnswer>) =>
      within(p.catch((): SourceAnswer => ({ name, routes: [], status: "unavailable" })), SOURCE_TIMEOUT_MS + 500, { name, routes: [], status: "unavailable" });
    const oracle = asset.feed && deps.oracle ? within(deps.oracle(asset.feed).catch(() => undefined), SOURCE_TIMEOUT_MS, undefined) : Promise.resolve(undefined);
    if (side === "sell") {
      // A sale is sized in the asset: its dollar limits are checked at the oracle price before anyone is asked.
      const o = await oracle;
      if (!o || o.price <= 0n) return fail("unavailable", "The market price could not be read, so no sale routes were fetched. Try again.");
      const value = (amount * o.price) / 10n ** BigInt(asset.decimals) / 100n;
      if (value < MIN_SELL_USDC) return fail("bad_request", "The smallest sale is worth $1.");
      if (value > MAX_SELL_USDC) return fail("bad_request", "The largest sale is worth $10,000.");
    }
    const [answers, o] = await Promise.all([
      Promise.all([guard("LI.FI", fromLifi(asset, amount, client, side)), guard("KyberSwap", fromKyber(asset, amount, side)), guard("Velora (ParaSwap)", fromVelora(asset, amount, side))]),
      oracle,
    ]);
    const routes = answers.flatMap((a) => a.routes);
    if (routes.length === 0) return fail(answers.every((a) => a.status === "limited") ? "busy" : "unavailable");
    const price = o && o.price > 0n ? o.price : (answers.find((a) => a.priceUsd8)?.priceUsd8 ?? null);
    return {
      ok: true,
      asset: asset.symbol,
      side,
      amount: amount.toString(),
      decimals: asset.decimals,
      routes: rankRoutes(routes, amount, asset.decimals, price, side),
      sources: answers.map((a) => ({ name: a.name, status: a.status })),
      priceUsd8: price === null ? null : price.toString(),
      quotedAt: now,
    };
  }

  async function computeBuild(req: {
    asset: RouteAsset;
    amount: bigint;
    account: Address;
    vault: Address;
    provider: ProviderId;
    tool: string;
    payload: unknown;
    side?: Side;
  }, client: string | undefined): Promise<BuildOk | Fail> {
    const { asset, amount, account } = req;
    const side: Side = req.side ?? "buy";
    // On a sell the receiver is the wallet itself, whatever was sent.
    const vault = side === "sell" ? account : req.vault;
    const e = { asset, amount, side };
    const ctx = { asset, amount, account, vault, side };
    // The oracle is read alongside the provider call (red-team M-1: the 3% rule at build time).
    const oraclePromise =
      asset.feed && deps.oracle ? within(deps.oracle(asset.feed).catch(() => undefined), SOURCE_TIMEOUT_MS, undefined) : Promise.resolve(undefined);
    if (deps.vaultOf && side === "buy") {
      const own = await within(deps.vaultOf(account).catch(() => undefined), SOURCE_TIMEOUT_MS, undefined);
      if (!own) return fail("unavailable", "Your Stackday vault could not be confirmed right now. Try again.");
      if (!sameAddr(own, vault)) return fail("bad_request", "The vault must be your own Stackday vault.");
    }
    let built: Omit<BuiltRoute, "builtAt"> | null = null;
    if (req.provider === "lifi") {
      const step = checkLifiStep(req.payload, e);
      if (!step || step.tool !== req.tool) return fail("bad_request", "That route does not match your order. Refresh the routes.");
      if (!takeLifi(lifiBuild, lifiClientBuild, client)) return fail("busy", "LI.FI's free limit is used up for now. Pick another route or try later.");
      // A fresh copy with only the sender and receiver set: LI.FI builds the transaction from this step.
      const payload = JSON.parse(JSON.stringify(req.payload)) as { action: Record<string, unknown> };
      payload.action.fromAddress = account;
      payload.action.toAddress = vault;
      const r = await deps.fetchJson("https://li.quest/v1/advanced/stepTransaction", { method: "POST", headers: lifiHeaders(), body: JSON.stringify(payload) }, SOURCE_TIMEOUT_MS + 1_500);
      if (r.status === 429) return fail("busy", "LI.FI is limiting requests right now. Pick another route or try later.");
      if (r.status !== 200) return fail("unavailable", "LI.FI could not build this route right now. Refresh or pick another.");
      built = parseLifiBuilt(r.json, ctx, req.tool, toolNameOf(req.tool, req.payload));
    } else if (req.provider === "kyberswap") {
      if (!checkKyberSummary(req.payload, e) || req.tool !== "kyberswap") return fail("bad_request", "That route does not match your order. Refresh the routes.");
      const r = await deps.fetchJson(
        `${KYBER}/route/build`,
        {
          method: "POST",
          headers: { ...JSON_HEADERS, ...KYBER_HEADERS },
          body: JSON.stringify({ routeSummary: req.payload, sender: account, recipient: vault, slippageTolerance: SLIPPAGE_BPS }),
        },
        SOURCE_TIMEOUT_MS + 1_500,
      );
      if (r.status !== 200) return fail("unavailable", "KyberSwap could not build this route right now. Refresh or pick another.");
      built = parseKyberBuilt(r.json, ctx);
    } else {
      if (!checkVeloraPriceRoute(req.payload, e) || req.tool !== "velora") return fail("bad_request", "That route does not match your order. Refresh the routes.");
      // ignoreChecks: the approval happens in the same signing flow, so the wallet has no allowance yet. The browser
      // simulates approve and swap together before anything is signed.
      const r = await deps.fetchJson(
        `https://api.paraswap.io/transactions/${CHAIN_ID_BASE}?ignoreChecks=true`,
        {
          method: "POST",
          headers: JSON_HEADERS,
          body: JSON.stringify({
            priceRoute: req.payload,
            srcToken: srcOf(e),
            destToken: dstOf(e),
            srcAmount: amount.toString(),
            slippage: SLIPPAGE_BPS,
            userAddress: account,
            receiver: vault,
          }),
        },
        SOURCE_TIMEOUT_MS + 1_500,
      );
      if (r.status !== 200) return fail("unavailable", "Velora could not build this route right now. Refresh or pick another.");
      built = parseVeloraBuilt(r.json, req.payload, ctx);
    }
    if (!built) return fail("unavailable", `${PROVIDER_NAME[req.provider]} gave an answer we could not read. Refresh or pick another route.`);
    const check = validateBuiltTx(built, { account, vault, token: asset.token, amount, side });
    if (!check.ok) return fail("refused", `That route failed a safety check (${check.reason}), so it was refused. Try another route.`);
    // Best effort: the same route in this server's own recent list (not the echoed payload). The cache is short, so
    // this often has nothing to compare with; the oracle rule below is the real check.
    const listed = lists.peek(`${side}:${asset.symbol}:${amount}`)?.routes.find((r) => r.provider === req.provider && r.tool === req.tool);
    if (listed && BigInt(built.minOut) * 10_000n < BigInt(listed.out) * (10_000n - MAX_UNDER_LIST_BPS)) {
      return fail("refused", "That route came back far below its quote, so it was refused. Refresh or pick another route.");
    }
    const oracle = await oraclePromise;
    const nowS = Math.floor(deps.now() / 1000);
    const floor =
      side === "sell"
        ? checkSellOracleFloor({ minOutUsdc: BigInt(built.minOut), decimals: asset.decimals, amount, oracle, nowS })
        : checkOracleFloor({ minOut: BigInt(built.minOut), decimals: asset.decimals, amount, oracle, nowS });
    if (floor.status === "unreadable") return fail("unavailable", "The market price check could not run right now, so nothing was built. Try again.");
    if (side === "sell" && "valueUsdc" in floor && floor.valueUsdc > MAX_SELL_USDC) return fail("bad_request", "The largest sale is worth $10,000.");
    const refusal = oracleRefusal(floor, side);
    if (refusal || (floor.status !== "ok" && floor.status !== "stale")) return fail(floor.status === "refused" ? "refused" : "unavailable", refusal ?? failMessage("refused"));
    return { ok: true, route: { ...built, builtAt: deps.now(), oracleCheck: floor.status } };
  }

  return {
    /** Address-free routes for one exact amount, best first. Cached for 10 s when at least one route came back. */
    async list(asset: RouteAsset, amount: bigint, client?: string, side: Side = "buy"): Promise<ListOk | Fail> {
      const key = `${side}:${asset.symbol}:${amount}`;
      const hit = lists.peek(key);
      if (hit) return hit;
      if (!slot(listGlobal, listClient, client)) return fail("busy");
      const answer = await within(
        lists.get(key, () => computeList(asset, amount, client, side) as Promise<ListOk>, (v) => (v as ListOk | Fail).ok === true),
        LIST_DEADLINE_MS,
        fail("unavailable") as unknown as ListOk,
      );
      return answer as ListOk | Fail;
    },

    /** Builds the transaction for one picked route, with the wallet as sender and the vault as receiver. Never cached. */
    async build(
      req: { asset: RouteAsset; amount: bigint; account: Address; vault: Address; provider: ProviderId; tool: string; payload: unknown; side?: Side },
      client?: string,
    ): Promise<BuildOk | Fail> {
      if (!slot(buildGlobal, buildClient, client)) return fail("busy");
      return within(computeBuild(req, client).catch(() => fail("unavailable")), BUILD_DEADLINE_MS, fail("unavailable"));
    },
  };
}
