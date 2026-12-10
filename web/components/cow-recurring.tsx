"use client";

import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { erc20Abi } from "viem";
import { useAccount, usePublicClient } from "wagmi";
import { useViewer } from "@/components/providers";
import { AssetIcon, Badge, Button, Card, Empty, Field, FillAmount, Notice, Select, TxStatus } from "@/components/ui";
import { assetByToken, type Asset } from "@/lib/contracts";
import { fmtAsset, fmtPrice, fmtUsdc, parseUsdc, shortAddr } from "@/lib/format";
import { NETWORK, sendBlocked } from "@/lib/network";
import { slotLabel, SLOT_DAYS } from "@/lib/slots";
import { useTx, type Call } from "@/lib/useTx";
import { COW, composableCowAbi, shedFactoryAbi, type Address, type Hex } from "@/lib/cow/constants";
import { approvePollerCall, cancelShedCalls, randomSalt, shedTx, stopAllCall } from "@/lib/cow/encode";
import { COW_FREQUENCIES, COW_SLOT_TIME, DEFAULT_HEADROOM_BPS, MIN_RECURRING_USDC, buildPlan, durationOptions } from "@/lib/cow/plan";
import { prepareTwap } from "@/lib/cow/prepare";
import { fetchParts, fetchPlans, uploadAndConfirmAppData } from "@/lib/cow/client";
import { openPart, ownPlans, planView, type CowPlan } from "@/lib/cow/orders";
import {
  allowanceForNewPlan,
  cowPlanFields,
  endPlansShedCalls,
  isPlanPart,
  liveForAllowance,
  mergeCandidates,
  stopAllMessage,
  stopTargets,
  sweepCall,
  twapFields,
  type AllowancePlan,
  type Candidate,
  type PartOrderFields,
  type StopTarget,
} from "@/lib/cow/manage";
import { conditionalOrderCreatedEvent, shedPlanHistory, type ShedScan } from "@/lib/cow/scan";
import { accountKind, canUseCowRecurring, hasCode } from "@/lib/cow/wallet";

/**
 * Recurring buys on Base mainnet as CoW Protocol TWAP orders, placed from the person's own wallet. CoW Protocol's
 * watch tower places each buy; the USDC stays in the wallet until each buy window opens (the poller then pulls exactly
 * one buy into the person's own CoW Shed) and the stock goes straight into the person's vault. pollFunds is
 * permissionless, so a buy that does not fill can leave its USDC in the shed: the card shows it and moves it back.
 * Stackday runs nothing and holds nothing.
 * Logic: lib/cow. Testnet keeps the SipRouter flow; this card says so and does nothing there.
 */

const USDC = COW.usdc;
const HEADROOM_OPTIONS = [
  { value: "1000", label: "10% above today" },
  { value: String(DEFAULT_HEADROOM_BPS), label: "15% above today (suggested)" },
  { value: "2500", label: "25% above today" },
];

const nyTime = (s: number) =>
  `${new Date(s * 1000).toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} New York`;

/** Seconds now, read when a button is pressed (outside render). */
const unixNow = () => Math.floor(Date.now() / 1000);

const freqLabel = (t: number) => COW_FREQUENCIES.find((f) => f.days * 86400 === t)?.label ?? `Every ${Math.round(t / 86400)} days`;

type Client = NonNullable<ReturnType<typeof usePublicClient>>;

/** Hashes (lower case) that ComposableCoW still holds for this shed (singleOrders(shed, hash) is true). */
async function liveHashes(pc: Client, shed: Address, shedDeployed: boolean, hashes: Hex[]): Promise<Set<string>> {
  if (!shedDeployed || hashes.length === 0) return new Set();
  const flags = await Promise.all(hashes.map((h) => pc.readContract({ address: COW.composableCow, abi: composableCowAbi, functionName: "singleOrders", args: [shed, h] })));
  return new Set(hashes.filter((_, i) => flags[i]).map((h) => h.toLowerCase()));
}

/**
 * The shed's plans from ComposableCoW's own logs (lib/cow/scan.ts). `createdAt` (the shed's creation block, found on
 * the first read) is passed back in to skip the search next time.
 */
async function readHistory(pc: Client, shed: Address, shedDeployed: boolean, createdAt?: bigint): Promise<ShedScan & { createdAt?: bigint }> {
  const latest = await pc.getBlockNumber();
  return shedPlanHistory({
    shed,
    shedDeployed,
    latest,
    createdAt,
    hasCodeAt: async (blockNumber) => hasCode(await pc.getCode({ address: shed, blockNumber })),
    getLogs: (fromBlock, toBlock) => pc.getLogs({ address: COW.composableCow, event: conditionalOrderCreatedEvent, args: { owner: shed }, fromBlock, toBlock }),
  });
}

/** Every plan to check on-chain: the chain's own logs first, then CoW's list, then this session's. */
const candidatesFrom = (history: ShedScan | undefined, plans: CowPlan[], recent: { hash: Hex; fields: PartOrderFields }[]): Candidate[] =>
  mergeCandidates(
    (history?.plans ?? []).map((c) => ({ hash: c.hash, fields: c.fields })),
    plans.map((p) => ({ hash: p.hash, plan: p })),
    recent.map((r) => ({ hash: r.hash, fields: r.fields })),
  );

/** The approval sentence for a new plan, true for each way the allowance is set (lib/cow/manage.ts). */
function approvalText(a: AllowancePlan, total: bigint): string {
  if (a.mode === "exact") return `You approve CoW Protocol for exactly $${fmtUsdc(total)}, this plan's total.`;
  if (a.mode === "with_others")
    return `Your other ${a.others === 1 ? "running CoW plan still needs" : `${a.others} running CoW plans still need`} $${fmtUsdc(a.othersNeed)} and all plans share one approval, so it is set to $${fmtUsdc(a.amount)}: theirs plus this plan's $${fmtUsdc(total)}.`;
  return `Your full list of CoW plans could not be checked (plans older than about 6 weeks may not be found), so to be safe this adds this plan's $${fmtUsdc(total)} to the $${fmtUsdc(a.current)} already approved ($${fmtUsdc(a.amount)} in total).`;
}

export function CowRecurring({ asset, vault, account, referencePrice }: { asset: Asset; vault: Address | undefined; account: Address | undefined; referencePrice?: bigint }) {
  const viewer = useViewer();
  const pc = usePublicClient();
  const { chainId } = useAccount();
  const tx = useTx();
  const [perBuy, setPerBuy] = useState("");
  const [interval, setIntervalDays] = useState("7");
  const [weeks, setWeeks] = useState("12");
  const [day, setDay] = useState("1");
  const [headroom, setHeadroom] = useState(String(DEFAULT_HEADROOM_BPS));
  const [prep, setPrep] = useState<{ busy: boolean; error?: string }>({ busy: false });
  const [note, setNote] = useState<string | undefined>(undefined);
  const [now, setNow] = useState(0);
  // Plans set up in this session: CoW's list shows a new plan only after a while.
  const [recent, setRecent] = useState<{ hash: Hex; label: string; fields: PartOrderFields }[]>([]);

  useEffect(() => {
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    tick();
    const id = setInterval(tick, 30_000);
    return () => clearInterval(id);
  }, []);

  // Only lengths that give 2 or more buys are offered for the chosen frequency.
  const lengths = durationOptions(Number(interval));
  const weeksValue: string = lengths.some((d) => d.value === weeks) ? weeks : lengths[0].value;

  const onMainnet = NETWORK.isMainnet;

  // What kind of wallet, whether the vault exists, the shed and the allowances. Read again after each transaction.
  const chain = useQuery({
    queryKey: ["cow-recurring", account, vault],
    enabled: onMainnet && !!pc && !!account,
    queryFn: async () => {
      const [code, vaultCode, shed] = await Promise.all([
        pc!.getCode({ address: account! }),
        vault ? pc!.getCode({ address: vault }) : Promise.resolve(undefined),
        pc!.readContract({ address: COW.shedFactory, abi: shedFactoryAbi, functionName: "proxyOf", args: [account!] }),
      ]);
      const [shedCode, pollerAllowance, relayerAllowance, walletUsdc, shedUsdc] = await Promise.all([
        pc!.getCode({ address: shed }),
        pc!.readContract({ address: USDC, abi: erc20Abi, functionName: "allowance", args: [account!, COW.poller] }),
        pc!.readContract({ address: USDC, abi: erc20Abi, functionName: "allowance", args: [shed, COW.vaultRelayer] }),
        pc!.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [account!] }),
        // USDC waiting in the person's CoW account (pulled for a buy that has not filled, or not yet).
        pc!.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [shed] }),
      ]);
      return { kind: accountKind(code, account!), vaultReady: hasCode(vaultCode), shed, shedDeployed: hasCode(shedCode), pollerAllowance, relayerAllowance, walletUsdc, shedUsdc };
    },
  });

  const plansQuery = useQuery({
    queryKey: ["cow-plans", account],
    enabled: onMainnet && !!account,
    queryFn: () => fetchPlans(account!),
    refetchInterval: 60_000,
  });
  const plans = useMemo(
    // Only USDC plans through this wallet's own shed (a TWAP made elsewhere on CoW Swap is not listed here).
    () => (account && plansQuery.data ? ownPlans(plansQuery.data, account, chain.data?.shed).filter((p) => p.sellToken.toLowerCase() === USDC.toLowerCase()) : []),
    [account, plansQuery.data, chain.data?.shed],
  );
  // The shed's plans from the chain itself, so Stop all and the approval count do not depend on CoW's list.
  const history = useQuery({
    queryKey: ["cow-shed-plans", chain.data?.shed, chain.data?.shedDeployed],
    enabled: onMainnet && !!pc && !!chain.data,
    queryFn: () => readHistory(pc!, chain.data!.shed, chain.data!.shedDeployed),
    staleTime: 60_000,
  });
  const historyComplete = history.data?.complete === true;
  const candidates = useMemo(() => candidatesFrom(history.data, plans, recent), [history.data, plans, recent]);
  // Which plans are really still in ComposableCoW for this shed (singleOrders decides; no list is trusted for that).
  const onChain = useQuery({
    queryKey: ["cow-live", chain.data?.shed, candidates.map((c) => c.hash).join(",")],
    enabled: onMainnet && !!pc && !!chain.data,
    queryFn: () => liveHashes(pc!, chain.data!.shed, chain.data!.shedDeployed, candidates.map((c) => c.hash)),
  });
  const liveSet = onChain.data;
  const livePlans = plans.filter((p) => !!liveSet?.has(p.hash.toLowerCase()));
  // Live on-chain but not (yet) in CoW's list: made on another device, or CoW's list lags.
  const unlisted = candidates.filter((c) => !c.plan && !!liveSet?.has(c.hash.toLowerCase()));
  const pending = recent.filter((r) => !candidates.some((c) => c.plan && c.hash.toLowerCase() === r.hash.toLowerCase()) && !liveSet?.has(r.hash.toLowerCase()));
  const liveOthers = liveSet && historyComplete ? liveForAllowance(candidates, liveSet, now) : undefined;
  const paused = NETWORK.pilot?.paused === true;

  const amount = parseUsdc(perBuy);
  const draft =
    account && vault && referencePrice && amount > 0n && now > 0
      ? buildPlan({
          sellToken: USDC,
          buyToken: asset.token,
          tokenDecimals: asset.decimals,
          receiver: vault,
          perBuy: amount,
          intervalDays: Number(interval),
          weeks: Number(weeksValue),
          day: Number(day),
          nowSec: now,
          referencePrice,
          headroomBps: Number(headroom),
        })
      : undefined;
  const plan = draft?.ok ? draft.plan : undefined;
  const draftAllowance = plan && chain.data ? allowanceForNewPlan({ newTotal: plan.total, current: chain.data.pollerAllowance, others: liveOthers, nowSec: now }) : undefined;
  const busy = prep.busy || tx.state.busy;

  async function start() {
    if (!pc || !account || !vault || !referencePrice) return;
    tx.reset();
    setPrep({ busy: true });
    try {
      // Refuse before anything is uploaded when no transaction could be sent (no deployment, wrong network, paused).
      const refusal = sendBlocked(chainId) ?? (NETWORK.pilot?.paused ? "New recurring buys are paused on this pilot. Cancel and Stop all still work." : null);
      if (refusal) throw new Error(refusal);
      // Fresh reads at the moment of signing, not the cached ones.
      const kind = accountKind(await pc.getCode({ address: account }), account);
      if (!canUseCowRecurring(kind)) throw new Error("Recurring buys need a standard wallet for now.");
      if (!hasCode(await pc.getCode({ address: vault }))) throw new Error("Create your vault first. Buys go straight into it.");
      const r = buildPlan({
        sellToken: USDC,
        buyToken: asset.token,
        tokenDecimals: asset.decimals,
        receiver: vault,
        perBuy: amount,
        intervalDays: Number(interval),
        weeks: Number(weeksValue),
        day: Number(day),
        nowSec: unixNow(),
        referencePrice,
        headroomBps: Number(headroom),
      });
      if (!r.ok) throw new Error(r.error);
      const shed = await pc.readContract({ address: COW.shedFactory, abi: shedFactoryAbi, functionName: "proxyOf", args: [account] });
      const shedDeployed = hasCode(await pc.getCode({ address: shed }));
      const [relayerAllowance, current, h] = await Promise.all([
        pc.readContract({ address: USDC, abi: erc20Abi, functionName: "allowance", args: [shed, COW.vaultRelayer] }),
        pc.readContract({ address: USDC, abi: erc20Abi, functionName: "allowance", args: [account, COW.poller] }),
        readHistory(pc, shed, shedDeployed, history.data?.createdAt),
      ]);
      const fresh = candidatesFrom(h, plans, recent);
      const live = await liveHashes(pc, shed, shedDeployed, fresh.map((c) => c.hash));
      const prepared = prepareTwap({ account, shed, plan: r.plan, salt: randomSalt(), shedNeedsRelayerApproval: relayerAllowance < r.plan.partSellAmount });
      // The order details must be stored at CoW before the order exists, or solvers cannot run the pre-hook.
      // A failed or unconfirmed upload throws here, and no transaction is sent.
      await uploadAndConfirmAppData(prepared.appData.fullAppData, prepared.appData.hash);
      // All CoW plans of the wallet share one poller allowance. It is set to what the plans still in ComposableCoW
      // (found in the chain's logs, checked just now) need plus this plan's total. If the full history could not be
      // read, the total is added to what is approved instead, so an unseen plan is not starved.
      const t = unixNow();
      const others = h.complete ? liveForAllowance(fresh, live, t) : undefined;
      const allowance = allowanceForNewPlan({ newTotal: r.plan.total, current, others, nowSec: t }).amount;
      const calls: Call[] = [];
      if (allowance !== current) {
        calls.push(approvePollerCall(USDC, allowance, `Allow CoW Protocol to take up to $${fmtUsdc(allowance)} USDC, one buy at a time`));
      }
      calls.push(shedTx(shed, shedDeployed, prepared.shedCalls, "Set up the recurring buy with CoW Protocol"));
      setPrep({ busy: false });
      const done = await tx.run(calls, `Recurring buy set. CoW Protocol places ${r.plan.n} buys, the first on ${nyTime(Number(r.plan.t0))}.`);
      if (done) {
        setRecent((x) => [
          ...x,
          { hash: prepared.orderHash, label: `${fmtUsdc(r.plan.partSellAmount)} USDC into ${asset.name} · ${freqLabel(Number(r.plan.t))}`, fields: twapFields(prepared.twap) },
        ]);
        setPerBuy("");
        chain.refetch();
        plansQuery.refetch();
      }
    } catch (e) {
      setPrep({ busy: false, error: e instanceof Error ? e.message : "Something went wrong. Nothing was sent." });
    }
  }

  /** Fresh reads for Cancel, Stop all and Move back: the shed, whether it exists, its USDC and the poller allowance. */
  async function freshShed() {
    const shed = await pc!.readContract({ address: COW.shedFactory, abi: shedFactoryAbi, functionName: "proxyOf", args: [account!] });
    const [code, shedUsdc, allowance] = await Promise.all([
      pc!.getCode({ address: shed }),
      pc!.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [shed] }),
      pc!.readContract({ address: USDC, abi: erc20Abi, functionName: "allowance", args: [account!, COW.poller] }),
    ]);
    return { shed, deployed: hasCode(code), shedUsdc, allowance };
  }

  /** The open part of a plan from CoW's list, only if it really is this plan's order, owned by this shed. */
  async function checkedOpenPart(c: Candidate, shed: Address): Promise<Hex | undefined> {
    if (!c.plan || !c.fields) return undefined;
    const parts = await fetchParts(c.plan.eventId).catch(() => []);
    const uid = openPart(parts, unixNow())?.orderUid;
    return uid && isPlanPart(uid, c.fields, shed) ? uid : undefined;
  }

  function refetchAll() {
    chain.refetch();
    plansQuery.refetch();
    history.refetch();
    onChain.refetch();
  }

  /** After Cancel or Stop all: say what really happened to the USDC that was waiting in the shed. */
  async function sweepNote(shed: Address, asked: bigint) {
    if (asked === 0n || !pc) return;
    const left = await pc.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [shed] }).catch(() => undefined);
    if (left === undefined) return;
    setNote(
      left === 0n
        ? `${fmtUsdc(asked)} USDC from your CoW account is back in your wallet (or was used by a buy that filled just before).`
        : `${fmtUsdc(left)} USDC is still waiting in your CoW account (its balance changed while signing). Use "Move back to my wallet".`,
    );
  }

  async function cancel(c: Candidate) {
    if (!pc || !account) return;
    tx.reset();
    setNote(undefined);
    setPrep({ busy: true });
    try {
      const s = await freshShed();
      // No list is trusted on its own: the plan must still be in ComposableCoW for this shed.
      if (!s.deployed || !(await liveHashes(pc, s.shed, true, [c.hash])).has(c.hash.toLowerCase())) {
        throw new Error("This plan is no longer active, so there is nothing to cancel. The list updates in a minute.");
      }
      // If a buy is open in CoW's order book right now, cancel it too (only when its id checks out; best effort).
      // Removing the plan stops every later buy, and the poller can no longer pull USDC for it.
      const uid = await checkedOpenPart(c, s.shed);
      // The shed's balance right before signing; the move back is best effort, so a fill in between cannot stop the cancel.
      const waiting = await pc.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [s.shed] });
      const calls = cancelShedCalls(c.hash, uid, waiting > 0n ? { token: USDC, to: account, amount: waiting } : undefined);
      setPrep({ busy: false });
      const ok = await tx.run([shedTx(s.shed, true, calls, "Cancel the recurring buy")], "Recurring buy cancelled. No more USDC will be taken for it.");
      if (ok) {
        if ((await liveHashes(pc, s.shed, true, [c.hash])).has(c.hash.toLowerCase())) setPrep({ busy: false, error: "The plan still shows as active on-chain. Please try Cancel again." });
        await sweepNote(s.shed, waiting);
        refetchAll();
      }
    } catch (e) {
      setPrep({ busy: false, error: e instanceof Error ? e.message : "Something went wrong. Nothing was sent." });
    }
  }

  /**
   * Stop all: in one go, end every plan ComposableCoW still holds for the shed (found in the chain's own logs, plus
   * CoW's list and this session), cancel their open buys, move any USDC waiting in the CoW account back, and set CoW
   * Protocol's allowance to zero. Setting the allowance to zero alone would only pause the plans.
   */
  async function stopAll() {
    if (!pc || !account) return;
    tx.reset();
    setNote(undefined);
    setPrep({ busy: true });
    try {
      const s = await freshShed();
      const h = await readHistory(pc, s.shed, s.deployed, history.data?.createdAt);
      const all = candidatesFrom(h, plans, recent);
      const live = await liveHashes(pc, s.shed, s.deployed, all.map((c) => c.hash));
      const targets: StopTarget[] = [];
      for (const c of stopTargets(all, live)) targets.push({ hash: c.hash, openPartUid: await checkedOpenPart(c, s.shed) });
      const waiting = await pc.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [s.shed] });
      const sweep = waiting > 0n ? { token: USDC, to: account, amount: waiting } : undefined;
      const calls: Call[] = [];
      if (targets.length > 0) calls.push(shedTx(s.shed, true, endPlansShedCalls({ targets, sweep }), `End ${targets.length} CoW ${targets.length === 1 ? "plan" : "plans"}`));
      else if (sweep) calls.push(shedTx(s.shed, s.deployed, [sweepCall(sweep.token, sweep.to, sweep.amount)], "Move USDC back to your wallet"));
      if (s.allowance > 0n) calls.push(stopAllCall(USDC));
      // What moved back is read after the receipt (sweepNote), so the message does not claim it in advance.
      const message = stopAllMessage({ removed: targets.length, sweptUsdc: null, allowanceCleared: s.allowance > 0n, listUnknown: !h.complete });
      setPrep({ busy: false });
      if (calls.length === 0) {
        setPrep({ busy: false, error: message });
        return;
      }
      const ok = await tx.run(calls, message);
      if (ok) {
        await sweepNote(s.shed, waiting);
        refetchAll();
      }
    } catch (e) {
      setPrep({ busy: false, error: e instanceof Error ? e.message : "Something went wrong. Nothing was sent." });
    }
  }

  /** The shed sends the USDC waiting in it back to the wallet (the person's own shed obeys only them). */
  async function moveBack() {
    if (!pc || !account) return;
    tx.reset();
    setNote(undefined);
    setPrep({ busy: true });
    try {
      const s = await freshShed();
      if (s.shedUsdc === 0n) throw new Error("There is no USDC waiting in your CoW account.");
      setPrep({ busy: false });
      // Read right before signing. If a buy fills first, the wallet shows "transfer amount exceeds balance": press again.
      const ok = await tx.run([shedTx(s.shed, s.deployed, [sweepCall(USDC, account, s.shedUsdc)], "Move USDC back to your wallet")], `${fmtUsdc(s.shedUsdc)} USDC moved back to your wallet.`);
      if (ok) chain.refetch();
    } catch (e) {
      const m = e instanceof Error ? e.message : "";
      setPrep({ busy: false, error: /exceeds balance/i.test(m) ? "Your CoW account's balance changed (a buy may have just filled). Press Move back again." : m || "Something went wrong. Nothing was sent." });
    }
  }

  if (!onMainnet) {
    return (
      <Card title="Recurring buy with CoW Protocol">
        <Notice>This runs on Base mainnet only. On the test network, use the recurring buy above.</Notice>
      </Card>
    );
  }

  const blocked = chain.data && !canUseCowRecurring(chain.data.kind);
  const noVault = !vault || (chain.data && !chain.data.vaultReady);
  const tooSmall = amount > 0n && amount < MIN_RECURRING_USDC;
  const notEnough = plan && chain.data && chain.data.walletUsdc < plan.partSellAmount;

  return (
    <Card title="Recurring buy with CoW Protocol" badge={<Badge tone="brand">Base</Badge>}>
      <p className="text-[13px] text-muted">
        CoW Protocol places each buy for you, and the {asset.name} goes straight into your vault. Your USDC stays in your wallet until each buy window opens. If a buy does not fill, its USDC can wait in your CoW account, and you can move it back to your wallet here.
      </p>

      {!account ? (
        <div className="mt-4">
          <Notice>Connect a wallet to set up a recurring buy.</Notice>
        </div>
      ) : blocked ? (
        <div className="mt-4">
          <Notice tone="warn">Recurring buys need a standard wallet for now.</Notice>
        </div>
      ) : (
        <>
          {noVault && (
            <div className="mt-4">
              <Notice tone="warn">Create your vault first. Buys go straight into it.</Notice>
            </div>
          )}
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <Field
              label="Each time"
              inputMode="decimal"
              placeholder="0.00"
              suffix="USDC"
              value={perBuy}
              onChange={(e) => setPerBuy(e.target.value)}
              hint={
                <>
                  Quick:{" "}
                  {["5", "10", "25", "50"].map((v, i) => (
                    <span key={v}>
                      {i > 0 && " · "}
                      <FillAmount onFill={() => setPerBuy(v)}>${v}</FillAmount>
                    </span>
                  ))}
                </>
              }
            />
            <Select label="How often" value={interval} onChange={setIntervalDays} options={COW_FREQUENCIES.map((f) => ({ value: f.value, label: f.label }))} />
            <Select label="How long" value={weeksValue} onChange={setWeeks} options={lengths.map((d) => ({ value: d.value, label: d.label }))} />
            <Select label="Day (11:00 am New York)" value={day} onChange={setDay} options={SLOT_DAYS.map((d) => ({ value: String(d.value), label: d.label }))} />
            <Select label="Skip a buy if the price is more than" value={headroom} onChange={setHeadroom} options={HEADROOM_OPTIONS} />
          </div>

          {tooSmall && <p className="mt-2 text-xs text-danger">Each buy needs at least $5.</p>}
          {!referencePrice && <p className="mt-2 text-xs text-danger">Today&apos;s price is not available, so a price limit cannot be set yet.</p>}
          {draft && !draft.ok && !tooSmall && <p className="mt-2 text-xs text-danger">{draft.error}</p>}
          {plan && (
            <div className="mt-3 space-y-1.5 text-xs text-muted">
              <p>
                {plan.n.toString()} buys of ${fmtUsdc(plan.partSellAmount)}, ${fmtUsdc(plan.total)} in total, {freqLabel(Number(plan.t)).toLowerCase()} on{" "}
                {slotLabel(Number(day), COW_SLOT_TIME)} New York time. First buy {nyTime(Number(plan.t0))}, last buy {nyTime(plan.lastBuyAt)}.
              </p>
              <p className="font-medium text-ink">
                If the price stays above ${fmtPrice(plan.cap)} for the whole 4-hour window of a buy, that buy is skipped. Its USDC may then wait in your CoW account until you move it back.
              </p>
              <p>Each buy gets at least {fmtAsset(plan.minPartLimit, asset.decimals)} {asset.symbol}. A skipped buy does not delay the next one, which runs on time.</p>
              <p>
                {draftAllowance ? approvalText(draftAllowance, plan.total) : ""} CoW Protocol takes it one buy at a time. No Stackday fee. CoW Protocol&apos;s network cost is part of each buy&apos;s price.
              </p>
            </div>
          )}
          {notEnough && <p className="mt-2 text-xs text-warn">Your wallet has less than one buy. Keep at least ${fmtUsdc(plan!.partSellAmount)} USDC in it before each buy.</p>}

          {paused && <p className="mt-2 text-xs text-warn">New recurring buys are paused on this pilot. Cancel and Stop all still work.</p>}
          <Button className="mt-3 w-full" disabled={!viewer.canAct || !plan || !!noVault || busy || !chain.data || paused} onClick={start}>
            {prep.busy ? "Preparing" : "Start recurring buy"}
          </Button>
          {prep.error && <p className="mt-2 break-words rounded-xl bg-danger-soft px-3.5 py-2.5 text-[13px] text-danger" role="alert">{prep.error}</p>}
          <TxStatus state={tx.state} />
          {note && <p className="mt-2 text-xs text-muted">{note}</p>}
        </>
      )}

      {account && (
        <div className="mt-6">
          <h3 className="text-sm font-semibold">Your CoW recurring buys</h3>
          {plansQuery.isError && <p className="mt-2 text-xs text-danger">Could not load CoW&apos;s list of your buys right now. Plans found on-chain are still shown.</p>}
          {plansQuery.isLoading ? (
            <p className="mt-2 text-xs text-muted">Loading.</p>
          ) : plans.length === 0 && pending.length === 0 && unlisted.length === 0 ? (
            <div className="mt-2">
              <Empty>No CoW recurring buys yet.</Empty>
            </div>
          ) : (
            <div className="mt-2 divide-y divide-line-soft">
              {pending.map((r) => (
                <div key={r.hash} className="py-3 first:pt-0 last:pb-0">
                  <div className="text-[13px] font-medium tabular-nums">{r.label}</div>
                  <div className="text-xs text-muted">Set up just now. It shows here with its buys once CoW Protocol lists it.</div>
                </div>
              ))}
              {unlisted.map((c) => {
                const a = c.fields ? assetByToken(c.fields.buyToken) : undefined;
                return (
                  <div key={c.hash} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                    <div>
                      <div className="text-[13px] font-medium tabular-nums">
                        {c.fields ? `${fmtUsdc(c.fields.partSellAmount)} USDC into ${a?.name ?? shortAddr(c.fields.buyToken)} · ${freqLabel(c.fields.t)}` : shortAddr(c.hash)}
                      </div>
                      <div className="text-xs text-muted">Active on-chain. CoW Protocol&apos;s list does not show it yet.</div>
                    </div>
                    <Button size="sm" variant="danger" disabled={!viewer.canAct || busy || !chain.data?.shedDeployed} onClick={() => cancel(c)}>
                      Cancel
                    </Button>
                  </div>
                );
              })}
              {plans.map((p) => {
                const v = planView(p, now);
                const a = assetByToken(p.buyToken);
                const isLive = livePlans.includes(p);
                // CoW's list can lag a cancel: if ComposableCoW no longer holds the plan, it has ended.
                const label = liveSet && !isLive && v.label === "Running" ? "Ended" : v.label;
                return (
                  <div key={p.eventId} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                    <div className="flex items-center gap-3">
                      <AssetIcon asset={a} size={32} />
                      <div>
                        <div className="text-[13px] font-medium tabular-nums">
                          {fmtUsdc(BigInt(p.partSellAmount))} USDC into {a?.name ?? shortAddr(p.buyToken)} · {freqLabel(p.t)}
                        </div>
                        <div className="text-xs text-muted">
                          {v.buysDone} of {v.total} buys done ·{" "}
                          {label !== "Running" ? label : v.buyingNow ? "Buying now" : v.nextBuyAt ? `Next buy ${nyTime(v.nextBuyAt)}` : "Last buy running"}
                        </div>
                      </div>
                    </div>
                    {isLive && (
                      <Button size="sm" variant="danger" disabled={!viewer.canAct || busy || !chain.data?.shedDeployed} onClick={() => cancel({ hash: p.hash, plan: p, fields: cowPlanFields(p) })}>
                        Cancel
                      </Button>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {chain.data && chain.data.shedUsdc > 0n && (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line px-3.5 py-2.5">
              <p className="text-xs text-muted">
                ${fmtUsdc(chain.data.shedUsdc)} USDC is waiting in your CoW account for a buy. If that buy is running now, moving it back skips it.
              </p>
              <Button size="sm" variant="secondary" disabled={!viewer.canAct || busy} onClick={moveBack}>
                Move back to my wallet
              </Button>
            </div>
          )}
          {chain.data && (chain.data.pollerAllowance > 0n || chain.data.shedUsdc > 0n || livePlans.length > 0 || unlisted.length > 0 || pending.length > 0) && (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line px-3.5 py-2.5">
              <p className="text-xs text-muted">
                CoW Protocol may take up to ${fmtUsdc(chain.data.pollerAllowance)} USDC from your wallet, one buy at a time. Stopping ends every plan found, moves any waiting USDC back and sets this to zero.{historyComplete ? "" : " Plans older than about 6 weeks may not be found; with the approval at zero they cannot take more USDC, but a later approval would let them buy again into your vault."}
              </p>
              <Button size="sm" variant="secondary" disabled={!viewer.canAct || busy} onClick={stopAll}>
                Stop all CoW buys
              </Button>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
