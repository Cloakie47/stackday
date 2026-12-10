import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAppData } from "./appData.ts";
import { LIMITS, createCowService, type CowDeps } from "./server.ts";
import type { Hex } from "./constants.ts";

const ID = "0xb8084eb38ab2ec513753caf008ed35a9891a1c990351704af370c65ed5bd4bd0" as Hex;
const OWNER = "0xbF49B454818783D12Bf4f3375ff17C59015e66Cb";

type Call = { url: string; method: string; body?: string };

function fake(handler: (c: Call) => { status: number; json: unknown }) {
  let t = 1_000_000;
  const calls: Call[] = [];
  const deps: CowDeps = {
    now: () => t,
    async fetchJson(url, init) {
      const c = { url, method: init.method ?? "GET", body: init.body };
      calls.push(c);
      return handler(c);
    },
  };
  return { svc: createCowService(deps), calls, advance: (ms: number) => (t += ms) };
}

/** A fake CoW orderbook that stores what is PUT. */
function store() {
  const docs = new Map<string, string>();
  return (c: Call) => {
    const hash = c.url.split("/app_data/")[1];
    if (c.method === "PUT") {
      docs.set(hash, JSON.parse(c.body!).fullAppData);
      return { status: 201, json: hash };
    }
    const d = docs.get(hash);
    return d ? { status: 200, json: { fullAppData: d } } : { status: 404, json: { errorType: "NotFound" } };
  };
}

test("upload: only our document, hash computed here, fixed URL, confirmed by reading back", async () => {
  const { svc, calls } = fake(store());
  const doc = buildAppData({ scheduleId: ID, slippageBips: 1500 });
  const r = await svc.uploadAppData({ fullAppData: doc.fullAppData }, "c1");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, hash: doc.hash, confirmed: true });
  assert.deepEqual(calls.map((c) => [c.method, c.url]), [
    ["PUT", `https://api.cow.fi/base/api/v1/app_data/${doc.hash}`],
    ["GET", `https://api.cow.fi/base/api/v1/app_data/${doc.hash}`],
  ]);
  assert.deepEqual(JSON.parse(calls[0].body!), { fullAppData: doc.fullAppData });
  // A repeat is answered from the confirmed cache.
  assert.equal((await svc.uploadAppData({ fullAppData: doc.fullAppData }, "c1")).status, 200);
  assert.equal(calls.length, 2);
  const g = await svc.getAppData(doc.hash, "c1");
  assert.equal(g.status, 200);
  assert.equal(g.body.fullAppData, doc.fullAppData);
});

test("upload refuses foreign documents without calling CoW", async () => {
  const { svc, calls } = fake(store());
  const coW = buildAppData({ scheduleId: ID, slippageBips: 100, appCode: "CoW Swap" });
  for (const body of [{ fullAppData: coW.fullAppData }, { fullAppData: '{"appCode":"Stackday"}' }, null, "x", { fullAppData: 1 }]) {
    assert.equal((await svc.uploadAppData(body, "c1")).status, 400);
  }
  assert.equal(calls.length, 0);
});

test("upload fails when CoW refuses, does not answer, or does not confirm; nothing failed is cached", async () => {
  const doc = buildAppData({ scheduleId: ID, slippageBips: 1500 });
  let mode: "refuse" | "down" | "lost" | "ok" = "refuse";
  const s = store();
  const { svc } = fake((c) => {
    if (mode === "refuse") return { status: 400, json: { errorType: "InvalidAppData" } };
    if (mode === "down") return { status: 0, json: null };
    if (mode === "lost") return c.method === "PUT" ? { status: 201, json: null } : { status: 404, json: null };
    return s(c);
  });
  assert.equal((await svc.uploadAppData({ fullAppData: doc.fullAppData }, "a")).status, 502);
  mode = "down";
  assert.equal((await svc.uploadAppData({ fullAppData: doc.fullAppData }, "a")).status, 503);
  mode = "lost";
  assert.equal((await svc.uploadAppData({ fullAppData: doc.fullAppData }, "a")).status, 502);
  mode = "ok";
  assert.equal((await svc.uploadAppData({ fullAppData: doc.fullAppData }, "b")).status, 200);
});

test("app data lookup trusts only a document that hashes to the key", async () => {
  const doc = buildAppData({ scheduleId: ID, slippageBips: 1500 });
  const { svc } = fake(() => ({ status: 200, json: { fullAppData: doc.fullAppData + " " } }));
  assert.equal((await svc.getAppData(doc.hash, "c")).status, 503);
  assert.equal((await svc.getAppData("0x12", "c")).status, 400);
  assert.equal((await svc.getAppData("../orders", "c")).status, 400);
});

test("plans: fixed GraphQL query with checked variables, cached only when real", async () => {
  let up = false;
  const { svc, calls, advance } = fake(() => (up ? { status: 200, json: { data: { twapOrders: { items: [], totalCount: 0 } } } } : { status: 502, json: null }));
  assert.equal((await svc.plans("0x12", "c")).status, 400);
  assert.equal((await svc.plans(OWNER, "c")).status, 503);
  up = true;
  const r = await svc.plans(OWNER, "c");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, { ok: true, plans: [] });
  const sent = JSON.parse(calls.at(-1)!.body!);
  assert.equal(calls.at(-1)!.url, "https://programmatic-orders.cow.fi/graphql");
  assert.deepEqual(sent.variables, { resolvedOwner: OWNER.toLowerCase(), chainId: 8453, limit: 50 });
  assert.match(sent.query, /orderType: TWAP/);
  const n = calls.length;
  await svc.plans(OWNER, "c");
  assert.equal(calls.length, n); // cached
  advance(16_000);
  await svc.plans(OWNER, "c");
  assert.equal(calls.length, n + 1);
  assert.equal((await svc.parts("12; drop", "c")).status, 400);
});

test("per-client and global limits", async () => {
  const { svc } = fake(() => ({ status: 200, json: { data: { twapOrders: { items: [] } } } }));
  let ok = 0;
  for (let i = 0; i < LIMITS.clientReads + 5; i++) {
    const owner = "0x" + i.toString(16).padStart(40, "0");
    if ((await svc.plans(owner, "same")).status === 200) ok++;
  }
  assert.equal(ok, LIMITS.clientReads);
  let global = 0;
  for (let i = 0; i < LIMITS.globalReads + 5; i++) {
    const owner = "0x" + (1000 + i).toString(16).padStart(40, "0");
    if ((await svc.plans(owner, `client-${i}`)).status === 200) global++;
  }
  assert.equal(global, LIMITS.globalReads - LIMITS.clientReads);
});
