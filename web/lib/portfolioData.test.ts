import test from "node:test";
import assert from "node:assert/strict";
import { ASSETS, ZERO, type Address } from "./contracts.ts";
import { BASE_INDEX, PER_ASSET, toPortfolio, type ReadItem } from "./portfolioData.ts";

const ME = "0x1111111111111111111111111111111111111111" as Address;
const VAULT = "0x2222222222222222222222222222222222222222" as Address;
const lendable = ASSETS.find((a) => a.borrowable)!;
const investOnly = ASSETS.find((a) => !a.borrowable)!;
const assets = [lendable, investOnly];

const yes = (result: unknown): ReadItem => ({ status: "success", result });
const no: ReadItem = { status: "failure", error: new Error("rpc down") };

function baseReads(over: Partial<Record<keyof typeof BASE_INDEX, ReadItem>> = {}, vault: Address = VAULT): ReadItem[] {
  const b: ReadItem[] = [];
  b[BASE_INDEX.vaultOf] = yes(vault);
  b[BASE_INDEX.predictVault] = yes(VAULT);
  b[BASE_INDEX.runIdsOf] = yes([]);
  b[BASE_INDEX.sipPlan] = yes([[], []]);
  b[BASE_INDEX.emergencyRuleOf] = yes([ZERO, 0, 0n]);
  b[BASE_INDEX.emergencyActive] = yes(false);
  b[BASE_INDEX.walletUsdc] = yes(50_000_000n);
  b[BASE_INDEX.employerBalance] = yes(0n);
  b[BASE_INDEX.schedulesOfEmployee] = yes([]);
  b[BASE_INDEX.schedulesOfEmployer] = yes([]);
  b[BASE_INDEX.routerAllowance] = yes(20_000_000n);
  for (const [k, v] of Object.entries(over)) b[BASE_INDEX[k as keyof typeof BASE_INDEX]] = v!;
  return b;
}

/** Detail reads as the chain returns them: the invest-only asset's lending reads fail by design. */
function detailReads(hasVault = true): ReadItem[] {
  const d: ReadItem[] = [];
  assets.forEach((a, n) => {
    const lends = a.borrowable;
    d.push(
      yes([1n, 200_00000000n, 0n, 1n, 1n]), // price $200
      yes(false),
      yes(false),
      yes(hasVault ? 10n ** BigInt(a.decimals) : 0n), // 1 token idle
      yes(0n),
      lends ? yes(0n) : no,
      lends ? yes(0n) : no,
      lends ? yes(0n) : no,
      lends ? yes(2n ** 256n - 1n) : no,
      lends ? yes(1n) : no,
      lends ? yes(1_000_000n) : no,
      yes([a.token, n === 0 ? 5_000_000n : 0n, 604800, 0, 100]),
      yes(0n),
      yes(0n),
      hasVault ? yes(0n) : no, // borrowFeeOf on address zero fails without a vault
    );
  });
  if (hasVault) d.push(yes(5000), yes(0n), yes(3_000_000n));
  return d;
}

test("all reads in: everything known, invest-only lending failures are a known zero", () => {
  const p = toPortfolio(ME, baseReads(), detailReads(), assets);
  assert.ok(Object.values(p.known).every(Boolean), JSON.stringify(p.known));
  assert.equal(p.positions[1].known, true);
  assert.equal(p.positions[1].debt, 0n);
  assert.equal(p.totalAssetValue, 400_000_000n);
  assert.equal(p.walletUsdc, 50_000_000n);
  assert.equal(p.positions[0].recurring?.usdcPerBuy, 5_000_000n);
});

test("no vault: vault reads at address zero failing is still a known empty vault", () => {
  const p = toPortfolio(ME, baseReads({}, ZERO), detailReads(false), assets);
  assert.equal(p.vault, undefined);
  assert.equal(p.known.vault, true);
  assert.equal(p.known.positions, true);
  assert.equal(p.vaultUsdc, 0n);
  // With no vault, the vault-balance reads are not needed at all: even a failed one keeps the zero known.
  const d = detailReads(false);
  d[3] = no;
  d[PER_ASSET + 3] = no;
  assert.equal(toPortfolio(ME, baseReads({}, ZERO), d, assets).known.positions, true);
});

test("a failed borrow fee read on a borrowable asset with a vault is unknown, not a zero fee", () => {
  const d = detailReads();
  d[14] = no;
  const p = toPortfolio(ME, baseReads(), d, assets);
  assert.equal(p.positions[0].known, false);
  assert.equal(p.known.positions, false);
});

test("a failed wallet or allowance read is unknown, not zero", () => {
  const p = toPortfolio(ME, baseReads({ walletUsdc: no, routerAllowance: no }), detailReads(), assets);
  assert.equal(p.known.wallet, false);
  assert.equal(p.known.allowance, false);
  assert.equal(p.known.positions, true);
});

test("a failed vaultOf is not 'no vault': vault and every position are unknown", () => {
  const p = toPortfolio(ME, baseReads({ vaultOf: no }), detailReads(false), assets);
  assert.equal(p.known.vault, false);
  assert.equal(p.known.positions, false);
  assert.ok(p.positions.every((x) => !x.known));
});

test("a failed price or holding read makes that position and the totals unknown", () => {
  const d = detailReads();
  d[0] = no; // price of the first asset
  let p = toPortfolio(ME, baseReads(), d, assets);
  assert.equal(p.positions[0].known, false);
  assert.equal(p.positions[1].known, true);
  assert.equal(p.known.positions, false);
  const d2 = detailReads();
  d2[5] = no; // collateral of the borrowable asset
  p = toPortfolio(ME, baseReads(), d2, assets);
  assert.equal(p.positions[0].known, false);
});

test("a failed plan read is unknown, so no plan is not assumed", () => {
  const d = detailReads();
  d[11] = no;
  const p = toPortfolio(ME, baseReads(), d, assets);
  assert.equal(p.positions[0].planKnown, false);
  assert.equal(p.known.plans, false);
});

test("still loading (no data yet): nothing is known", () => {
  const p = toPortfolio(ME, undefined, undefined, assets);
  assert.equal(p.known.wallet, false);
  assert.equal(p.known.vault, false);
  assert.equal(p.known.positions, false);
  const q = toPortfolio(ME, baseReads(), undefined, assets);
  assert.equal(q.known.wallet, true);
  assert.equal(q.known.positions, false);
  assert.equal(q.known.vault, false);
});

test("vault USDC read failing makes the vault unknown", () => {
  const d = detailReads();
  d[assets.length * PER_ASSET + 2] = no;
  assert.equal(toPortfolio(ME, baseReads(), d, assets).known.vault, false);
});

test("no wallet connected: personal numbers are a true zero", () => {
  const p = toPortfolio(undefined, undefined, undefined, assets);
  assert.equal(p.known.wallet, true);
  assert.equal(p.known.allowance, true);
});

test("no SipRouter on this network (mainnet pilot): its failing plan and invested reads are a known zero", () => {
  const d = detailReads();
  for (let n = 0; n < assets.length; n++) {
    d[n * PER_ASSET + 11] = no;
    d[n * PER_ASSET + 12] = no;
  }
  const off = toPortfolio(ME, baseReads(), d, assets, Math.floor(Date.now() / 1000), false);
  assert.equal(off.known.plans, true);
  assert.equal(off.known.positions, true);
  assert.equal(off.positions[0].recurring, undefined);
  // With a router deployed the same failures stay unknown.
  const on = toPortfolio(ME, baseReads(), d, assets, Math.floor(Date.now() / 1000), true);
  assert.equal(on.known.plans, false);
  assert.equal(on.known.positions, false);
});
