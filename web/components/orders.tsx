"use client";

import { useEffect, useMemo, useState } from "react";
import { erc20Abi } from "viem";
import { useReadContract, useReadContracts } from "wagmi";
import { AssetSelect } from "@/components/asset-select";
import { useViewer } from "@/components/providers";
import { AssetIcon, Badge, Button, Card, Empty, Field, FillAmount, MockBadge, Notice, Segmented, Select, TxStatus } from "@/components/ui";
import { limitOrdersAbi, vaultAbi } from "@/lib/abis";
import { vaultBatch } from "@/lib/batch";
import { ADDR, ASSETS, LIMIT_ORDERS, type Address, type Asset } from "@/lib/contracts";
import { fmtAsset, fmtPrice, fmtUsdc, parseAmount, parseUsdc, until } from "@/lib/format";
import {
  DEFAULT_SLIPPAGE_BPS,
  KIND,
  MAX_GAIN_PCT,
  MIN_GAIN_PCT,
  STATE,
  STATE_LABEL,
  TAKE_PROFIT_PRESETS,
  approveExactCall,
  buyFloor,
  cancelCall,
  describe,
  expiryFrom,
  isLive,
  legFloor,
  needOf,
  needs,
  placeLimitBuyCall,
  placeLimitSellCall,
  placeTakeProfitCall,
  priceToWad,
  runCalls,
  sellFloor,
  syncApprovals,
  targetFor,
  toOrder,
  valueAt,
  type Order,
} from "@/lib/orders";
import { usePortfolio, type Position } from "@/lib/usePortfolio";
import { useTx, type Call } from "@/lib/useTx";

type Tab = "buy" | "sell" | "tp";

const SLIPPAGE_OPTIONS = [
  { value: "50", label: "0.5%" },
  { value: "100", label: "1% (default)" },
  { value: "200", label: "2%" },
  { value: "500", label: "5% (most allowed)" },
];
const EXPIRY_OPTIONS = [
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days (longest)" },
];

const assetOf = (token: Address): Asset | undefined => ASSETS.find((a) => a.token.toLowerCase() === token.toLowerCase());

/**
 * Orders on Invest (issue #109): limit buy, limit sell and take profit through src/LimitOrders.sol.
 * Kept in its own component so other work on the Invest page does not collide with it. Renders nothing until
 * the contract is deployed (LIMIT_ORDERS undefined).
 */
export function OrdersSection() {
  if (!LIMIT_ORDERS) return null;
  return <Orders lo={LIMIT_ORDERS} />;
}

function Orders({ lo }: { lo: Address }) {
  const viewer = useViewer();
  const me = viewer.address;
  const p = usePortfolio(me);
  const tx = useTx();
  const [tab, setTab] = useState<Tab>("buy");
  const [symbol, setSymbol] = useState(ASSETS[0].symbol);
  const [amt, setAmt] = useState("");
  const [limit, setLimit] = useState("");
  const [slip, setSlip] = useState(String(DEFAULT_SLIPPAGE_BPS));
  const [days, setDays] = useState("30");
  const [gain, setGain] = useState("50");
  const [customGain, setCustomGain] = useState("");
  const [startMode, setStartMode] = useState<"today" | "custom">("today");
  const [customStart, setCustomStart] = useState("");
  const [excluded, setExcluded] = useState<Record<string, boolean>>({});
  const [now, setNow] = useState(0);

  useEffect(() => {
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    tick();
    const id = setInterval(tick, 10_000);
    return () => clearInterval(id);
  }, []);

  // ---- read the person's orders straight from the contract (no database)
  const idsQ = useReadContract({ address: lo, abi: limitOrdersAbi, functionName: "ordersOf", args: me ? [me] : undefined, query: { enabled: !!me, refetchInterval: 10_000 } });
  const ids = useMemo(() => ((idsQ.data as readonly bigint[] | undefined) ?? []).slice().reverse().slice(0, 50), [idsQ.data]);
  const detailQ = useReadContracts({
    contracts: ids.flatMap((id) => [
      { address: lo, abi: limitOrdersAbi, functionName: "getOrder", args: [id] } as const,
      { address: lo, abi: limitOrdersAbi, functionName: "stateOf", args: [id] } as const,
      { address: lo, abi: limitOrdersAbi, functionName: "legsOf", args: [id] } as const,
      { address: lo, abi: limitOrdersAbi, functionName: "soldMask", args: [id] } as const,
      { address: lo, abi: limitOrdersAbi, functionName: "takeProfitValue", args: [id] } as const,
    ]),
    query: { enabled: ids.length > 0, refetchInterval: 10_000 },
  });
  const orders: (Order & { value?: bigint })[] = useMemo(() => {
    const d = detailQ.data;
    if (!d) return [];
    return ids.flatMap((id, i) => {
      const [o, s, l, m, v] = d.slice(i * 5, i * 5 + 5);
      if (o?.status !== "success" || s?.status !== "success" || l?.status !== "success" || m?.status !== "success") return [];
      const order = toOrder(id, o.result as Parameters<typeof toOrder>[1], Number(s.result), l.result as Parameters<typeof toOrder>[3], m.result as bigint);
      return [{ ...order, value: v?.status === "success" ? (v.result as bigint) : undefined }];
    });
  }, [detailQ.data, ids]);
  const loaded = !me || (idsQ.isSuccess && (ids.length === 0 || detailQ.isSuccess));

  // ---- allowances to LimitOrders and the test desk's reserve
  const tokens: Address[] = useMemo(() => [ADDR.usdc, ...ASSETS.map((a) => a.token)], []);
  const allowQ = useReadContracts({
    contracts: [
      ...tokens.map((t) => ({ address: t, abi: erc20Abi, functionName: "allowance", args: [me!, lo] }) as const),
      ...(ADDR.sellDesk ? [{ address: ADDR.usdc, abi: erc20Abi, functionName: "balanceOf", args: [ADDR.sellDesk] } as const] : []),
    ],
    query: { enabled: !!me, refetchInterval: 10_000 },
  });
  const allowance = (t: Address): bigint | undefined => {
    const i = tokens.findIndex((x) => x.toLowerCase() === t.toLowerCase());
    const r = allowQ.data?.[i];
    return r?.status === "success" ? (r.result as bigint) : undefined;
  };
  const deskQ = allowQ.data?.[tokens.length];
  const deskReserve = deskQ?.status === "success" ? (deskQ.result as bigint) : undefined;

  const openNeeds = useMemo(() => needs(orders, ADDR.usdc), [orders]);
  const vault = p.vault;

  // ---- form values
  const pos = p.positions.find((x) => x.asset.symbol === symbol) ?? p.positions[0];
  const asset = pos.asset;
  const slipBps = Number(slip);
  const limitWad = priceToWad(parseAmount(limit, 8));
  const expiresAt = expiryFrom(now, Number(days));
  const usdcIn = parseUsdc(amt);
  const sellAmount = parseAmount(amt, asset.decimals);
  const freeInWallet = (x: Position) => {
    const n = needOf(openNeeds, x.asset.token);
    return x.wallet > n ? x.wallet - n : 0n;
  };
  const sellable = freeInWallet(pos) + pos.idle; // never locked collateral

  function pickAsset(s: string) {
    setSymbol(s);
    setLimit("");
    setAmt("");
  }
  const priceNow = pos.price;
  const useNow = () => priceNow && setLimit(fmtPrice(priceNow).replace(/,/g, ""));

  // ---- take profit legs: every free holding (vault idle + wallet not already in an order), never collateral
  const tpRows = p.positions
    .map((x) => ({ pos: x, amount: x.idle + freeInWallet(x) }))
    .filter((r) => r.amount > 0n && r.pos.price);
  const tpLegs = tpRows.filter((r) => !excluded[r.pos.asset.symbol]);
  const legValue = (r: (typeof tpRows)[number]) => valueAt(r.amount, priceToWad(r.pos.price!), r.pos.asset.decimals);
  const todayValue = tpLegs.reduce((a, r) => a + legValue(r), 0n);
  const gainPct = gain === "custom" ? Number(customGain) : Number(gain);
  const gainOk = Number.isFinite(gainPct) && gainPct >= MIN_GAIN_PCT && gainPct <= MAX_GAIN_PCT;
  const start = startMode === "today" ? todayValue : parseUsdc(customStart);
  const target = gainOk && start > 0n ? targetFor(start, gainPct) : 0n;
  const alreadyReached = target > 0n && target <= todayValue;
  const lockedSomewhere = p.positions.some((x) => x.collateral > 0n);

  // ---- actions
  function approvalsAfter(extra: { token: Address; amount: bigint }[]): Call[] {
    const after = new Map(openNeeds);
    for (const e of extra) after.set(e.token.toLowerCase(), needOf(after, e.token) + e.amount);
    return syncApprovals(lo, extra.map((e) => e.token), after, allowance, (t, total) => {
      const a = assetOf(t);
      return a ? `Allow your orders to sell up to ${fmtAsset(total, a.decimals)} ${a.symbol}` : `Allow your orders to spend up to ${fmtUsdc(total)} USDC`;
    });
  }

  async function placeBuy() {
    const calls = [...approvalsAfter([{ token: ADDR.usdc, amount: usdcIn }]), placeLimitBuyCall(lo, asset, usdcIn, limitWad, slipBps, expiresAt)];
    if (await tx.run(calls, "Limit buy placed. It runs when the trigger runs and the price is at or below your limit.")) setAmt("");
  }

  async function placeSell() {
    if (!me) return;
    const short = sellAmount > freeInWallet(pos) ? sellAmount - freeInWallet(pos) : 0n;
    const calls: Call[] = [];
    if (short > 0n && vault) calls.push({ label: `Take ${asset.symbol} out of your vault into your wallet`, address: vault, abi: vaultAbi, functionName: "withdraw", args: [asset.token, short, me] });
    calls.push(...approvalsAfter([{ token: asset.token, amount: sellAmount }]), placeLimitSellCall(lo, asset, sellAmount, limitWad, slipBps, expiresAt));
    if (await tx.run(calls, "Limit sell placed. It runs when the trigger runs and the price is at or above your limit.")) setAmt("");
  }

  async function placeTakeProfit() {
    if (!me) return;
    const calls: Call[] = [];
    if (vault)
      for (const r of tpLegs)
        if (r.pos.idle > 0n)
          calls.push({ label: `Take ${r.pos.asset.symbol} out of your vault`, address: vault, abi: vaultAbi, functionName: "withdraw", args: [r.pos.asset.token, r.pos.idle, me] });
    const batched = vault ? vaultBatch(vault, calls, "Take the holdings out of your vault into your wallet") : calls;
    const all = [
      ...batched,
      ...approvalsAfter(tpLegs.map((r) => ({ token: r.pos.asset.token, amount: r.amount }))),
      placeTakeProfitCall(lo, tpLegs.map((r) => ({ asset: r.pos.asset, amount: r.amount })), gainPct, startMode === "today" ? 0n : start, slipBps, expiresAt),
    ];
    await tx.run(all, `Take profit placed. It sells when these holdings are worth ${fmtUsdc(target)} USDC.`);
  }

  function tokensOf(o: Order): Address[] {
    if (o.kind === KIND.LimitBuy) return [ADDR.usdc];
    if (o.kind === KIND.LimitSell) return [o.asset];
    return o.legs.map((l) => l.asset);
  }

  async function cancel(o: Order) {
    // Cancel, then set each approval down to what the orders still open need.
    const after = needs(orders.filter((x) => x.id !== o.id), ADDR.usdc);
    const approvals = syncApprovals(lo, tokensOf(o), after, allowance, (t, total) => `Lower the approval to ${total === 0n ? "zero" : "what your other orders need"}`);
    await tx.run([cancelCall(lo, o.id), ...approvals], "Order cancelled. Nothing was sold or bought.");
  }

  async function cancelAll() {
    const approvals = tokens.filter((t) => (allowance(t) ?? 0n) > 0n).map((t) => approveExactCall(t, lo, 0n, "Set the approval to zero"));
    await tx.run([{ label: "Cancel every order", address: lo, abi: limitOrdersAbi, functionName: "cancelAll", args: [] }, ...approvals], "Every order cancelled.");
  }

  const runNow = (o: Order) => tx.run(runCalls(lo, o), "Order ran. The result is in your vault.");

  // Holdings left in the wallet that no open order needs (after a cancel or an expiry): offer to put them back.
  const strays = orders.length > 0 && vault ? p.positions.filter((x) => freeInWallet(x) > 0n) : [];
  async function backToVault(x: Position) {
    if (!vault) return;
    const amount = freeInWallet(x);
    const approval = await tx.withApproval(x.asset.token, vault, amount, `Allow your vault to take the ${x.asset.symbol}`);
    await tx.run([...approval, { label: `Move ${x.asset.symbol} back into your vault`, address: vault, abi: vaultAbi, functionName: "depositStock", args: [x.asset.token, amount] }], `${x.asset.symbol} is back in your vault.`);
  }

  const busy = tx.state.busy || !viewer.canAct;
  const limitOk = limitWad > 0n;
  const buyFloorNow = limitOk ? buyFloor(usdcIn, limitWad, asset.decimals, slipBps) : 0n;
  const sellFloorNow = limitOk ? sellFloor(sellAmount, limitWad, asset.decimals, slipBps) : 0n;
  const priceWadNow = priceNow ? priceToWad(priceNow) : 0n;

  return (
    <Card title="Orders" tip="Limit buys, limit sells and take profit. The order sits on chain; your USDC or holdings stay in your wallet until it runs." badge={<MockBadge>Mock prices and sell desk</MockBadge>}>
      <Segmented<Tab>
        ariaLabel="Order type"
        value={tab}
        onChange={setTab}
        options={[
          { value: "buy", label: "Limit buy" },
          { value: "sell", label: "Limit sell" },
          { value: "tp", label: "Take profit" },
        ]}
      />

      <div className="mt-4 rounded-2xl border border-line bg-popover p-4">
        {tab !== "tp" && (
          <>
            <AssetSelect label="Asset" assets={p.positions.map((x) => x.asset)} value={symbol} onChange={pickAsset} detail={(a) => `$${fmtPrice(p.positions.find((x) => x.asset.symbol === a.symbol)?.price)}`} />
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              {tab === "buy" ? (
                <Field label="Spend" inputMode="decimal" placeholder="0.00" suffix="USDC" value={amt} onChange={(e) => setAmt(e.target.value)} hint={<>Wallet: ${fmtUsdc(p.walletUsdc)}. It stays there until the order runs.</>} />
              ) : (
                <Field
                  label="Sell"
                  inputMode="decimal"
                  placeholder="0"
                  suffix={asset.symbol}
                  value={amt}
                  onChange={(e) => setAmt(e.target.value)}
                  hint={
                    <>
                      Free to sell:{" "}
                      <FillAmount onFill={() => setAmt(fmtAsset(sellable, asset.decimals, asset.decimals).replace(/,/g, ""))}>
                        {fmtAsset(sellable, asset.decimals)} {asset.symbol}
                      </FillAmount>{" "}
                      (vault and wallet, never locked collateral)
                    </>
                  }
                />
              )}
              <Field
                label={tab === "buy" ? "Buy at or below" : "Sell at or above"}
                inputMode="decimal"
                placeholder="0.00"
                suffix="USD"
                value={limit}
                onChange={(e) => setLimit(e.target.value)}
                hint={
                  <>
                    Price now: <FillAmount onFill={useNow}>${fmtPrice(priceNow)}</FillAmount> (mock feed)
                  </>
                }
              />
              <Select label="Slippage" value={slip} onChange={setSlip} options={SLIPPAGE_OPTIONS} tip="Sets your floor once, when you place the order. The oracle never changes it." />
              <Select label="Expires after" value={days} onChange={setDays} options={EXPIRY_OPTIONS} />
            </div>
            {limitOk && (tab === "buy" ? usdcIn > 0n : sellAmount > 0n) && (
              <p className="mt-3 text-[13px] text-ink-soft">
                {tab === "buy"
                  ? `Buys ${asset.name} with ${fmtUsdc(usdcIn)} USDC when the price is at or below $${limit}. You get at least ${fmtAsset(buyFloorNow, asset.decimals)} ${asset.symbol}, into your vault.`
                  : `Sells ${fmtAsset(sellAmount, asset.decimals)} ${asset.symbol} when the price is at or above $${limit}. You get at least ${fmtUsdc(sellFloorNow)} USDC, into your vault.`}
              </p>
            )}
            {tab === "buy" && limitOk && priceWadNow > 0n && priceWadNow <= limitWad && <p className="mt-2 text-xs text-warn">The price is already at or below your limit, so it can run on the next trigger.</p>}
            {tab === "sell" && limitOk && priceWadNow > 0n && priceWadNow >= limitWad && <p className="mt-2 text-xs text-warn">The price is already at or above your limit, so it can run on the next trigger.</p>}
            {tab === "sell" && sellAmount > sellable && <p className="mt-2 text-xs text-danger">More than you hold free (locked collateral cannot be sold here).</p>}
            {tab === "buy" && usdcIn > 0n && usdcIn < 1_000_000n && <p className="mt-2 text-xs text-danger">The smallest order is 1 USDC.</p>}
            {tab === "sell" && (
              <p className="mt-2 text-xs text-muted">
                The {asset.symbol} moves from your vault to your wallet now and stays there until it sells; while there it is not collateral. The test sell desk pays the feed price minus 0.5%
                {deskReserve !== undefined ? ` and holds ${fmtUsdc(deskReserve)} test USDC right now` : ""}, so larger sells wait until it is topped up.
              </p>
            )}
            <Button
              className="mt-3 w-full"
              disabled={busy || !limitOk || (tab === "buy" ? usdcIn < 1_000_000n : sellAmount === 0n || sellAmount > sellable)}
              onClick={tab === "buy" ? placeBuy : placeSell}
            >
              {tab === "buy" ? `Place limit buy` : `Place limit sell`}
            </Button>
          </>
        )}

        {tab === "tp" && (
          <>
            {tpRows.length === 0 ? (
              <Empty>No free holdings to protect yet. Buy something first.</Empty>
            ) : (
              <>
                <p className="text-[13px] text-ink-soft">Sells these exact holdings when, together, they are worth your target at oracle prices. Later buys never move the target.</p>
                <div className="mt-3 divide-y divide-line-soft">
                  {tpRows.map((r) => {
                    const on = !excluded[r.pos.asset.symbol];
                    const v = legValue(r);
                    return (
                      <label key={r.pos.asset.symbol} className="flex cursor-pointer items-center justify-between gap-3 py-2">
                        <span className="flex items-center gap-2">
                          <input type="checkbox" checked={on} onChange={() => setExcluded((e) => ({ ...e, [r.pos.asset.symbol]: on }))} />
                          <AssetIcon asset={r.pos.asset} size={24} />
                          <span className="text-[13px] tabular-nums">
                            {fmtAsset(r.amount, r.pos.asset.decimals)} {r.pos.asset.symbol}
                          </span>
                        </span>
                        <span className="text-xs text-muted tabular-nums">
                          ${fmtUsdc(v)} now · sells for at least ${fmtUsdc(legFloor(v, slipBps))}
                        </span>
                      </label>
                    );
                  })}
                </div>
                {lockedSomewhere && <p className="mt-2 text-xs text-muted">Locked collateral is not included.</p>}
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <Select
                    label="Sell when up"
                    value={gain}
                    onChange={setGain}
                    options={[...TAKE_PROFIT_PRESETS.map((g) => ({ value: String(g), label: `${g}%` })), { value: "custom", label: "Custom" }]}
                  />
                  {gain === "custom" && <Field label="Custom percent" inputMode="decimal" placeholder="25" suffix="%" value={customGain} onChange={(e) => setCustomGain(e.target.value)} hint={`Between ${MIN_GAIN_PCT}% and ${MAX_GAIN_PCT}%.`} />}
                  <Select
                    label="Start value"
                    value={startMode}
                    onChange={(v) => setStartMode(v as "today" | "custom")}
                    options={[
                      { value: "today", label: `Today's value ($${fmtUsdc(todayValue)})` },
                      { value: "custom", label: "A figure I choose" },
                    ]}
                    tip="Today's value is these amounts at today's oracle prices. Stackday does not know what you paid for holdings you sold or moved, so it never guesses a cost basis."
                  />
                  {startMode === "custom" && <Field label="Start value" inputMode="decimal" placeholder="0.00" suffix="USDC" value={customStart} onChange={(e) => setCustomStart(e.target.value)} />}
                  <Select label="Slippage" value={slip} onChange={setSlip} options={SLIPPAGE_OPTIONS} tip="Each holding's floor: its value today minus this share. A holding worth less than that when the target is reached waits instead of selling cheap." />
                  <Select label="Expires after" value={days} onChange={setDays} options={EXPIRY_OPTIONS} />
                </div>
                {target > 0n && (
                  <p className="mt-3 text-[13px] font-medium text-ink">
                    Sells when these holdings are worth {fmtUsdc(target)} USDC (start {fmtUsdc(start)} USDC + {gainPct}%).
                  </p>
                )}
                {alreadyReached && <p className="mt-2 text-xs text-danger">They are already worth that. Choose a higher start or percent.</p>}
                <p className="mt-2 text-xs text-muted">
                  The holdings move from your vault to your wallet now and stay there until each one sells; while there they are not collateral. Each sale goes through the test sell desk and its USDC lands in your vault. A holding no longer in your wallet is skipped.
                </p>
                <Button className="mt-3 w-full" disabled={busy || tpLegs.length === 0 || !gainOk || target === 0n || alreadyReached || todayValue < 1_000_000n} onClick={placeTakeProfit}>
                  Place take profit
                </Button>
              </>
            )}
          </>
        )}
        <TxStatus state={tx.state} />
      </div>

      <Notice>Orders run when the trigger runs, not instantly, and a fill is not guaranteed. Run now sends the trigger from your own wallet.</Notice>

      <div className="mt-4 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Your orders</h3>
        {orders.some(isLive) && (
          <Button size="sm" variant="secondary" disabled={busy} onClick={cancelAll}>
            Cancel all
          </Button>
        )}
      </div>
      {!loaded ? (
        <p className="mt-2 text-xs text-muted">Loading orders…</p>
      ) : idsQ.isError || detailQ.isError ? (
        <Notice tone="warn">Could not read your orders right now. They are safe on chain; try again in a moment.</Notice>
      ) : orders.length === 0 ? (
        <Empty>No orders yet.</Empty>
      ) : (
        <div className="mt-2 divide-y divide-line-soft">
          {orders.map((o) => {
            const d = describe(o, assetOf);
            const live = isLive(o);
            const tone = o.state === STATE.Filled ? "grow" : live ? "brand" : "neutral";
            return (
              <div key={String(o.id)} className="flex flex-wrap items-start justify-between gap-3 py-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={tone}>{STATE_LABEL[o.state]}</Badge>
                    <span className="text-[13px] font-medium">{d.title}</span>
                  </div>
                  <div className="mt-1 text-xs text-muted">{d.detail}</div>
                  {o.kind === KIND.TakeProfit && o.value !== undefined && live && (
                    <div className="mt-1 text-xs text-muted tabular-nums">
                      Worth {fmtUsdc(o.value)} USDC now · target {fmtUsdc(o.targetValue)} USDC
                      {o.soldMask > 0n && ` · ${o.legs.filter((_, i) => (o.soldMask & (1n << BigInt(i))) !== 0n).length} of ${o.legs.length} sold`}
                    </div>
                  )}
                  <div className="mt-1 text-xs text-faint">
                    Order #{String(o.id)} · {live ? `expires ${until(o.expiresAt, now)}` : o.state === STATE.Expired ? "expired" : ""}
                  </div>
                </div>
                {live && (
                  <div className="flex gap-2">
                    <Button size="sm" variant="secondary" disabled={busy} onClick={() => runNow(o)}>
                      Run now
                    </Button>
                    <Button size="sm" variant="danger" disabled={busy} onClick={() => cancel(o)}>
                      Cancel
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {strays.length > 0 && (
        <div className="mt-4 rounded-2xl border border-line p-3">
          <p className="text-xs text-muted">In your wallet and not in any open order:</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {strays.map((x) => (
              <Button key={x.asset.symbol} size="sm" variant="secondary" disabled={busy} onClick={() => backToVault(x)}>
                Move {fmtAsset(freeInWallet(x), x.asset.decimals)} {x.asset.symbol} back to your vault
              </Button>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}
