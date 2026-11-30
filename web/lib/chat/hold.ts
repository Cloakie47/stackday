import type { Intent } from "./intent.ts";
import { addressesIn } from "./recipient.ts";

/**
 * An order that was sent to the wallet and whose outcome is not known yet. It is written down BEFORE the
 * wallet is asked and taken away when the outcome is known, so closing the panel, refreshing the numbers,
 * typing the same order again or reloading the page cannot send it a second time by accident. While an
 * order is held, its card cannot be confirmed. Kept on this device, per wallet, for a day.
 */

export type Hold = {
  hashes: `0x${string}`[];
  /** How many transactions the whole order is. */
  steps: number;
  /** The wallet never said what became of the last one, so only the person can tell. */
  lost: boolean;
  at: number;
  /** What the receipt says if it turns out that it went through. */
  receipt: { title: string; headline?: string; fee?: string; rows: { label: string; value: string }[] };
};

export const nowMs = () => Date.now();
export const HOLD_MS = 24 * 3600_000;
const storeKey = (wallet: string) => `stackday-chat-sent:${wallet.toLowerCase()}`;

/** Fields that hold an amount: only these are read as numbers (a username like "007" is not "7"). */
const AMOUNTS = new Set(["amount", "usdc"]);
/** One spelling for an amount ("5", "5.0", "05.00" are one amount) and for a name or ID (case). */
function canonical(v: unknown, field = ""): unknown {
  if (typeof v === "string") {
    if (AMOUNTS.has(field) && /^\d+(?:\.\d+)?$/.test(v)) {
      const [w, f = ""] = v.split(".");
      const whole = w.replace(/^0+(?=\d)/, "");
      const frac = f.replace(/0+$/, "");
      return frac ? `${whole}.${frac}` : whole;
    }
    return v.toLowerCase();
  }
  if (Array.isArray(v)) return v.map((x) => canonical(x));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, canonical(x, k)]));
  return v;
}

/** The same order, however it was typed. An address is not in the intent, so it is taken from the text. */
export const orderKey = (intent: Intent, text: string): string => JSON.stringify([intent.action, canonical(intent.params), addressesIn(text).map((a) => a.toLowerCase())[0] ?? ""]);

/** Where storage is blocked, for as long as the page lives. */
const memory = new Map<string, string>();
function readAll(wallet: string): Record<string, Hold> {
  const k = storeKey(wallet);
  let raw = memory.get(k);
  try {
    raw = localStorage.getItem(k) ?? raw;
  } catch {
    // storage blocked
  }
  try {
    const all = JSON.parse(raw ?? "{}") as Record<string, Hold>;
    return Object.fromEntries(Object.entries(all).filter(([, h]) => h && Array.isArray(h.hashes) && typeof h.at === "number" && Date.now() - h.at < HOLD_MS));
  } catch {
    return {};
  }
}
function writeAll(wallet: string, all: Record<string, Hold>) {
  const k = storeKey(wallet);
  const raw = JSON.stringify(all);
  memory.set(k, raw);
  try {
    localStorage.setItem(k, raw);
  } catch {
    // storage blocked: the memory above holds it while the page is open
  }
}

export const readHold = (wallet: string, key: string): Hold | null => readAll(wallet)[key] ?? null;
export const writeHold = (wallet: string, key: string, hold: Hold) => writeAll(wallet, { ...readAll(wallet), [key]: hold });
export function clearHold(wallet: string, key: string) {
  const all = readAll(wallet);
  delete all[key];
  writeAll(wallet, all);
}

/** What the chain says of each hash: its outcome, or null when it has none yet. */
export type Mined = "success" | "reverted" | null;
/**
 * "done": every step went through, so there is nothing left to send. "clear": it is over and something is
 * missing, so it may be sent again with fresh numbers. "wait": not known yet.
 */
export function holdOutcome(h: Pick<Hold, "hashes" | "steps" | "lost">, mined: readonly Mined[]): "done" | "clear" | "wait" {
  if (h.lost || !h.hashes.length || mined.length !== h.hashes.length || mined.some((m) => m === null)) return "wait";
  return h.hashes.length >= h.steps && mined.every((m) => m === "success") ? "done" : "clear";
}
