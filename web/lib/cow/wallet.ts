/**
 * Which wallets can use CoW recurring buys. Pure, tested in wallet.test.ts.
 *
 * CoW Swap offers EOA TWAP only to plain wallets (`isEoa`), and counts an EIP-7702 delegated account as one
 * (libs/wallet/src/wagmi/utils/isEip7702EOA.utils.ts: code starting with 0xef0100, or a provider that echoes the
 * account address as its code). We follow it: a 7702 account still has its own key, sends normal transactions, and
 * `executeOwnHooks` derives the shed from that same address. Any other code means a smart contract wallet (Coinbase
 * Smart Wallet, Safe): the setup has not been checked for those, so the flow is not offered.
 */
import type { Address } from "./constants.ts";

export type AccountKind = "eoa" | "eip7702" | "contract";

/** CoW Swap's isEip7702EOA. */
export function isEip7702EOA(code: string, account: string): boolean {
  return code.toLowerCase().startsWith("0xef0100") || code.toLowerCase() === account.toLowerCase();
}

export function accountKind(code: string | undefined | null, account: Address): AccountKind {
  if (!code || code === "0x" || /^0x0*$/.test(code)) return "eoa";
  return isEip7702EOA(code, account) ? "eip7702" : "contract";
}

export const canUseCowRecurring = (kind: AccountKind) => kind !== "contract";

/** True when an address has contract code (the vault must exist before it can receive buys). */
export const hasCode = (code: string | undefined | null) => !!code && code !== "0x" && !/^0x0*$/.test(code);
