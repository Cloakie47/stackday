/**
 * The real outside calls for /api/routes (server only): the aggregators over HTTPS and the chain through this
 * network's RPC list. Kept apart from service.ts so that file is tested with fakes.
 *
 * Optional server env: LIFI_API_KEY (raises LI.FI's limits). Never required; see lib/routes/README.md.
 */
import { createPublicClient, fallback, http, parseAbi } from "viem";
import { ADDR } from "@/lib/contracts";
import { factoryAbi } from "@/lib/abis";
import { CHAIN, rpcUrlsFor } from "@/lib/network";
import { isAddress, type Address } from "./core";
import { createRoutesService, type Deps } from "./service";

const feedAbi = parseAbi(["function latestRoundData() view returns (uint80, int256, uint256, uint256, uint80)", "function decimals() view returns (uint8)"]);
const client = createPublicClient({ chain: CHAIN, transport: fallback(rpcUrlsFor().map((u) => http(u, { timeout: 2_000, retryCount: 0 }))) });

const liveDeps: Deps = {
  now: () => Date.now(),
  lifiKey: process.env.LIFI_API_KEY?.trim() || undefined,

  async fetchJson(url, init, timeoutMs) {
    try {
      const res = await fetch(url, { method: init.method ?? "GET", headers: init.headers, body: init.body, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
      const json: unknown = await res.json().catch(() => null);
      return { status: res.status, json };
    } catch {
      return { status: 0, json: null };
    }
  },

  async oracle(feed: Address) {
    const [round, decimals] = await Promise.all([
      client.readContract({ address: feed, abi: feedAbi, functionName: "latestRoundData" }),
      client.readContract({ address: feed, abi: feedAbi, functionName: "decimals" }),
    ]);
    const answer = round[1];
    if (answer <= 0n) return undefined;
    const price = decimals === 8 ? answer : decimals > 8 ? answer / 10n ** BigInt(decimals - 8) : answer * 10n ** BigInt(8 - decimals);
    return { price, updatedAt: Number(round[3]) };
  },

  // The route's receiver must be the person's own vault from VaultFactory, not any address a caller types.
  async vaultOf(account: Address) {
    if (!isAddress(ADDR.factory)) return undefined;
    const v = await client.readContract({ address: ADDR.factory, abi: factoryAbi, functionName: "vaultOf", args: [account] });
    return isAddress(v) ? v : undefined;
  },
};

/** One service per server instance, so caches and limits are shared by every request that instance handles. */
export const routesService = createRoutesService(liveDeps);
