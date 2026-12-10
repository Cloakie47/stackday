/**
 * The real outside calls for /api/cow (server only): HTTPS to CoW Protocol, no keys, no cookies.
 * Kept apart from server.ts so that file is tested with fakes.
 */
import { createCowService, type CowDeps } from "./server";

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
