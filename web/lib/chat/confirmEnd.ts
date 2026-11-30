import type { Destination } from "./buildCalls.ts";

/** What the person types on a card that sends to someone else, before Confirm works. */
export type ConfirmEnd = { label: string; wrong: string; length: number; who: string; matches: (typed: string) => boolean };

/**
 * The end of the typed address (6 characters) or of the Stackday ID (4). Null when the card pays the
 * person's own wallet or vault. A card to someone else always has one: when the suffix is missing, or
 * ends neither, nothing that is typed matches and the card cannot be confirmed.
 */
export function confirmEnd(d: Destination): ConfirmEnd | null {
  if (d.kind !== "recipient") return null;
  const want = (d.confirmSuffix ?? "").trim().toLowerCase();
  const ends = (s: string | undefined, n: number) => want.length === n && !!s && s.toLowerCase().endsWith(want);
  const address = ends(d.address, 6);
  const what = address ? "address" : "Stackday ID";
  const length = address ? 6 : 4;
  const ok = address || ends(d.id, 4);
  const name = d.name ? `@${d.name.replace(/^@/, "")}` : "";
  return {
    label: `Type the last ${length} characters of the ${what} to confirm`,
    wrong: `That does not match the end of the ${what}.`,
    length,
    who: [name, d.id].filter(Boolean).join(", "),
    matches: (typed) => ok && typed.trim().toLowerCase() === want,
  };
}
