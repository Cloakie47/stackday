"use client";

import { erc20Abi, type ContractFunctionParameters } from "viem";
import { useReadContracts } from "wagmi";
import { factoryAbi, lendingAdapterAbi, mockFeedAbi, mockStockAbi, payrollAbi, routerAbi, vaultAbi } from "./abis";
import { ADDR, ASSETS, ZERO, type Address } from "./contracts";
import { FEATURES } from "./network";
import { BASE_INDEX, PER_ASSET, baseKeys, toPortfolio, type Reads } from "./portfolioData";
import { mergeRecent, type CallKeyInput, type ReadRow, type StickyMemory } from "./stickyReads";

type Calls = readonly ContractFunctionParameters[];
const REFRESH = 10_000;
// Last good answer per call (address, function, arguments), for one failed poll at most 30 s later (lib/stickyReads.ts).
const MEMORY: StickyMemory = new Map();

export type { Position, Schedule } from "./portfolioData";

export type Portfolio = ReturnType<typeof usePortfolio>;

/** Everything the app shows about one address, refreshed every 10 seconds. */
export function usePortfolio(user: Address | undefined) {
  const who = user ?? ZERO;

  const baseCalls = [
    { address: ADDR.factory, abi: factoryAbi, functionName: "vaultOf", args: [who] },
    { address: ADDR.factory, abi: factoryAbi, functionName: "predictVault", args: [who] },
    { address: ADDR.payroll, abi: payrollAbi, functionName: "runIdsOf", args: [who] },
    { address: ADDR.payroll, abi: payrollAbi, functionName: "sipPlan", args: [who] },
    { address: ADDR.payroll, abi: payrollAbi, functionName: "emergencyRuleOf", args: [who] },
    { address: ADDR.payroll, abi: payrollAbi, functionName: "emergencyActive", args: [who] },
    { address: ADDR.usdc, abi: erc20Abi, functionName: "balanceOf", args: [who] },
    { address: ADDR.payroll, abi: payrollAbi, functionName: "employerBalance", args: [who] },
    { address: ADDR.payroll, abi: payrollAbi, functionName: "schedulesOfEmployee", args: [who] },
    { address: ADDR.payroll, abi: payrollAbi, functionName: "schedulesOfEmployer", args: [who] },
    { address: ADDR.usdc, abi: erc20Abi, functionName: "allowance", args: [who, ADDR.router] },
  ] as unknown as Calls;
  const base = useReadContracts({ contracts: baseCalls, query: { refetchInterval: REFRESH } });
  // One failed poll reuses the same call's answer from the last 30 seconds (lib/stickyReads.ts).
  const baseData = mergeRecent(MEMORY, baseCalls as readonly CallKeyInput[], base.data as readonly ReadRow[] | undefined, base.dataUpdatedAt) as Reads;

  const { vault: v, hasVault, runIds, scheduleIds } = baseKeys(user, baseData);

  const assetCalls = ASSETS.flatMap((a) => [
    { address: a.feed, abi: mockFeedAbi, functionName: "latestRoundData" },
    // Mock-only reads (testnet). On mainnet the real feed and token have no such functions: the slots are
    // kept (same offsets) with a harmless read, and "market closed" comes from the price age instead.
    FEATURES.mocks
      ? { address: a.feed, abi: mockFeedAbi, functionName: "frozen" }
      : { address: a.feed, abi: mockFeedAbi, functionName: "decimals" },
    FEATURES.mocks
      ? { address: a.token, abi: mockStockAbi, functionName: "transfersPaused" }
      : { address: a.token, abi: erc20Abi, functionName: "decimals" },
    { address: a.token, abi: erc20Abi, functionName: "balanceOf", args: [v] },
    { address: a.token, abi: erc20Abi, functionName: "balanceOf", args: [who] },
    { address: a.adapter, abi: lendingAdapterAbi, functionName: "collateralOf", args: [v] },
    { address: a.adapter, abi: lendingAdapterAbi, functionName: "debtOf", args: [v] },
    { address: a.adapter, abi: lendingAdapterAbi, functionName: "maxDebt", args: [v] },
    { address: a.adapter, abi: lendingAdapterAbi, functionName: "healthFactor", args: [v] },
    { address: a.adapter, abi: lendingAdapterAbi, functionName: "borrowRatePerSecond" },
    { address: a.adapter, abi: lendingAdapterAbi, functionName: "availableLiquidity" },
    { address: ADDR.router, abi: routerAbi, functionName: "planOf", args: [who, a.token] },
    { address: ADDR.router, abi: routerAbi, functionName: "investedOf", args: [who, a.token] },
    { address: ADDR.payroll, abi: payrollAbi, functionName: "investedOf", args: [who, a.token] },
    { address: v, abi: vaultAbi, functionName: "borrowFeeOf", args: [a.token] },
  ]);
  const vaultCalls = v !== ZERO
    ? [
        { address: v, abi: vaultAbi, functionName: "borrowCapBps" },
        { address: v, abi: vaultAbi, functionName: "earningBalance" },
        { address: ADDR.usdc, abi: erc20Abi, functionName: "balanceOf", args: [v] },
      ]
    : [];
  const claimCalls = runIds.map((id) => ({
    address: ADDR.payroll,
    abi: payrollAbi,
    functionName: "claimable",
    args: [id, who],
  }));
  const scheduleCalls = scheduleIds.map((id) => ({
    address: ADDR.payroll,
    abi: payrollAbi,
    functionName: "getSchedule",
    args: [id],
  }));

  const detailCalls = [...assetCalls, ...vaultCalls, ...claimCalls, ...scheduleCalls] as unknown as Calls;
  const detail = useReadContracts({
    contracts: detailCalls,
    query: { refetchInterval: REFRESH, enabled: base.isSuccess },
  });
  const detailData = mergeRecent(MEMORY, detailCalls as readonly CallKeyInput[], detail.data as readonly ReadRow[] | undefined, detail.dataUpdatedAt) as Reads;

  // Market-closed on mainnet is judged by the price age at the time the data was read, not Date.now() in render.
  const data = toPortfolio(user, baseData, detailData, ASSETS, Math.floor(detail.dataUpdatedAt / 1000));
  const loading = !!(base.isLoading || detail.isLoading || (base.isSuccess && detail.isPending));
  const allKnown = Object.values(data.known).every(Boolean);
  // Reads that failed, by name, for the chat: only the cards that depend on one of them are refused
  // (lib/chat/buildCalls.ts). Balances themselves are covered by `failed` and `known`.
  const bad = (d: Reads, i: number) => d?.[i]?.status === "failure";
  const b = baseData;
  const dd = detailData;
  const vo = ASSETS.length * PER_ASSET;
  const unread = new Set<string>();
  if (bad(b, BASE_INDEX.predictVault)) unread.add("vault");
  if (bad(b, BASE_INDEX.routerAllowance)) unread.add("routerAllowance");
  if (hasVault && bad(dd, vo)) unread.add("borrowCap");
  ASSETS.forEach((a, n) => {
    const o = n * PER_ASSET;
    if (bad(dd, o)) unread.add(`price:${a.symbol}`);
    if (bad(dd, o + 11)) unread.add(`plan:${a.symbol}`);
    if (a.borrowable && bad(dd, o + 10)) unread.add(`liquidity:${a.symbol}`);
    if (hasVault && a.borrowable && bad(dd, o + 14)) unread.add(`fee:${a.symbol}`);
  });
  return {
    ...data,
    loading,
    /** Finished trying, and something could not be read: pages show "Could not load" with `retry`. */
    failed: !!user && !loading && (base.isError || detail.isError || !allKnown),
    /** Names of other reads that failed, such as "routerAllowance" or "fee:mNVDA". */
    unread: unread as ReadonlySet<string>,
    retry: () => {
      void base.refetch();
      void detail.refetch();
    },
    /** True when reads failed (#110): amounts shown would be wrong, so money actions must wait. */
    readFailed: !!user && (base.isError || detail.isError || (!loading && !allKnown)),
    /** When the chain reads behind the rates and prices were last completed, in milliseconds (0: not yet). Shown as "as of". */
    readAt: detail.dataUpdatedAt,
  };
}
