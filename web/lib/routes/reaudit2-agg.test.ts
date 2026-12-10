/**
 * Second independent AI re-audit of the route oracle bands added after section 9 of
 * docs/audits/2026-12-10-aggregation/redteam.md. Written without reusing the builders' tests. "RESIDUAL" pins what
 * the bands still allow by design.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ORACLE_FRESH_S, ORACLE_MAX_AGE_S, ROUTERS, USDC_BASE, checkOracleFloor, checkTransfers, oracleRefusal, type Address, type Transfer } from "./core.ts";
import { readOracle } from "./simulate.ts";

const TOKEN = "0xb200000000000000000000C2e324d24d7eEcd1fb" as Address;
const ACCOUNT = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb" as Address;
const VAULT = "0x00000000000000000000000000000000000ba0a1" as Address;
const STRANGER = "0x0000000000000000000000000000000000bad0c1" as Address;
const POOL = "0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6" as Address;
const AMOUNT = 100_000_000n; // 100 USDC
const PRICE = 25_000_000_000n; // 250 USD, 8 decimals
const NOW = 1_800_000_000;
/** Asset units (8 decimals) worth `bps` of AMOUNT at PRICE. */
const worth = (bps: bigint) => (AMOUNT * bps * 10n ** 8n * 100n) / 10_000n / PRICE;
const floor = (minOut: bigint, ageS: number, price = PRICE) => checkOracleFloor({ minOut, decimals: 8, amount: AMOUNT, oracle: { price, updatedAt: NOW - ageS }, nowS: NOW });

test("R2 M-1 bands: 97% when fresh, 90% from 26 h + 1 s to 7 days, refused after; exact boundaries", () => {
  assert.equal(floor(worth(9_700n), ORACLE_FRESH_S).status, "ok");
  assert.equal(floor(worth(9_700n) - 1n, ORACLE_FRESH_S).status, "refused");
  assert.equal(floor(worth(9_000n), ORACLE_FRESH_S + 1).status, "stale");
  assert.equal(floor(worth(9_000n) - 1n, ORACLE_FRESH_S + 1).status, "refused");
  assert.equal(floor(worth(9_000n), ORACLE_MAX_AGE_S).status, "stale");
  assert.equal(floor(worth(10_000n), ORACLE_MAX_AGE_S + 1).status, "too_old");
  // Every non-passing status has a refusal message, so neither server nor browser can let it through.
  for (const s of [floor(1n, 0), floor(1n, ORACLE_FRESH_S + 1), floor(worth(10_000n), ORACLE_MAX_AGE_S + 1)]) assert.ok(oracleRefusal(s));
  assert.equal(oracleRefusal(floor(worth(9_700n), 0)), null);
  assert.equal(oracleRefusal(floor(worth(9_000n), ORACLE_FRESH_S + 1)), null);
});

test("R2 M-1 future timestamps: up to 60 s ahead counts as fresh (97%), 61 s ahead is refused", () => {
  assert.equal(floor(worth(9_700n), -60).status, "ok");
  assert.equal(floor(worth(9_000n), -60).status, "refused", "a future stamp never gets the 90% band");
  assert.equal(floor(worth(10_000n), -61).status, "too_old");
  // Wording only: a browser clock 2 minutes slow sees a fresh feed as "future" and the message says "more than 7 days old".
  assert.match(oracleRefusal(floor(worth(10_000n), -120))!, /more than 7 days old/);
});

test("R2 M-1 unreadable feeds fail closed", () => {
  for (const o of [undefined, null, { price: 0n, updatedAt: NOW }, { price: -1n, updatedAt: NOW }, { price: PRICE, updatedAt: 0 }, { price: PRICE, updatedAt: Number.NaN }]) {
    const f = checkOracleFloor({ minOut: worth(10_000n), decimals: 8, amount: AMOUNT, oracle: o as never, nowS: NOW });
    assert.equal(f.status, "unreadable");
  }
});

test("R2 M-1 feed decimals: an 18- or 6-decimal feed is scaled to 8 before the rule; it cannot inflate the value", async () => {
  const client = (answer: bigint, decimals: number) => ({
    readContract: async ({ functionName }: { functionName: string }) => (functionName === "decimals" ? decimals : [1n, answer, 0n, BigInt(NOW), 1n]),
  });
  const feed = "0x787f13dEa48Db0897CbCDD985de77809D837F988" as const;
  const o18 = await readOracle(client(PRICE * 10n ** 10n, 18) as never, feed);
  const o6 = await readOracle(client(PRICE / 100n, 6) as never, feed);
  assert.equal(o18?.price, PRICE);
  assert.equal(o6?.price, PRICE);
  assert.equal(checkOracleFloor({ minOut: worth(9_600n), decimals: 8, amount: AMOUNT, oracle: o18, nowS: NOW }).status, "refused");
  assert.equal(await readOracle(client(-5n, 8) as never, feed), undefined);
  // The asset's own decimals are used: an 18-decimal asset with the same value passes and fails at the same points.
  const minOut18 = worth(9_700n) * 10n ** 10n;
  assert.equal(checkOracleFloor({ minOut: minOut18, decimals: 18, amount: AMOUNT, oracle: { price: PRICE, updatedAt: NOW }, nowS: NOW }).status, "ok");
  assert.equal(checkOracleFloor({ minOut: minOut18 - 10n ** 10n, decimals: 18, amount: AMOUNT, oracle: { price: PRICE, updatedAt: NOW }, nowS: NOW }).status, "refused");
});

test("R2 M-1 RESIDUAL: a route may still send up to 3% (weekday) or 10% (weekend) of the USDC to a third party", () => {
  // The transfer rule only watches the asset and other wallet tokens; USDC forwarded by the router is the band's job.
  const diverted = (bps: bigint): Transfer[] => [
    { token: USDC_BASE, from: ACCOUNT, to: ROUTERS.lifi[0], value: AMOUNT },
    { token: USDC_BASE, from: ROUTERS.lifi[0], to: STRANGER, value: (AMOUNT * bps) / 10_000n },
    { token: USDC_BASE, from: ROUTERS.lifi[0], to: POOL, value: AMOUNT - (AMOUNT * bps) / 10_000n },
    { token: TOKEN, from: POOL, to: VAULT, value: worth(10_000n - bps) },
  ];
  const p = { account: ACCOUNT, vault: VAULT, token: TOKEN, amount: AMOUNT };
  assert.deepEqual(checkTransfers(diverted(990n), p), { ok: true });
  assert.equal(floor(worth(9_010n), 57 * 3600).status, "stale", "9.9% diverted on a weekend passes");
  assert.equal(floor(worth(9_700n), 3600).status, "ok", "3% diverted on a weekday passes");
  assert.equal(floor(worth(8_990n), 57 * 3600).status, "refused", "10.1% diverted is refused");
});
