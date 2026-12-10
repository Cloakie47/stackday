/**
 * Browser calls to the Stackday CoW proxy (app/api/cow). Never to cow.fi directly: the mainnet content security
 * policy blocks it, and the proxy applies the limits and checks.
 */
import type { Address, Hex } from "./constants.ts";
import type { CowPart, CowPlan } from "./orders.ts";

type Fetch = typeof fetch;

async function json(res: Response): Promise<Record<string, unknown>> {
  return (await res.json().catch(() => ({}))) as Record<string, unknown>;
}

const errorOf = (body: Record<string, unknown>, fallback: string) => (typeof body.error === "string" ? body.error : fallback);

/**
 * Uploads the app data document, then reads it back through a second request. Resolves only when CoW has the exact
 * document under `hash`; throws otherwise, so the caller never sends the setup transaction on a failed upload.
 */
export async function uploadAndConfirmAppData(fullAppData: string, hash: Hex, f: Fetch = fetch): Promise<void> {
  const put = await f("/api/cow/app-data", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ fullAppData }) });
  const putBody = await json(put);
  if (!put.ok || putBody.ok !== true || putBody.confirmed !== true || putBody.hash !== hash) {
    throw new Error(errorOf(putBody, "Could not register the order details with CoW Protocol. Nothing was sent."));
  }
  const get = await f(`/api/cow/app-data?hash=${hash}`, { cache: "no-store" });
  const getBody = await json(get);
  if (!get.ok || getBody.fullAppData !== fullAppData) {
    throw new Error("CoW Protocol did not confirm the order details. Nothing was sent. Try again.");
  }
}

export async function fetchPlans(owner: Address, f: Fetch = fetch): Promise<CowPlan[]> {
  const res = await f(`/api/cow/orders?owner=${owner}`, { cache: "no-store" });
  const body = await json(res);
  if (!res.ok || !Array.isArray(body.plans)) throw new Error(errorOf(body, "Could not load your CoW buys."));
  return body.plans as CowPlan[];
}

export async function fetchParts(eventId: string, f: Fetch = fetch): Promise<CowPart[]> {
  const res = await f(`/api/cow/orders?eventId=${encodeURIComponent(eventId)}`, { cache: "no-store" });
  const body = await json(res);
  if (!res.ok || !Array.isArray(body.parts)) throw new Error(errorOf(body, "Could not load this plan's buys."));
  return body.parts as CowPart[];
}
