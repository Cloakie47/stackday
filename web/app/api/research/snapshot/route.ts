import { connection } from "next/server";
import { configured, db, json } from "@/lib/server/backend";
import { reviewerSession } from "@/lib/server/reviewer-session";
import { snapshotReply } from "@/lib/research/engine/snapshot";
import { supabaseStore } from "@/lib/research/engine/store";

/**
 * GET /api/research/snapshot -> { snapshot: ResearchSnapshot, internal: boolean }.
 * Daily notes are internal while testing: reviewers get the latest live notes, everyone else the
 * labelled sample with `internal: true`.
 */
export async function GET(request: Request) {
  await connection();
  const { reviewer } = reviewerSession(request);
  const reply = await snapshotReply(configured() && reviewer ? supabaseStore(db()) : null, reviewer);
  // Never cached on the CDN: the answer depends on the sign-in cookie, and the CDN keys only on the URL,
  // so a cached copy made for a visitor was served to reviewers (no Approve button, Dec 2, 2026).
  return json(reply.body, reply.status);
}
