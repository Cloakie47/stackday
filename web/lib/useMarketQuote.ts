"use client";

import { useEffect, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { COMPARE_POLL_MS, EXACT_TIMEOUT_MS, POLL_MS, parseQuoteResponse } from "./quote/client";
import { MIN_QUOTE_USDC, type QuoteResponse } from "./quote/market";
import { NETWORK } from "./network";

/**
 * Market price of a buy, asked of /api/quote about every 15 seconds. Polling stops while the browser tab is
 * hidden (React Query's default `refetchIntervalInBackground: false`) and starts again, with an immediate
 * refresh, when the tab comes back. Only on Base mainnet; on the test network nothing is requested.
 * The numbers' rules are in lib/quote/client.ts (tested). One request per asset and amount.
 */
export type QuoteWant = { symbol: string; usdc: bigint };

const url = (w: QuoteWant, compare: boolean) => `/api/quote?asset=${encodeURIComponent(w.symbol)}&amount=${w.usdc.toString()}${compare ? "&compare=1" : ""}`;

async function load(w: QuoteWant, compare: boolean): Promise<QuoteResponse> {
  try {
    const res = await fetch(url(w, compare), { cache: "no-store" });
    return parseQuoteResponse(await res.json().catch(() => null), Date.now());
  } catch {
    return parseQuoteResponse(null, Date.now());
  }
}

/**
 * The claim button's own request: the EXACT amount, so a buy floor may use it (only an exact answer can). One request,
 * 4 seconds at most (the server answers within 3); any failure gives undefined and the floor stays on the oracle rule alone.
 */
export async function fetchExactQuote(w: QuoteWant): Promise<QuoteResponse | undefined> {
  if (!wanted(w)) return undefined;
  try {
    const res = await fetch(`${url(w, false)}&exact=1`, { cache: "no-store", signal: AbortSignal.timeout(EXACT_TIMEOUT_MS) });
    return parseQuoteResponse(await res.json().catch(() => null), Date.now());
  } catch {
    return undefined;
  }
}

const wanted = (w: QuoteWant) => NETWORK.isMainnet && w.usdc >= MIN_QUOTE_USDC;

/** One result per wanted buy, in the same order. `undefined` while loading or when no quote is wanted. */
export function useMarketQuotes(wants: readonly QuoteWant[]): (QuoteResponse | undefined)[] {
  const results = useQueries({
    queries: wants.map((w) => ({
      queryKey: ["market-quote", w.symbol, w.usdc.toString()],
      queryFn: () => load(w, false),
      enabled: wanted(w),
      refetchInterval: POLL_MS,
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: true,
      staleTime: 10_000,
    })),
  });
  return results.map((r) => r.data);
}

/** What other apps quote, asked only while `enabled` (the reference panel is open) and every two minutes. */
export function useOtherQuotes(want: QuoteWant | undefined, enabled: boolean): QuoteResponse | undefined {
  const q = useQuery({
    queryKey: ["market-quote-others", want?.symbol, want?.usdc.toString()],
    queryFn: () => load(want!, true),
    enabled: enabled && !!want && wanted(want),
    refetchInterval: COMPARE_POLL_MS,
    refetchIntervalInBackground: false,
    staleTime: 60_000,
  });
  return q.data;
}

/** Current time in milliseconds, refreshed every `everyMs`, for "N s ago" labels. 0 until the first tick (so server and browser agree). */
export function useNowMs(everyMs = 5_000): number {
  const [now, setNow] = useState(0);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const id = setInterval(tick, everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}
