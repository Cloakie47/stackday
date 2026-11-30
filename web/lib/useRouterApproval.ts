"use client";

import { useState } from "react";
import { erc20Abi } from "viem";
import { usePublicClient } from "wagmi";
import { routerApprovalCalls } from "./actions";
import { ADDR, type Address } from "./contracts";
import type { ActivePlan, AllowanceChange } from "./planAllowance";
import type { Call } from "./useTx";

/**
 * Builds the calls for a change that touches SipRouter's USDC approval (recurring plans and one-time
 * buys), from the allowance read again at click time. The portfolio's 10-second copy can be stale, and a
 * failed read must never stand in as 0 (issue #108). Returns undefined, with `error` set, when the
 * allowance cannot be read, so the caller sends nothing.
 */
export function useRouterApproval(me: Address | undefined) {
  const publicClient = usePublicClient();
  const [error, setError] = useState<string>();

  async function prepare(plans: readonly ActivePlan[], change: AllowanceChange, actions: Call[], label?: string): Promise<Call[] | undefined> {
    setError(undefined);
    try {
      if (!me || !publicClient) throw new Error("no wallet");
      const allowance = await publicClient.readContract({ address: ADDR.usdc, abi: erc20Abi, functionName: "allowance", args: [me, ADDR.router] });
      return routerApprovalCalls(allowance, plans, change, actions, label).calls;
    } catch {
      setError("Could not read your current approval, so nothing was sent. Try again.");
      return undefined;
    }
  }

  return { prepare, error };
}
