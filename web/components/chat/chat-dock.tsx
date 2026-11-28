"use client";

import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useViewer } from "@/components/providers";
import { Button, cx } from "@/components/ui";
import { parseIntent, type Intent } from "@/lib/chat/intent";
import { borrowInsteadChip, errorStep, followUpChips, type Chip } from "@/lib/chat/chips";
import { interpret, type Draft } from "@/lib/chat/commands";
import { forModel } from "@/lib/chat/history";
import { heldSymbols, infoContext } from "@/lib/chat/info";
import { leadIn } from "@/lib/chat/leadIn";
import { usePlan } from "@/lib/chat/usePlan";
import { useSession } from "@/lib/useAccount";
import { usePortfolio } from "@/lib/usePortfolio";
import { ActionCard, ActionCardSkeleton } from "./action-card";
import { askServer } from "./ask";
import { ChipRow, type StarterChip } from "./chips";
import { Composer } from "./composer";
import { cardNote, clearChat, leftAs, loadHistory, msg, receiptsOf, refuseCard, saveHistory, settleCard, visible, withReceipt, type Msg } from "./dock-state";
import { EmptyState, type EmptyMode } from "./empty-state";
import { InfoCard } from "./info-cards";
import { ActivityList, ReceiptCard } from "./receipt-card";

/**
 * The chat assistant dock on every app page: a floating button that opens a panel (a bottom sheet on
 * phones). History stays on this device only (localStorage, per wallet; dock-state.ts). Every message is
 * first read in code (interpret): commands, answers to a question, look-ups. Only what is none of these
 * goes to the assistant, which answers or prepares one card at a time. Nothing is signed or sent without
 * the person confirming in their wallet.
 */

/**
 * The card on screen. `msgId` is the message it sits under (the sentence written for it, right after the
 * person's own message). `userText` is what the person typed for it, for the engine.
 */
type Pending = { intent: Intent; id: number; msgId: number; userText: string };
/** What went wrong, and the one thing that helps: try again, refresh the page, or sign in. */
type ChatError = { text: string; refusal?: boolean; retry?: string; refresh?: boolean; signIn?: boolean };
/** The question the person is answering, for one wallet. It survives closing the panel. */
type DraftBox = { wallet?: string; draft: Draft | null };
/** Text put back in the box, kept over a page refresh. */
const INPUT_KEY = "stackday-chat-input";

/** What Tab can land on inside the panel. */
const FOCUSABLE = 'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

/** The /help chip under a command error. */
const HELP_CHIP: StarterChip = { label: "/help", text: "/help", kind: "question" };
const LOADING = "Still loading your balances...";
const UNREAD = "Could not read your balances.";

/** The text saved before a page refresh, once. */
function savedInput(): string {
  try {
    const t = sessionStorage.getItem(INPUT_KEY) ?? "";
    sessionStorage.removeItem(INPUT_KEY);
    return t;
  } catch {
    return "";
  }
}

export function ChatDock() {
  const [open, setOpen] = useState(false);
  const launcher = useRef<HTMLButtonElement>(null);
  // Focus goes back to the "Ask" button when the panel closes (it remounts on close).
  const refocus = useRef(false);
  const draftRef = useRef<DraftBox>({ draft: null });
  useEffect(() => {
    if (open || !refocus.current) return;
    refocus.current = false;
    launcher.current?.focus();
  }, [open]);
  if (open)
    return (
      <ChatPanel
        draftRef={draftRef}
        onClose={() => {
          refocus.current = true;
          setOpen(false);
        }}
      />
    );
  return (
    <button
      ref={launcher}
      type="button"
      onClick={() => setOpen(true)}
      className="chat-launcher fixed bottom-[max(1rem,env(safe-area-inset-bottom))] right-4 z-40 flex h-12 items-center gap-2 rounded-full bg-ink px-4 text-sm font-semibold text-canvas shadow-[var(--shadow-lg)] hover:opacity-90 lg:bottom-6 lg:right-6"
      aria-label="Open the Stackday assistant"
    >
      <svg aria-hidden width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />
      </svg>
      Ask
    </button>
  );
}

/** A 40px square header button with an icon and a spoken label. */
function IconButton({ label, onClick, disabled, pressed, children }: { label: string; onClick: () => void; disabled?: boolean; pressed?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      className={cx(
        "grid h-10 w-10 place-items-center rounded-xl text-muted transition-colors hover:bg-hover hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent",
        pressed && "bg-hover text-ink",
      )}
    >
      <svg aria-hidden width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        {children}
      </svg>
    </button>
  );
}

/** "The assistant is writing": three dots. Motion stops for people who ask for less of it. */
function TypingDots() {
  return (
    <div className="flex">
      <div className="flex items-center gap-1 rounded-2xl rounded-bl-md bg-sunken px-3.5 py-3" role="status" aria-label="The assistant is writing">
        <span className="typing-dot" />
        <span className="typing-dot" />
        <span className="typing-dot" />
      </div>
    </div>
  );
}

/**
 * The open panel. It mounts only when opened, so its chain reads never start while a page is still
 * hydrating, and closing it drops any pending card (a card never outlives the panel it was shown in).
 */
function ChatPanel({ onClose, draftRef }: { onClose: () => void; draftRef: RefObject<DraftBox> }) {
  const viewer = useViewer();
  const me = viewer.canAct ? viewer.address : undefined;
  const session = useSession();
  const p = usePortfolio(me);
  const queryClient = useQueryClient();
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [loadedFor, setLoadedFor] = useState<string>();
  const [input, setInput] = useState(savedInput);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<ChatError>();
  const [pending, setPending] = useState<Pending | null>(null);
  // A message that arrived before the balances did: kept here, answered as soon as they are in.
  const [held, setHeld] = useState<string | null>(null);
  // While a card's wallet steps run, the panel stays open and no new card can replace it.
  const [signing, setSigning] = useState(false);
  const signingNow = useRef(false);
  const onBusyChange = useCallback((busy: boolean) => {
    signingNow.current = busy;
    setSigning(busy);
  }, []);
  const closePanel = useRef<() => void>(() => {});
  const [view, setView] = useState<"chat" | "activity">("chat");
  // A wallet signature in progress (card steps or the sign-in message) keeps the panel open.
  const walletBusy = signing || session.busy;
  const close = useCallback(() => {
    if (walletBusy || signingNow.current) return;
    closePanel.current();
  }, [walletBusy]);
  // A card is never built from balances that could not be read. Once built it stays as it is.
  const [builtId, setBuiltId] = useState(0);
  const built = !!pending && builtId === pending.id;
  const unread = !!pending && p.failed && !built;
  const { result: plan, check } = usePlan(pending && !unread ? pending.intent : null, pending?.id ?? 0, built ? { ...p, loading: false, failed: false } : p, me, pending?.userText);
  if (pending && plan && builtId !== pending.id) setBuiltId(pending.id);
  // Follow-up chips for the last answer (from code, see lib/chat/chips.ts), and the card that finished.
  const [chips, setChips] = useState<Chip[]>([]);
  const [doneCard, setDoneCard] = useState<number | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const nextId = useRef(1);
  const failures = useRef(0);
  // One message at a time, known at once (state is a render late for a second Enter in the same moment).
  const asking = useRef(false);
  // Goes up when the conversation changes under a request (Clear, another wallet): its answer is dropped.
  const turn = useRef(0);

  // History belongs to one wallet on this device.
  if (me && loadedFor !== me) {
    setLoadedFor(me);
    setMsgs(loadHistory(me));
    setPending(null);
    setHeld(null);
    setSending(false);
    setError(undefined);
    setChips([]);
  }
  const shown = visible(msgs);

  // On a sell card: "Or borrow X USDC instead", from the card's own numbers. An option, not advice.
  const borrowChip = pending && plan?.ok && doneCard !== pending.id && !signing ? borrowInsteadChip(plan) : null;

  useEffect(() => {
    if (me && loadedFor === me) saveHistory(me, msgs);
  }, [me, loadedFor, msgs]);

  // The wallet changed: its open question and any answer on its way belong to the other one.
  const live = useRef<{ me?: string; mounted: boolean }>({ mounted: false });
  useEffect(() => {
    live.current = { me, mounted: true };
    if (me && draftRef.current.wallet !== me) draftRef.current = { wallet: me, draft: null };
    turn.current += 1;
    asking.current = false;
    return () => {
      live.current = { me: undefined, mounted: false };
    };
  }, [me, draftRef]);

  // Follow the newest message; the empty state stays at its top so the greeting is seen first.
  useEffect(() => {
    if (visible(msgs).length === 0 && !sending && !held) return;
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [msgs, plan, check, sending, held, error]);

  // Initial focus once, when the panel opens: the message box if there is one, else the panel itself.
  useEffect(() => {
    (inputRef.current ?? panelRef.current)?.focus();
  }, []);

  // Esc closes, except while a wallet signature is in progress (close() checks).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);

  /**
   * Phones: when the on-screen keyboard opens, the sheet sits on top of it (visualViewport), so the
   * message box stays in view. Desktop and wide screens keep the stylesheet's placement.
   */
  useEffect(() => {
    const vv = window.visualViewport;
    const el = panelRef.current;
    if (!vv || !el) return;
    const phone = window.matchMedia("(max-width: 639px)");
    const apply = () => {
      const covered = phone.matches ? Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)) : 0;
      el.style.bottom = covered > 0 ? `${covered}px` : "";
      el.style.maxHeight = covered > 0 ? `${Math.round(vv.height * 0.94)}px` : "";
      el.style.minHeight = covered > 0 ? "0px" : "";
    };
    apply();
    vv.addEventListener("resize", apply);
    vv.addEventListener("scroll", apply);
    phone.addEventListener("change", apply);
    return () => {
      vv.removeEventListener("resize", apply);
      vv.removeEventListener("scroll", apply);
      phone.removeEventListener("change", apply);
    };
  }, []);

  /** Keeps Tab inside the panel while it is open. Stands down while a wallet asks for a signature. */
  function trapTab(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key !== "Tab" || walletBusy || !panelRef.current) return;
    const items = Array.from(panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === panelRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  }

  /** Phones: drag the handle down to close the sheet. Moves the panel directly, no re-render per frame. */
  const drag = useRef<{ y: number; dy: number } | null>(null);
  function onHandleDown(e: PointerEvent<HTMLDivElement>) {
    if (walletBusy) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { y: e.clientY, dy: 0 };
    if (panelRef.current) panelRef.current.style.transition = "none";
  }
  function onHandleMove(e: PointerEvent<HTMLDivElement>) {
    if (!drag.current || !panelRef.current) return;
    drag.current.dy = Math.max(0, e.clientY - drag.current.y);
    panelRef.current.style.transform = `translateY(${drag.current.dy}px)`;
  }
  function onHandleUp() {
    const d = drag.current;
    drag.current = null;
    const el = panelRef.current;
    if (!d || !el) return;
    if (d.dy > 96) return close();
    el.style.transition = "transform 200ms cubic-bezier(0.32, 0.72, 0, 1)";
    el.style.transform = "";
  }

  const now = useRef({ pending, plan });
  useEffect(() => {
    now.current = { pending, plan };
  });
  /** What the card on screen becomes when it leaves without a receipt: one quiet line stays in its place. */
  const settled = useCallback((list: Msg[], note?: string): Msg[] => {
    const { pending: card, plan: built } = now.current;
    if (!card) return list;
    return settleCard(list, card.msgId, leftAs(built?.ok ? built.expiresAt : undefined, Date.now()), note);
  }, []);
  useEffect(() => {
    closePanel.current = () => {
      // Saved here: the panel is gone before its own save runs.
      if (me && loadedFor === me) saveHistory(me, settled(msgs));
      onClose();
    };
  });

  // A card that cannot be made: the reason takes the place of the sentence that announced it.
  if (pending && plan && !plan.ok) {
    setMsgs(refuseCard(msgs, pending.msgId, plan.reason));
    setPending(null);
  }

  // When a card is done (signed, closed, refused), typing goes on where it was.
  const hadCard = useRef(false);
  useEffect(() => {
    if (hadCard.current && !pending) inputRef.current?.focus();
    hadCard.current = !!pending;
  }, [pending]);

  const send = useCallback(
    async (text: string, waited = false) => {
      const userText = text.trim().slice(0, 2000);
      if (!userText || asking.current || signingNow.current || (held !== null && !waited) || !me || !session.signedIn) return;
      setInput("");
      setError(undefined);
      setChips([]);

      // Every message is read in code first: no network call, no model.
      const box = draftRef.current.wallet === me ? draftRef.current : { wallet: me, draft: null };
      const { result, draft } = interpret(userText, box.draft, {
        held: heldSymbols(p.positions),
        info: !p.loading && !p.failed ? infoContext(p, me) : undefined,
        loading: p.loading,
        failed: p.failed,
        cardOpen: !!pending,
        wallet: me,
        now: Date.now(),
      });
      // The answer needs balances that are still on their way: the message waits for them, right here.
      // (Anything that does not need them, a question for the assistant included, goes on at once.)
      if (p.loading && (result?.kind === "note" || result?.kind === "intent")) {
        setHeld(userText);
        return;
      }
      draftRef.current = { wallet: me, draft };
      // Nothing can be prepared from balances that could not be read: say so, and keep the message.
      const unreadable = p.failed && (result?.kind === "intent" || (result?.kind === "error" && /balances could not be read|could not read your balances/i.test(result.message)));
      if (unreadable) {
        draftRef.current = box;
        setInput(userText);
        setError({ text: result.kind === "error" ? result.message : UNREAD, retry: userText });
        return;
      }

      /** A new card: the sentence for it, the follow-up chips, and the old card folded into one line. */
      const openCard = (intent: Intent, forEngine: string, next: Chip[], own?: Msg) => {
        const said = msg({ role: "assistant", text: leadIn(intent), card: { action: intent.action, outcome: "shown" } });
        setMsgs((m) => [...settled(m, "Replaced by a newer card"), ...(own ? [own] : []), said]);
        setChips(next);
        setPending({ intent, id: nextId.current++, msgId: said.id, userText: forEngine });
      };

      if (result) {
        const own = msg({ role: "user", text: userText, local: true });
        if (result.kind === "intent") return openCard(result.intent, result.text, followUpChips({ action: result.intent.action, tools: [] }, userText), own);
        let reply: Msg;
        if (result.kind === "info") reply = msg({ role: "assistant", text: "", local: true, info: result.view });
        else if (result.kind === "ask") reply = msg({ role: "assistant", text: result.question, local: true, chips: result.chips });
        else if (result.kind === "note") reply = msg({ role: "assistant", text: result.message, local: true, chips: result.chips });
        else reply = msg({ role: "assistant", text: result.message, local: true, failed: true, problem: true, chips: result.chips?.length ? result.chips : [HELP_CHIP] });
        setMsgs((m) => [...m, own, reply]);
        return;
      }

      const own = msg({ role: "user", text: userText });
      setMsgs((m) => [...m, own]);
      asking.current = true;
      setSending(true);
      const mine = turn.current;
      const asked = await askServer(forModel([...msgs, own]), me);
      if (turn.current !== mine) return;
      asking.current = false;
      setSending(false);
      if (asked.outcome !== "reply") {
        // Not answered: the message goes back into the box, and out of the conversation.
        setMsgs((m) => m.filter((x) => x.id !== own.id));
        setInput((typed) => typed || userText);
        if (asked.outcome === "refresh") return setError({ text: "Stackday was updated.", refresh: true });
        if (asked.outcome === "sign_in") {
          setError({ text: asked.message, signIn: true });
          void queryClient.invalidateQueries({ queryKey: ["session"] });
          return;
        }
        // Error ladder: the second failure in a row is worded differently and offers question chips.
        failures.current += 1;
        const step = errorStep(failures.current, asked.message);
        setError({ text: step.text, retry: userText });
        setChips(step.chips);
        return;
      }
      failures.current = 0;
      const { reply } = asked;
      // Untrusted text never chooses an action: the server already refuses that, and so does the browser.
      const checked = reply.intent ? (reply.untrusted ? ({ ok: false } as const) : parseIntent(reply.intent)) : null;
      // Follow-up chips are picked in code from the fixed catalogue (lib/chat/chips.ts), never from the reply.
      const next = followUpChips({ action: checked?.ok ? checked.intent.action : undefined, tools: reply.tools, untrusted: reply.untrusted, research: reply.research }, userText);
      if (checked?.ok) {
        // A card turn: the model's own text is not shown. Code writes the sentence above the card, so
        // only the card (built in code) carries numbers. One card at a time: a new one replaces the old.
        openCard(checked.intent, userText, next);
        return;
      }
      setChips(next);
      if (checked) {
        setMsgs((m) => [...m, msg({ role: "assistant", text: "The assistant suggested an action that is not allowed, so it was dropped.", failed: true, problem: true })]);
        return;
      }
      if (!reply.text && !reply.research) return;
      const failed = reply.kind === "failed";
      setMsgs((m) => [...m, msg({ role: "assistant", text: reply.text, untrusted: reply.untrusted, research: reply.research, ...(failed ? { failed } : {}) })]);
    },
    [msgs, held, me, session.signedIn, p, pending, draftRef, settled, queryClient],
  );

  // The balances are in (or could not be read): the waiting message is answered now.
  const sendRef = useRef(send);
  useEffect(() => {
    sendRef.current = send;
  });
  useEffect(() => {
    if (held === null || p.loading) return;
    const id = setTimeout(() => {
      setHeld(null);
      void sendRef.current(held, true);
    }, 0);
    return () => clearTimeout(id);
  }, [held, p.loading]);
  /** Reads the balances again, then tries the waiting message once more. */
  const [rereading, setRereading] = useState(false);
  async function reread() {
    setRereading(true);
    try {
      await queryClient.refetchQueries({ queryKey: ["readContracts"], type: "active" });
    } finally {
      setRereading(false);
    }
  }
  async function retry(text: string) {
    if (p.failed) await reread();
    // One render later, so the message is read with the fresh balances.
    setTimeout(() => {
      setInput("");
      void sendRef.current(text);
    }, 50);
  }
  function refreshPage() {
    try {
      sessionStorage.setItem(INPUT_KEY, input);
    } catch {
      // storage blocked: the text is still in the box to copy before refreshing
    }
    window.location.reload();
  }

  /** Puts text in the message box (a help example, a starter that still needs a Stackday ID). */
  function insert(text: string) {
    setInput(text);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(text.length, text.length);
    });
  }

  /**
   * "Refresh numbers" / "Check again": the SAME stored intent under a new id, so usePlan reads the
   * chain again and rebuilds through buildPlan (same cap, same allowlist) with a fresh expiry and a new
   * pre-check. No /api/chat request and no model call.
   */
  function refreshCard() {
    if (signingNow.current) return;
    // The pressed button goes away with the old card: keep focus in the panel (not the input, which
    // would open the phone keyboard).
    panelRef.current?.focus();
    const id = nextId.current++;
    setPending((cur) => (cur ? { ...cur, id } : cur));
  }

  /** A chip sends its text; the chip row goes away, so focus stays in the panel. */
  function pickChip(text: string) {
    panelRef.current?.focus();
    void send(text);
  }

  function clear() {
    if (signingNow.current) return;
    // Clearing the conversation keeps the receipts (they are the record of what was signed), in Activity.
    setMsgs(clearChat);
    setPending(null);
    setHeld(null);
    setError(undefined);
    setChips([]);
    setInput("");
    draftRef.current = { wallet: me, draft: null };
    failures.current = 0;
    // An answer still on its way belongs to the conversation that was cleared.
    turn.current += 1;
    asking.current = false;
    setSending(false);
    inputRef.current?.focus();
  }

  const canChat = !!me && session.signedIn;
  const emptyMode: EmptyMode = !me
    ? viewer.readOnly
      ? { kind: "view_only" }
      : { kind: "signed_out" }
    : !session.loading && !session.configured
      ? { kind: "no_database" }
      : !session.signedIn
        ? { kind: "sign_in", busy: session.busy, error: session.error, onSignIn: () => void session.signIn() }
        : { kind: "ready" };
  const tall = !!pending && view === "chat" && canChat;

  /** The card (or its skeleton, or its folded line) under message `m`. */
  function cardAt(m: Msg) {
    if (pending && pending.msgId === m.id && me) {
      if (unread)
        return (
          <div className="rounded-2xl border border-line bg-popover p-3.5" role="alert">
            <p className="text-[13px] font-medium text-ink">{UNREAD}</p>
            <p className="mt-0.5 text-[12.5px] text-muted">The network did not answer, so the card cannot be prepared yet.</p>
            <div className="mt-2 flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => leave()}>
                Cancel
              </Button>
              <Button size="sm" disabled={rereading} onClick={() => void reread()}>
                Retry
              </Button>
            </div>
          </div>
        );
      // Its own live region is off: the countdown is never read out; the card announces its own changes.
      const cardMe = me;
      return (
        <div aria-live="off" className="animate-[var(--animate-pop)]">
          {plan ? (
            <ActionCard
              key={pending.id}
              result={plan}
              check={check}
              me={me}
              onRefresh={refreshCard}
              onBusyChange={onBusyChange}
              onReceipt={(r) => {
                if (!live.current.mounted || live.current.me !== cardMe) {
                  // The wallet changed or the page was left while it ran: the receipt goes to its own wallet.
                  saveHistory(cardMe, withReceipt(loadHistory(cardMe), r));
                  return;
                }
                setMsgs((list) => withReceipt(settleCard(list, m.id, "signed", ""), r));
                setDoneCard(pending.id);
                onBusyChange(false);
                setPending(null);
              }}
              onClose={leave}
            />
          ) : (
            <ActionCardSkeleton />
          )}
        </div>
      );
    }
    const note = cardNote(m);
    if (!note) return null;
    return (
      <p className="flex items-center gap-2 pl-1 text-[11.5px] text-muted">
        <span aria-hidden className="h-px w-4 bg-line" />
        {note}
      </p>
    );
  }

  /** The card is closed by the person: it folds into one line, and typing goes on where it was. */
  function leave() {
    setMsgs((m) => settled(m));
    setPending(null);
  }

  /** "I can't do that here.", then why. */
  const refusalBox = (text: string) => (
    <div className="max-w-[92%] rounded-2xl rounded-bl-md border border-line-soft bg-sunken px-3 py-2 text-[13px] leading-relaxed text-ink" role="note">
      <div className="font-semibold">I can&apos;t do that here.</div>
      <div className="mt-0.5 text-ink-soft">{text}</div>
    </div>
  );
  /** What went wrong, with the button that helps. */
  const errorBox = error && (
    <div className="rounded-xl bg-danger-soft px-3 py-2 text-xs text-danger">
      <p>{error.text}</p>
      {(error.retry || error.refresh || error.signIn) && (
        <div className="mt-2">
          {error.refresh ? (
            <Button size="sm" variant="secondary" onClick={refreshPage}>
              Refresh
            </Button>
          ) : error.signIn ? (
            <Button size="sm" variant="secondary" disabled={session.busy} onClick={() => void session.signIn().then((ok) => ok && setError(undefined))}>
              Sign in
            </Button>
          ) : (
            // What is in the box now, so an edited message is the one tried again.
            <Button size="sm" variant="secondary" disabled={sending || signing || rereading || held !== null} onClick={() => void retry(input.trim() || error.retry!)}>
              Retry
            </Button>
          )}
        </div>
      )}
    </div>
  );
  const busy = sending || signing || held !== null;

  return (
    <>
      {/* Phones: the page behind the sheet is dimmed, and tapping it closes the sheet (not while signing). */}
      <div aria-hidden className="chat-backdrop fixed inset-0 z-50 sm:hidden" onClick={close} />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="chat-title"
        tabIndex={-1}
        onKeyDown={trapTab}
        className={cx(
          "chat-sheet fixed inset-x-0 bottom-0 z-50 flex max-h-[88dvh] flex-col rounded-t-[20px] border border-line bg-surface shadow-[var(--shadow-lg)] outline-none sm:inset-x-auto sm:bottom-6 sm:right-6 sm:h-[640px] sm:max-h-[calc(100dvh-48px)] sm:min-h-0 sm:w-[400px] sm:rounded-[20px]",
          tall ? "min-h-[88dvh]" : "min-h-[45dvh]",
        )}
      >
        {/* Phones: a drag handle; pull it down to close. The Close button does the same for keyboards. */}
        <div
          aria-hidden
          className="flex touch-none select-none justify-center pb-1 pt-2 sm:hidden"
          onPointerDown={onHandleDown}
          onPointerMove={onHandleMove}
          onPointerUp={onHandleUp}
          onPointerCancel={onHandleUp}
        >
          <span className="h-1 w-10 rounded-full bg-line-strong" />
        </div>
        <div className="flex items-center justify-between gap-2 border-b border-line-soft py-1.5 pl-4 pr-2 sm:py-2">
          <div className="min-w-0">
            <h2 id="chat-title" className="text-sm font-semibold text-ink">
              {view === "activity" ? "Activity" : "Assistant"}
            </h2>
            <div className="text-[11.5px] text-warn">Base Sepolia testnet, test tokens</div>
          </div>
          <div className="flex items-center">
            {canChat && (
              <IconButton
                label={view === "chat" ? "Show activity" : "Back to the chat"}
                pressed={view === "activity"}
                onClick={() => setView((v) => (v === "chat" ? "activity" : "chat"))}
              >
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7v5l3 2" />
              </IconButton>
            )}
            {(shown.length > 0 || error || held !== null) && canChat && view === "chat" && (
              <IconButton label="Clear the conversation" onClick={clear} disabled={signing}>
                <path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3" />
              </IconButton>
            )}
            <IconButton label="Close the assistant" onClick={close} disabled={walletBusy}>
              <path d="M6 6l12 12M18 6L6 18" />
            </IconButton>
          </div>
        </div>

        <div ref={listRef} className="min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-4 py-3">
          {canChat && view === "activity" ? (
            <ActivityList receipts={receiptsOf(msgs)} />
          ) : !canChat || (shown.length === 0 && held === null) ? (
            <>
              {errorBox && <div role="alert">{errorBox}</div>}
              <EmptyState mode={emptyMode} disabled={busy || rereading} onPick={pickChip} onInsert={insert} />
            </>
          ) : (
            <>
              {/* The conversation is a log: new messages are announced politely. */}
              <div role="log" aria-live="polite" aria-label="Conversation" className="space-y-3">
                {shown.map((m, i) => (
                  <div key={m.id} className="space-y-2">
                    <div className={m.role === "user" ? "flex justify-end" : "flex"}>
                      {m.receipt ? (
                        <div className="w-full">
                          <ReceiptCard r={m.receipt} />
                        </div>
                      ) : m.info ? (
                        <InfoCard view={m.info} disabled={busy} onPick={pickChip} onInsert={insert} />
                      ) : m.refusal ? (
                        refusalBox(m.refusal)
                      ) : m.problem ? (
                        refusalBox(m.text)
                      ) : m.card && pending?.msgId === m.id && !plan?.ok ? null : (
                        // (A sentence that announces a card is shown only with that card.)
                        <div
                          className={
                            m.role === "user"
                              ? "max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-ink px-3 py-2 text-[13px] text-canvas"
                              : "max-w-[92%] whitespace-pre-wrap break-words rounded-2xl rounded-bl-md bg-sunken px-3 py-2 text-[13px] leading-relaxed text-ink"
                          }
                        >
                          {m.text}
                          {m.research && (
                            <div className="mt-2 rounded-xl border border-line-soft bg-popover px-3 py-2 text-xs text-ink-soft">
                              {m.research.map((r) => (
                                <div key={r.assetId}>
                                  {r.name}: <b className="font-semibold">{r.view}</b> ({r.conviction} conviction)
                                </div>
                              ))}
                              <div className="mt-1 text-muted">Approved Stackday weekly report, week of {m.research[0].weekOf}.</div>
                              <div className="mt-1 text-[11px] leading-snug text-muted">{m.research[0].disclaimer}</div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                    {m.chips && m.chips.length > 0 && i === shown.length - 1 && held === null && (
                      <ChipRow label={m.problem ? "Help" : "Answers"} chips={m.chips} disabled={busy} onPick={pickChip} />
                    )}
                    {cardAt(m)}
                  </div>
                ))}
              </div>
              {held !== null && (
                <div className="space-y-2">
                  <div className="flex justify-end">
                    <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-ink px-3 py-2 text-[13px] text-canvas">{held}</div>
                  </div>
                  <p className="pl-1 text-[12.5px] text-muted" role="status">
                    {LOADING}
                  </p>
                </div>
              )}
              {borrowChip && <ChipRow label="Another option" chips={[borrowChip]} disabled={busy} onPick={pickChip} />}
              <div role="status">
                {sending && <TypingDots />}
                {errorBox}
              </div>
              {!sending && held === null && chips.length > 0 && <ChipRow label="Suggestions" chips={chips} disabled={busy} onPick={pickChip} />}
            </>
          )}
        </div>

        {canChat && view === "chat" && (
          <Composer value={input} onChange={setInput} onSubmit={(t) => void send(t)} busy={busy || rereading} positions={p.positions} inputRef={inputRef} />
        )}
      </div>
    </>
  );
}
