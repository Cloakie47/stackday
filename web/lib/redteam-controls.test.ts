/**
 * Red-team tests for the network switch, send blocks, hidden routes, buy floor, pilot rules and headers
 * (docs/audits/2026-12-09-mainnet/redteam-app.md). Every block has a break attempt and a normal case.
 * Changed after the fixes: CSP-1 (the mainnet CSP no longer lists Sepolia or Fairblock). Unchanged: all others.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { NETWORKS, deploymentProblem, isHiddenRoute, networkKey, priceUsable, sendBlocked, type Network } from "./network.ts";
import { buyFloor } from "./buyFloor.ts";
import { pilotBorrowRoom, pilotRefusal } from "./pilot.ts";
import { contentSecurityPolicy, securityHeaders } from "./security-headers.ts";
import BASE_PLACEHOLDER from "./test-fixtures/base-placeholder.json" with { type: "json" };

const mainnet = NETWORKS.base;
const sepolia = NETWORKS["base-sepolia"];
const REAL = { chainId: 8453, usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payroll: "0x1111111111111111111111111111111111111111", vaultFactory: "0x2222222222222222222222222222222222222222" };
const withDep = (d: Record<string, unknown>): Network => ({ ...mainnet, deployment: d });

test("NET-1: unknown network names throw; known names and aliases resolve", () => {
  for (const bad of ["basee", "Base Mainnet", "base_sepolia", "1", "ethereum", "8453 ", "base​", "mainnet;rm"]) {
    if (bad === "8453 ") { assert.equal(networkKey(bad), "base"); continue; } // trim is intended
    assert.throws(() => networkKey(bad), /not a known network/, bad);
  }
  assert.equal(networkKey("BASE"), "base");
  assert.equal(networkKey(undefined), "base-sepolia");
});

test("NET-2: the committed placeholder refuses every send on every chain id; a real file on the right chain allows", () => {
  const placeholder = withDep(BASE_PLACEHOLDER);
  for (const id of [8453, 84532, 1, undefined]) assert.ok(sendBlocked(id, placeholder), String(id));
  assert.match(deploymentProblem(placeholder)!, /not deployed/);
  // bypass attempts on the file shape
  assert.ok(deploymentProblem(withDep({ ...REAL, placeholder: "false" })) === null, "string 'false' is not the placeholder flag (only true blocks)");
  assert.ok(deploymentProblem(withDep({ ...REAL, dryRun: true })));
  assert.ok(deploymentProblem(withDep({ ...REAL, chainId: "8453abc" })));
  assert.ok(deploymentProblem(withDep({ ...REAL, payroll: "0x0000000000000000000000000000000000000000" })));
  assert.ok(deploymentProblem(withDep({ ...REAL, payroll: "0x111" })));
  assert.equal(deploymentProblem(withDep(REAL)), null);
});

test("NET-3: a wallet on the wrong chain (or none) is refused before signing; the right chain passes", () => {
  const real = withDep(REAL);
  for (const id of [84532, 1, 10, 0, undefined]) assert.ok(sendBlocked(id, real), String(id));
  assert.equal(sendBlocked(8453, real), null);
  assert.ok(sendBlocked(8453, sepolia), "a Base wallet on the testnet build is refused");
});

test("NET-4: hidden routes cover sub-paths; similar names are not caught by mistake; testnet hides nothing", () => {
  // /invest stays hidden on mainnet unless the opt-in aggregator or CoW buys are switched on at build time.
  for (const p of ["/invest", "/invest/", "/invest/x", "/themes", "/demo"]) assert.equal(isHiddenRoute(p, mainnet), true, p);
  for (const p of ["/investments", "/pay", "/borrow", "/risk", "/", "/gifts", "/gifts/abc"]) assert.equal(isHiddenRoute(p, mainnet), false, p);
  for (const p of ["/invest", "/themes", "/gifts", "/demo"]) assert.equal(isHiddenRoute(p, sepolia), false, p);
});

test("FLOOR-1: over 5,000 random cases, a market answer never lowers the floor and a stale price always skips", () => {
  let seed = 7;
  const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
  const now = 1_796_825_700;
  for (let i = 0; i < 5000; i++) {
    const usdc = BigInt(1_000_000 + rnd(2_000_000_000));
    const price = BigInt(1 + rnd(2_000_000)) * 10_000n;
    const dec = [6, 8, 18][rnd(3)];
    const age = rnd(30 * 3600);
    const market = { out: BigInt(rnd(1_000_000_000)) * BigInt(1 + rnd(1000)), atS: now - 120 + rnd(240) };
    const base = buyFloor(usdc, price, BigInt(now - age), dec, now, mainnet);
    const withM = buyFloor(usdc, price, BigInt(now - age), dec, now, mainnet, 100n, market);
    if (age > 26 * 3600) {
      assert.equal(base, null);
      assert.equal(withM, null);
    } else if (base !== null) {
      assert.ok(withM !== null && withM >= base, `case ${i}`);
    }
  }
});

test("FLOOR-2: a negative or zero market answer, or one 61 s old, is ignored; a fresh higher one raises", () => {
  const now = 1_796_825_700, price = 35_000_000_000n, usdc = 100_000_000n;
  const base = buyFloor(usdc, price, BigInt(now - 60), 8, now, mainnet)!;
  assert.equal(buyFloor(usdc, price, BigInt(now - 60), 8, now, mainnet, 100n, { out: -5n, atS: now }), base);
  assert.equal(buyFloor(usdc, price, BigInt(now - 60), 8, now, mainnet, 100n, { out: 10n ** 30n, atS: now - 61 }), base);
  assert.ok(buyFloor(usdc, price, BigInt(now - 60), 8, now, mainnet, 100n, { out: base * 2n, atS: now })! > base);
  assert.equal(priceUsable(BigInt(now - 26 * 3600), now, mainnet), true);
  assert.equal(priceUsable(BigInt(now - 26 * 3600 - 1), now, mainnet), false);
});

const pilotNet = (paused: boolean): Network => ({ ...mainnet, pilot: { walletDebtCapUsdc: 100_000_000n, maxCapBps: 5000n, paused } });

test("PILOT-1: kill switch refuses borrow, deposit and switching a plan on; claim, repay, withdraw and turning a plan off pass", () => {
  const on = pilotNet(true);
  for (const functionName of ["borrow", "deposit", "createRun", "createSchedule", "earn", "invest"]) assert.ok(pilotRefusal([{ functionName }], on), functionName);
  assert.ok(pilotRefusal([{ functionName: "setSipPlanMany", args: [["0x1"], [100]] }], on));
  for (const functionName of ["claim", "repay", "withdraw", "removeCollateral", "runSchedule"]) assert.equal(pilotRefusal([{ functionName }], on), null, functionName);
  assert.equal(pilotRefusal([{ functionName: "setSipPlanMany", args: [[], []] }], on), null);
  assert.equal(pilotRefusal([{ functionName: "borrow" }], pilotNet(false)), null);
});

test("PILOT-2: a borrow cap above 50% is refused, also hidden in an unreadable multicall; 50% passes", () => {
  const n = pilotNet(false);
  assert.ok(pilotRefusal([{ functionName: "setBorrowCapBps", args: [5001n] }], n));
  assert.ok(pilotRefusal([{ functionName: "multicall", args: [["0xdeadbeef"]] }], n));
  assert.equal(pilotRefusal([{ functionName: "setBorrowCapBps", args: [5000n] }], n), null);
});

test("PILOT-3: stale price (27 h) gives zero borrow room; fresh price gives room up to the wallet cap", () => {
  const now = 1_796_825_700;
  const leg = (age: number) => ({ maxDebt: 1_000_000_000n, debt: 0n, liquidity: 500_000_000n, priceUpdatedAt: BigInt(now - age), exposed: true });
  assert.equal(pilotBorrowRoom([leg(27 * 3600)], 8500n, now, pilotNet(false)).room, 0n);
  assert.equal(pilotBorrowRoom([leg(600)], 8500n, now, pilotNet(false)).room, 100_000_000n);
});

test("CSP-1 (fixed): the mainnet CSP blocks framing, objects and foreign scripts and drops the Sepolia and Fairblock hosts", () => {
  const csp = contentSecurityPolicy({ isDev: false, rpcUrl: mainnet.rpcUrls[0], extraConnect: [...mainnet.rpcUrls, mainnet.explorerApi], testnetHosts: false });
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /form-action 'self'/);
  assert.doesNotMatch(csp, / 'unsafe-eval'/);
  assert.match(csp, /script-src 'self' 'unsafe-inline'/, "inline scripts are allowed (no nonces)");
  assert.doesNotMatch(csp, /sepolia/i);
  assert.doesNotMatch(csp, /fairblock/i);
  assert.match(csp, /https:\/\/mainnet\.base\.org/);
  assert.match(csp, /https:\/\/base\.blockscout\.com/);
  // positive: the testnet build keeps them
  const test = contentSecurityPolicy({ isDev: false, rpcUrl: "https://sepolia.base.org" });
  assert.match(test, /https:\/\/sepolia\.base\.org/);
  assert.match(test, /stabletrust-backend-api\.fairblock\.network/);
  const h = securityHeaders({ isDev: false, rpcUrl: "https://mainnet.base.org", testnetHosts: false });
  assert.ok(h.some((x) => x.key === "Strict-Transport-Security"));
  assert.ok(h.some((x) => x.key === "X-Frame-Options" && x.value === "DENY"));
});
