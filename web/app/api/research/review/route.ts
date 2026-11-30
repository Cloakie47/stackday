import { connection } from "next/server";
import { configured, db, json, sessionWallet } from "@/lib/server/backend";
import { isReviewer } from "@/lib/research/engine/reviewers";
import { reviewReply } from "@/lib/research/engine/reviewer-view";
import { supabaseStore } from "@/lib/research/engine/store";

/**
 * GET /api/research/review?weekOf=YYYY-MM-DD -> { wallet, snapshot, grades, progress, problems }.
 * Reviewers only (RESEARCH_REVIEWERS): 401 without sign-in, 403 for any other wallet. Never cached,
 * because the answer depends on who is signed in.
 */
export async function GET(request: Request) {
  await connection();
  const wallet = sessionWallet(request);
  const reviewer = isReviewer(wallet);
  const weekOf = new URL(request.url).searchParams.get("weekOf");
  const reply = await reviewReply(configured() && reviewer ? supabaseStore(db()) : null, wallet, reviewer, weekOf, new Date());
  return json(reply.body, reply.status);
}
