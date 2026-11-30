import { BORROW_FEE_BPS, EARN_FEE_BPS, SIP_FEE_BPS } from "../contracts.ts";

/** Stackday's fees in basis points: recurring buys, borrowing (a year), earning (a year). */
export type FeeBps = { sip: bigint; borrow: bigint; earn: bigint };

/** The deployment file's values: used only when a contract read fails. */
export const FILE_FEES: FeeBps = { sip: SIP_FEE_BPS, borrow: BORROW_FEE_BPS, earn: EARN_FEE_BPS };

const big = (x: unknown): bigint | undefined => (typeof x === "bigint" ? x : typeof x === "number" && Number.isInteger(x) && x >= 0 ? BigInt(x) : undefined);

/**
 * The fees the deployed contracts charge, from their own reads (Payroll.sipFeeBps, SipRouter.sipFeeBps,
 * VaultFactory.borrowFeeBps and earnFeeBps), the same rule as web/lib/useFees.ts in #106: the higher
 * recurring fee when Payroll and SipRouter differ, and the deployment file's value for any read that failed.
 * So the chat is right before and after the redeploy.
 */
export function feesFrom(r: { payrollSip?: unknown; routerSip?: unknown; borrow?: unknown; earn?: unknown }): FeeBps {
  const [p, s, b, e] = [big(r.payrollSip), big(r.routerSip), big(r.borrow), big(r.earn)];
  const sip = p !== undefined && s !== undefined ? (p > s ? p : s) : (p ?? s ?? FILE_FEES.sip);
  return { sip, borrow: b ?? FILE_FEES.borrow, earn: e ?? FILE_FEES.earn };
}
