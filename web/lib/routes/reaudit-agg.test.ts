/**
 * AI re-audit tests for the route fixes (docs/audits/2026-12-10-aggregation/redteam.md, "Re-audit of the fixes").
 * Written independently of redteam-agg.test.ts. Each fixed finding has an attack and a control test. Tests named
 * "RESIDUAL" pin behaviour that is still weak after the fixes; a later fix shows up as a failing test to flip ("FIXED").
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeFunctionData, encodeFunctionData, parseAbi } from "viem";
import lifiRoutes from "./fixtures/lifi-routes.json" with { type: "json" };
import lifiStepTx from "./fixtures/lifi-steptx.json" with { type: "json" };
import kyberRoutes from "./fixtures/kyber-routes.json" with { type: "json" };
import kyberBuild from "./fixtures/kyber-build.json" with { type: "json" };
import veloraPrices from "./fixtures/velora-prices.json" with { type: "json" };
import veloraTx from "./fixtures/velora-tx.json" with { type: "json" };
import {
  ROUTERS,
  TRANSFER_TOPIC,
  USDC_BASE,
  checkOracleFloor,
  checkTransfers,
  parseKyberBuilt,
  parseLifiBuilt,
  parseVeloraBuilt,
  transfersFromLogs,
  validateBuiltTx,
  type Address,
  type BuiltRoute,
  type RouteAsset,
  type Transfer,
} from "./core.ts";
import { decodeSwap } from "./decode.ts";
import { simulateRoute } from "./simulate.ts";
import { LIFI_BUDGET, LIFI_CLIENT_BUDGET, createRoutesService, type Deps, type ListOk } from "./service.ts";

const ASSET: RouteAsset = { symbol: "AAPLc", token: "0xb200000000000000000000C2e324d24d7eEcd1fb", decimals: 8, feed: "0x787f13dEa48Db0897CbCDD985de77809D837F988" };
const AMOUNT = 100_000_000n; // 100 USDC
const ACCOUNT = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb" as Address;
const VAULT = "0x787f13dEa48Db0897CbCDD985de77809D837F988" as Address;
const OTHER_WALLET = "0x00000000000000000000000000000000a11ce0b0" as Address;
const STRANGER = "0x0000000000000000000000000000000000bad0c1" as Address;
const POOL = "0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6" as Address;
const T0 = 1_796_900_000_000;
const PRICE = 35_137_293_501n; // AAPL, 8 decimals
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;
const word = (n: bigint) => n.toString(16).padStart(64, "0");
const ctx = { asset: ASSET, amount: AMOUNT, account: ACCOUNT, vault: VAULT };
const req = { account: ACCOUNT, vault: VAULT, token: ASSET.token, amount: AMOUNT };

function service(over: Partial<Deps> = {}, answers: Record<string, { status: number; json: unknown }> = {}) {
  const clock = { t: T0 };
  const lifiCalls = { n: 0 };
  const deps: Deps = {
    now: () => clock.t,
    oracle: async () => ({ price: PRICE, updatedAt: Math.floor(T0 / 1000) - 600 }),
    vaultOf: async () => VAULT,
    fetchJson: async (url) => {
      if (url.includes("li.quest/v1/advanced/routes")) {
        lifiCalls.n++;
        return { status: 200, json: lifiRoutes };
      }
      if (url.includes("li.quest/v1/advanced/stepTransaction")) return { status: 200, json: lifiStepTx };
      if (url.includes("kyberswap.com") && url.includes("/routes?")) return { status: 200, json: kyberRoutes };
      if (url.includes("kyberswap.com") && url.includes("/route/build")) return answers.kyberTx ?? { status: 200, json: kyberBuild };
      if (url.includes("paraswap.io/prices")) return { status: 200, json: veloraPrices };
      if (url.includes("paraswap.io/transactions")) return { status: 200, json: veloraTx };
      return { status: 0, json: null };
    },
    ...over,
  };
  return { clock, lifiCalls, svc: createRoutesService(deps) };
}
const buildReq = (list: ListOk, provider: string) => {
  const r = list.routes.find((x) => x.provider === provider)!;
  return { asset: ASSET, amount: AMOUNT, account: ACCOUNT, vault: VAULT, provider: r.provider, tool: r.tool, payload: clone(r.payload) };
};
/** The recorded KyberSwap build, answering 5% of the real amount with a matching floor in the calldata. */
function tinyKyber() {
  const k = clone(kyberBuild) as { code: number; data: Record<string, unknown> };
  const realOut = BigInt(k.data.amountOut as string);
  const tiny = realOut / 20n;
  k.data.amountOut = tiny.toString();
  k.data.data = (k.data.data as string).toLowerCase().split(word((realOut * 9_950n) / 10_000n)).join(word((tiny * 9_950n) / 10_000n));
  return k;
}

/* M-1: build compared with the oracle; simulation watches every token ------------------------------------------ */

test("RE M-1 attack: a 5% build is refused by the 3% oracle rule on a fresh server (no list to compare with)", async () => {
  const lister = service();
  const list = (await lister.svc.list(ASSET, AMOUNT, "a")) as ListOk;
  const b = await service({}, { kyberTx: { status: 200, json: tinyKyber() } }).svc.build(buildReq(list, "kyberswap"), "a");
  assert.equal(!b.ok && b.reason, "refused");
  // An oracle that cannot be read refuses too (fail closed), and so does a missing feed.
  assert.equal((await service({ oracle: async () => { throw new Error("rpc down"); } }).svc.build(buildReq(list, "kyberswap"), "a")).ok, false);
  const noFeed = { ...buildReq(list, "kyberswap"), asset: { ...ASSET, feed: undefined } };
  const nf = await service().svc.build(noFeed, "a");
  assert.equal(!nf.ok && nf.reason, "unavailable");
});

test("RE M-1 control: the honest build passes the oracle rule and is marked checked", async () => {
  const s = service();
  const list = (await s.svc.list(ASSET, AMOUNT, "a")) as ListOk;
  const b = await s.svc.build(buildReq(list, "kyberswap"), "a");
  assert.equal(b.ok && b.route.oracleCheck, "ok");
  const f = checkOracleFloor({ minOut: b.ok ? BigInt(b.route.minOut) : 0n, decimals: 8, amount: AMOUNT, oracle: { price: PRICE, updatedAt: 1 }, nowS: 2 });
  assert.equal(f.status, "ok");
});

test("RE M-1 FIXED: with the Chainlink feed over 26 hours old (every weekend on Base), the same 5% build is refused at the last price", async () => {
  // Real AAPL feed on Base, Nov 17 to Dec 9 2026: gaps of 49, 54 and 57 hours over the weekends. The rule now runs
  // against the last price with a 90% band instead of being skipped.
  const list = (await service().svc.list(ASSET, AMOUNT, "a")) as ListOk;
  const old = { price: PRICE, updatedAt: Math.floor(T0 / 1000) - 57 * 3600 };
  const b = await service({ oracle: async () => old }, { kyberTx: { status: 200, json: tinyKyber() } }).svc.build(buildReq(list, "kyberswap"), "a");
  assert.equal(!b.ok && b.reason, "refused", JSON.stringify(b));
  assert.match(!b.ok ? b.message : "", /market is closed/i);
  // The honest build still goes through on a weekend, marked as checked at the last price.
  const h = await service({ oracle: async () => old }).svc.build(buildReq(list, "kyberswap"), "a");
  assert.equal(h.ok && h.route.oracleCheck, "stale");
  // A feed older than 7 days is refused even for the honest build.
  const ancient = { price: PRICE, updatedAt: Math.floor(T0 / 1000) - 8 * 86400 };
  const a = await service({ oracle: async () => ancient }).svc.build(buildReq(list, "kyberswap"), "a");
  assert.equal(a.ok, false);
  // Boundary: 26 h exactly uses the 97% rule; 26 h and 1 s uses the last price with 90%. A 1-unit minimum fails both.
  const at = (age: number) => checkOracleFloor({ minOut: 1n, decimals: 8, amount: AMOUNT, oracle: { price: PRICE, updatedAt: 1_000_000 }, nowS: 1_000_000 + age }).status;
  assert.equal(at(26 * 3600), "refused");
  assert.equal(at(26 * 3600 + 1), "refused");
  assert.equal(at(7 * 86400 + 1), "too_old");
});

const honest = (received: bigint): Transfer[] => [
  { token: USDC_BASE, from: ACCOUNT, to: ROUTERS.lifi[0], value: AMOUNT },
  { token: USDC_BASE, from: ROUTERS.lifi[0], to: POOL, value: AMOUNT },
  { token: ASSET.token, from: POOL, to: ROUTERS.lifi[0], value: received },
  { token: ASSET.token, from: ROUTERS.lifi[0], to: VAULT, value: received },
];
const p = { account: ACCOUNT, vault: VAULT, token: ASSET.token, amount: AMOUNT };

test("RE M-1 attack: another token from the wallet, the asset to the wallet itself, or more than 0.1% of the asset elsewhere", () => {
  const weth = "0x4200000000000000000000000000000000000006" as Address;
  assert.equal(checkTransfers([...honest(10_000n), { token: weth, from: ACCOUNT, to: ROUTERS.lifi[0], value: 1n }], p).ok, false);
  // The asset going to the person's own wallet (not the vault) counts as "elsewhere".
  assert.equal(checkTransfers([...honest(10_000n), { token: ASSET.token, from: POOL, to: ACCOUNT, value: 11n }], p).ok, false);
  // 0.1% boundary: 10 units on a 10,000 receipt pass, 11 do not.
  assert.equal(checkTransfers([...honest(10_000n), { token: ASSET.token, from: POOL, to: STRANGER, value: 10n }], p).ok, true);
  assert.equal(checkTransfers([...honest(10_000n), { token: ASSET.token, from: POOL, to: STRANGER, value: 11n }], p).ok, false);
  // Split across many addresses still adds up.
  const dust = Array.from({ length: 11 }, (_, i) => ({ token: ASSET.token, from: POOL, to: `0x${(i + 1).toString(16).padStart(40, "0")}` as Address, value: 1n }));
  assert.equal(checkTransfers([...honest(10_000n), ...dust], p).ok, false);
  // The asset taken back out of the vault in the same swap: net receipt is what counts.
  assert.equal(checkTransfers([...honest(10_000n), { token: ASSET.token, from: VAULT, to: STRANGER, value: 10_000n }], p).ok, false);
  // An NFT-style Transfer (4 topics) cannot be read, so the logs fail closed.
  const t = (a: string) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");
  assert.equal(transfersFromLogs([{ address: ASSET.token, topics: [TRANSFER_TOPIC, t(POOL), t(VAULT), t("0x01")], data: "0x" }]), null);
});

test("RE M-1 control: the honest flow passes, and real logs are read into transfers", () => {
  assert.deepEqual(checkTransfers(honest(10_000n), p), { ok: true });
  const t = (a: string) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");
  const got = transfersFromLogs([
    { address: USDC_BASE, topics: [TRANSFER_TOPIC, t(ACCOUNT), t(ROUTERS.lifi[0])], data: "0x" + word(AMOUNT) },
    { address: USDC_BASE, topics: ["0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925", t(ACCOUNT), t(ROUTERS.lifi[0])], data: "0x" + word(AMOUNT) },
  ]);
  assert.equal(got?.length, 1);
  assert.equal(got?.[0].value, AMOUNT);
});

test("RE M-1 FIXED: USDC routed to a stranger is not a transfers rule; the oracle rule catches it, on weekends too", () => {
  // The wallet pays exactly the amount; the router forwards 95% of the USDC to a stranger and buys with 5%. The vault
  // gets that small amount as its (small) minimum. checkTransfers passes, so on a weekend (oracle stale) nothing stops it.
  const diverted: Transfer[] = [
    { token: USDC_BASE, from: ACCOUNT, to: ROUTERS.lifi[0], value: AMOUNT },
    { token: USDC_BASE, from: ROUTERS.lifi[0], to: STRANGER, value: (AMOUNT * 95n) / 100n },
    { token: USDC_BASE, from: ROUTERS.lifi[0], to: POOL, value: (AMOUNT * 5n) / 100n },
    { token: ASSET.token, from: POOL, to: VAULT, value: 1_400n },
  ];
  assert.deepEqual(checkTransfers(diverted, p), { ok: true });
  // With a fresh oracle the same minimum is refused.
  assert.equal(checkOracleFloor({ minOut: 1_400n, decimals: 8, amount: AMOUNT, oracle: { price: PRICE, updatedAt: 100 }, nowS: 200 }).status, "refused");
  // And with the market closed (last price 57 hours old), it is refused at the last price.
  assert.equal(checkOracleFloor({ minOut: 1_400n, decimals: 8, amount: AMOUNT, oracle: { price: PRICE, updatedAt: 100 }, nowS: 100 + 57 * 3600 }).status, "refused");
});

test("RE M-1 attack and control: simulateRoute fails closed when the RPC returns a successful swap without logs", async () => {
  const route: BuiltRoute = { ...parseLifiBuilt(lifiStepTx, ctx, "fly", "Fly")!, builtAt: 1 };
  const results = (logs: boolean) => [
    { status: "success", result: 0n },
    { status: "success", result: 1_000n * 10n ** 6n },
    { status: "success", result: true, logs: logs ? [] : undefined },
    {
      status: "success",
      result: "0x",
      logs: logs
        ? [
            { address: USDC_BASE, topics: [TRANSFER_TOPIC, "0x" + ACCOUNT.slice(2).padStart(64, "0"), "0x" + route.to.slice(2).padStart(64, "0")], data: "0x" + word(AMOUNT) },
            { address: ASSET.token, topics: [TRANSFER_TOPIC, "0x" + POOL.slice(2).padStart(64, "0"), "0x" + VAULT.slice(2).padStart(64, "0")], data: "0x" + word(BigInt(route.minOut)) },
          ]
        : undefined,
    },
    { status: "success", result: BigInt(route.minOut) },
    { status: "success", result: 1_000n * 10n ** 6n - AMOUNT },
  ];
  const fake = (logs: boolean) => ({ simulateCalls: (async () => ({ results: results(logs) })) as never });
  assert.equal((await simulateRoute(fake(false), route)).check.ok, false);
  assert.equal((await simulateRoute(fake(true), route)).check.ok, true);
});

/* L-1: decoded receiver and floor --------------------------------------------------------------------------- */

const KYBER_ABI = parseAbi([
  "struct SwapDescriptionV2 { address srcToken; address dstToken; address[] srcReceivers; uint256[] srcAmounts; address[] feeReceivers; uint256[] feeAmounts; address dstReceiver; uint256 amount; uint256 minReturnAmount; uint256 flags; bytes permit; }",
  "struct SwapExecutionParams { address callTarget; address approveTarget; bytes targetData; SwapDescriptionV2 desc; bytes clientData; }",
  "function swap(SwapExecutionParams execution)",
]);

test("RE L-1 attack: an unknown selector, a KyberSwap fee, a receiver or token changed inside the struct are refused", () => {
  const k = parseKyberBuilt(kyberBuild, ctx)!;
  assert.ok(k);
  assert.deepEqual(validateBuiltTx(k, req), { ok: true });
  // Same arguments behind another selector.
  assert.equal(validateBuiltTx({ ...k, data: ("0xdeadbeef" + k.data.slice(10)) as `0x${string}` }, req).ok, false);
  const d = decodeFunctionData({ abi: KYBER_ABI, data: k.data });
  const ex = d.args[0] as { desc: Record<string, unknown> } & Record<string, unknown>;
  const re = (desc: Record<string, unknown>) => encodeFunctionData({ abi: KYBER_ABI, functionName: "swap", args: [{ ...ex, desc: { ...ex.desc, ...desc } } as never] });
  // A fee to a stranger: refused even though receiver and floor are right.
  assert.equal(decodeSwap("kyberswap", re({ feeReceivers: [STRANGER], feeAmounts: [1n] })), null);
  assert.equal(validateBuiltTx({ ...k, data: re({ feeReceivers: [STRANGER], feeAmounts: [1n] }) }, req).ok, false);
  // Receiver moved to a stranger, while the vault is still present as an aligned word elsewhere (srcReceivers).
  assert.deepEqual(validateBuiltTx({ ...k, data: re({ dstReceiver: STRANGER, srcReceivers: [VAULT] }) }, req), { ok: false, reason: "vault is not the receiver" });
  // Buys another token, or spends more than the amount.
  assert.equal(validateBuiltTx({ ...k, data: re({ dstToken: STRANGER }) }, req).ok, false);
  assert.equal(validateBuiltTx({ ...k, data: re({ amount: AMOUNT + 1n }) }, req).ok, false);
});

test("RE L-1 control: all three recorded live builds decode to the vault, USDC, the asset and the amount", () => {
  const l = parseLifiBuilt(lifiStepTx, ctx, "fly", "Fly")!;
  const k = parseKyberBuilt(kyberBuild, ctx)!;
  const v = parseVeloraBuilt(veloraTx, veloraPrices.priceRoute as Record<string, unknown>, ctx)!;
  for (const [provider, b] of [["lifi", l], ["kyberswap", k], ["velora", v]] as const) {
    assert.deepEqual(validateBuiltTx(b, req), { ok: true }, provider);
    const d = decodeSwap(provider, b.data)!;
    assert.ok(d, provider);
    assert.equal(d.receiver.toLowerCase(), VAULT.toLowerCase());
    assert.equal(d.srcToken.toLowerCase(), USDC_BASE.toLowerCase());
    assert.equal(d.dstToken.toLowerCase(), ASSET.token.toLowerCase());
    assert.equal(d.amountIn, AMOUNT);
    assert.equal(d.minOut, BigInt(b.calldataMin));
  }
});

/* L-2: wallet switch ---------------------------------------------------------------------------------------- */

test("RE L-2 attack and control: a route built for wallet A fails the browser's final check for wallet B", () => {
  const l = parseLifiBuilt(lifiStepTx, ctx, "fly", "Fly")!;
  assert.equal(validateBuiltTx(l, req).ok, true);
  assert.deepEqual(validateBuiltTx(l, { ...req, account: OTHER_WALLET }), { ok: false, reason: "does not match the request" });
  assert.deepEqual(validateBuiltTx(l, { ...req, vault: STRANGER }), { ok: false, reason: "does not match the request" });
});

/* L-3: LI.FI budget per client ------------------------------------------------------------------------------ */

test("RE L-3 attack: one client is cut off after its share; control: another client still gets LI.FI", async () => {
  const s = service();
  // Each amount is a new cache key, so each list asks LI.FI (the recorded answers only match AMOUNT, which is fine here).
  for (let i = 1; i <= LIFI_CLIENT_BUDGET.list + 4; i++) {
    s.clock.t += 6_000; // under the per-minute limit
    await s.svc.list(ASSET, AMOUNT + BigInt(i), "a");
  }
  assert.equal(s.lifiCalls.n, LIFI_CLIENT_BUDGET.list);
  s.clock.t += 6_000;
  const victim = (await s.svc.list(ASSET, AMOUNT, "b")) as ListOk;
  assert.equal(victim.sources.find((x) => x.name === "LI.FI")?.status, "ok");
});

test("RE L-3 RESIDUAL: four addresses still spend the whole keyless LI.FI list budget for everyone", async () => {
  const s = service();
  const clients = Math.ceil(LIFI_BUDGET.keyless.list / LIFI_CLIENT_BUDGET.list); // 30 / 8 -> 4
  let n = 0;
  for (let c = 0; c < clients; c++)
    for (let i = 0; i < LIFI_CLIENT_BUDGET.list; i++) {
      s.clock.t += 2_000;
      await s.svc.list(ASSET, AMOUNT + BigInt(++n), `attacker-${c}`);
    }
  assert.equal(clients, 4);
  assert.equal(s.lifiCalls.n, LIFI_BUDGET.keyless.list);
  s.clock.t += 2_000;
  const victim = (await s.svc.list(ASSET, AMOUNT, "honest-visitor")) as ListOk;
  assert.equal(victim.ok, true); // KyberSwap and Velora still answer
  assert.equal(victim.sources.find((x) => x.name === "LI.FI")?.status, "limited");
});
