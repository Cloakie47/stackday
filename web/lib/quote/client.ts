/**
 * Browser side of the market price: reading the route's answer safely, ages for the labels, and which
 * answers may set a buy floor. Pure, tested in client.test.ts. The polling hook is lib/useMarketQuote.ts.
 */
import { FLOOR_MAX_QUOTE_AGE_S, type OtherRow, type QuoteFail, type QuoteOk, type QuoteResponse } from "./market.ts";

/** How long the claim button waits for the exact-amount answer. The server's own deadline for it (DEADLINE_EXACT_MS) is shorter. */
export const EXACT_TIMEOUT_MS = 4_000;
/** How often the page asks again, milliseconds. The hook stops while the tab is hidden. */
export const POLL_MS = 15_000;
/** The reference rows are asked for rarely: their free limits are small. */
export const COMPARE_POLL_MS = 120_000;

const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isDigits = (v: string) => /^[0-9]{1,40}$/.test(v);
const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

/** One reference row, kept only when its numbers are well formed. Text is shown as text (React escapes it). */
function cleanRow(v: unknown): OtherRow | null {
  const r = rec(v);
  if (!r || !isStr(r.name) || !isStr(r.note)) return null;
  const status = r.status === "ok" || r.status === "limited" ? r.status : "unavailable";
  if (status !== "ok") return { name: r.name.slice(0, 40), status, note: r.note.slice(0, 200) };
  if (!isStr(r.out) || !isDigits(r.out) || !isStr(r.price) || !isDigits(r.price)) return null;
  if (r.feeUsdc !== undefined && !(isStr(r.feeUsdc) && isDigits(r.feeUsdc))) return null;
  return {
    name: r.name.slice(0, 40),
    status,
    out: r.out,
    price: r.price,
    feeUsdc: r.feeUsdc as string | undefined,
    route: isStr(r.route) ? r.route.slice(0, 40) : undefined,
    quotedAt: isNum(r.quotedAt) ? r.quotedAt : undefined,
    note: r.note.slice(0, 200),
  };
}

/** Reads the JSON the route returned. Anything that does not look right becomes a plain failure, never a number. */
export function parseQuoteResponse(json: unknown, nowMs: number): QuoteResponse {
  const j = rec(json);
  const bad = (reason: QuoteFail["reason"] = "unavailable", message = "The market price could not be read right now."): QuoteFail => ({ ok: false, reason, message, quotedAt: nowMs });
  if (!j) return bad();
  if (j.ok === false) {
    const reason = isStr(j.reason) ? (j.reason as QuoteFail["reason"]) : "unavailable";
    return { ok: false, reason, message: isStr(j.message) ? j.message : bad().message, quotedAt: isNum(j.quotedAt) ? j.quotedAt : nowMs, oracle: j.oracle as QuoteFail["oracle"] };
  }
  const oracle = rec(j.oracle);
  if (
    j.ok !== true || !isStr(j.asset) || !isStr(j.usdcIn) || !isStr(j.out) || !isStr(j.price) || !isNum(j.decimals) || !isNum(j.quotedAt) ||
    !isDigits(j.usdcIn) || !isDigits(j.out) || !isDigits(j.price) || !oracle
  ) {
    return bad();
  }
  // The oracle block is rendered with BigInt(): every field must be well formed or the whole answer is refused.
  if (
    !isStr(oracle.price) || !isDigits(oracle.price) || !isNum(oracle.updatedAt) || !(oracle.ageS === null || isNum(oracle.ageS)) ||
    !(oracle.gapBps === null || isNum(oracle.gapBps)) || typeof oracle.checked !== "boolean" || typeof oracle.old !== "boolean"
  ) {
    return bad();
  }
  return {
    ok: true,
    asset: j.asset,
    usdcIn: j.usdcIn,
    out: j.out,
    decimals: j.decimals,
    price: j.price,
    pool: j.pool as QuoteOk["pool"],
    source: j.source === "aggregator_same_pool" ? "aggregator_same_pool" : "pool",
    exact: j.exact === true,
    quotedAt: j.quotedAt,
    oracle: {
      price: oracle.price,
      updatedAt: oracle.updatedAt,
      ageS: oracle.ageS as number | null,
      gapBps: oracle.gapBps as number | null,
      checked: oracle.checked,
      old: oracle.old,
      future: oracle.future === true,
    },
    stale: j.stale === true,
    others: Array.isArray(j.others) ? j.others.map(cleanRow).filter((r): r is OtherRow => r !== null) : undefined,
    notes: Array.isArray(j.notes) ? j.notes.filter(isStr) : [],
  };
}

/** Age of a quote in whole seconds (never negative). */
export const quoteAgeS = (quotedAtMs: number, nowMs: number) => Math.max(0, Math.floor((nowMs - quotedAtMs) / 1000));

/** "12 s ago", "3 min ago", "2 h ago". */
export function ageText(seconds: number): string {
  if (seconds < 90) return `${seconds} s ago`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min ago`;
  return `${Math.round(seconds / 3600)} h ago`;
}

/** Age of an oracle price for the label: "15 h old", "40 min old". */
export function oracleAgeText(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return "age unknown";
  if (seconds < 90) return `${Math.max(0, seconds)} s old`;
  if (seconds < 90 * 60) return `${Math.round(seconds / 60)} min old`;
  return `${Math.round(seconds / 3600)} h old`;
}

/**
 * The market answer a buy floor may use: an exact pool simulation, for exactly this amount, not older than
 * 60 seconds, that passed the oracle check. Anything else gives undefined and the floor stays oracle only.
 */
export function marketForFloor(q: QuoteResponse | undefined, netUsdc: bigint, nowMs: number): { out: bigint; atS: number } | undefined {
  // `checked` means the 3% rule ran and passed; an old or future oracle (rule skipped) never raises a floor.
  if (!q || !q.ok || !q.exact || q.source !== "pool" || q.stale || !q.oracle.checked || q.oracle.old) return undefined;
  if (q.usdcIn !== netUsdc.toString()) return undefined;
  if (quoteAgeS(q.quotedAt, nowMs) > FLOOR_MAX_QUOTE_AGE_S) return undefined;
  const out = BigInt(q.out);
  return out > 0n ? { out, atS: Math.floor(q.quotedAt / 1000) } : undefined;
}
