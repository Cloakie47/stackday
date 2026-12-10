/**
 * The real outside calls for /api/cow (server only): HTTPS to CoW Protocol, no keys, no cookies.
 * Kept apart from server.ts so that file is tested with fakes.
 */
import { createPublicClient, fallback, http, parseAbi } from "viem";
import { ADDR, ASSETS } from "../contracts";
import { CHAIN, rpcUrlsFor } from "../network";
import { createCowService, type CowDeps } from "./server";
import { createLimitService } from "./limitServer";

const liveDeps: CowDeps = {
  now: () => Date.now(),
  async fetchJson(url, init, timeoutMs) {
    try {
      const res = await fetch(url, { method: init.method ?? "GET", headers: init.headers, body: init.body, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
      const json: unknown = await res.json().catch(() => null);
      return { status: res.status, json };
    } catch {
      return { status: 0, json: null };
    }
  },
};

/** One service per server instance, so its caches and limits are shared by every request that instance handles. */
export const cowService = createCowService(liveDeps);

const chain = createPublicClient({ chain: CHAIN, transport: fallback(rpcUrlsFor().map((u) => http(u, { timeout: 3_000, retryCount: 0 }))) });
const factoryAbi = parseAbi(["function predictVault(address) view returns (address)"]);

/** Limit orders: the same outside calls, plus the owner's vault address read from the VaultFactory. */
export const limitService = createLimitService({
  ...liveDeps,
  assets: ASSETS.map((a) => a.token),
  async vaultOf(owner) {
    try {
      return await chain.readContract({ address: ADDR.factory, abi: factoryAbi, functionName: "predictVault", args: [owner] });
    } catch {
      return null;
    }
  },
});
