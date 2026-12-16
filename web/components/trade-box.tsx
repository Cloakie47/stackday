"use client";

import { useEffect, useId, useRef } from "react";
import { formatUnits } from "viem";
import type { Address } from "@/lib/contracts";
import { assetForUsdc, assetValue, fmtAsset, fmtPrice, fmtUsdc, parseAmount, parseUsdc, usdcInput } from "@/lib/format";
import type { RankedRoute } from "@/lib/routes/core";
import type { Position } from "@/lib/usePortfolio";
import { AssetSelect } from "./asset-select";
import { LimitedSources, RouteReviewRows, RouteRows, routesTip, useRoutes } from "./route-picker";
import { WalletButton } from "./shell";
import { AssetIcon, Badge, Button, Empty, FillAmount, InfoTip, Known, NotLoaded, Notice, Segmented, Skeleton, TxStatus, buttonClass, cx } from "./ui";

/**
 * Buy or sell once through an aggregator route, in one fixed box (Base mainnet): the trade on the left, the routes on
 * the right, each scrolling inside the box so the sections below never move. Picking a route only marks it; "Review"
 * builds, checks and simulates it (useRoutes), and only then can the person sign. Same checks as the Pay page's
 * route card.
 */

type Props = {
  positions: Position[];
  pos: Position;
  onSymbol: (symbol: string) => void;
  vault: Address | undefined;
  account: Address | undefined;
  walletUsdc: bigint;
  walletKnown: boolean;
  canAct: boolean;
  /** Another transaction on the page is running (creating the vault). */
  busy: boolean;
  createVault: () => void;
  side: "buy" | "sell";
  onSide: (s: "buy" | "sell") => void;
  amt: string;
  onAmt: (v: string) => void;
  sellAmt: string;
  onSellAmt: (v: string) => void;
};

const MIN_BUY = 1_000_000n;
const MAX_BUY = 10_000_000_000n;

export function TradeBox(props: Props) {
  const { positions, pos, onSymbol, vault, account, walletUsdc, walletKnown, canAct, busy, createVault, side, onSide, amt, onAmt, sellAmt, onSellAmt } = props;
  const asset = pos.asset;
  const selling = side === "sell";
  const amount = parseUsdc(amt);
  const sellAmount = parseAmount(sellAmt, asset.decimals);
  // Only what sits in the vault unlocked can be sold; locked holdings back a loan.
  const sellTooMuch = pos.known && sellAmount > pos.idle;
  const overWallet = walletKnown && amount > walletUsdc;
  const outOfRange = amount > 0n && (amount < MIN_BUY || amount > MAX_BUY);
  // Quotes are only asked for when the trade could go through (the services' free limits are small).
  const enabled = !!vault && (selling ? sellAmount > 0n && !sellTooMuch : amount > 0n && amount <= walletUsdc);
  const tradeAmount = selling ? sellAmount : amount;

  const rt = useRoutes({
    asset,
    amount: tradeAmount,
    vault,
    account,
    side,
    enabled,
    onDone: () => (selling ? onSellAmt("") : onAmt("")),
  });
  const { list, listError, loading, checking, note, tx, review, pickedRoute, age, fmtIn, fmtOut } = rt;
  const routes = list?.routes ?? [];
  const selectedId = rt.picked ?? routes.find((r) => r.best)?.id ?? routes[0]?.id;
  const selected = routes.find((r) => r.id === selectedId);
  const reviewing = !!review && !!pickedRoute;

  // Focus follows the view: into the review when it opens, back to the Review button when it closes.
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  const wasReviewing = useRef(false);
  useEffect(() => {
    if (reviewing && !wasReviewing.current) reviewHeading.current?.focus();
    if (!reviewing && wasReviewing.current) reviewButton.current?.focus();
    wasReviewing.current = reviewing;
  }, [reviewing]);

  const payId = useId();
  const locked = tx.busy || checking || busy;

  // ---- left panel, the trade
  const assetChip = (
    <AssetSelect
      variant="chip"
      label="Asset"
      assets={positions.map((x) => x.asset)}
      value={asset.symbol}
      onChange={onSymbol}
      detail={(a) => `$${fmtPrice(positions.find((x) => x.asset.symbol === a.symbol)?.price)}`}
    />
  );
  const usdcChip = (
    <span className="flex h-10 shrink-0 items-center gap-2 rounded-full border border-line bg-surface pl-1.5 pr-3 text-sm font-semibold">
      <AssetIcon icon="USDC" size={24} />
      USDC
    </span>
  );

  const youGet = (() => {
    if (selected) return { big: fmtOut(BigInt(selected.out)).replace(/ \S+$/, ""), sub: `With ${selected.toolName}${selected.via ? ` via ${selected.via}` : ""}${!selling && selected.valueUsdc ? `, worth about $${fmtUsdc(BigInt(selected.valueUsdc))}` : ""}` };
    if (enabled && loading) return { big: null, sub: "Finding routes" };
    if (!selling && amount > 0n && pos.price) return { big: `≈ ${fmtAsset(assetForUsdc(amount, pos.price, asset.decimals), asset.decimals)}`, sub: "At the market price, before route fees" };
    if (selling && sellAmount > 0n && pos.price) return { big: `≈ ${fmtUsdc(assetValue(sellAmount, pos.price, asset.decimals))}`, sub: "At the market price, before route fees" };
    return { big: "0", sub: "" };
  })();

  const form = (
    <>
      <Segmented
        ariaLabel="Buy or sell"
        value={side}
        onChange={onSide}
        options={[
          { value: "buy", label: "Buy" },
          { value: "sell", label: "Sell" },
        ]}
      />

      <div className="mt-4 rounded-xl border border-line bg-popover p-3.5">
        <label htmlFor={payId} className="text-[13px] text-ink-soft">
          {selling ? "You sell" : "You pay"}
        </label>
        <div className="mt-1 flex items-center gap-3">
          <input
            id={payId}
            inputMode="decimal"
            autoComplete="off"
            placeholder="0"
            value={selling ? sellAmt : amt}
            onChange={(e) => (selling ? onSellAmt(e.target.value) : onAmt(e.target.value))}
            className="min-w-0 flex-1 bg-transparent font-display text-[28px] font-light tabular-nums text-ink outline-none placeholder:text-muted"
          />
          {selling ? assetChip : usdcChip}
        </div>
        <p className="mt-1.5 text-xs tabular-nums text-muted">
          {selling ? (
            <>
              {sellAmount > 0n && pos.price ? `≈ $${fmtUsdc(assetValue(sellAmount, pos.price, asset.decimals))} at the market price. ` : ""}
              Unlocked in your vault:{" "}
              {pos.known ? (
                <FillAmount onFill={() => onSellAmt(formatUnits(pos.idle, asset.decimals))} label={`Sell all unlocked ${asset.symbol}`}>
                  {fmtAsset(pos.idle, asset.decimals)} {asset.symbol}
                </FillAmount>
              ) : (
                <NotLoaded />
              )}
            </>
          ) : (
            <>
              Wallet:{" "}
              {walletKnown ? (
                <FillAmount onFill={() => onAmt(usdcInput(walletUsdc))} label="Use all USDC in your wallet">
                  ${fmtUsdc(walletUsdc)}
                </FillAmount>
              ) : (
                <NotLoaded />
              )}
            </>
          )}
        </p>
      </div>
      {selling && sellTooMuch && (
        <p className="mt-2 text-xs text-danger">
          That is more than you hold unlocked in your vault.{pos.collateral > 0n ? " Locked holdings back your loan: unlock them on Borrow first." : ""}
        </p>
      )}
      {!selling && overWallet && <p className="mt-2 text-xs text-danger">Not enough USDC in your wallet.</p>}
      {!selling && !overWallet && outOfRange && <p className="mt-2 text-xs text-danger">Enter an amount from 1 to 10,000 USDC.</p>}

      <div aria-hidden className="-my-2 flex justify-center">
        <span className="relative z-10 flex h-8 w-8 items-center justify-center rounded-full border border-line bg-surface text-icon-quiet">
          <svg viewBox="0 0 20 20" className="h-4 w-4">
            <path d="M10 4v12m0 0l-4.5-4.5M10 16l4.5-4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </span>
      </div>

      <div className="rounded-xl border border-line bg-popover p-3.5">
        <span className="text-[13px] text-ink-soft">{selected ? "You get, estimated" : "You get"}</span>
        <div className="mt-1 flex items-center gap-3">
          <div className="min-w-0 flex-1 truncate font-display text-[28px] font-light tabular-nums text-ink" aria-live="polite">
            {youGet.big ?? <Skeleton className="h-8 w-32 rounded-lg" />}
          </div>
          {selling ? usdcChip : assetChip}
        </div>
        <p className="mt-1.5 min-h-4 text-xs text-muted">{youGet.sub}</p>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted">
        <span className="tabular-nums">
          In your vault: <Known known={pos.known}>{fmtAsset(pos.idle + pos.collateral, asset.decimals)}</Known> {asset.symbol}. Wallet: <Known known={walletKnown}>{fmtUsdc(walletUsdc)}</Known> USDC.
        </span>
        {!asset.borrowable && (
          <span className="inline-flex items-center gap-1">
            <Badge>Invest only</Badge>
            <InfoTip label="Invest only">No lending market yet, so you can&apos;t borrow against it.</InfoTip>
          </span>
        )}
      </div>
      {selling && account && !vault && <p className="mt-3 text-xs text-muted">You have no vault yet, so there is nothing to sell.</p>}
    </>
  );

  const reviewView = (
    <>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 ref={reviewHeading} tabIndex={-1} className="text-sm font-semibold text-ink outline-none">
          Review your {selling ? "sale" : "buy"}
        </h3>
        <Button variant="ghost" size="sm" onClick={rt.back} disabled={tx.busy}>
          Back
        </Button>
      </div>
      <RouteReviewRows rt={rt} asset={asset} amount={tradeAmount} />
    </>
  );

  // ---- the one action at the bottom of the left panel, always in view
  function action() {
    if (!account) return <WalletButton block />;
    if (!vault)
      return selling ? null : (
        <Button className="w-full" disabled={!canAct || busy} onClick={createVault}>
          Create your vault first
        </Button>
      );
    if (reviewing)
      return (
        <Button className="w-full" onClick={rt.buy} disabled={tx.busy || checking || !review?.check.ok}>
          {selling ? "Sell in my wallet" : "Buy in my wallet"}
        </Button>
      );
    let label = "Enter an amount";
    let go: RankedRoute | undefined;
    if (tradeAmount > 0n && !enabled) label = selling ? "More than you can sell" : overWallet ? "Not enough USDC" : "Enter an amount";
    else if (enabled && !rt.valid) label = "Enter 1 to 10,000 USDC";
    else if (checking) label = "Checking the route";
    else if (enabled && loading && !list) label = "Finding routes";
    else if (enabled && (listError || (list && routes.length === 0))) label = "No route found";
    else if (selected) {
      label = `Review ${selected.toolName} route`;
      go = selected;
    }
    return (
      <button type="button" ref={reviewButton} className={buttonClass("primary", "md", "w-full")} disabled={!go || locked || !canAct} onClick={() => go && rt.check(go)}>
        {label}
      </button>
    );
  }

  // ---- right panel, the routes
  let routesBody;
  if (!account) routesBody = <Empty>Connect a wallet to see routes.</Empty>;
  else if (!vault) routesBody = <Empty>{selling ? "Nothing to sell yet." : "Create your vault to see routes."}</Empty>;
  else if (!enabled || !rt.valid)
    routesBody = <Empty>{selling ? "Enter an amount to sell to see routes." : "Enter an amount from 1 to 10,000 USDC to see routes."}</Empty>;
  else if (loading && !list)
    routesBody = (
      <div className="grid gap-2">
        <Skeleton className="h-[72px] rounded-xl" />
        <Skeleton className="h-[72px] rounded-xl" />
        <Skeleton className="h-[72px] rounded-xl" />
      </div>
    );
  else if (listError) routesBody = <Notice tone="warn">{listError}</Notice>;
  else if (list && routes.length === 0) routesBody = <Notice tone="warn">No service offered a route for this amount. Try another amount or refresh.</Notice>;
  else
    routesBody = (
      <>
        <RouteRows rt={rt} asset={asset} layout="list" selectedId={selectedId} onSelect={(r) => rt.select(r.id)} />
        <LimitedSources rt={rt} />
      </>
    );

  return (
    <section
      aria-label={selling ? `Sell ${asset.name}` : `Buy ${asset.name}`}
      className="grid min-w-0 grid-cols-[minmax(0,1fr)] overflow-hidden rounded-[18px] border border-line bg-surface shadow-card lg:h-[600px] lg:grid-cols-[400px_minmax(0,1fr)]"
    >
      <div className="flex min-h-0 min-w-0 flex-col">
        <div className="min-h-0 flex-1 p-4 sm:p-5 lg:overflow-y-auto">
          {reviewing ? reviewView : form}
          <div aria-live="polite">
            {checking && <p className="mt-3 text-[13px] text-muted">Building the route and checking it before you sign.</p>}
          </div>
          {note && (
            <div className="mt-3">
              <Notice tone="warn">{note}</Notice>
            </div>
          )}
        </div>
        <div className="border-t border-line-soft p-4 sm:px-5">
          {action()}
          <TxStatus state={tx} />
        </div>
      </div>

      <div className="flex min-h-0 min-w-0 flex-col border-t border-line-soft lg:border-l lg:border-t-0">
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-4 sm:px-5">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold text-ink">
            Routes
            <InfoTip label="Routes">{routesTip(selling)}</InfoTip>
          </h3>
          <Button variant="secondary" size="sm" onClick={rt.load} disabled={loading || !rt.valid || tx.busy}>
            {loading ? "Loading" : "Refresh"}
          </Button>
        </div>
        <p className="min-h-5 px-4 pt-1 text-xs text-muted sm:px-5" aria-live="polite">
          {list ? `${routes.length} routes for ${fmtIn(tradeAmount)}, quoted ${age} s ago. Estimates include each service's own fees.` : ""}
        </p>
        <div className={cx("min-h-0 flex-1 overflow-y-auto px-3 pb-4 pt-2 sm:px-4", "max-h-[420px] lg:max-h-none")}>{routesBody}</div>
      </div>
    </section>
  );
}
