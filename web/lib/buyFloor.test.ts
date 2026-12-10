import { test } from "node:test";
import assert from "node:assert/strict";
import { buyFloor } from "./buyFloor.ts";
import { NETWORKS } from "./network.ts";

const mainnet = NETWORKS.base;
const sepolia = NETWORKS["base-sepolia"];
const now = 1_795_626_375;
const price = 34_957_983_852n; // AAPL $349.58 (8 decimals) at the rehearsal block
const usdc = 200_000_000n; // 200 USDC

test("floor is the oracle amount less 1%, the same number the fork rehearsal used", () => {
  // 200 USDC at $349.58 is 0.57211537 AAPLc (8 decimals); 99% of it is 0.56639421.
  assert.equal(buyFloor(usdc, price, BigInt(now - 369), 8, now, mainnet), 56_639_421n);
  assert.equal(buyFloor(usdc, price, BigInt(now - 369), 8, now, sepolia), 56_639_421n);
});

test("mainnet: no floor (no buy) with a stale, missing or future price", () => {
  assert.equal(buyFloor(usdc, price, BigInt(now - 27 * 3600), 8, now, mainnet), null);
  assert.equal(buyFloor(usdc, price, undefined, 8, now, mainnet), null);
  assert.equal(buyFloor(usdc, undefined, BigInt(now), 8, now, mainnet), null);
  assert.equal(buyFloor(usdc, 0n, BigInt(now), 8, now, mainnet), null);
  assert.equal(buyFloor(usdc, price, BigInt(now + 3600), 8, now, mainnet), null);
});

test("testnet behaves as before: any price, and 0 when there is none", () => {
  assert.equal(buyFloor(usdc, price, BigInt(now - 30 * 86400), 8, now, sepolia), 56_639_421n);
  assert.equal(buyFloor(usdc, undefined, undefined, 8, now, sepolia), 0n);
});

test("18-decimal assets use their own decimals", () => {
  // 100 USDC of a $1,000 asset with 18 decimals: 0.1 tokens, floor 0.099.
  assert.equal(buyFloor(100_000_000n, 100_000_000_000n, BigInt(now), 18, now, mainnet), 99_000_000_000_000_000n);
});

test("mainnet never returns a floor of 0: a dust buy is refused; testnet keeps 0", () => {
  assert.equal(buyFloor(1n, price, BigInt(now), 8, now, mainnet), null);
  assert.equal(buyFloor(1n, price, BigInt(now), 8, now, sepolia), 0n);
});

test("a fresh market answer only raises the floor; the oracle rule stays the minimum", () => {
  const oracleFloor = 56_639_421n; // 99% of the oracle amount
  const at = (n: number) => n;
  // pool gives 0.5715 AAPLc for the 200 USDC (0.1% under the oracle amount): 99.5% of it is 0.56864250, above the oracle floor
  const high = buyFloor(usdc, price, BigInt(now - 369), 8, now, mainnet, 100n, { out: 57_150_000n, atS: at(now - 5) });
  assert.equal(high, 56_864_250n);
  assert.ok(high! > oracleFloor);
  // pool gives much less (stale low oracle): the oracle floor is kept, never lowered
  assert.equal(buyFloor(usdc, price, BigInt(now - 369), 8, now, mainnet, 100n, { out: 50_000_000n, atS: now - 5 }), oracleFloor);
});

test("a market answer older than 60 seconds or from the future is ignored", () => {
  const big = { out: 90_000_000n, atS: now - 61 };
  assert.equal(buyFloor(usdc, price, BigInt(now - 369), 8, now, mainnet, 100n, big), 56_639_421n);
  assert.equal(buyFloor(usdc, price, BigInt(now - 369), 8, now, mainnet, 100n, { out: 90_000_000n, atS: now + 3600 }), 56_639_421n);
  assert.equal(buyFloor(usdc, price, BigInt(now - 369), 8, now, mainnet, 100n, { out: 0n, atS: now }), 56_639_421n);
});

test("a market answer never revives a stale or missing oracle: no buy still means skip and pay USDC", () => {
  const m = { out: 57_150_000n, atS: now };
  assert.equal(buyFloor(usdc, price, BigInt(now - 27 * 3600), 8, now, mainnet, 100n, m), null);
  assert.equal(buyFloor(usdc, undefined, BigInt(now), 8, now, mainnet, 100n, m), null);
  assert.equal(buyFloor(usdc, price, undefined, 8, now, mainnet, 100n, m), null);
});
