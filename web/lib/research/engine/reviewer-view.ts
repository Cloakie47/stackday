import type { IsoDate, ResearchSnapshot } from "../types.ts";
import { defaultAssets, MAX_NO_READINGS } from "./daily.ts";
import { shownSnapshot, type Reply } from "./snapshot.ts";
import { LEASE_TTL_MS, type NoReadingCause, type ResearchStore, type RunRow, type StoredSection } from "./store.ts";
import { LAST_SLOT_HOUR_UTC, MAX_SECTION_ATTEMPTS, mondayOf, NO_READING_TEXT, WEEKLY_LAST_SLOT } from "./weekly.ts";

/**
 * What the review page reads (GET /api/research/review): reviewers only, never cached.
 * - the signed-in wallet, so the page can check it is the wallet connected right now;
 * - the latest live daily notes and the grades already saved for them;
 * - until the week's report exists, how far the Monday run got, from the rows the engine already
 *   writes (research_weekly_sections and research_runs). Nothing here is written.
 */

/** Monday cron slots in web/vercel.json (`?slot=1` to `?slot=10`), one an hour. */
export const WEEKLY_SLOTS = 10;
/** Start (UTC hour) of slot n's hour: Vercel Hobby runs each slot at some time within that hour. */
export const slotHourUtc = (slot: number) => Number(LAST_SLOT_HOUR_UTC.slice(0, 2)) - WEEKLY_LAST_SLOT + slot;

export type ProgressFailure = {
  assetId: string;
  cause: NoReadingCause;
  attempts: number;
  /** True when a later step will try this asset again (budget failures are never retried). */
  retry: boolean;
  why: string;
  notes: string[];
};

export type WeeklyProgress = {
  weekOf: IsoDate;
  /**
   * written: the report exists. not-started: before the first slot. running: between slots.
   * missed: the last slot has passed and no report was written.
   */
  state: "written" | "not-started" | "running" | "missed";
  total: number;
  /** Assets with a finished section. */
  done: number;
  failed: ProgressFailure[];
  /** Assets with no section yet. */
  waiting: string[];
  /** A step is running right now (a run started less than one lease ago and has not finished). */
  runningNow: boolean;
  /** The next cron step: the hour it runs in, and what it will do. */
  next: { slot: number; from: string; to: string; step: "asset" | "report"; blocked?: string } | null;
  /** Weekly runs of this week that failed or were stopped by the cost guard, newest first (first line of each). */
  problems: { startedAt: string; status: RunRow["status"]; detail: string }[];
};

const HOUR = 3_600_000;
const slotStart = (weekOf: IsoDate, slot: number) => Date.parse(`${weekOf}T00:00:00Z`) + slotHourUtc(slot) * HOUR;

export function weeklyProgress(i: {
  weekOf: IsoDate;
  now: Date;
  assets: { assetId: string }[];
  sections: StoredSection[];
  reportRunId: string | null;
  runs: RunRow[];
}): WeeklyProgress {
  const ids = new Set(i.assets.map((a) => a.assetId));
  const sections = i.sections.filter((s) => ids.has(s.assetId));
  const byAsset = new Map(sections.map((s) => [s.assetId, s]));
  const failed: ProgressFailure[] = sections
    .filter((s) => s.failed)
    .map((s) => {
      const cause = s.result?.cause ?? "error";
      return {
        assetId: s.assetId,
        cause,
        attempts: s.attempts,
        retry: s.attempts < MAX_SECTION_ATTEMPTS && cause !== "budget",
        why: NO_READING_TEXT[cause],
        notes: (s.result?.notes ?? []).slice(0, 3).map((n) => String(n).slice(0, 300)),
      };
    });
  const now = i.now.getTime();
  const runningNow = i.runs.some((r) => r.status === "running" && now - Date.parse(r.startedAt) < LEASE_TTL_MS);
  const problems = i.runs
    .filter((r) => r.status === "failed" || r.status === "aborted-cost")
    .slice(0, 3)
    .map((r) => ({ startedAt: r.startedAt, status: r.status, detail: (r.detail ?? "").split("\n")[0].slice(0, 300) }));
  const base = {
    weekOf: i.weekOf,
    total: i.assets.length,
    done: sections.filter((s) => !s.failed).length,
    failed,
    waiting: i.assets.filter((a) => !byAsset.has(a.assetId)).map((a) => a.assetId),
    runningNow,
    problems,
  };
  if (i.reportRunId) return { ...base, state: "written", next: null };

  // Which slot comes next: before slot 1 it is slot 1; inside a slot's hour it is that slot,
  // unless a run already started in that hour, then the following one.
  let slot: number | null = null;
  if (now < slotStart(i.weekOf, 1)) slot = 1;
  else {
    for (let n = 1; n <= WEEKLY_SLOTS; n++) {
      const start = slotStart(i.weekOf, n);
      if (now >= start && now < start + HOUR) {
        const ran = i.runs.some((r) => Date.parse(r.startedAt) >= start);
        slot = ran ? (n < WEEKLY_SLOTS ? n + 1 : null) : n;
        break;
      }
    }
  }
  if (slot === null) return { ...base, state: runningNow ? "running" : "missed", next: null };

  const retryDue = failed.some((f) => f.retry);
  const step: "asset" | "report" = slot >= WEEKLY_LAST_SLOT || (base.waiting.length === 0 && !retryDue) ? "report" : "asset";
  // Before the last slot, too many sections that failed their checks write nothing (weekly.ts).
  const errors = failed.filter((f) => f.cause === "error").length;
  const blocked =
    step === "report" && slot < WEEKLY_LAST_SLOT && errors > MAX_NO_READINGS
      ? `${errors} assets failed their checks (limit ${MAX_NO_READINGS}), so the report is only written at the last step, around ${String(slotHourUtc(WEEKLY_LAST_SLOT)).padStart(2, "0")}:00 UTC.`
      : undefined;
  const from = slotStart(i.weekOf, slot);
  return {
    ...base,
    state: now < slotStart(i.weekOf, 1) ? "not-started" : "running",
    next: { slot, from: new Date(from).toISOString(), to: new Date(from + HOUR).toISOString(), step, ...(blocked ? { blocked } : {}) },
  };
}

export type ReviewBody = {
  /** The signed-in wallet (lowercase). The page checks it is the connected one. */
  wallet: string;
  /** The latest live daily notes, or null when there are none yet. */
  snapshot: ResearchSnapshot | null;
  /** Saved human grades, keyed `date|assetId` (the key gradeScore writes). */
  grades: Record<string, number>;
  progress: WeeklyProgress | null;
  /** Why something above could not be read. */
  problems: string[];
};

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** GET /api/research/review?weekOf= -> ReviewBody. 401 without sign-in, 403 for a wallet that is not a reviewer. */
export async function reviewReply(
  store: ResearchStore | null,
  wallet: string | null,
  reviewer: boolean,
  weekOfRaw: string | null,
  now: Date,
  assets: { assetId: string }[] = defaultAssets(),
): Promise<Reply> {
  if (!wallet) return { status: 401, body: { error: "Sign in with your wallet first." } };
  if (!reviewer) return { status: 403, body: { error: "Only research reviewers can open the review desk." } };
  if (weekOfRaw !== null && !DATE.test(weekOfRaw)) return { status: 400, body: { error: "weekOf must be YYYY-MM-DD." } };
  if (!store) return { status: 503, body: { error: "The account database is not connected yet." } };
  const weekOf = weekOfRaw ?? mondayOf(now.toISOString().slice(0, 10));
  const problems: string[] = [];
  const why = (what: string, e: unknown) => problems.push(`${what}: ${e instanceof Error ? e.message.slice(0, 200) : "unknown error"}`);

  let snapshot: ResearchSnapshot | null = null;
  const grades: Record<string, number> = {};
  try {
    const live = await store.latestSnapshot();
    if (live && live.notes.length > 0) snapshot = shownSnapshot(live);
  } catch (e) {
    why("could not read the daily notes", e);
  }
  if (snapshot) {
    try {
      for (const s of await store.scores(null, snapshot.date))
        if (s.date === snapshot.date && typeof s.humanGrade === "number") grades[`${s.date}|${s.assetId}`] = s.humanGrade;
    } catch (e) {
      why("could not read the saved grades", e);
    }
  }

  let progress: WeeklyProgress | null = null;
  try {
    const [reportRunId, sections, runs] = await Promise.all([store.weeklyRunId(weekOf), store.weeklySections(weekOf), store.weeklyRuns(weekOf, 20)]);
    progress = weeklyProgress({ weekOf, now, assets, sections, reportRunId, runs });
  } catch (e) {
    why("could not read this week's run", e);
  }

  const body: ReviewBody = { wallet: wallet.toLowerCase(), snapshot, grades, progress, problems };
  return { status: 200, body };
}
