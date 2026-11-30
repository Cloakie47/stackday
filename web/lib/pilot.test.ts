import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeFunctionData, erc20Abi } from "viem";
import { vaultAbi, payrollAbi } from "./abis.ts";
import { NETWORKS, pilotLimits, type Network } from "./network.ts";
import { healthAtCapBps, pilotBorrowRoom, pilotRefusal, type PilotLeg } from "./pilot.ts";

const U = 1_000_000n;
const now = 1_795_626_375;
const fresh = BigInt(now - 369);
const sepolia = NETWORKS["base-sepolia"];
const mainnet = NETWORKS.base;
const withPilot = (over: Partial<NonNullable<Network["pilot"]>>): Network => ({ ...mainnet, pilot: { ...mainnet.pilot!, ...over } });
// $1,000 of AAPLc locked at 62.5%: liquidation line 625 USDC.
const leg = (over: Partial<PilotLeg> = {}): PilotLeg => ({ maxDebt: 625n * U, debt: 0n, liquidity: 632n * U, priceUpdatedAt: fresh, exposed: true, ...over });
const AAPLC = "0xb200000000000000000000C2e324d24d7eEcd1fb" as const;

test("defaults: 100 USDC per wallet, 50% of the liquidation line, not paused; testnet has no pilot limits", () => {
  assert.deepEqual(mainnet.pilot, { walletDebtCapUsdc: 100n * U, maxCapBps: 5000n, paused: false });
  assert.equal(sepolia.pilot, null);
  assert.equal(healthAtCapBps(5000n), 2n * 10n ** 18n);
});

test("pilot config is read strictly; nonsense stops the build", () => {
  assert.deepEqual(pilotLimits({ paused: "true", walletCapUsdc: "250", maxCapBps: "4000" }), { walletDebtCapUsdc: 250n * U, maxCapBps: 4000n, paused: true });
  assert.equal(pilotLimits({ paused: "FALSE" }).paused, false);
  for (const bad of [{ walletCapUsdc: "1.5" }, { walletCapUsdc: "-1" }, { walletCapUsdc: "abc" }, { maxCapBps: "9000" }, { maxCapBps: "50" }, { maxCapBps: "x" }, { paused: "yes" }])
    assert.throws(() => pilotLimits(bad), /must be/);
});

test("testnet: no pilot limit and no refusal", () => {
  assert.deepEqual(pilotBorrowRoom([leg()], 8500n, now, sepolia), { room: null });
  assert.equal(pilotRefusal([{ functionName: "borrow" }, { functionName: "setBorrowCapBps", args: [8500] }], sepolia), null);
});

test("room is the smallest of the cap share, the wallet limit and the market's free cash", () => {
  // Cap: 50% of 625 = 312.5, wallet: 100, market: 632 -> 100.
  assert.equal(pilotBorrowRoom([leg()], 5000n, now, mainnet).room, 100n * U);
  assert.equal(pilotBorrowRoom([leg()], 5000n, now, mainnet).marketFree, 632n * U);
  // Wallet limit counts debt already owed.
  assert.equal(pilotBorrowRoom([leg({ debt: 70n * U })], 5000n, now, mainnet).room, 30n * U);
  // A small market limits it.
  assert.equal(pilotBorrowRoom([leg({ liquidity: 40n * U })], 5000n, now, mainnet).room, 40n * U);
  // A bigger wallet limit: the cap share binds (312.5).
  assert.equal(pilotBorrowRoom([leg()], 5000n, now, withPilot({ walletDebtCapUsdc: 10_000n * U })).room, 312_500_000n);
});

test("the pilot cap wins over a higher vault cap, and the vault cap wins when lower", () => {
  const big = withPilot({ walletDebtCapUsdc: 10_000n * U });
  assert.equal(pilotBorrowRoom([leg()], 8500n, now, big).room, 312_500_000n, "85% vault cap is held to 50%");
  assert.equal(pilotBorrowRoom([leg()], 2000n, now, big).room, 125n * U, "a 20% vault cap is kept");
});

test("nothing while the price is stale (weekend), the kill switch is on, or liquidity is unknown", () => {
  const stale = pilotBorrowRoom([leg({ priceUpdatedAt: BigInt(now - 27 * 3600) })], 5000n, now, mainnet);
  assert.equal(stale.room, 0n);
  assert.match(stale.reason ?? "", /older than 26 hours/);
  assert.equal(pilotBorrowRoom([leg({ priceUpdatedAt: undefined })], 5000n, now, mainnet).room, 0n);
  const off = pilotBorrowRoom([leg()], 5000n, now, withPilot({ paused: true }));
  assert.equal(off.room, 0n);
  assert.match(off.reason ?? "", /paused/);
  assert.equal(pilotBorrowRoom([leg({ liquidity: undefined })], 5000n, now, mainnet).room, 0n);
  // A market with nothing locked or owed does not block on its price.
  assert.equal(pilotBorrowRoom([leg(), leg({ maxDebt: 0n, exposed: false, priceUpdatedAt: undefined })], 5000n, now, mainnet).room, 100n * U);
});

test("zero room explains itself", () => {
  assert.match(pilotBorrowRoom([leg({ liquidity: 0n })], 5000n, now, mainnet).reason ?? "", /no USDC free/);
  assert.match(pilotBorrowRoom([leg({ debt: 100n * U })], 5000n, now, mainnet).reason ?? "", /per wallet/);
  assert.match(pilotBorrowRoom([leg({ maxDebt: 0n })], 5000n, now, mainnet).reason ?? "", /Lock more collateral/);
});

test("a borrow cap above the pilot share is refused, also inside a vault multicall", () => {
  assert.match(pilotRefusal([{ functionName: "setBorrowCapBps", args: [6500] }], mainnet) ?? "", /50% of the liquidation line/);
  assert.equal(pilotRefusal([{ functionName: "setBorrowCapBps", args: [5000] }], mainnet), null);
  const inner = encodeFunctionData({ abi: vaultAbi, functionName: "setBorrowCapBps", args: [6500] });
  assert.match(pilotRefusal([{ functionName: "multicall", args: [[inner]] }], mainnet) ?? "", /liquidation line/);
});

test("kill switch refuses new money and risk, never claim, repay or withdraw", () => {
  const paused = withPilot({ paused: true });
  for (const name of ["deposit", "depositAndCreateRun", "createRun", "createSchedule", "borrow", "earn", "invest", "setPlan"])
    assert.match(pilotRefusal([{ functionName: name }], paused) ?? "", /paused/, name);
  // Claim, repay, withdraw and everything that makes a loan safer always work.
  for (const name of ["claim", "claimMany", "claimWithSip", "claimWithSipMany", "repay", "withdraw", "removeCollateral", "withdrawUnallocated", "approve", "runSchedule", "addCollateral", "depositStock", "depositStockAsCollateral", "setEmergencyRule"])
    assert.equal(pilotRefusal([{ functionName: name }], paused), null, name);
  // Lowering the cap is allowed while paused; raising above the pilot share never is.
  assert.equal(pilotRefusal([{ functionName: "setBorrowCapBps", args: [3000] }], paused), null);
  assert.match(pilotRefusal([{ functionName: "setBorrowCapBps", args: [] }], paused) ?? "", /liquidation line/);
  // A payday plan: switching it on is new risk, switching it off is not.
  assert.match(pilotRefusal([{ functionName: "setSipPlanMany", args: [[AAPLC], [1000]] }], paused) ?? "", /paused/);
  assert.equal(pilotRefusal([{ functionName: "setSipPlanMany", args: [[], []] }], paused), null);
  assert.match(pilotRefusal([{ functionName: "setSipPlan", args: [AAPLC, 500] }], paused) ?? "", /paused/);
  assert.equal(pilotRefusal([{ functionName: "setSipPlan", args: [AAPLC, 0] }], paused), null);
  // Lock more collateral inside a multicall while paused: allowed.
  const lock = encodeFunctionData({ abi: vaultAbi, functionName: "addCollateral", args: [AAPLC, 1n] });
  assert.equal(pilotRefusal([{ functionName: "multicall", args: [[lock]] }], paused), null);
  // A borrow hidden in a multicall is still seen; a repay batch passes.
  const borrow = encodeFunctionData({ abi: vaultAbi, functionName: "borrow", args: [AAPLC, 0n, 10n * U, AAPLC] });
  const repay = encodeFunctionData({ abi: vaultAbi, functionName: "repay", args: [AAPLC, 10n * U] });
  assert.match(pilotRefusal([{ functionName: "multicall", args: [[repay, borrow]] }], paused) ?? "", /paused/);
  assert.equal(pilotRefusal([{ functionName: "multicall", args: [[repay]] }], paused), null);
  // Unreadable multicall data is refused rather than trusted.
  const foreign = encodeFunctionData({ abi: payrollAbi, functionName: "deposit", args: [1n] });
  assert.match(pilotRefusal([{ functionName: "multicall", args: [[foreign]] }], mainnet) ?? "", /could not be checked/);
  // Not paused: a normal borrow and an approval pass.
  const approve = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [AAPLC, 1n] });
  assert.ok(approve.length > 0);
  assert.equal(pilotRefusal([{ functionName: "approve" }, { functionName: "borrow" }], mainnet), null);
});

test("existing debt shrinks the cap room, and an unread market blocks", () => {
  const big = withPilot({ walletDebtCapUsdc: 10_000n * U });
  // 50% of 625 is 312.5; 200 already owed leaves 112.5.
  assert.equal(pilotBorrowRoom([leg({ debt: 200n * U })], 5000n, now, big).room, 112_500_000n);
  // Two markets, one liquidity unread: nothing is offered.
  assert.equal(pilotBorrowRoom([leg(), leg({ liquidity: undefined })], 5000n, now, big).room, 0n);
});
