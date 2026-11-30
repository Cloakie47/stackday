/**
 * One "Pay the team, once, now" payday, kept on this device across clicks and reloads, so that:
 * - nobody is paid twice: a person already sent or confirmed in the open payday is never paid again;
 * - every payment is saved the moment the wallet returns its hash ("sent"), then marked "confirmed"
 *   (or "failed" if the chain says it reverted); a "sent" payment whose outcome is unknown blocks
 *   Pay all until it is checked;
 * - a private person is never paid publicly because a status or a readiness read changed: Pay all is
 *   blocked instead, and only the employer's explicit untick pays them the normal way.
 *
 * Pure logic plus small storage helpers; unit tested in payday.test.ts.
 */

export type PayMode = "normal" | "private";
export type PayStatus = "sent" | "confirmed" | "failed";

export type PaydayItem = {
  wallet: string;
  name?: string;
  /** USDC units as a decimal string (bigint does not survive JSON). */
  amount: string;
  mode: PayMode;
  status: PayStatus;
  /** Transaction hashes sent for this payment, in order (the last one is the payment). */
  txs: string[];
  /**
   * True while the CURRENT attempt was handed to the wallet and no hash has come back for it. Then
   * the outcome is unknown whatever older hashes in `txs` say, so an earlier reverted hash can never
   * mark this attempt failed.
   */
  asking?: boolean;
  /** Unique id of the current attempt (never reused, even after a refusal or in a new payday), so an answer about one attempt never lands on another. */
  attempt?: string;
};

/** The private payroll fee of this payday (lib/payrollFee.ts): one confidential transfer after the salaries. */
export type PaydayFee = {
  /** USDC units as a decimal string, including any fees carried from earlier paydays. */
  amount: string;
  /** The carried paydays this transfer also settles. */
  carried: number[];
  status: "unpaid" | PayStatus;
  txs: string[];
  /** True while the current fee attempt was handed to the wallet and no hash has come back yet. */
  asking?: boolean;
  /** Unique id of the current fee attempt. */
  attempt?: string;
};

export type Payday = { id: number; employer: string; items: Record<string, PaydayItem>; fee?: PaydayFee };

export type Member = { wallet: string; name: string; salary: string };

const key = (w: string) => w.toLowerCase();

export const newPayday = (employer: string, now: number): Payday => ({ id: now, employer: key(employer), items: {} });

/** A fresh, never-repeating attempt id (random, so it differs across tabs, refusals and paydays). */
export function newAttemptId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  return c?.randomUUID ? c.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** The open payday from this browser, or a new one starting now. */
export const loadOrStartPayday = (employer: string): Payday => loadPayday(employer) ?? newPayday(employer, Date.now());

/** The person's entry in this payday, if any. */
export const itemOf = (p: Payday | null, wallet: string) => p?.items[key(wallet)];

/** True once this person must not be paid again in this payday (sent and not known to have failed). */
export const alreadyPaid = (p: Payday | null, wallet: string) => {
  const it = itemOf(p, wallet);
  return !!it && it.status !== "failed";
};

/** Payments whose outcome is unknown: they block Pay all until checked. */
export const unknownPayments = (p: Payday | null) => Object.values(p?.items ?? {}).filter((i) => i.status === "sent");

/** True while the payday's fee transfer was sent but its outcome is unknown (it blocks a second one). */
export const feeUnknown = (p: Payday | null) => p?.fee?.status === "sent";

export function setFee(p: Payday, fee: PaydayFee): Payday {
  return { ...p, fee };
}

export function markSent(p: Payday, m: { wallet: string; name?: string }, amount: bigint, mode: PayMode, hash: string): Payday {
  const prev = p.items[key(m.wallet)];
  const txs = [...(prev?.txs ?? []), hash];
  // The hash of the current attempt has arrived: it is no longer "asking".
  return { ...p, items: { ...p.items, [key(m.wallet)]: { wallet: key(m.wallet), name: m.name, amount: amount.toString(), mode, status: "sent", txs, attempt: prev?.attempt } } };
}

/**
 * The wallet is being asked to send this payment. Saved BEFORE the wallet answers, as "sent" with no
 * hash yet, so a wallet that broadcasts and then errors without returning a hash can never lead to a
 * second payment: the entry blocks Pay all until it is checked or the employer marks it not paid.
 */
export function markAsking(p: Payday, m: { wallet: string; name?: string }, amount: bigint, mode: PayMode): Payday {
  const prev = p.items[key(m.wallet)];
  const txs = prev?.txs ?? [];
  const attempt = newAttemptId();
  return { ...p, items: { ...p.items, [key(m.wallet)]: { wallet: key(m.wallet), name: m.name, amount: amount.toString(), mode, status: "sent", txs, asking: true, attempt } } };
}

/** Removes a payment the wallet clearly refused (nothing was sent), so it can be paid later. */
export function clearAsked(p: Payday, wallet: string): Payday {
  const it = p.items[key(wallet)];
  if (!it || it.status !== "sent" || !it.asking) return p;
  // A retry of an earlier failed payment goes back to "failed"; a first attempt is removed.
  if (it.txs.length > 0) return { ...p, items: { ...p.items, [key(wallet)]: { ...it, status: "failed", asking: false } } };
  const items = { ...p.items };
  delete items[key(wallet)];
  return { ...p, items };
}

/** True when an error says the person refused in their wallet, so nothing was sent. */
export function isWalletRejection(e: unknown): boolean {
  const o = e as { code?: unknown; message?: unknown; shortMessage?: unknown; cause?: unknown } | undefined;
  const code = o?.code ?? (o?.cause as { code?: unknown } | undefined)?.code;
  if (code === 4001 || code === "ACTION_REJECTED") return true;
  const text = `${String(o?.shortMessage ?? "")} ${String(o?.message ?? e ?? "")}`;
  return /user rejected|user denied|rejected the request|request rejected|denied transaction signature/i.test(text);
}

/**
 * A "sent" payment whose current attempt has no hash: the wallet was asked but never returned one.
 * Older hashes do not count (a retry of a failed payment keeps them), so they are never checked for it.
 */
export const hashUnknown = (it: PaydayItem) => it.status === "sent" && (!!it.asking || it.txs.length === 0);

/**
 * The outcome of ONE attempt: applied only if the stored entry is still that attempt (not asking,
 * and its last hash is `hash`). A result that arrives late, or from another tab, after a new attempt
 * started is ignored, so it can never turn the new attempt into "failed" and cause a second payment.
 */
export function markOutcome(p: Payday, wallet: string, hash: string, status: PayStatus): Payday {
  const it = p.items[key(wallet)];
  if (!it || it.status !== "sent" || it.asking || (it.txs[it.txs.length - 1] ?? "").toLowerCase() !== hash.toLowerCase()) return p;
  return { ...p, items: { ...p.items, [key(wallet)]: { ...it, status } } };
}

/**
 * The employer's answer for an attempt that returned no hash: "not paid" (failed, can be paid again)
 * or "paid" (confirmed: they saw it go through). Applied only while that same attempt (its number)
 * is still asking, so a stale click from another tab never touches a newer attempt.
 */
export function resolveAsked(p: Payday, wallet: string, attempt: string | undefined, paid: boolean): Payday {
  const it = p.items[key(wallet)];
  if (!it || it.status !== "sent" || !hashUnknown(it) || it.attempt !== attempt) return p;
  return { ...p, items: { ...p.items, [key(wallet)]: { ...it, status: paid ? "confirmed" : "failed", asking: false } } };
}

/** The fee transfer's outcome for `hash`: ignored if a newer fee attempt is asking or has another hash. */
export function feeOutcome(p: Payday, hash: string, status: "confirmed" | "failed"): Payday {
  const fee = p.fee;
  if (!fee || fee.status !== "sent" || fee.asking || (fee.txs[fee.txs.length - 1] ?? "").toLowerCase() !== hash.toLowerCase()) return p;
  return { ...p, fee: { ...fee, status } };
}

/** The employer's answer for a fee attempt that returned no hash; only while that same attempt (its number) is still asking. */
export function resolveFeeAsked(p: Payday, attempt: string | undefined, paid: boolean): Payday {
  const fee = p.fee;
  if (!fee || fee.status !== "sent" || !fee.asking || fee.attempt !== attempt) return p;
  return { ...p, fee: { ...fee, status: paid ? "confirmed" : "failed", asking: false } };
}

export function markStatus(p: Payday, wallet: string, status: PayStatus): Payday {
  const it = p.items[key(wallet)];
  if (!it) return p;
  return { ...p, items: { ...p.items, [key(wallet)]: { ...it, status, asking: false } } };
}

/**
 * True when everyone on the team list is confirmed AND no payment in the payday (even for someone
 * since removed from the team) is still unknown, so a new payday can never forget a sent payment.
 */
export const paydayComplete = (p: Payday | null, team: Member[]) =>
  !!p && team.length > 0 && unknownPayments(p).length === 0 && team.every((m) => itemOf(p, m.wallet)?.status === "confirmed");

/** True when a transaction's data calls the function with this selector (for example "0x12345678"). */
export const isCall = (data: unknown, selector: string) => typeof data === "string" && data.toLowerCase().startsWith(selector.toLowerCase());

export type ModeInput = {
  /** Can this person receive private pay? undefined while unknown (loading, or the read failed). */
  ready: boolean | undefined;
  /** The employer's own private pay status. */
  employerStatus: "off" | "confirming" | "processing" | "on" | undefined;
  /** The employer explicitly unticked Private for this person. */
  untickedByEmployer: boolean;
  /** Their entry in the open payday, if any. */
  recorded?: PaydayItem;
};

export type ModeDecision = { mode: PayMode } | { blocked: string };

/**
 * How this person is paid. A recorded payday entry wins (a retry keeps the same mode). Otherwise a
 * person who can receive privately is paid privately; if that cannot happen right now (unknown
 * readiness, or the employer's private pay is not on), the result is BLOCKED, never normal pay. Only
 * an explicit untick by the employer pays a private-ready person the normal way.
 */
export function decideMode(name: string, i: ModeInput): ModeDecision {
  if (i.recorded) {
    if (i.recorded.mode === "private" && i.employerStatus !== "on")
      return { blocked: `${name} is being paid privately in this payday. ${employerWait(i.employerStatus)}` };
    return { mode: i.recorded.mode };
  }
  if (i.untickedByEmployer) return { mode: "normal" };
  if (i.ready === undefined) return { blocked: `Checking whether ${name} can be paid privately…` };
  if (!i.ready) return { mode: "normal" };
  if (i.employerStatus === "on") return { mode: "private" };
  return { blocked: `${name} has private pay turned on. ${employerWait(i.employerStatus)} Or untick Private to pay them the normal way.` };
}

function employerWait(s: ModeInput["employerStatus"]) {
  if (s === "off") return "Turn on your private pay first.";
  if (s === "confirming" || s === "processing") return "Wait until your last private step is confirmed.";
  return "Checking your private pay…";
}

// ------------------------------------------------------------------------------------------------
// Storage: this browser only, one open payday per employer.
// ------------------------------------------------------------------------------------------------

const STORE_KEY = (employer: string) => `stackday-payday-${key(employer)}`;

export function loadPayday(employer: string | undefined): Payday | null {
  if (!employer) return null;
  try {
    const v = JSON.parse(window.localStorage.getItem(STORE_KEY(employer)) ?? "null") as Payday | null;
    return v && typeof v.id === "number" && v.items && typeof v.items === "object" ? v : null;
  } catch {
    return null;
  }
}

/** Saves the payday; false if the browser refused (blocked storage or full), so the caller can stop paying. */
export function savePayday(p: Payday | null, employer: string): boolean {
  try {
    if (p) window.localStorage.setItem(STORE_KEY(employer), JSON.stringify(p));
    else window.localStorage.removeItem(STORE_KEY(employer));
    return true;
  } catch {
    return false;
  }
}

/** Can this browser keep a payday? Paying is refused without it, because a reload would forget who was paid. */
export function storageWorks(): boolean {
  try {
    const k = "stackday-storage-check";
    window.localStorage.setItem(k, "1");
    const ok = window.localStorage.getItem(k) === "1";
    window.localStorage.removeItem(k);
    return ok;
  } catch {
    return false;
  }
}
