import { test } from "node:test";
import assert from "node:assert/strict";
import { readSnapshot, type ChainClient } from "./chain.ts";
import { ADDR, ASSETS, ZERO } from "../contracts.ts";
import { loanText, portfolioText } from "./summary.ts";

/** readSnapshot with a FAKE chain client that can fail any single read. No network. */
globalThis.fetch = (async () => {
  throw new Error("no network in this test");
}) as typeof fetch;

const WALLET = "0x00000000000000000000000000000000000000aa";
const VAULT = "0x00000000000000000000000000000000000000bb";
type Call = { address: string; functionName: string; args?: unknown[] };
const NAMES = Object.entries(ADDR).map(([k, v]) => [String(v).toLowerCase(), k] as const);
/** "mAAPL.debtOf", "usdc.balanceOf(wallet)", "vault.earnPrincipal" */
function nameOf(c: Call): string {
  const who = (c.args ?? []).includes(WALLET) ? "(wallet)" : (c.args ?? []).includes(VAULT) ? "(vault)" : "";
  const key = c.functionName === "borrowFeeOf" ? c.args?.[0] : c.functionName === "planOf" ? c.args?.[1] : c.address;
  const a = ASSETS.find((x) => key !== ZERO && [x.token, x.feed, x.adapter].includes(key as `0x${string}`));
  const owner = a?.symbol ?? (c.address === VAULT ? "vault" : (NAMES.find(([v]) => v === c.address.toLowerCase())?.[1] ?? c.address));
  return `${owner}.${c.functionName}${c.functionName === "balanceOf" ? who : ""}`;
}
const VALUES: Record<string, unknown> = {
  latestRoundData: [1n, 100_00000000n, 1n, 1_790_000_000n, 1n],
  balanceOf: 3_000_000n,
  collateralOf: 200_000_000n,
  debtOf: 50_000_000n,
  maxDebt: 100_000_000n,
  healthFactor: 2n * 10n ** 18n,
  availableLiquidity: 10n ** 12n,
  planOf: [ZERO, 5_000_000n, 604_800, 1_790_000_000, 4],
  borrowFeeOf: 10_000n,
  borrowCapBps: 5000,
  earningBalance: 7_000_000n,
  earnPrincipal: 6_000_000n,
  earnFeeOwed: 0n,
  earnFeeUpdatedAt: 0,
  yieldAdapter: VAULT,
};

type Bad = (name: string, attempt: number) => boolean;
function fake(p: { vault?: string; bad?: Bad; vaultOf?: (attempt: number) => unknown; multicall?: (attempt: number) => void; value?: (name: string) => unknown } = {}) {
  const log: string[][] = [];
  let reads = 0;
  const client: ChainClient = {
    readContract: async () => {
      reads++;
      return p.vaultOf ? p.vaultOf(reads) : (p.vault ?? VAULT);
    },
    multicall: async ({ contracts }) => {
      const names = (contracts as unknown as Call[]).map(nameOf);
      log.push(names);
      p.multicall?.(log.length);
      return (contracts as unknown as Call[]).map((c, i) => {
        if (p.bad?.(names[i], log.length)) return { status: "failure" as const, error: new Error("reverted") };
        return { status: "success" as const, result: p.value?.(names[i]) ?? VALUES[c.functionName] };
      });
    },
  };
  return { client, log, reads: () => reads };
}
const snap = (f: ReturnType<typeof fake>, budgetMs = 2_000) => readSnapshot(WALLET, { client: f.client, pauseMs: 1, budgetMs });

test("everything readable: one attempt, the values as read", async () => {
  const f = fake();
  const s = await snap(f);
  assert.equal(f.log.length, 1);
  assert.equal(s.walletUsdc, 3_000_000n);
  assert.equal(s.earning?.balance, 7_000_000n);
  assert.equal(s.earnAvailable, true);
  const h = s.holdings.find((x) => x.asset.borrowable)!;
  assert.deepEqual([h.price, h.idle, h.wallet, h.collateral, h.debt, h.maxDebt, h.health, h.fee], [100_00000000n, 3_000_000n, 3_000_000n, 200_000_000n, 50_000_000n, 100_000_000n, 2n * 10n ** 18n, 10_000n]);
  assert.equal(h.recurring?.usdcPerBuy, 5_000_000n);
  assert.match(loanText(s, h.asset.symbol), /50/);
});

// Every read that decides a number, for every asset, one at a time.
const everyRead = async () => {
  const f = fake();
  await snap(f);
  return f.log[0];
};
// The fee settings fall back to the deployment file (lib/chat/fees.ts), never to zero.
const OPTIONAL = /\.availableLiquidity$|\.(?:sip|borrow|earn)FeeBps$/;

test("any single failing read fails the whole snapshot, after one retry: nothing turns into zero", async () => {
  const names = await everyRead();
  assert.equal(new Set(names).size, names.length, "every read has its own name here");
  const kinds = new Set(names.map((n) => n.split(".")[1]));
  for (const k of Object.keys(VALUES)) assert.ok([...kinds].some((x) => x.startsWith(k)), `${k} is read`);
  let checked = 0;
  for (const n of names.filter((x) => !OPTIONAL.test(x))) {
    const f = fake({ bad: (x) => x === n });
    await assert.rejects(snap(f), /could not be read/, n);
    assert.equal(f.log.length, 2, `${n}: tried twice`);
    checked++;
  }
  assert.ok(checked > 100, String(checked));
});

test("a failure that goes away on the retry gives the whole snapshot, with the real values", async () => {
  for (const n of ["usdc.balanceOf(wallet)", "vault.earningBalance", `${ASSETS[0].symbol}.latestRoundData`]) {
    const f = fake({ bad: (x, attempt) => x === n && attempt === 1 });
    const s = await snap(f);
    assert.equal(f.log.length, 2, n);
    assert.equal(s.walletUsdc, 3_000_000n);
    assert.equal(s.earning?.balance, 7_000_000n);
    assert.equal(s.holdings[0].price, 100_00000000n);
  }
});

test("values are never mixed between the two attempts", async () => {
  const f = fake({ bad: (x, attempt) => (attempt === 1 ? x === "usdc.balanceOf(wallet)" : x === "vault.earningBalance") });
  await assert.rejects(snap(f), /could not be read/);
});

test("a failing vault lookup is never read as having no vault", async () => {
  const down = fake({ vaultOf: () => { throw new Error("down"); } });
  await assert.rejects(snap(down), /could not be read/);
  assert.equal(down.reads(), 2);
  for (const bad of [undefined, null, "0x"]) await assert.rejects(snap(fake({ vaultOf: () => bad })), /could not be read/, String(bad));
  const once = fake({ vaultOf: (n) => { if (n === 1) throw new Error("blip"); return VAULT; } });
  assert.equal((await snap(once)).hasVault, true);
});

test("a whole multicall that throws is retried once, then fails", async () => {
  const f = fake({ multicall: () => { throw new Error("down"); } });
  await assert.rejects(snap(f), /could not be read/);
  assert.equal(f.log.length, 2);
  const g = fake({ multicall: (n) => { if (n === 1) throw new Error("blip"); } });
  assert.equal((await snap(g)).walletUsdc, 3_000_000n);
});

test("an empty result, or a short list of results, counts as failed", async () => {
  const empty = fake();
  const real = empty.client.multicall;
  empty.client.multicall = async (p) => (await real(p)).map((r, i) => (i === 1 ? { status: "success" as const, result: undefined } : r));
  await assert.rejects(snap(empty), /could not be read/);
  const short = fake();
  const all = short.client.multicall;
  short.client.multicall = async (p) => (await all(p)).slice(0, -1);
  await assert.rejects(snap(short), /could not be read/);
});

test("a price of zero or below is unreadable: it would show a holding as worth nothing", async () => {
  for (const price of [0n, -1n]) {
    const f = fake({ value: (n) => (n === `${ASSETS[0].symbol}.latestRoundData` ? [1n, price, 1n, 1n, 1n] : undefined) });
    await assert.rejects(snap(f), /could not be read/);
  }
});

test("a real zero stays a zero", async () => {
  const f = fake({ value: (n) => (n === "usdc.balanceOf(wallet)" || n === "vault.earningBalance" ? 0n : undefined) });
  const s = await snap(f);
  assert.equal(s.walletUsdc, 0n);
  assert.equal(f.log.length, 1);
});

test("without a vault only the wallet's own reads are made, and they still count", async () => {
  const f = fake({ vault: ZERO });
  const s = await snap(f);
  assert.equal(s.hasVault, false);
  assert.ok(!f.log[0].some((n) => /\(vault\)|^vault\.|debtOf|collateralOf|maxDebt|healthFactor|borrowFeeOf/.test(n)), f.log[0].join());
  assert.match(portfolioText(s), /not created yet/);
  for (const n of f.log[0].filter((x) => !OPTIONAL.test(x))) await assert.rejects(snap(fake({ vault: ZERO, bad: (x) => x === n })), /could not be read/, n);
});

test("an invest-only asset is never asked for a loan, so it cannot fail one", async () => {
  const names = await everyRead();
  for (const a of ASSETS.filter((x) => !x.borrowable)) assert.ok(!names.some((n) => n.startsWith(`${a.symbol}.`) && /debtOf|collateralOf|maxDebt|healthFactor|availableLiquidity|borrowFeeOf/.test(n)), a.symbol);
});

test("liquidity decides no number the assistant shows: without it the rest still reads", async () => {
  const s = await snap(fake({ bad: (n) => OPTIONAL.test(n) }));
  assert.equal(s.holdings.find((h) => h.asset.borrowable)!.liquidity, undefined);
  assert.equal(s.walletUsdc, 3_000_000n);
});

test("reads that hang stop at the time budget, so the model call still fits in the route's limit", { timeout: 3_000 }, async () => {
  const f = fake();
  f.client.multicall = () => new Promise(() => {});
  await assert.rejects(snap(f, 30), /could not be read/);
});

test("the error names reads only: no address", async () => {
  const f = fake({ bad: (n) => n === "usdc.balanceOf(wallet)" });
  await assert.rejects(snap(f), (e: Error) => !/0x[0-9a-f]{4}/i.test(e.message));
});

test("the snapshot reads the fees from the contracts, and falls back to the deployment file when it cannot (release audit 12)", async () => {
  const { FILE_FEES } = await import("./fees.ts");
  const on = await snap(fake({ value: (n) => (/sipFeeBps$/.test(n) ? 10 : /borrowFeeBps$|earnFeeBps$/.test(n) ? 0 : undefined) }));
  assert.deepEqual(on.fees, { sip: 10n, borrow: 0n, earn: 0n });
  const off = await snap(fake({ bad: (n) => /FeeBps$/.test(n) }));
  assert.deepEqual(off.fees, FILE_FEES);
});
