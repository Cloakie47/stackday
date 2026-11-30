import { test } from "node:test";
import assert from "node:assert/strict";
import * as ethers from "ethers";
import { assertLiveChain, assertWalletChain, chainCheckedSigner, networkError, pinnedToChain, signerForWallet, WRONG_NETWORK } from "./walletChain.ts";

const SEPOLIA = 84532;
const MAINNET = 8453;
const ME = "0xC0F2c3CDd7D11FC9eC388ff2B2F57d81A38190df";
const TO = "0x000000000000000000000000000000000000dEaD";

/** A fake EIP-1193 wallet whose network can be switched, recording what reaches it. */
function fakeWallet(chain: number, opts: { switchOnEstimateTo?: number } = {}) {
  const w = {
    chain,
    estimates: 0,
    sent: [] as unknown[],
    async request({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> {
      switch (method) {
        case "eth_chainId":
          return "0x" + w.chain.toString(16);
        case "eth_accounts":
        case "eth_requestAccounts":
          return [ME];
        case "eth_blockNumber":
          return "0x1";
        case "eth_estimateGas":
          w.estimates++;
          if (opts.switchOnEstimateTo) w.chain = opts.switchOnEstimateTo;
          return "0x5208";
        case "eth_sendTransaction":
          w.sent.push({ chain: w.chain, tx: params?.[0] });
          return "0x" + "ab".repeat(32);
        default:
          throw new Error(`fake wallet: ${method} not handled`);
      }
    },
  };
  return w;
}

test("assertWalletChain: passes on Base Sepolia, refuses another network or no answer", async () => {
  await assertWalletChain(async () => "0x14a34", SEPOLIA);
  await assert.rejects(assertWalletChain(async () => "0x2105", SEPOLIA), { message: WRONG_NETWORK });
  await assert.rejects(assertWalletChain(async () => { throw new Error("no"); }, SEPOLIA), { message: WRONG_NETWORK });
});

test("control: a plain ethers signer built the same way DOES send on mainnet (the gap this closes)", async () => {
  const w = fakeWallet(SEPOLIA);
  const s = new ethers.JsonRpcSigner(new ethers.BrowserProvider(w, { chainId: SEPOLIA, name: "base-sepolia" }), ME);
  w.chain = MAINNET;
  await s.sendUncheckedTransaction({ to: TO, value: 1n, gasLimit: 21000n });
  assert.deepEqual(w.sent.map((x) => (x as { chain: number }).chain), [MAINNET]);
});

test("chainCheckedSigner: a send reaches the wallet on Base Sepolia", async () => {
  const w = fakeWallet(SEPOLIA);
  const s = chainCheckedSigner(ethers, w, ME, SEPOLIA);
  await s.sendUncheckedTransaction({ to: TO, value: 1n, gasLimit: 21000n });
  assert.equal(w.sent.length, 1);
});

test("chainCheckedSigner: a switch to mainnet after load is refused before the wallet is asked to send", async () => {
  const w = fakeWallet(SEPOLIA);
  const s = chainCheckedSigner(ethers, w, ME, SEPOLIA); // built while on Base Sepolia, like a cached client
  w.chain = MAINNET;
  await assert.rejects(s.sendUncheckedTransaction({ to: TO, value: 1n, gasLimit: 21000n }), { message: WRONG_NETWORK });
  await assert.rejects(s.sendTransaction({ to: TO, value: 1n, gasLimit: 21000n }), { message: WRONG_NETWORK });
  assert.equal(w.sent.length, 0);
});

test("chainCheckedSigner: checks again before each payment, so a switch between two payments stops the second", async () => {
  const w = fakeWallet(SEPOLIA);
  const s = chainCheckedSigner(ethers, w, ME, SEPOLIA);
  await s.sendUncheckedTransaction({ to: TO, value: 1n, gasLimit: 21000n });
  w.chain = MAINNET;
  await assert.rejects(s.sendUncheckedTransaction({ to: TO, value: 2n, gasLimit: 21000n }), { message: WRONG_NETWORK });
  assert.deepEqual(w.sent.map((x) => (x as { chain: number }).chain), [SEPOLIA]);
});

test("chainCheckedSigner: with no gasLimit, a switch during gas estimation sends nothing (estimate, then check, then send)", async () => {
  const w = fakeWallet(SEPOLIA, { switchOnEstimateTo: MAINNET });
  const s = chainCheckedSigner(ethers, w, ME, SEPOLIA);
  await assert.rejects(s.sendUncheckedTransaction({ to: TO, value: 1n }), { message: WRONG_NETWORK });
  assert.equal(w.estimates, 1, "gas was estimated before the network check");
  assert.equal(w.sent.length, 0);
});

test("chainCheckedSigner: a normal send with no gasLimit is estimated once and pinned to Base Sepolia's chain id", async () => {
  const w = fakeWallet(SEPOLIA);
  const s = chainCheckedSigner(ethers, w, ME, SEPOLIA);
  await s.sendUncheckedTransaction({ to: TO, value: 1n });
  assert.equal(w.estimates, 1);
  assert.equal(w.sent.length, 1);
  const tx = (w.sent[0] as { tx: { chainId?: string; gas?: string } }).tx;
  assert.equal(BigInt(tx.chainId ?? "0x0"), BigInt(SEPOLIA), "chain id sent to the wallet");
  assert.equal(BigInt(tx.gas ?? "0x0"), 21000n, "the estimate is the gas sent");
});

test("networkError: only Base Sepolia passes; unknown (reconnecting) or another chain is refused", () => {
  assert.equal(networkError(SEPOLIA, SEPOLIA), undefined);
  assert.equal(networkError(MAINNET, SEPOLIA), WRONG_NETWORK);
  assert.equal(networkError(undefined, SEPOLIA), WRONG_NETWORK);
});

test("assertLiveChain: the wallet's live chain must match right before sendCalls", async () => {
  await assertLiveChain(async () => SEPOLIA, SEPOLIA);
  await assert.rejects(assertLiveChain(async () => MAINNET, SEPOLIA), { message: WRONG_NETWORK });
});

test("pinnedToChain: every single write carries Base Sepolia's chain id", () => {
  assert.deepEqual(pinnedToChain({ functionName: "x" }, SEPOLIA), { functionName: "x", chainId: SEPOLIA });
});

test("signerForWallet: refuses at once on another network, and returns the checked signer otherwise", async () => {
  const w = fakeWallet(MAINNET);
  await assert.rejects(signerForWallet(ethers, { transport: w, account: { address: ME } }, SEPOLIA), { message: WRONG_NETWORK });
  const ok = fakeWallet(SEPOLIA);
  const s = await signerForWallet(ethers, { transport: ok, account: { address: ME } }, SEPOLIA);
  ok.chain = MAINNET;
  await assert.rejects(s.sendUncheckedTransaction({ to: TO, value: 1n, gasLimit: 21000n }), { message: WRONG_NETWORK }, "not a plain signer");
  assert.equal(ok.sent.length, 0);
});

test("chainCheckedSigner: an estimate that fails on the wrong network gives the wrong-network message", async () => {
  const w = fakeWallet(MAINNET);
  const orig = w.request;
  w.request = async (a) => {
    if (a.method === "eth_estimateGas") throw new Error("execution reverted");
    return orig(a);
  };
  const s = chainCheckedSigner(ethers, w, ME, SEPOLIA);
  await assert.rejects(s.sendUncheckedTransaction({ to: TO, value: 1n, data: "0x1234" }), { message: WRONG_NETWORK });
  assert.equal(w.sent.length, 0);
});
