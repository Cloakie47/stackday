"use client";

import { PrivateCollect, PrivateRecords } from "@/components/private-collect";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { isAddress } from "viem";
import { useViewer } from "@/components/providers";
import {
  AssetIcon,
  Button,
  Card,
  Chip,
  Empty,
  Field,
  InfoTip,
  LoadError,
  Money,
  Notice,
  PageHeader,
  Row,
  Segmented,
  SplitBar,
  TxStatus,
  cx,
  splitColor,
} from "@/components/ui";
import { factoryAbi, payrollAbi } from "@/lib/abis";
import { ADDR, ASSETS, MAX_UINT, assetByToken } from "@/lib/contracts";
import { useFees } from "@/lib/useFees";
import { assetForUsdc, fmtAsset, fmtHealth, fmtPct, fmtUsdc, intervalLabel, until } from "@/lib/format";
import { useNames } from "@/lib/useAccount";
import { usePortfolio, type Position } from "@/lib/usePortfolio";
import { buyFloor, type MarketQuote } from "@/lib/buyFloor";
import { MarketPriceRows, OtherAppsQuotes } from "@/components/market-price";
import { marketForFloor } from "@/lib/quote/client";
import { fetchExactQuote, useMarketQuotes, useNowMs } from "@/lib/useMarketQuote";
import { FEATURES, NETWORK } from "@/lib/network";
import { IssuerNotice } from "@/components/issuer-notice";
import { useTx, type Call } from "@/lib/useTx";
import { BRAND } from "@/lib/brand";
import { guideHref } from "@/lib/guide";
import { SplitPicker } from "@/components/split-picker";
import { RoutePicker } from "@/components/route-picker";
import type { Asset } from "@/lib/contracts";
import { splitToBps, type Split } from "@/lib/split";
import { buyGuardBps, guardLine, guardSkips, listNames, marketClosed, noPriceLine, weekendLine } from "@/lib/paydayNotices";


/** The fee only applies to the "every payday" plan; a one-time choice is free (Payroll.sol). */
const feeOn = (usdc: bigint, recurring: boolean, sipBps: bigint) => (recurring ? (usdc * sipBps) / 10_000n : 0n);

/**
 * Least amount to accept for a SIP line: the reference price minus any fee, with 1% room (lib/buyFloor.ts).
 * null on mainnet when the price is missing or older than 26 hours: that buy must not be sent.
 */
function minOut(usdc: bigint, pos: Position, recurring: boolean, nowS: number, sipBps: bigint, market?: MarketQuote) {
  return buyFloor(usdc - feeOn(usdc, recurring, sipBps), pos.price, pos.priceUpdatedAt, pos.asset.decimals, nowS, undefined, undefined, market);
}

export default function PayPage() {
  const { sip: SIP_FEE_BPS } = useFees();
  const viewer = useViewer();
  const p = usePortfolio(viewer.address);
  const tx = useTx();
  const me = viewer.address;
  const names = useNames(p.schedulesPayingMe.map((s) => s.employer));
  const [runIndex, setRunIndex] = useState(0);
  const [split, setSplit] = useState<Split>({ pct: 10, symbols: [ASSETS[0].symbol] });
  const [frequency, setFrequency] = useState<"once" | "always">("once");
  const [recipient, setRecipient] = useState("");
  /**
   * Mainnet with aggregator buys on: "aggregator" claims the salary in USDC to the connected wallet, then buys each
   * share through the best aggregator route the person picks, into their vault (issue #137). "pool" is the on-chain
   * buy inside the claim (Payroll's fixed pool per asset). Every-payday plans always use the pool.
   */
  const [via, setVia] = useState<"aggregator" | "pool">("aggregator");
  const [toBuy, setToBuy] = useState<{ asset: Asset; usdc: bigint }[]>([]);
  const [now, setNow] = useState(0);

  useEffect(() => {
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    tick();
    const id = setInterval(tick, 10_000);
    return () => clearInterval(id);
  }, []);

  const claim = p.claims[Math.min(runIndex, Math.max(0, p.claims.length - 1))];
  const amount = claim?.amount ?? 0n;
  const plan = splitToBps(split);
  const total = plan.bps.reduce((a, b) => a + b, 0) / 100;
  const viaAggregator = FEATURES.aggregatorBuys && frequency === "once" && via === "aggregator";
  const to = viaAggregator ? me || "" : recipient.trim() || me || "";
  const due = p.schedulesPayingMe.filter((s) => s.active && now > 0 && s.nextPayAt <= now);

  const legs = useMemo(
    () =>
      plan.symbols
        .map((sym, i) => ({ pos: p.positions.find((x) => x.asset.symbol === sym)!, bps: plan.bps[i] }))
        .filter((l) => !!l.pos)
        .map((l) => {
          const usdc = (amount * BigInt(l.bps)) / 10_000n;
          const fee = feeOn(usdc, frequency === "always", SIP_FEE_BPS);
          return {
            ...l,
            usdc,
            fee,
            est: l.pos.price ? assetForUsdc(usdc - fee, l.pos.price, l.pos.asset.decimals) : 0n,
          };
        }),
    [p.positions, plan, amount, frequency, SIP_FEE_BPS],
  );
  const sipUsdc = legs.reduce((a, l) => a + l.usdc, 0n);
  // Market price of each buy (mainnet only), shown live. The server snaps the amount to about 0.1% so many visitors share
  // one read, so this is for display. The claim button asks again for the EXACT amount (fetchExactQuote) and only that
  // answer may raise the minimum a buy accepts (lib/buyFloor.ts); the oracle rule stays the least.
  const nowMs = useNowMs();
  const marketQuotes = useMarketQuotes(legs.map((l) => ({ symbol: l.pos.asset.symbol, usdc: l.usdc - l.fee })));
  /** Legs whose price may not be used for a buy right now (only ever on mainnet: missing or older than 26 hours). */
  const rulePos = p.emergencyRule ? p.positions.find((x) => x.asset.token.toLowerCase() === p.emergencyRule!.asset.toLowerCase()) : undefined;
  const stale = now > 0 ? legs.filter((l) => l.usdc > 0n && minOut(l.usdc, l.pos, frequency === "always", now, SIP_FEE_BPS) === null) : [];
  // The emergency rule's buy is skipped the same way when its asset has no usable price.
  if (now > 0 && p.emergencyActive && rulePos && amount > 0n && !stale.some((l) => l.pos === rulePos) && minOut(amount, rulePos, false, now, SIP_FEE_BPS) === null)
    stale.push({ pos: rulePos } as (typeof legs)[number]);
  const feeUsdc = legs.reduce((a, l) => a + l.fee, 0n);

  // Payday warnings, merged into one box above the Claim button (lib/paydayNotices.ts holds the rules).
  // Buys inside the claim only: the aggregator route claims in USDC and buys afterwards; a paused pilot buys nothing.
  const buysAtClaim = !viaAggregator && !NETWORK.pilot?.paused;
  const closed = buysAtClaim ? stale.filter((l) => marketClosed(l.pos.priceUpdatedAt, now)) : [];
  const noPrice = buysAtClaim ? stale.filter((l) => !closed.includes(l)) : [];
  // Price guard (mainnet Payroll): a quote reloads whenever the amount changes, so keep the last answer per asset
  // while the new one loads. Otherwise the warning would blink and move the Claim button while someone types.
  const guard = buyGuardBps();
  const guardNow: Record<string, boolean> = {};
  legs.forEach((l, i) => {
    if (marketQuotes[i]) guardNow[l.pos.asset.symbol] = guardSkips(marketQuotes[i], l.pos.asset.decimals, guard);
  });
  const [guardSeen, setGuardSeen] = useState<Record<string, boolean>>({});
  if (Object.entries(guardNow).some(([k, v]) => guardSeen[k] !== v)) setGuardSeen({ ...guardSeen, ...guardNow });
  const guarded =
    buysAtClaim && !p.emergencyActive && guard !== null
      ? legs.filter((l) => l.usdc > 0n && !stale.includes(l) && (guardNow[l.pos.asset.symbol] ?? guardSeen[l.pos.asset.symbol] ?? false))
      : [];
  const pausedLegs = legs.filter((l) => l.pos.transfersPaused);


  async function submit() {
    if (!claim) return;
    if (viaAggregator && me) {
      // Claim everything in USDC to this wallet (no buy inside the claim), then buy each share by route.
      const calls: Call[] = [];
      if (!p.vault) calls.push({ label: "Create your vault", address: ADDR.factory, abi: factoryAbi, functionName: "createVault", args: [me] });
      calls.push({ label: "Claim salary", address: ADDR.payroll, abi: payrollAbi, functionName: "claimWithSipMany", args: [claim.runId, me, [], [], []] });
      const shares = legs.filter((l) => l.usdc > 0n).map((l) => ({ asset: l.pos.asset, usdc: l.usdc }));
      const ok = await tx.run(calls, shares.length ? "Salary claimed in USDC. Now pick a route for each buy below." : "Salary claimed.");
      if (ok) setToBuy(shares);
      return;
    }
    const tokens = legs.map((l) => l.pos.asset.token);
    const bps = legs.map((l) => l.bps);
    // The exact amount's market answer (3.5 s at most; any failure leaves the oracle rule alone).
    const exact = await Promise.all(
      legs.map((l) => (l.usdc - l.fee > 0n ? fetchExactQuote({ symbol: l.pos.asset.symbol, usdc: l.usdc - l.fee }) : Promise.resolve(undefined))),
    );
    const nowS = Math.floor(Date.now() / 1000);
    let mins = legs.map((l, i) => minOut(l.usdc, l.pos, frequency === "always", nowS, SIP_FEE_BPS, marketForFloor(exact[i], l.usdc - l.fee, Date.now())));
    if (p.emergencyRule && (p.emergencyActive || mins.length === 0)) {
      // The contract sends the whole SIP share to the loan's asset, so only that minimum applies. With a rule
      // set and no share chosen, still send its floor: the rule can switch on between this read and the
      // block, and the contract would otherwise buy with minOut 0.
      const rule = p.emergencyRule;
      const pos = p.positions.find((x) => x.asset.token.toLowerCase() === rule.asset.toLowerCase());
      const share = BigInt(Math.round(total * 100)) > rule.bps ? BigInt(Math.round(total * 100)) : rule.bps;
      mins = [pos ? minOut((amount * share) / 10_000n, pos, frequency === "always", nowS, SIP_FEE_BPS) : null];
    }
    // No usable price (mainnet: missing or older than 26 hours): never send minOut 0. An impossible floor
    // makes Payroll skip that buy (its try/catch) and pay that share in USDC instead.
    // Pilot kill switch: claims still work, but every buy is skipped the same way and paid in USDC.
    const floors = mins.map((m) => (NETWORK.pilot?.paused ? MAX_UINT : (m ?? MAX_UINT)));
    const calls: Call[] = [];
    if (frequency === "always") {
      const same =
        p.sipPlan.length === tokens.length &&
        p.sipPlan.every((leg, i) => leg.asset.toLowerCase() === tokens[i].toLowerCase() && Number(leg.bps) === bps[i]);
      if (!same)
        calls.push({
          label: "Save your payday plan",
          address: ADDR.payroll,
          abi: payrollAbi,
          functionName: "setSipPlanMany",
          args: [tokens, bps],
        });
      calls.push({ label: "Claim salary", address: ADDR.payroll, abi: payrollAbi, functionName: "claimMany", args: [claim.runId, to, floors] });
    } else {
      calls.push({
        label: "Claim salary",
        address: ADDR.payroll,
        abi: payrollAbi,
        functionName: "claimWithSipMany",
        args: [claim.runId, to, tokens, bps, floors],
      });
    }
    await tx.run(calls, "Salary claimed.");
  }

  const release = (id: bigint) =>
    tx.run(
      [{ label: "Release the payday", address: ADDR.payroll, abi: payrollAbi, functionName: "runSchedule", args: [id] }],
      "Payday released. You can claim it now.",
    );

  const turnOffPlan = () =>
    tx.run(
      [{ label: "Turn off the payday plan", address: ADDR.payroll, abi: payrollAbi, functionName: "setSipPlanMany", args: [[], []] }],
      "Every-payday plan turned off.",
    );

  const ruleAsset = assetByToken(p.emergencyRule?.asset);
  // Issue #108: a claim's minimum outputs come from prices, the saved plan and the emergency rule. All must
  // be read first; a failed read is not "no plan" or "no rule".
  // The plan gets its own card only when there is one; otherwise it is a line in the Claim card.
  const showPlanCard = !!me && p.known.sipPlan && p.sipPlan.length > 0;
  const showRecurring = p.schedulesPayingMe.length > 0;
  const claimReady = !me || (p.known.claims && p.known.positions && p.known.sipPlan && p.known.emergency);

  return (
    <>
      <PageHeader
        title="Payday"
        lead="Claim your salary and choose a share to invest."
        aside={<a href={guideHref("employees")} className="text-xs font-semibold text-ink hover:text-brand-ink">How payday works</a>}
      />

      {/* One connect prompt: without a wallet the salary, plan and private pay cards would each repeat it. */}
      {!me && <Notice>Connect a wallet to see your salary, your payday plan and private pay.</Notice>}
      <LoadError show={!!me && p.failed} onRetry={p.retry} what="your salary, plan or prices" />

      {due.map((s) => (
        <div
          key={s.id.toString()}
          className="flex flex-wrap items-center justify-between gap-4 rounded-[18px] border border-line bg-surface p-4 shadow-card sm:p-5"
        >
          <div>
            <div className="text-[13px] font-medium text-ink">
              Your {intervalLabel(s.interval).toLowerCase()} pay from {names.display(s.employer)} is ready
            </div>
            <div className="mt-0.5 inline-flex items-center gap-1 text-xs text-muted">
              <span className="tabular-nums text-grow">{fmtUsdc(s.mine)} USDC due</span>
              <InfoTip label="Release">Moves the due payday into Claim so you can claim it.</InfoTip>
            </div>
          </div>
          <Button disabled={!viewer.canAct || tx.state.busy} onClick={() => release(s.id)}>
            Release pay
          </Button>
        </div>
      ))}

      {me && (
      <Card title="Claim your salary">
        {!p.known.claims ? (
          <Empty>{p.loading ? "Loading your salary…" : `Could not load your salary.`}</Empty>
        ) : p.claims.length === 0 ? (
          <Empty>Nothing to claim yet.</Empty>
        ) : (
          <div className="space-y-6">
            <div className="flex flex-wrap items-end justify-between gap-4">
              <div>
                <div className="text-[13px] text-muted">Ready to claim</div>
                <div className="mt-2 font-display text-[34px] font-normal leading-[1.1] tracking-[-0.02em] text-brand sm:text-[40px]">
                  <Money value={amount} dimCents />
                </div>
                <div className="mt-1 text-xs text-muted">Payroll run #{claim.runId.toString()}</div>
              </div>
              {p.claims.length > 1 && (
                <div className="flex flex-wrap gap-1.5">
                  {p.claims.slice(0, 6).map((c, i) => (
                    <Chip key={c.runId.toString()} active={i === runIndex} onClick={() => setRunIndex(i)}>
                      #{c.runId.toString()} · {fmtUsdc(c.amount)}
                    </Chip>
                  ))}
                </div>
              )}
            </div>

            <SplitPicker value={split} onChange={setSplit} assets={ASSETS} label="How much of this salary should go to work?" />

            <div className="grid gap-5 sm:grid-cols-2">
              {FEATURES.recurringBuys && (
              <Segmented
                label="How often"
                value={frequency}
                onChange={setFrequency}
                options={[
                  { value: "once", label: "Just this payday" },
                  { value: "always", label: "Every payday" },
                ]}
              />
              )}
              {FEATURES.aggregatorBuys && frequency === "once" && (
                <Segmented
                  label="Buy through"
                  value={via}
                  onChange={setVia}
                  options={[
                    { value: "aggregator", label: "Best route (aggregators)" },
                    { value: "pool", label: "One step at claim" },
                  ]}
                />
              )}
              {!viaAggregator && <Field
                label="Send the cash part to"
                placeholder={me ?? "0x…"}
                value={recipient}
                onChange={(e) => setRecipient(e.target.value)}
                tip="Leave it empty to use your connected wallet. Any wallet works."
                hint={recipient && !isAddress(recipient.trim()) ? <span className="text-danger">Not a valid address.</span> : undefined}
              />}
            </div>

            <div className="rounded-2xl border border-line bg-popover px-4 pb-1.5 pt-4">
              <SplitBar
                parts={[
                  { key: "cash", value: Number(amount - sipUsdc), color: "var(--split-4)", label: "Cash" },
                  ...legs.map((l, i) => ({ key: l.pos.asset.symbol, value: Number(l.usdc), color: splitColor(i), label: l.pos.asset.name })),
                ]}
              />
              <div className="mt-3">
                <Row label="Cash you receive">{fmtUsdc(amount - sipUsdc)} USDC</Row>
                {legs.map((l, i) => {
                  // On mainnet the pool's own answer for this amount is the "you get" number; the oracle estimate
                  // is the fallback while it loads or when no market price is available.
                  const mq = marketQuotes[i];
                  // The shown amount is the quote's price applied to this exact amount (the quote itself is for a snapped one).
                  const fromMarket = !!mq && mq.ok && mq.exact;
                  return (
                    <Row
                      key={l.pos.asset.symbol}
                      label={
                        <span className="inline-flex items-center gap-2">
                          <AssetIcon asset={l.pos.asset} size={16} />
                          {fmtPct(BigInt(l.bps))} into {l.pos.asset.name}
                        </span>
                      }
                    >
                      ≈ {fmtAsset(fromMarket && mq && mq.ok ? assetForUsdc(l.usdc - l.fee, BigInt(mq.price), l.pos.asset.decimals) : l.est, l.pos.asset.decimals)}{" "}
                      {l.pos.asset.symbol}
                      {NETWORK.isMainnet && (
                        <span className="text-muted">
                          {fromMarket ? (mq && mq.ok && mq.stale ? " at the last market price" : " at the market price") : " at the reference price"}
                        </span>
                      )}
                    </Row>
                  );
                })}
                {NETWORK.isMainnet &&
                  legs.map((l, i) =>
                    l.usdc > 0n ? <MarketPriceRows key={`mp-${l.pos.asset.symbol}`} symbol={l.pos.asset.symbol} quote={marketQuotes[i]} nowMs={nowMs} /> : null,
                  )}
                {sipUsdc > 0n &&
                  (frequency === "always" ? (
                    <Row
                      label={`${BRAND.name} fee`}
                      tip={`${fmtPct(SIP_FEE_BPS)} of the invested part, on every payday plan. No fee for a one-time choice.`}
                    >
                      {fmtUsdc(feeUsdc, 4)} USDC
                    </Row>
                  ) : (
                    <Row label={`${BRAND.name} fee`}>None for a one-time choice</Row>
                  ))}
              </div>
            </div>

            {NETWORK.isMainnet && sipUsdc > 0n && legs[0] && legs[0].usdc > 0n && (
              <OtherAppsQuotes want={{ symbol: legs[0].pos.asset.symbol, usdc: legs[0].usdc - legs[0].fee }} nowMs={nowMs} />
            )}
            {(() => {
              const items: { key: string; body: ReactNode }[] = [];
              if (p.emergencyActive && p.emergencyRule && ruleAsset)
                items.push({
                  key: "rule",
                  body: (
                    <>
                      <strong className="font-semibold">Emergency rule active.</strong> At least {fmtPct(p.emergencyRule.bps)} of this salary buys{" "}
                      {ruleAsset.name} for that loan&apos;s collateral (health at or below {fmtHealth(p.emergencyRule.threshold)}), so other choices are
                      skipped.
                    </>
                  ),
                });
              if (NETWORK.pilot?.paused && sipUsdc > 0n)
                items.push({ key: "pilot", body: "New buys are paused on this pilot. Your whole salary is paid in USDC; nothing is bought." });
              if (pausedLegs.length > 0)
                items.push({
                  key: "paused",
                  body: `${listNames(pausedLegs.map((l) => l.pos.asset.symbol))} transfers are paused. ${pausedLegs.length > 1 ? "Those parts are" : "That part is"} paid to you in USDC.`,
                });
              if (closed.length > 0) items.push({ key: "closed", body: weekendLine(closed.map((l) => l.pos.asset.name)) });
              if (noPrice.length > 0) items.push({ key: "noprice", body: noPriceLine(noPrice.map((l) => l.pos.asset.name)) });
              if (guard !== null) for (const l of guarded) items.push({ key: `guard-${l.pos.asset.symbol}`, body: guardLine(l.pos.asset.name, guard) });
              if (items.length === 0) return null;
              return (
                <Notice tone="warn">
                  {items.length === 1 ? (
                    items[0].body
                  ) : (
                    <ul className="list-disc space-y-1 pl-4">
                      {items.map((it) => (
                        <li key={it.key}>{it.body}</li>
                      ))}
                    </ul>
                  )}
                </Notice>
              );
            })()}
            {NETWORK.isMainnet && sipUsdc > 0n && <IssuerNotice />}

            <Button size="lg" className="w-full sm:w-auto" disabled={!viewer.canAct || !claimReady || tx.state.busy || !isAddress(to)} onClick={submit}>
              Claim {fmtUsdc(amount)} USDC
            </Button>
          </div>
        )}
        {/* No saved plan: one line here instead of a card of its own. */}
        {!p.known.sipPlan ? (
          !p.loading && <p className="mt-4 text-xs text-muted">Could not load your payday plan.</p>
        ) : (
          p.sipPlan.length === 0 &&
          FEATURES.recurringBuys && <p className="mt-4 text-xs text-muted">No payday plan yet. Choose &quot;Every payday&quot; when you claim to set one.</p>
        )}
        <TxStatus state={tx.state} />
      </Card>
      )}

      {toBuy.length > 0 && (
        <Card title="Buy with your salary" tip="Routes from LI.FI, KyberSwap, Velora and others, compared for you. The bought asset goes straight into your vault. No Stackday fee.">
          <p className="text-[13px] text-muted">Your salary is in your wallet as USDC. Pick a route for {toBuy.length === 1 ? "the buy" : "each buy"}; you can also skip and keep the USDC.</p>
          <div className="mt-4 space-y-6">
            <div className="flex items-center justify-between gap-3">
              <span className="inline-flex items-center gap-2 text-sm font-medium text-ink">
                <AssetIcon asset={toBuy[0].asset} size={20} /> ${fmtUsdc(toBuy[0].usdc)} into {toBuy[0].asset.name}
              </span>
              <Button variant="secondary" onClick={() => setToBuy((l) => l.slice(1))}>Skip</Button>
            </div>
            <RoutePicker key={`${toBuy[0].asset.symbol}-${toBuy.length}`} asset={toBuy[0].asset} amount={toBuy[0].usdc} vault={p.vault} account={me} onDone={() => setToBuy((l) => l.slice(1))} />
          </div>
        </Card>
      )}

      {(showPlanCard || showRecurring) && (
        <div className={cx("grid items-start gap-6", showPlanCard && showRecurring && "lg:grid-cols-2")}>
          {showPlanCard && (
            <Card title="Your payday plan">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex flex-wrap gap-2">
                  {p.sipPlan.map((leg) => {
                    const a = assetByToken(leg.asset);
                    return a ? (
                      <span key={a.symbol} className="inline-flex h-[30px] items-center gap-[7px] rounded-full bg-hover pl-1 pr-3 text-[12.5px] font-medium">
                        <AssetIcon asset={a} size={20} /> {fmtPct(leg.bps)} into {a.name}
                      </span>
                    ) : null;
                  })}
                </div>
                <Button variant="secondary" size="sm" disabled={!viewer.canAct || tx.state.busy} onClick={turnOffPlan}>
                  Turn off
                </Button>
              </div>
            </Card>
          )}
          {showRecurring && (
            <Card title="Your recurring salary">
              <div className="divide-y divide-line-soft">
                {p.schedulesPayingMe.map((s) => (
                  <div key={s.id.toString()} className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                    <div>
                      <div className="text-[13px] font-medium">
                        {names.display(s.employer)} · {intervalLabel(s.interval)}
                      </div>
                      <div className="text-xs text-muted">
                        {s.active ? `Next payday ${until(s.nextPayAt, now)}` : <span className="text-warn">Paused by the employer</span>}
                      </div>
                    </div>
                    <div className="text-[13px] tabular-nums">{fmtUsdc(s.mine)} USDC</div>
                  </div>
                ))}
              </div>
            </Card>
          )}
        </div>
      )}
      {FEATURES.privatePay && me && <PrivateCollect p={p} address={me} canAct={viewer.canAct} />}
      {FEATURES.privatePay && <PrivateRecords address={me} role="member" />}
    </>
  );
}
