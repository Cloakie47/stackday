"use client";

import { useState } from "react";
import { Row } from "@/components/ui";
import { fmtAsset, fmtPrice, fmtUsdc } from "@/lib/format";
import { ageText, oracleAgeText, quoteAgeS } from "@/lib/quote/client";
import type { QuoteResponse } from "@/lib/quote/market";
import { useOtherQuotes, type QuoteWant } from "@/lib/useMarketQuote";

/**
 * The market price of a buy next to the oracle price (claim page). The market price is what the pool Stackday
 * buys from would charge right now for this amount. The oracle price is the reference feed, which only moves
 * around the stock market hours and can be many hours old.
 */
export function MarketPriceRows({ symbol, quote, nowMs }: { symbol: string; quote: QuoteResponse | undefined; nowMs: number }) {
  const shownAge = quote && nowMs > 0 ? ageText(quoteAgeS(quote.quotedAt, nowMs)) : "";
  return (
    <>
      <Row
        label={`${symbol} market price`}
        tip="What the pool Stackday buys from would charge for this amount right now, read live every 15 seconds. Your buy has a minimum amount, so if the price moves against you before it is confirmed, the buy is skipped and that share is paid to you in USDC."
      >
        {!quote ? (
          "Reading..."
        ) : quote.ok ? (
          <>
            ${fmtPrice(BigInt(quote.price))}
            <span className="text-muted">
              {quote.stale || !quote.exact
                ? ` (${quote.stale ? "last price, for a different amount" : "estimate"}${shownAge ? `, ${shownAge}` : ""})`
                : shownAge && `, ${shownAge}`}
            </span>
          </>
        ) : (
          <span className="text-muted">{quote.message}</span>
        )}
      </Row>
      {quote?.ok && (
        <Row
          label={`${symbol} oracle price`}
          tip="The reference price from the price feed. It updates around the stock market hours, so outside them it can be many hours old. It also sets the lowest amount your buy accepts."
        >
          {BigInt(quote.oracle.price) > 0n ? (
            <>
              ${fmtPrice(BigInt(quote.oracle.price))}
              <span className="text-muted">, {oracleAgeText(quote.oracle.ageS)}</span>
            </>
          ) : (
            <span className="text-muted">not available</span>
          )}
        </Row>
      )}
    </>
  );
}

/** "Other apps quote": LI.FI (Jumper) and Relay, for reference only, asked only while this panel is open. */
export function OtherAppsQuotes({ want, nowMs }: { want: QuoteWant | undefined; nowMs: number }) {
  const [open, setOpen] = useState(false);
  const answer = useOtherQuotes(want, open);
  const rows = answer && answer.ok ? (answer.others ?? []) : [];
  return (
    <details className="rounded-2xl border border-line bg-popover px-4 py-2 text-[13px]" onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary className="cursor-pointer select-none text-ink-soft">Other apps quote (reference only)</summary>
      <div className="mt-2 space-y-2 pb-1">
        <p className="text-muted">
          What other apps would show for about the same amount. They include their own fees and can use routes that Stackday cannot, so you will not get
          these prices here.
        </p>
        {open && !answer && <p className="text-muted">Reading...</p>}
        {open && answer && !answer.ok && <p className="text-muted">{answer.message}</p>}
        {rows.map((r) => (
          <div key={r.name} className="flex flex-wrap items-baseline justify-between gap-x-3">
            <span>{r.name}</span>
            <span className="text-right">
              {r.status === "ok" && r.price && r.out && answer?.ok ? (
                <>
                  ${fmtPrice(BigInt(r.price))}
                  <span className="text-muted">
                    {" "}
                    for {fmtAsset(BigInt(r.out), answer.decimals)} {answer.asset}
                    {r.feeUsdc && BigInt(r.feeUsdc) > 0n ? `, fee ${fmtUsdc(BigInt(r.feeUsdc), 2)} USDC included` : ""}
                    {r.quotedAt && nowMs > 0 ? `, ${ageText(quoteAgeS(r.quotedAt, nowMs))}` : ""}
                  </span>
                </>
              ) : (
                <span className="text-muted">{r.note}</span>
              )}
            </span>
          </div>
        ))}
      </div>
    </details>
  );
}
