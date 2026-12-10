import { test } from "node:test";
import assert from "node:assert/strict";
import { COW, type Address } from "./constants.ts";
import { partOrderUid } from "./manage.ts";
import {
  LIMIT_APP_DATA,
  LIMIT_APP_DATA_HASH,
  assetForUsdc,
  buyOrder,
  limitProblem,
  limitUid,
  orderBody,
  orderPriceUsd8,
  parseAccountOrders,
  parseOrderInput,
  sellOrder,
  takeProfitPrice,
  usdcForAsset,
} from "./limit.ts";
import { createLimitService } from "./limitServer.ts";

const OWNER = "0x1479044887c2c31706e4eb4a8d5cbcb51a861ebf" as Address;
const VAULT = "0x00000000000000000000000000000000000000aa" as Address;
const AAPL = "0xb200000000000000000000C2e324d24d7eEcd1fb" as Address;
const WETH = "0x4200000000000000000000000000000000000006" as Address;
const NOW = 1_800_000_000;

test("app data is a fixed, sorted document with no hooks", () => {
  assert.equal(LIMIT_APP_DATA, '{"appCode":"Stackday","metadata":{"orderClass":{"orderClass":"limit"}},"version":"1.16.0"}');
  assert.match(LIMIT_APP_DATA_HASH, /^0x[0-9a-f]{64}$/);
});

test("the order id equals the GPv2 digest the TWAP code computes for the same fields", () => {
  const o = buyOrder({ token: AAPL, decimals: 8, usdcIn: 100_000_000n, priceUsd8: 340_00000000n, vault: VAULT, validTo: NOW + 86_400 });
  const viaTwap = partOrderUid(
    { sellToken: o.sellToken, buyToken: o.buyToken, receiver: o.receiver, partSellAmount: o.sellAmount, minPartLimit: o.buyAmount, appData: LIMIT_APP_DATA_HASH, t0: 0, n: 1, t: 1, span: 0 },
    OWNER,
    o.validTo,
  );
  assert.equal(limitUid(o, OWNER), viaTwap);
  assert.equal(limitUid(o, OWNER).length, 2 + 112);
});

test("amounts: a buy rounds the asset down, a sale rounds USDC up, both at the chosen price", () => {
  assert.equal(assetForUsdc(100_000_000n, 340_00000000n, 8), 29_411_764n); // 0.29411764 AAPL
  assert.equal(assetForUsdc(1_000_000n, 1500_00000000n, 18), 666_666_666_666_666n);
  assert.equal(usdcForAsset(29_411_764n, 340_00000000n, 8), 99_999_998n);
  assert.equal(usdcForAsset(10n ** 18n, 1500_00000000n, 18), 1_500_000_000n);
  assert.throws(() => assetForUsdc(1n, 0n, 8));
  const s = sellOrder({ token: AAPL, decimals: 8, amount: 10n ** 8n, priceUsd8: 400_00000000n, wallet: OWNER, validTo: NOW + 3600 });
  assert.equal(s.buyAmount, 400_000_000n);
  assert.equal(orderPriceUsd8(s, 8), 400_00000000n);
  assert.equal(takeProfitPrice(100_00000000n, 20), 120_00000000n);
  assert.throws(() => takeProfitPrice(1n, 0));
  assert.throws(() => takeProfitPrice(1n, 1.5));
});

test("limitProblem: a buy goes to the vault, a sale to the wallet, listed assets, one USDC side, life 1 h to 90 days", () => {
  const ctx = { owner: OWNER, vault: VAULT, assets: [AAPL, WETH], nowS: NOW };
  const buy = buyOrder({ token: AAPL, decimals: 8, usdcIn: 50_000_000n, priceUsd8: 300_00000000n, vault: VAULT, validTo: NOW + 7 * 86_400 });
  assert.equal(limitProblem(buy, ctx), null);
  assert.match(limitProblem({ ...buy, receiver: OWNER }, ctx)!, /vault/);
  assert.match(limitProblem({ ...buy, buyToken: "0x00000000000000000000000000000000000000bb" }, ctx)!, /lists/);
  assert.match(limitProblem({ ...buy, buyToken: COW.usdc }, ctx)!, /USDC/);
  assert.match(limitProblem({ ...buy, validTo: NOW + 60 }, ctx)!, /hour/);
  assert.match(limitProblem({ ...buy, validTo: NOW + 100 * 86_400 }, ctx)!, /90 days/);
  assert.match(limitProblem({ ...buy, sellAmount: 0n }, ctx)!, /above zero/);
  assert.match(limitProblem({ ...buy, sellAmount: 2_000_000n * 10n ** 6n }, ctx)!, /Too large/);
  const sell = sellOrder({ token: WETH, decimals: 18, amount: 10n ** 17n, priceUsd8: 2000_00000000n, wallet: OWNER, validTo: NOW + 86_400 });
  assert.equal(limitProblem(sell, ctx), null);
  assert.match(limitProblem({ ...sell, receiver: VAULT }, ctx)!, /wallet/);
  assert.match(limitProblem(buy, { ...ctx, vault: null })!, /vault/);
});

test("order body is pre-signed by the owner, fee 0, fill or kill, our app data", () => {
  const o = buyOrder({ token: AAPL, decimals: 8, usdcIn: 1_000_000n, priceUsd8: 300_00000000n, vault: VAULT, validTo: NOW + 3600 });
  const b = orderBody(o, OWNER);
  assert.equal(b.signingScheme, "presign");
  assert.equal(b.signature, OWNER.toLowerCase());
  assert.equal(b.from, OWNER);
  assert.equal(b.feeAmount, "0");
  assert.equal(b.partiallyFillable, false);
  assert.equal(b.appDataHash, LIMIT_APP_DATA_HASH);
  assert.equal(b.sellAmount, "1000000");
});

test("parseOrderInput refuses anything malformed", () => {
  const good = { owner: OWNER, sellToken: COW.usdc, buyToken: AAPL, receiver: VAULT, sellAmount: "1000000", buyAmount: "300000", validTo: NOW + 3600 };
  assert.ok(parseOrderInput(good));
  assert.equal(parseOrderInput({ ...good, sellAmount: 1000000 }), null);
  assert.equal(parseOrderInput({ ...good, sellAmount: "-1" }), null);
  assert.equal(parseOrderInput({ ...good, owner: "0x12" }), null);
  assert.equal(parseOrderInput({ ...good, validTo: "1" }), null);
  assert.equal(parseOrderInput(null), null);
});

test("parseAccountOrders keeps only this owner's Stackday orders and maps the status", () => {
  const uid = `0x${"ab".repeat(32)}${OWNER.slice(2)}${"00000001"}`;
  const row = { uid, owner: OWNER, appData: LIMIT_APP_DATA_HASH, sellToken: COW.usdc, buyToken: AAPL, receiver: VAULT, sellAmount: "1", buyAmount: "2", executedBuyAmount: "0", validTo: 5, status: "open", creationDate: "2026-12-11T00:00:00Z" };
  const rows = parseAccountOrders(
    [row, { ...row, status: "fulfilled" }, { ...row, appData: `0x${"00".repeat(32)}` }, { ...row, owner: VAULT }, { ...row, buyToken: WETH, sellToken: AAPL }, { ...row, uid: "0x12" }],
    OWNER,
  )!;
  assert.deepEqual(rows.map((r) => r.status), ["open", "filled"]);
  assert.equal(parseAccountOrders({}, OWNER), null);
});

function fakeService(answer: { status: number; json: unknown }, vault: Address | null = VAULT) {
  const calls: { url: string; body?: string }[] = [];
  const svc = createLimitService({
    now: () => NOW * 1000,
    assets: [AAPL, WETH],
    vaultOf: async () => vault,
    async fetchJson(url, init) {
      calls.push({ url, body: init.body });
      return answer;
    },
  });
  return { svc, calls };
}

test("server: places a checked order and answers its id only when CoW returns the same id", async () => {
  const o = buyOrder({ token: AAPL, decimals: 8, usdcIn: 10_000_000n, priceUsd8: 300_00000000n, vault: VAULT, validTo: NOW + 86_400 });
  const input = { owner: OWNER, sellToken: o.sellToken, buyToken: o.buyToken, receiver: o.receiver, sellAmount: o.sellAmount.toString(), buyAmount: o.buyAmount.toString(), validTo: o.validTo };
  const uid = limitUid(o, OWNER);

  const ok = fakeService({ status: 201, json: uid });
  const r = await ok.svc.place(input, "c1");
  assert.equal(r.status, 200);
  assert.equal(r.body.uid, uid);
  assert.equal(ok.calls[0].url, "https://api.cow.fi/base/api/v1/orders");
  assert.equal(JSON.parse(ok.calls[0].body!).signingScheme, "presign");

  const lie = fakeService({ status: 201, json: `0x${"cd".repeat(56)}` });
  assert.equal((await lie.svc.place(input, "c1")).status, 502);

  const wrongVault = fakeService({ status: 201, json: uid }, "0x00000000000000000000000000000000000000cc");
  const w = await wrongVault.svc.place(input, "c1");
  assert.equal(w.status, 400);
  assert.equal(wrongVault.calls.length, 0, "never sent to CoW");

  const down = fakeService({ status: 0, json: null });
  assert.equal((await down.svc.place(input, "c1")).status, 503);
});

test("server: rate limit per client, and the list only puts a checked address in the URL", async () => {
  const { svc, calls } = fakeService({ status: 200, json: [] });
  assert.equal((await svc.list("0x12", "c")).status, 400);
  assert.equal((await svc.list(OWNER, "c")).status, 200);
  assert.equal(calls[0].url, `https://api.cow.fi/base/api/v1/account/${OWNER.toLowerCase()}/orders?limit=100`);
  const bad = { owner: OWNER };
  for (let i = 0; i < 5; i++) await svc.place(bad, "x");
  const o = buyOrder({ token: AAPL, decimals: 8, usdcIn: 10_000_000n, priceUsd8: 300_00000000n, vault: VAULT, validTo: NOW + 86_400 });
  const input = { owner: OWNER, sellToken: o.sellToken, buyToken: o.buyToken, receiver: o.receiver, sellAmount: o.sellAmount.toString(), buyAmount: o.buyAmount.toString(), validTo: o.validTo };
  for (let i = 0; i < 5; i++) await svc.place(input, "y");
  assert.equal((await svc.place(input, "y")).status, 429);
});
