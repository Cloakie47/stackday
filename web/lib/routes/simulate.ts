/**
 * The check before signing: one eth_simulateV1 call (viem `simulateCalls`) over
 *   [vault token balance, wallet USDC, approve(spender, amount), swap, vault token balance, wallet USDC]
 * from the person's own wallet, on the latest block. Nothing is sent. `checkSimulation` (core.ts) then decides,
 * using the balances and every ERC-20 Transfer event the approve and swap calls emit.
 */
import { erc20Abi, parseAbi, type PublicClient } from "viem";
import { USDC_BASE, checkSellSimulation, checkSimulation, transfersFromLogs, type BuiltRoute, type SimCheck, type SimResult, type Transfer } from "./core.ts";

/** The token a route spends: USDC on a buy, the asset on a sell. */
export const spentToken = (r: BuiltRoute) => (r.side === "sell" ? r.token : USDC_BASE);
/** Approve exactly the amount of the spent token, never more. */
export const approveCall = (r: BuiltRoute) => ({ to: spentToken(r), abi: erc20Abi, functionName: "approve" as const, args: [r.spender, BigInt(r.amountIn)] as const });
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

const vaultWithdrawAbi = parseAbi(["function withdraw(address token, uint256 amount, address to)"]);

/** Moves `amount` of the asset from the person's own Stackday vault to their wallet (vault owner only). */
export const withdrawCall = (stackVault: `0x${string}`, token: `0x${string}`, amount: bigint, to: `0x${string}`) => ({
  to: stackVault,
  abi: vaultWithdrawAbi,
  functionName: "withdraw" as const,
  args: [token, amount, to] as const,
});

/**
 * The check before signing a sell, from the person's own wallet on the latest block:
 *   [wallet asset, wallet USDC, (withdraw from the vault), approve(spender, amount), swap, wallet asset, wallet USDC].
 * `fromVault` is how much the batch first moves out of the vault (0 when the wallet already holds enough).
 */
export async function simulateSell(
  client: Pick<PublicClient, "simulateCalls">,
  r: BuiltRoute,
  stackVault: `0x${string}`,
  fromVault: bigint,
): Promise<{ check: SimCheck }> {
  const bal = (token: `0x${string}`) => ({ to: token, abi: erc20Abi, functionName: "balanceOf" as const, args: [r.account] as const });
  const steps = [...(fromVault > 0n ? [withdrawCall(stackVault, r.token, fromVault, r.account)] : []), approveCall(r), swapCall(r)];
  try {
    const sim = await client.simulateCalls({
      account: r.account,
      validation: false,
      calls: [bal(r.token), bal(USDC_BASE), ...steps, bal(r.token), bal(USDC_BASE)],
    });
    const res: SimResult = sim.results.map((x) => ({ ok: x.status === "success", value: typeof x.result === "bigint" ? x.result : undefined }));
    const n = steps.length;
    const stepResults = sim.results.slice(2, 2 + n);
    const logs = stepResults.flatMap((x) => (x as { logs?: { address: string; topics: readonly string[]; data: string }[] }).logs ?? []);
    const swapOk = stepResults[n - 1]?.status === "success";
    const transfers = swapOk && logs.length === 0 ? null : transfersFromLogs(logs);
    return {
      check: checkSellSimulation(
        { before: res.slice(0, 2), steps: res.slice(2, 2 + n), after: res.slice(2 + n) },
        { amount: BigInt(r.amountIn), minOut: BigInt(r.minOut), account: r.account, stackVault: fromVault > 0n ? stackVault : null, token: r.token, transfers },
      ),
    };
  } catch {
    return { check: { ok: false, reason: "The check before signing could not run. Try again." } };
  }
}
