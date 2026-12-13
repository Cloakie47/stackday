import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createWalletClient, custom, encodeFunctionData, erc20Abi } from "viem";
import { baseSepolia } from "viem/chains";
import { builderSuffix, endsWithSuffix, ERC8021_MARKER, suffixCapability, withSuffix } from "./builderCode.ts";

test("matches the Base docs example for bc_b7k3p9da (docs.base.org, builder codes for app developers)", () => {
  assert.equal(builderSuffix("bc_b7k3p9da"), "0x62635f62376b33703964610b0080218021802180218021802180218021");
});

test("matches the ERC-8021 schema 0 test vector (codes ['baseapp'] after calldata 0xdddddddd)", () => {
  const data = "0xdddddddd" + builderSuffix("baseapp")!.slice(2);
  assert.equal(data, "0xdddddddd62617365617070070080218021802180218021802180218021");
});

test("layout: codes, one length byte, schema 0, then the 16-byte marker", () => {
  const s = builderSuffix("abc")!;
  assert.equal(s, `0x616263030${"0"}${ERC8021_MARKER}`);
  assert.equal((s.length - 2) / 2, 3 + 1 + 1 + 16);
});

test("trims spaces around the code (a pasted value often has them)", () => {
  assert.equal(builderSuffix("  bc_b7k3p9da\n"), builderSuffix("bc_b7k3p9da"));
});

test("unset, empty or invalid codes give no suffix, so the app sends what it sent before", () => {
  for (const bad of [undefined, null, "", "   ", "a,b", "bc café", "bc code", "x".repeat(256), "tab\tcode"]) {
    assert.equal(builderSuffix(bad), undefined, JSON.stringify(bad));
  }
  assert.ok(builderSuffix("x".repeat(255)));
});

test("withSuffix and suffixCapability add no key at all when there is no code", () => {
  assert.deepEqual(withSuffix(undefined), {});
  assert.deepEqual(suffixCapability(undefined), {});
  assert.equal("dataSuffix" in { a: 1, ...withSuffix(undefined) }, false);
});

test("with a code: dataSuffix for single sends, an optional EIP-5792 capability for batches", () => {
  const s = builderSuffix("bc_b7k3p9da")!;
  assert.deepEqual(withSuffix(s), { dataSuffix: s });
  assert.deepEqual(suffixCapability(s), { capabilities: { dataSuffix: { value: s, optional: true } } });
});

test("endsWithSuffix ignores case", () => {
  const s = builderSuffix("bc_b7k3p9da")!;
  assert.ok(endsWithSuffix("0xa9059cbb" + s.slice(2).toUpperCase(), s));
  assert.ok(!endsWithSuffix("0xa9059cbb", s));
});

/** A wallet that records what viem asks it to send. */
function recordingWallet() {
  const seen: { method: string; params: unknown[] }[] = [];
  const client = createWalletClient({
    account: "0xC0F2c3CDd7D11FC9eC388ff2B2F57d81A38190df",
    chain: baseSepolia,
    transport: custom({
      async request({ method, params }: { method: string; params?: unknown[] }) {
        seen.push({ method, params: params ?? [] });
        if (method === "eth_chainId") return "0x" + baseSepolia.id.toString(16);
        if (method === "wallet_sendCalls") return { id: "0x01" };
        return "0x" + "11".repeat(32);
      },
    }),
  });
  return { client, seen };
}

const TRANSFER = { address: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", abi: erc20Abi, functionName: "transfer", args: ["0x000000000000000000000000000000000000dEaD", 1n] } as const;

test("viem writeContract appends the suffix to the calldata the wallet signs (plain wallets)", async () => {
  const s = builderSuffix("bc_b7k3p9da")!;
  const { client, seen } = recordingWallet();
  await client.writeContract({ ...TRANSFER, gas: 100_000n, ...withSuffix(s) });
  const tx = seen.find((r) => r.method === "eth_sendTransaction")!.params[0] as { data: string };
  assert.equal(tx.data, encodeFunctionData(TRANSFER) + s.slice(2));
});

test("viem writeContract without a code sends the plain calldata, unchanged", async () => {
  const { client, seen } = recordingWallet();
  await client.writeContract({ ...TRANSFER, gas: 100_000n, ...withSuffix(undefined) });
  const tx = seen.find((r) => r.method === "eth_sendTransaction")!.params[0] as { data: string };
  assert.equal(tx.data, encodeFunctionData(TRANSFER));
});

test("viem sendCalls passes the capability to the smart wallet and leaves each call's data alone", async () => {
  const s = builderSuffix("bc_b7k3p9da")!;
  const { client, seen } = recordingWallet();
  await client.sendCalls({ forceAtomic: true, calls: [{ to: TRANSFER.address, abi: erc20Abi, functionName: "transfer", args: TRANSFER.args }], ...suffixCapability(s) });
  const req = seen.find((r) => r.method === "wallet_sendCalls")!.params[0] as { capabilities?: Record<string, unknown>; calls: { data: string }[] };
  assert.deepEqual(req.capabilities?.dataSuffix, { value: s, optional: true });
  assert.equal(req.calls[0].data, encodeFunctionData(TRANSFER));
});

test("viem sendCalls without a code sends no dataSuffix capability", async () => {
  const { client, seen } = recordingWallet();
  await client.sendCalls({ forceAtomic: true, calls: [{ to: TRANSFER.address, abi: erc20Abi, functionName: "transfer", args: TRANSFER.args }], ...suffixCapability(undefined) });
  const req = seen.find((r) => r.method === "wallet_sendCalls")!.params[0] as { capabilities?: Record<string, unknown> };
  assert.equal(req.capabilities?.dataSuffix, undefined);
});

test("useTx adds the suffix to the simulation, the gas estimate, the send and the batch", () => {
  const src = readFileSync(new URL("./useTx.ts", import.meta.url), "utf8");
  // The simulated and estimated request carries it, and so does the write.
  assert.match(src, /args: call\.args \?\? \[\],[\s\S]*?\.\.\.withSuffix\(\),\s*\};\s*await publicClient\.simulateContract\(request\);\s*const gas = await publicClient\.estimateContractGas\(request\);/);
  assert.match(src, /writeContractAsync\([\s\S]*?\.\.\.withSuffix\(\),[\s\S]*?gas: \(gas \* 16n\) \/ 10n/);
  assert.match(src, /walletClient\.sendCalls\(\{[\s\S]*?\.\.\.suffixCapability\(\),[\s\S]*?\}\)\)/);
});

test("the aggregator route picker attributes its batch, vault move and approval (not the router's own calldata)", () => {
  const src = readFileSync(new URL("../components/route-picker.tsx", import.meta.url), "utf8");
  assert.match(src, /walletClient\.sendCalls\(\{[^}]*calls, \.\.\.suffixCapability\(\) \}\)/);
  assert.equal((src.match(/walletClient\.writeContract\(\{[^}]*\.\.\.withSuffix\(\) \}\)/g) ?? []).length, 2);
  assert.doesNotMatch(src, /sendTransaction\(\{[^}]*withSuffix/);
});
