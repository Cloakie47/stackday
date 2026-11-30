import { CHAIN_ID } from "../contracts.ts";
import { confirmAllowed, type PrecheckState } from "./precheck.ts";

/** Everything that decides whether a card may be confirmed at this moment. */
export type ConfirmFacts = {
  nowSec: number;
  expiresAt: number;
  calls: number;
  check: PrecheckState | undefined;
  /** The end of the address or ID was typed (true for a card that needs none). */
  endOk: boolean;
  /** This card was tried before and something may have gone out: its numbers are no longer good. */
  stale: boolean;
  /** The same order was sent and its outcome is not known (hold.ts). */
  held: boolean;
  finished: boolean;
  busy: boolean;
  /** The wallet connected now, and the one the card was made for. */
  connected: string | undefined;
  madeFor: string;
  /** The network the wallet is on. */
  chainId: number | undefined;
};

/** The one rule for the Confirm button and for the press itself. */
export function mayConfirm(f: ConfirmFacts): boolean {
  if (f.finished || f.busy || f.stale || f.held) return false;
  if (!f.endOk || f.calls === 0) return false;
  if (f.nowSec >= f.expiresAt) return false;
  if (f.connected?.toLowerCase() !== f.madeFor.toLowerCase()) return false;
  if (f.chainId !== CHAIN_ID) return false;
  return confirmAllowed(f.check);
}
