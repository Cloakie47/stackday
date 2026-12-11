"use client";

import { NotDeployed } from "@/components/not-deployed";
import { AssetSelect } from "@/components/asset-select";
import { CollateralBasket, type Tab } from "@/components/collateral-basket";
import { useSearchParams } from "next/navigation";
import { Suspense, useState, type ReactNode } from "react";
import { useViewer } from "@/components/providers";
import { useAccountState } from "@/lib/useAccount";
import { Badge, Button, Card, Field, NotLoaded, PageHeader, Row, Select, TxStatus, cx } from "@/components/ui";
import { payrollAbi, vaultAbi } from "@/lib/abis";
import { ADDR, ASSETS, BORROWABLE, ZERO, assetByToken } from "@/lib/contracts";
import { fmtAsset, fmtHealth, fmtPct, fmtUsdc, parseAmount } from "@/lib/format";
import { usePortfolio, type Portfolio } from "@/lib/usePortfolio";
import { useTx } from "@/lib/useTx";

/**
 * Reads ?tab=repay or ?tab=collateral so links can open the panel on that action. Until the link is read (the
 * Suspense fallback), the panel shows a placeholder instead of the Borrow tab, so ?tab=repay does not jump.
 */
function BasketFromUrl({ p, head }: { p: Portfolio; head: ReactNode }) {
  const q = useSearchParams().get("tab");
  const tab: Tab = q === "repay" ? "repay" : q === "collateral" || q === "lock" ? "lock" : "borrow";
  return <CollateralBasket key={tab} p={p} head={head} initialTab={tab} />;
}

/** No lending market on this network (the Base mainnet placeholder): nothing to show, and no crash on build. */
export default function BorrowPageGate() {
  if (BORROWABLE.length === 0) return <NotDeployed />;
  return <BorrowPage />;
}

function BorrowPage() {
  const personal = useAccountState().mode === "personal";
  const viewer = useViewer();
  const p = usePortfolio(viewer.address);
  const tx = useTx();
  const me = viewer.address;
  const [symbol, setSymbol] = useState(ASSETS[0].symbol);
  const [ruleSymbol, setRuleSymbol] = useState(BORROWABLE[0].symbol);
  const [withdrawAmt, setWithdrawAmt] = useState("");
  const [share, setShare] = useState("50");
  const [threshold, setThreshold] = useState("1.5");

  const pos = p.positions.find((x) => x.asset.symbol === symbol) ?? p.positions[0];
  const asset = pos.asset;
  const vault = p.vault;
  const totalHeld = pos.idle + pos.collateral;
  const withdraw = parseAmount(withdrawAmt, asset.decimals);
  const rule = p.emergencyRule;
  const ruleAsset = assetByToken(rule?.asset);
  const ruleToken = (BORROWABLE.find((a) => a.symbol === ruleSymbol) ?? BORROWABLE[0]).token;
  // Whole or decimal percent only; anything else (letters, "-5") is 0 and keeps Save disabled.
  const ruleBps = /^\d{1,3}(\.\d{1,2})?$/.test(share.trim()) ? Math.round(Number(share.trim()) * 100) : 0;

  async function doWithdraw() {
    if (!vault || !me) return;
    const ok = await tx.run(
      [{ label: `Withdraw ${asset.name} to your wallet`, address: vault, abi: vaultAbi, functionName: "withdraw", args: [asset.token, withdraw, me] }],
      `${asset.name} sent to your wallet.`,
    );
    if (ok) setWithdrawAmt("");
  }

  const saveRule = (off: boolean) =>
    tx.run(
      [
        {
          label: off ? "Turn off the emergency rule" : "Save the emergency rule",
          address: ADDR.payroll,
          abi: payrollAbi,
          functionName: "setEmergencyRule",
          args: off ? [ZERO, 0, 0n] : [ruleToken, ruleBps, BigInt(Math.round(Number(threshold) * 100)) * 10n ** 16n],
        },
      ],
      off ? "Emergency rule turned off." : "Emergency rule saved.",
    );

  const head = <PageHeader title="Borrow" lead="USDC against your vault." aside={<Badge>Variable rate</Badge>} />;

  return (
    <>
      {/* One error banner for the page: the basket's LoadError (it also covers the Withdraw card's numbers). */}
      {/* Without a wallet the panel still shows, turned off, so people can see how borrowing works. */}
      <Suspense fallback={<CollateralBasket p={p} head={head} tabPending />}>
        <BasketFromUrl p={p} head={head} />
      </Suspense>

      {/* Personal accounts show only Take assets out: keep it in the left column, in line with the figures above. */}
      <div className={cx("grid gap-6", personal ? "lg:grid-cols-[minmax(0,1fr)_384px] lg:gap-x-8" : "lg:grid-cols-2")}>
        <Card title="Take assets out" tip="Sends assets to your wallet. Locked assets are released only as far as your loan allows.">
          <AssetSelect
            label="Asset"
            assets={p.positions.map((x) => x.asset)}
            value={symbol}
            onChange={setSymbol}
            detail={(a) => {
              const debt = p.positions.find((x) => x.asset.symbol === a.symbol)?.debt ?? 0n;
              return debt > 0n ? <span className="text-warn">Loan ${fmtUsdc(debt)}</span> : null;
            }}
          />
          <div className="mt-3">
            <Row label="In your vault">
              {pos.known && me ? `${fmtAsset(pos.idle, asset.decimals)} free, ${fmtAsset(pos.collateral, asset.decimals)} locked` : <NotLoaded />}
            </Row>
            {pos.debt > 0n && (
              <Row label={`Loan against ${asset.name}`}>
                ${fmtUsdc(pos.debt)} · health {fmtHealth(pos.health)}
              </Row>
            )}
          </div>
          <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_auto_auto] sm:items-end">
            <Field
              label={`Withdraw ${asset.name}`}
              inputMode="decimal"
              placeholder="0.0"
              suffix={asset.symbol}
              value={withdrawAmt}
              onChange={(e) => setWithdrawAmt(e.target.value)}
            />
            <Button variant="ghost" disabled={!pos.known || (pos.debt > 0n ? pos.idle : totalHeld) === 0n} onClick={() => setWithdrawAmt(fmtAsset(pos.debt > 0n ? pos.idle : totalHeld, asset.decimals, asset.decimals).replace(/,/g, ""))}>
              Max
            </Button>
            <Button variant="secondary" disabled={!viewer.canAct || !pos.known || !vault || withdraw === 0n || withdraw > totalHeld || tx.state.busy} onClick={doWithdraw}>
              Withdraw
            </Button>
          </div>
          {pos.debt > 0n && (
            <p className="mt-2 text-xs text-muted">With a loan open, you can withdraw only what the loan allows. Repay first to take everything.</p>
          )}
          <TxStatus state={tx.state} />
        </Card>

        {!personal && (
          <Card
            title="Emergency rule"
            tip="On payday, if this loan's health is at or below your threshold, this share of the salary buys its collateral. It acts only when a salary is claimed."
            badge={rule && ruleAsset ? <Badge tone={p.emergencyActive ? "warn" : "neutral"}>{p.emergencyActive ? "Active" : "Not triggered"}</Badge> : undefined}
          >
            {/* One reserved line, so the form below does not move when the rule loads or fails to. */}
            <p className={cx("mb-3 min-h-5 text-[13px]", rule && ruleAsset ? "text-ink-soft" : "text-muted")}>
              {rule && ruleAsset ? (
                <>
                  Rule: {ruleAsset.name} health ≤ {fmtHealth(rule.threshold)} → {fmtPct(rule.bps)} of salary
                </>
              ) : !me ? (
                "Connect a wallet to see your rule."
              ) : !p.known.emergency ? (
                "Could not load your current rule."
              ) : (
                "No rule set."
              )}
            </p>
            <div className="grid items-end gap-3 sm:grid-cols-2 xl:grid-cols-[1fr_1fr_96px]">
              <Select
                label="Protect the loan on"
                value={ruleSymbol}
                onChange={setRuleSymbol}
                options={BORROWABLE.map((a) => ({ value: a.symbol, label: a.name }))}
              />
              <Select
                label="Health at or below"
                value={threshold}
                onChange={setThreshold}
                options={[
                  { value: "1.25", label: "1.25 (late)" },
                  { value: "1.5", label: "1.50 (balanced)" },
                  { value: "2", label: "2.00 (early)" },
                ]}
              />
              <Field label="Salary share" inputMode="numeric" suffix="%" value={share} onChange={(e) => setShare(e.target.value)} />
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button disabled={!viewer.canAct || ruleBps <= 0 || ruleBps > 10000 || tx.state.busy} onClick={() => saveRule(false)}>
                Save rule
              </Button>
              {rule && (
                <Button variant="secondary" disabled={!viewer.canAct || tx.state.busy} onClick={() => saveRule(true)}>
                  Turn off
                </Button>
              )}
            </div>
          </Card>
        )}
      </div>
    </>
  );
}
