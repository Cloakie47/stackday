import { connection } from "next/server";
import { configured, db, json } from "@/lib/server/backend";
import { checkReportAccess, consumeReportCredit } from "@/lib/research/access/gate";
import { researchFlags } from "@/lib/research/flags";
import { reviewerSession } from "@/lib/server/reviewer-session";
import { weeklyReply } from "@/lib/research/engine/snapshot";
import { supabaseStore } from "@/lib/research/engine/store";

/**
 * GET /api/research/weekly?weekOf=YYYY-MM-DD -> { report: WeeklyReport, access: AccessCheck }.
 * Latest approved report when weekOf is missing; unapproved reports only for reviewers; the
 * labelled sample (kind "sample") when there is none or the database is not connected.
 * A paid report is sent only after its credit was spent: if spending fails the answer is 402 with
 * no report. Answers that went through a paid access check are never publicly cached.
 */
export async function GET(request: Request) {
  await connection();
  const { wallet, reviewer } = reviewerSession(request);
  const weekOf = new URL(request.url).searchParams.get("weekOf");
  const reply = await weeklyReply(configured() ? supabaseStore(db()) : null, {
    weekOf,
    reviewer,
    access: () => checkReportAccess({ wallet, product: "weekly-report", ...(weekOf ? { weekOf } : {}) }),
    consume: async (week) => {
      if (!wallet) throw new Error("no wallet to spend a credit from");
      await consumeReportCredit(wallet, week);
    },
    paidCheck: researchFlags().paywallEnabled && Boolean(wallet),
  });
  // Never cached on the CDN: the answer depends on the sign-in cookie, and the CDN keys only on the URL,
  // so a cached copy made for a visitor was served to reviewers (no Approve button, Dec 2, 2026).
  return json(reply.body, reply.status);
}
