/**
 * The USDC approval behind recurring buys (SipRouter), as pure maths. Unit tested in planAllowance.test.ts.
 *
 * SipRouter stores no buy count per plan: every plan of a wallet spends the same USDC allowance, and a
 * plan stops when that allowance runs out. So the allowance is one shared budget, and the only honest
 * reading of "how long a plan runs" is "how long the shared budget lasts at the pace of all plans".
 *
 * The rules (issue #108, approval stacking):
 * - The approval is always SET to what the active plans need, never added to the old one.
 * - Saving a plan (new, replace or extend) sets the budget so that every active plan runs for the chosen
 *   number of weeks from now. One budget, one end date.
 * - Cancelling a plan lowers the budget by that plan's part (partsOf: its whole buys over the longest
 *   horizon the budget pays for, the same rounding as saving, plus a pace-weighted share of any rest).
 * - Cancelling the last plan sets the approval to 0.
 * - No unlimited approval. An unlimited one left from before this rule is shown as such and replaced
 *   on the next change.
 * A per-plan counter in SipRouter would make each plan's length exact; that needs a contract change.
 */

/** Allowances above this are the old "until I stop" approvals (max uint256). Treated as unlimited. */
export const UNLIMITED_FLOOR = 2n ** 200n;
export const isUnlimited = (allowance: bigint) => allowance > UNLIMITED_FLOOR;

/** Longest plan the app sets up: one year. Replaces the old open-ended "until I stop" option. */
export const MAX_PLAN_WEEKS = 52;
/** When an old unlimited approval meets a cancel, the plans that stay get this many weeks. */
export const LEGACY_REMAINING_WEEKS = 12;

const WEEK = 7n * 86_400n;

/** One active recurring plan: `key` names the asset, `interval` is in seconds. */
export type ActivePlan = { key: string; usdcPerBuy: bigint; interval: number };

/** Number of buys a plan of `weeks` makes at one buy every `intervalDays` (0 weeks: 0 buys). */
export const buysFor = (weeks: number, intervalDays: number) => (weeks <= 0 ? 0 : Math.max(1, Math.ceil((weeks * 7) / intervalDays)));

const intervalDays = (p: ActivePlan) => Math.max(1, Math.round(p.interval / 86_400));

/** USDC every plan needs to run `weeks` more weeks. */
export const needFor = (plans: readonly ActivePlan[], weeks: number) =>
  plans.reduce((sum, p) => sum + p.usdcPerBuy * BigInt(buysFor(weeks, intervalDays(p))), 0n);

const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? a : gcd(b, a % b));
const seconds = (p: ActivePlan) => BigInt(Math.max(1, p.interval));

/** Spending pace of each plan as exact integers: USDC per buy times (common interval / own interval). */
function paces(plans: readonly ActivePlan[]): bigint[] {
  const common = plans.reduce((l, p) => (l * seconds(p)) / gcd(l, seconds(p)), 1n);
  return plans.map((p) => p.usdcPerBuy * (common / seconds(p)));
}

/** USDC all plans spend in one week together. */
export const weeklySpend = (plans: readonly ActivePlan[]) => plans.reduce((sum, p) => sum + (p.usdcPerBuy * WEEK) / BigInt(Math.max(1, p.interval)), 0n);

/** The part of a finite shared allowance that funds the plans picked by `pick`, split by pace and rounded down. */
export function partOf(allowance: bigint, plans: readonly ActivePlan[], pick: (p: ActivePlan) => boolean): bigint {
  if (isUnlimited(allowance)) throw new Error("partOf needs a finite allowance");
  const pace = paces(plans);
  const total = pace.reduce((s, x) => s + x, 0n);
  if (total === 0n) return 0n;
  const mine = plans.reduce((s, p, i) => (pick(p) ? s + pace[i] : s), 0n);
  return (allowance * mine) / total;
}

/** Longest horizon searched when splitting an allowance (100 years): beyond any plan the app sets up. */
const MAX_SPLIT_WEEKS = 5200;

/**
 * Each plan's part of a finite shared allowance, the same way saving a plan computes it: the longest
 * whole-week horizon the allowance fully pays for gives each plan its whole buys (rounded up per plan,
 * exactly as needFor), and what is left over is split by pace. So right after a save, every plan's part
 * is exactly what was promised, and the parts never add up to more than the allowance.
 */
export function partsOf(allowance: bigint, plans: readonly ActivePlan[]): bigint[] {
  if (isUnlimited(allowance)) throw new Error("partsOf needs a finite allowance");
  // needFor grows with the weeks, so find the longest fully paid horizon by binary search.
  let weeks = 0;
  let high = MAX_SPLIT_WEEKS;
  while (weeks < high) {
    const mid = Math.ceil((weeks + high) / 2);
    if (needFor(plans, mid) <= allowance) weeks = mid;
    else high = mid - 1;
  }
  const base = plans.map((p) => p.usdcPerBuy * BigInt(buysFor(weeks, intervalDays(p))));
  const rest = allowance - base.reduce((s, x) => s + x, 0n);
  return plans.map((p, i) => base[i] + partOf(rest, plans, (q) => q === p));
}

/** About how many buys the shared allowance still pays for in one plan (rounded down). */
export function buysLeft(allowance: bigint, plans: readonly ActivePlan[], key: string): bigint | undefined {
  if (isUnlimited(allowance)) return undefined;
  const i = plans.findIndex((p) => p.key === key);
  if (i < 0 || plans[i].usdcPerBuy === 0n) return 0n;
  return partsOf(allowance, plans)[i] / plans[i].usdcPerBuy;
}

/** About how many weeks the shared allowance lasts at the pace of all plans (rounded down). */
export function weeksLeft(allowance: bigint, plans: readonly ActivePlan[]): bigint | undefined {
  if (isUnlimited(allowance)) return undefined;
  const spend = weeklySpend(plans);
  return spend === 0n ? 0n : allowance / spend;
}

export type AllowanceChange =
  /** Start or replace the plan for `key`; every active plan then runs `weeks` more weeks. */
  | { kind: "set"; key: string; usdcPerBuy: bigint; interval: number; weeks: number }
  /** Start or replace several plans at once (a theme split); every active plan then runs `weeks` more weeks. */
  | { kind: "setMany"; plans: readonly ActivePlan[]; weeks: number }
  /** Keep the plans as they are and give all of them `weeks` more weeks (extend, or limit an old unlimited approval). */
  | { kind: "renew"; weeks: number }
  /** Cancel the plan for `key`. */
  | { kind: "cancel"; key: string }
  /** A one-time buy of `usdc`, spent from the same allowance in the same batch. */
  | { kind: "buyOnce"; usdc: bigint };

/**
 * The allowance SipRouter should have after `change`, from the allowance read just now and the plans
 * active right now. Never adds to an old approval except for a one-time buy that spends its own part at
 * once. Never returns an unlimited value unless an old unlimited approval is left alone by a one-time buy.
 */
export function nextRouterAllowance(allowance: bigint, plans: readonly ActivePlan[], change: AllowanceChange): bigint {
  switch (change.kind) {
    case "set":
      return nextRouterAllowance(allowance, plans, { kind: "setMany", plans: [{ key: change.key, usdcPerBuy: change.usdcPerBuy, interval: change.interval }], weeks: change.weeks });
    case "setMany": {
      const keys = new Set(change.plans.map((p) => p.key));
      const after = [...plans.filter((p) => !keys.has(p.key)), ...change.plans];
      return needFor(after, clampWeeks(change.weeks));
    }
    case "renew":
      return needFor(plans, clampWeeks(change.weeks));
    case "cancel": {
      const rest = plans.filter((p) => p.key !== change.key);
      if (rest.length === 0) return 0n;
      if (isUnlimited(allowance)) return needFor(rest, LEGACY_REMAINING_WEEKS);
      // The cancelled plan's part goes; the plans that stay keep theirs (a cancel never raises).
      const parts = partsOf(allowance, plans);
      return plans.reduce((sum, p, i) => (p.key === change.key ? sum : sum + parts[i]), 0n);
    }
    case "buyOnce":
      // No plan running: approve exactly this buy, so nothing is left once it is spent.
      if (plans.length === 0) return change.usdc;
      if (isUnlimited(allowance)) return allowance;
      return allowance + change.usdc;
  }
}

function clampWeeks(weeks: number): number {
  if (!Number.isFinite(weeks) || weeks < 1) throw new Error("A plan needs a length of at least one week");
  return Math.min(Math.floor(weeks), MAX_PLAN_WEEKS);
}

/**
 * Put the approval and the plan calls in the order that errs low if a step fails or is rejected:
 * a lower approval goes first, a higher one last. No approval call when nothing changes.
 */
export function ordered<C>(current: bigint, next: bigint, approve: (amount: bigint) => C, actions: readonly C[]): C[] {
  if (next === current) return [...actions];
  return next < current ? [approve(next), ...actions] : [...actions, approve(next)];
}
