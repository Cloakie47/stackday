"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { erc20Abi } from "viem";
import { useAccount, usePublicClient, useWalletClient } from "wagmi";
import type { Address, Asset } from "@/lib/contracts";
import { fmtAsset, fmtUsdc } from "@/lib/format";
import { CHAIN, CHAIN_ID, FEATURES, NETWORK, sendBlocked, wrongNetworkMessage } from "@/lib/network";
import { checkOracleFloor, checkSellOracleFloor, isStale, oracleRefusal, sameAddr, validateBuiltTx, type BuiltRoute, type RankedRoute, type Side, type SimCheck } from "@/lib/routes/core";
import type { ListOk } from "@/lib/routes/service";
import { approveCall, readOracle, simulateRoute, simulateSell, spentToken, swapCall, withdrawCall } from "@/lib/routes/simulate";
import { explainTxError } from "@/lib/txError";
import { suffixCapability, withSuffix } from "@/lib/builderCode";
import { canBatchAtomically, type TxState } from "@/lib/useTx";
import { Badge, Button, Card, Empty, Notice, Row, Skeleton, TxStatus, cx } from "./ui";

/**
 * One-time buy through an aggregator route the person picks (Base mainnet). The routes come from our own
 * /api/routes (the browser never calls a third party). Picking a route builds its transaction on the server for this
 * wallet with the person's own vault as receiver; the browser checks it again (router allowlist, no ETH, the vault
 * in the calldata, a sane minimum) and simulates [approve exactly the amount, swap] with eth_simulateV1. The wallet
 * only opens when the vault would receive at least the minimum and no more than the amount of USDC leaves the wallet.
 * A built route older than 30 seconds is built and checked again before anything is signed.
 *
 * `side="sell"`: `amount` is in the asset's own units. The route spends the asset and pays USDC to the wallet. Whatever
 * the wallet does not already hold is first moved out of the person's own vault (`vault`), in the same signing flow,
 * and the simulation covers [move out, approve, swap] together.
 */

type Props = { asset: Asset; amount: bigint; vault: Address | undefined; account: Address | undefined; onDone?: () => void; side?: Side };
/** `enabled: false` keeps the hook idle (no quotes asked for, no routes shown), for a box that is always on screen. */
type HookArgs = Props & { enabled?: boolean };

/**
 * `at`: when the build reached this browser (browser clock), so a skewed clock cannot make every build look stale.
 * `chainId`: the wallet's network when it was built. A review is only shown and signed for the same wallet, vault and
 * network it was built and simulated for (red-team L-2).
 */
type Review = { route: BuiltRoute; check: SimCheck; at: number; chainId: number | undefined; oracle: "ok" | "stale" };
type Fail = { ok: false; message: string };

async function getJson<T>(url: string, init?: RequestInit): Promise<T | Fail> {
  try {
    const r = await fetch(url, { ...init, cache: "no-store", signal: AbortSignal.timeout(12_000) });
    const j = (await r.json().catch(() => null)) as T | Fail | null;
    return j ?? { ok: false, message: "No answer from the server. Try again." };
  } catch {
    return { ok: false, message: "No answer from the server. Try again." };
  }
}

const usd = (v: bigint) => `$${fmtUsdc(v)}`;
const gasLabel = (g: number | null) => (g === null ? "n/a" : g < 0.01 ? "under $0.01" : `$${g.toFixed(2)}`);
const filler = (r: { toolName: string; via: string | null }) => (r.via ? `Route by ${r.toolName}, via ${r.via}` : `Route by ${r.toolName}`);

/**
 * The routes for one buy or sale: quotes, the picked route, the built and checked review, and signing. Shared by the
 * Pay page's route card (RoutePicker) and the Invest trade box. `select` only marks a route; `check` builds, checks and
 * simulates it (a server call), so a person can look through routes without using up the services' free limits.
 */
export function useRoutes({ asset, amount, vault, account, onDone, side = "buy", enabled = true }: HookArgs) {
  const selling = side === "sell";
  /** Who receives what the route buys: the vault on a buy, the wallet on a sell. */
  const receiver = selling ? account : vault;
  const fmtIn = (v: bigint) => (selling ? `${fmtAsset(v, asset.decimals)} ${asset.symbol}` : `${fmtUsdc(v)} USDC`);
  const fmtOut = (v: bigint) => (selling ? `${fmtUsdc(v)} USDC` : `${fmtAsset(v, asset.decimals)} ${asset.symbol}`);
  const { address, chainId } = useAccount();
  const publicClient = usePublicClient({ chainId: CHAIN_ID });
  const { data: walletClient } = useWalletClient();
  const queryClient = useQueryClient();

  const [rawList, setList] = useState<ListOk | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [rawReview, setReview] = useState<Review | null>(null);
  const [checking, setChecking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [tx, setTx] = useState<TxState>({ busy: false });
  // Read in the browser only (the box is on screen from the first render).
  const [now, setNow] = useState(0);
  const seq = useRef(0);
  // Read inside `load`, so a refresh can tell whether the route being reviewed is still offered.
  const pickedRef = useRef<string | null>(null);
  const reviewRef = useRef<Review | null>(null);
  useEffect(() => {
    pickedRef.current = picked;
    reviewRef.current = rawReview;
  }, [picked, rawReview]);

  // Only answers for the amount and asset on screen now.
  const list = enabled && rawList && rawList.asset === asset.symbol && rawList.amount === amount.toString() && (rawList.side ?? "buy") === side ? rawList : null;
  const review =
    rawReview &&
    rawReview.route.amountIn === amount.toString() &&
    sameAddr(rawReview.route.token, asset.token) &&
    !!account &&
    !!vault &&
    sameAddr(rawReview.route.account, account) &&
    !!receiver &&
    sameAddr(rawReview.route.vault, receiver) &&
    (rawReview.route.side ?? "buy") === side &&
    !!address &&
    sameAddr(address, account) &&
    rawReview.chainId === chainId
      ? rawReview
      : null;

  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const t = setInterval(tick, 1_000);
    return () => clearInterval(t);
  }, []);

  // A sale's dollar limits are checked on the server at the market price.
  const valid = enabled && (selling ? amount > 0n : amount >= 1_000_000n && amount <= 10_000_000_000n);

  const load = useCallback(async () => {
    if (!valid) return;
    const mine = ++seq.current;
    setLoading(true);
    setListError(null);
    const r = await getJson<ListOk>(`/api/routes?asset=${encodeURIComponent(asset.symbol)}&amount=${amount}${selling ? "&side=sell" : ""}`);
    if (mine !== seq.current) return;
    setLoading(false);
    if (!r.ok) {
      setList(null);
      setListError(r.message);
      return;
    }
    // Ages on screen are measured with this browser's clock.
    setList({ ...r, quotedAt: Date.now() });
    // A refresh that no longer offers the picked route: never switch to another one quietly.
    const was = pickedRef.current;
    if (was && !r.routes.some((x) => x.id === was)) {
      setPicked(null);
      if (reviewRef.current) {
        setReview(null);
        setNote("That route is no longer offered. Pick another.");
      }
    }
  }, [asset.symbol, amount, valid, selling]);

  // New amount or asset: drop the old routes and the picked one, then ask again after a short pause.
  // Until then, routes and reviews for another amount are hidden (see `current` below).
  useEffect(() => {
    if (!valid) return;
    const t = setTimeout(() => {
      setPicked(null);
      setReview(null);
      setNote(null);
      setTx({ busy: false });
      void load();
    }, 400);
    return () => clearTimeout(t);
  }, [load, valid]);

  /**
   * The checks run in this browser on a built route, at review time and again right before each signature: the
   * route rules (allowlist, decoded receiver and floor, amounts) for the wallet and vault on screen now, and the 3%
   * oracle rule at a price read from the chain just now (red-team M-1). Returns a refusal, or null, or "stale" when the
   * market is closed and the last price was used with the wider 90% band, which the review says.
   */
  const preSign = useCallback(
    async (route: BuiltRoute): Promise<{ message: string } | null | "stale"> => {
      if (!account || !vault || !receiver || !publicClient) return { message: "Connect your wallet and open your Stackday vault first." };
      const v = validateBuiltTx(route, { account, vault: receiver, token: asset.token, amount, side });
      if (!v.ok) return { message: `That route failed a safety check (${v.reason}), so it was refused. Try another route.` };
      const oracle = await readOracle(publicClient, asset.feed);
      const nowS = Math.floor(Date.now() / 1000);
      const floor = selling
        ? checkSellOracleFloor({ minOutUsdc: BigInt(route.minOut), decimals: asset.decimals, amount, oracle, nowS })
        : checkOracleFloor({ minOut: BigInt(route.minOut), decimals: asset.decimals, amount, oracle, nowS });
      const refusal = oracleRefusal(floor, side);
      if (refusal) return { message: refusal };
      return floor.status === "stale" ? "stale" : null;
    },
    [account, vault, receiver, publicClient, asset.token, asset.feed, asset.decimals, amount, side, selling],
  );

  /** On a sell: how much the wallet must first take out of the vault (what it does not already hold). */
  const neededFromVault = useCallback(async (): Promise<bigint> => {
    if (!selling || !account || !publicClient) return 0n;
    const held = await publicClient.readContract({ address: asset.token, abi: erc20Abi, functionName: "balanceOf", args: [account] });
    return held >= amount ? 0n : amount - held;
  }, [selling, account, publicClient, asset.token, amount]);

  /** Builds the picked route for this wallet and vault, checks it, and simulates it. Null when anything fails. */
  const buildAndCheck = useCallback(
    async (r: RankedRoute): Promise<Review | null> => {
      if (!account || !vault || !publicClient) return null;
      const b = await getJson<{ ok: true; route: BuiltRoute }>("/api/routes/build", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ asset: asset.symbol, amount: amount.toString(), account, vault, provider: r.provider, tool: r.tool, payload: r.payload, side }),
      });
      if (!b.ok) {
        setNote(b.message);
        return null;
      }
      const at = Date.now();
      const refusal = await preSign(b.route);
      if (refusal && refusal !== "stale") {
        setNote(refusal.message);
        return null;
      }
      let check: SimCheck;
      if (selling) {
        const fromVault = await neededFromVault().catch(() => null);
        check = fromVault === null ? { ok: false, reason: "Your wallet balance could not be read. Try again." } : (await simulateSell(publicClient, b.route, vault, fromVault)).check;
      } else {
        check = (await simulateRoute(publicClient, b.route)).check;
      }
      return { route: b.route, check, at, chainId, oracle: refusal === "stale" ? "stale" : "ok" };
    },
    [account, vault, publicClient, asset.symbol, amount, chainId, preSign, side, selling, neededFromVault],
  );

  /** Marks a route as the chosen one without building it. */
  const select = useCallback((id: string) => {
    setPicked(id);
    setReview(null);
    setNote(null);
    setTx({ busy: false });
  }, []);

  /** Leaves the review, keeping the chosen route. */
  const back = useCallback(() => {
    setReview(null);
    setNote(null);
    setTx({ busy: false });
  }, []);

  /** Picks a route, then builds, checks and simulates it for this wallet and vault. */
  const check = useCallback(
    async (r: RankedRoute) => {
      if (!account || !vault) {
        setNote("Connect your wallet and open your Stackday vault first.");
        return;
      }
      setPicked(r.id);
      setReview(null);
      setNote(null);
      setTx({ busy: false });
      setChecking(true);
      const rev = await buildAndCheck(r);
      setChecking(false);
      setReview(rev);
    },
    [buildAndCheck, account, vault],
  );

  const pickedRoute = list?.routes.find((r) => r.id === picked);

  const buy = useCallback(async () => {
    if (!review || !pickedRoute || !account || !vault || !publicClient) return;
    const fail = (error: string) => setTx({ busy: false, error });
    if (!FEATURES.aggregatorBuys) return fail("Aggregator buys are off on this network.");
    const blocked = sendBlocked(chainId);
    if (blocked) return fail(blocked);
    if (NETWORK.pilot?.paused) return fail("New deposits, borrows and buys are paused on this pilot. Claim, repay and withdraw still work.");
    if (!address || !sameAddr(address, account) || !walletClient) return fail(`Connect the wallet this ${selling ? "sale" : "buy"} is for.`);
    let current = review;
    // Older than 30 seconds: build and check again, show the new numbers, and ask for another click.
    if (isStale(current.at, Date.now())) {
      setChecking(true);
      const fresh = await buildAndCheck(pickedRoute);
      setChecking(false);
      setReview(fresh);
      if (fresh?.check.ok) setNote("The price was more than 30 seconds old, so it was refreshed. Check the new numbers and confirm again.");
      return;
    }
    if (!current.check.ok) return fail(current.check.reason);
    if (current.chainId !== chainId || !sameAddr(current.route.account, account) || !receiver || !sameAddr(current.route.vault, receiver)) {
      setReview(null);
      return fail("Your wallet or network changed since this route was checked. Pick the route again.");
    }

    /**
     * Right before each signature (red-team L-2 and M-1): the wallet that will sign is the one the route was built and
     * simulated for, on Base, and the route still passes every rule here, including the oracle check at a price read
     * just now. Throws to stop the buy.
     */
    const finalCheck = async (route: BuiltRoute) => {
      if ((await walletClient.getChainId()) !== CHAIN_ID) throw new Error(wrongNetworkMessage());
      const signer = (await walletClient.getAddresses().catch(() => []))[0];
      if (!signer || !sameAddr(signer, route.account) || !sameAddr(route.account, account) || !receiver || !sameAddr(route.vault, receiver)) {
        throw new Error("Your wallet changed since this route was checked. Pick the route again.");
      }
      const refusal = await preSign(route);
      if (refusal && refusal !== "stale") throw new Error(refusal.message);
    };

    const hashes: `0x${string}`[] = [];
    try {
      const r = current.route;
      await finalCheck(r);
      const fromVault = await neededFromVault();
      const verb = selling ? "sell" : "buy";
      if (await canBatchAtomically(walletClient, account)) {
        setTx({ busy: true, step: selling ? "Move, approve and sell in one signature" : "Approve and buy in one signature" });
        const calls = [...(fromVault > 0n ? [withdrawCall(vault, asset.token, fromVault, account)] : []), approveCall(r), swapCall(r)];
        const { id } = await walletClient.sendCalls({ account, chain: CHAIN, forceAtomic: true, calls, ...suffixCapability() }); // Base Builder Code on the batch
        const result = await walletClient.waitForCallsStatus({ id, timeout: 180_000 });
        for (const x of result.receipts ?? []) if (x.transactionHash) hashes.push(x.transactionHash);
        if (result.status !== "success") throw new Error(`The ${verb} failed on-chain. Nothing in it was applied.`);
      } else {
        const total = fromVault > 0n ? 3 : 2;
        let n = 0;
        if (fromVault > 0n) {
          setTx({ busy: true, step: `Step ${++n} of ${total}: move ${fmtAsset(fromVault, asset.decimals)} ${asset.symbol} from your vault to your wallet` });
          const w = withdrawCall(vault, asset.token, fromVault, account);
          const hw = await walletClient.writeContract({ account, chain: CHAIN, address: w.to, abi: w.abi, functionName: w.functionName, args: [...w.args], ...withSuffix() });
          hashes.push(hw);
          const rw = await publicClient.waitForTransactionReceipt({ hash: hw });
          if (rw.status !== "success") throw new Error("Moving the stock out of your vault failed on-chain. Nothing was sold.");
        }
        const allowance = await publicClient.readContract({ address: spentToken(r), abi: erc20Abi, functionName: "allowance", args: [account, r.spender] });
        if (allowance !== BigInt(r.amountIn)) {
          setTx({ busy: true, step: `Step ${++n} of ${total}: allow exactly ${selling ? `${fmtAsset(amount, asset.decimals)} ${asset.symbol}` : `${fmtUsdc(amount)} USDC`}` });
          const a = approveCall(r);
          const h = await walletClient.writeContract({ account, chain: CHAIN, address: a.to, abi: a.abi, functionName: a.functionName, args: [...a.args], ...withSuffix() });
          hashes.push(h);
          const rc = await publicClient.waitForTransactionReceipt({ hash: h });
          if (rc.status !== "success") throw new Error("The approval failed on-chain.");
        }
        // The approval may have taken a while: never sign a swap built more than 30 seconds ago.
        if (isStale(current.at, Date.now())) {
          setTx({ busy: true, step: "Refreshing the price" });
          const fresh = await buildAndCheck(pickedRoute);
          if (!fresh || !fresh.check.ok || !sameAddr(fresh.route.spender, r.spender)) {
            setReview(fresh);
            setTx({ busy: false, hashes, error: `The price moved while you approved, so the ${verb} was stopped. Check the new numbers and confirm again.` });
            return;
          }
          if (BigInt(fresh.route.minOut) < BigInt(r.minOut)) {
            setReview(fresh);
            setTx({ busy: false, hashes });
            setNote("Your approval is done, but the minimum went down since you confirmed. Check the new numbers and confirm again.");
            return;
          }
          current = fresh;
          setReview(fresh);
        }
        await finalCheck(current.route);
        setTx({ busy: true, step: `Step ${total} of ${total}: ${verb}` });
        const s = swapCall(current.route);
        // No Builder Code on the aggregator's own swap calldata (some routers read their calldata length); the
        // approval and the vault move in this flow carry it.
        const h2 = await walletClient.sendTransaction({ account, chain: CHAIN, to: s.to, data: s.data, value: 0n });
        hashes.push(h2);
        const rc2 = await publicClient.waitForTransactionReceipt({ hash: h2 });
        if (rc2.status !== "success")
          throw new Error(selling ? `The sale failed on-chain. Your ${asset.symbol} is in your wallet; you can sell again or move it back to your vault.` : "The buy failed on-chain. Your USDC stayed in your wallet.");
      }
      await queryClient.invalidateQueries();
      setTx({
        busy: false,
        hash: hashes.at(-1),
        hashes,
        done: selling
          ? `Sold. At least ${fmtUsdc(BigInt(current.route.minOut))} USDC went to your wallet.`
          : `Bought. At least ${fmtAsset(BigInt(current.route.minOut), asset.decimals)} ${asset.symbol} went to your vault.`,
      });
      onDone?.();
    } catch (e) {
      setTx({ busy: false, hashes, hash: hashes.at(-1), error: explainTxError(e) });
    }
  }, [review, pickedRoute, account, vault, receiver, publicClient, chainId, address, walletClient, buildAndCheck, preSign, neededFromVault, queryClient, amount, asset.decimals, asset.symbol, asset.token, onDone, selling]);

  const age = list ? Math.max(0, Math.floor((now - list.quotedAt) / 1000)) : 0;
  const reviewAge = review ? Math.max(0, Math.floor((now - review.at) / 1000)) : 0;

  return { selling, valid, list, listError, loading, picked, pickedRoute, review, checking, note, tx, age, reviewAge, fmtIn, fmtOut, load, select, check, back, buy };
}

export type RoutesState = ReturnType<typeof useRoutes>;

/** The routes as buttons: a grid of tiles (Pay page), or a single-choice list with arrow keys (Invest trade box). */
export function RouteRows({ rt, asset, selectedId, onSelect, layout = "grid" }: { rt: RoutesState; asset: Asset; selectedId: string | null | undefined; onSelect: (r: RankedRoute) => void; layout?: "grid" | "list" }) {
  const group = useRef<HTMLUListElement>(null);
  const { list, selling, fmtOut, tx, checking } = rt;
  if (!list) return null;
  const disabled = tx.busy || checking;

  if (layout === "grid")
    return (
      <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3" aria-label="Routes">
        {list.routes.map((r) => {
          const out = BigInt(r.out);
          const selected = r.id === selectedId;
          return (
            <li key={r.id}>
              <button
                type="button"
                onClick={() => onSelect(r)}
                disabled={disabled}
                aria-pressed={selected}
                className={cx("h-full w-full rounded-xl border px-3 py-2.5 text-left transition-colors", selected ? "border-brand bg-brand-soft" : "border-line hover:border-ink-soft")}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-[13px] font-semibold text-ink">
                    {r.toolName}
                    {r.via && <span className="font-normal text-muted"> via {r.via}</span>}
                  </span>
                  {r.best && <Badge tone="grow">Best</Badge>}
                </div>
                <div className="mt-1 text-[15px] font-semibold tabular-nums text-ink">{fmtOut(out)}</div>
                <div className="mt-1 grid gap-0.5 text-[11px] tabular-nums text-muted">
                  <span>
                    {selling ? "" : r.valueUsdc ? `Worth about ${usd(BigInt(r.valueUsdc))} · ` : "Value not available · "}
                    {usd(BigInt(r.rateUsdc))} per {asset.symbol}
                  </span>
                  <span>
                    Network cost {gasLabel(r.gasUsd)}
                    {r.feeLabel ? ` · ${r.feeLabel} included` : ""}
                  </span>
                </div>
              </button>
            </li>
          );
        })}
      </ul>
    );

  // Arrow keys move the choice, as in any radio group; Tab enters at the chosen route.
  const ids = list.routes.map((r) => r.id);
  const current = Math.max(0, ids.indexOf(selectedId ?? ""));
  function onKey(e: React.KeyboardEvent) {
    const step = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
    if (!step || disabled || !list) return;
    e.preventDefault();
    const next = (current + step + ids.length) % ids.length;
    onSelect(list.routes[next]);
    group.current?.querySelectorAll<HTMLButtonElement>("[role=radio]")[next]?.focus();
  }

  return (
    <ul ref={group} role="radiogroup" aria-label="Routes" className="divide-y divide-line-soft" onKeyDown={onKey}>
      {list.routes.map((r, i) => {
        const out = BigInt(r.out);
        const selected = i === current;
        return (
          <li key={r.id} className="py-1 first:pt-0 last:pb-0">
            <button
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={selected ? 0 : -1}
              onClick={() => onSelect(r)}
              disabled={disabled}
              className={cx(
                "w-full rounded-xl border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand/40",
                selected ? "border-brand bg-brand-soft" : "border-transparent hover:bg-hover",
              )}
            >
              <div className="flex items-baseline justify-between gap-3">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="truncate text-[15px] font-semibold tabular-nums text-ink">{fmtOut(out)}</span>
                  {r.best && <Badge tone="grow">Best</Badge>}
                </span>
                {!selling && <span className="shrink-0 text-[13px] tabular-nums text-muted">{r.valueUsdc ? `≈ ${usd(BigInt(r.valueUsdc))}` : "Value not available"}</span>}
              </div>
              <div className="mt-0.5 truncate text-[13px] text-ink-soft">
                {r.toolName}
                {r.via && <span className="text-muted"> via {r.via}</span>}
              </div>
              <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] tabular-nums text-muted">
                <span>
                  {usd(BigInt(r.rateUsdc))} per {asset.symbol}
                </span>
                <span>Network {gasLabel(r.gasUsd)}</span>
                {r.feeLabel && <span>{r.feeLabel} included</span>}
              </div>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** "Skipped to stay within its free limit", when a service was left out of this list. */
export function LimitedSources({ rt }: { rt: RoutesState }) {
  const limited = rt.list?.sources.filter((s) => s.status === "limited") ?? [];
  if (limited.length === 0) return null;
  return <p className="mt-2 text-xs text-muted">{limited.map((s) => s.name).join(", ")} skipped to stay within its free limit.</p>;
}

/** What the built and checked route will do, before the person signs. */
export function RouteReviewRows({ rt, asset, amount }: { rt: RoutesState; asset: Asset; amount: bigint }) {
  const { review, selling, fmtIn, fmtOut, reviewAge } = rt;
  if (!review) return null;
  return (
    <>
      <Row label="Who fills it">{filler(review.route)}</Row>
      <Row label="Estimated">{fmtOut(BigInt(review.route.out))}</Row>
      <Row
        label="You get at least"
        tip={selling ? "If the price moves more than this allows, the trade fails and your stock stays put." : "If the price moves more than this allows, the trade fails and your USDC stays in your wallet."}
      >
        {fmtOut(BigInt(review.route.minOut))}
      </Row>
      <Row label={selling ? "You sell" : "You pay"}>{fmtIn(amount)}</Row>
      {review.route.feeLabel && (
        <Row label="Service fee">
          {review.route.feeLabel}
          {review.route.feeUsdc ? `: ${fmtUsdc(BigInt(review.route.feeUsdc))} USDC` : ""}, in the estimate
        </Row>
      )}
      <Row label="Stackday fee">None</Row>
      <Row label="Goes to">{selling ? "Your wallet, as USDC" : "Your Stackday vault"}</Row>
      {selling && <Row label="From">Your Stackday vault first, then your wallet</Row>}
      <Row label="Approval">Exactly {fmtIn(amount)}, to this route only</Row>
      {review.check.ok ? (
        <p className="mt-2 text-xs text-grow">
          Checked before signing: {selling ? `your wallet would receive ${fmtUsdc(review.check.received)} USDC.` : `your vault would receive ${fmtAsset(review.check.received, asset.decimals)} ${asset.symbol}.`}
        </p>
      ) : (
        <div className="mt-2">
          <Notice tone="danger">{review.check.reason}</Notice>
        </div>
      )}
      {review.oracle === "stale" && (
        <p className="mt-2 text-xs text-warn">
          The market is closed, so the last market price was used: the minimum must be worth at least 90% of what you {selling ? "sell" : "pay"} at that price.
        </p>
      )}
      <p className="mt-2 text-xs text-muted">
        Price from {reviewAge} s ago.{reviewAge > 30 ? " It will be refreshed before you sign." : ""} Stackday takes no fee on this {selling ? "sale" : "buy"}.
      </p>
    </>
  );
}

export const routesTip = (selling: boolean) =>
  selling
    ? "Several trading services quote your sale. You pick one and sign in your own wallet. The stock leaves your vault and the USDC goes to your wallet. Stackday takes no fee on these sales."
    : "Several trading services quote your buy. You pick one and sign in your own wallet. The stock goes straight into your Stackday vault. Stackday takes no fee on these buys.";

/** The Pay page's route card: picking a route builds and checks it straight away, as before. */
export function RoutePicker(props: Props) {
  const { asset, amount, vault, account } = props;
  const rt = useRoutes(props);
  const { selling, valid, list, listError, loading, picked, pickedRoute, review, checking, note, tx, age, fmtIn, load, check, buy } = rt;
  if (!FEATURES.aggregatorBuys) return null;

  return (
    <Card
      title="Pick a route"
      tip={routesTip(selling)}
      action={
        <Button variant="secondary" size="sm" onClick={load} disabled={loading || !valid || tx.busy}>
          {loading ? "Loading" : "Refresh"}
        </Button>
      }
    >
      {!valid && <Empty>{selling ? "Enter an amount to sell to see routes." : "Enter an amount from 1 to 10,000 USDC to see routes."}</Empty>}
      {valid && loading && !list && (
        <div className="grid gap-2">
          <Skeleton className="h-14 rounded-xl" />
          <Skeleton className="h-14 rounded-xl" />
          <Skeleton className="h-14 rounded-xl" />
        </div>
      )}
      {valid && listError && <Notice tone="warn">{listError}</Notice>}

      {list && (
        <>
          <p className="mb-2 text-xs text-muted">
            {list.routes.length} routes for {fmtIn(amount)}, quoted {age} s ago. Estimates include each service&apos;s own fees.
          </p>
          <RouteRows rt={rt} asset={asset} selectedId={picked} onSelect={check} />
          <LimitedSources rt={rt} />
        </>
      )}

      {checking && <p className="mt-3 text-[13px] text-muted">Building the route and checking it before you sign.</p>}
      {note && (
        <div className="mt-3">
          <Notice tone="warn">{note}</Notice>
        </div>
      )}

      {review && pickedRoute && (
        <div className="mt-4 border-t border-line-soft pt-3">
          <RouteReviewRows rt={rt} asset={asset} amount={amount} />
          <Button className="mt-3 w-full" onClick={buy} disabled={tx.busy || checking || !review.check.ok}>
            {selling ? "Sell in my wallet" : "Buy in my wallet"}
          </Button>
        </div>
      )}
      {valid && (!account || !vault) && list && <p className="mt-3 text-xs text-muted">Connect your wallet and open your vault to {selling ? "sell" : "buy"}.</p>}
      <TxStatus state={tx} />
    </Card>
  );
}
