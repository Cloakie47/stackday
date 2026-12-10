"use client";

import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePublicClient } from "wagmi";
import { Badge, Button, Card, Field, FillAmount, InfoTip, LabelTip, Notice, Row, Spinner } from "@/components/ui";
import { addPrivateRecord, fmt6, isCents, readyToReceive, recordPaidWithoutHash, recordsCsv, replaceRecordTx, setRecordStatus, toCents, useLastPrivateStepAt, usePrivatePay, usePrivateRecords, type PrivateRecord, type PrivateStatus } from "@/lib/confidential";
import { FEATURES } from "@/lib/network";
import { alreadyPaid, clearAsked, decideMode, feeOutcome, feeUnknown, hashUnknown, isWalletRejection, itemOf, loadOrStartPayday, loadPayday, markAsking, markOutcome, markSent, newAttemptId, paydayComplete, resolveAsked, resolveFeeAsked, savePayday, setFee, storageWorks, unknownPayments, type Payday } from "@/lib/payday";
import { carriedTotal, carry, feeDue, feeSettled as feeIsSettled, feeToCarry, loadCarried, payrollFee, privatePaid, privatePartDone, saveCarried } from "@/lib/payrollFee";
import { fmtUsdc, parseUsdc, shortAddr } from "@/lib/format";

type Member = { wallet: string; name: string; salary: string };

/** "2 h 10 min" style duration. */
function ago(ms: number) {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} days`;
}

/**
 * Why private pay cannot be used right now, in plain words, or undefined when it can.
 * `lastStepAt` is when the waiting step was sent, if known.
 */
export function privateBlockedReason(status: PrivateStatus | undefined, lastStepAt?: number | null): string | undefined {
  if (status === "off") return "Turn on private pay to use a private balance.";
  if (status === "confirming") return "Your private account is being confirmed. This usually takes about a minute.";
  if (status === "processing") {
    const when = lastStepAt
      ? `, sent at ${new Date(lastStepAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} (${ago(Date.now() - lastStepAt)} ago),`
      : "";
    const late = lastStepAt && Date.now() - lastStepAt > 10 * 60_000 ? " Confirming usually takes about a minute, so this one is taking longer than normal." : "";
    return `Your last private step (a deposit, payment or withdrawal)${when} is still being confirmed. Private pay unlocks as soon as it is confirmed, and the money stays in your private account meanwhile.${late}`;
  }
  return undefined;
}

/**
 * The employer's (or anyone's) private balance at Fairblock: hidden until unlocked with one signature
 * per visit, with Deposit (from the wallet) and Withdraw (back to the wallet) for any amount.
 */
export function PrivateBalancePanel({ address, canAct, walletUsdc }: { address: string | undefined; canAct: boolean; walletUsdc: bigint }) {
  const pp = usePrivatePay(address);
  const [amt, setAmt] = useState("");
  const amount = toCents(parseUsdc(amt));
  const busy = !!pp.busy || !canAct;
  const lastStep = useLastPrivateStepAt(address, pp.status === "processing");
  const blocked = privateBlockedReason(pp.status, lastStep.data);
  const bal = pp.balance;

  return (
    <div>
      <div className="text-[13px] text-muted">
        <LabelTip label="Private balance" tip="USDC at Fairblock for private pay. Amounts are encrypted on chain; only you can read this balance, in your browser." />
      </div>
      <div className="mt-2 font-display text-[34px] font-normal leading-[1.1] tracking-[-0.02em] sm:text-[40px]">
        {!address ? (
          <span className="text-muted">–</span>
        ) : pp.status === "off" ? (
          <span className="text-muted">Off</span>
        ) : bal ? (
          <span className="tabular-nums">${fmtUsdc(bal.spendable)}</span>
        ) : (
          <span className="text-muted">Hidden</span>
        )}
      </div>
      {bal && bal.pending > 0n && <p className="mt-1.5 text-xs text-muted">Plus ${fmtUsdc(bal.pending)} arriving, usable once Fairblock applies it.</p>}

      {!address || pp.status === undefined ? (
        <p className="mt-3 text-xs text-muted">{address ? "Checking with Fairblock…" : "Connect a wallet to see it."}</p>
      ) : pp.status === "off" ? (
        <div className="mt-3">
          <Button variant="secondary" disabled={busy || pp.statusLoading} onClick={pp.turnOn}>
            Turn on private pay
          </Button>
          <p className="mt-2 text-xs text-muted">One signature makes your private keys. Stackday never sees them.</p>
        </div>
      ) : blocked ? (
        <p className="mt-3 text-xs text-warn">{blocked}</p>
      ) : !bal ? (
        <div className="mt-3">
          <Button variant="secondary" disabled={busy} onClick={pp.reveal}>
            Unlock balance
          </Button>
          <p className="mt-2 text-xs text-muted">One signature per visit. It is decrypted in your browser only.</p>
        </div>
      ) : (
        <div className="mt-3">
          <Field
            label="Amount"
            inputMode="decimal"
            placeholder="0.00"
            suffix="USDC"
            value={amt}
            onChange={(e) => setAmt(e.target.value)}
            hint={
              <>
                Wallet{" "}
                <FillAmount onFill={() => setAmt(fmtUsdc(toCents(walletUsdc)).replace(/,/g, ""))} label="Use your whole wallet balance">
                  {fmtUsdc(walletUsdc)}
                </FillAmount>{" "}
                · Private{" "}
                <FillAmount onFill={() => setAmt(fmtUsdc(bal.spendable).replace(/,/g, ""))} label="Use your whole private balance">
                  {fmtUsdc(bal.spendable)}
                </FillAmount>
              </>
            }
          />
          <div className="mt-3 flex flex-wrap gap-2">
            <Button disabled={busy || amount === 0n || amount > walletUsdc} onClick={async () => (await pp.deposit(amount)) && setAmt("")}>
              Deposit
            </Button>
            <Button variant="secondary" disabled={busy || amount === 0n || amount > bal.spendable} onClick={async () => (await pp.withdraw(amount)) && setAmt("")}>
              Withdraw
            </Button>
          </div>
          <p className="mt-2 text-xs text-muted">Whole cents only. Each step waits for Fairblock, usually about a minute.</p>
        </div>
      )}
      {pp.busy && (
        <p className="mt-3 flex items-center gap-2 text-[13px] text-muted">
          <Spinner /> {pp.busy}… check your wallet, then Fairblock confirms.
        </p>
      )}
      {pp.done && !pp.busy && <p className="mt-3 text-[13px] text-grow">{pp.done}</p>}
      {pp.error && !pp.busy && <p className="mt-3 text-[13px] text-danger">{pp.error}</p>}
    </div>
  );
}

/**
 * Employer: pay the team once, now, in one list. Each person can be paid privately (Fairblock: the
 * amount is encrypted on chain, paid only from the employer's private balance) or the normal way
 * (Payroll contract, paid only from the treasury). People who have not turned on private pay are paid
 * the normal way. One "Pay all" button runs the normal payday first (one transaction), then the
 * private ones. The open payday (lib/payday.ts) makes retries safe: nobody is paid twice, every
 * payment is saved when sent, and a private person is never paid publicly by a status change.
 */
export function PayNow({
  team,
  address,
  canAct,
  treasury,
  onPayNormally,
  onFundTreasury,
}: {
  team: Member[];
  address: string | undefined;
  canAct: boolean;
  /** Unpaid USDC in the employer's Payroll treasury: normal pay comes only from here. */
  treasury: bigint;
  /** Pays these people through the Payroll contract; `onSent` gets the hash before the receipt wait. Returns the hash (or true) on success. */
  onPayNormally: (
    members: Member[],
    onSent: (hash: string) => void,
    onReplaced: (hash: string) => void,
    onAsking: () => void,
    onFailed: (e: unknown) => void,
  ) => Promise<boolean | string>;
  /** Moves this much from the wallet into the treasury. */
  onFundTreasury: (amount: bigint) => Promise<unknown>;
}) {
  const pp = usePrivatePay(address);
  const queryClient = useQueryClient();
  const publicClient = usePublicClient();
  const [progress, setProgress] = useState<{ done: number; note: string }>();
  const [checking, setChecking] = useState(false);
  // Sent payments whose transaction the chain does not know at all (dropped, or replaced by the wallet).
  const [notFound, setNotFound] = useState<Record<string, boolean>>({});
  const [payError, setPayError] = useState<string>();
  // People the employer explicitly switched to normal pay although they could receive privately.
  const [publicOverride, setPublicOverride] = useState<Record<string, boolean>>({});
  // The open payday (lib/payday.ts), kept in this browser across clicks and reloads.
  const paydayKey = ["payday", address?.toLowerCase()];
  const { data: payday = null } = useQuery({ queryKey: paydayKey, queryFn: () => loadPayday(address), enabled: !!address, staleTime: Infinity });
  // Read the latest saved copy on every change, so two quick updates never overwrite each other.
  const updatePayday = (f: (p: Payday) => Payday) => {
    if (!address) return;
    const next = f(loadOrStartPayday(address));
    queryClient.setQueryData(paydayKey, next);
    // A payment that cannot be saved could be paid again after a reload: stop paying anyone else.
    if (!savePayday(next, address)) throw new Error("Your browser refused to save this payday, so Stackday stopped before paying anyone else. Allow site storage, reload and check the list.");
  };
  // Another tab of this site changed the payday: show it here too.
  useEffect(() => {
    if (!address) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key === `stackday-payday-${address.toLowerCase()}`) queryClient.setQueryData(["payday", address.toLowerCase()], loadPayday(address));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [address, queryClient]);

  const payable = team.filter((m) => parseUsdc(m.salary) > 0n);
  const ready = useQuery({
    queryKey: ["private-ready", payable.map((m) => m.wallet.toLowerCase()).sort().join(",")],
    enabled: payable.length > 0,
    queryFn: () => readyToReceive(payable.map((m) => m.wallet)),
    refetchInterval: 30_000,
  });
  const status = pp.status;
  const lastStep = useLastPrivateStepAt(address, status === "processing");
  const blocked = privateBlockedReason(status, lastStep.data);
  // undefined while unknown (loading, or the whole read failed).
  // undefined (unknown, or still being confirmed) is never treated as "pay them normally".
  const readyOf = (m: Member): boolean | undefined => (ready.isSuccess ? ready.data?.[m.wallet.toLowerCase()] : undefined);
  const amountOf = (m: Member) => parseUsdc(m.salary);

  const decisions = payable.map((m) => ({
    m,
    paid: alreadyPaid(payday, m.wallet),
    decision: decideMode(m.name || shortAddr(m.wallet), {
      ready: readyOf(m),
      employerStatus: status,
      untickedByEmployer: !!publicOverride[m.wallet.toLowerCase()],
      recorded: itemOf(payday, m.wallet),
    }),
  }));
  const remaining = decisions.filter((d) => !d.paid);
  const privateList = remaining.filter((d) => "mode" in d.decision && d.decision.mode === "private").map((d) => d.m);
  const normalList = remaining.filter((d) => "mode" in d.decision && d.decision.mode === "normal").map((d) => d.m);
  const blockedReasons = remaining.flatMap((d) => ("blocked" in d.decision ? [d.decision.blocked] : []));
  const unknown = unknownPayments(payday);
  const complete = paydayComplete(payday, payable);
  const privateTotal = privateList.reduce((a, m) => a + toCents(amountOf(m)), 0n);
  const normalTotal = normalList.reduce((a, m) => a + amountOf(m), 0n);
  // Private payroll fee (lib/payrollFee.ts): 0.1% of what this payday pays privately, on top, plus
  // any fee left unpaid by an earlier payday on this device. One encrypted transfer after the salaries.
  const carried = address ? loadCarried(address) : [];
  const feeSettled = feeIsSettled(payday);
  // Everyone this payday pays privately: already recorded as private, or about to be. The fee waits
  // until all of them are confirmed, so it is never charged before the salaries are done.
  const expectedPrivate = [
    ...Object.values(payday?.items ?? {}).filter((i) => i.mode === "private").map((i) => i.wallet),
    ...privateList.map((m) => m.wallet.toLowerCase()),
  ];
  const feeNow = feeDue(payday, expectedPrivate);
  const feeProjected = feeSettled ? 0n : (privateList.length > 0 ? payrollFee(privatePaid(payday) + privateTotal) : feeNow) + carriedTotal(carried);
  const feeOwedNow = feeSettled ? 0n : feeNow + carriedTotal(carried);
  // True when rounding to the cent makes this payday's own fee more than exactly 0.1%.
  const feeRoundedUp = privateList.length > 0 && !feeSettled && payrollFee(privatePaid(payday) + privateTotal) * 1000n > privatePaid(payday) + privateTotal;
  const busy = !!pp.busy || !canAct || !!progress || checking;
  const unevenCents = privateList.some((m) => !isCents(amountOf(m)));
  const anyReady = payable.some((m) => readyOf(m));
  const paidCount = decisions.filter((d) => d.paid).length;

  // Each kind of pay comes from its own balance only. Short balances block Pay all with a one-click fix.
  const treasuryShort = normalTotal > treasury ? normalTotal - treasury : 0n;
  const privateSpendable = pp.balance?.spendable;
  const privateShort =
    privateList.length === 0
      ? 0n
      : privateSpendable === undefined
        ? undefined
        : privateTotal + feeProjected > privateSpendable
          ? toCents(privateTotal + feeProjected - privateSpendable + 9_999n)
          : 0n;
  const covered = treasuryShort === 0n && privateShort === 0n;
  const canPay = covered && blockedReasons.length === 0 && unknown.length === 0 && !feeUnknown(payday) && remaining.length > 0;
  // Normal pay is one transaction. Fairblock takes one private payment at a time, each signed, then one for the fee.
  const signatures = (normalList.length > 0 ? 1 : 0) + privateList.length + (privateList.length > 0 && feeProjected > 0n ? 1 : 0);
  // Only the people this press will actually pay (a blocked person is not counted, as their salary is not in the total).
  const toPay = normalList.length + privateList.length;

  function reasonFor(d: (typeof decisions)[number]): string {
    const it = itemOf(payday, d.m.wallet);
    if (d.paid && it) {
      const how = it.mode === "private" ? "privately" : "the normal way";
      return it.status === "confirmed" ? `Paid ${how} in this payday` : `Sent ${how}, checking the transaction`;
    }
    if ("blocked" in d.decision) return d.decision.blocked;
    if (it?.status === "failed") return `The last payment failed; paid again ${it.mode === "private" ? "privately" : "the normal way"}`;
    if (d.decision.mode === "private") return "Paid privately";
    if (!FEATURES.privatePay) return "Paid through the Payroll contract";
    return readyOf(d.m) ? "Paid the normal way (you unticked Private)" : "Paid the normal way: they have not turned on private pay in My pay yet";
  }

  /**
   * Runs `run` while holding the same one-tab lock as Pay all, so no payday action (mark not paid,
   * it went through, the fee buttons, start the next payday, check now) can interleave with a
   * payment running in another tab. Refuses with a message if another tab holds it.
   */
  async function withPaydayLock(run: () => void | Promise<void>) {
    if (!address) return;
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (!locks) return run();
    await locks.request(`stackday-payday-${address.toLowerCase()}`, { ifAvailable: true }, async (lock) => {
      if (!lock) setPayError("A payment is running in another tab of this site. Wait for it to finish, then try again.");
      else await run();
    });
  }

  /** Looks up every "sent" payment on chain: confirmed, failed (can be paid again) or still unknown. */
  async function checkUnknown() {
    await withPaydayLock(checkUnknownLocked);
  }

  async function checkUnknownLocked() {
    if (!publicClient || (unknown.length === 0 && !feeUnknown(payday))) return;
    setChecking(true);
    try {
      for (const it of unknown) {
        if (hashUnknown(it)) continue; // no hash to look up: only the employer can resolve it
        const hash = it.txs[it.txs.length - 1] as `0x${string}`;
        try {
          const r = await publicClient.getTransactionReceipt({ hash });
          const st = r.status === "success" ? "confirmed" : "failed";
          // Only the attempt this hash belongs to; a newer attempt (another tab) is left alone.
          updatePayday((p) => markOutcome(p, it.wallet, hash, st));
          setRecordStatus(address, hash, st);
        } catch {
          // No receipt yet. If the chain does not know the transaction at all, offer the explicit
          // "mark as not paid" step; otherwise it is pending and keeps blocking.
          const known = await publicClient.getTransaction({ hash }).then(
            () => true,
            () => false,
          );
          setNotFound((n) => ({ ...n, [hash.toLowerCase()]: !known }));
        }
      }
      const fee = payday?.fee;
      if (fee?.status === "sent" && !fee.asking && fee.txs.length) {
        const feeHash = fee.txs[fee.txs.length - 1] as `0x${string}`;
        try {
          const r = await publicClient.getTransactionReceipt({ hash: feeHash });
          feeSettledAs(r.status === "success" ? "confirmed" : "failed", feeHash);
        } catch {
          const known = await publicClient.getTransaction({ hash: feeHash }).then(
            () => true,
            () => false,
          );
          setNotFound((n) => ({ ...n, [feeHash.toLowerCase()]: !known }));
        }
      }
    } finally {
      setChecking(false);
    }
  }

  /**
   * Settles the fee transfer. `live` is the payFee call that just mined this hash: it records the
   * hash (the filter may have missed its send) and confirms. Any other caller (Check now, a button)
   * only settles the exact attempt with this hash; a stale result for an older attempt is ignored.
   */
  function feeSettledAs(status: "confirmed" | "failed", hash: string, live = false) {
    if (!address) return;
    const before = loadPayday(address);
    const fee = before?.fee;
    if (!before || !fee) return;
    const base = live ? setFee(before, { ...fee, txs: fee.txs.includes(hash) ? fee.txs : [...fee.txs, hash], asking: false }) : before;
    const next = feeOutcome(base, hash, status);
    if (next === base) return; // not this attempt: nothing changes
    updatePayday(() => next);
    if (status === "confirmed") saveCarried(address, loadCarried(address).filter((f) => !fee.carried.includes(f.paydayId)));
  }

  /**
   * One confidential fee transfer for this payday (and any carried fees), after ALL its private
   * salaries are confirmed. Refuses while any private payment of this payday is unfinished, so a
   * carried fee can never be settled in place of this payday's own fee.
   */
  async function collectFee(expected: string[]) {
    if (!address) return;
    const current = loadPayday(address);
    const hasPrivate = !!current && Object.values(current.items).some((i) => i.mode === "private");
    if (hasPrivate && !privatePartDone(current, expected)) {
      setPayError("The fee waits until every private payment in this payday is confirmed or the payday is closed. Start the next payday to carry it.");
      return;
    }
    if (feeUnknown(current)) return;
    const list = loadCarried(address).filter((f) => f.paydayId !== current?.id);
    const amount = feeDue(current, expected) + carriedTotal(list);
    if (amount <= 0n) return;
    updatePayday((p) => setFee(p, { amount: amount.toString(), carried: list.map((f) => f.paydayId), status: "unpaid", txs: [], attempt: p.fee?.attempt }));
    setProgress({ done: 0, note: "Paying Stackday's 0.1% private payroll fee" });
    try {
      await pp.payFee(amount, {
        onAsking: () => updatePayday((p) => setFee(p, { ...(p.fee ?? { amount: amount.toString(), carried: list.map((f) => f.paydayId), txs: [] }), status: "sent", asking: true, attempt: newAttemptId() })),
        onSent: (hash) => updatePayday((p) => setFee(p, { ...(p.fee ?? { amount: amount.toString(), carried: [], txs: [] }), status: "sent", asking: false, txs: [...(p.fee?.txs ?? []), hash] })),
        onConfirmed: (hash) => feeSettledAs("confirmed", hash, true),
        onNoHash: (rejected) => {
          // Refused in the wallet: nothing was sent, so it stays unpaid. Otherwise it stays unknown.
          if (rejected) updatePayday((p) => (p.fee ? setFee(p, { ...p.fee, status: "unpaid", asking: false }) : p));
        },
      });
    } finally {
      setProgress(undefined);
    }
  }

  /** The "Pay the fee" button: same storage check and one-tab lock as Pay all. */
  async function payFeeNow() {
    if (!address) return;
    setPayError(undefined);
    if (!storageWorks()) {
      setPayError("Your browser blocks site storage, which Stackday needs to remember what was paid. Allow it and reload.");
      return;
    }
    const run = () => collectFee(expectedPrivate).catch((e) => setPayError(e instanceof Error ? e.message : String(e)));
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (locks)
      await locks.request(`stackday-payday-${address.toLowerCase()}`, { ifAvailable: true }, async (lock) => {
        if (!lock) setPayError("A payment is already running in another tab of this site.");
        else await run();
      });
    else await run();
  }

  /** Only after the employer confirms their wallet shows it cancelled or failed: lets the person be paid again. */
  function markNotPaid(wallet: string, name: string, hash: string, attempt: string | undefined) {
    const which = hash ? `The chain does not know transaction ${hash.slice(0, 10)}… right now.` : "The wallet returned no transaction for it.";
    const ok = window.confirm(
      `Mark the payment to ${name} as not paid?\n\nOnly do this if your wallet shows it as cancelled, failed or never sent. ${which} If it went through after all, ${name} would be paid twice.`,
    );
    if (!ok) return;
    // Under the lock, and applied only if this is still the same attempt (another tab may have retried).
    void withPaydayLock(() => {
      updatePayday((p) => (hash ? markOutcome(p, wallet, hash, "failed") : resolveAsked(p, wallet, attempt, false)));
      if (hash) setRecordStatus(address, hash, "failed");
    });
  }

  /** The employer saw a hashless payment go through (in the wallet or the explorer): record it as paid. */
  function markPaidAnyway(wallet: string, name: string, attempt: string | undefined) {
    const ok = window.confirm(`Mark the payment to ${name} as paid?\n\nOnly do this if your wallet or the explorer shows it went through. It will not be paid again in this payday.`);
    if (!ok || !address) return;
    void withPaydayLock(() => {
      const before = loadPayday(address);
      updatePayday((p) => resolveAsked(p, wallet, attempt, true));
      const it = itemOf(loadPayday(address), wallet);
      // Keep the history complete: a payment recorded as paid without a transaction hash.
      if (before && it?.status === "confirmed" && itemOf(before, wallet)?.status !== "confirmed")
        recordPaidWithoutHash(address, { wallet: it.wallet, name: it.name, amount: BigInt(it.amount), private: it.mode === "private", payday: before.id });
    });
  }

  async function payAll() {
    if (!address || !canPay) return;
    setPayError(undefined);
    if (!storageWorks()) {
      setPayError("Your browser blocks site storage, which Stackday needs to remember who was paid. Allow it and reload.");
      return;
    }
    // One tab at a time: a second tab waits instead of paying the same people.
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (locks) {
      await locks.request(`stackday-payday-${address.toLowerCase()}`, { ifAvailable: true }, async (lock) => {
        if (!lock) setPayError("Pay all is already running in another tab of this site.");
        else await payAllLocked();
      });
    } else await payAllLocked();
  }

  async function payAllLocked() {
    if (!address) return;
    // Re-read the saved payday at click time: another tab may have paid someone since this page drew.
    const fresh = loadPayday(address);
    queryClient.setQueryData(paydayKey, fresh);
    if ([...normalList, ...privateList].some((m) => alreadyPaid(fresh, m.wallet)) || unknownPayments(fresh).length > 0) {
      setPayError("This payday changed in another tab. Check the list, then press Pay again.");
      return;
    }
    try {
      if (!fresh) updatePayday((p) => p);
      const day = loadOrStartPayday(address).id;
      if (normalList.length > 0) {
        setProgress({ done: 0, note: `Paying ${normalList.length} from your treasury` });
        let sentHash: string | undefined;
        let asked = false;
        const ok = await onPayNormally(
          normalList,
          (hash) => {
            const previous = sentHash;
            sentHash = hash;
            for (const m of normalList) {
              updatePayday((p) => markSent(p, m, amountOf(m), "normal", hash));
              // A wallet speed-up reports a new hash for the same payment: one record per person.
              if (!previous) addPrivateRecord(address, { at: Date.now(), kind: "paid", who: m.wallet, name: m.name, amount: fmt6(amountOf(m)), tx: hash, payday: day, private: false, status: "sent" });
            }
            if (previous) replaceRecordTx(address, previous, hash);
          },
          (hash) => {
            // The wallet cancelled or replaced it: nobody was paid by it, so they can be paid again.
            for (const m of normalList) updatePayday((p) => markOutcome(p, m.wallet, hash, "failed"));
            setRecordStatus(address, hash, "failed");
          },
          () => {
            // Saved before the wallet answers, so a send without a returned hash is never paid twice.
            asked = true;
            for (const m of normalList) updatePayday((p) => markAsking(p, m, amountOf(m), "normal"));
          },
          (e) => {
            // Refused in the wallet: nothing was sent. Any other error after asking stays "sent, hash unknown".
            if (asked && !sentHash && isWalletRejection(e)) for (const m of normalList) updatePayday((p) => clearAsked(p, m.wallet));
          },
        );
        if (ok && sentHash) {
          const confirmedHash = sentHash;
          for (const m of normalList) updatePayday((p) => markOutcome(p, m.wallet, confirmedHash, "confirmed"));
          setRecordStatus(address, sentHash, "confirmed");
        }
        // A payment that was sent but not confirmed stays "sent" and is checked before any retry.
        if (!ok) return;
      }
      let privateOk = true;
      if (privateList.length > 0) {
        setProgress({ done: 0, note: "Starting private pay" });
        privateOk = await pp.payMany(
          privateList.map((m) => ({ to: m.wallet, amount: toCents(amountOf(m)), name: m.name })),
          (done, note) => setProgress({ done, note }),
          {
            onSent: (item, hash) => {
              updatePayday((p) => markSent(p, { wallet: item.to, name: item.name }, item.amount, "private", hash));
              addPrivateRecord(address, { at: Date.now(), kind: "paid", who: item.to, name: item.name, amount: fmt6(item.amount), tx: hash, payday: day, private: true, status: "sent" });
            },
            onConfirmed: (item, hash) => {
              updatePayday((p) => markOutcome(p, item.to, hash, "confirmed"));
              setRecordStatus(address, hash, "confirmed");
            },
            onAsking: (item) => updatePayday((p) => markAsking(p, { wallet: item.to, name: item.name }, item.amount, "private")),
            onNoHash: (item, rejected) => {
              if (rejected) updatePayday((p) => clearAsked(p, item.to));
            },
          },
        );
      }
      // Salaries first, then the fee, only once every private salary of this payday is confirmed.
      // A failed fee is kept as unpaid and never blocks or undoes pay.
      const expectedNow = [...Object.values(loadPayday(address)?.items ?? {}).filter((i) => i.mode === "private").map((i) => i.wallet), ...privateList.map((m) => m.wallet.toLowerCase())];
      if (privateOk && feeDue(loadPayday(address), expectedNow) > 0n) await collectFee(expectedNow);
    } catch (e) {
      setPayError(e instanceof Error ? e.message : String(e));
    } finally {
      setProgress(undefined);
    }
  }

  /** Closes the payday (carrying an unpaid fee once), under the lock so no fee transfer runs meanwhile. */
  function startNextPayday() {
    if (!address) return;
    void withPaydayLock(() => {
      const p = loadPayday(address);
      if (!p || feeUnknown(p) || !paydayComplete(p, payable)) return;
      const unpaid = feeToCarry(p);
      if (unpaid > 0n) saveCarried(address, carry(loadCarried(address), p.id, unpaid));
      savePayday(null, address);
      queryClient.setQueryData(paydayKey, null);
      setPublicOverride({});
    });
  }

  if (payable.length === 0) return <Notice>Add team members with a salary to pay them.</Notice>;

  return (
    <div>
      {payday && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-line bg-popover px-4 py-2.5 text-xs text-muted">
          <span>
            Payday started {new Date(payday.id).toLocaleString()}: {paidCount} of {payable.length} paid.
            {complete ? " Everyone is paid." : " People already paid in it are never paid again."}
          </span>
          {complete && (
            <Button size="sm" variant="secondary" disabled={busy} onClick={startNextPayday}>
              Start the next payday
            </Button>
          )}
        </div>
      )}
      <div className="divide-y divide-line-soft rounded-2xl border border-line bg-popover">
        {decisions.map((d) => {
          const m = d.m;
          const key = m.wallet.toLowerCase();
          const recorded = itemOf(payday, m.wallet);
          const priv = recorded ? recorded.mode === "private" : "mode" in d.decision ? d.decision.mode === "private" : !publicOverride[key] && !!readyOf(m);
          // Only someone who can receive privately, and is not yet in this payday, can be unticked or ticked again.
          const canToggle = !recorded && !!readyOf(m) && !busy;
          return (
            <div key={m.wallet} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
              <div className="min-w-0">
                <div className="truncate text-[13px] font-medium">{m.name || shortAddr(m.wallet)}</div>
                <div className={`text-xs ${"blocked" in d.decision && !d.paid ? "text-warn" : "text-muted"}`}>{reasonFor(d)}</div>
              </div>
              <div className="flex items-center gap-4">
                {FEATURES.privatePay && <label className={`flex min-h-11 items-center gap-2 text-xs font-medium sm:min-h-9 ${canToggle ? "cursor-pointer text-ink" : "cursor-not-allowed text-muted"}`}>
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-[var(--color-brand)]"
                    aria-label={`Pay ${m.name || shortAddr(m.wallet)} privately`}
                    checked={priv}
                    disabled={!canToggle}
                    onChange={(e) => setPublicOverride((o) => ({ ...o, [key]: !e.target.checked }))}
                  />
                  Private
                </label>}
                <span className="w-24 text-right text-[13px] tabular-nums">{fmtUsdc(priv ? toCents(amountOf(m)) : amountOf(m))} USDC</span>
              </div>
            </div>
          );
        })}
      </div>

      {anyReady && blocked && <p className="mt-3 px-1 text-xs text-warn">{blocked}</p>}
      {(unknown.length > 0 || feeUnknown(payday)) && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-popover px-4 py-3">
          <p className="max-w-md text-xs text-warn">
            {unknown.length === 0 ? "The fee transfer was sent" : unknown.length === 1 ? "One payment was sent" : `${unknown.length} payments were sent`} but not confirmed yet. Pay all waits until it is checked, so nothing is paid twice.
          </p>
          <Button size="sm" variant="secondary" disabled={busy || !publicClient} onClick={checkUnknown}>
            {checking ? "Checking…" : "Check now"}
          </Button>
          {payday?.fee?.status === "sent" && (payday.fee.asking || notFound[(payday.fee.txs[payday.fee.txs.length - 1] ?? "").toLowerCase()]) && (
            <div className="flex w-full flex-wrap items-center justify-between gap-2 text-xs text-muted">
              <span>
                {payday.fee.asking ? "Your wallet was asked for the fee transfer but returned no transaction." : "The chain does not know the fee transfer."} If your wallet shows it cancelled, failed or never sent:
              </span>
              <Button
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => {
                  const fee = payday.fee!;
                  if (!window.confirm("Mark Stackday's fee transfer as not paid? Only do this if your wallet shows it cancelled, failed or never sent. If it went through, the fee would be paid twice.")) return;
                  void withPaydayLock(() => {
                    if (fee.asking) updatePayday((p) => resolveFeeAsked(p, fee.attempt, false));
                    else feeSettledAs("failed", fee.txs[fee.txs.length - 1] ?? "");
                  });
                }}
              >
                Mark fee as not paid
              </Button>
              {payday.fee.asking && (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => {
                    const fee = payday.fee!;
                    if (!window.confirm("Mark Stackday's fee as paid? Only do this if your wallet or the explorer shows the fee transfer went through.")) return;
                    void withPaydayLock(() => {
                      updatePayday((p) => resolveFeeAsked(p, fee.attempt, true));
                      // A paid fee also settled the carried fees it included, so they are never charged again.
                      if (address && loadPayday(address)?.fee?.status === "confirmed") saveCarried(address, loadCarried(address).filter((f) => !fee.carried.includes(f.paydayId)));
                    });
                  }}
                >
                  It went through
                </Button>
              )}
            </div>
          )}
          {unknown.filter(hashUnknown).map((it) => (
            <div key={`nohash-${it.wallet}`} className="flex w-full flex-wrap items-center justify-between gap-2 text-xs text-muted">
              <span>Your wallet was asked to pay {it.name || shortAddr(it.wallet)} but returned no transaction. Check your wallet&apos;s activity, then say what happened:</span>
              <span className="flex gap-2">
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => markNotPaid(it.wallet, it.name || shortAddr(it.wallet), "", it.attempt)}>
                  Mark as not paid
                </Button>
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => markPaidAnyway(it.wallet, it.name || shortAddr(it.wallet), it.attempt)}>
                  It went through
                </Button>
              </span>
            </div>
          ))}
          {unknown
            .filter((it) => !hashUnknown(it) && notFound[(it.txs[it.txs.length - 1] ?? "").toLowerCase()])
            .map((it) => (
              <div key={it.wallet} className="flex w-full flex-wrap items-center justify-between gap-2 text-xs text-muted">
                <span>The chain does not know the payment to {it.name || shortAddr(it.wallet)}. If your wallet shows it cancelled or failed:</span>
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => markNotPaid(it.wallet, it.name || shortAddr(it.wallet), it.txs[it.txs.length - 1] ?? "", it.attempt)}>
                  Mark as not paid
                </Button>
              </div>
            ))}
        </div>
      )}

      {remaining.length > 0 && (
        <div className="mt-3 rounded-2xl border border-line bg-popover px-4 py-1.5">
          <Row label={`Normal pay · ${normalList.length}`} tip="Paid only from your treasury.">
            {fmtUsdc(normalTotal)} USDC
          </Row>
          <Row label="Treasury">
            <span className={treasuryShort > 0n ? "text-danger" : ""}>{fmtUsdc(treasury)} USDC</span>
          </Row>
          {privateList.length > 0 && (
            <>
              <Row label={`Private salaries · ${privateList.length}`} tip="Paid only from your private balance. Only each person can read their amount; wallet addresses still show.">
                {fmtUsdc(privateTotal)} USDC
              </Row>
              <Row
                label="Stackday fee (0.1%)"
                tip="Paid by the business on top of salaries; employees receive their full pay. One encrypted transfer after the salaries, so the amount stays private. Rounded up to the cent. Collected by this app: paying through Fairblock directly would avoid it. Includes any fee left unpaid by an earlier payday."
              >
                {fmtUsdc(feeProjected)} USDC
              </Row>
              <Row label="Total from your private balance">{fmtUsdc(privateTotal + feeProjected)} USDC</Row>
              {feeRoundedUp && (
                <p className="pb-1.5 text-xs text-muted">The fee is rounded up to a whole cent because Fairblock moves whole cents, so a small private payday pays a little more than 0.1%.</p>
              )}
              <Row label="Private balance">
                {privateSpendable === undefined ? (
                  <span className="text-muted">Hidden</span>
                ) : (
                  <span className={privateShort && privateShort > 0n ? "text-danger" : ""}>{fmtUsdc(privateSpendable)} USDC</span>
                )}
              </Row>
            </>
          )}
        </div>
      )}

      {(treasuryShort > 0n || privateShort !== 0n) && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-popover px-4 py-3">
          <div className="max-w-md space-y-1 text-xs text-muted">
            {treasuryShort > 0n && <p>Your treasury is ${fmtUsdc(treasuryShort)} short for normal pay.</p>}
            {privateShort === undefined && <p>Unlock your private balance to check it covers private pay.</p>}
            {privateShort !== undefined && privateShort > 0n && <p>Your private balance is ${fmtUsdc(privateShort)} short for private pay.</p>}
          </div>
          <div className="flex flex-wrap gap-2">
            {treasuryShort > 0n && (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => onFundTreasury(treasuryShort)}>
                Add ${fmtUsdc(treasuryShort)} to treasury
              </Button>
            )}
            {privateShort === undefined && (
              <Button size="sm" variant="secondary" disabled={busy} onClick={pp.reveal}>
                Unlock private balance
              </Button>
            )}
            {privateShort !== undefined && privateShort > 0n && (
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => pp.deposit(privateShort)}>
                Deposit ${fmtUsdc(privateShort)} privately
              </Button>
            )}
          </div>
        </div>
      )}
      {privateList.length > 0 && <p className="mt-2 px-1 text-xs text-muted">Private pay hides amounts only. Wallet addresses still show.</p>}
      {unevenCents && <p className="mt-2 px-1 text-xs text-muted">Private amounts are rounded down to whole cents.</p>}

      {remaining.length === 0 && unknown.length === 0 && feeOwedNow > 0n && !feeUnknown(payday) && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-line bg-popover px-4 py-3">
          <p className="max-w-md text-xs text-muted">
            Stackday&apos;s 0.1% private payroll fee of {fmtUsdc(feeOwedNow)} USDC is not paid yet. It is one encrypted transfer from your private balance. Employees already have their full pay.
          </p>
          <Button size="sm" variant="secondary" disabled={busy} onClick={payFeeNow}>
            Pay the fee
          </Button>
        </div>
      )}
      {!complete && (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button size="lg" disabled={busy || !canPay} onClick={payAll}>
            {paidCount > 0 ? `Pay the remaining ${toPay}` : `Pay all ${toPay}`} · ${fmtUsdc(normalTotal + privateTotal + (privateList.length > 0 ? feeProjected : 0n))}
          </Button>
          <span className="inline-flex items-center gap-1 text-xs text-muted">
            About {signatures} {signatures === 1 ? "signature" : "signatures"}
            {privateList.length > 0 && <InfoTip label="Signatures">Fairblock sends one private payment at a time, each signed, then one more for Stackday&apos;s fee.</InfoTip>}
          </span>
        </div>
      )}
      {payError && <p className="mt-3 px-1 text-[13px] text-danger">{payError}</p>}
      {blockedReasons.length > 0 && <p className="mt-2 px-1 text-xs text-warn">Pay all waits: nobody with private pay on is ever paid the normal way unless you untick Private for them.</p>}

      {progress && (
        <p className="mt-3 flex items-center gap-2 text-[13px] text-muted">
          <Spinner /> {progress.note}…{privateList.length > 0 ? " private steps wait for Fairblock (about a minute each). Keep this page open." : ""}
        </p>
      )}
      {pp.busy && !progress && (
        <p className="mt-3 flex items-center gap-2 text-[13px] text-muted">
          <Spinner /> {pp.busy}… check your wallet.
        </p>
      )}
      {pp.done && !pp.busy && <p className="mt-3 text-[13px] text-grow">{pp.done}</p>}
      {pp.error && !pp.busy && <p className="mt-3 text-[13px] text-danger">{pp.error}</p>}
    </div>
  );
}

const BASESCAN_TX = "https://sepolia.basescan.org/tx/";

/**
 * Employer: one entry per payday, each opening to show every payment, whether it was private or
 * normal, and its transaction. Kept in this browser (private amounts are encrypted on chain, so this
 * is the readable copy); paydays run by the trigger bot are not listed here.
 */
export function PaydayLog({ address }: { address: string | undefined }) {
  const records = usePrivateRecords(address).filter((r) => r.kind === "paid");
  if (!address) return null;
  const groups = new Map<number, PrivateRecord[]>();
  for (const r of records) {
    const key = r.payday ?? r.at;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const paydays = [...groups.entries()].sort((a, b) => b[0] - a[0]);
  function exportCsv() {
    const blob = new Blob([recordsCsv(records)], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `stackday-payday-log-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }
  return (
    <Card
      title="Payday log"
      tip="Paydays you pay from this browser, private and normal, with each transaction. Paydays the bot pays are not listed."
      action={
        records.length > 0 ? (
          <Button size="sm" variant="secondary" onClick={exportCsv}>
            Export CSV
          </Button>
        ) : undefined
      }
    >
      {paydays.length === 0 ? (
        <p className="text-[13px] text-muted">No paydays paid from this browser yet.</p>
      ) : (
        <div className="divide-y divide-line-soft">
          {paydays.map(([day, list]) => {
            const total = list.reduce((a, r) => a + Number(r.amount), 0);
            const priv = list.filter((r) => r.private).length;
            return (
              <details key={day} className="group py-3 first:pt-0">
                <summary className="flex min-h-11 cursor-pointer list-none flex-wrap items-center justify-between gap-2 sm:min-h-9">
                  <span className="text-[13px] font-medium">
                    {new Date(day).toLocaleString()}
                    <span className="ml-2 font-normal text-muted">
                      {list.length} {list.length === 1 ? "payment" : "payments"}
                      {priv > 0 ? ` · ${priv} private` : ""}
                      {list.length - priv > 0 ? ` · ${list.length - priv} normal` : ""}
                    </span>
                  </span>
                  <span className="flex items-center gap-2 text-[13px] tabular-nums">
                    {total.toFixed(2)} USDC
                    <span className="text-muted transition-transform group-open:rotate-180" aria-hidden>
                      ▾
                    </span>
                  </span>
                </summary>
                <div className="mt-2 space-y-2 rounded-xl border border-line bg-popover p-3">
                  {list.map((r, i) => (
                    <div key={i} className="flex flex-wrap items-center justify-between gap-2 text-[13px]">
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-medium">{r.name || shortAddr(r.who ?? "")}</span>
                        <Badge tone={r.private ? "grow" : "neutral"}>{r.private ? "Private" : "Normal"}</Badge>
                        {r.status && r.status !== "confirmed" && <Badge tone={r.status === "failed" ? "danger" : "warn"}>{r.status === "failed" ? "Failed" : "Sent, not confirmed"}</Badge>}
                      </span>
                      <span className="flex items-center gap-3">
                        <span className="tabular-nums">{r.amount} USDC</span>
                        {r.tx ? (
                          <a className="font-mono text-xs text-brand-ink underline-offset-4 hover:underline" href={BASESCAN_TX + r.tx} target="_blank" rel="noreferrer">
                            {r.tx.slice(0, 10)}…
                          </a>
                        ) : (
                          <span className="text-xs text-muted">no hash</span>
                        )}
                      </span>
                    </div>
                  ))}
                  {priv > 0 && <p className="pt-1 text-xs text-muted">Private amounts are encrypted on chain: the transaction shows who was paid, not how much.</p>}
                </div>
              </details>
            );
          })}
        </div>
      )}
    </Card>
  );
}
