/**
 * The check before signing: one eth_simulateV1 call (viem `simulateCalls`) over
 *   [vault token balance, wallet USDC, approve(spender, amount), swap, vault token balance, wallet USDC]
 * from the person's own wallet, on the latest block. Nothing is sent. `checkSimulation` (core.ts) then decides,
 * using the balances and every ERC-20 Transfer event the approve and swap calls emit.
 */
import { erc20Abi, parseAbi, type PublicClient } from "viem";
import { USDC_BASE, checkSimulation, transfersFromLogs, type BuiltRoute, type SimCheck, type SimResult, type Transfer } from "./core.ts";

/** Approve exactly the amount, never more. */
export const approveCall = (r: BuiltRoute) => ({ to: USDC_BASE, abi: erc20Abi, functionName: "approve" as const, args: [r.spender, BigInt(r.amountIn)] as const });
export const swapCall = (r: BuiltRoute) => ({ to: r.to, data: r.data, value: 0n });

export async function simulateRoute(client: Pick<PublicClient, "simulateCalls">, r: BuiltRoute): Promise<{ results: SimResult | null; check: SimCheck }> {
  const bal = (token: `0x${string}`, who: `0x${string}`) => ({ to: token, abi: erc20Abi, functionName: "balanceOf" as const, args: [who] as const });
  let results: SimResult | null = null;
  let transfers: Transfer[] | null = null;
  try {
    const sim = await client.simulateCalls({
      account: r.account,
      // Gas and fee checks are the wallet's job; this run is about where the tokens go.
      validation: false,
      calls: [bal(r.token, r.vault), bal(USDC_BASE, r.account), approveCall(r), swapCall(r), bal(r.token, r.vault), bal(USDC_BASE, r.account)],
    });
    results = sim.results.map((x, i) => {
      const ok = x.status === "success";
      if (!ok) return { ok };
      if (i === 2 || i === 3) return { ok };
      return { ok, value: typeof x.result === "bigint" ? x.result : undefined };
    });
    const logs = [2, 3].flatMap((i) => (sim.results[i] as { logs?: { address: string; topics: readonly string[]; data: string }[] }).logs ?? []);
    // A successful swap with no logs at all means the RPC did not return them: fail closed.
    transfers = sim.results[3]?.status === "success" && logs.length === 0 ? null : transfersFromLogs(logs);
  } catch {
    results = null;
  }
  return {
    results,
    check: checkSimulation(results, { amount: BigInt(r.amountIn), minOut: BigInt(r.minOut), account: r.account, vault: r.vault, token: r.token, transfers }),
  };
}

const feedAbi = parseAbi(["function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)", "function decimals() view returns (uint8)"]);

/** The Chainlink price in 8 decimals and its update time, or undefined when it cannot be read (callers refuse). */
export async function readOracle(client: Pick<PublicClient, "readContract">, feed: `0x${string}` | undefined): Promise<{ price: bigint; updatedAt: number } | undefined> {
  if (!feed || /^0x0{40}$/i.test(feed)) return undefined;
  try {
    const [round, decimals] = await Promise.all([
      client.readContract({ address: feed, abi: feedAbi, functionName: "latestRoundData" }),
      client.readContract({ address: feed, abi: feedAbi, functionName: "decimals" }),
    ]);
    const answer = round[1];
    if (answer <= 0n) return undefined;
    const price = decimals === 8 ? answer : decimals > 8 ? answer / 10n ** BigInt(decimals - 8) : answer * 10n ** BigInt(8 - decimals);
    return { price, updatedAt: Number(round[3]) };
  } catch {
    return undefined;
  }
}
