"use client";

import { erc20Abi, type ContractFunctionParameters } from "viem";
import { useReadContracts } from "wagmi";
import { factoryAbi, lendingAdapterAbi, mockFeedAbi, mockStockAbi, payrollAbi, routerAbi, vaultAbi } from "./abis";
import { ADDR, ASSETS, ZERO, type Address } from "./contracts";
import { baseKeys, toPortfolio, type Reads } from "./portfolioData";

type Calls = readonly ContractFunctionParameters[];
const REFRESH = 10_000;

export type { Position, Schedule } from "./portfolioData";

export type Portfolio = ReturnType<typeof usePortfolio>;

/** Everything the app shows about one address, refreshed every 10 seconds. */
export function usePortfolio(user: Address | undefined) {
  const who = user ?? ZERO;

  const base = useReadContracts({
    contracts: [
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
    ] as unknown as Calls,
    query: { refetchInterval: REFRESH },
  });

  const { vault: v, runIds, scheduleIds } = baseKeys(user, base.data as Reads);

  const assetCalls = ASSETS.flatMap((a) => [
    { address: a.feed, abi: mockFeedAbi, functionName: "latestRoundData" },
    { address: a.feed, abi: mockFeedAbi, functionName: "frozen" },
    { address: a.token, abi: mockStockAbi, functionName: "transfersPaused" },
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

  const detail = useReadContracts({
    contracts: [...assetCalls, ...vaultCalls, ...claimCalls, ...scheduleCalls] as unknown as Calls,
    query: { refetchInterval: REFRESH, enabled: base.isSuccess },
  });

  const data = toPortfolio(user, base.data as Reads, detail.data as Reads);
  const loading = !!(base.isLoading || detail.isLoading || (base.isSuccess && detail.isPending));
  const allKnown = Object.values(data.known).every(Boolean);
  return {
    ...data,
    loading,
    /** Finished trying, and something could not be read: pages show "Could not load" with `retry`. */
    failed: !!user && !loading && (base.isError || detail.isError || !allKnown),
    retry: () => {
      void base.refetch();
      void detail.refetch();
    },
    /** True when reads failed (#110): amounts shown would be wrong, so money actions must wait. */
    readFailed: !!user && (base.isError || detail.isError || (!loading && !allKnown)),
  };
}
