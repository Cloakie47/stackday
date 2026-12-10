"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { erc20Abi, parseUnits } from "viem";
import { usePublicClient } from "wagmi";
import { useViewer } from "@/components/providers";
import { factoryAbi, vaultAbi } from "@/lib/abis";
import { ADDR, ASSETS, CHAIN_ID, assetByToken, type Address, type Asset } from "@/lib/contracts";
import { COW } from "@/lib/cow/constants";
import { buyOrder, limitProblem, limitUid, orderPriceUsd8, sellOrder, settlementPresignAbi, takeProfitPrice, type LimitOrder, type LimitRow } from "@/lib/cow/limit";
import { fmtAsset, fmtPrice, fmtUsdc, parseUsdc } from "@/lib/format";
import { FEATURES } from "@/lib/network";
import { usePortfolio } from "@/lib/usePortfolio";
import { useTx, type Call } from "@/lib/useTx";
import { AssetSelect } from "./asset-select";
import { Badge, Button, Card, Empty, Field, Notice, Segmented, Select, TxStatus } from "./ui";

/**
 * Limit buys, limit sells and take profit on Base mainnet through CoW Protocol (issue #137). See lib/cow/limit.ts.
 * Each order is placed from the person's own wallet and pre-signed on chain; CoW's solvers fill it only at the chosen
 * price or better. No Stackday contract and no Stackday fee. Cancel any time (one transaction).
 */
type Tab = "buy" | "sell" | "profit";
const DAYS = [
  { value: "1", label: "1 day" },
  { value: "7", label: "7 days" },
  { value: "30", label: "30 days" },
  { value: "90", label: "90 days" },
];
const STATUS: Record<LimitRow["status"], { label: string; tone: "neutral" | "brand" | "grow" | "warn" | "danger" }> = {
  waiting: { label: "Waiting for signature", tone: "warn" },
  open: { label: "Open", tone: "brand" },
  filled: { label: "Filled", tone: "grow" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  expired: { label: "Expired", tone: "neutral" },
};

const priceInput = (v: string): bigint | null => {
  const t = v.trim().replace(/,/g, "");
  if (!/^\d+(\.\d{0,8})?$/.test(t)) return null;
  try {
    const p = parseUnits(t, 8);
    return p > 0n ? p : null;
  } catch {
    return null;
  }
};

export function CowLimitSection() {
  if (!FEATURES.cowLimits) return null;
  return <CowLimit />;
}

function CowLimit() {
  const viewer = useViewer();
  const me = viewer.address as Address | undefined;
  const p = usePortfolio(me);
  const tx = useTx();
  const pub = usePublicClient({ chainId: CHAIN_ID });
  const [tab, setTab] = useState<Tab>("buy");
  const [symbol, setSymbol] = useState(ASSETS[0]?.symbol ?? "");
  const [amt, setAmt] = useState("");
  const [price, setPrice] = useState("");
  const [gain, setGain] = useState("20");
  const [days, setDays] = useState("30");
  const [problem, setProblem] = useState<string>();
  const [rows, setRows] = useState<LimitRow[] | null>(null);
  const [listError, setListError] = useState(false);
  const busy = useRef(false);

  const asset = ASSETS.find((a) => a.symbol === symbol) ?? ASSETS[0];
  const pos = p.positions?.find((x) => x.asset.symbol === asset?.symbol);
  const now = pos?.price;

  const load = useCallback(async () => {
    if (!me) return;
    try {
      const r = await fetch(`/api/cow/limit?owner=${me}`, { cache: "no-store", signal: AbortSignal.timeout(12_000) });
      const j = (await r.json()) as { ok: boolean; orders?: LimitRow[] };
      if (j.ok && j.orders) {
        setRows(j.orders);
        setListError(false);
      } else setListError(true);
    } catch {
      setListError(true);
    }
  }, [me]);
  useEffect(() => {
    void load();
    const id = setInterval(() => void load(), 20_000);
    return () => clearInterval(id);
  }, [load]);

  // What the order would be, from the inputs (null while incomplete).
  const draft = useMemo((): { order: LimitOrder; limitUsd8: bigint } | null => {
    if (!asset || !me) return null;
    const validTo = Math.floor(Date.now() / 1000) + Number(days) * 86_400;
    if (tab === "buy") {
      const usdc = parseUsdc(amt);
      const lim = priceInput(price);
      if (!usdc || !lim) return null;
      return { order: buyOrder({ token: asset.token, decimals: asset.decimals, usdcIn: usdc, priceUsd8: lim, vault: p.vault ?? p.predictedVault ?? me, validTo }), limitUsd8: lim };
    }
    let units: bigint;
    try {
      units = parseUnits(amt.trim() || "0", asset.decimals);
    } catch {
      return null;
    }
    if (units <= 0n) return null;
    const lim = tab === "sell" ? priceInput(price) : now && /^\d{1,4}$/.test(gain) && Number(gain) >= 1 && Number(gain) <= 1000 ? takeProfitPrice(now, Number(gain)) : null;
    if (!lim) return null;
    return { order: sellOrder({ token: asset.token, decimals: asset.decimals, amount: units, priceUsd8: lim, wallet: me, validTo }), limitUsd8: lim };
  }, [asset, me, tab, amt, price, gain, days, now, p.vault, p.predictedVault]);

  const free = (pos?.idle ?? 0n) + (pos?.wallet ?? 0n);
  const openRows = (rows ?? []).filter((r) => r.status === "open" || r.status === "waiting");

  async function place() {
    if (busy.current || !draft || !asset || !me || !pub) return;
    busy.current = true;
    setProblem(undefined);
    try {
      const nowS = Math.floor(Date.now() / 1000);
      const order = { ...draft.order, validTo: nowS + Number(days) * 86_400 };
      const vault = (await pub.readContract({ address: ADDR.factory, abi: factoryAbi, functionName: "predictVault", args: [me] })) as Address;
      if (tab === "buy") order.receiver = vault;
      const bad = limitProblem(order, { owner: me, vault, assets: ASSETS.map((a) => a.token), nowS });
      if (bad) return setProblem(bad);

      // 1. On chain first: a vault for a buy, the asset out of the vault for a sale, and the allowance CoW needs for
      //    this order plus every open one selling the same token.
      const prep: Call[] = [];
      const sellToken = order.sellToken;
      const vaultCode = await pub.getCode({ address: vault });
      if (tab === "buy" && !vaultCode) prep.push({ label: "Create your vault", address: ADDR.factory, abi: factoryAbi, functionName: "createVault", args: [me] });
      if (tab !== "buy") {
        const inWallet = (await pub.readContract({ address: sellToken, abi: erc20Abi, functionName: "balanceOf", args: [me] })) as bigint;
        if (inWallet < order.sellAmount) {
          const needed = order.sellAmount - inWallet;
          if (!vaultCode) return setProblem("You do not hold that much of this asset.");
          prep.push({ label: `Move ${fmtAsset(needed, asset.decimals)} ${asset.symbol} from your vault to your wallet`, address: vault, abi: vaultAbi, functionName: "withdraw", args: [sellToken, needed, me] });
        }
      }
      const pendingSame = openRows.filter((r) => r.sellToken.toLowerCase() === sellToken.toLowerCase()).reduce((s, r) => s + BigInt(r.sellAmount), 0n);
      prep.push(...(await tx.withApproval(sellToken, COW.vaultRelayer, order.sellAmount + pendingSame, `Let CoW Protocol use ${tab === "buy" ? "USDC" : asset.symbol} for your orders`)));
      if (prep.length) {
        const ok = await tx.run(prep, "Ready. Now place the order.");
        if (!ok) return;
      }

      // 2. Place the order at CoW (inert until signed), and check its id is the one computed here.
      const r = await fetch("/api/cow/limit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({ owner: me, ...order, sellAmount: order.sellAmount.toString(), buyAmount: order.buyAmount.toString() }),
      });
      const j = (await r.json().catch(() => null)) as { ok?: boolean; uid?: string; error?: string } | null;
      if (!j?.ok || !j.uid) return setProblem(j?.error ?? "CoW Protocol did not take the order. Try again.");
      if (j.uid.toLowerCase() !== limitUid(order, me).toLowerCase()) return setProblem("The order id did not match. Nothing was signed.");

      // 3. Sign it on chain (pre-signature). From here CoW's solvers can fill it at the price or better.
      const done = await tx.run(
        [{ label: "Sign the order", address: COW.settlement, abi: settlementPresignAbi, functionName: "setPreSignature", args: [j.uid, true] }],
        "Order placed. It fills only at your price or better.",
      );
      if (done) {
        setAmt("");
        void load();
      }
    } catch (e) {
      setProblem(e instanceof Error ? e.message.slice(0, 200) : "Something went wrong.");
    } finally {
      busy.current = false;
    }
  }

  async function cancel(uid: string) {
    if (busy.current) return;
    busy.current = true;
    try {
      const ok = await tx.run([{ label: "Cancel the order", address: COW.settlement, abi: settlementPresignAbi, functionName: "invalidateOrder", args: [uid] }], "Order cancelled.");
      if (ok) void load();
    } finally {
      busy.current = false;
    }
  }

  if (!asset) return null;
  const sideAsset = (r: LimitRow): Asset | undefined => assetByToken(r.sellToken.toLowerCase() === COW.usdc.toLowerCase() ? r.buyToken : r.sellToken);

  return (
    <Card title="Limit orders and take profit" badge={<Badge tone="brand">CoW Protocol</Badge>} tip="Orders sit at CoW Protocol and fill only at your price or better. No Stackday fee. Cancel any time.">
      <Segmented<Tab>
        ariaLabel="Order type"
        value={tab}
        onChange={(t) => {
          setTab(t);
          setProblem(undefined);
        }}
        options={[
          { value: "buy", label: "Limit buy" },
          { value: "sell", label: "Limit sell" },
          { value: "profit", label: "Take profit" },
        ]}
      />
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <AssetSelect assets={ASSETS} label="Asset" value={symbol} onChange={setSymbol} />
        <Select label="Order lasts" value={days} onChange={setDays} options={DAYS} />
        <Field
          label={tab === "buy" ? "USDC to spend" : `${asset.symbol} to sell`}
          inputMode="decimal"
          value={amt}
          onChange={(e) => setAmt(e.target.value)}
          placeholder="0"
          hint={tab === "buy" ? (p.walletUsdc !== undefined ? `In your wallet: $${fmtUsdc(p.walletUsdc)}` : undefined) : `You hold ${fmtAsset(free, asset.decimals)} ${asset.symbol} (wallet and vault, not locked)`}
        />
        {tab === "profit" ? (
          <Field label="Sell when up by" suffix="%" inputMode="numeric" value={gain} onChange={(e) => setGain(e.target.value)} hint={now && /^\d{1,4}$/.test(gain) && Number(gain) >= 1 && Number(gain) <= 1000 ? `Sells at $${fmtPrice(takeProfitPrice(now, Number(gain)))} or better (now $${fmtPrice(now)})` : now ? "Enter 1 to 1000 percent" : "Price not loaded yet"} />
        ) : (
          <Field
            label={tab === "buy" ? "Buy at or below (USD)" : "Sell at or above (USD)"}
            inputMode="decimal"
            value={price}
            onChange={(e) => setPrice(e.target.value)}
            placeholder={now ? fmtPrice(now) : "0"}
            hint={now ? `Price now: $${fmtPrice(now)}` : undefined}
          />
        )}
      </div>
      {draft && (
        <p className="mt-3 text-[13px] text-muted">
          {tab === "buy"
            ? `Spends $${fmtUsdc(draft.order.sellAmount)} for at least ${fmtAsset(draft.order.buyAmount, asset.decimals)} ${asset.symbol}, into your vault.`
            : `Sells ${fmtAsset(draft.order.sellAmount, asset.decimals)} ${asset.symbol} for at least $${fmtUsdc(draft.order.buyAmount)}, paid to your wallet.`}{" "}
          {tab !== "buy" && "Anything still in your vault is moved to your wallet first; if the order never fills it stays in your wallet."}
        </p>
      )}
      {problem && <Notice tone="danger">{problem}</Notice>}
      <div className="mt-4">
        <Button onClick={() => void place()} disabled={!viewer.canAct || !draft || tx.state.busy}>
          {tab === "buy" ? "Place limit buy" : tab === "sell" ? "Place limit sell" : "Set take profit"}
        </Button>
      </div>
      <TxStatus state={tx.state} />

      <h3 className="mt-6 text-sm font-medium text-ink">Your orders</h3>
      {listError && <p className="mt-2 text-xs text-danger">Could not load your orders from CoW Protocol. Retrying.</p>}
      {rows && rows.length === 0 && <Empty>No orders yet.</Empty>}
      <div className="mt-2 divide-y divide-line">
        {(rows ?? []).slice(0, 20).map((r) => {
          const a = sideAsset(r);
          if (!a) return null;
          const buying = r.sellToken.toLowerCase() === COW.usdc.toLowerCase();
          const px = orderPriceUsd8({ sellAmount: BigInt(r.sellAmount), buyAmount: BigInt(r.buyAmount), sellToken: r.sellToken }, a.decimals);
          const s = STATUS[r.status];
          return (
            <div key={r.uid} className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-[13px]">
              <span className="text-ink">
                {buying ? `Buy ${a.symbol} with $${fmtUsdc(BigInt(r.sellAmount))}` : `Sell ${fmtAsset(BigInt(r.sellAmount), a.decimals)} ${a.symbol}`} at ${fmtPrice(px)}
                <span className="ml-2 text-muted">until {new Date(r.validTo * 1000).toLocaleDateString()}</span>
              </span>
              <span className="flex items-center gap-2">
                <Badge tone={s.tone}>{s.label}</Badge>
                {(r.status === "open" || r.status === "waiting") && (
                  <Button variant="secondary" onClick={() => void cancel(r.uid)} disabled={!viewer.canAct || tx.state.busy}>
                    Cancel
                  </Button>
                )}
              </span>
            </div>
          );
        })}
      </div>
    </Card>
  );
}
