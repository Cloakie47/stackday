import { ASSETS } from "../contracts.ts";

/** Tickers people type, to app symbols. A leaf module: the server, the parser and the views all use it. */

/** Common names for three assets whose ticker people do not type. Only used when the symbol exists. */
export const TICKER_ALIASES: Record<string, string> = { BTC: "mcbBTC", ETH: "mWETH", GOLD: "mPAXG" };

/** The ticker people type for an app symbol: the symbol without its leading "m" (mcbBTC -> cbBTC). */
export function tickerOf(symbol: string): string {
  return /^m[A-Za-z]/.test(symbol) ? symbol.slice(1) : symbol;
}

/**
 * "$NVDA", "nvda", "BTC" or "mNVDA" to the app symbol, case-insensitive, ASCII letters only (a
 * look-alike character never matches). Null for anything else, USDC included.
 */
export function symbolOfTicker(t: string): string | null {
  const s = t.startsWith("$") ? t.slice(1) : t;
  if (!/^[A-Za-z]{1,12}$/.test(s)) return null;
  const up = s.toUpperCase();
  const alias = Object.hasOwn(TICKER_ALIASES, up) ? TICKER_ALIASES[up] : undefined;
  if (alias && ASSETS.some((a) => a.symbol === alias)) return alias;
  const byTicker = ASSETS.find((a) => tickerOf(a.symbol).toUpperCase() === up);
  if (byTicker) return byTicker.symbol;
  return ASSETS.find((a) => a.symbol.toUpperCase() === up)?.symbol ?? null;
}
