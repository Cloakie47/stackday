import { test } from "node:test";
import assert from "node:assert/strict";
import lifiRoutes from "./fixtures/lifi-routes.json" with { type: "json" };
import lifiStepTx from "./fixtures/lifi-steptx.json" with { type: "json" };
import kyberRoutes from "./fixtures/kyber-routes.json" with { type: "json" };
import kyberBuild from "./fixtures/kyber-build.json" with { type: "json" };
import veloraPrices from "./fixtures/velora-prices.json" with { type: "json" };
import veloraTx from "./fixtures/velora-tx.json" with { type: "json" };
import { LIFI_BUDGET, MAX_CLIENT_BUILD_PER_MINUTE, MAX_CLIENT_LIST_PER_MINUTE, createRoutesService, statusFor, type Deps, type ListOk } from "./service.ts";
import { ROUTERS, type Address, type RouteAsset } from "./core.ts";

const ASSET: RouteAsset = { symbol: "AAPLc", token: "0xb200000000000000000000C2e324d24d7eEcd1fb", decimals: 8, feed: "0x787f13dEa48Db0897CbCDD985de77809D837F988" };
const AMOUNT = 100_000_000n;
const ACCOUNT = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb" as Address;
const VAULT = "0x787f13dEa48Db0897CbCDD985de77809D837F988" as Address;
const T0 = 1_796_900_000_000;

type Call = { url: string; body?: string; headers?: Record<string, string> };

function setup(over: Partial<Deps> = {}, answers: Partial<Record<"lifi" | "kyber" | "velora" | "lifiTx" | "kyberTx" | "veloraTx", { status: number; json: unknown }>> = {}) {
  const clock = { t: T0 };
  const calls: Call[] = [];
  const deps: Deps = {
    now: () => clock.t,
    oracle: async () => ({ price: 35_137_293_501n, updatedAt: Math.floor(T0 / 1000) }),
    fetchJson: async (url, init) => {
      calls.push({ url, body: init.body, headers: init.headers });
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

const buildReq = (list: ListOk, id: string) => {
  const r = list.routes.find((x) => x.id === id)!;
  return { asset: ASSET, amount: AMOUNT, account: ACCOUNT, vault: VAULT, provider: r.provider, tool: r.tool, payload: JSON.parse(JSON.stringify(r.payload)) };
};

test("list: routes from LI.FI (several tools), KyberSwap and Velora, best first, and no address is sent", async () => {
  const { svc, calls } = setup();
  const l = await svc.list(ASSET, AMOUNT, "a");
  assert.equal(l.ok, true);
  if (!l.ok) return;
  assert.equal(l.routes.length, 8);
  assert.ok(l.routes[0].best);
  assert.deepEqual(new Set(l.routes.map((r) => r.provider)), new Set(["lifi", "kyberswap", "velora"]));
  assert.deepEqual(l.sources.map((s) => s.status), ["ok", "ok", "ok"]);
  assert.equal(l.priceUsd8, "35137293501");
  for (const c of calls) {
    const text = (c.url + (c.body ?? "")).toLowerCase();
    assert.ok(!text.includes(ACCOUNT.slice(2).toLowerCase()), c.url);
  }
});

test("list: a good answer is cached briefly; a failed one is never cached", async () => {
  const { svc, calls, clock } = setup();
  await svc.list(ASSET, AMOUNT, "a");
  const n = calls.length;
  await svc.list(ASSET, AMOUNT, "a");
  assert.equal(calls.length, n);
  clock.t += 11_000;
  await svc.list(ASSET, AMOUNT, "a");
  assert.ok(calls.length > n);

  const down = { status: 503, json: null };
  const f = setup({}, { lifi: down, kyber: down, velora: down });
  const a = await f.svc.list(ASSET, AMOUNT, "a");
  assert.equal(a.ok, false);
  const before = f.calls.length;
  await f.svc.list(ASSET, AMOUNT, "a");
  assert.ok(f.calls.length > before, "failure was cached");
});

test("list: partial results are fine when one source fails or hangs", async () => {
  const { svc } = setup({}, { kyber: { status: 500, json: null }, velora: { status: 0, json: null } });
  const l = await svc.list(ASSET, AMOUNT);
  assert.equal(l.ok, true);
  if (!l.ok) return;
  assert.equal(l.routes.length, 6);
  assert.deepEqual(l.sources.map((s) => s.status), ["ok", "unavailable", "unavailable"]);
});

test("list: per-client limit answers busy", async () => {
  const { svc, clock } = setup();
  for (let i = 0; i < MAX_CLIENT_LIST_PER_MINUTE; i++) {
    const r = await svc.list(ASSET, AMOUNT + BigInt(i), "a");
    assert.notEqual(!r.ok && r.reason, "busy");
    clock.t += 10;
  }
  const r = await svc.list(ASSET, AMOUNT + 999n, "a");
  assert.equal(!r.ok && r.reason, "busy");
  assert.equal(statusFor(r), 429);
  // Another client is not affected.
  const other = await svc.list(ASSET, AMOUNT + 998n, "b");
  assert.notEqual(!other.ok && other.reason, "busy");
});

test("list: LI.FI keyless budget is respected; LI.FI shows as limited once it is spent", async () => {
  const { svc, calls, clock } = setup();
  for (let i = 0; i < LIFI_BUDGET.keyless.list + 3; i++) {
    await svc.list(ASSET, AMOUNT, `client-${i}`); // many clients: each stays inside its own LI.FI share
    clock.t += 30_000; // past the 10 s cache
  }
  assert.equal(calls.filter((c) => c.url.includes("advanced/routes")).length, LIFI_BUDGET.keyless.list);
  const l = await svc.list(ASSET, AMOUNT);
  assert.equal(l.ok && l.sources[0].status, "limited");
  // The window rolls: two hours later LI.FI is asked again.
  clock.t += 2 * 3600 * 1000;
  const later = await svc.list(ASSET, AMOUNT);
  assert.equal(later.ok && later.sources[0].status, "ok");
});

test("list: a LI.FI key is sent as a header only when set", async () => {
  const keyed = setup({ lifiKey: "k" });
  await keyed.svc.list(ASSET, AMOUNT);
  assert.equal(keyed.calls.find((c) => c.url.includes("li.quest"))?.headers?.["x-lifi-api-key"], "k");
  const plain = setup();
  await plain.svc.list(ASSET, AMOUNT);
  assert.equal(plain.calls.find((c) => c.url.includes("li.quest"))?.headers?.["x-lifi-api-key"], undefined);
});

test("build: each provider returns a checked transaction to its allowlisted router with the vault as receiver", async () => {
  const { svc, calls } = setup();
  const l = (await svc.list(ASSET, AMOUNT)) as ListOk;
  for (const [id, router] of [
    ["lifi:fly", ROUTERS.lifi[0]],
    ["kyberswap:kyberswap", ROUTERS.kyberswap[0]],
    ["velora:velora", ROUTERS.velora[0]],
  ] as const) {
    const b = await svc.build(buildReq(l, id), "a");
    assert.equal(b.ok, true, id);
    if (!b.ok) continue;
    assert.equal(b.route.to.toLowerCase(), router.toLowerCase());
    assert.equal(b.route.value, "0");
    assert.equal(b.route.builtAt, T0);
  }
  // LI.FI got the step with our sender and receiver set; Kyber and Velora got them as parameters.
  const lifiBody = JSON.parse(calls.find((c) => c.url.includes("stepTransaction"))!.body!);
  assert.equal(lifiBody.action.fromAddress, ACCOUNT);
  assert.equal(lifiBody.action.toAddress, VAULT);
  const kyberBody = JSON.parse(calls.find((c) => c.url.includes("route/build"))!.body!);
  assert.equal(kyberBody.recipient, VAULT);
  assert.equal(kyberBody.sender, ACCOUNT);
  const veloraBody = JSON.parse(calls.find((c) => c.url.includes("transactions"))!.body!);
  assert.equal(veloraBody.receiver, VAULT);
});

test("build: refuses a payload that does not match the buy, and a provider answer that fails a check", async () => {
  const { svc } = setup({}, { kyberTx: { status: 200, json: { ...kyberBuild, data: { ...kyberBuild.data, routerAddress: "0x000000000000000000000000000000000000dEaD" } } } });
  const l = (await svc.list(ASSET, AMOUNT)) as ListOk;
  const r = buildReq(l, "lifi:okx");
  const wrongAmount = await svc.build({ ...r, amount: AMOUNT + 1n });
  assert.equal(!wrongAmount.ok && wrongAmount.reason, "bad_request");
  const wrongTool = await svc.build({ ...r, tool: "1inch" });
  assert.equal(!wrongTool.ok && wrongTool.reason, "bad_request");
  const k = await svc.build(buildReq(l, "kyberswap:kyberswap"));
  assert.equal(!k.ok && k.reason, "refused");
  assert.equal(statusFor(k), 422);

  const eth = setup({}, { veloraTx: { status: 200, json: { ...veloraTx, value: "1000" } } });
  const l2 = (await eth.svc.list(ASSET, AMOUNT)) as ListOk;
  const v = await eth.svc.build(buildReq(l2, "velora:velora"));
  assert.equal(!v.ok && v.reason, "refused");
});

test("build: the vault must be the account's own vault from VaultFactory when that can be read", async () => {
  const other = "0x1111111111111111111111111111111111111111" as Address;
  const { svc } = setup({ vaultOf: async () => other });
  const l = (await svc.list(ASSET, AMOUNT)) as ListOk;
  const b = await svc.build(buildReq(l, "kyberswap:kyberswap"));
  assert.equal(!b.ok && b.reason, "bad_request");
  const unknown = setup({ vaultOf: async () => undefined });
  const l2 = (await unknown.svc.list(ASSET, AMOUNT)) as ListOk;
  const u = await unknown.svc.build(buildReq(l2, "kyberswap:kyberswap"));
  assert.equal(!u.ok && u.reason, "unavailable");
  const mine = setup({ vaultOf: async () => VAULT });
  const l3 = (await mine.svc.list(ASSET, AMOUNT)) as ListOk;
  assert.equal((await mine.svc.build(buildReq(l3, "kyberswap:kyberswap"))).ok, true);
});

test("build: per-client limit", async () => {
  const { svc } = setup();
  const l = (await svc.list(ASSET, AMOUNT)) as ListOk;
  for (let i = 0; i < MAX_CLIENT_BUILD_PER_MINUTE; i++) assert.equal((await svc.build(buildReq(l, "kyberswap:kyberswap"), "a")).ok, true);
  const r = await svc.build(buildReq(l, "kyberswap:kyberswap"), "a");
  assert.equal(!r.ok && r.reason, "busy");
});
