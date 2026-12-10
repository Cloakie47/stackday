import { test } from "node:test";
import assert from "node:assert/strict";
import BASE_PLACEHOLDER from "./test-fixtures/base-placeholder.json" with { type: "json" };
import {
  CHAIN_ID,
  EXPLORER,
  NETWORK,
  NETWORKS,
  deploymentProblem,
  hiddenRoutes,
  pilotBuyFlags,
  isHiddenRoute,
  networkKey,
  priceUsable,
  rpcUrlsFor,
  sendBlocked,
  wrongNetworkMessage,
  type Network,
} from "./network.ts";

const sepolia = NETWORKS["base-sepolia"];
const mainnet = NETWORKS.base;
const withDeployment = (net: Network, deployment: Record<string, unknown>): Network => ({ ...net, deployment });
const REAL = {
  chainId: 8453,
  usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  payroll: "0x1111111111111111111111111111111111111111",
  vaultFactory: "0x2222222222222222222222222222222222222222",
};

test("the default network is Base Sepolia, so the testnet release does not change", () => {
  assert.equal(networkKey(undefined), "base-sepolia");
  assert.equal(networkKey(""), "base-sepolia");
  assert.equal(networkKey("  "), "base-sepolia");
  // This test run has no NEXT_PUBLIC_NETWORK.
  assert.equal(NETWORK.key, "base-sepolia");
  assert.equal(CHAIN_ID, 84532);
  assert.equal(EXPLORER, "https://sepolia.basescan.org");
  assert.equal(NETWORK.chain.id, 84532);
});

test("mainnet is chosen only by a known name, and a typo stops the build", () => {
  for (const v of ["base", "BASE", "base-mainnet", "mainnet", "8453"]) assert.equal(networkKey(v), "base");
  for (const v of ["base-sepolia", "sepolia", "84532"]) assert.equal(networkKey(v), "base-sepolia");
  for (const v of ["Base Mainnet", "basee", "1", "optimism"]) assert.throws(() => networkKey(v), /not a known network/);
});

test("each network's chain, id, explorer and RPC list agree", () => {
  assert.equal(mainnet.chainId, 8453);
  assert.equal(mainnet.chain.id, 8453);
  assert.equal(mainnet.explorer, "https://basescan.org");
  assert.equal(mainnet.rpcUrls[0], "https://mainnet.base.org");
  assert.equal(sepolia.rpcUrls[0], "https://sepolia.base.org");
  assert.ok(mainnet.rpcUrls.length >= 2 && sepolia.rpcUrls.length >= 2, "fallback RPCs");
  assert.ok(mainnet.rpcUrls.every((u) => !u.includes("sepolia")));
  assert.equal(mainnet.isMainnet, true);
  assert.equal(sepolia.isMainnet, false);
});

test("an RPC override (a local fork) is used alone, never mixed with the real network", () => {
  assert.deepEqual(rpcUrlsFor(mainnet, "http://127.0.0.1:8545"), ["http://127.0.0.1:8545"]);
  assert.deepEqual(rpcUrlsFor(mainnet, undefined), mainnet.rpcUrls);
  assert.deepEqual(rpcUrlsFor(mainnet, ""), mainnet.rpcUrls);
});

test("mainnet (issue #137): payday plan, gifts and private pay on; mocks, chat, keeper and SipRouter buys off; CoW and aggregator paths opt-in", () => {
  assert.deepEqual(mainnet.features, {
    mocks: false, chat: false, walletBuys: false, recurringBuys: true, gifts: true, privatePay: true, keeper: false,
    aggregatorBuys: false, cowRecurring: false, cowLimits: false,
  });
  assert.ok(!sepolia.features.aggregatorBuys && !sepolia.features.cowRecurring && !sepolia.features.cowLimits, "aggregators and CoW do not trade testnet mocks");
  const { aggregatorBuys: _a, cowRecurring: _c, cowLimits: _l, ...sepoliaRest } = sepolia.features;
  assert.ok(Object.values(sepoliaRest).every(Boolean), "everything else stays on for testnet");
  assert.deepEqual([...hiddenRoutes(mainnet)].sort(), ["/demo", "/invest", "/themes"]);
  assert.deepEqual(hiddenRoutes(sepolia), []);
  assert.ok(isHiddenRoute("/invest", mainnet) && !isHiddenRoute("/gifts/abc", mainnet) && isHiddenRoute("/demo", mainnet));
  // Switched on at build time, Invest comes back with only the aggregator and CoW paths; Themes stays hidden.
  const on = { ...mainnet, features: { ...mainnet.features, ...pilotBuyFlags({ aggregator: "true", cow: "true", limits: "true" }) } };
  assert.ok(on.features.aggregatorBuys && on.features.cowRecurring && on.features.cowLimits);
  assert.ok(!isHiddenRoute("/invest", on) && isHiddenRoute("/themes", on));
  const limitsOnly = { ...mainnet, features: { ...mainnet.features, cowLimits: true } };
  assert.ok(!isHiddenRoute("/invest", limitsOnly), "limit orders alone bring the Invest page back");
});

test("opt-in buy flags: only true, false or empty; anything else stops the build", () => {
  assert.deepEqual(pilotBuyFlags({}), { aggregatorBuys: false, cowRecurring: false, cowLimits: false });
  assert.deepEqual(pilotBuyFlags({ aggregator: " TRUE ", cow: "false", limits: "true" }), { aggregatorBuys: true, cowRecurring: false, cowLimits: true });
  assert.throws(() => pilotBuyFlags({ limits: "on" }), /NEXT_PUBLIC_COW_LIMITS/);
  assert.throws(() => pilotBuyFlags({ aggregator: "yes" }), /NEXT_PUBLIC_AGGREGATOR_BUYS/);
  assert.throws(() => pilotBuyFlags({ cow: "1" }), /NEXT_PUBLIC_COW_RECURRING/);
  assert.ok(!isHiddenRoute("/investments", mainnet), "only whole path segments");
  for (const r of ["/pay", "/borrow", "/dashboard", "/employer", "/risk"]) assert.ok(!isHiddenRoute(r, mainnet), r);
});

test("a placeholder mainnet file refuses every send; the committed file is the real deployment", () => {
  const placeholder = withDeployment(mainnet, BASE_PLACEHOLDER);
  assert.match(deploymentProblem(placeholder) ?? "", /not deployed on Base yet/);
  assert.match(sendBlocked(8453, placeholder) ?? "", /not deployed/);
  assert.equal(deploymentProblem(mainnet), null, "the mainnet pilot is deployed (December 10, 2026)");
});

test("a dry-run, wrong-chain or incomplete deployment file blocks sends; a real one does not", () => {
  assert.match(deploymentProblem(withDeployment(mainnet, { ...REAL, dryRun: true })) ?? "", /dry run/);
  assert.match(deploymentProblem(withDeployment(mainnet, { ...REAL, chainId: 84532 })) ?? "", /chain 84532/);
  assert.match(deploymentProblem(withDeployment(mainnet, { ...REAL, payroll: "0x0000000000000000000000000000000000000000" })) ?? "", /incomplete/);
  assert.match(deploymentProblem(withDeployment(mainnet, { ...REAL, vaultFactory: undefined })) ?? "", /incomplete/);
  assert.equal(deploymentProblem(withDeployment(mainnet, REAL)), null);
  assert.equal(deploymentProblem(sepolia), null, "the testnet file is real");
});

test("a wallet on any other network is refused before it signs", () => {
  const live = withDeployment(mainnet, REAL);
  assert.equal(sendBlocked(8453, live), null);
  assert.equal(sendBlocked(84532, live), wrongNetworkMessage(live));
  assert.equal(sendBlocked(undefined, live), wrongNetworkMessage(live));
  assert.equal(sendBlocked(84532, sepolia), null);
  assert.equal(sendBlocked(8453, sepolia), "Your wallet is on another network. Switch it to Base Sepolia, then try again.");
});

test("mainnet buys need a price at most 26 hours old; testnet keeps accepting the hand-moved mock price", () => {
  const now = 1_795_626_375;
  assert.equal(mainnet.maxPriceAgeS, 26 * 3600);
  assert.equal(priceUsable(BigInt(now - 369), now, mainnet), true);
  assert.equal(priceUsable(BigInt(now - 26 * 3600), now, mainnet), true);
  assert.equal(priceUsable(BigInt(now - 26 * 3600 - 1), now, mainnet), false);
  assert.equal(priceUsable(BigInt(now - 54 * 3600), now, mainnet), false, "the weekend: Friday's price on Sunday");
  assert.equal(priceUsable(undefined, now, mainnet), false);
  assert.equal(priceUsable(0n, now, mainnet), false);
  assert.equal(priceUsable(BigInt(now + 3600), now, mainnet), false, "a price from the future");
  assert.equal(priceUsable(BigInt(now - 30 * 86400), now, sepolia), true);
  assert.equal(priceUsable(undefined, now, sepolia), true);
});

test("a Sepolia RPC override in a mainnet build stops it; a mainnet or local override is fine", () => {
  assert.throws(() => rpcUrlsFor(mainnet, "https://sepolia.base.org"), /Sepolia RPC/);
  assert.throws(() => rpcUrlsFor(mainnet, "https://base-sepolia.g.alchemy.com/v2/x"), /Sepolia RPC/);
  assert.deepEqual(rpcUrlsFor(mainnet, "https://base-mainnet.example.org"), ["https://base-mainnet.example.org"]);
  assert.deepEqual(rpcUrlsFor(sepolia, "https://sepolia.base.org"), ["https://sepolia.base.org"]);
});

test("a deployment file without USDC is incomplete; a price up to 60 s in the future is clock skew, more is refused", () => {
  assert.match(deploymentProblem(withDeployment(mainnet, { ...REAL, usdc: undefined })) ?? "", /incomplete/);
  const now = 1_795_626_375;
  assert.equal(priceUsable(BigInt(now + 60), now, mainnet), true);
  assert.equal(priceUsable(BigInt(now + 61), now, mainnet), false);
});
