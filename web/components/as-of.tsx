"use client";

import { ageText, quoteAgeS } from "@/lib/quote/client";
import { useNowMs } from "@/lib/useMarketQuote";

/** "as of 14:31:20 UTC, 12 s ago" for a number read from the chain. `at` is when it was read, in milliseconds (0: not read yet). */
export function AsOf({ at }: { at: number }) {
  const now = useNowMs(5_000);
  if (!at || !now) return null;
  const time = new Date(at).toISOString().slice(11, 19);
  return (
    <span className="whitespace-nowrap tabular-nums text-muted" title="Read from the chain. It refreshes every 10 seconds and moves with the market.">
      {" "}
      as of {time} UTC, {ageText(quoteAgeS(at, now))}
    </span>
  );
}
