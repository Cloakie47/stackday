"use client";

import { useReadContracts } from "wagmi";
import { factoryAbi, payrollAbi, routerAbi } from "./abis";
import { ADDR, BORROW_FEE_BPS, EARN_FEE_BPS, SIP_FEE_BPS, ZERO } from "./contracts";

export type Fees = {
  /** Fee on recurring buys, in basis points (Payroll payday plans and SipRouter plans). */
  sip: bigint;
  borrow: bigint;
  earn: bigint;
  /** True once all values were read from the contracts; false while they come from the deployment file. */
  fromChain: boolean;
};

/**
 * The fees the deployed contracts actually charge, read on chain, so screens are right before and
 * after a redeploy (the live testnet charges 0.15% / 0.1% / 0.1% until the redeploy that sets
 * 0.1% / 0 / 0). Until the reads arrive, or if they fail, the deployment file's values are used.
 * If Payroll and SipRouter disagree on the recurring fee, the higher one is shown.
 */
export function useFees(): Fees {
  const r = useReadContracts({
    contracts: [
      { address: ADDR.payroll, abi: payrollAbi, functionName: "sipFeeBps" },
      { address: ADDR.router, abi: routerAbi, functionName: "sipFeeBps" },
      { address: ADDR.factory, abi: factoryAbi, functionName: "borrowFeeBps" },
      { address: ADDR.factory, abi: factoryAbi, functionName: "earnFeeBps" },
    ],
    query: { staleTime: 10 * 60_000 },
  });
  const v = (i: number) => {
    const x = r.data?.[i];
    return x && x.status === "success" ? BigInt(x.result as number) : undefined;
  };
  const [p, s, b, e] = [v(0), v(1), v(2), v(3)];
  const sip = p !== undefined && s !== undefined ? (p > s ? p : s) : (p ?? s ?? SIP_FEE_BPS);
  return { sip, borrow: b ?? BORROW_FEE_BPS, earn: e ?? EARN_FEE_BPS, fromChain: p !== undefined && (s !== undefined || ADDR.router === ZERO) && b !== undefined && e !== undefined };
}
