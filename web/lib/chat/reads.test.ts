/** The two hooks a card stands on: usePortfolio (what could be read) and usePlan (from an intent to its card). */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { ContractFunctionExecutionError, ContractFunctionRevertedError } from "viem";
import { ASSETS } from "../contracts.ts";
import type { Intent } from "./intent.ts";
import { ME, positions, tokens, usd, VAULT } from "./test-fixtures.ts";
import { mount, settle, stub } from "./test-react.ts";

const X = "0x582fcE4Eb22Eb3DFA908cA397d16A4C6f511D34C";
const ZERO = "0x0000000000000000000000000000000000000000";
type Query = { isLoading?: boolean; isError?: boolean; isSuccess?: boolean; data?: { status: string; result?: unknown }[] };
const PER = 15;
const N = ASSETS.length;
const ok = (result: unknown) => ({ status: "success", result });
const bad = { status: "failure" };
const world = {
  base: {} as Query,
  detail: {} as Query,
  n: 0,
  reads: {} as Record<string, unknown>,
  fail: new Set<string>(),
  people: [] as object[],
  lookups: 0,
  code: undefined as string | undefined,
  revert: new Set<string>(),
  waits: [] as (() => void)[],
  slow: false,
};
const client = {
  getCode: async () => {
    if (world.fail.has("getCode")) throw new Error("rpc");
    return world.code;
  },
  readContract: async (c: { functionName: string }) => {
    if (world.slow) await new Promise<void>((r) => world.waits.push(r));
    if (world.fail.has(c.functionName)) throw new Error("rpc");
    if (world.revert.has(c.functionName)) throw new ContractFunctionExecutionError(new ContractFunctionRevertedError({ abi: [], functionName: c.functionName }), { abi: [], functionName: c.functionName });
    return world.reads[c.functionName];
  },
  simulateCalls: async (p: { calls: unknown[] }) => ({ results: p.calls.map(() => ({ status: "success" })) }),
};
stub({
  wagmi: { useReadContracts: () => (world.n++ % 2 ? world.detail : world.base), usePublicClient: () => client },
  "../useAccount": { searchPeople: async () => (world.lookups++, { people: world.people }) },
});
const { usePortfolio: hook } = await import(["..", "usePortfolio.ts"].join("/"));
const { usePlan } = await import(["..", "chat", "usePlan.ts"].join("/"));

const base = () => [ok(VAULT), ok(VAULT), ok([]), ok([[], []]), ok([ZERO, 0, 0n]), ok(false), ok(usd(100)), ok(0n), ok([]), ok([]), ok(usd(60))];
const detail = () => [
  ...ASSETS.flatMap((a) => [ok([0n, a.startPrice, 0n, 0n, 0n]), ok(false), ok(false), ok(1n), ok(2n), ok(3n), ok(4n), ok(5n), ok(6n), ok(7n), ok(8n), ok([ZERO, 0n, 0, 0, 0]), ok(0n), ok(0n), ok(9n)]),
  ok(5000),
  ok(1n),
  ok(2n),
];
const good = (data: Query["data"]): Query => ({ isLoading: false, isError: false, isSuccess: true, data });
const load = (user: string | undefined = ME) => {
  world.n = 0;
  return hook(user) as { loading: boolean; failed: boolean; unread: Set<string>; walletUsdc: bigint };
};
const A = (symbol: string) => ASSETS.findIndex((a) => a.symbol === symbol) * PER;

beforeEach(() => {
  Object.assign(world, { base: good(base()), detail: good(detail()), n: 0, reads: {}, fail: new Set(), people: [], lookups: 0, code: undefined, revert: new Set(), waits: [], slow: false });
});

test("everything read: not failed, nothing unread", () => {
  const p = load();
  assert.deepEqual([p.loading, p.failed, p.unread.size, p.walletUsdc], [false, false, 0, usd(100)]);
});

test("offline on the first load is a failure, not zeros", () => {
  const paused: Query = { isLoading: false, isError: false, isSuccess: false, data: undefined };
  for (const [b, d] of [[paused, paused], [good(base()), paused]]) {
    Object.assign(world, { base: b, detail: d });
    assert.deepEqual([load().loading, load().failed], [false, true]);
  }
  // Still loading is not a failure, and with nobody connected there is nothing to fail.
  Object.assign(world, { base: { isLoading: true }, detail: { isLoading: false } });
  assert.deepEqual([load().loading, load().failed], [true, false]);
  Object.assign(world, { base: paused, detail: paused });
  assert.equal(load("").failed, false);
});

test("a failed request, or a failed balance inside it, is a failure", () => {
  for (const k of ["base", "detail"] as const) {
    Object.assign(world, { base: good(base()), detail: good(detail()) });
    world[k] = { ...world[k], isError: true };
    assert.equal(load().failed, true, k);
  }
  // Old data next to an error (a refetch that failed) counts too.
  for (const i of [0, 6]) {
    const b = base() as Query["data"];
    b![i] = bad;
    Object.assign(world, { base: good(b), detail: good(detail()) });
    assert.equal(load().failed, true, `base ${i}`);
  }
  const at = (i: number) => {
    const d = detail() as Query["data"];
    d![i] = bad;
    Object.assign(world, { base: good(base()), detail: good(d) });
    return load();
  };
  for (const i of [N * PER + 1, N * PER + 2, A("mNVDA") + 3, A("mNVDA") + 4, A("mNVDA") + 5, A("mNVDA") + 6, A("mTSLA") + 3, A("mTSLA") + 4]) assert.equal(at(i).failed, true, String(i));
  for (const i of [A("mTSLA") + 5, A("mTSLA") + 6, A("mNVDA") + 1]) assert.equal(at(i).failed, false, String(i));
  // Release candidate merge (#111 with #113): a price, plan, borrow fee, safety cap or approval read that
  // failed also makes the whole portfolio "could not load" (portfolioData.ts `known`), and is named in `unread`.
  for (const [i, name, failed] of [[A("mNVDA"), "price:mNVDA", true], [A("mNVDA") + 11, "plan:mNVDA", true], [A("mNVDA") + 10, "liquidity:mNVDA", false], [A("mNVDA") + 14, "fee:mNVDA", true], [N * PER, "borrowCap", true]] as const) {
    const p = at(i);
    assert.deepEqual([p.failed, [...p.unread]], [failed, [name]]);
  }
  for (const [i, name, failed] of [[1, "vault", false], [10, "routerAllowance", true]] as const) {
    const b = base() as Query["data"];
    b![i] = bad;
    Object.assign(world, { base: good(b), detail: good(detail()) });
    assert.deepEqual([load().failed, [...load().unread]], [failed, [name]]);
  }
});

// ---- usePlan ------------------------------------------------------------------------------------------

const portfolio = (over: object = {}) => ({ loading: false, failed: false, unread: new Set<string>(), vault: VAULT, predictedVault: VAULT, positions: positions({ mNVDA: { idle: tokens(1, 8), collateral: tokens(1, 8), debt: usd(1), wallet: tokens(1, 8) } }), borrowCapBps: 5000n, walletUsdc: usd(100), vaultUsdc: 0n, routerAllowance: 0n, ...over });
const send = (amount = "5"): Intent => ({ action: "send", params: { to: { kind: "typed_address" }, asset: "USDC", amount, unit: "usdc", from: "auto" } });
type Props = { i: Intent | null; n: number; p: object; me: string | undefined; t?: string };
type Built = { result: ({ ok: boolean; reason?: string; headline?: string; receiver?: string; calls?: { args: unknown[] }[]; expiresAt?: number }) | null; check?: { status: string } };
const plan = (props: Partial<Props>) => {
  const h = mount((q: Props) => usePlan(q.i, q.n, q.p, q.me, q.t) as Built, { i: send(), n: 1, p: portfolio(), me: ME, t: `/send USDC 5$ to ${X}`, ...props });
  return { ...h, done: async () => (h.get(), await settle(), h.get(), await settle(), h.get()) };
};

test("usePlan: the typed address is the recipient, and the card is pre-checked", async () => {
  const r = await plan({}).done();
  assert.ok(r.result?.ok);
  assert.equal(r.result!.calls![0].args[0], X);
  assert.equal(r.check?.status, "passes");
});

test("usePlan: nothing is made from balances that could not be read, or are not there yet", async () => {
  const r = await plan({ p: portfolio({ failed: true }) }).done();
  assert.ok(!r.result!.ok);
  assert.match(r.result!.reason!, /could not be read right now\. Nothing was prepared/);
  assert.equal((await plan({ p: portfolio({ loading: true }) }).done()).result, null);
  assert.equal((await plan({ me: undefined }).done()).result, null);
  assert.equal((await plan({ i: null }).done()).result, null);
});

test("usePlan: one's own wallet or vault is never a recipient", async () => {
  for (const own of [ME, VAULT]) {
    const r = await plan({ t: `/send USDC 5$ to ${own}` }).done();
    assert.ok(!r.result!.ok);
    assert.match(r.result!.reason!, /That is your own wallet or vault\. Sends go to someone else\./);
  }
  const soon = "0x52908400098527886E0F7030069857D2E4169EE7";
  const r = await plan({ t: `/send USDC 5$ to ${soon}`, p: portfolio({ vault: undefined, predictedVault: soon }) }).done();
  assert.ok(!r.result!.ok);
  // Refused where the address is read, before anything about it is looked up.
  assert.equal(world.lookups, 0);
});

test("usePlan: a card is only shown for its own intent, refresh and wallet", async () => {
  const h = plan({});
  const first = (await h.done()).result;
  assert.ok(first?.ok);
  h.set({ n: 2 });
  assert.equal(h.get().result, null, "a refresh never shows the old numbers");
  await h.done();
  h.set({ i: send("6"), t: `/send USDC 6$ to ${X}` });
  assert.equal(h.get().result, null);
  await h.done();
  h.set({ me: "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65" });
  assert.equal(h.get().result, null, "another wallet's card");
  const last = (await h.done()).result;
  assert.equal(last!.receiver, "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65");
});

test("usePlan: a slow build that was overtaken is thrown away", async () => {
  world.slow = true;
  Object.assign(world.reads, { quoteAtOracle: 1000n });
  const h = plan({ i: { action: "buy", params: { asset: "mNVDA", usdc: "5" } } });
  await h.done();
  h.set({ i: send("6"), t: `/send USDC 6$ to ${X}` });
  const r = await h.done();
  world.waits.forEach((f) => f());
  await settle();
  assert.equal(h.get().result, r.result);
  assert.match(h.get().result!.headline!, /6\.00/);
});

test("usePlan: a read that failed refuses the card that needs it", async () => {
  Object.assign(world.reads, { quoteAtOracle: 1000n, spreadBps: 50, balanceOf: usd(1000), allowance: 0n, yieldAdapter: ME, earningBalance: usd(10), earnPrincipal: usd(10), earnFeeOwed: 0n, earnFeeUpdatedAt: 0, vaultOf: "0x8888888888888888888888888888888888888888" });
  world.people = [{ wallet: "0x7777777777777777777777777777777777777777", uid: "SD-MARA2345", username: "maria" }];
  const cards: [Intent, string[]][] = [
    [{ action: "buy", params: { asset: "mNVDA", usdc: "5" } }, ["quoteAtOracle"]],
    [{ action: "sell", params: { asset: "mNVDA", amount: "5", unit: "usdc" } }, ["spreadBps", "balanceOf", "allowance"]],
    [{ action: "borrow", params: { asset: "mNVDA", usdc: "1", risk: "mid" } }, ["allowance"]],
    [{ action: "repay", params: { asset: "mNVDA", usdc: "1", all: false } }, ["allowance"]],
    [{ action: "earn", params: { usdc: "5" } }, ["allowance", "yieldAdapter", "earningBalance", "earnPrincipal", "earnFeeOwed", "earnFeeUpdatedAt"]],
    [{ action: "stop_earning", params: { usdc: "all" } }, ["yieldAdapter", "earningBalance", "earnPrincipal", "earnFeeOwed", "earnFeeUpdatedAt"]],
    [{ action: "gift", params: { recipient_id: "maria", usdc: "5", box: "one_stock", asset: "mNVDA" } }, ["allowance"]],
    [{ action: "send", params: { to: { kind: "id", id: "maria" }, asset: "mNVDA", amount: "5", unit: "usdc", from: "auto" } }, ["vaultOf"]],
  ];
  for (const [i, reads] of cards) {
    world.fail = new Set();
    const fine = await plan({ i }).done();
    assert.ok(fine.result?.ok, `${i.action}: ${fine.result?.reason}`);
    for (const f of reads) {
      world.fail = new Set([f]);
      const r = await plan({ i }).done();
      assert.ok(r.result && !r.result.ok, `${i.action} without ${f}`);
      assert.match(r.result.reason!, /could not be read right now, so nothing was prepared/, `${i.action} ${f}`);
    }
  }
  // Failed reads of the portfolio get there too.
  world.fail = new Set();
  const r = await plan({ i: cards[0][0], p: portfolio({ unread: new Set(["routerAllowance"]) }) }).done();
  assert.match(r.result!.reason!, /Your approval for buys could not be read/);
});

test("usePlan: a typed address that is a Stackday vault is refused, other wallets with code are fine", async () => {
  world.code = "0x6080";
  world.reads.borrowCapBps = 5000;
  assert.match((await plan({}).done()).result!.reason!, /That is a Stackday vault, not a person's wallet\./);
  world.revert = new Set(["borrowCapBps"]);
  assert.ok((await plan({}).done()).result!.ok, "a smart wallet has no borrowCapBps");
  world.revert = new Set();
  for (const code of [undefined, "0x", `0xef0100${"ab".repeat(20)}`]) {
    world.code = code;
    assert.ok((await plan({}).done()).result!.ok, String(code));
  }
  // When it cannot be told, nothing is prepared.
  world.code = "0x6080";
  for (const f of ["getCode", "borrowCapBps"]) {
    world.fail = new Set([f]);
    assert.match((await plan({}).done()).result!.reason!, /could not be checked right now, so nothing was prepared/, f);
  }
});

test("usePlan: refreshing never swaps an @name to a new owner", async () => {
  const byName: Intent = { action: "send", params: { to: { kind: "id", id: "maria" }, asset: "USDC", amount: "5", unit: "usdc", from: "auto" } };
  const one = { wallet: "0x7777777777777777777777777777777777777777", uid: "SD-MARA2345", username: "maria" };
  for (const gift of [false, true]) {
    const i: Intent = gift ? { action: "gift", params: { recipient_id: "maria", usdc: "5", box: "one_stock", asset: "mNVDA" } } : byName;
    Object.assign(world.reads, { allowance: 0n });
    for (const other of [{ ...one, wallet: "0x9999999999999999999999999999999999999999" }, { ...one, uid: "SD-NEWW2345" }]) {
      world.people = [one];
      const h = plan({ i, t: "x" });
      assert.ok((await h.done()).result!.ok);
      h.set({ n: 2 });
      assert.ok((await h.done()).result!.ok, "the same owner");
      world.people = [other];
      h.set({ n: 3 });
      assert.equal((await h.done()).result!.reason, "This name now belongs to another account. Type the order again.");
      h.set({ n: 4 });
      assert.ok(!(await h.done()).result!.ok, "and it stays refused");
      // Typed again it is a new order, for whoever has the name now.
      h.set({ i: structuredClone(i), n: 5 });
      assert.ok((await h.done()).result!.ok);
    }
  }
});
