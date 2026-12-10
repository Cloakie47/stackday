import type { Eip1193Provider, JsonRpcSigner, TransactionRequest } from "ethers";
import { CHAIN_ID } from "./contracts.ts";
import { NETWORK, wrongNetworkMessage } from "./network.ts";

/** Shown when the wallet is on another network; the same words as `useTx`. */
export const WRONG_NETWORK = wrongNetworkMessage();

type Request = (args: { method: string; params?: unknown[] }) => Promise<unknown>;

/**
 * Refuses unless the wallet itself says it is on this network (Base Sepolia, or Base on the mainnet pilot). Asks the wallet (`eth_chainId`)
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

/** The wrong-network message for a wallet whose chain (from wagmi) is not `expected`, or undefined. */
export const networkError = (chainId: number | undefined, expected: number = CHAIN_ID) => (chainId === expected ? undefined : WRONG_NETWORK);

/** Reads the wallet's live chain (for example viem's `walletClient.getChainId`) and refuses another network. */
export async function assertLiveChain(getChainId: () => Promise<number>, expected: number = CHAIN_ID): Promise<void> {
  if ((await getChainId()) !== expected) throw new Error(WRONG_NETWORK);
}

/** Write arguments pinned to the app's chain, so wagmi/viem make the wallet refuse a send on another network. */
export function pinnedToChain<T extends object>(args: T): T & { chainId: typeof CHAIN_ID } {
  return { ...args, chainId: CHAIN_ID };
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
): JsonRpcSigner & { onSent?: (hash: string, tx: TransactionRequest) => void; onAsking?: (tx: TransactionRequest) => void } {
  const provider = new ethers.BrowserProvider(wallet, { chainId: expected, name: NETWORK.key });
  class Checked extends ethers.JsonRpcSigner {
    /** Called with each hash the moment the wallet returns it, before any wait (payday records). */
    onSent?: (hash: string, tx: TransactionRequest) => void;
    /** Called right before the wallet is asked to send (after every check), for payday records. */
    onAsking?: (tx: TransactionRequest) => void;
    override async sendUncheckedTransaction(tx: TransactionRequest): Promise<string> {
      // Order matters: ethers would estimate gas INSIDE super.sendUncheckedTransaction, after our
      // check, so a switch during estimation used to slip through. Estimate first (Fairblock sets no
      // gasLimit), then check the wallet's network, then send pinned to the expected chain id so the
      // wallet itself refuses if it switches while its popup is open.
      let gasLimit = tx.gasLimit;
      if (gasLimit == null) {
        try {
          gasLimit = await this.provider.estimateGas({ ...tx, from: address });
        } catch (e) {
          // An estimate that failed because the wallet is on another network says so plainly.
          await assertWalletChain((a) => wallet.request(a), expected);
          throw e;
        }
      }
      await assertWalletChain((a) => wallet.request(a), expected);
      this.onAsking?.(tx);
      const hash = await super.sendUncheckedTransaction({ ...tx, gasLimit, chainId: expected });
      this.onSent?.(hash, tx);
      return hash;
    }
  }
  return new Checked(provider, address);
}

/**
 * The signer private pay uses (lib/confidential.ts): refuses at once if the wallet is on another
 * network, then returns the network-checked signer (never a plain one).
 */
export async function signerForWallet(
  ethers: Pick<typeof import("ethers"), "BrowserProvider" | "JsonRpcSigner">,
  walletClient: { transport: unknown; account: { address: string } },
  expected: number = CHAIN_ID,
) {
  const wallet = walletClient.transport as Eip1193Provider;
  await assertWalletChain((a) => wallet.request(a), expected);
  return chainCheckedSigner(ethers, wallet, walletClient.account.address, expected);
}
