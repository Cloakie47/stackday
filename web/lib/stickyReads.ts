/**
 * Keeps a read's last good answer for a short while when one poll fails, so a single flaky RPC call does not
 * blank the page and bring it back ten seconds later (the "shaking" Borrow boxes, docs audit Dec 11).
 * A row is only reused for the exact same call (address, function, arguments) and only if it was read at most
 * `maxAgeMs` before the poll that failed. Anything older stays a failure, so `known` and `readFailed` still
 * block money actions when reads are really down (#110).
 */
export type ReadRow = { status: "success" | "failure"; result?: unknown; error?: unknown };
export type CallKeyInput = { address?: string; functionName?: string; args?: readonly unknown[] };
export type StickyMemory = Map<string, { row: ReadRow; at: number }>;

export const STICKY_MAX_AGE_MS = 30_000;

export function callKey(c: CallKeyInput): string {
  return `${(c.address ?? "").toLowerCase()}:${c.functionName ?? ""}:${(c.args ?? []).map(String).join(",")}`;
}

/** Merges `rows` (read at `at`, ms) with the remembered good rows, and remembers the new good ones. */
export function mergeRecent<T extends ReadRow>(
  memory: StickyMemory,
  calls: readonly CallKeyInput[],
  rows: readonly T[] | undefined,
  at: number,
  maxAgeMs: number = STICKY_MAX_AGE_MS,
): readonly T[] | undefined {
  if (!rows || rows.length !== calls.length || !Number.isFinite(at) || at <= 0) return rows;
  if (memory.size > 5_000) memory.clear();
  let changed = false;
  const out = rows.map((row, i) => {
    const key = callKey(calls[i]);
    if (row?.status === "success") {
      memory.set(key, { row, at });
      return row;
    }
    const prev = memory.get(key);
    if (prev && at - prev.at <= maxAgeMs && prev.at <= at) {
      changed = true;
      return prev.row as T;
    }
    return row;
  });
  return changed ? out : rows;
}
