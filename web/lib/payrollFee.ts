import type { Payday } from "./payday.ts";

/**
 * Stackday's fee on private payroll (founder decision, November 30, 2026): 0.1% of what a business
 * actually paid privately in a payday, on top of salaries, paid by the business. Employees receive
 * their full pay. No fee on adding money to a private balance, withdrawing, collecting, normal pay,
 * failed payments, or any private transfer outside payroll.
 *
 * Paid as ONE confidential (Fairblock) transfer per payday, after the salaries, to Stackday's own
 * Fairblock account, so the fee amount is encrypted too (a public fee x 1,000 would reveal the
 * private total, and with one private person their exact salary). Fairblock moves whole cents, so
 * the fee is rounded UP to the next cent. Collected by the app, not on chain: using Fairblock
 * directly avoids it. Never logged or stored on Stackday's server.
 */
export const PRIVATE_PAYROLL_FEE_BPS = 10n;
const CENT = 10_000n;

/** The fee on `privatePaid` USDC units: 0.1%, rounded up to a whole cent (0 when nothing was paid). */
export function payrollFee(privatePaid: bigint): bigint {
  if (privatePaid <= 0n) return 0n;
  const exact = (privatePaid * PRIVATE_PAYROLL_FEE_BPS + 9_999n) / 10_000n;
  return ((exact + CENT - 1n) / CENT) * CENT;
}

/** USDC units actually paid privately (confirmed) in this payday. Normal and failed payments do not count. */
export function privatePaid(p: Payday | null): bigint {
  return Object.values(p?.items ?? {})
    .filter((i) => i.mode === "private" && i.status === "confirmed")
    .reduce((a, i) => a + BigInt(i.amount), 0n);
}

/**
 * The fee this payday still owes, or 0. It is due once the payday's private part is finished: every
 * private payment confirmed and none still sent or failed, so it is charged once per payday.
 */
export function feeDue(p: Payday | null): bigint {
  if (!p) return 0n;
  if (p.fee && p.fee.status !== "failed" && p.fee.status !== "unpaid") return 0n;
  const priv = Object.values(p.items).filter((i) => i.mode === "private");
  if (priv.length === 0 || priv.some((i) => i.status !== "confirmed")) return 0n;
  return payrollFee(privatePaid(p));
}

/** Fees left unpaid by earlier paydays on this device, to collect once with the next fee transfer. */
export type CarriedFee = { paydayId: number; amount: string };
export const carriedTotal = (list: CarriedFee[]) => list.reduce((a, f) => a + BigInt(f.amount), 0n);

const CARRY_KEY = (employer: string) => `stackday-unpaid-payroll-fees-${employer.toLowerCase()}`;

export function loadCarried(employer: string | undefined): CarriedFee[] {
  if (!employer) return [];
  try {
    const v = JSON.parse(window.localStorage.getItem(CARRY_KEY(employer)) ?? "[]");
    return Array.isArray(v) ? v.filter((f) => typeof f?.paydayId === "number" && typeof f?.amount === "string") : [];
  } catch {
    return [];
  }
}

export function saveCarried(employer: string, list: CarriedFee[]) {
  try {
    if (list.length) window.localStorage.setItem(CARRY_KEY(employer), JSON.stringify(list));
    else window.localStorage.removeItem(CARRY_KEY(employer));
  } catch {
    /* private window: kept for this visit only */
  }
}

/** Adds a payday's unpaid fee to the carried list, once per payday id. */
export function carry(list: CarriedFee[], paydayId: number, amount: bigint): CarriedFee[] {
  if (amount <= 0n || list.some((f) => f.paydayId === paydayId)) return list;
  return [...list, { paydayId, amount: amount.toString() }];
}
