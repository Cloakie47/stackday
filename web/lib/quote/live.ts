/**
 * The real outside calls for /api/quote (server only): the chain through this network's RPC list, and the
 * public quote services over HTTPS. No API keys. Kept apart from service.ts so that file is tested with fakes.
 */
import { createPublicClient, decodeFunctionResult, encodeFunctionData, fallback, http, parseAbi } from "viem";
import { CHAIN, rpcUrlsFor } from "@/lib/network";
import { POOL_QUOTER_ADDRESS, POOL_QUOTER_CODE } from "./poolQuoterCode";
import { USDC_MAINNET, createQuoteService, type Deps } from "./service";
import type { Address } from "./market";

const quoterAbi = parseAbi(["function quote(address pool, address usdc, uint256 usdcIn) returns (int256 paid, int256 received)"]);
const feedAbi = parseAbi(["function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)", "function decimals() view returns (uint8)"]);

const client = createPublicClient({ chain: CHAIN, transport: fallback(rpcUrlsFor().map((u) => http(u, { timeout: 2_000, retryCount: 0 }))) });

const liveDeps: Deps = {
  now: () => Date.now(),

  // Runs the pool's own swap code with the arguments SlipstreamSwapAdapter uses, inside an eth_call whose state
  // override puts the helper at a throwaway address. Nothing is sent and nothing is paid.
  async poolQuote(pool: Address, usdcIn: bigint) {
    const data = encodeFunctionData({ abi: quoterAbi, functionName: "quote", args: [pool, USDC_MAINNET, usdcIn] });
    const r = await client.call({ to: POOL_QUOTER_ADDRESS, data, stateOverride: [{ address: POOL_QUOTER_ADDRESS, code: POOL_QUOTER_CODE }] });
    if (!r.data) throw new Error("empty answer");
    const [paid, received] = decodeFunctionResult({ abi: quoterAbi, functionName: "quote", data: r.data });
    return { paid, received };
  },

  async oracle(feed: Address) {
    const [round, decimals] = await Promise.all([
      client.readContract({ address: feed, abi: feedAbi, functionName: "latestRoundData" }),
      client.readContract({ address: feed, abi: feedAbi, functionName: "decimals" }),
    ]);
    const answer = round[1];
    if (answer <= 0n) return undefined;
    // The app works in 8 decimals (the feed's own format on Base).
    const price = decimals === 8 ? answer : decimals > 8 ? answer / 10n ** BigInt(decimals - 8) : answer * 10n ** BigInt(8 - decimals);
    return { price, updatedAt: Number(round[3]) };
  },

  async fetchJson(url, init, timeoutMs) {
    try {
      const res = await fetch(url, { method: init.method ?? "GET", headers: init.headers, body: init.body, cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
      const json: unknown = await res.json().catch(() => null);
      return { status: res.status, json };
    } catch {
      return { status: 0, json: null };
    }
  },
};

/** One service per server instance, so its caches are shared by every request that instance handles. */
export const quoteService = createQuoteService(liveDeps);
