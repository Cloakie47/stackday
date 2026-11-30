import { configured, db, json } from "@/lib/server/backend";
import { reviewerSession } from "@/lib/server/reviewer-session";
import { gradeReply } from "@/lib/research/engine/snapshot";
import { supabaseStore } from "@/lib/research/engine/store";

/** POST /api/research/scores/grade { date, assetId, grade } -> { ok: true }. Reviewers only. */
export async function POST(request: Request) {
  const { wallet, reviewer } = reviewerSession(request);
  const body = await request.json().catch(() => null);
  const reply = await gradeReply(configured() ? supabaseStore(db()) : null, wallet, reviewer, body);
  return json(reply.body, reply.status);
}
