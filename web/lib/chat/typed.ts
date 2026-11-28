import { parseAmount } from "../format.ts";
import type { Amount, Cmd } from "./grammar.ts";
import type { Intent } from "./intent.ts";
import { stated, type Stated } from "./stated.ts";

/**
 * Second check of an action the MODEL proposes (the first is recipientProblem, on the latest message).
 * A latest message such as "yes" contradicts nothing, so it cannot stop a model that makes up an amount,
 * an asset or a schedule. Here every piece of the intent must be one the PERSON typed since the last
 * card. It can only refuse. What the assistant wrote never counts.
 */

type Pieces = { usdc?: string; amount?: string; unit?: string; asset?: string; all?: boolean; every?: string; weeks?: number; risk?: string };

const eq = (a: string, b: string) => parseAmount(a, 18) === parseAmount(b, 18);

function isAmount(a: Amount, p: Pieces): boolean {
  const all = p.all === true || p.usdc === "all" || (p.unit === "percent" && eq(p.amount!, "100"));
  if (a.k === "all") return all;
  if (a.k === "percent") return (p.unit === "percent" && eq(a.v, p.amount!)) || (all && eq(a.v, "100"));
  if (all || p.unit === "percent") return false;
  const cash = p.usdc !== undefined || p.unit === "usdc" || p.asset === "USDC";
  return (a.unit === "bare" || (a.unit === "usd") === cash) && eq(a.v, p.usdc ?? p.amount!);
}

/** Actions another verb than their own can mean. */
const ALSO: Partial<Record<Cmd, readonly string[]>> = { buy: ["recurring_buy"], weekly: ["recurring_buy"], withdraw: ["stop_earning", "unlock"], stop_earning: ["withdraw"], unlock: ["withdraw"] };
const verbFits = (v: NonNullable<Stated["verb"]>, action: string) => v.weak || v.cmd === action || !!ALSO[v.cmd]?.includes(action);

/** Why the intent holds something the person did not type in `messages` (oldest first), or null. */
export function typedProblem(intent: Intent, messages: readonly string[]): string | null {
  const said = messages.map((m) => stated(m.replaceAll("?", " "))); // "NVDA?" names NVDA too
  const p = intent.params as Pieces;
  if (intent.action !== "cancel_plan" && !said.some((s) => !s.unclear && s.amounts.some((a) => isAmount(a, p)))) return "the person did not type that amount";
  if (p.asset && p.asset !== "every_loan" && !said.some((s) => s.assets.includes(p.asset!))) return "the person did not type that asset";
  const verb = said.findLast((s) => s.verb)?.verb;
  if (verb && !verbFits(verb, intent.action)) return "the person last asked for another action";
  if (intent.action === "recurring_buy" && !(said.some((s) => s.every === p.every) && said.some((s) => s.weeks === p.weeks))) return "the person did not type that schedule";
  if (intent.action === "buy" && said.some((s) => s.every)) return "the person asked for a recurring buy";
  // Mid is the default the rules give the model; the others are the person's to choose.
  if (p.risk && p.risk !== "mid" && !messages.some((m) => new RegExp(`\\b${p.risk}\\b`, "i").test(m))) return "the person did not choose that risk";
  return null;
}
