"use client";

import { PriceChart } from "@/components/price-chart";
import { WalletButton } from "@/components/shell";
import { AssetSelect } from "@/components/asset-select";
import { OrdersSection } from "@/components/orders";
import { useEffect, useState } from "react";
import { useReadContracts } from "wagmi";
import { useViewer } from "@/components/providers";
import { AssetIcon, Badge, Button, Card, Empty, Field, FillAmount, InfoTip, LabelTip, LoadError, MockBadge, RealBadge, Notice, PageHeader, Segmented, Select, Stat, TxStatus, NotLoaded, Known, TextLink } from "@/components/ui";
import { factoryAbi, mockSwapAbi, routerAbi, vaultAbi } from "@/lib/abis";
import { MAX_BUY_SLIPPAGE_BPS, MIN_RECURRING_USDC, PLAN_SLIPPAGE_BPS, activePlans, buysFor as plannedBuys, cancelPlanCall, investCall, minOutAfterSlippage, routerApproveCall, setPlanCall } from "@/lib/actions";
import { useRouterApproval } from "@/lib/useRouterApproval";
import { ADDR, ASSETS, MAX_UINT, feeLabel } from "@/lib/contracts";
import { useFees } from "@/lib/useFees";
import { assetForUsdc, assetValue, fmtAsset, fmtPct, fmtPrice, fmtUsdc, intervalLabel, parseAmount, parseUsdc, until, usdcInput } from "@/lib/format";
import { formatUnits } from "viem";
import { buysLeft, isUnlimited, nextRouterAllowance, weeksLeft, type AllowanceChange } from "@/lib/planAllowance";
import { usePortfolio, type Position } from "@/lib/usePortfolio";
import { useTx, type Call } from "@/lib/useTx";
import { BRAND } from "@/lib/brand";
import { guideHref } from "@/lib/guide";
import { DEFAULT_SLOT, SLOT_DAYS, nextSlotFromNow, slotLabel } from "@/lib/slots";
import { FEATURES, NETWORK } from "@/lib/network";
import { TradeBox } from "@/components/trade-box";
import { NO_PUBLIC_CHART, tvSymbol } from "@/lib/charts";
import { CowRecurring } from "@/components/cow-recurring";
import { CowLimitSection } from "@/components/cow-limit";

// Mainnet: one-time buys go through an aggregator route the person picks, recurring buys are CoW Protocol orders.
// Testnet keeps the SipRouter buys and mocks (aggregators and CoW do not trade the test tokens).
const AGGREGATOR = FEATURES.aggregatorBuys;
const COW = FEATURES.cowRecurring;
/** Mainnet: idle USDC earns in a real Morpho vault (the deployment has a yield vault). */
const REAL_EARN = NETWORK.isMainnet && !!(NETWORK.deployment as { yieldVault?: string }).yieldVault;

function AssetPicker({ positions, value, onChange }: { positions: Position[]; value: string; onChange: (s: string) => void }) {
  return (
    <AssetSelect
      label="Asset"
      assets={positions.map((p) => p.asset)}
      value={value}
      onChange={onChange}
      detail={(a) => `$${fmtPrice(positions.find((p) => p.asset.symbol === a.symbol)?.price)}`}
    />
  );
}

export default function InvestPage() {
  const { sip: SIP_FEE_BPS, earn: EARN_FEE_BPS } = useFees();
  const viewer = useViewer();
  const p = usePortfolio(viewer.address);
  const tx = useTx();
  const me = viewer.address;
  const [symbol, setSymbol] = useState(ASSETS[0].symbol);
  const [amt, setAmt] = useState("");
  // Buy or sell once. Selling goes through the same aggregator routes, so it is only offered where those are on.
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [sellAmt, setSellAmt] = useState("");
  const [perBuy, setPerBuy] = useState("");
  const [interval, setIntervalDays] = useState("7");
  const [slotDay, setSlotDay] = useState(String(DEFAULT_SLOT.day));
  const [weeks, setWeeks] = useState("12");
  const [earnAmt, setEarnAmt] = useState("");
  const [now, setNow] = useState(0);
  // Which section's status line shows the last transaction, so a buy's result sits under that buy.
  const [txFor, setTxFor] = useState<"once" | "plan" | "list" | "earn">("once");

  useEffect(() => {
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    tick();
    const id = setInterval(tick, 10_000);
    return () => clearInterval(id);
  }, []);

  const pos = p.positions.find((x) => x.asset.symbol === symbol) ?? p.positions[0];
  const asset = pos.asset;
  const amount = parseUsdc(amt);
  const selling = AGGREGATOR && side === "sell";
  const sellAmount = parseAmount(sellAmt, asset.decimals);
  // Only what sits in the vault unlocked can be sold; locked holdings back a loan.
  const sellTooMuch = pos.known && sellAmount > pos.idle;
  const recurringAmount = parseUsdc(perBuy);
  const plans = p.positions.filter((x) => x.recurring);
  // A one-time buy is free; only recurring buys pay the SIP fee (SipRouter.sol).
  const min = (v: bigint) => (pos.price ? minOutAfterSlippage(assetForUsdc(v, pos.price, asset.decimals), MAX_BUY_SLIPPAGE_BPS) : 0n);

  // Manual buys work at any hour. Show the rate the exchange gives right now and flag high slippage.
  // On testnet the exchange is the mock; a mainnet quote source plugs in here later.
  const quotes = useReadContracts({
    contracts: [
      { address: ADDR.mockSwap, abi: mockSwapAbi, functionName: "quote", args: [asset.token, amount] },
      { address: ADDR.router, abi: routerAbi, functionName: "quoteAtOracle", args: [asset.token, amount] },
    ],
    query: { enabled: !!ADDR.mockSwap && amount > 0n },
  });
  const exchangeOut = amount > 0n ? (quotes.data?.[0]?.result as bigint | undefined) : undefined;
  const oracleOut = amount > 0n ? (quotes.data?.[1]?.result as bigint | undefined) : undefined;
  const slippageBps = exchangeOut !== undefined && oracleOut ? (oracleOut > exchangeOut ? ((oracleOut - exchangeOut) * 10_000n) / oracleOut : 0n) : undefined;
  const slippageTooHigh = slippageBps !== undefined && slippageBps > MAX_BUY_SLIPPAGE_BPS;
  const rate = exchangeOut && exchangeOut > 0n ? (amount * 10n ** BigInt(asset.decimals) * 100n) / exchangeOut : undefined; // USDC per token, 8 decimals

  // ---- the USDC approval behind recurring and one-time buys (lib/planAllowance.ts, issue #108).
  // All plans share one approval, which is what ends them. It is always SET to what the plans need,
  // never added to, and computed from the allowance read again at click time, never from a failed read.
  const approval = useRouterApproval(me);
  const prepError = approval.error;
  const chainPlans = activePlans(p.positions);
  const plansReady = p.known.allowance && p.known.plans;
  const legacyUnlimited = p.known.allowance && isUnlimited(p.routerAllowance);

  /** Runs `actions` with the approval set for `change`, from the allowance read at click time. */
  async function withPlanApproval(change: AllowanceChange, actions: Call[], done: string) {
    const calls = await approval.prepare(chainPlans, change, actions);
    return calls ? tx.run(calls, done) : false;
  }
  const createVault = () =>
    me && tx.run([{ label: "Create your vault", address: ADDR.factory, abi: factoryAbi, functionName: "createVault", args: [me] }], "Your vault is ready.");

  async function buyOnce() {
    setTxFor("once");
    // With plans running, the approval adds this buy on top of what the plans need and the buy spends it
    // at once. With no plan, the approval is exactly this buy, so nothing is left afterwards.
    if (await withPlanApproval({ kind: "buyOnce", usdc: amount }, [investCall(asset, amount, min(amount))], `Bought. The ${asset.name} is in your vault.`)) setAmt("");
  }

  /** The first buy is the next chosen weekday at 11:00 New York time; later buys keep that slot. */
  const firstBuyAt = () => nextSlotFromNow(Number(slotDay), DEFAULT_SLOT.time);

  // How long plans run: the shared approval covers that many weeks of every plan, then buys stop on
  // their own (the next buy cannot take the USDC). There is no open-ended option any more.
  const buysFor = (intervalDays: number) => plannedBuys(Number(weeks), intervalDays);
  const buyCount = buysFor(Number(interval));
  const setChange: AllowanceChange = { kind: "set", key: asset.symbol, usdcPerBuy: recurringAmount, interval: Number(interval) * 86400, weeks: Number(weeks) };
  const otherPlans = chainPlans.filter((x) => x.key !== asset.symbol);
  const approvalAfterSave = recurringAmount > 0n && plansReady ? nextRouterAllowance(p.routerAllowance, chainPlans, setChange) : undefined;

  async function savePlan() {
    setTxFor("plan");
    const calls = [setPlanCall(asset, recurringAmount, Number(interval) * 86400, PLAN_SLIPPAGE_BPS, firstBuyAt())];
    if (await withPlanApproval(setChange, calls, `Recurring plan saved. Buys run ${slotLabel(Number(slotDay), DEFAULT_SLOT.time)} New York time.`)) {
      setPerBuy("");
      // Let the trigger bot know, so future buys run on time. Optional: works without the database.
      fetch("/api/keeper/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wallet: me, asset: asset.token }),
      }).catch(() => {});
    }
  }

  /** Give every plan `weeks` more weeks (extend finished plans, or put a limit on an old unlimited approval). */
  function renewPlans() {
    setTxFor("list");
    return withPlanApproval({ kind: "renew", weeks: Number(weeks) }, [], `Your recurring buys now run ${weeks} more weeks.`);
  }

  /** No plan is running but the router may still take USDC: remove that leftover approval. */
  function removeLeftover() {
    setTxFor("list");
    return tx.run([routerApproveCall(0n, "Remove the leftover recurring buy approval")], "Leftover approval removed.");
  }

  function runPlan(x: Position) {
    if (!me) return;
    setTxFor("list");
    return tx.run(
      [{ label: `Run the ${x.asset.name} buy`, address: ADDR.router, abi: routerAbi, functionName: "executePlan", args: [me, x.asset.token] }],
      "Recurring buy done.",
    );
  }

  // Cancel lowers the shared approval by this plan's part (to 0 for the last plan), before the cancel.
  function cancelPlan(x: Position) {
    setTxFor("list");
    return withPlanApproval({ kind: "cancel", key: x.asset.symbol }, [cancelPlanCall(x.asset)], "Recurring plan cancelled.");
  }

  // ---- interest on idle USDC
  const earn = parseUsdc(earnAmt);
  const vault = p.vault ?? p.predictedVault;
  const fromWallet = earn > p.vaultUsdc ? earn - p.vaultUsdc : 0n;
  // How much comes from the wallet depends on the vault balance: both must be read before starting.
  const earnKnown = p.known.vault && p.known.wallet;

  async function startEarning() {
    setTxFor("earn");
    if (!vault || !me) return;
    const calls: Call[] = [];
    if (!p.vault) calls.push({ label: "Create your vault", address: ADDR.factory, abi: factoryAbi, functionName: "createVault", args: [me] });
    calls.push(...(await tx.withApproval(ADDR.usdc, vault, fromWallet, "Allow your vault to take the USDC")));
    calls.push({ label: "Start earning interest", address: vault, abi: vaultAbi, functionName: "earn", args: [earn] });
    if (await tx.run(calls, "Your USDC is now earning interest.")) setEarnAmt("");
  }

  function stopEarning() {
    if (!p.vault || !me) return;
    setTxFor("earn");
    return tx.run(
      [{ label: "Take all earning USDC back", address: p.vault, abi: vaultAbi, functionName: "stopEarning", args: [MAX_UINT, me] }],
      "USDC and its interest are back in your wallet.",
    );
  }

  // Recurring buys through SipRouter (testnet, or wherever CoW recurring is off).
  const scheduleBox = (
    <div className="rounded-2xl border border-line bg-popover p-4">
            <h3 className="text-sm font-semibold">
              <LabelTip label="Buy on a schedule" tip="Scheduled buys run while the US market is open, when prices move least." />
            </h3>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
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
              <Select
                label="How often"
                value={interval}
                onChange={setIntervalDays}
                options={[
                  { value: "7", label: "Weekly" },
                  { value: "14", label: "Every 2 weeks" },
                  { value: "28", label: "Every 4 weeks" },
                ]}
              />
              <Select
                label="How long"
                value={weeks}
                onChange={setWeeks}
                options={[
                  { value: "4", label: "4 weeks" },
                  { value: "12", label: "12 weeks" },
                  { value: "26", label: "26 weeks" },
                  { value: "52", label: "1 year" },
                ]}
              />
              <Select
                label="Day (11:00 am New York)"
                value={slotDay}
                onChange={setSlotDay}
                options={SLOT_DAYS.map((d) => ({ value: String(d.value), label: d.label }))}
              />
            </div>
            {recurringAmount > 0n && recurringAmount < MIN_RECURRING_USDC && (
              <p className="mt-2 text-xs text-danger">A recurring buy needs at least $5 each time.</p>
            )}
            {recurringAmount >= MIN_RECURRING_USDC && (
              <p className="mt-2 text-xs text-muted">
                {buyCount} buys, ${fmtUsdc(recurringAmount * BigInt(buyCount))} in total. It stops on its own after the last one.
                {otherPlans.length > 0 &&
                  approvalAfterSave !== undefined &&
                  ` Your plans share one approval, so your ${otherPlans.length === 1 ? "other plan also runs" : `${otherPlans.length} other plans also run`} ${weeks} more weeks: the approval for all recurring buys becomes $${fmtUsdc(approvalAfterSave)} in total.`}
              </p>
            )}
            <Button className="mt-3 w-full" disabled={!viewer.canAct || !plansReady || recurringAmount < MIN_RECURRING_USDC || tx.state.busy} onClick={savePlan}>
              {pos.recurring ? "Replace the recurring buy" : "Start a recurring buy"}
            </Button>
            <p className="mt-2 text-xs text-muted">{fmtPct(SIP_FEE_BPS)} fee on each recurring buy.</p>
            {txFor === "plan" && (
              <>
                {prepError && <p className="mt-2 text-xs text-danger">{prepError}</p>}
                <TxStatus state={tx.state} />
              </>
            )}
          </div>
  );

  return (
    <>
      <PageHeader
        title="Invest"
        lead="Buy into your own vault, once or on a schedule."
        aside={<a href={guideHref("individuals")}><TextLink>How investing works</TextLink></a>}
      />

      {!me && <Notice>Connect a wallet to invest.</Notice>}
      <LoadError show={!!me && p.failed} onRetry={p.retry} />

      {AGGREGATOR ? (
        <>
          {/* Only where a chart exists for this asset (none yet for the mainnet tokens), so no empty card. */}
          {(tvSymbol(asset.symbol) || NO_PUBLIC_CHART.has(asset.symbol)) && (
            <Card title={asset.name}>
              <PriceChart key={asset.symbol} asset={asset} testnetPrice={pos.price} />
            </Card>
          )}
          <TradeBox
            positions={p.positions}
            pos={pos}
            onSymbol={setSymbol}
            vault={p.vault}
            account={me}
            walletUsdc={p.walletUsdc}
            walletKnown={p.known.wallet}
            canAct={viewer.canAct}
            busy={tx.state.busy}
            createVault={createVault}
            side={side}
            onSide={setSide}
            amt={amt}
            onAmt={setAmt}
            sellAmt={sellAmt}
            onSellAmt={setSellAmt}
          />
          {txFor === "once" && <TxStatus state={tx.state} />}
          {!COW && <section className="min-w-0 rounded-[18px] border border-line bg-surface p-4 shadow-card sm:p-5">{scheduleBox}</section>}
        </>
      ) : (
      <Card title="Choose what to buy">
        <AssetPicker positions={p.positions} value={symbol} onChange={setSymbol} />
        <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted">
          <span className="tabular-nums">
            In your vault: <Known known={pos.known}>{fmtAsset(pos.idle + pos.collateral, asset.decimals)}</Known> {asset.symbol}. Wallet: <Known known={p.known.wallet}>{fmtUsdc(p.walletUsdc)}</Known> USDC.
          </span>
          {!asset.borrowable && (
            <span className="inline-flex items-center gap-1">
              <Badge>Invest only</Badge>
              <InfoTip label="Invest only">No lending market yet, so you can&apos;t borrow against it.</InfoTip>
            </span>
          )}
        </div>
        <PriceChart key={asset.symbol} asset={asset} testnetPrice={pos.price} />

        <div className={`mt-6 grid gap-6 ${COW ? "" : "lg:grid-cols-2"}`}>
          <div className="rounded-2xl border border-line bg-popover p-4">
            {AGGREGATOR ? (
              <Segmented
                ariaLabel="Buy or sell"
                value={side}
                onChange={setSide}
                options={[
                  { value: "buy", label: "Buy" },
                  { value: "sell", label: "Sell" },
                ]}
              />
            ) : (
              <h3 className="text-sm font-semibold">Buy once</h3>
            )}
            {selling ? (
              <div className="mt-3">
                <Field
                  label="Amount to sell"
                  inputMode="decimal"
                  placeholder="0.00"
                  suffix={asset.symbol}
                  value={sellAmt}
                  onChange={(e) => setSellAmt(e.target.value)}
                  hint={
                    <>
                      {sellAmount > 0n && pos.price ? `≈ $${fmtUsdc(assetValue(sellAmount, pos.price, asset.decimals))} at the market price. ` : ""}
                      Unlocked in your vault:{" "}
                      {pos.known ? (
                        <FillAmount onFill={() => setSellAmt(formatUnits(pos.idle, asset.decimals))} label={`Sell all unlocked ${asset.symbol}`}>
                          {fmtAsset(pos.idle, asset.decimals)} {asset.symbol}
                        </FillAmount>
                      ) : (
                        <NotLoaded />
                      )}
                    </>
                  }
                />
                {sellTooMuch && (
                  <p className="mt-2 text-xs text-danger">
                    That is more than you hold unlocked in your vault.{pos.collateral > 0n ? " Locked holdings back your loan: unlock them on Borrow first." : ""}
                  </p>
                )}
                {p.vault ? (
                  <p className="mt-3 text-xs text-muted">Enter an amount, then pick a route below. The USDC goes to your wallet.</p>
                ) : (
                  <p className="mt-3 text-xs text-muted">You have no vault yet, so there is nothing to sell.</p>
                )}
              </div>
            ) : (
            <>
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
                    {amount > 0n && exchangeOut !== undefined && rate !== undefined
                      ? `≈ ${fmtAsset(exchangeOut, asset.decimals)} ${asset.symbol} at $${fmtPrice(rate)} on the testnet mock exchange. `
                      : amount > 0n && pos.price
                        ? `≈ ${fmtAsset(assetForUsdc(amount, pos.price, asset.decimals), asset.decimals)} ${asset.symbol} at ${NETWORK.isMainnet ? "the market price" : "the testnet mock price"}. `
                        : ""}
                    {ADDR.mockSwap && (
                      <>
                        <MockBadge>Mock exchange</MockBadge>{" "}
                      </>
                    )}
                    Wallet:{" "}
                    {p.known.wallet ? (
                      <FillAmount onFill={() => setAmt(usdcInput(p.walletUsdc))} label="Use all USDC in your wallet">
                        ${fmtUsdc(p.walletUsdc)}
                      </FillAmount>
                    ) : (
                      <NotLoaded />
                    )}
                  </>
                }
              />
            </div>
            {AGGREGATOR ? (
              !me ? (
                <div className="mt-3">
                  <WalletButton block />
                </div>
              ) : p.vault ? (
                <p className="mt-3 text-xs text-muted">Enter an amount, then pick a route below. The {asset.name} goes straight into your vault.</p>
              ) : (
                <Button className="mt-3 w-full" disabled={!viewer.canAct || !me || tx.state.busy} onClick={createVault}>
                  Create your vault first
                </Button>
              )
            ) : (
              <Button
                className="mt-3 w-full"
                disabled={!viewer.canAct || !p.known.wallet || !plansReady || amount === 0n || amount > p.walletUsdc || slippageTooHigh || tx.state.busy}
                onClick={buyOnce}
              >
                Buy {asset.name}
              </Button>
            )}
            {p.known.wallet && amount > p.walletUsdc && <p className="mt-2 text-xs text-danger">Not enough USDC in your wallet.</p>}
            {slippageTooHigh && <p className="mt-2 text-xs text-danger">Price moved more than 1%. Try again.</p>}
            </>
            )}
            {txFor === "once" && (
              <>
                {prepError && <p className="mt-2 text-xs text-danger">{prepError}</p>}
                <TxStatus state={tx.state} />
              </>
            )}
          </div>

          {!COW && scheduleBox}
        </div>
      </Card>
      )}


      {COW && <CowRecurring asset={asset} vault={p.vault} account={me} referencePrice={pos.price} />}

      {!COW && <Card title="Your recurring buys">
        {me && !plansReady ? (
          <Empty>Could not load your recurring buys yet.</Empty>
        ) : plans.length === 0 ? (
          <>
            <Empty>No recurring buys yet.</Empty>
            {p.routerAllowance > 0n && (
              <div className="mt-3">
                <Notice tone="warn">
                  No plan is running, but your wallet still lets {BRAND.name} take {legacyUnlimited ? "unlimited" : `$${fmtUsdc(p.routerAllowance)}`} USDC for buys.{" "}
                  <button type="button" className="font-semibold underline underline-offset-2 disabled:opacity-50" disabled={!viewer.canAct || tx.state.busy} onClick={removeLeftover}>
                    Remove it
                  </button>
                </Notice>
              </div>
            )}
          </>
        ) : (
          <div className="divide-y divide-line-soft">
            <div className="flex flex-wrap items-center justify-between gap-3 pb-3 text-xs text-muted">
              {legacyUnlimited ? (
                <Notice tone="warn">
                  Your wallet lets recurring buys take unlimited USDC (set before approvals were capped). Set a limit of {weeks} weeks of your plans instead.
                </Notice>
              ) : (
                <span className="tabular-nums">
                  Approved for all recurring buys: ${fmtUsdc(p.routerAllowance)} in total
                  {plans.length > 1 ? `, about ${weeksLeft(p.routerAllowance, chainPlans)} weeks at your plans' pace` : ""}. Buys stop when it runs out.
                </span>
              )}
              <Button size="sm" variant="secondary" disabled={!viewer.canAct || tx.state.busy} onClick={renewPlans}>
                {legacyUnlimited ? `Limit to ${weeks} weeks` : `Set all to ${weeks} more weeks`} (${fmtUsdc(nextRouterAllowance(p.routerAllowance, chainPlans, { kind: "renew", weeks: Number(weeks) }))})
              </Button>
            </div>
            {plans.map((x) => {
              const due = now > 0 && x.recurring!.nextBuyAt <= now;
              // The plan's part of the shared approval (split by pace), in buys. Undefined: old unlimited approval.
              const left = buysLeft(p.routerAllowance, chainPlans, x.asset.symbol);
              const ended = left === 0n;
              // Shown before signing; the transaction itself recomputes it from a fresh read.
              const afterCancel = nextRouterAllowance(p.routerAllowance, chainPlans, { kind: "cancel", key: x.asset.symbol });
              return (
                <div key={x.asset.symbol} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                  <div className="flex items-center gap-3">
                    <AssetIcon asset={x.asset} size={32} />
                    <div>
                      <div className="text-[13px] font-medium tabular-nums">
                        {fmtUsdc(x.recurring!.usdcPerBuy)} USDC into {x.asset.name} · {intervalLabel(x.recurring!.interval)}
                      </div>
                      <div className="text-xs text-muted">
                        {ended
                          ? "Finished: the approved buys are used up"
                          : `${due ? "A buy is due now" : `Next buy ${until(x.recurring!.nextBuyAt, now)}`} · ${
                              left === undefined
                                ? "no limit until you set one"
                                : `${plans.length > 1 ? "about " : ""}${left} ${left === 1n ? "buy" : "buys"} left`
                            }`}
                      </div>
                      <div className="text-xs text-muted tabular-nums">Cancelling sets the approval for all recurring buys to ${fmtUsdc(afterCancel)}.</div>
                    </div>
                  </div>
                  <div className="flex gap-2">
                    {ended ? (
                      <Button size="sm" variant="secondary" disabled={!viewer.canAct || tx.state.busy} onClick={renewPlans}>
                        Extend all {weeks} weeks
                      </Button>
                    ) : (
                      <Button size="sm" variant="secondary" disabled={!viewer.canAct || !due || tx.state.busy} onClick={() => runPlan(x)}>
                        Run now
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="danger"
                      disabled={!viewer.canAct || tx.state.busy}
                      onClick={() => cancelPlan(x)}
                      title={`Cancels this plan and lowers the approval for all recurring buys to $${fmtUsdc(afterCancel)}`}
                    >
                      Cancel
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {txFor === "list" && (
          <>
            {prepError && <p className="mt-2 text-xs text-danger">{prepError}</p>}
            <TxStatus state={tx.state} />
          </>
        )}
      </Card>}

      <OrdersSection />
      <CowLimitSection />

      {(FEATURES.mocks || REAL_EARN) && <Card
        title="Earn interest on idle USDC"
        tip={REAL_EARN ? "Lends idle vault USDC in a Morpho USDC vault on Base. The rate is set by borrowers." : "Lends idle vault USDC to a mock interest venue."}
        badge={REAL_EARN ? <RealBadge>Morpho</RealBadge> : <MockBadge>Mock interest venue</MockBadge>}
      >
        <p className="text-[13px] text-muted">
          Variable, not guaranteed.{EARN_FEE_BPS > 0n ? ` ${BRAND.name} fee ${feeLabel(EARN_FEE_BPS)} a year, only from interest.` : ""}
        </p>
        <div className="mt-4">
          <Stat label="Earning now" value={p.known.vault ? `$${fmtUsdc(p.earning, 4)}` : <NotLoaded />} />
        </div>
        <div className="mt-5 grid gap-2 sm:grid-cols-[1fr_auto_auto] sm:items-end">
          <Field
            label="Amount to put to work"
            inputMode="decimal"
            placeholder="0.00"
            suffix="USDC"
            value={earnAmt}
            onChange={(e) => setEarnAmt(e.target.value)}
            aria-describedby="earn-hint"
          />
          <Button disabled={!viewer.canAct || !earnKnown || earn === 0n || fromWallet > p.walletUsdc || tx.state.busy} onClick={startEarning}>
            Start earning
          </Button>
          <Button variant="secondary" disabled={!viewer.canAct || !p.known.vault || p.earning === 0n || tx.state.busy} onClick={stopEarning}>
            Take it all back
          </Button>
        </div>
        <p id="earn-hint" className="mt-1.5 text-xs leading-relaxed text-muted">
              <>
                {!earnKnown
                  ? "Vault and wallet balances: could not load"
                  : (
                    <>
                      {fromWallet > 0n ? `${fmtUsdc(fromWallet)} USDC will come from your wallet.` : "Uses USDC already in your vault first."}{" "}
                      {p.vaultUsdc > 0n && (
                        <>
                          Idle in vault:{" "}
                          <FillAmount onFill={() => setEarnAmt(usdcInput(p.vaultUsdc))}>${fmtUsdc(p.vaultUsdc)}</FillAmount>{" "}
                        </>
                      )}
                      Vault and wallet:{" "}
                      <FillAmount onFill={() => setEarnAmt(usdcInput(p.vaultUsdc + p.walletUsdc))}>${fmtUsdc(p.vaultUsdc + p.walletUsdc)}</FillAmount>
                    </>
                  )}
              </>
        </p>
        {txFor === "earn" && <TxStatus state={tx.state} />}
      </Card>}
    </>
  );
}
