import { test } from "node:test";
import assert from "node:assert/strict";
import { buyGuardBps, guardLine, guardPctText, guardSkips, listNames, marketClosed, MAINNET_BUY_GUARD_BPS, weekendLine } from "./paydayNotices.ts";
import { NETWORKS } from "./network.ts";
import type { QuoteResponse } from "./quote/market.ts";

const mainnet = NETWORKS.base;
const sepolia = NETWORKS["base-sepolia"];
const now = 1_795_626_375;

// 100 USDC at an oracle of $100.00 (8 decimals) is exactly 1 token (8 decimals): 100_000_000 units.
const oraclePrice = 10_000_000_000n;
const atOracle = 100_000_000n;
const floor = (atOracle * 9_950n) / 10_000n; // 99_500_000

function quote(out: bigint, extra: Partial<{ stale: boolean; old: boolean; future: boolean }> = {}): QuoteResponse {
  return {
    ok: true,
    asset: "NFLXc",
    usdcIn: "100000000",
    out: out.toString(),
    decimals: 8,
    price: "0",
    pool: "0x0000000000000000000000000000000000000001",
    source: "pool",
    exact: false,
    quotedAt: now * 1000,
    stale: extra.stale,
    oracle: { price: oraclePrice.toString(), updatedAt: now - 60, ageS: 60, gapBps: 0, checked: !extra.old, old: !!extra.old, future: extra.future },
    notes: [],
  };
}

test("the guard exists on mainnet only, at 50 bps (matches Payroll on mainnet)", () => {
  assert.equal(buyGuardBps(mainnet), 50);
  assert.equal(buyGuardBps(sepolia), null);
  assert.equal(MAINNET_BUY_GUARD_BPS, 50);
  assert.equal(guardPctText(50), "0.5%");
  assert.equal(guardPctText(100), "1%");
});

test("guard: skipped strictly below the oracle amount less 0.5%, like _guardedMinOut", () => {
  assert.equal(guardSkips(quote(floor), 8, 50), false);
  assert.equal(guardSkips(quote(floor - 1n), 8, 50), true);
  assert.equal(guardSkips(quote(atOracle), 8, 50), false);
  // NFLXc about 0.59% above the oracle: skipped.
  assert.equal(guardSkips(quote((atOracle * 10_000n) / 10_059n), 8, 50), true);
});

test("guard: no warning without a guard, a quote, or a fresh oracle", () => {
  assert.equal(guardSkips(quote(floor - 1n), 8, null), false);
  assert.equal(guardSkips(undefined, 8, 50), false);
  assert.equal(guardSkips(quote(floor - 1n, { stale: true }), 8, 50), false);
  assert.equal(guardSkips(quote(floor - 1n, { old: true }), 8, 50), false);
  assert.equal(guardSkips(quote(floor - 1n, { future: true }), 8, 50), false);
});

test("guard: a quote rejected as over 3% from the oracle counts when the market is the costlier side", () => {
  const far = (gapBps: number, old = false): QuoteResponse => ({
    ok: false,
    reason: "far_from_oracle",
    message: "",
    quotedAt: now * 1000,
    oracle: { price: oraclePrice.toString(), updatedAt: now, ageS: 0, gapBps, checked: false, old },
  });
  assert.equal(guardSkips(far(400), 8, 50), true);
  assert.equal(guardSkips(far(-400), 8, 50), false);
  assert.equal(guardSkips(far(400, true), 8, 50), false);
  assert.equal(guardSkips({ ok: false, reason: "unavailable", message: "", quotedAt: 0 }, 8, 50), false);
});

test("market closed: a known price over 26 hours old on mainnet, never on testnet", () => {
  assert.equal(marketClosed(BigInt(now - 58 * 3600), now, mainnet), true);
  assert.equal(marketClosed(BigInt(now - 3600), now, mainnet), false);
  assert.equal(marketClosed(undefined, now, mainnet), false);
  assert.equal(marketClosed(0n, now, mainnet), false);
  assert.equal(marketClosed(BigInt(now + 3600), now, mainnet), false);
  assert.equal(marketClosed(BigInt(now - 58 * 3600), now, sepolia), false);
});

test("copy: one weekend line naming every asset, and the guard line", () => {
  assert.equal(listNames(["Apple"]), "Apple");
  assert.equal(listNames(["Apple", "Tesla"]), "Apple and Tesla");
  assert.equal(listNames(["Apple", "Tesla", "Apple", "AMD"]), "Apple, Tesla and AMD");
  assert.equal(
    weekendLine(["Apple", "Tesla"]),
    "Stock prices pause while US markets are closed (weekends and holidays). Buys of Apple and Tesla at this claim are paid to you in USDC instead.",
  );
  assert.equal(guardLine("Netflix", 50), "Netflix costs more than 0.5% above its reference price right now, so its share is paid in USDC.");
});
