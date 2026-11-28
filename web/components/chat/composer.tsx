"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { AssetIcon, cx } from "@/components/ui";
import type { PositionLike } from "@/lib/chat/commands";
import { bare, enterDoes, inserted, pickDoes, popupAt, realMove, type Point } from "./menu";

/**
 * The chat message box with two autocomplete popups, both opening above the box:
 * - `/` as the first character (spaces before it do not matter) lists the commands.
 * - `$` at the start or after a space lists assets (at most four), filtered by the command typed.
 * Up/Down move, Enter or Tab pick, Esc closes. A command that takes nothing after it runs when it is
 * picked; everything else only goes into the box. The highlight moves with the arrow keys or when the
 * pointer really moves, never because a list appeared under it. With no popup open, Enter sends and
 * Shift+Enter adds a new line. The rules are in menu.ts.
 */

export function Composer({
  value,
  onChange,
  onSubmit,
  busy,
  positions,
  inputRef,
}: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: (text: string) => void;
  /** Sending or signing: typing still works, sending waits. */
  busy?: boolean;
  /** The person's positions, for the asset suggestions (held amounts, held-only filter). */
  positions: PositionLike[];
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const listId = useId();
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  // Esc closes the popup for the token it was open on; a new token opens it again.
  const [dismissed, setDismissed] = useState<string | null>(null);
  // The person chose a row themselves (arrows or a real pointer move), so Enter means that row.
  const [moved, setMoved] = useState(false);
  const lastPoint = useRef<Point | null>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const nextCaret = useRef<number | null>(null);

  const found = popupAt(value, Math.min(caret, value.length), positions);
  const key = found ? `${found.kind}:${found.start}` : null;
  const popup = found && key !== dismissed ? found : null;
  const count = popup?.items.length ?? 0;
  const current = popup ? Math.min(active, count - 1) : -1;
  const optionId = (i: number) => `${listId}-opt-${i}`;

  // After a pick, put the caret right after the inserted text.
  useLayoutEffect(() => {
    const at = nextCaret.current;
    const el = inputRef.current;
    if (at === null || !el) return;
    nextCaret.current = null;
    el.setSelectionRange(at, at);
  }, [value, inputRef]);

  function sync(el: HTMLTextAreaElement) {
    setCaret(el.selectionStart ?? el.value.length);
  }

  // A row reached with the arrows is scrolled into view.
  useEffect(() => {
    if (moved) listRef.current?.children[current]?.scrollIntoView({ block: "nearest" });
  }, [current, moved]);

  function reset() {
    setActive(0);
    setMoved(false);
    lastPoint.current = null;
  }

  function submit(text: string) {
    if (busy) return;
    reset();
    onSubmit(text);
  }

  function insertRow(i: number) {
    if (!popup) return;
    const next = inserted(value, popup, i);
    nextCaret.current = next.caret;
    setCaret(next.caret);
    reset();
    onChange(next.value);
  }

  /** Enter, a click or a tap on a row. */
  function choose(i: number) {
    if (!popup) return;
    if (popup.kind === "command" && pickDoes(value, popup, i) === "run" && !busy) submit(`/${bare(popup.items[i].name)}`);
    else insertRow(i);
  }

  /** A row reacts to a real pointer move and to a click or tap (so a finger can scroll the list). */
  const rowProps = (i: number) => ({
    id: optionId(i),
    role: "option",
    "aria-selected": i === current,
    onMouseDown: (e: { preventDefault: () => void }) => e.preventDefault(), // the message box keeps the focus
    onClick: () => choose(i),
    onPointerMove: (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      const point = { at: key ?? "", x: e.clientX, y: e.clientY };
      const real = realMove(lastPoint.current, point);
      lastPoint.current = point;
      if (real && i !== active) {
        setActive(i);
        setMoved(true);
      }
    },
  });

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    // An input method (Japanese, Chinese, Korean...) uses Enter and the arrows while composing.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (popup) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setActive((current + step + count) % count);
        setMoved(true);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        if (e.shiftKey) return;
        e.preventDefault();
        const does = e.key === "Tab" ? "pick" : enterDoes(value, popup, current, moved);
        if (does === "send") submit(value);
        else if (does === "run") choose(current);
        else insertRow(current);
        return;
      }
      if (e.key === "Escape") {
        // Close the popup only, not the whole panel.
        e.preventDefault();
        e.stopPropagation();
        setDismissed(key);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submit(value);
    }
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit(value);
      }}
      className="relative flex items-end gap-2 border-t border-line-soft px-3 py-3 pb-[max(12px,env(safe-area-inset-bottom))]"
    >
      <div role="status" aria-live="polite" className="sr-only">
        {popup ? `${count} ${count === 1 ? "suggestion" : "suggestions"}` : ""}
      </div>
      {popup && (
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label={popup.kind === "command" ? "Commands" : "Assets"}
          className="absolute inset-x-3 bottom-full z-10 mb-2 max-h-72 animate-[var(--animate-pop)] touch-pan-y overflow-y-auto overscroll-contain rounded-2xl border border-line bg-popover p-1 shadow-[var(--shadow-lg)]"
        >
          {popup.kind === "command"
            ? popup.items.map((c, i) => (
                <li
                  key={c.name}
                  {...rowProps(i)}
                  className={cx("flex min-h-11 cursor-pointer flex-col justify-center rounded-xl px-2.5 py-1.5 sm:min-h-10", i === current && "bg-hover")}
                >
                  <span className="flex items-baseline gap-2">
                    <span className="font-mono text-[13px] font-semibold text-ink">/{bare(c.name)}</span>
                    <span className="min-w-0 truncate text-[12.5px] text-ink-soft">{c.description}</span>
                  </span>
                  <span className="truncate font-mono text-[11px] text-muted">{c.usage}</span>
                </li>
              ))
            : popup.items.map((s, i) => (
                <li
                  key={s.symbol}
                  {...rowProps(i)}
                  className={cx("flex min-h-11 cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-1.5 sm:min-h-10", i === current && "bg-hover")}
                >
                  <AssetIcon icon={s.icon} size={24} />
                  <span className="font-mono text-[13px] font-semibold text-ink">${s.ticker}</span>
                  <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink-soft">{s.name}</span>
                  <span className="shrink-0 text-[11.5px] tabular-nums text-muted">{s.held ?? (s.borrowable || s.symbol === "USDC" ? "" : "Invest only")}</span>
                </li>
              ))}
        </ul>
      )}
      <label htmlFor="chat-input" className="sr-only">
        Message the assistant
      </label>
      <textarea
        id="chat-input"
        ref={inputRef}
        rows={1}
        value={value}
        maxLength={2000}
        role="combobox"
        aria-expanded={!!popup}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={popup && current >= 0 ? optionId(current) : undefined}
        autoComplete="off"
        spellCheck={value.trimStart().startsWith("/") ? false : undefined}
        onChange={(e) => {
          onChange(e.target.value);
          sync(e.target);
          // The list may change under a resting mouse: where the mouse rests is measured again.
          reset();
          setDismissed(null);
        }}
        onSelect={(e) => sync(e.currentTarget)}
        onKeyDown={onKeyDown}
        onBlur={() => setDismissed(key)}
        onFocus={(e) => {
          sync(e.currentTarget);
          setDismissed(null);
        }}
        placeholder="Ask, or type / for commands"
        className="max-h-32 min-h-11 flex-1 resize-none rounded-xl border border-line bg-popover px-3 py-2.5 text-base text-ink placeholder:text-muted focus:border-[var(--focus)] focus:outline-none sm:min-h-10 sm:py-2 sm:text-sm"
      />
      <button
        type="submit"
        disabled={busy || !value.trim()}
        aria-label="Send"
        className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-brand text-white transition-colors hover:bg-brand-strong disabled:bg-sunken disabled:text-muted sm:h-10 sm:w-10"
      >
        <svg aria-hidden width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round">
          <path d="M12 19V5M6 11l6-6 6 6" />
        </svg>
      </button>
    </form>
  );
}
