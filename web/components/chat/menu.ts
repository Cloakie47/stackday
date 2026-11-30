/** The message box's two menus, without React: which one is open, and what a key or a pick does. */
import { assetFilterFor, COMMANDS, suggestAssets, type AssetSuggestion, type CommandMeta, type PositionLike } from "../../lib/chat/commands.ts";

export type Popup =
  | { kind: "command"; start: number; end: number; query: string; items: CommandMeta[] }
  | { kind: "asset"; start: number; end: number; query: string; items: AssetSuggestion[] };

export const bare = (name: string) => name.replace(/^\//, "").toLowerCase();

/** The popup for the text before the caret, or null. */
export function popupAt(value: string, caret: number, positions: PositionLike[]): Popup | null {
  const before = value.slice(0, caret);
  // Commands: only while the caret is still inside the first word, which starts with "/".
  const c = /^(\s*)\/(\S*)$/.exec(before);
  if (c) {
    const query = c[2].toLowerCase();
    const items = COMMANDS.filter((x) => bare(x.name).startsWith(query) || x.aliases.some((a) => bare(a).startsWith(query)));
    return items.length ? { kind: "command", start: c[1].length, end: caret, query, items } : null;
  }
  // Assets: a "$" token at the start or after whitespace, letters only ("$5" is an amount).
  const m = /(^|\s)\$([A-Za-z][A-Za-z0-9.]*)?$/.exec(before);
  if (!m) return null;
  const query = m[2] ?? "";
  const items = suggestAssets(query, { positions, filter: assetFilterFor(value) }).slice(0, 4);
  return items.length ? { kind: "asset", start: caret - query.length - 1, end: caret, query: query.toLowerCase(), items } : null;
}

/** The command takes nothing after its name, so it is complete as soon as it is picked. */
export const runsAlone = (c: CommandMeta) => c.usage.trim().toLowerCase() === c.name.toLowerCase();

/** The text after picking row `i`, and where the caret goes. */
export function inserted(value: string, popup: Popup, i: number): { value: string; caret: number } {
  const token = popup.kind === "command" ? `/${bare(popup.items[i].name)} ` : `$${popup.items[i].ticker} `;
  // Swallow the rest of the word being replaced and one space after it, so nothing doubles up.
  const rest = value.slice(popup.end).replace(/^\S*\s?/, "");
  return { value: (value.slice(0, popup.start) + token + rest).slice(0, 2000), caret: popup.start + token.length };
}

/**
 * What Enter does with the menu open:
 * - "send": the word is already complete, and the person did not move to another row. Sends as typed.
 * - "run": the highlighted command takes nothing more, and nothing else is in the box. Runs it.
 * - "pick": puts the highlighted row in the box.
 */
export function enterDoes(value: string, popup: Popup, row: number, moved: boolean): "send" | "run" | "pick" {
  if (!moved) {
    const complete =
      popup.kind === "command"
        ? popup.items.some((c) => bare(c.name) === popup.query || c.aliases.some((a) => bare(a) === popup.query))
        : popup.items.some((s) => s.ticker.toLowerCase() === popup.query || s.symbol.toLowerCase() === popup.query);
    if (complete) return "send";
  }
  return pickDoes(value, popup, row);
}

/** What choosing a row does, by mouse, touch or Enter. */
export function pickDoes(value: string, popup: Popup, row: number): "run" | "pick" {
  if (popup.kind === "asset" || !runsAlone(popup.items[row])) return "pick";
  const rest = value.slice(popup.end).replace(/^\S*/, "").trim();
  return rest === "" ? "run" : "pick";
}

export type Point = { at: string; x: number; y: number };
/**
 * Whether a pointer event is a real move over the menu. A list that opens or changes under a resting
 * mouse also sends events, with the place the mouse was already at: those never change the highlight.
 * `at` names the open menu, so the first event after it opens only records where the mouse rests.
 */
export function realMove(last: Point | null, now: Point): boolean {
  return !!last && last.at === now.at && (last.x !== now.x || last.y !== now.y);
}
