/**
 * Sells through aggregator routes (asset -> USDC to the wallet). The live path was checked on Base mainnet on
 * December 11, 2026: KyberSwap, LI.FI (OKX, Velora, Nordstern, Bitget) and Velora direct each built a 0.03 AAPLc sale
 * that passed validateBuiltTx, the oracle rule and the eth_simulateV1 check from an address holding AAPLc.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeFunctionData, parseAbi } from "viem";
import {
  USDC_BASE,
  checkKyberSummary,
  checkLifiStep,
  checkSellOracleFloor,
  checkSellSimulation,
  checkSellTransfers,
  checkVeloraPriceRoute,
  oracleRefusal,
  parseBuildRequest,
  parseListRequest,
  rankRoutes,
  validateBuiltTx,
  type Address,
  type BuiltRoute,
  type ListedRoute,
  type RouteAsset,
  type Transfer,
} from "./core.ts";

const ASSET: RouteAsset = { symbol: "AAPLc", token: "0xb200000000000000000000C2e324d24d7eEcd1fb", decimals: 8 };
const WALLET: Address = "0x1111111111111111111111111111111111111111";
const VAULT: Address = "0x2222222222222222222222222222222222222222";
const ROUTER: Address = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5"; // KyberSwap MetaAggregationRouterV2
const STRANGER: Address = "0x9999999999999999999999999999999999999999";
const AMOUNT = 3_000_000n; // 0.03 AAPLc
const NOW_S = 1_800_000_000;
const PRICE = 342_00000000n; // $342, 8 decimals

test("sell requests: side=sell takes the amount in the asset's units; anything else for side is refused", () => {
  const a = parseListRequest(new URLSearchParams("asset=AAPLc&amount=3000000&side=sell"), [ASSET]);
  assert.ok(a.ok && a.side === "sell" && a.amount === AMOUNT);
  // 500000 is $0.50 as a buy (refused) but 0.005 AAPLc as a sale (its dollar limits are checked at the oracle).
  assert.equal(parseListRequest(new URLSearchParams("asset=AAPLc&amount=500000"), [ASSET]).ok, false);
  assert.equal(parseListRequest(new URLSearchParams("asset=AAPLc&amount=500000&side=sell"), [ASSET]).ok, true);
  assert.equal(parseListRequest(new URLSearchParams("asset=AAPLc&amount=3000000&side=short"), [ASSET]).ok, false);
  const b = parseBuildRequest({ asset: "AAPLc", amount: "3000000", account: WALLET, vault: STRANGER, provider: "kyberswap", tool: "kyberswap", payload: {}, side: "sell" }, [ASSET]);
  // The receiver of a sale is always the wallet, whatever vault was sent.
  assert.ok(b.ok && b.side === "sell" && b.vault === WALLET);
  assert.equal(parseBuildRequest({ asset: "AAPLc", amount: "3000000", account: USDC_BASE, provider: "kyberswap", tool: "kyberswap", payload: {}, side: "sell" }, [ASSET]).ok, false);
  assert.equal(parseBuildRequest({ asset: "AAPLc", amount: "3000000", account: WALLET, provider: "kyberswap", tool: "kyberswap", payload: {}, side: 1 }, [ASSET]).ok, false);
});

test("sell quotes must spend the asset and buy USDC; a buy-shaped quote is refused for a sale and the other way round", () => {
  const sell = { asset: ASSET, amount: AMOUNT, side: "sell" as const };
  const buy = { asset: ASSET, amount: AMOUNT, side: "buy" as const };
  const kyber = { tokenIn: ASSET.token, tokenOut: USDC_BASE, amountIn: AMOUNT.toString() };
  assert.equal(checkKyberSummary(kyber, sell), true);
  assert.equal(checkKyberSummary(kyber, buy), false);
  assert.equal(checkKyberSummary({ ...kyber, tokenOut: STRANGER }, sell), false);
  const velora = { network: 8453, side: "SELL", version: "6.2", srcToken: ASSET.token, destToken: USDC_BASE, srcAmount: AMOUNT.toString(), contractAddress: "0x6a000f20005980200259b80c5102003040001068", tokenTransferProxy: "0x6a000f20005980200259b80c5102003040001068" };
  assert.equal(checkVeloraPriceRoute(velora, sell), true);
  assert.equal(checkVeloraPriceRoute(velora, buy), false);
  const step = { type: "swap", tool: "okx", action: { fromChainId: 8453, toChainId: 8453, fromToken: { address: ASSET.token }, toToken: { address: USDC_BASE }, fromAmount: AMOUNT.toString() }, estimate: {} };
  assert.ok(checkLifiStep(step, sell));
  assert.equal(checkLifiStep(step, buy), null);
});

test("sell ranking: by USDC received less the network cost, and the rate is USDC per whole token", () => {
  const r = (id: string, out: bigint, gasUsd: number): ListedRoute => ({ id, provider: "kyberswap", tool: id, toolName: id, via: null, out: out.toString(), minOut: out.toString(), gasUsd, feeUsdc: null, feeLabel: null, payload: {} });
  const ranked = rankRoutes([r("a", 10_200_000n, 0.01), r("b", 10_260_000n, 0.01), r("c", 10_265_000n, 0.2)], AMOUNT, 8, PRICE, "sell");
  // c pays the most USDC but its $0.20 network cost puts it last.
  assert.deepEqual(ranked.map((x) => x.id), ["b", "a", "c"]);
  assert.equal(ranked[0].best, true);
  assert.equal(ranked[0].rateUsdc, "342000000"); // $342.00 per AAPLc
  assert.equal(ranked[0].valueUsdc, "10260000");
});

test("sell oracle rule: the USDC minimum must be at least 97% of what is sold (90% with the market closed)", () => {
  const worth = (AMOUNT * PRICE) / 10n ** 8n / 100n; // $10.26
  const fresh = { price: PRICE, updatedAt: NOW_S - 60 };
  assert.equal(checkSellOracleFloor({ minOutUsdc: (worth * 98n) / 100n, decimals: 8, amount: AMOUNT, oracle: fresh, nowS: NOW_S }).status, "ok");
  const low = checkSellOracleFloor({ minOutUsdc: (worth * 96n) / 100n, decimals: 8, amount: AMOUNT, oracle: fresh, nowS: NOW_S });
  assert.equal(low.status, "refused");
  assert.match(oracleRefusal(low, "sell") ?? "", /of what you sell is worth/);
  const closed = { price: PRICE, updatedAt: NOW_S - 2 * 86400 };
  assert.equal(checkSellOracleFloor({ minOutUsdc: (worth * 92n) / 100n, decimals: 8, amount: AMOUNT, oracle: closed, nowS: NOW_S }).status, "stale");
  assert.equal(checkSellOracleFloor({ minOutUsdc: (worth * 89n) / 100n, decimals: 8, amount: AMOUNT, oracle: closed, nowS: NOW_S }).status, "refused");
  assert.equal(checkSellOracleFloor({ minOutUsdc: worth, decimals: 8, amount: AMOUNT, oracle: { price: PRICE, updatedAt: NOW_S - 8 * 86400 }, nowS: NOW_S }).status, "too_old");
  assert.equal(checkSellOracleFloor({ minOutUsdc: worth, decimals: 8, amount: AMOUNT, oracle: undefined, nowS: NOW_S }).status, "unreadable");
});

const KYBER_ABI = parseAbi([
  "struct SwapDescriptionV2 { address srcToken; address dstToken; address[] srcReceivers; uint256[] srcAmounts; address[] feeReceivers; uint256[] feeAmounts; address dstReceiver; uint256 amount; uint256 minReturnAmount; uint256 flags; bytes permit; }",
  "struct SwapExecutionParams { address callTarget; address approveTarget; bytes targetData; SwapDescriptionV2 desc; bytes clientData; }",
  "function swap(SwapExecutionParams execution)",
]);
const OUT = 10_260_000n;
const MIN = (OUT * 9_950n) / 10_000n;
const kyberData = (desc: Partial<{ srcToken: Address; dstToken: Address; dstReceiver: Address; amount: bigint; minReturnAmount: bigint }> = {}) =>
  encodeFunctionData({
    abi: KYBER_ABI,
    functionName: "swap",
    args: [
      {
        callTarget: STRANGER,
        approveTarget: STRANGER,
        targetData: "0x",
        desc: { srcToken: ASSET.token, dstToken: USDC_BASE, srcReceivers: [], srcAmounts: [], feeReceivers: [], feeAmounts: [], dstReceiver: WALLET, amount: AMOUNT, minReturnAmount: MIN, flags: 0n, permit: "0x", ...desc },
        clientData: "0x",
      },
    ],
  });
const sale = (over: Partial<BuiltRoute> = {}): BuiltRoute => ({
  provider: "kyberswap",
  tool: "kyberswap",
  toolName: "KyberSwap",
  via: null,
  chainId: 8453,
  to: ROUTER,
  data: kyberData(),
  value: "0",
  spender: ROUTER,
  account: WALLET,
  vault: WALLET,
  token: ASSET.token,
  amountIn: AMOUNT.toString(),
  out: OUT.toString(),
  minOut: MIN.toString(),
  calldataMin: MIN.toString(),
  feeUsdc: null,
  feeLabel: null,
  gasUsd: null,
  builtAt: 0,
  side: "sell",
  ...over,
});
const SELL_REQ = { account: WALLET, vault: WALLET, token: ASSET.token, amount: AMOUNT, side: "sell" as const };

test("a built sale must pay the wallet, spend the asset and buy USDC, all read from the calldata", () => {
  assert.deepEqual(validateBuiltTx(sale(), SELL_REQ), { ok: true });
  // Pays a stranger, or the vault, instead of the wallet.
  assert.equal(validateBuiltTx(sale({ data: kyberData({ dstReceiver: STRANGER }) }), SELL_REQ).ok, false);
  assert.equal(validateBuiltTx(sale(), { ...SELL_REQ, vault: VAULT }).ok, false);
  // Buys another token, spends USDC, or spends more of the asset.
  assert.equal(validateBuiltTx(sale({ data: kyberData({ dstToken: STRANGER }) }), SELL_REQ).ok, false);
  assert.equal(validateBuiltTx(sale({ data: kyberData({ srcToken: USDC_BASE, dstToken: ASSET.token }) }), SELL_REQ).ok, false);
  assert.equal(validateBuiltTx(sale({ data: kyberData({ amount: AMOUNT + 1n }) }), SELL_REQ).ok, false);
  // A sale presented as a buy (or the other way round) is refused.
  assert.equal(validateBuiltTx(sale(), { ...SELL_REQ, side: "buy" }).ok, false);
  assert.equal(validateBuiltTx(sale({ side: "buy" }), SELL_REQ).ok, false);
  // The usual rules still hold: router allowlist and no ETH.
  assert.equal(validateBuiltTx(sale({ to: STRANGER, spender: STRANGER }), SELL_REQ).ok, false);
  assert.equal(validateBuiltTx(sale({ value: "1" }), SELL_REQ).ok, false);
});

const t = (token: Address, from: Address, to: Address, value: bigint): Transfer => ({ token, from, to, value });
const POOL: Address = "0x3333333333333333333333333333333333333333";

test("sale transfers: only the asset leaves the wallet, the vault pays only the wallet, and the USDC lands in the wallet", () => {
  const p = { account: WALLET, stackVault: VAULT, token: ASSET.token, amount: AMOUNT };
  const good = [t(ASSET.token, VAULT, WALLET, AMOUNT), t(ASSET.token, WALLET, ROUTER, AMOUNT), t(ASSET.token, ROUTER, POOL, AMOUNT), t(USDC_BASE, POOL, ROUTER, OUT), t(USDC_BASE, ROUTER, WALLET, OUT)];
  assert.deepEqual(checkSellTransfers(good, p), { ok: true });
  // USDC leaving the wallet, or more of the asset than entered.
  assert.equal(checkSellTransfers([...good, t(USDC_BASE, WALLET, STRANGER, 1n)], p).ok, false);
  assert.equal(checkSellTransfers([...good, t(ASSET.token, WALLET, STRANGER, 1n)], p).ok, false);
  // The vault sending anything to anyone but the wallet, or more than the amount.
  assert.equal(checkSellTransfers([...good, t(ASSET.token, VAULT, STRANGER, 1n)], p).ok, false);
  assert.equal(checkSellTransfers([...good, t(USDC_BASE, VAULT, WALLET, 1n)], p).ok, false);
  assert.equal(checkSellTransfers([...good, t(ASSET.token, VAULT, WALLET, 1n)], p).ok, false);
  // The USDC goes to a stranger instead, or a stranger keeps more than 0.1% of it.
  assert.equal(checkSellTransfers([t(ASSET.token, WALLET, ROUTER, AMOUNT), t(USDC_BASE, ROUTER, STRANGER, OUT)], p).ok, false);
  assert.equal(checkSellTransfers([...good.slice(0, 4), t(USDC_BASE, ROUTER, WALLET, OUT - OUT / 100n), t(USDC_BASE, ROUTER, STRANGER, OUT / 100n)], p).ok, false);
  // A provider fee in USDC under 0.1% is fine (Velora's 0.01%).
  assert.equal(checkSellTransfers([...good.slice(0, 4), t(USDC_BASE, ROUTER, WALLET, OUT - OUT / 10_000n), t(USDC_BASE, ROUTER, STRANGER, OUT / 10_000n)], p).ok, true);
  assert.equal(checkSellTransfers(null, p).ok, false);
});

test("sale simulation: every step must succeed and the wallet's USDC must rise by at least the minimum", () => {
  const p = { amount: AMOUNT, minOut: MIN, account: WALLET, stackVault: VAULT, token: ASSET.token, transfers: [t(ASSET.token, VAULT, WALLET, AMOUNT), t(ASSET.token, WALLET, ROUTER, AMOUNT), t(USDC_BASE, ROUTER, WALLET, OUT)] };
  const ok = (value?: bigint) => ({ ok: true, value });
  const before = [ok(0n), ok(5_000_000n)];
  const steps = [ok(), ok(), ok()];
  assert.equal(checkSellSimulation({ before, steps, after: [ok(0n), ok(5_000_000n + OUT)] }, p).ok, true);
  assert.equal(checkSellSimulation({ before, steps, after: [ok(0n), ok(5_000_000n + MIN - 1n)] }, p).ok, false);
  assert.equal(checkSellSimulation({ before, steps: [ok(), { ok: false }, ok()], after: [ok(0n), ok(5_000_000n + OUT)] }, p).ok, false);
  assert.equal(checkSellSimulation({ before, steps: [ok()], after: [ok(0n), ok(5_000_000n + OUT)] }, p).ok, false);
  assert.equal(checkSellSimulation({ before: [ok(0n)], steps, after: [ok(0n), ok(5_000_000n + OUT)] }, p).ok, false);
  assert.equal(checkSellSimulation(null, p).ok, false);
});
