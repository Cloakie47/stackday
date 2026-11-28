import { getAddress, isAddress } from "viem";
import type { Address } from "../contracts.ts";
import { verbOf } from "./grammar.ts";
import type { Intent } from "./intent.ts";
import { statedProblem } from "./stated.ts";

/**
 * Who a gift or a send goes to (docs/features/CHAT-AND-GIFTS.md, 1.3). Pure helpers shared by the
 * server (agent.ts: was the recipient typed by the person in this message?) and the browser
 * (usePlan.ts: resolve it to exactly one wallet).
 *
 * - An ID or username must appear in the person's own latest message, as a whole word. The model may
 *   only repeat it, never invent or pick one from research or tool text.
 * - A raw address is never written by the model. The browser takes the one 0x address in the person's
 *   own typed text, and refuses none, several, their own wallet or vault, or a bad checksum.
 */

export type PersonLike = { uid: string | null; username: string | null };
export type PersonWithWallet = PersonLike & { wallet: string };

/** "@name" for the one exact match that has a username, else null (the card then shows the ID alone). */
export function recipientName(asked: string, people: readonly PersonLike[]): string | null {
  const byId = /^SD-/.test(asked);
  const matches = people.filter((p) => (byId ? p.uid === asked : p.username === asked));
  if (matches.length !== 1 || !matches[0].username) return null;
  return `@${matches[0].username}`;
}

// ---- The person's own words -----------------------------------------------------------------------

/**
 * Harmless typing differences made plain: curly quotes, special spaces, zero-width characters and emoji
 * at the edge of a word, a full-width slash at the start. Anything else outside plain ASCII is kept, so
 * the callers refuse it (a look-alike letter never becomes a real one).
 */
export function cleanText(text: string): string {
  return text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/\u2026/g, "...")
    .replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000\t\r]/g, " ")
    .replace(/(^|[\s.,!])(?:[\u200b-\u200d\u2060\ufeff\ufe0f]|\p{Emoji_Presentation}|\p{Emoji_Modifier}|[\u2764\u263a])+/gu, "$1")
    .replace(/(?:[\u200b-\u200d\u2060\ufeff\ufe0f]|\p{Emoji_Presentation}|\p{Emoji_Modifier}|[\u2764\u263a])+(?=$|[\s.,!])/gu, "")
    .replace(/^\s*\uff0f/, "/")
    .trim();
}

const LEAD = /^(?:(?:please|pls|plz|kindly|hey|hi|hello|yo|ok|okay|alright|sure|yes|yeah|now|so|just|quickly|stackday|go ahead and|(?:can|could|will|would) (?:you|u)|i want you to|i(?:'d| would) like you to|i want to|(?:i )?wanna|i need to|i(?:'d| would) like to|i(?:'d| would) love to|let's|lets|let me|help me(?: to)?)(?:[\s,.!]+|$))+/i;
/** A message without its opening courtesies ("hey, can you please ..."). */
export const stripLead = (s: string) => s.replace(LEAD, "");
const TAIL = /[\s,.!]*(?:\b(?:please|pls|plz|thanks|thank you|thx|cheers|right now|now|today|asap)[\s.!]*)+$/i;
/** A message without its closing courtesies and full stop. */
export const stripTail = (s: string) => s.replace(/[\s.!,;]+$/, "").replace(TAIL, "").replace(/[\s.!,;]+$/, "");

const NOT_ORDER =
  /\b(?:don't|dont|doesn't|didn't|won't|wouldn't|can't|cannot|not|never|no|none|nothing|nobody|anyone|anything|anybody|except|unless|until|if|when|whenever|while|once|before|after|because|since|tomorrow|yesterday|later|tonight|next|should|would|could|might|maybe|perhaps|may|what|why|how|who|whom|whose|which|where|whether|or|then|but|and|rather|avoid|refuse|refrain|said|says|say|told|wants|wanted|want|was|were|used to|already|going to|thinking|think|sent|bought|sold|paid|gave|repaid|supposed|pretend|imagine|suppose|example|article|summary)\b/i;

/**
 * True when nothing in a message speaks against reading it as one plain order or answer: not a question, a negation, a condition, a quote,
 * a report of something, several sentences, or pasted text. It only ever rules things out.
 */
export function plainWords(text: string): boolean {
  const s = cleanText(text);
  if (!s || s.length > 300 || /[?"`]|(^|\s)'|(^|\n)\s*>|[^\x20-\x7e\n]/.test(s)) return false;
  // Names and addresses are not words of the sentence ("@no_one"). "to:" is not a sentence break.
  const body = stripTail(stripLead(s)).replace(/(^|\s)@\w+/g, "$1x").replace(/0x[0-9a-f]+|sd-\w+/gi, "x").replace(/\bto:\s/gi, "to ");
  if (/^(?:is|are|was|were|do|does|did|can|could|may|will|has|have|had|am)\b/i.test(body)) return false;
  return !NOT_ORDER.test(body) && !/[.!:;]\s+\S/.test(body);
}

/**
 * True when a message is one plain order: plain words (above) that start with an action verb and say
 * something after it. A recipient, an amount or an asset on its own is an answer, not an order.
 */
export function orderLike(text: string): boolean {
  if (!plainWords(text)) return false;
  const v = verbOf(stripTail(stripLead(cleanText(text))).replace(/^\/\s*/, ""));
  return !!v && !!v.rest && !["balance", "positions", "help"].includes(v.cmd);
}

/** One word without the punctuation around it. */
export const bareWord = (w: string) => w.replace(/^[[(<{`*,]+|[\])>}`*,.!:;]+$/g, "");

/**
 * The recipients a text names, in the only three forms there are: a whole 0x address (lower case here),
 * a Stackday ID (upper case) or an @name (lower case, without the @). Distinct ones only. A bare word is
 * never a recipient, and neither is an address inside a link.
 */
export function explicitRecipients(text: string): { address: string[]; id: string[] } {
  const address = new Set<string>();
  const id = new Set<string>();
  for (const raw of cleanText(text).split(/\s+/)) {
    const w = bareWord(raw.replace(/^to:(?=.)/i, ""));
    if (/^0x[0-9a-f]{40}$/i.test(w)) address.add(w.toLowerCase());
    else if (/^sd-[2-9a-hj-np-z]{8}$/i.test(w)) id.add(w.toUpperCase());
    else if (/^@[a-z0-9_]{3,20}$/i.test(w)) id.add(w.slice(1).toLowerCase());
  }
  return { address: [...address], id: [...id] };
}

/** True when `id` (a Stackday ID or username, as the schema allows) was typed as "SD-7KQ2M9XA" or "@maria". A bare word never counts. */
export function recipientInText(id: string, text: string): boolean {
  return !!id && explicitRecipients(text).id.includes(/^sd-/i.test(id) ? id.toUpperCase() : id.toLowerCase());
}

/** Every 0x address in a text, whole (not part of a longer hex run). */
const ADDRESS_IN_TEXT = /(?<![0-9A-Za-z])0x[0-9a-fA-F]{40}(?![0-9A-Za-z])/g;
export const addressesIn = (text: string): string[] => text.match(ADDRESS_IN_TEXT) ?? [];
/** The server's check for a typed_address send: the latest message has at least one address. */
export const hasTypedAddress = (text: string) => addressesIn(text).length > 0;

/** Sends and gifts happen once, now: a message about a schedule or a date is not an order for one. */
const SCHEDULED = /\b(?:every|each|weekly|monthly|daily|yearly|on (?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/i;

/**
 * Why an intent the MODEL proposed must be refused, given the person's latest message; null when it may
 * become a card. Every action: it must not contradict what the message states (stated.ts).
 * A gift or send must also name the one recipient the person typed, in that form, in
 * their latest message, and that message must itself be the order: a fitting verb, the amount, the asset.
 */
export function recipientProblem(intent: Intent, latest: string): string | null {
  if (intent.action !== "gift" && intent.action !== "send") return statedProblem(intent, latest);
  const typed = explicitRecipients(latest);
  const all = new Set([...typed.address, ...typed.id, ...addressesIn(latest).map((a) => a.toLowerCase())]);
  const id = intent.action === "gift" ? intent.params.recipient_id : intent.params.to.kind === "id" ? intent.params.to.id : null;
  if (id !== null && !recipientInText(id, latest)) return `${intent.action} recipient not in the latest user message`;
  if (id === null && typed.address.length !== 1) return "typed_address send without exactly one address in the latest user message";
  if (all.size !== 1) return "more than one recipient in the latest user message";
  if (!orderLike(latest) || SCHEDULED.test(latest)) return "the latest user message is not a plain order";
  return statedProblem(intent, latest);
}

export type Resolved = { ok: true; address: Address } | { ok: false; reason: string };

/**
 * The one address the person typed in their own message. Refused: none, two different ones, a
 * mixed-case address whose checksum is wrong, the zero address, or the person's own wallet or vault.
 */
export function typedAddress(text: string | undefined, own: readonly (string | undefined)[]): Resolved {
  if (!text) return { ok: false, reason: "I can only send to an address you type yourself in your message. Type it again with the amount." };
  const found = addressesIn(text);
  const distinct = [...new Set(found.map((a) => a.toLowerCase()))];
  if (distinct.length === 0) return { ok: false, reason: "I could not find a full 0x address in your message. Type the whole address (42 characters)." };
  if (distinct.length > 1) return { ok: false, reason: "Your message has more than one address. Send again with just the one you mean." };
  for (const a of found) {
    const body = a.slice(2);
    const mixed = body !== body.toLowerCase() && body !== body.toUpperCase();
    if (mixed && !isAddress(a, { strict: true })) return { ok: false, reason: "That address has a typo (its capital letters do not match its checksum). Copy it again." };
  }
  const address = getAddress(distinct[0]);
  if (/^0x0{40}$/i.test(address)) return { ok: false, reason: "That is the zero address. Nothing can be sent there." };
  if (own.some((o) => o && o.toLowerCase() === address.toLowerCase())) return { ok: false, reason: "That is your own wallet or vault. Sends go to someone else." };
  return { ok: true, address };
}

export type Picked = { ok: true; person: PersonWithWallet & { wallet: Address } } | { ok: false; reason: string };

/**
 * The /api/people lookup (a prefix search) to exactly one person: the one whose ID or username is
 * exactly what was asked. None, two, or the person themselves is refused.
 */
export function pickRecipient(asked: string, people: readonly PersonWithWallet[], me: string): Picked {
  const byId = /^SD-/i.test(asked);
  const want = byId ? asked.toUpperCase() : asked.replace(/^@/, "").toLowerCase();
  const matches = people.filter((p) => (byId ? p.uid === want : p.username === want));
  const label = byId ? want : `@${want}`;
  if (matches.length === 0) return { ok: false, reason: `Nobody on Stackday has the ${byId ? "ID" : "username"} ${label}. Check it and ask again.` };
  if (matches.length > 1) return { ok: false, reason: `More than one person matches ${label}. Use their Stackday ID instead.` };
  const p = matches[0];
  if (!isAddress(p.wallet, { strict: false })) return { ok: false, reason: `Could not read the wallet for ${label}.` };
  if (p.wallet.toLowerCase() === me.toLowerCase()) return { ok: false, reason: "That is you. Sends and gifts go to someone else." };
  return { ok: true, person: { ...p, wallet: getAddress(p.wallet) } };
}

/** The last 6 hex characters of an address: what the person types before a raw-address send. */
export const confirmSuffixOf = (address: string) => address.slice(-6);
