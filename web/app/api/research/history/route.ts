import { connection } from "next/server";
import { configured, db, json } from "@/lib/server/backend";
import { reviewerSession } from "@/lib/server/reviewer-session";
import { historyReply } from "@/lib/research/engine/snapshot";
import { supabaseStore } from "@/lib/research/engine/store";

/**
 * GET /api/research/history?asset=mAAPL -> { assetId, kind, notes: { date, view, conviction, price,
 * summary }[], track: { calls, right } }. Live notes for reviewers, the labelled sample otherwise.
 */
export async function GET(request: Request) {
  await connection();
  const { reviewer } = reviewerSession(request);
  const assetId = new URL(request.url).searchParams.get("asset") ?? "";
  const reply = await historyReply(configured() && reviewer ? supabaseStore(db()) : null, assetId, reviewer);
  // Never cached on the CDN: the answer depends on the sign-in cookie, and the CDN keys only on the URL,
  // so a cached copy made for a visitor was served to reviewers (no Approve button, Dec 2, 2026).
  return json(reply.body, reply.status);
}
