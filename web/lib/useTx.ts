"use client";

import { useCallback, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { erc20Abi, type Abi, type WalletClient } from "viem";
import { baseSepolia } from "viem/chains";
import { useAccount, usePublicClient, useWalletClient, useWriteContract } from "wagmi";
import { CHAIN_ID, type Address } from "./contracts";
import { refreshAll } from "./refresh";
import { explainTxError } from "./txError";
import { assertLiveChain, networkError, pinnedToChain } from "./walletChain";

export type Call = {
  label: string;
  address: Address;
  abi: Abi | readonly unknown[];
  functionName: string;
  args?: readonly unknown[];
};

export type TxState = {
  busy: boolean;
  step?: string;
  error?: string;
  hash?: `0x${string}`;
  /** Every transaction hash of the last run, in order (one for a batch, one per step otherwise). */
  hashes?: `0x${string}`[];
  done?: string;
};

/**
 * Sends one or more transactions.
 * - Wallets that can sign a batch atomically (EIP-5792, for example Coinbase Smart Wallet or a
 *   MetaMask smart account) get every step in ONE signature, all or nothing.
 * - Other wallets get the steps one after another, each simulated first (so a failure is caught
 *   before the wallet opens) and sent with 60% extra gas, because lending market interest can
 *   make the real cost higher than the estimate.
 * Pages also fold their vault steps into one multicall (lib/batch.ts), so even plain wallets sign
 * once for the vault part.
 */
/** True when the wallet says it can run a batch of calls atomically on this chain (EIP-5792). */
export async function canBatchAtomically(
  walletClient: WalletClient,
  account: Address,
): Promise<boolean> {
  try {
    const caps = (await walletClient.getCapabilities({ account, chainId: CHAIN_ID })) as { atomic?: { status?: string } };
    return caps.atomic?.status === "supported" || caps.atomic?.status === "ready";
  } catch {
    return false; // the wallet does not support EIP-5792: send the steps one by one
  }
}

export function useTx() {
  const { address, chainId } = useAccount();
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();
  const { data: walletClient } = useWalletClient();
  const queryClient = useQueryClient();
  const [state, setState] = useState<TxState>({ busy: false });
  // The hashes of the last run, readable right after `run` resolves (state updates land later).
  const lastHashes = useRef<`0x${string}`[]>([]);

  const run = useCallback(
    async (
      calls: Call[],
      doneMessage = "Done.",
      opts: {
        /** The hash the moment the wallet returns it (again with the new hash if the wallet speeds it up). */
        onSent?: (hash: `0x${string}`) => void;
        /** The wallet cancelled or replaced a sent transaction, so it did not run. */
        onReplaced?: (hash: `0x${string}`) => void;
        /** Right before the wallet is asked to sign a step (after the simulation and gas estimate). */
        onAsking?: () => void;
        /** The run failed; `e` says why (for example the person refused in the wallet). */
        onFailed?: (e: unknown) => void;
      } = {},
    ) => {
      if (!address || !publicClient) {
        setState({ busy: false, error: "Connect your wallet first." });
        return false;
      }
      // The pre-checks read Base Sepolia, so a wallet on any other network must not sign: it would
      // send to the wrong chain (with real gas on mainnet) while the receipt wait polls Base Sepolia.
      const wrong = networkError(chainId);
      if (wrong) {
        setState({ busy: false, error: wrong });
        return false;
      }
      let hash: `0x${string}` | undefined;
      const hashes: `0x${string}`[] = [];
      lastHashes.current = hashes;
      try {
        if (calls.length > 1 && !opts.onSent && walletClient && (await canBatchAtomically(walletClient, address))) {
          setState({ busy: true, step: `${calls.length} steps in one signature` });
          // viem does not stop sendCalls on another network (it passes the chain id and the wallet
          // must honour it), so read the wallet's live network right before asking it to sign.
          await assertLiveChain(() => walletClient.getChainId());
          const { id } = await walletClient.sendCalls({
            account: address,
            chain: baseSepolia,
            forceAtomic: true,
            calls: calls.map((c) => ({ to: c.address, abi: c.abi as Abi, functionName: c.functionName, args: c.args ?? [] })),
          });
          const result = await walletClient.waitForCallsStatus({ id, timeout: 180_000 });
          hash = result.receipts?.at(-1)?.transactionHash;
          for (const r of result.receipts ?? []) if (r.transactionHash && !hashes.includes(r.transactionHash)) hashes.push(r.transactionHash);
          if (result.status !== "success") throw new Error("The batch failed on-chain. Nothing in it was applied.");
          await refreshAll(queryClient);
          setState({ busy: false, hash, hashes, done: doneMessage });
          return hash ?? true;
        }
        for (const [i, call] of calls.entries()) {
          setState({ busy: true, step: calls.length > 1 ? `Step ${i + 1} of ${calls.length}: ${call.label}` : call.label, hashes: [...hashes] });
          const request = {
            account: address,
            address: call.address,
            abi: call.abi as Abi,
            functionName: call.functionName,
            args: call.args ?? [],
          };
          await publicClient.simulateContract(request);
          const gas = await publicClient.estimateContractGas(request);
          opts.onAsking?.();
          hash = await writeContractAsync(
            pinnedToChain({
            address: request.address,
            abi: request.abi,
            functionName: request.functionName,
            args: request.args,
            gas: (gas * 16n) / 10n,
          }),
          );
          hashes.push(hash);
          // Saved by the caller before the receipt wait, so a sent payment is never lost.
          opts.onSent?.(hash);
          // viem returns the replacement's receipt when the wallet replaces a transaction. A speed-up
          // ("repriced") is the same payment; a cancel or a different transaction is not.
          let replaced = false;
          const sentHash = hash;
          const receipt = await publicClient.waitForTransactionReceipt({
            hash,
            onReplaced: (r) => {
              if (r.reason === "repriced") opts.onSent?.(r.transaction.hash);
              else replaced = true;
            },
          });
          if (replaced) {
            opts.onReplaced?.(sentHash);
            throw new Error(`Your wallet cancelled or replaced "${call.label}", so it did not run.`);
          }
          if (receipt.status !== "success") throw new Error(`"${call.label}" failed on-chain.`);
        }
        await refreshAll(queryClient);
        setState({ busy: false, hash, hashes, done: doneMessage });
        return hash ?? true;
      } catch (e) {
        setState({ busy: false, error: explainTxError(e), hash, hashes });
        opts.onFailed?.(e);
        return false;
      }
    },
    [address, chainId, publicClient, writeContractAsync, walletClient, queryClient],
  );

  /** Adds a USDC or token approval step only when the current allowance is too small. */
  const withApproval = useCallback(
    async (token: Address, spender: Address, amount: bigint, label: string): Promise<Call[]> => {
      if (!address || !publicClient || amount === 0n) return [];
      const allowance = await publicClient.readContract({
        address: token,
        abi: erc20Abi,
        functionName: "allowance",
        args: [address, spender],
      });
      if (allowance >= amount) return [];
      return [{ label, address: token, abi: erc20Abi, functionName: "approve", args: [spender, amount] }];
    },
    [address, publicClient],
  );

  const reset = useCallback(() => setState({ busy: false }), []);
  /** Every transaction hash of the last run, in order. */
  const hashesOfLastRun = useCallback(() => [...lastHashes.current], []);
  return { state, run, withApproval, reset, hashesOfLastRun };
}
