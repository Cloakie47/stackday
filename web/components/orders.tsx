"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { erc20Abi } from "viem";
import { usePublicClient, useReadContract, useReadContracts } from "wagmi";
import { AssetSelect } from "@/components/asset-select";
import { useViewer } from "@/components/providers";
import { AssetIcon, Badge, Button, Card, Empty, Field, FillAmount, MockBadge, Notice, Segmented, Select, TxStatus } from "@/components/ui";
import { limitOrdersAbi, mockSellDeskAbi, vaultAbi } from "@/lib/abis";
import { vaultBatch } from "@/lib/batch";
import { ADDR, ASSETS, LIMIT_ORDERS, type Address, type Asset } from "@/lib/contracts";
import { fmtAsset, fmtPct, fmtPrice, fmtUsdc, parseAmount, parseUsdc, until } from "@/lib/format";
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
  { value: "100", label: "1% (default)" },
  { value: "200", label: "2%" },
  { value: "300", label: "3%" },
  { value: "500", label: "5% (most allowed)" },
];
const EXPIRY_OPTIONS = [
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days (longest)" },
];
const ONE_USDC = 1_000_000n;
/** Read at click time only (event handlers), never during render. */
const nowSeconds = () => Math.floor(Date.now() / 1000);
const SHOWN = 50;

const assetOf = (token: Address): Asset | undefined => ASSETS.find((a) => a.token.toLowerCase() === token.toLowerCase());
const TOKENS: Address[] = [ADDR.usdc, ...ASSETS.map((a) => a.token)];

/** Everything a click needs, read fresh from the chain at the moment of the click (never the 10 second old screen). */
type Fresh = {
  orders: Order[];
  need: Map<string, bigint>;
  allowance: (t: Address) => bigint;
  wallet: (t: Address) => bigint;
  /** Free (not collateral) tokens in the vault: the vault's own token balance. Collateral sits in Morpho. */
  idle: (t: Address) => bigint;
};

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
  const pub = usePublicClient();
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
  const [problem, setProblem] = useState<string>();
  // One action at a time. The ref is set synchronously on click, before any await, so a double click cannot start
  // two actions from the same fresh read (two withdrawals could otherwise ask the vault for more than is free).
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  async function once<T>(fn: () => Promise<T>): Promise<T | false> {
    if (inFlight.current) return false;
    inFlight.current = true;
    setPending(true);
    try {
      return await fn();
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }
  const [now, setNow] = useState(0);

  useEffect(() => {
    const tick = () => setNow(Math.floor(Date.now() / 1000));
    tick();
    const id = setInterval(tick, 10_000);
    return () => clearInterval(id);
  }, []);

  // ---- the person's orders, straight from the contract (no database). The list shows the newest 50.
  const idsQ = useReadContract({ address: lo, abi: limitOrdersAbi, functionName: "ordersOf", args: me ? [me] : undefined, query: { enabled: !!me, refetchInterval: 10_000 } });
  const allIds = (idsQ.data as readonly bigint[] | undefined) ?? [];
  const ids = useMemo(() => ((idsQ.data as readonly bigint[] | undefined) ?? []).slice().reverse().slice(0, SHOWN), [idsQ.data]);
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
  const readsFailed = idsQ.isError || detailQ.isError || (detailQ.isSuccess && orders.length < ids.length);
  const loaded = !me || (idsQ.isSuccess && (ids.length === 0 || (detailQ.isSuccess && orders.length === ids.length)));

  // ---- allowances to LimitOrders, the test desk's reserve and spread
  const allowQ = useReadContracts({
    contracts: [
      ...TOKENS.map((t) => ({ address: t, abi: erc20Abi, functionName: "allowance", args: [me!, lo] }) as const),
      ...(ADDR.sellDesk ? [{ address: ADDR.usdc, abi: erc20Abi, functionName: "balanceOf", args: [ADDR.sellDesk] } as const] : []),
    ],
    query: { enabled: !!me, refetchInterval: 10_000 },
  });
  const deskQ = allowQ.data?.[TOKENS.length];
  const deskReserve = deskQ?.status === "success" ? (deskQ.result as bigint) : undefined;
  const spreadQ = useReadContract({ address: ADDR.sellDesk, abi: mockSellDeskAbi, functionName: "spreadBps", query: { enabled: !!ADDR.sellDesk } });
  const spreadBps = spreadQ.data as number | undefined;

  // Screen-only figures. Every click re-reads all of this from the chain before it builds a transaction.
  const openNeeds = useMemo(() => needs(orders, ADDR.usdc), [orders]);
  const vault = p.vault;
  const ready = !!me && loaded && !readsFailed && allowQ.isSuccess && !p.loading;

  async function fresh(): Promise<Fresh> {
    if (!pub || !me) throw new Error("Connect your wallet first.");
    const all = (await pub.readContract({ address: lo, abi: limitOrdersAbi, functionName: "ordersOf", args: [me] })) as readonly bigint[];
    const r = all.length
      ? await pub.multicall({
          allowFailure: false,
          contracts: all.flatMap((id) => [
            { address: lo, abi: limitOrdersAbi, functionName: "getOrder", args: [id] } as const,
            { address: lo, abi: limitOrdersAbi, functionName: "stateOf", args: [id] } as const,
            { address: lo, abi: limitOrdersAbi, functionName: "legsOf", args: [id] } as const,
            { address: lo, abi: limitOrdersAbi, functionName: "soldMask", args: [id] } as const,
          ]),
        })
      : [];
    const list = all.map((id, i) =>
      toOrder(id, r[i * 4] as Parameters<typeof toOrder>[1], Number(r[i * 4 + 1]), r[i * 4 + 2] as Parameters<typeof toOrder>[3], r[i * 4 + 3] as bigint),
    );
    const v = vault;
    const b = (await pub.multicall({
      allowFailure: false,
      contracts: [
        ...TOKENS.map((t) => ({ address: t, abi: erc20Abi, functionName: "allowance", args: [me, lo] }) as const),
        ...TOKENS.map((t) => ({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [me] }) as const),
        ...(v ? TOKENS.map((t) => ({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [v] }) as const) : []),
      ],
    })) as bigint[];
    const at = (t: Address) => TOKENS.findIndex((x) => x.toLowerCase() === t.toLowerCase());
    const n = TOKENS.length;
    return {
      orders: list,
      need: needs(list, ADDR.usdc),
      allowance: (t) => b[at(t)] ?? 0n,
      wallet: (t) => b[n + at(t)] ?? 0n,
      idle: (t) => (v ? (b[2 * n + at(t)] ?? 0n) : 0n),
    };
  }

  const freeIn = (f: Fresh, t: Address) => {
    const w = f.wallet(t);
    const n = needOf(f.need, t);
    return w > n ? w - n : 0n;
  };

  /** Run a click: re-read the chain, build the calls from those numbers, send. A stale screen can never decide. */
  function act(build: (f: Fresh) => Call[] | string, done: string) {
    return once(async () => {
      setProblem(undefined);
      let f: Fresh;
      try {
        f = await fresh();
      } catch {
        setProblem("Could not read your orders and balances right now. Nothing was sent; try again in a moment.");
        return false;
      }
      const calls = build(f);
      if (typeof calls === "string") {
        setProblem(calls);
        return false;
      }
      if (calls.length === 0) return false;
      return tx.run(calls, done);
    });
  }

  function approvals(f: Fresh, extra: { token: Address; amount: bigint }[], drop?: bigint): Call[] {
    const base = drop === undefined ? f.need : needs(f.orders.filter((o) => o.id !== drop), ADDR.usdc);
    const after = new Map(base);
    for (const e of extra) after.set(e.token.toLowerCase(), needOf(after, e.token) + e.amount);
    return syncApprovals(lo, extra.map((e) => e.token), after, f.allowance, (t, total) => {
      const a = assetOf(t);
      if (total === 0n) return `Set the ${a ? a.symbol : "USDC"} approval to zero`;
      return a ? `Allow your orders to sell up to ${fmtAsset(total, a.decimals)} ${a.symbol}` : `Allow your orders to spend up to ${fmtUsdc(total)} USDC`;
    });
  }

  // ---- form values (screen)
  const pos = p.positions.find((x) => x.asset.symbol === symbol) ?? p.positions[0];
  const asset = pos.asset;
  const slipBps = Number(slip);
  const limitWad = priceToWad(parseAmount(limit, 8));
  const usdcIn = parseUsdc(amt);
  const sellAmount = parseAmount(amt, asset.decimals);
  const screenFree = (x: Position) => {
    const n = needOf(openNeeds, x.asset.token);
    return x.wallet > n ? x.wallet - n : 0n;
  };
  const sellable = screenFree(pos) + pos.idle; // never locked collateral
  const priceNow = pos.price;
  const priceWadNow = priceNow ? priceToWad(priceNow) : 0n;
  const limitOk = limitWad > 0n;
  const buyFloorNow = limitOk ? buyFloor(usdcIn, limitWad, asset.decimals, slipBps) : 0n;
  const sellFloorNow = limitOk ? sellFloor(sellAmount, limitWad, asset.decimals, slipBps) : 0n;
  const sellNotional = limitOk ? valueAt(sellAmount, limitWad, asset.decimals) : 0n;
  const buyNeedsMore = usdcIn > 0n && usdcIn + needOf(openNeeds, ADDR.usdc) > p.walletUsdc;

  function switchTab(t: Tab) {
    setTab(t);
    setAmt("");
    setProblem(undefined);
  }
  function pickAsset(s: string) {
    setSymbol(s);
    setLimit("");
    setAmt("");
  }
  const fillPriceNow = () => priceNow && setLimit(fmtPrice(priceNow).replace(/,/g, ""));

  // ---- take profit (screen): every free holding, vault idle plus wallet not already in an order, never collateral
  const tpRows = p.positions
    .map((x) => ({ pos: x, amount: x.idle + screenFree(x) }))
    .filter((r) => r.amount > 0n && r.pos.price)
    .map((r) => ({ ...r, value: valueAt(r.amount, priceToWad(r.pos.price!), r.pos.asset.decimals) }))
    .filter((r) => legFloor(r.value, 500) > 0n); // dust worth nothing after rounding cannot be a part
  const tpLegs = tpRows.filter((r) => !excluded[r.pos.asset.symbol]);
  const todayValue = tpLegs.reduce((a, r) => a + r.value, 0n);
  const gainPct = gain === "custom" ? Number(customGain) : Number(gain);
  const gainOk = Number.isFinite(gainPct) && gainPct >= MIN_GAIN_PCT && gainPct <= MAX_GAIN_PCT;
  const start = startMode === "today" ? todayValue : parseUsdc(customStart);
  const target = gainOk && start > 0n ? targetFor(start, gainPct) : 0n;
  const alreadyReached = target > 0n && target <= todayValue;
  const lockedSomewhere = p.positions.some((x) => x.collateral > 0n);

  // ---- actions. Each place call goes FIRST: placing checks no balance or approval, so if it fails nothing
  // else (vault withdrawal, approval) has happened.
  const placeBuy = async () => {
    const expiresAt = expiryFrom(nowSeconds(), Number(days));
    const ok = await act(
      (f) => [placeLimitBuyCall(lo, asset, usdcIn, limitWad, slipBps, expiresAt), ...approvals(f, [{ token: ADDR.usdc, amount: usdcIn }])],
      "Limit buy placed. It runs when the trigger runs and the price is at or below your limit.",
    );
    if (ok) setAmt("");
  };

  const placeSell = async () => {
    if (!me) return;
    const expiresAt = expiryFrom(nowSeconds(), Number(days));
    const ok = await act((f) => {
      const free = freeIn(f, asset.token);
      const short = sellAmount > free ? sellAmount - free : 0n;
      // Only free vault tokens: EmployeeVault.withdraw would release collateral if asked for more than is idle.
      if (short > f.idle(asset.token) || (short > 0n && !vault)) return "Your free holdings changed since the screen loaded. Nothing was sent; check the amount and try again.";
      const calls: Call[] = [placeLimitSellCall(lo, asset, sellAmount, limitWad, slipBps, expiresAt)];
      if (short > 0n && vault) calls.push({ label: `Take ${asset.symbol} out of your vault into your wallet`, address: vault, abi: vaultAbi, functionName: "withdraw", args: [asset.token, short, me] });
      return [...calls, ...approvals(f, [{ token: asset.token, amount: sellAmount }])];
    }, "Limit sell placed. It runs when the trigger runs and the price is at or above your limit.");
    if (ok) setAmt("");
  };

  const placeTakeProfit = async () => {
    if (!me) return;
    const expiresAt = expiryFrom(nowSeconds(), Number(days));
    const legs = tpLegs;
    const startValue = start; // the number on screen is the number signed (today's value is passed explicitly)
    const tgt = target;
    const ok = await act((f) => {
      for (const r of legs) {
        const t = r.pos.asset.token;
        if (f.idle(t) + freeIn(f, t) !== r.amount) return "Your holdings changed since the screen loaded. Nothing was sent; check the amounts and try again.";
      }
      const withdrawals: Call[] = vault
        ? legs
            .filter((r) => f.idle(r.pos.asset.token) > 0n)
            .map((r) => ({ label: `Take ${r.pos.asset.symbol} out of your vault`, address: vault, abi: vaultAbi, functionName: "withdraw", args: [r.pos.asset.token, f.idle(r.pos.asset.token), me] }))
        : [];
      return [
        placeTakeProfitCall(lo, legs.map((r) => ({ asset: r.pos.asset, amount: r.amount })), gainPct, startValue, slipBps, expiresAt),
        ...(vault ? vaultBatch(vault, withdrawals, "Take the holdings out of your vault into your wallet") : []),
        ...approvals(f, legs.map((r) => ({ token: r.pos.asset.token, amount: r.amount }))),
      ];
    }, `Take profit placed. It sells when these holdings are worth ${fmtUsdc(tgt)} USDC.`);
    if (ok) setExcluded({});
  };

  function tokensOf(o: Order): Address[] {
    if (o.kind === KIND.LimitBuy) return [ADDR.usdc];
    if (o.kind === KIND.LimitSell) return [o.asset];
    return o.legs.map((l) => l.asset);
  }

  // Cancel (also used to clear an expired order), then set each approval down to what the other open orders need.
  // A sell or take profit holds nothing: its holdings were moved to the wallet when it was placed and stay there.
  const cancel = (o: Order) => {
    const held = o.kind === KIND.LimitBuy ? [] : tokensOf(o).map((t) => assetOf(t)?.symbol ?? "holding");
    const where = held.length
      ? ` Your ${held.join(", ")} stays in your wallet, not your vault, so it is not collateral: use "Move into your vault" below to put it back.`
      : "";
    return act(
      (f) => [cancelCall(lo, o.id), ...approvals(f, tokensOf(o).map((t) => ({ token: t, amount: 0n })), o.id)],
      (o.state === STATE.Expired ? "Expired order cleared and its approval lowered." : "Order cancelled. Nothing was sold or bought.") + where,
    );
  };

  const cancelAll = () =>
    act(
      (f) => [
        { label: "Cancel every order", address: lo, abi: limitOrdersAbi, functionName: "cancelAll", args: [] },
        ...TOKENS.filter((t) => f.allowance(t) > 0n).map((t) => approveExactCall(t, lo, 0n, `Set the ${assetOf(t)?.symbol ?? "USDC"} approval to zero`)),
      ],
      "Every order cancelled.",
    );

  /**
   * Run now, from the person's own wallet. Each step is simulated right before it is sent and sent on its own, so
   * a take profit part that cannot sell is skipped and never blocks the others, even on wallets that would
   * otherwise sign everything as one all-or-nothing batch. It stops if a send fails (for example, it was rejected).
   */
  const runNow = (o: Order) =>
    once(async () => {
      setProblem(undefined);
      if (!pub || !me) return false;
      let ran = 0;
      for (const c of runCalls(lo, o)) {
        try {
          await pub.simulateContract({ account: me, address: c.address, abi: limitOrdersAbi, functionName: c.functionName as "fill", args: c.args as [bigint] });
        } catch {
          continue; // not due, below its floor, or the holding is no longer in the wallet: skipped
        }
        if (await tx.run([c], "Order ran. The result is in your vault.")) ran++;
        else return false;
      }
      if (ran === 0)
        setProblem(
          o.kind === KIND.TakeProfit
            ? "Nothing can sell right now: the target is not reached yet, or each remaining holding is missing from your wallet or would sell below its floor."
            : "It cannot run right now: the price has not reached your limit, the market would pay less than your floor, or the USDC or holding is not in your wallet.",
        );
      return ran > 0;
    });

  // Holdings in the wallet that no open order needs: offer to put them back into the vault.
  const strays = vault ? p.positions.filter((x) => screenFree(x) > 0n) : [];
  const backToVault = (x: Position) =>
    act((f) => {
      const amount = freeIn(f, x.asset.token);
      if (!vault || amount === 0n) return "Nothing to move back.";
      const approval: Call[] =
        amount > 0n ? [{ label: `Allow your vault to take the ${x.asset.symbol}`, address: x.asset.token, abi: erc20Abi, functionName: "approve", args: [vault, amount] }] : [];
      return [...approval, { label: `Move ${x.asset.symbol} back into your vault`, address: vault, abi: vaultAbi, functionName: "depositStock", args: [x.asset.token, amount] }];
    }, `${x.asset.symbol} is back in your vault.`);

  const busy = pending || tx.state.busy || !viewer.canAct || !ready;
  const spreadText = spreadBps !== undefined ? fmtPct(spreadBps) : "a small spread";

  return (
    <Card title="Orders" tip="Limit buys, limit sells and take profit. The order sits on chain; your USDC or holdings stay in your wallet until it runs." badge={<MockBadge>Mock prices and sell desk</MockBadge>}>
      <Segmented<Tab>
        ariaLabel="Order type"
        value={tab}
        onChange={switchTab}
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
                    Price now: <FillAmount onFill={fillPriceNow}>${fmtPrice(priceNow)}</FillAmount> (mock feed)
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
            {tab === "sell" && sellAmount > 0n && limitOk && sellNotional < ONE_USDC && <p className="mt-2 text-xs text-danger">The smallest order is worth 1 USDC at your limit.</p>}
            {tab === "buy" && usdcIn > 0n && usdcIn < ONE_USDC && <p className="mt-2 text-xs text-danger">The smallest order is 1 USDC.</p>}
            {tab === "buy" && buyNeedsMore && <p className="mt-2 text-xs text-warn">Your wallet holds less USDC than this and your other open buys need. An order without its USDC waits and does not run.</p>}
            {tab === "sell" && (
              <p className="mt-2 text-xs text-muted">
                The {asset.symbol} moves from your vault to your wallet now and stays there until it sells; while there it is not collateral. The test sell desk pays the feed price minus {spreadText}
                {deskReserve !== undefined ? ` and holds ${fmtUsdc(deskReserve)} test USDC right now` : ""}, so larger sells wait until it is topped up.
              </p>
            )}
            <Button
              className="mt-3 w-full"
              disabled={busy || !limitOk || (tab === "buy" ? usdcIn < ONE_USDC : sellAmount === 0n || sellAmount > sellable || sellNotional < ONE_USDC)}
              onClick={tab === "buy" ? placeBuy : placeSell}
            >
              {tab === "buy" ? "Place limit buy" : "Place limit sell"}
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
                          ${fmtUsdc(r.value)} now · sells for at least ${fmtUsdc(legFloor(r.value, slipBps))}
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
                  {startMode === "custom" && <Field label="Your start value" inputMode="decimal" placeholder="0.00" suffix="USDC" value={customStart} onChange={(e) => setCustomStart(e.target.value)} />}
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
                <Button className="mt-3 w-full" disabled={busy || tpLegs.length === 0 || !gainOk || target === 0n || alreadyReached || todayValue < ONE_USDC} onClick={placeTakeProfit}>
                  Place take profit
                </Button>
              </>
            )}
          </>
        )}
        {problem && (
          <div className="mt-3">
            <Notice tone="warn">{problem}</Notice>
          </div>
        )}
        <TxStatus state={tx.state} />
      </div>

      <div className="mt-4">
        <Notice>Orders run when the trigger runs, not instantly, and a fill is not guaranteed. Run now sends the trigger from your own wallet.</Notice>
      </div>

      <div className="mt-4 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Your orders</h3>
        {(orders.some(isLive) || allIds.length > SHOWN) && (
          <Button size="sm" variant="secondary" disabled={busy} onClick={cancelAll}>
            Cancel all
          </Button>
        )}
      </div>
      {!loaded && !readsFailed ? (
        <p className="mt-2 text-xs text-muted">Loading orders…</p>
      ) : readsFailed ? (
        <div className="mt-2">
          <Notice tone="warn">Could not read your orders right now. They are safe on chain; try again in a moment.</Notice>
        </div>
      ) : orders.length === 0 ? (
        <Empty>No orders yet.</Empty>
      ) : (
        <div className="mt-2 divide-y divide-line-soft">
          {orders.map((o) => {
            const d = describe(o, assetOf);
            const live = isLive(o);
            const tone = o.state === STATE.Filled ? "grow" : live ? "brand" : "neutral";
            const leftApproved = o.state === STATE.Expired;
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
                  <div className="mt-1 text-xs text-muted">
                    Order #{String(o.id)}
                    {live ? ` · expires ${until(o.expiresAt, now)}` : ""}
                  </div>
                </div>
                {(live || leftApproved) && (
                  <div className="flex gap-2">
                    {live && (
                      <Button size="sm" variant="secondary" disabled={busy} onClick={() => runNow(o)} aria-label={`Run order ${o.id} now`}>
                        Run now
                      </Button>
                    )}
                    <Button size="sm" variant={live ? "danger" : "secondary"} disabled={busy} onClick={() => cancel(o)} aria-label={live ? `Cancel order ${o.id}` : `Clear expired order ${o.id} and lower its approval`}>
                      {live ? "Cancel" : "Clear"}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
          {allIds.length > SHOWN && <p className="pt-3 text-xs text-muted">Showing your {SHOWN} newest orders. Cancel all covers every order.</p>}
        </div>
      )}

      {strays.length > 0 && (
        <div className="mt-4 rounded-2xl border border-line p-3">
          <p className="text-xs text-muted">
            In your wallet, not your vault, and not in any open order (for example after a sell was cancelled or expired). While it is there it is not collateral.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            {strays.map((x) => (
              <Button key={x.asset.symbol} size="sm" variant="secondary" disabled={busy} onClick={() => backToVault(x)}>
                Move {fmtAsset(screenFree(x), x.asset.decimals)} {x.asset.symbol} into your vault
              </Button>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}
