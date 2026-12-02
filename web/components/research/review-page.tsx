"use client";

import Link from "next/link";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useAccount } from "wagmi";
import { Badge, Button, Card, Field, Notice, PageHeader, Skeleton, cx } from "@/components/ui";
import { shortAddr } from "@/lib/format";
import { canReview, reviewAccess, type ReviewAccess } from "@/lib/research/review-access";
import type { ResearchNote, ResearchSnapshot } from "@/lib/research/types";
import { useSession } from "@/lib/useAccount";
import { ApiError, approveWeekly, getReview, getWeekly, gradeNote, type ReviewBody, type WeeklyProgress } from "./api";
import { SAMPLE_SNAPSHOT } from "./fixtures/sample-snapshot";
import {
  AiLabel,
  AsOf,
  Disclaimer,
  LevelsRow,
  LoadError,
  ReasonList,
  ResearchAssetIcon,
  ResearchTabs,
  SampleBanner,
  ViewChip,
  assetName,
  fmtDate,
  thisMonday,
  useLoad,
} from "./bits";

const errText = (e: unknown) =>
  e instanceof ApiError && (e.status === 401 || e.status === 403)
    ? "Only reviewer wallets can do this. Sign in with a reviewer wallet."
    : e instanceof Error
      ? e.message
      : "That did not work.";

function Grade({ note, enabled, saved }: { note: ResearchNote; enabled: boolean; saved?: number }) {
  // A grade given here wins; otherwise the one already saved on the server is shown.
  const [local, setGrade] = useState<number | null>(null);
  const grade = local ?? saved ?? null;
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  async function send(g: number) {
    setBusy(true);
    setMsg(null);
    try {
      await gradeNote(note.date, note.assetId, g);
      setGrade(g);
      setMsg({ ok: true, text: `Graded ${g} of 5.` });
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <fieldset className="min-w-0" disabled={!enabled || busy}>
      <legend className="mb-1.5 text-xs text-ink-soft">Would I pay for this? Grade 1 to 5</legend>
      <div className="flex flex-wrap gap-1.5">
        {[1, 2, 3, 4, 5].map((g) => (
          <button
            key={g}
            type="button"
            aria-pressed={grade === g}
            onClick={() => send(g)}
            className={cx(
              "inline-flex h-11 w-11 items-center justify-center rounded-[10px] border text-[13px] font-medium tabular-nums transition-colors disabled:cursor-not-allowed disabled:opacity-50 sm:h-9 sm:w-9",
              grade === g ? "border-[color-mix(in_srgb,var(--brand)_45%,transparent)] bg-brand-soft text-brand-ink" : "border-line bg-popover text-ink hover:bg-hover",
            )}
          >
            {g}
          </button>
        ))}
      </div>
      {msg ? (
        <p role="status" className={cx("mt-1.5 text-xs", msg.ok ? "text-grow" : "text-danger")}>
          {msg.text}
        </p>
      ) : (
        saved !== undefined && local === null && <p className="mt-1.5 text-xs text-muted">Saved grade: {saved} of 5.</p>
      )}
    </fieldset>
  );
}

function NoteCard({ n, enabled, saved }: { n: ResearchNote; enabled: boolean; saved?: number }) {
  const ok = n.status !== "no-reading";
  return (
    <article className="min-w-0 rounded-[14px] border border-line bg-popover px-4 py-3.5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <span className="flex min-w-0 items-center gap-3">
          <ResearchAssetIcon assetId={n.assetId} size={28} />
          <span className="min-w-0">
            <Link href={`/research/${n.assetId}`} className="block truncate text-[14px] font-medium text-ink hover:underline">
              {assetName(n.assetId)}
            </Link>
            <span className="block text-xs text-muted">
              {fmtDate(n.date)} · {n.status === "carried" ? "market closed, last note carried" : n.status === "no-reading" ? "no reading" : "fresh"}
            </span>
          </span>
        </span>
        {ok && <ViewChip view={n.view} conviction={n.conviction} />}
      </div>
      {ok ? (
        <>
          {n.previousView && n.previousView !== n.view && <Badge tone="warn">View changed since the last trading day</Badge>}
          <div className="mt-2 flex items-center gap-2">
            <AiLabel />
            <span className="text-xs text-muted">
              {n.model.triage}
              {n.model.escalated ? `, escalated to ${n.model.escalated}` : ""}
            </span>
          </div>
          <p className="mt-2 text-[13px] leading-relaxed text-ink">{n.summary}</p>
          {n.levels && (
            <div className="mt-2">
              <LevelsRow levels={n.levels} compact at={n.dataAsOf} />
            </div>
          )}
          <details className="mt-2">
            <summary className="cursor-pointer text-xs text-ink-soft">Reasons and risks</summary>
            <div className="mt-2 grid gap-3">
              <ReasonList items={n.reasons} facts={n.facts} />
              <ReasonList items={n.risks} facts={n.facts} empty="No risk named." />
            </div>
          </details>
          <div className="mt-3 border-t border-line-soft pt-3">
            <Grade note={n} enabled={enabled} saved={saved} />
          </div>
        </>
      ) : (
        <p className="mt-2 text-[13px] text-muted">No reading: data or the model failed. Nothing was filled in.</p>
      )}
    </article>
  );
}

const hhmm = (iso: string) => iso.slice(11, 16);

const GRADES_NOTE =
  "Daily grades do not change a weekly report that is already written, and they never decide whether one is published. They only count toward the quality bar, which decides whether future Monday reports carry the Beta label (it comes off after four good Mondays in a row). The weekly report has its own Approve button, in the Weekly report approval card.";

/**
 * The reviewer endpoint's answer for one wallet and week. `refused` is 403 (not a reviewer),
 * `expired` is 401 (the sign-in ran out). `stale` marks the last answer for the same wallet, kept
 * while another week loads, so the daily notes and grading do not flicker off.
 */
type Desk =
  | { status: "off" }
  | { status: "loading" }
  | { status: "ready"; data: ReviewBody; stale?: boolean }
  | { status: "error"; error: string; refused: boolean; expired: boolean };

function useDesk(wallet: string | null, weekOf: string, reload: number): Desk {
  // `reload` goes up after a fresh sign-in with the same wallet, so the desk is read again.
  const key = wallet && weekOf ? `${wallet}|${weekOf}|${reload}` : null;
  const [state, setState] = useState<{ key: string; wallet: string; desk: Desk } | null>(null);
  useEffect(() => {
    if (!key || !wallet) return;
    let live = true;
    getReview(weekOf)
      .then((data) => live && setState({ key, wallet, desk: { status: "ready", data } }))
      .catch(
        (e: unknown) =>
          live &&
          setState({
            key,
            wallet,
            desk: {
              status: "error",
              error: e instanceof Error ? e.message : "Could not load the review desk.",
              refused: e instanceof ApiError && e.status === 403,
              expired: e instanceof ApiError && e.status === 401,
            },
          }),
      );
    return () => {
      live = false;
    };
    // The key holds the wallet and the week.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  if (!key) return { status: "off" };
  if (state?.key === key) return state.desk;
  if (state && state.wallet === wallet && state.desk.status === "ready") return { ...state.desk, stale: true };
  return { status: "loading" };
}

function WhoIsSignedIn({ access, desk, reviewing, onSignedIn }: { access: ReviewAccess; desk: Desk; reviewing: boolean; onSignedIn: () => void }) {
  const session = useSession();
  const signIn = async () => {
    if (await session.signIn()) onSignedIn();
  };
  if (access.kind === "loading") return <Skeleton className="h-12 w-full rounded-xl" />;
  if (access.kind === "no-database")
    return <Notice tone="warn">The account database is not connected, so nobody can sign in. Grading and approving are off.</Notice>;
  if (access.kind === "connect")
    return <Notice>Connect a reviewer wallet (listed in RESEARCH_REVIEWERS), then sign in with it to grade notes and approve the weekly report.</Notice>;
  if (access.kind === "sign-in")
    return (
      <Notice tone="warn">
        <span className="block">
          The connected wallet {shortAddr(access.connected)} is not signed in.
          {access.signedInAs && ` This browser is still signed in as ${shortAddr(access.signedInAs)}, a different wallet, so nothing is shown or saved for it here.`}{" "}
          Sign in with the connected wallet to grade notes and approve the weekly report.
        </span>
        <span className="mt-2 flex flex-wrap items-center gap-2">
          <Button size="sm" disabled={session.busy} onClick={() => void signIn()}>
            {session.busy ? "Check your wallet" : `Sign in with ${shortAddr(access.connected)}`}
          </Button>
          {session.error && <span className="text-xs text-danger">{session.error}</span>}
        </span>
      </Notice>
    );
  return (
    <div className="grid gap-2">
      <p className="flex flex-wrap items-center gap-2 text-[13px] text-ink">
        Signed in as <span className="font-medium tabular-nums">{shortAddr(access.wallet)}</span>
        {desk.status === "loading" && <span className="text-xs text-muted">Checking the reviewer list…</span>}
        {reviewing && <Badge tone="grow">Reviewer</Badge>}
      </p>
      {desk.status === "error" &&
        (desk.refused ? (
          <Notice tone="warn">This wallet is not a reviewer (RESEARCH_REVIEWERS), so live notes, grading and approving are off.</Notice>
        ) : desk.expired ? (
          <Notice tone="warn">
            <span className="block">Your sign-in has expired. Sign in again with {shortAddr(access.wallet)} to grade and approve.</span>
            <span className="mt-2 flex flex-wrap items-center gap-2">
              <Button size="sm" disabled={session.busy} onClick={() => void signIn()}>
                {session.busy ? "Check your wallet" : "Sign in again"}
              </Button>
              {session.error && <span className="text-xs text-danger">{session.error}</span>}
            </span>
          </Notice>
        ) : (
          <LoadError error={desk.error} />
        ))}
      {desk.status === "ready" && !reviewing && (
        <Notice tone="danger">The server answered for {shortAddr(desk.data.wallet)}, not the connected wallet. Reload the page and sign in again.</Notice>
      )}
      {desk.status === "ready" && desk.data.problems.length > 0 && <Notice tone="warn">{desk.data.problems.join(" ")}</Notice>}
    </div>
  );
}

function RunProgress({ p }: { p: WeeklyProgress }) {
  return (
    <div className="grid gap-2 text-[13px] text-ink">
      {p.state === "written" ? (
        <p>The report for this week has been written. Reload the page to read and approve it.</p>
      ) : (
        <p className="font-medium">
          No report for the week of {fmtDate(p.weekOf)} yet. {p.done} of {p.total} assets done
          {p.failed.length > 0 && `, ${p.failed.length} failed`}.
        </p>
      )}
      {p.state === "not-started" && p.next && (
        <p>
          The Monday run has not started. Its first step runs on {fmtDate(p.weekOf)} between {hhmm(p.next.from)} and {hhmm(p.next.to)} UTC.
        </p>
      )}
      {p.working && <p>Researching {assetName(p.working)} now.</p>}
      {p.state === "running" && p.next && !p.next.blocked && (
        <p>
          Next step between {hhmm(p.next.from)} and {hhmm(p.next.to)} UTC:{" "}
          {p.next.step === "asset"
            ? "it researches the next asset"
            : p.working
              ? `it writes the report, unless ${assetName(p.working)} fails its checks now and is tried again first`
              : "it writes the report"}
          .
          {p.runningNow && !p.working && " A step is running now."}
        </p>
      )}
      {p.state === "running" && !p.next && <p>The last step is running now.</p>}
      {p.next?.blocked && <Notice tone="warn">{p.next.blocked}</Notice>}
      {p.budgetOut && !p.next?.blocked && p.state !== "written" && p.state !== "missed" && (
        <p className="text-xs text-muted">The research budget ran out for at least one asset, so the next step may write the report straight away.</p>
      )}
      {p.state === "missed" && (
        <Notice tone="warn">No report was written for this week, and the last step has passed. The failures below say why.</Notice>
      )}
      {p.waiting.length > 0 && p.state !== "written" && (
        <p className="text-xs text-muted">Not started yet: {p.waiting.map(assetName).join(", ")}.</p>
      )}
      {p.failed.length > 0 && (
        <ul className="grid gap-1.5">
          {p.failed.map((f) => (
            <li key={f.assetId} className="rounded-[10px] border border-line-soft px-3 py-2 text-xs">
              <span className="font-medium text-ink">{assetName(f.assetId)}</span>: {f.why} Try {f.attempts}, {f.retry ? "it will be tried again." : "it will not be tried again."}
              {f.notes.length > 0 && <span className="mt-1 block text-muted">{f.notes.join(" ")}</span>}
            </li>
          ))}
        </ul>
      )}
      {p.problems.length > 0 && (
        <div className="text-xs">
          <p className="text-ink-soft">Runs that failed this week:</p>
          <ul className="mt-1 grid gap-1">
            {p.problems.map((r) => (
              <li key={r.startedAt} className="text-muted">
                {fmtDate(r.startedAt.slice(0, 10))} {hhmm(r.startedAt)} UTC, {r.status === "aborted-cost" ? "stopped by the cost guard" : "failed"}: {r.detail || "no detail"}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function WeeklyReview({ weekOf, progress }: { weekOf: string; progress: WeeklyProgress | null | undefined }) {
  const w = useLoad(() => getWeekly(weekOf), `weekly-${weekOf}`);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [done, setDone] = useState<string | null>(null);

  async function approve(week: string, runId: string) {
    setBusy(true);
    setMsg(null);
    try {
      await approveWeekly(week, runId);
      setDone(week);
      setMsg({ ok: true, text: `The report for the week of ${fmtDate(week)} is approved and published.` });
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      {w.status === "loading" ? (
        <Skeleton className="h-12 w-full rounded-xl" />
      ) : w.status === "error" ? (
        <LoadError error={w.error} />
      ) : w.from === "sample" ? (
        <Notice tone="warn">No live report could be loaded ({w.why ?? "service not live"}). The sample report cannot be approved.</Notice>
      ) : w.data.report.kind === "sample" || w.data.report.weekOf !== weekOf ? (
        progress === undefined ? (
          <Skeleton className="h-12 w-full rounded-xl" />
        ) : progress && progress.weekOf === weekOf ? (
          <RunProgress p={progress} />
        ) : (
          <Notice>No report for the week of {fmtDate(weekOf)} yet, and its progress could not be read.</Notice>
        )
      ) : (
        <div className="grid gap-3">
          <p className="text-[13px]">
            Week of {fmtDate(w.data.report.weekOf)} · <AsOf at={w.data.report.generatedAt} label="written" /> ·{" "}
            {w.data.report.review.approved || done === weekOf ? <Badge tone="grow">Published</Badge> : <Badge tone="warn">Waiting for approval</Badge>}
          </p>
          <p className="text-xs text-muted">
            Risk review: {w.data.report.review.removedClaims} claims removed, {w.data.report.review.sentBack} sections sent back.
            {w.data.report.review.notes.length > 0 && ` Notes: ${w.data.report.review.notes.join(" ")}`}
          </p>
          {!w.data.report.assets.some((a) => a.status === "ok") && (
            <Notice tone="warn">This report has no reading for any asset, so it cannot be approved. The notes above say what failed.</Notice>
          )}
          {!w.data.report.review.approved && done !== weekOf && w.data.report.assets.some((a) => a.status === "ok") && (
            <div>
              <Button disabled={busy} onClick={() => approve(weekOf, w.data.report.runId)}>
                {busy ? "Publishing" : "Approve and publish"}
              </Button>
            </div>
          )}
        </div>
      )}
      {msg && (
        <p role="status" className={cx("mt-2 text-xs", msg.ok ? "text-grow" : "text-danger")}>
          {msg.text}
        </p>
      )}
    </>
  );
}

function WeeklyApproval({
  wallet,
  weekOf,
  setWeekOf,
  reviewing,
  progress,
}: {
  wallet: string | null;
  weekOf: string;
  setWeekOf: (w: string) => void;
  reviewing: boolean;
  /** undefined while this week's progress is loading. */
  progress: WeeklyProgress | null | undefined;
}) {
  return (
    <Card title="Weekly report approval" tip="Nobody else sees a Monday report until a reviewer approves it. The risk reviewer can still block it.">
      <p className="mb-3 text-xs text-muted">
        Approving here publishes the week&apos;s report to readers. It is the only approval the weekly report has: the daily grades below do not change it.
      </p>
      <div className="max-w-xs">
        <Field
          label="Week of (Monday)"
          type="date"
          value={weekOf}
          // Any day picked means the week that contains it; a cleared field keeps the current week.
          onChange={(e) => e.target.value && setWeekOf(thisMonday(new Date(`${e.target.value}T12:00:00Z`)))}
        />
      </div>
      <div className="mt-4">
        {!weekOf ? (
          <Skeleton className="h-12 w-full rounded-xl" />
        ) : reviewing ? (
          // Remounted per wallet and week, so nothing read for another wallet is ever shown.
          <WeeklyReview key={`${wallet}|${weekOf}`} weekOf={weekOf} progress={progress} />
        ) : (
          <Notice>Sign in with a reviewer wallet to see the report waiting for approval, or this week&apos;s run progress until it is written.</Notice>
        )}
      </div>
    </Card>
  );
}

function DailyNotes({ reviewing, desk }: { reviewing: boolean; desk: Desk }) {
  const live = reviewing && desk.status === "ready" ? desk.data.snapshot : null;
  const grades = reviewing && desk.status === "ready" ? desk.data.grades : {};
  // Anyone who is not a confirmed reviewer for the connected wallet sees the bundled sample, never live notes.
  const shown: ResearchSnapshot | null = reviewing ? live : SAMPLE_SNAPSHOT;
  const loading = desk.status === "loading";
  return (
    <>
      {!reviewing && !loading && <SampleBanner show what="set of daily notes" why="Sign in with a reviewer wallet to see live notes." />}
      <Card
        title={shown ? `Daily notes, ${fmtDate(shown.date)}` : "Daily notes"}
        badge={reviewing ? <Badge tone="brand">Internal</Badge> : <Badge tone="warn">Preview, grading off</Badge>}
        action={shown ? <AsOf at={shown.generatedAt} label="Run" /> : undefined}
      >
        <div className="mb-3">
          <Notice>{GRADES_NOTE}</Notice>
        </div>
        {loading ? (
          <Skeleton className="h-40 w-full rounded-xl" />
        ) : shown ? (
          <>
            {shown.costUsd !== undefined && <p className="mb-3 text-xs text-muted">Model cost for this run: ${shown.costUsd.toFixed(2)}</p>}
            <ul className="grid gap-3 lg:grid-cols-2">
              {shown.notes.map((n) => (
                <li key={n.assetId} className="min-w-0">
                  <NoteCard n={n} enabled={reviewing} saved={grades[`${n.date}|${n.assetId}`]} />
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="text-[13px] text-muted">No live daily notes yet. The daily run writes them on weekdays at around 22:30 UTC.</p>
        )}
      </Card>
    </>
  );
}

const noSubscribe = () => () => {};

export function ReviewPage() {
  const { address } = useAccount();
  const session = useSession();
  // False while hydrating (the server snapshot), true after: the first render matches the server's "loading".
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false);
  const access = reviewAccess({ address, configured: session.configured, loading: session.loading, sessionAddress: session.sessionAddress, hydrated });
  const wallet = access.kind === "signed-in" ? access.wallet : null;
  // Set after mount: the current date must not be read while the page is prerendered.
  const [weekOf, setWeekOf] = useState("");
  // Reading the date in the initial state would differ between the prerender and the browser.
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => setWeekOf(thisMonday()), []);
  const [reload, setReload] = useState(0);
  const desk = useDesk(wallet, weekOf, reload);
  // Grading and approving need the connected wallet signed in AND the reviewer endpoint answering for it.
  const reviewing = canReview(access, desk.status === "ready" ? desk.data.wallet : null);
  // While another week loads, the last answer keeps the notes and grading on, but its progress is for the old week.
  const progress = reviewing && desk.status === "ready" ? (desk.stale ? undefined : desk.data.progress) : null;
  return (
    <>
      <PageHeader title="Review" lead="Internal while testing: daily notes, grades and approving the Monday report." />
      <ResearchTabs />
      <Notice>
        Daily notes are internal while the quality bar is being proven. Only reviewer wallets see live notes, can grade them and can publish a weekly
        report.
      </Notice>

      <WhoIsSignedIn access={access} desk={desk} reviewing={reviewing} onSignedIn={() => setReload((n) => n + 1)} />

      <WeeklyApproval wallet={wallet} weekOf={weekOf} setWeekOf={setWeekOf} reviewing={reviewing} progress={progress} />

      <DailyNotes key={wallet ?? "signed-out"} reviewing={reviewing} desk={desk} />

      <Disclaimer />
    </>
  );
}
