import { test } from "node:test";
import assert from "node:assert/strict";
import lifiRoutes from "./fixtures/lifi-routes.json" with { type: "json" };
import lifiStepTx from "./fixtures/lifi-steptx.json" with { type: "json" };
import kyberRoutes from "./fixtures/kyber-routes.json" with { type: "json" };
import kyberBuild from "./fixtures/kyber-build.json" with { type: "json" };
import veloraPrices from "./fixtures/velora-prices.json" with { type: "json" };
import veloraTx from "./fixtures/velora-tx.json" with { type: "json" };
import {
  MAX_BUILD_AGE_MS,
  ROUTERS,
  SIM,
  checkSimulation,
  isStale,
  isZeroValue,
  parseBuildRequest,
  parseKyberBuilt,
  parseKyberRoute,
  parseLifiBuilt,
  parseLifiRoutes,
  parseListRequest,
  parseVeloraBuilt,
  parseVeloraRoute,
  priceToUsd8,
  rankRoutes,
  routeAssets,
  validateBuiltTx,
  type Address,
  type BuiltRoute,
  type RouteAsset,
  type SimResult,
  type Transfer,
  USDC_BASE,
  TRANSFER_TOPIC,
  checkOracleFloor,
  checkTransfers,
  oracleRefusal,
  transfersFromLogs,
} from "./core.ts";
import { decodeSwap } from "./decode.ts";

// Recorded on Base mainnet, December 10, 2026: 100 USDC into AAPLc. The "account" is a USDC holder (Morpho Blue)
// and the "vault" is a contract standing in for a Stackday vault (the AAPLc price feed).
const ASSET: RouteAsset = { symbol: "AAPLc", token: "0xb200000000000000000000C2e324d24d7eEcd1fb", decimals: 8 };
const AMOUNT = 100_000_000n;
const ACCOUNT = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb" as Address;
const VAULT = "0x787f13dEa48Db0897CbCDD985de77809D837F988" as Address;
const e = { asset: ASSET, amount: AMOUNT };
const ctx = { ...e, account: ACCOUNT, vault: VAULT };
const req = { account: ACCOUNT, vault: VAULT, token: ASSET.token, amount: AMOUNT };
const clone = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T;

test("LI.FI routes: one row per tool, all through the allowlisted LI.FI Diamond, with LI.FI's fee shown", () => {
  const rows = parseLifiRoutes(lifiRoutes, e);
  assert.equal(rows.length, 6);
  assert.deepEqual(rows.map((r) => r.tool).sort(), ["1inch", "bitget", "fly", "kyberswap", "nordstern", "okx"]);
  for (const r of rows) {
    assert.equal(r.provider, "lifi");
    assert.equal(r.via, "LI.FI");
    assert.ok(BigInt(r.minOut) < BigInt(r.out));
    assert.equal(r.feeUsdc, "250000"); // 0.25 USDC on 100 USDC
    assert.equal(r.feeLabel, "LI.FI fee 0.25%");
  }
  assert.equal(rows.find((r) => r.tool === "okx")?.toolName, "OKX");
});

test("LI.FI routes for another amount, token or chain are dropped", () => {
  assert.equal(parseLifiRoutes(lifiRoutes, { asset: ASSET, amount: AMOUNT + 1n }).length, 0);
  assert.equal(parseLifiRoutes(lifiRoutes, { asset: { ...ASSET, token: "0x0000000000000000000000000000000000000001" }, amount: AMOUNT }).length, 0);
  const bad = clone(lifiRoutes);
  bad.routes[0].steps[0].action.toChainId = 1;
  assert.equal(parseLifiRoutes(bad, e).length, 5);
  const spender = clone(lifiRoutes);
  spender.routes[0].steps[0].estimate.approvalAddress = "0x000000000000000000000000000000000000dEaD";
  assert.equal(parseLifiRoutes(spender, e).length, 5);
  assert.deepEqual(parseLifiRoutes({ nope: 1 }, e), []);
});

test("KyberSwap and Velora rows parse, and refuse a wrong router or amount", () => {
  const k = parseKyberRoute(kyberRoutes, e);
  assert.equal(k?.out, "28495194");
  assert.equal(k?.minOut, ((28495194n * 9950n) / 10000n).toString());
  const kb = clone(kyberRoutes);
  kb.data.routerAddress = "0x000000000000000000000000000000000000dEaD";
  assert.equal(parseKyberRoute(kb, e), null);
  assert.equal(parseKyberRoute(kyberRoutes, { asset: ASSET, amount: 1n }), null);

  const v = parseVeloraRoute(veloraPrices, e);
  assert.equal(v?.out, "28667638"); // destAmount 28670505 less Velora's 0.01% fee
  assert.equal(v?.feeLabel, "Velora fee 0.01%");
  const vb = clone(veloraPrices);
  vb.priceRoute.contractAddress = "0x000000000000000000000000000000000000dEaD";
  assert.equal(parseVeloraRoute(vb, e), null);
  const vv = clone(veloraPrices);
  vv.priceRoute.version = "5";
  assert.equal(parseVeloraRoute(vv, e), null);
});

test("ranking: best value after network cost first, exactly one best badge", () => {
  const rows = [...parseLifiRoutes(lifiRoutes, e), parseKyberRoute(kyberRoutes, e)!, parseVeloraRoute(veloraPrices, e)!];
  const ranked = rankRoutes(rows, AMOUNT, 8, 35_137_293_501n);
  assert.equal(ranked.filter((r) => r.best).length, 1);
  assert.equal(ranked[0].provider, "velora");
  // $100 buys about 0.285 AAPLc at $351.37: value about $100, rate about $351 per share.
  assert.ok(Math.abs(Number(ranked[0].valueUsdc) / 1e6 - 100.73) < 0.05);
  assert.ok(Math.abs(Number(ranked[0].rateUsdc) / 1e6 - 348.83) < 0.05);
  // Without a price, by tokens out.
  assert.equal(rankRoutes(rows, AMOUNT, 8, null)[0].provider, "velora");
  assert.deepEqual(rankRoutes([], AMOUNT, 8, null), []);
});

test("priceToUsd8", () => {
  assert.equal(priceToUsd8("351.3729350130008"), 35_137_293_501n);
  assert.equal(priceToUsd8("1"), 100_000_000n);
  assert.equal(priceToUsd8("-1"), null);
  assert.equal(priceToUsd8("abc"), null);
  assert.equal(priceToUsd8("0"), null);
});

function lifiBuilt(): BuiltRoute {
  return { ...parseLifiBuilt(lifiStepTx, ctx, "fly", "Fly")!, builtAt: 1 };
}

test("built routes from all three providers pass the checks, with the vault as receiver", () => {
  const l = lifiBuilt();
  assert.equal(l.to, ROUTERS.lifi[0]);
  assert.equal(l.minOut, "28303222");
  assert.deepEqual(validateBuiltTx(l, req), { ok: true });
  const k = parseKyberBuilt(kyberBuild, ctx)!;
  assert.deepEqual(validateBuiltTx(k, req), { ok: true });
  const v = parseVeloraBuilt(veloraTx, veloraPrices.priceRoute, ctx)!;
  assert.deepEqual(validateBuiltTx(v, req), { ok: true });
  // Velora's floor in the calldata is on the amount before its fee; the floor we show is lower, never higher.
  assert.ok(BigInt(v.minOut) < BigInt(v.calldataMin));
  // LI.FI's answer must be for the tool that was picked.
  assert.equal(parseLifiBuilt(lifiStepTx, ctx, "okx", "OKX"), null);
});

test("validateBuiltTx refuses an unknown router, a foreign spender, ETH value, another chain, or a mismatched request", () => {
  const l = lifiBuilt();
  const dead = "0x000000000000000000000000000000000000dEaD" as Address;
  assert.equal(validateBuiltTx({ ...l, to: dead }, req).ok, false);
  assert.equal(validateBuiltTx({ ...l, spender: dead }, req).ok, false);
  // A router allowed for another provider is not allowed for this one.
  assert.equal(validateBuiltTx({ ...l, to: ROUTERS.kyberswap[0], spender: ROUTERS.kyberswap[0] }, req).ok, false);
  assert.equal(validateBuiltTx({ ...l, value: "1" }, req).ok, false);
  assert.equal(validateBuiltTx({ ...l, value: "0x01" }, req).ok, false);
  assert.equal(validateBuiltTx({ ...l, chainId: 1 }, req).ok, false);
  assert.equal(validateBuiltTx(l, { ...req, amount: AMOUNT + 1n }).ok, false);
  assert.equal(validateBuiltTx(l, { ...req, vault: dead }).ok, false);
  assert.equal(validateBuiltTx(l, { ...req, account: dead }).ok, false);
  assert.equal(validateBuiltTx({ ...l, data: "0x" }, req).ok, false);
});

test("validateBuiltTx refuses a receiver that is not the vault, and a minimum that is zero, too low or above the estimate", () => {
  const l = lifiBuilt();
  const noVault = l.data.toLowerCase().split(VAULT.slice(2).toLowerCase()).join("1".repeat(40)) as `0x${string}`;
  assert.equal(validateBuiltTx({ ...l, data: noVault }, req).ok, false);
  assert.equal(validateBuiltTx({ ...l, minOut: "0" }, req).ok, false);
  assert.equal(validateBuiltTx({ ...l, minOut: "1" }, req).ok, false);
  assert.equal(validateBuiltTx({ ...l, minOut: (BigInt(l.out) + 1n).toString() }, req).ok, false);
  assert.equal(validateBuiltTx({ ...l, minOut: ((BigInt(l.out) * 9899n) / 10000n).toString() }, req).ok, false);
});

test("validateBuiltTx refuses a route whose calldata does not carry the floor we show", () => {
  const l = lifiBuilt();
  const word = BigInt(l.calldataMin).toString(16).padStart(64, "0");
  const noFloor = ("0x" + l.data.slice(2).toLowerCase().split(word).join("0".repeat(64))) as `0x${string}`;
  assert.equal(validateBuiltTx({ ...l, data: noFloor }, req).ok, false);
  // A shown minimum above the enforced floor is refused.
  assert.equal(validateBuiltTx({ ...l, minOut: (BigInt(l.calldataMin) + 1n).toString() }, req).ok, false);
  assert.equal(validateBuiltTx({ ...l, calldataMin: "1" }, req).ok, false);
  const k = parseKyberBuilt(kyberBuild, ctx)!;
  assert.equal(validateBuiltTx({ ...k, calldataMin: (BigInt(k.calldataMin) - 1n).toString(), minOut: (BigInt(k.minOut) - 1n).toString() }, req).ok, false);
});

test("isZeroValue and isStale", () => {
  for (const v of [undefined, null, 0, 0n, "0", "0x0", "0x", "000"]) assert.equal(isZeroValue(v), true, String(v));
  for (const v of [1, "1", "0x1", "abc", {}]) assert.equal(isZeroValue(v), false, String(v));
  assert.equal(isStale(1000, 1000 + MAX_BUILD_AGE_MS), false);
  assert.equal(isStale(1000, 1001 + MAX_BUILD_AGE_MS), true);
  assert.equal(isStale(100_000, 0), true); // from the future
});

const ok = (value?: bigint) => ({ ok: true, value });
const POOL = "0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6" as Address;
const flow = (received: bigint, spent = AMOUNT): Transfer[] => [
  { token: USDC_BASE, from: ACCOUNT, to: ROUTERS.lifi[0], value: spent },
  { token: ASSET.token, from: POOL, to: VAULT, value: received },
];
const who = { account: ACCOUNT, vault: VAULT, token: ASSET.token, transfers: flow(28_400_000n) };
function sim(p: { v0?: bigint; v1?: bigint; u0?: bigint; u1?: bigint; approve?: boolean; swap?: boolean }): SimResult {
  const r: SimResult = [];
  r[SIM.vaultBefore] = ok(p.v0 ?? 0n);
  r[SIM.usdcBefore] = ok(p.u0 ?? 500_000_000n);
  r[SIM.approve] = { ok: p.approve ?? true };
  r[SIM.swap] = { ok: p.swap ?? true };
  r[SIM.vaultAfter] = ok(p.v1 ?? 28_400_000n);
  r[SIM.usdcAfter] = ok(p.u1 ?? 400_000_000n);
  return r;
}

test("checkSimulation passes when the vault gains at least the minimum and at most the amount of USDC leaves", () => {
  const c = checkSimulation(sim({ v0: 5n }), { ...who, amount: AMOUNT, minOut: 28_300_000n });
  assert.deepEqual(c, { ok: true, received: 28_399_995n, spent: AMOUNT });
});

test("checkSimulation refuses: too little received, too much spent, failed calls, missing results", () => {
  const p = { ...who, amount: AMOUNT, minOut: 28_300_000n };
  assert.equal(checkSimulation(sim({ v1: 28_299_999n }), p).ok, false);
  assert.equal(checkSimulation(sim({ u1: 399_999_999n }), p).ok, false);
  assert.equal(checkSimulation(sim({ swap: false }), p).ok, false);
  assert.equal(checkSimulation(sim({ approve: false }), p).ok, false);
  assert.equal(checkSimulation(null, p).ok, false);
  assert.equal(checkSimulation(sim({}).slice(0, 5), p).ok, false);
  const broken = sim({});
  broken[SIM.vaultAfter] = { ok: true };
  assert.equal(checkSimulation(broken, p).ok, false);
  assert.equal(checkSimulation(sim({}), { ...who, amount: AMOUNT, minOut: 0n }).ok, false);
  // Tokens leaving the vault (balance falls) is never a pass.
  assert.equal(checkSimulation(sim({ v0: 30_000_000n, v1: 29_000_000n }), p).ok, false);
});

test("request parsing: allowlisted asset, amount bounds, valid addresses, known provider, bounded payload", () => {
  const assets = [ASSET];
  assert.equal(parseListRequest(new URLSearchParams("asset=AAPLc&amount=100000000"), assets).ok, true);
  for (const q of ["asset=TSLA&amount=100000000", "asset=AAPLc&amount=999999", "asset=AAPLc&amount=10000000001", "asset=AAPLc&amount=1e8", "asset=AAPLc&amount=0100"]) {
    assert.equal(parseListRequest(new URLSearchParams(q), assets).ok, false, q);
  }
  const body = { asset: "AAPLc", amount: "100000000", account: ACCOUNT, vault: VAULT, provider: "lifi", tool: "fly", payload: {} };
  assert.equal(parseBuildRequest(body, assets).ok, true);
  assert.equal(parseBuildRequest({ ...body, vault: ACCOUNT }, assets).ok, false);
  assert.equal(parseBuildRequest({ ...body, vault: ASSET.token }, assets).ok, false);
  assert.equal(parseBuildRequest({ ...body, account: "0x123" }, assets).ok, false);
  assert.equal(parseBuildRequest({ ...body, provider: "uniswap" }, assets).ok, false);
  assert.equal(parseBuildRequest({ ...body, tool: "../x y" }, assets).ok, false);
  assert.equal(parseBuildRequest({ ...body, payload: "x".repeat(130_000) }, assets).ok, false);
  assert.equal(parseBuildRequest(null, assets).ok, false);
});

test("routeAssets reads the deployment list with each asset's own decimals", () => {
  const d = { assetSymbols: ["AAPLc", "NOPE"], AAPLc: ASSET.token, AAPLcFeed: VAULT, NOPE: "0x0000000000000000000000000000000000000000" };
  assert.deepEqual(routeAssets(d, (s) => (s === "AAPLc" ? 8 : 18)), [{ ...ASSET, feed: VAULT }]);
  assert.deepEqual(routeAssets({}, () => 8), []);
});

test("checkSimulation refuses when the Transfer events are missing or break the money rules", () => {
  const p = { ...who, amount: AMOUNT, minOut: 28_300_000n };
  assert.equal(checkSimulation(sim({}), { ...p, transfers: null }).ok, false);
  assert.equal(checkSimulation(sim({}), { ...p, transfers: [...flow(28_400_000n), { token: ASSET.token, from: ACCOUNT, to: POOL, value: 1n }] }).ok, false);
});

test("checkTransfers: only USDC up to the amount leaves the wallet, and the asset lands in the vault", () => {
  const p = { account: ACCOUNT, vault: VAULT, token: ASSET.token, amount: AMOUNT };
  assert.deepEqual(checkTransfers(flow(28_400_000n), p), { ok: true });
  // Pass-through hops (pool -> router -> vault) are fine.
  const hop: Transfer[] = [
    { token: USDC_BASE, from: ACCOUNT, to: ROUTERS.kyberswap[0], value: AMOUNT },
    { token: ASSET.token, from: POOL, to: ROUTERS.kyberswap[0], value: 28_400_000n },
    { token: ASSET.token, from: ROUTERS.kyberswap[0], to: VAULT, value: 28_400_000n },
  ];
  assert.deepEqual(checkTransfers(hop, p), { ok: true });
  // A disclosed 0.01% fee in the token to someone else fits; 1% does not.
  const fee = (f: bigint): Transfer[] => [...flow(28_400_000n - f), { token: ASSET.token, from: POOL, to: "0x00000000000000000000000000000000000fee01", value: f }];
  assert.deepEqual(checkTransfers(fee(2_840n), p), { ok: true });
  assert.equal(checkTransfers(fee(284_000n), p).ok, false);
  // Another token out of the wallet (an old approval being drained), too much USDC, nothing to the vault.
  assert.equal(checkTransfers([...flow(28_400_000n), { token: "0x4200000000000000000000000000000000000006", from: ACCOUNT, to: ROUTERS.lifi[0], value: 1n }], p).ok, false);
  assert.equal(checkTransfers(flow(28_400_000n, AMOUNT + 1n), p).ok, false);
  assert.equal(checkTransfers([{ token: USDC_BASE, from: ACCOUNT, to: ROUTERS.lifi[0], value: AMOUNT }], p).ok, false);
  assert.equal(checkTransfers(null, p).ok, false);
});

test("transfersFromLogs reads ERC-20 Transfer events and fails closed on odd ones", () => {
  const t = (a: string) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");
  const log = { address: ASSET.token, topics: [TRANSFER_TOPIC, t(POOL), t(VAULT)], data: "0x" + (28_400_000n).toString(16).padStart(64, "0") };
  const approval = { address: USDC_BASE, topics: ["0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925", t(ACCOUNT), t(VAULT)], data: "0x" + "0".repeat(64) };
  const got = transfersFromLogs([approval, log]);
  assert.equal(got?.length, 1);
  assert.equal(got?.[0].to.toLowerCase(), VAULT.toLowerCase());
  assert.equal(got?.[0].value, 28_400_000n);
  assert.equal(transfersFromLogs([{ ...log, topics: [...log.topics, t(VAULT)], data: "0x" }]), null);
});

test("checkOracleFloor: the minimum priced at a fresh oracle must be worth 97% of the USDC paid", () => {
  const nowS = 1_796_900_000;
  const oracle = { price: 35_137_293_501n, updatedAt: nowS - 3600 };
  const at97 = (AMOUNT * 9_700n * 10n ** 8n * 100n) / 10_000n / oracle.price + 1n; // just over 97 USDC of AAPLc
  assert.equal(checkOracleFloor({ minOut: at97, decimals: 8, amount: AMOUNT, oracle, nowS }).status, "ok");
  assert.equal(checkOracleFloor({ minOut: at97 - 2n, decimals: 8, amount: AMOUNT, oracle, nowS }).status, "refused");
  assert.equal(checkOracleFloor({ minOut: 28_300_000n, decimals: 8, amount: AMOUNT, oracle, nowS }).status, "ok");
  assert.equal(checkOracleFloor({ minOut: 1_415_000n, decimals: 8, amount: AMOUNT, oracle, nowS }).status, "refused"); // 5% of the value
  // Market closed (27 h): the last price with a 90% band. 91% passes as "stale", 89% and 1 unit are refused.
  const old = { ...oracle, updatedAt: nowS - 27 * 3600 };
  const worth = (bps: bigint) => (AMOUNT * bps * 10n ** 8n * 100n) / 10_000n / oracle.price + 1n;
  assert.equal(checkOracleFloor({ minOut: worth(9_100n), decimals: 8, amount: AMOUNT, oracle: old, nowS }).status, "stale");
  assert.equal(checkOracleFloor({ minOut: worth(9_600n), decimals: 8, amount: AMOUNT, oracle: old, nowS }).status, "stale");
  assert.equal(checkOracleFloor({ minOut: worth(8_900n), decimals: 8, amount: AMOUNT, oracle: old, nowS }).status, "refused");
  assert.equal(checkOracleFloor({ minOut: 1n, decimals: 8, amount: AMOUNT, oracle: old, nowS }).status, "refused");
  // The same 96% minimum with a fresh price is refused (97% band).
  assert.equal(checkOracleFloor({ minOut: worth(9_600n), decimals: 8, amount: AMOUNT, oracle, nowS }).status, "refused");
  // Older than 7 days, or dated in the future: refused.
  assert.equal(checkOracleFloor({ minOut: worth(10_000n), decimals: 8, amount: AMOUNT, oracle: { ...oracle, updatedAt: nowS - 7 * 86400 - 1 }, nowS }).status, "too_old");
  assert.equal(checkOracleFloor({ minOut: worth(10_000n), decimals: 8, amount: AMOUNT, oracle: { ...oracle, updatedAt: nowS - 7 * 86400 }, nowS }).status, "stale");
  assert.equal(checkOracleFloor({ minOut: worth(10_000n), decimals: 8, amount: AMOUNT, oracle: { ...oracle, updatedAt: nowS + 3600 }, nowS }).status, "too_old");
  assert.equal(oracleRefusal({ status: "too_old" })?.includes("7 days"), true);
  assert.equal(oracleRefusal({ status: "stale", valueUsdc: 1n, ageS: 1 }), null);
  assert.equal(checkOracleFloor({ minOut: 1n, decimals: 8, amount: AMOUNT, oracle: undefined, nowS }).status, "unreadable");
  assert.equal(checkOracleFloor({ minOut: 1n, decimals: 8, amount: AMOUNT, oracle: { price: 0n, updatedAt: nowS }, nowS }).status, "unreadable");
  // 18-decimal tokens use their own decimals.
  assert.equal(checkOracleFloor({ minOut: 10n ** 18n, decimals: 18, amount: 100_000_000n, oracle: { price: 100n * 10n ** 8n, updatedAt: nowS }, nowS }).status, "ok");
});

test("decodeSwap reads receiver, floor, tokens and amount from all three providers' real calldata", () => {
  const l = decodeSwap("lifi", lifiStepTx.transactionRequest.data as `0x${string}`)!;
  assert.equal(l.receiver.toLowerCase(), VAULT.toLowerCase());
  assert.equal(l.minOut, BigInt(lifiStepTx.estimate.toAmountMin));
  assert.equal(l.amountIn, AMOUNT);
  assert.equal(l.dstToken.toLowerCase(), ASSET.token.toLowerCase());
  const k = decodeSwap("kyberswap", kyberBuild.data.data as `0x${string}`)!;
  assert.equal(k.receiver.toLowerCase(), VAULT.toLowerCase());
  assert.equal(k.minOut, (BigInt(kyberBuild.data.amountOut) * 9950n) / 10000n);
  const v = decodeSwap("velora", veloraTx.data as `0x${string}`)!;
  assert.equal(v.receiver.toLowerCase(), VAULT.toLowerCase());
  assert.equal(v.srcToken.toLowerCase(), USDC_BASE.toLowerCase());
  // Calldata for another provider's router, or garbage, does not decode.
  assert.equal(decodeSwap("kyberswap", veloraTx.data as `0x${string}`), null);
  assert.equal(decodeSwap("lifi", "0xdeadbeef"), null);
});
