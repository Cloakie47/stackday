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

/**
 * Wallets with a run in progress, shared by every useTx on the page (lower case). Two cards, or a page
 * and the chat, can never ask the same wallet to send at the same time. Taken before the first await
 * and released in finally, so a double click cannot slip past it and an error cannot leave it locked.
 * The lock is per browser tab: another tab, another device and the private payments of
 * lib/confidential.ts (which sign with ethers) are not covered by it.
 */
const sending = new Set<string>();

/** What the last run may have left on the chain. */
export type LastRun = {
  /** Something may have reached the chain, so sending again could repeat it. */
  maybeSent: boolean;
  /** The wallet was asked and did not say what became of it (or only part of a batch went through). */
  lost: boolean;
  hashes: `0x${string}`[];
};

/** Errors thrown before the wallet is asked anything. */
const NOT_ASKED = new Set(["ConnectorNotConnectedError", "ConnectorAccountNotFoundError", "ConnectorChainMismatchError", "ConnectorUnavailableReconnectingError", "AccountNotFoundError", "ChainMismatchError"]);

/** True only when it is certain that nothing left the wallet: the person said no, or it was never asked. */
export function certainlyNotSent(e: unknown): boolean {
  for (let x = e as { name?: string; code?: unknown; cause?: unknown } | undefined, n = 0; x && typeof x === "object" && n < 10; x = x.cause as typeof x, n++) {
    if (x.code === 4001 || x.code === 5000 || x.name === "UserRejectedRequestError" || (x.name && NOT_ASKED.has(x.name))) return true;
  }
  return false;
}

/** Added to the error when the outcome of a transaction is not known. */
export const CHECK_FIRST = "This may have gone through. Check your wallet's activity before you send it again.";

export function useTx() {
  const { address, chainId } = useAccount();
  const publicClient = usePublicClient();
  const { writeContractAsync } = useWriteContract();
  const { data: walletClient } = useWalletClient();
  const queryClient = useQueryClient();
  const [state, setState] = useState<TxState>({ busy: false });
  // The hashes of the last run, readable right after `run` resolves (state updates land later).
  const lastHashes = useRef<`0x${string}`[]>([]);
  // True from the first line of `run` to its end. State lands a render later, too late for a double click.
  const running = useRef(false);
  // The last run may have put something on the chain (a step went out, or a batch was signed).
  const sent = useRef(false);
  // The wallet was asked for the last step and its outcome is not known.
  const unknown = useRef(false);
  // ...and not even its hash is.
  const lost = useRef(false);

  const run = useCallback(
    /** `onSent` gets every hash known so far, the moment a new one is known (before its receipt). */
    async (calls: Call[], doneMessage = "Done.", onSent?: (hashes: `0x${string}`[]) => void) => {
      if (!address || !publicClient) {
        setState({ busy: false, error: "Connect your wallet first." });
        return false;
      }
      // A second click on the same button: ignored, the first one is still going.
      if (running.current) return false;
      sent.current = false;
      unknown.current = false;
      lost.current = false;
      lastHashes.current = [];
      // The pre-checks read Base Sepolia, so a wallet on any other network must not sign: it would
      // send to the wrong chain (with real gas on mainnet) while the receipt wait polls Base Sepolia.
      const wrong = networkError(chainId);
      if (wrong) {
        setState({ busy: false, error: wrong });
        return false;
      }
      const key = address.toLowerCase();
      if (sending.has(key)) {
        setState({ busy: false, error: "Another transaction is waiting in your wallet. Finish or reject it first. If your wallet shows nothing, refresh the page." });
        return false;
      }
      running.current = true;
      sending.add(key);
      let locked = true;
      const unlock = () => {
        if (locked) sending.delete(key);
        locked = false;
      };
      /** Asks the wallet. From here on it may have gone out, unless the answer says for certain that it did not. */
      const ask = async <T,>(request: () => Promise<T>): Promise<T> => {
        const before = sent.current;
        sent.current = unknown.current = lost.current = true;
        try {
          return await request();
        } catch (e) {
          if (certainlyNotSent(e)) {
            sent.current = before;
            unknown.current = lost.current = false;
          }
          throw e;
        }
      };
      /** The wallet itself, right before it is asked: still this account, still Base Sepolia. */
      const assertWallet = async () => {
        if (!walletClient) throw new Error("Your wallet is not ready yet. Try again.");
        await assertLiveChain(() => walletClient.getChainId());
        const [now] = await walletClient.getAddresses();
        if (now?.toLowerCase() !== key) throw new Error("Your wallet switched to another account, so it was not asked. Switch back, or close this and start again.");
      };
      let hash: `0x${string}` | undefined;
      const hashes: `0x${string}`[] = [];
      lastHashes.current = hashes;
      try {
        if (calls.length > 1 && walletClient && (await canBatchAtomically(walletClient, address))) {
          setState({ busy: true, step: `${calls.length} steps in one signature` });
          // viem does not stop sendCalls on another network (it passes the chain id and the wallet
          // must honour it), so read the wallet's live network right before asking it to sign.
          await assertWallet();
          const { id } = await ask(() => walletClient.sendCalls({
            account: address,
            chain: baseSepolia,
            forceAtomic: true,
            calls: calls.map((c) => ({ to: c.address, abi: c.abi as Abi, functionName: c.functionName, args: c.args ?? [] })),
          }));
          const result = await walletClient.waitForCallsStatus({ id, timeout: 180_000 });
          hash = result.receipts?.at(-1)?.transactionHash;
          for (const r of result.receipts ?? []) if (r.transactionHash && !hashes.includes(r.transactionHash)) hashes.push(r.transactionHash);
          if (hashes.length) onSent?.([...hashes]);
          // 600: the wallet broke its promise and only part of the batch went through.
          if (result.status === "failure" && result.statusCode === 600) throw new Error("Only a part of the batch went through.");
          if (result.status === "failure") sent.current = unknown.current = lost.current = false; // all or nothing: nothing was applied
          if (result.status !== "success") throw new Error(result.status === "failure" ? "The batch failed on-chain. Nothing in it was applied." : "The wallet has not finished the batch.");
          unknown.current = lost.current = false;
          // Nothing is waiting in the wallet any more: a slow refetch must not hold up the other buttons.
          unlock();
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
          await assertWallet();
          // The account is named, so a wallet that switched accounts meanwhile cannot sign with the other one.
          hash = await ask(() =>
            writeContractAsync(
              pinnedToChain({
                account: address,
                address: request.address,
                abi: request.abi,
                functionName: request.functionName,
                args: request.args,
                gas: (gas * 16n) / 10n,
              }),
            ),
          );
          lost.current = false;
          hashes.push(hash);
          onSent?.([...hashes]);
          const receipt = await publicClient.waitForTransactionReceipt({ hash });
          unknown.current = false;
          if (receipt.status !== "success") {
            sent.current = i > 0; // a reverted step changed nothing; an earlier one did
            throw new Error(`"${call.label}" failed on-chain.`);
          }
        }
        unlock();
        await refreshAll(queryClient);
        setState({ busy: false, hash, hashes, done: doneMessage });
        return hash ?? true;
      } catch (e) {
        const text = explainTxError(e);
        setState({ busy: false, error: unknown.current ? `${text}${/[.!?]$/.test(text) ? "" : "."} ${CHECK_FIRST}` : text, hash, hashes });
        return false;
      } finally {
        unlock();
        running.current = false;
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
  /** After a failed run: true when something may have reached the chain, so sending again could repeat it. */
  const maybeSent = useCallback(() => sent.current, []);
  const lastRun = useCallback((): LastRun => ({ maybeSent: sent.current, lost: lost.current, hashes: [...lastHashes.current] }), []);
  return { state, run, withApproval, reset, hashesOfLastRun, maybeSent, lastRun };
}
