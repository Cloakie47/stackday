import { commandChip, type Chip } from "./chips.ts";
import { interpret } from "./commands.ts";
import { tokenize } from "./grammar.ts";
import { cleanText } from "./recipient.ts";
import { EXAMPLE_LINES } from "./tools.ts";

/**
 * The line to type for a message that looks like an order the app could not read. It is shown next to
 * the assistant's answer, so such a message never ends with nothing to do. The words here only choose a
 * line from the fixed list (EXAMPLE_LINES, placeholders only): they never make a card, and the chip only
 * starts the app's own questions.
 */

const START = /^(?:(?:please|pls|hey|hi|hello|ok|okay|so|now|just|then|and|can you|could you|will you|would you|i want to|i wanna|i need to|i would like to|i'd like to|i like to|let's|lets|let me|go ahead and|help me)[\s,!.]+)/;
const QUESTION = /^(?:how|what|whats|what's|why|when|where|who|which|should|shall|is|are|am|was|do|does|did|will|would|can|could|has|have|if|explain|tell me)\b/;
const HOW_TO = /^how (?:do|can|could|would) i\b|^how to\b/;
const NOT = /\b(?:don't|dont|do not|never|not|won't|didn't|cannot|can't)\b/;

/** Ways people write each action, the most particular first. */
const WORDS: [command: string, words: RegExp][] = [
  ["/cancel-plan", /\b(?:stop|cancel|end) (?:my |the )?(?:\S+ ){0,3}(?:plan|recurring buy|weekly buy)\b|\bcancel-plan\b/],
  ["/stop-earning", /\b(?:stop(?:-| )earning|stop lending|unlend)\b/],
  ["/repay", /\b(?:repay|pay back|pay off|pay down)\b/],
  ["/borrow", /\b(?:borrow|(?:get|take|give) (?:me )?(?:out )?a loan)\b/],
  ["/withdraw", /\b(?:withdraw|(?:take|pull|move|get) (?:\S+ ){0,4}?(?:out|from (?:my |the )?vault)|cash out)\b/],
  ["/unlock", /\bunlock\b/],
  ["/lock", /\block\b/],
  ["/weekly", /\b(?:buy|invest|purchase)\b.*\b(?:weekly|monthly|daily|(?:every|each) \S+)|\b(?:weekly|recurring) buy\b|\bweekly\b/],
  ["/gift", /\b(?:gift|present)\b/],
  ["/sell", /\b(?:sell|dump|liquidate)\b/],
  ["/buy", /\b(?:buy|purchase|invest|acquire|(?:put|move) (?:\S+ ){0,4}?in(?:to)?)\b/],
  ["/send", /\b(?:send|transfer|pay|wire|give|move)\b/],
  ["/earn", /\b(?:lend|earn|stake)\b/],
];

export type Example = { line: string; text: string; chips: Chip[] };

export function exampleFor(text: string): Example | null {
  let s = cleanText(text).toLowerCase().replace(/\s+/g, " ");
  // Never cut and then read.
  if (s.length > 300) return null;
  for (let i = 0; i < 4; i++) s = s.replace(START, "");
  if (!s || NOT.test(s)) return null;
  const howTo = HOW_TO.test(s);
  if (QUESTION.test(s) && !howTo) return null;
  if (howTo) s = s.replace(/^how (?:\S+ i|to)\s*/, "");
  // Its first words are the action, or it names an amount, an asset or a person somewhere.
  const hit = WORDS.find(([, w]) => s.search(w) === 0) ?? (!howTo && tokenize("send", s).some((t) => t.amount || t.asset || t.to) ? WORDS.find(([, w]) => w.test(s)) : undefined);
  const line = hit && EXAMPLE_LINES.find((l) => l.split(" ")[0] === hit[0]);
  if (!line) return null;
  const chip = commandChip(hit[0], hit[0], "question");
  const opens = interpret(chip.text, null, { held: [] }).result?.kind;
  return { line, text: `To do that, type one line like this: ${line}`, chips: opens === "ask" || opens === "info" ? [chip] : [] };
}
