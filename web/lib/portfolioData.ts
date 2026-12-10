import { ADDR, ASSETS, ZERO, type Address, type Asset } from "./contracts.ts";
import { assetValue } from "./format.ts";
import { FEATURES, priceUsable } from "./network.ts";

/**
 * Turns the raw chain reads of usePortfolio into the portfolio the pages show. Pure, unit tested in
 * portfolioData.test.ts.
 *
 * Issue #108: a read that failed or has not arrived yet is NOT zero. Every number keeps a 0 fallback so
 * old code still type-checks, but each group carries a `known` flag, and pages show "–" with a retry and
 * disable money actions while the number they depend on is not known.
 *
 * Some reads fail by design and still mean a known zero:
 * - invest-only assets have no lending adapter (address zero), so collateral, debt, limit and fee are 0;
 * - with no vault, the vault reads point at address zero and the vault holds nothing;
 * - with no wallet connected there is nothing to read for a person;
 * - with no SipRouter on this network (the Base mainnet pilot), its plan and invested reads are 0.
 * A failed vaultOf is not "no vault": it makes everything that depends on the vault unknown.
 */

/** One item of a wagmi useReadContracts result (allowFailure on). */
export type ReadItem = { status: "success" | "failure"; result?: unknown; error?: unknown };
export type Reads = readonly ReadItem[] | undefined;

export type Position = {
  asset: Asset;
  price?: bigint; // 8 decimals
  priceUpdatedAt?: bigint;
  feedFrozen?: boolean;
  transfersPaused?: boolean;
  idle: bigint; // in vault, not collateral
  wallet: bigint;
  collateral: bigint;
  debt: bigint; // USDC owed to the Morpho market
  /** Stackday's yearly borrow fee built up on this loan, paid on repayment before the loan (USDC). */
  fee: bigint;
  maxDebt: bigint; // USDC debt at which liquidation starts
  health?: bigint;
  ratePerSecond?: bigint;
  liquidity?: bigint;
  value: bigint; // USDC value of idle + collateral
  /** Lifetime USDC put into this asset through buys and payday shares (before fees). Never goes down. */
  putIn: bigint;
  /** Recurring buy plan from the wallet (no employer needed). */
  recurring?: { usdcPerBuy: bigint; interval: number; nextBuyAt: number; slippageBps: number };
  /** Holdings, loan, fee and price of this asset were all read. When false, show "–", not the zeros. */
  known: boolean;
  /** The recurring plan read for this asset arrived (so `recurring` undefined really means no plan). */
  planKnown: boolean;
};

export type Schedule = {
  id: bigint;
  employer: Address;
  interval: number;
  nextPayAt: number;
  active: boolean;
  total: bigint;
  employees: readonly Address[];
  amounts: readonly bigint[];
  /** Salary of the viewed address in this schedule (0 if not in it). */
  mine: bigint;
};

/** Calls per asset in the detail read, in this order (usePortfolio builds the same list). */
export const PER_ASSET = 15;
export const BASE_INDEX = {
  vaultOf: 0,
  predictVault: 1,
  runIdsOf: 2,
  sipPlan: 3,
  emergencyRuleOf: 4,
  emergencyActive: 5,
  walletUsdc: 6,
  employerBalance: 7,
  schedulesOfEmployee: 8,
  schedulesOfEmployer: 9,
  routerAllowance: 10,
} as const;

const ok = (data: Reads, i: number) => data?.[i]?.status === "success";
const val = <T>(data: Reads, i: number): T | undefined => (ok(data, i) ? (data![i].result as T) : undefined);

/** What the hook needs from the base read to build the detail read. */
export function baseKeys(user: Address | undefined, base: Reads) {
  const vaultRead = val<Address>(base, BASE_INDEX.vaultOf);
  const hasVault = !!vaultRead && vaultRead !== ZERO;
  const runIds = (val<readonly bigint[]>(base, BASE_INDEX.runIdsOf) ?? []).slice(-60);
  const asEmployee = user ? (val<readonly bigint[]>(base, BASE_INDEX.schedulesOfEmployee) ?? []).slice(-12) : [];
  const asEmployer = user ? (val<readonly bigint[]>(base, BASE_INDEX.schedulesOfEmployer) ?? []).slice(-12) : [];
  const scheduleIds = Array.from(new Set([...asEmployee, ...asEmployer].map((x) => x.toString()))).map(BigInt);
  return { vaultRead, hasVault, vault: hasVault ? vaultRead! : ZERO, runIds, scheduleIds };
}

/** Builds the portfolio from both reads. `assets` defaults to the deployment's list. */
/**
 * `readAtS`: when the detail reads were made (seconds), for the mainnet price-age check.
 * `routerDeployed`: false where SipRouter is not deployed (address zero), so its reads are a known 0.
 */
export function toPortfolio(
  user: Address | undefined,
  base: Reads,
  detail: Reads,
  assets: readonly Asset[] = ASSETS,
  readAtS: number = Math.floor(Date.now() / 1000),
  routerDeployed: boolean = ADDR.router !== ZERO,
) {
  const who = user ?? ZERO;
  const { vaultRead, hasVault, runIds, scheduleIds } = baseKeys(user, base);
  // No wallet: nothing personal to read, zeros are true. Otherwise each group needs its read.
  const mine = (i: number) => !user || ok(base, i);
  const vaultKnown = mine(BASE_INDEX.vaultOf);

  const positions: Position[] = assets.map((asset, n) => {
    const o = n * PER_ASSET;
    const round = val<readonly [bigint, bigint, bigint, bigint, bigint]>(detail, o);
    const price = round?.[1];
    const plan = val<readonly [Address, bigint, number, number, number]>(detail, o + 11);
    // Lending reads only exist for borrowable assets with a vault; otherwise they are a known 0.
    const lends = asset.borrowable && hasVault;
    const lendKnown = !lends || (ok(detail, o + 5) && ok(detail, o + 6) && ok(detail, o + 7) && ok(detail, o + 14));
    const idleKnown = !hasVault || ok(detail, o + 3);
    const walletKnown = !user || ok(detail, o + 4);
    const planKnown = !user || !routerDeployed || ok(detail, o + 11);
    const idle = hasVault ? (val<bigint>(detail, o + 3) ?? 0n) : 0n;
    const collateral = lends ? (val<bigint>(detail, o + 5) ?? 0n) : 0n;
    return {
      asset,
      price,
      priceUpdatedAt: round?.[3],
      // Mock-only reads on testnet. On mainnet these slots hold a harmless read: "market closed" comes from
      // the price age, and transfers are never assumed paused (not readable on the real token).
      feedFrozen: FEATURES.mocks ? val<boolean>(detail, o + 1) : round ? !priceUsable(round[3], readAtS) : undefined,
      transfersPaused: FEATURES.mocks ? val<boolean>(detail, o + 2) : false,
      idle,
      wallet: user ? (val<bigint>(detail, o + 4) ?? 0n) : 0n,
      collateral,
      debt: lends ? (val<bigint>(detail, o + 6) ?? 0n) : 0n,
      fee: lends ? (val<bigint>(detail, o + 14) ?? 0n) : 0n,
      maxDebt: lends ? (val<bigint>(detail, o + 7) ?? 0n) : 0n,
      health: lends ? val<bigint>(detail, o + 8) : undefined,
      ratePerSecond: val<bigint>(detail, o + 9),
      liquidity: val<bigint>(detail, o + 10),
      value: price ? assetValue(idle + collateral, price, asset.decimals) : 0n,
      putIn: user ? (val<bigint>(detail, o + 12) ?? 0n) + (val<bigint>(detail, o + 13) ?? 0n) : 0n,
      recurring: user && plan && plan[1] > 0n ? { usdcPerBuy: plan[1], interval: plan[2], nextBuyAt: plan[3], slippageBps: plan[4] } : undefined,
      known: vaultKnown && price !== undefined && idleKnown && lendKnown && walletKnown && (!user || ((!routerDeployed || ok(detail, o + 12)) && ok(detail, o + 13))),
      planKnown,
    };
  });

  const vo = assets.length * PER_ASSET;
  const vaultCount = hasVault ? 3 : 0;
  const vaultDetailKnown = vaultKnown && (!hasVault || (ok(detail, vo) && ok(detail, vo + 1) && ok(detail, vo + 2)));
  const borrowCapBps = hasVault ? (val<number>(detail, vo) ?? 5000) : 5000;
  const earning = hasVault ? (val<bigint>(detail, vo + 1) ?? 0n) : 0n;
  const vaultUsdc = hasVault ? (val<bigint>(detail, vo + 2) ?? 0n) : 0n;

  const co = vo + vaultCount;
  const claimsKnown = mine(BASE_INDEX.runIdsOf) && runIds.every((_, i) => ok(detail, co + i));
  const claims = runIds
    .map((id, i) => ({ runId: id, amount: val<bigint>(detail, co + i) ?? 0n }))
    .filter((c) => c.amount > 0n)
    .reverse();

  const so = co + runIds.length;
  const schedulesKnown = mine(BASE_INDEX.schedulesOfEmployee) && mine(BASE_INDEX.schedulesOfEmployer) && scheduleIds.every((_, i) => ok(detail, so + i));
  const schedules: Schedule[] = scheduleIds
    .map((id, i) => {
      const s = val<readonly [Address, number, number, boolean, bigint, readonly Address[], readonly bigint[]]>(detail, so + i);
      if (!s) return undefined;
      const idx = s[5].findIndex((e) => e.toLowerCase() === who.toLowerCase());
      return { id, employer: s[0], interval: s[1], nextPayAt: s[2], active: s[3], total: s[4], employees: s[5], amounts: s[6], mine: idx >= 0 ? s[6][idx] : 0n };
    })
    .filter((s): s is Schedule => !!s);

  const plan = val<readonly [readonly Address[], readonly number[]]>(base, BASE_INDEX.sipPlan);
  const emergencyRule = val<readonly [Address, number, bigint]>(base, BASE_INDEX.emergencyRuleOf);
  const positionsKnown = positions.every((p) => p.known);

  const known = {
    /** Wallet USDC balance. */
    wallet: mine(BASE_INDEX.walletUsdc),
    /** USDC SipRouter may still take (the recurring buy approval). */
    allowance: mine(BASE_INDEX.routerAllowance),
    employer: mine(BASE_INDEX.employerBalance),
    /** Whether the person has a vault, and its USDC, earning balance and safety cap. */
    vault: vaultDetailKnown,
    /** Every asset's holdings, loan and price; the totals depend on it. */
    positions: positionsKnown,
    /** Every recurring plan read arrived. */
    plans: positions.every((p) => p.planKnown),
    claims: claimsKnown,
    schedules: schedulesKnown,
    sipPlan: mine(BASE_INDEX.sipPlan),
    emergency: mine(BASE_INDEX.emergencyRuleOf) && mine(BASE_INDEX.emergencyActive),
  };

  return {
    user,
    vault: hasVault ? vaultRead! : undefined,
    predictedVault: val<Address>(base, BASE_INDEX.predictVault),
    positions,
    claims,
    totalClaimable: claims.reduce((a, c) => a + c.amount, 0n),
    borrowCapBps: BigInt(borrowCapBps),
    earning,
    vaultUsdc,
    walletUsdc: user ? (val<bigint>(base, BASE_INDEX.walletUsdc) ?? 0n) : 0n,
    employerBalance: user ? (val<bigint>(base, BASE_INDEX.employerBalance) ?? 0n) : 0n,
    /** USDC the recurring buys may still take from the wallet (the approval). It is what ends a plan. */
    routerAllowance: user ? (val<bigint>(base, BASE_INDEX.routerAllowance) ?? 0n) : 0n,
    /** Standing instruction: share of every salary per asset. */
    sipPlan: plan && user ? plan[0].map((asset, i) => ({ asset, bps: BigInt(plan[1][i]) })) : [],
    emergencyRule: emergencyRule && emergencyRule[1] > 0 ? { asset: emergencyRule[0], bps: BigInt(emergencyRule[1]), threshold: emergencyRule[2] } : undefined,
    emergencyActive: val<boolean>(base, BASE_INDEX.emergencyActive) ?? false,
    schedulesPayingMe: schedules.filter((s) => s.mine > 0n),
    schedulesIRun: schedules.filter((s) => user && s.employer.toLowerCase() === user.toLowerCase()),
    totalAssetValue: positions.reduce((a, p) => a + p.value, 0n),
    /** Lifetime USDC put into assets, all assets together. */
    totalPutIn: positions.reduce((a, p) => a + p.putIn, 0n),
    totalDebt: positions.reduce((a, p) => a + p.debt, 0n),
    /** Stackday borrow fees owed across all loans, paid on repayment. */
    totalBorrowFees: positions.reduce((a, p) => a + p.fee, 0n),
    known,
  };
}
