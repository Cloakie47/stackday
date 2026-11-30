import type { Eip1193Provider, JsonRpcSigner, TransactionRequest } from "ethers";
import { CHAIN_ID } from "./contracts.ts";

/** Shown when the wallet is on another network; the same words as `useTx`. */
export const WRONG_NETWORK = "Your wallet is on another network. Switch it to Base Sepolia, then try again.";

type Request = (args: { method: string; params?: unknown[] }) => Promise<unknown>;

/**
 * Refuses unless the wallet itself says it is on Base Sepolia. Asks the wallet (`eth_chainId`)
 * every time instead of trusting a cached client or provider, because the wallet can switch network
 * after the page loaded, or between two payments.
 */
export async function assertWalletChain(request: Request, expected: number = CHAIN_ID): Promise<void> {
  let id: number;
  try {
    id = Number(BigInt((await request({ method: "eth_chainId" })) as string));
  } catch {
    throw new Error(WRONG_NETWORK);
  }
  if (id !== expected) throw new Error(WRONG_NETWORK);
}

/**
 * An ethers signer for the wallet that checks the wallet's real network right before EVERY
 * transaction it sends (ethers routes each send through `sendUncheckedTransaction`), after gas is
 * estimated and just before the send, so a switch after load, during estimation, or in the middle of
 * a private payday is refused before the wallet is asked to sign.
 * `ethers` is passed in so pages can keep loading it lazily.
 */
export function chainCheckedSigner(
  ethers: Pick<typeof import("ethers"), "BrowserProvider" | "JsonRpcSigner">,
  wallet: Eip1193Provider,
  address: string,
  expected: number = CHAIN_ID,
): JsonRpcSigner & { onSent?: (hash: string) => void } {
  const provider = new ethers.BrowserProvider(wallet, { chainId: expected, name: "base-sepolia" });
  class Checked extends ethers.JsonRpcSigner {
    /** Called with each hash the moment the wallet returns it, before any wait (payday records). */
    onSent?: (hash: string) => void;
    override async sendUncheckedTransaction(tx: TransactionRequest): Promise<string> {
      // Order matters: ethers would estimate gas INSIDE super.sendUncheckedTransaction, after our
      // check, so a switch during estimation used to slip through. Estimate first (Fairblock sets no
      // gasLimit), then check the wallet's network, then send pinned to the expected chain id so the
      // wallet itself refuses if it switches while its popup is open.
      const gasLimit = tx.gasLimit ?? (await this.provider.estimateGas({ ...tx, from: address }));
      await assertWalletChain((a) => wallet.request(a), expected);
      const hash = await super.sendUncheckedTransaction({ ...tx, gasLimit, chainId: expected });
      this.onSent?.(hash);
      return hash;
    }
  }
  return new Checked(provider, address);
}
