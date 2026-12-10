/**
 * AI red-team tests for the aggregator buy path (docs/audits/2026-12-10-aggregation/redteam.md). Each control has an
 * attack and a normal-use test. Tests named "FINDING" pinned the weak behaviour found in the audit; after the fixes
 * (M-1, L-1, L-3) they are renamed "FIXED" and now prove the fix.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import lifiRoutes from "./fixtures/lifi-routes.json" with { type: "json" };
import lifiStepTx from "./fixtures/lifi-steptx.json" with { type: "json" };
import kyberRoutes from "./fixtures/kyber-routes.json" with { type: "json" };
import kyberBuild from "./fixtures/kyber-build.json" with { type: "json" };
import veloraPrices from "./fixtures/velora-prices.json" with { type: "json" };
import veloraTx from "./fixtures/velora-tx.json" with { type: "json" };
import {
  ROUTERS,
  SIM,
  USDC_BASE,
  checkLifiStep,
  checkSimulation,
  checkVeloraPriceRoute,
  isStale,
  parseBuildRequest,
  parseKyberBuilt,
  parseLifiBuilt,
  parseListRequest,
  validateBuiltTx,
  type Address,
  type BuiltRoute,
  type RouteAsset,
  type SimResult,
  type Transfer,
} from "./core.ts";
import { approveCall, swapCall } from "./simulate.ts";
import { LIFI_BUDGET, LIFI_CLIENT_BUDGET, createRoutesService, type Deps, type ListOk } from "./service.ts";
import { contentSecurityPolicy } from "../security-headers.ts";
import { NETWORKS, deploymentProblem, rpcUrlsFor } from "../network.ts";
import { clientIp } from "../server/rate-limit.ts";
import BASE_PLACEHOLDER from "../test-fixtures/base-placeholder.json" with { type: "json" };

const ASSET: RouteAsset = { symbol: "AAPLc", token: "0xb200000000000000000000C2e324d24d7eEcd1fb", decimals: 8, feed: "0x787f13dEa48Db0897CbCDD985de77809D837F988" };
const AMOUNT = 100_000_000n;
const ACCOUNT = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb" as Address;
const VAULT = "0x787f13dEa48Db0897CbCDD985de77809D837F988" as Address;
const STRANGER = "0x0000000000000000000000000000000000bad001" as Address;
const ctx = { asset: ASSET, amount: AMOUNT, account: ACCOUNT, vault: VAULT };
const req = { account: ACCOUNT, vault: VAULT, token: ASSET.token, amount: AMOUNT };
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const lifiBuilt = (): BuiltRoute => ({ ...parseLifiBuilt(lifiStepTx, ctx, "fly", "Fly")!, builtAt: 1 });
const word = (n: bigint) => n.toString(16).padStart(64, "0");
const T0 = 1_796_900_000_000;

function service(over: Partial<Deps> = {}, answers: Record<string, { status: number; json: unknown }> = {}) {
  const clock = { t: T0 };
  const calls: { url: string; body?: string }[] = [];
  const deps: Deps = {
    now: () => clock.t,
    oracle: async () => ({ price: 35_137_293_501n, updatedAt: Math.floor(T0 / 1000) }),
    vaultOf: async () => VAULT,
    fetchJson: async (url, init) => {
      calls.push({ url, body: init.body });
      if (url.includes("li.quest/v1/advanced/routes")) return answers.lifi ?? { status: 200, json: lifiRoutes };
      if (url.includes("li.quest/v1/advanced/stepTransaction")) return answers.lifiTx ?? { status: 200, json: lifiStepTx };
      if (url.includes("kyberswap.com") && url.includes("/routes?")) return answers.kyber ?? { status: 200, json: kyberRoutes };
      if (url.includes("kyberswap.com") && url.includes("/route/build")) return answers.kyberTx ?? { status: 200, json: kyberBuild };
      if (url.includes("paraswap.io/prices")) return answers.velora ?? { status: 200, json: veloraPrices };
      if (url.includes("paraswap.io/transactions")) return answers.veloraTx ?? { status: 200, json: veloraTx };
      return { status: 0, json: null };
    },
    ...over,
  };
  return { clock, calls, svc: createRoutesService(deps) };
}
const buildReq = (list: ListOk, provider: string) => {
  const r = list.routes.find((x) => x.provider === provider)!;
  return { asset: ASSET, amount: AMOUNT, account: ACCOUNT, vault: VAULT, provider: r.provider, tool: r.tool, payload: clone(r.payload) };
};

/* R-1 router allowlist ------------------------------------------------------------------------------------- */

test("R-1 attack: router or spender off the list, mixed providers, a spender that differs from the router", () => {
  const l = lifiBuilt();
  const proxyLike = "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaF" as Address; // one character off the LI.FI Diamond
  assert.equal(validateBuiltTx({ ...l, to: proxyLike, spender: proxyLike }, req).ok, false);
  assert.equal(validateBuiltTx({ ...l, spender: ROUTERS.velora[0] }, req).ok, false);
  const k = parseKyberBuilt(kyberBuild, ctx)!;
  // The two Kyber routers are each allowed, but spender must equal `to`.
  const other = ROUTERS.kyberswap.find((r) => r.toLowerCase() !== k.to.toLowerCase())!;
  assert.equal(validateBuiltTx({ ...k, spender: other }, req).ok, false);
});

test("R-1 control: the recorded routes pass, and letter case does not matter", () => {
  const l = lifiBuilt();
  assert.deepEqual(validateBuiltTx({ ...l, to: l.to.toLowerCase() as Address, spender: l.spender.toUpperCase().replace("0X", "0x") as Address }, req), { ok: true });
});

/* R-2 exact approval ---------------------------------------------------------------------------------------- */

test("R-2 attack: a route that asks for a different amount is refused, so the approval can never be larger than the buy", () => {
  const l = lifiBuilt();
  assert.equal(validateBuiltTx({ ...l, amountIn: (AMOUNT * 2n).toString() }, req).ok, false);
});

test("R-2 control: the approval is exactly the amount, to the router, and the swap sends no ETH", () => {
  const l = lifiBuilt();
  const a = approveCall(l);
  assert.equal(a.to, USDC_BASE);
  assert.equal(a.functionName, "approve");
  assert.equal(a.args[0], l.spender);
  assert.equal(a.args[1], AMOUNT);
  assert.equal(swapCall(l).value, 0n);
});

/* R-3 receiver check (substring) ---------------------------------------------------------------------------- */

test("R-3 FIXED (L-1): the receiver is decoded from the calldata; a receiver moved elsewhere with the vault bytes appended is refused", () => {
  const l = lifiBuilt();
  const vaultHex = VAULT.slice(2).toLowerCase();
  const moved = l.data.toLowerCase().split(vaultHex).join(STRANGER.slice(2).toLowerCase());
  assert.equal(validateBuiltTx({ ...l, data: moved as `0x${string}` }, req).ok, false); // control: vault gone, refused
  const appended = (moved + "000000000000000000000000" + vaultHex) as `0x${string}`;
  // Was accepted by the substring match. Now the decoded receiver (the stranger) is compared with the vault.
  assert.deepEqual(validateBuiltTx({ ...l, data: appended }, req), { ok: false, reason: "vault is not the receiver" });
});

test("R-3 FIXED (L-1): the floor is decoded too; an unaligned copy of the floor word no longer passes", () => {
  const l = lifiBuilt();
  const w = word(BigInt(l.calldataMin));
  const stripped = ("0x" + l.data.slice(2).toLowerCase().split(w).join("0".repeat(64))) as `0x${string}`;
  assert.equal(validateBuiltTx({ ...l, data: stripped }, req).ok, false); // control: no floor, refused
  // Put the floor word across a 32-byte boundary (2 hex chars of offset): it is not a real argument, and is refused.
  const unaligned = (stripped + "ab" + w + "00".repeat(31)) as `0x${string}`;
  assert.equal(validateBuiltTx({ ...l, data: unaligned }, req).ok, false);
});

/* R-4 simulation fail-closed --------------------------------------------------------------------------------- */

const POOL = "0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6" as Address;
const flow = (received: bigint, spent: bigint): Transfer[] => [
  { token: USDC_BASE, from: ACCOUNT, to: ROUTERS.lifi[0], value: spent },
  { token: ASSET.token, from: POOL, to: VAULT, value: received },
];
const who = { account: ACCOUNT, vault: VAULT, token: ASSET.token, transfers: flow(2_000n, AMOUNT) };
const okSim = (received: bigint, spent: bigint): SimResult => {
  const r: SimResult = [];
  r[SIM.vaultBefore] = { ok: true, value: 0n };
  r[SIM.usdcBefore] = { ok: true, value: 1_000n * 10n ** 6n };
  r[SIM.approve] = { ok: true };
  r[SIM.swap] = { ok: true };
  r[SIM.vaultAfter] = { ok: true, value: received };
  r[SIM.usdcAfter] = { ok: true, value: 1_000n * 10n ** 6n - spent };
  return r;
};

test("R-4 attack: every odd or missing simulation result refuses", () => {
  const p = { ...who, amount: AMOUNT, minOut: 1_000n };
  for (const bad of [null, undefined, [], okSim(2_000n, AMOUNT).slice(0, 5)]) assert.equal(checkSimulation(bad as SimResult, p).ok, false);
  const noValue = okSim(2_000n, AMOUNT);
  noValue[SIM.vaultAfter] = { ok: true };
  assert.equal(checkSimulation(noValue, p).ok, false);
  const failedApprove = okSim(2_000n, AMOUNT);
  failedApprove[SIM.approve] = { ok: false };
  assert.equal(checkSimulation(failedApprove, p).ok, false);
  // A vault balance that goes down (or a negative value) never counts as received.
  const down = okSim(0n, AMOUNT);
  down[SIM.vaultBefore] = { ok: true, value: 5_000n };
  assert.equal(checkSimulation(down, p).ok, false);
  assert.equal(checkSimulation(okSim(2_000n, AMOUNT + 1n), p).ok, false);
  assert.equal(checkSimulation(okSim(999n, AMOUNT), p).ok, false);
  assert.equal(checkSimulation(okSim(2_000n, AMOUNT), { ...who, amount: AMOUNT, minOut: 0n }).ok, false);
});

test("R-4 control: a clean simulation passes", () => {
  assert.deepEqual(checkSimulation(okSim(1_000n, AMOUNT), { ...who, amount: AMOUNT, minOut: 1_000n }), { ok: true, received: 1_000n, spent: AMOUNT });
});

test("R-4 FIXED (M-1): the simulation refuses another token leaving the wallet, extra USDC, or the asset going elsewhere", () => {
  const p = { ...who, amount: AMOUNT, minOut: 1_000n };
  const weth = "0x4200000000000000000000000000000000000006" as Address;
  // The balances look fine, but the swap also pulls WETH the wallet had approved to the router long ago.
  assert.equal(checkSimulation(okSim(2_000n, AMOUNT), { ...p, transfers: [...flow(2_000n, AMOUNT), { token: weth, from: ACCOUNT, to: STRANGER, value: 10n ** 18n }] }).ok, false);
  // USDC sent in two parts adding up to more than the amount.
  assert.equal(checkSimulation(okSim(2_000n, AMOUNT), { ...p, transfers: [...flow(2_000n, AMOUNT), { token: USDC_BASE, from: ACCOUNT, to: STRANGER, value: 1n }] }).ok, false);
  // Most of the stock goes to a stranger, the vault gets just its minimum.
  assert.equal(checkSimulation(okSim(2_000n, AMOUNT), { ...p, transfers: [...flow(2_000n, AMOUNT), { token: ASSET.token, from: POOL, to: STRANGER, value: 38_000n }] }).ok, false);
  // No logs at all: refused.
  assert.equal(checkSimulation(okSim(2_000n, AMOUNT), { ...p, transfers: null }).ok, false);
});

/* R-5 stale quotes ------------------------------------------------------------------------------------------- */

test("R-5 attack: a build older than 30 s, or one dated in the future, is stale", () => {
  assert.equal(isStale(0, 30_001), true);
  assert.equal(isStale(10_000, 0), true);
});

test("R-5 control: a fresh build is not stale, and a few seconds of clock skew are tolerated", () => {
  assert.equal(isStale(0, 29_999), false);
  assert.equal(isStale(4_000, 0), false);
});

/* R-6 build versus the listed quote -------------------------------------------------------------------------- */

test("R-6 FIXED (M-1): a provider build that returns far less than the listed quote is refused", async () => {
  // KyberSwap answers the build with an amountOut of 5% of the quote; the calldata carries the vault and a floor
  // matching that small amount. Nothing compares the build with the listed route or the oracle.
  const k = clone(kyberBuild) as { code: number; data: Record<string, unknown> };
  const realOut = BigInt(k.data.amountOut as string);
  const tiny = realOut / 20n;
  const tinyMin = (tiny * 9_950n) / 10_000n;
  const realMin = (realOut * 9_950n) / 10_000n;
  k.data.amountOut = tiny.toString();
  k.data.data = (k.data.data as string).toLowerCase().split(word(realMin)).join(word(tinyMin));
  const { svc } = service({}, { kyberTx: { status: 200, json: k } });
  const list = (await svc.list(ASSET, AMOUNT, "a")) as ListOk;
  const listed = list.routes.find((r) => r.provider === "kyberswap")!;
  assert.ok(listed);
  const b = await svc.build(buildReq(list, "kyberswap"), "a");
  assert.equal(!b.ok && b.reason, "refused", JSON.stringify(b));
});

test("R-6 FIXED (M-1): with no list to compare with, the 3% oracle rule refuses the same build; an unreadable oracle refuses too", async () => {
  const k = clone(kyberBuild) as { code: number; data: Record<string, unknown> };
  const realOut = BigInt(k.data.amountOut as string);
  const tiny = realOut / 20n;
  k.data.amountOut = tiny.toString();
  k.data.data = (k.data.data as string).toLowerCase().split(word((realOut * 9_950n) / 10_000n)).join(word((tiny * 9_950n) / 10_000n));
  // The list is served by one service, the build by a fresh one (another server instance, or the cache expired).
  const lister = service();
  const list = (await lister.svc.list(ASSET, AMOUNT, "a")) as ListOk;
  const builder = service({}, { kyberTx: { status: 200, json: k } });
  const b = await builder.svc.build(buildReq(list, "kyberswap"), "a");
  assert.equal(!b.ok && b.reason, "refused", JSON.stringify(b));
  assert.match(!b.ok ? b.message : "", /97%/);
  const blind = service({ oracle: async () => undefined });
  const u = await blind.svc.build(buildReq(list, "kyberswap"), "a");
  assert.equal(!u.ok && u.reason, "unavailable");
  // An old oracle (market closed): the last price is used with a 90% band; the honest build passes, marked stale for the browser.
  const old = service({ oracle: async () => ({ price: 35_137_293_501n, updatedAt: Math.floor(T0 / 1000) - 27 * 3600 }) });
  const s = await old.svc.build(buildReq(list, "kyberswap"), "a");
  assert.equal(s.ok && s.route.oracleCheck, "stale");
  const fresh = await service().svc.build(buildReq(list, "kyberswap"), "a");
  assert.equal(fresh.ok && fresh.route.oracleCheck, "ok");
});

test("R-6 control: the honest build matches the listed estimate", async () => {
  const { svc } = service();
  const list = (await svc.list(ASSET, AMOUNT, "a")) as ListOk;
  const listed = list.routes.find((r) => r.provider === "kyberswap")!;
  const b = await svc.build(buildReq(list, "kyberswap"), "a");
  assert.equal(b.ok, true);
  if (!b.ok) return;
  const gap = BigInt(listed.out) > BigInt(b.route.out) ? BigInt(listed.out) - BigInt(b.route.out) : BigInt(b.route.out) - BigInt(listed.out);
  assert.ok(gap * 100n <= BigInt(listed.out), "within 1%");
});

/* R-7 server: vault ownership, sender and receiver ------------------------------------------------------------ */

test("R-7 attack: someone else's vault, an unreadable factory, or a payload that names another receiver", async () => {
  const other = service({ vaultOf: async () => STRANGER });
  const list = (await other.svc.list(ASSET, AMOUNT, "a")) as ListOk;
  const before = other.calls.length;
  const b1 = await other.svc.build(buildReq(list, "lifi"), "a");
  assert.equal(b1.ok, false);
  assert.equal(other.calls.length, before, "no provider is asked to build for a vault that is not the account's");
  const down = service({ vaultOf: async () => undefined });
  const l2 = (await down.svc.list(ASSET, AMOUNT, "a")) as ListOk;
  assert.equal((await down.svc.build(buildReq(l2, "lifi"), "a")).ok, false);
  // The LI.FI payload comes from the browser; sender and receiver set in it are overwritten.
  const s = service();
  const l3 = (await s.svc.list(ASSET, AMOUNT, "a")) as ListOk;
  const r = buildReq(l3, "lifi");
  (r.payload as { action: Record<string, unknown> }).action.toAddress = STRANGER;
  (r.payload as { action: Record<string, unknown> }).action.fromAddress = STRANGER;
  await s.svc.build(r, "a");
  const sent = s.calls.find((c) => c.url.includes("stepTransaction"))!;
  const body = JSON.parse(sent.body!) as { action: { toAddress: string; fromAddress: string } };
  assert.equal(body.action.toAddress, VAULT);
  assert.equal(body.action.fromAddress, ACCOUNT);
});

test("R-7 control: the account's own vault builds", async () => {
  const s = service();
  const list = (await s.svc.list(ASSET, AMOUNT, "a")) as ListOk;
  const b = await s.svc.build(buildReq(list, "lifi"), "a");
  assert.equal(b.ok, true, JSON.stringify(b));
});

/* R-8 request parsing, open proxy ----------------------------------------------------------------------------- */

test("R-8 attack: odd amounts, assets, addresses, providers and tools are refused before any outside call", () => {
  const assets = [ASSET];
  for (const amount of ["1e8", "-1", "0x10", "100000000.5", "10000000001", " 100000000", "100000000\n"]) {
    assert.equal(parseListRequest(new URLSearchParams({ asset: "AAPLc", amount }), assets).ok, false, amount);
  }
  for (const asset of ["aaplc", "AAPLc ", "../AAPLc", "USDC"]) assert.equal(parseListRequest(new URLSearchParams({ asset, amount: "100000000" }), assets).ok, false, asset);
  const base = { asset: "AAPLc", amount: "100000000", account: ACCOUNT, vault: VAULT, provider: "lifi", tool: "fly", payload: {} };
  for (const bad of [
    { ...base, vault: ACCOUNT.toLowerCase() },
    { ...base, vault: USDC_BASE },
    { ...base, vault: ASSET.token },
    { ...base, vault: "0x0000000000000000000000000000000000000000" },
    { ...base, provider: "odos" },
    { ...base, tool: "fly/../../x" },
    { ...base, tool: "a".repeat(41) },
    { ...base, payload: { x: "a".repeat(130_000) } },
  ]) assert.equal(parseBuildRequest(bad, assets).ok, false, JSON.stringify(bad).slice(0, 80));
});

test("R-8 control: every outside call goes to a fixed host, and a list sends no address", async () => {
  const s = service();
  const list = (await s.svc.list(ASSET, AMOUNT, "a")) as ListOk;
  for (const c of s.calls) assert.ok(/^https:\/\/(li\.quest|aggregator-api\.kyberswap\.com|api\.paraswap\.io)\//.test(c.url), c.url);
  for (const c of s.calls) assert.ok(!(c.url + (c.body ?? "")).toLowerCase().includes(ACCOUNT.slice(2).toLowerCase()));
  const n = s.calls.length;
  await s.svc.build(buildReq(list, "kyberswap"), "a");
  // The build goes to the ONE provider picked.
  assert.deepEqual(s.calls.slice(n).map((c) => new URL(c.url).host), ["aggregator-api.kyberswap.com"]);
});

/* R-9 cross-chain and fee checks on echoed payloads ---------------------------------------------------------- */

test("R-9 attack: an echoed LI.FI step that bridges, or a Velora route with a foreign transfer proxy, is refused", () => {
  const step = clone(lifiStepTx) as { action: Record<string, unknown>; includedSteps: Record<string, unknown>[] };
  const e = { asset: ASSET, amount: AMOUNT };
  assert.ok(checkLifiStep(step, e));
  assert.equal(checkLifiStep({ ...step, action: { ...step.action, toChainId: 1 } }, e), null);
  assert.equal(checkLifiStep({ ...step, includedSteps: [...step.includedSteps, { type: "cross" }] }, e), null);
  const p = clone(veloraPrices.priceRoute) as Record<string, unknown>;
  assert.equal(checkVeloraPriceRoute(p, e), true);
  assert.equal(checkVeloraPriceRoute({ ...p, tokenTransferProxy: STRANGER }, e), false);
  assert.equal(checkVeloraPriceRoute({ ...p, version: "5" }, e), false);
});

test("R-9 control: the recorded LI.FI step and Velora route pass", () => {
  assert.ok(checkLifiStep(lifiStepTx, { asset: ASSET, amount: AMOUNT }));
  assert.equal(checkVeloraPriceRoute(veloraPrices.priceRoute, { asset: ASSET, amount: AMOUNT }), true);
});

/* R-10 limits, failure caching, shared LI.FI budget ----------------------------------------------------------- */

test("R-10 FIXED (L-3): one client varying the amount can no longer spend the keyless LI.FI list budget for everyone", async () => {
  const s = service();
  let lists = 0;
  for (let minute = 0; minute < 3; minute++) {
    for (let i = 0; i < 12; i++) {
      await s.svc.list(ASSET, AMOUNT + BigInt(minute * 100 + i), "attacker");
      lists++;
    }
    s.clock.t += 60_001;
  }
  assert.ok(lists >= LIFI_BUDGET.keyless.list);
  const lifiCalls = s.calls.filter((c) => c.url.includes("advanced/routes")).length;
  assert.equal(lifiCalls, LIFI_CLIENT_BUDGET.list, "the attacker only spent its own share");
  const victim = (await s.svc.list(ASSET, AMOUNT, "victim")) as ListOk;
  assert.equal(victim.ok, true);
  assert.equal(victim.sources.find((x) => x.name === "LI.FI")?.status, "ok");
});

test("R-10 control: a failed list is never cached, a good one is", async () => {
  const s = service({}, { lifi: { status: 500, json: null }, kyber: { status: 500, json: null }, velora: { status: 500, json: null } });
  assert.equal((await s.svc.list(ASSET, AMOUNT, "a")).ok, false);
  const n = s.calls.length;
  await s.svc.list(ASSET, AMOUNT, "a");
  assert.ok(s.calls.length > n, "asked again after a failure");
  const g = service();
  await g.svc.list(ASSET, AMOUNT, "a");
  const m = g.calls.length;
  await g.svc.list(ASSET, AMOUNT, "b");
  assert.equal(g.calls.length, m, "second list served from cache");
});

/* R-11 error leakage ----------------------------------------------------------------------------------------- */

test("R-11 attack: provider errors and odd answers come back as short fixed messages, no URLs or stack traces", async () => {
  const s = service({}, { kyberTx: { status: 500, json: { message: "internal at /srv/app.js:10 key=abc" } } });
  const list = (await s.svc.list(ASSET, AMOUNT, "a")) as ListOk;
  const b = await s.svc.build(buildReq(list, "kyberswap"), "a");
  assert.equal(b.ok, false);
  if (b.ok) return;
  assert.doesNotMatch(b.message, /http|\/srv|key=|at /i);
  const t = service({ fetchJson: async () => { throw new Error("boom /secret/path"); } });
  const l = await t.svc.list(ASSET, AMOUNT, "a");
  assert.equal(l.ok, false);
  if (!l.ok) assert.doesNotMatch(l.message, /boom|secret/);
});

test("R-11 control: a refused build names only the failed check", async () => {
  const k = clone(kyberBuild) as { data: Record<string, unknown> };
  k.data.routerAddress = STRANGER;
  const s = service({}, { kyberTx: { status: 200, json: k } });
  const list = (await s.svc.list(ASSET, AMOUNT, "a")) as ListOk;
  const b = await s.svc.build(buildReq(list, "kyberswap"), "a");
  assert.equal(b.ok, false);
  if (!b.ok) assert.match(b.message, /router not allowed/);
});

/* R-12 gating and CSP ---------------------------------------------------------------------------------------- */

test("R-12 attack: testnet has the aggregator and CoW paths off; the mainnet placeholder blocks every send", () => {
  assert.equal(NETWORKS["base-sepolia"].features.aggregatorBuys, false);
  assert.equal(NETWORKS["base-sepolia"].features.cowRecurring, false);
  assert.notEqual(deploymentProblem({ ...NETWORKS.base, deployment: BASE_PLACEHOLDER }), null);
});

test("R-12 control: the mainnet CSP lets the browser reach only our own API, the Base RPCs and the chart, never an aggregator or CoW", () => {
  const net = NETWORKS.base;
  const csp = contentSecurityPolicy({ isDev: false, rpcUrl: net.rpcUrls[0], testnetHosts: false, extraConnect: [...rpcUrlsFor(net, undefined), net.explorerApi] });
  const connect = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("connect-src"))!;
  assert.match(connect, /'self'/);
  for (const host of ["li.quest", "kyberswap", "paraswap", "velora", "cow.fi", "sepolia"]) assert.ok(!connect.includes(host), host);
  for (const u of net.rpcUrls) assert.ok(connect.includes(new URL(u).origin), u);
});

/* R-13 per-client limits and the client address ---------------------------------------------------------------- */

test("R-13 attack: spoofed forwarding headers do not give a fresh client bucket; a 7th build in a minute is refused", async () => {
  const h = new Headers({ "x-real-ip": "203.0.113.7", "x-forwarded-for": "198.51.100.1", forwarded: "for=198.51.100.2", "x-client-ip": "198.51.100.3" });
  assert.equal(clientIp(h, { VERCEL: "1" }), "203.0.113.7");
  assert.equal(clientIp(new Headers({ "x-forwarded-for": "198.51.100.1" }), {}), "local");
  const s = service();
  const list = (await s.svc.list(ASSET, AMOUNT, "a")) as ListOk;
  const r = buildReq(list, "kyberswap");
  for (let i = 0; i < 6; i++) assert.equal((await s.svc.build(r, "a")).ok, true, `build ${i + 1}`);
  const seventh = await s.svc.build(r, "a");
  assert.equal(seventh.ok, false);
  if (!seventh.ok) assert.equal(seventh.reason, "busy");
});

test("R-13 control: another client still builds while the first is limited", async () => {
  const s = service();
  const list = (await s.svc.list(ASSET, AMOUNT, "a")) as ListOk;
  const r = buildReq(list, "kyberswap");
  for (let i = 0; i < 7; i++) await s.svc.build(r, "a");
  assert.equal((await s.svc.build(r, "b")).ok, true);
});
