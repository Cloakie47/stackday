/**
 * Takes wallets and people out of text before it reaches the model. Matching runs on a folded copy
 * (escapes decoded, full-width, styled and look-alike letters made plain, marks and invisible characters
 * dropped, lower case) whose every character knows which part of the original it came from. Only the
 * matched parts of the original are replaced, so ordinary text is not changed. It prefers to hide too
 * much: the assistant needs none of it. A name typed as a plain word ("to maria") cannot be told from
 * any other word, and stays.
 */

export const HIDDEN_ADDRESS = "(address hidden by the app)";
export const HIDDEN_HEX = "(hex hidden by the app)";
export const HIDDEN_PERSON = "(person hidden by the app)";

/** Characters that draw nothing: they could split an address or a tag so that the checks below miss it. */
const INVISIBLE = /\p{Cf}|[͏ᅟᅠ⠀ㅤ︀-️ﾠ]/gu;
/** Invisible characters removed, full-width letters, digits and signs made plain. Nothing else changes. */
const plain = (s: string) => s.replace(INVISIBLE, "").replace(/[！-～]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));

/** Cyrillic and Greek letters (and the multiplication sign) that look like a Latin one, position by position. */
const FROM = "авсеорхуѕіјԁһмтнкαβεικορτνχ×";
const TO = "abceopxysijdhmthkabeikoptvxx";
const LOOKS = new Map([...FROM].map((c, i) => [c, TO[i]]));

/** What is matched on: unit i of `s` came from the original's [from[i], to[i]). */
type Folded = { s: string; from: number[]; to: number[] };

const ESCAPE = /(?:%[0-9a-f]{2})+|&#x[0-9a-f]{1,6};?|&#\d{1,7};?|&(?:commat|lsqb|lbrack|lt);|\\u[0-9a-f]{4}|\\u\{[0-9a-f]{1,6}\}|\\x[0-9a-f]{2}/gi;
const NAMED: Record<string, string> = { "&commat;": "@", "&lsqb;": "[", "&lbrack;": "[", "&lt;": "<" };

function unescaped(e: string): string {
  if (e[0] === "%") return new TextDecoder().decode(Uint8Array.from(e.slice(1).split("%"), (h) => parseInt(h, 16)));
  const named = NAMED[e.toLowerCase()];
  if (named) return named;
  const [hex] = e.match(/^(?:&#x|\\u|\\x)/i) ? (e.replace(/^(?:&#x|\\u|\\x)/i, "").match(/[0-9a-f]+/i) ?? ["0"]) : [""];
  const code = hex ? parseInt(hex, 16) : Number(e.match(/\d+/)![0]);
  return code <= 0x10ffff ? String.fromCodePoint(code) : "";
}

function decode(f: Folded): Folded {
  const out: Folded = { s: "", from: [], to: [] };
  let at = 0;
  const copy = (end: number) => {
    out.s += f.s.slice(at, end);
    for (; at < end; at++) {
      out.from.push(f.from[at]);
      out.to.push(f.to[at]);
    }
  };
  for (const m of f.s.matchAll(ESCAPE)) {
    copy(m.index);
    const end = m.index + m[0].length;
    const text = unescaped(m[0]);
    // One byte, one character: each keeps its own place, so only the matching ones are replaced.
    const single = m[0][0] === "%" && text.length * 3 === m[0].length;
    for (let i = 0; i < text.length; i++) {
      out.from.push(f.from[single ? m.index + i * 3 : m.index]);
      out.to.push(f.to[single ? m.index + i * 3 + 2 : end - 1]);
    }
    out.s += text;
    at = end;
  }
  copy(f.s.length);
  return out;
}

function fold(text: string): Folded {
  const own = Array.from({ length: text.length }, (_, i) => i);
  let f: Folded = { s: text, from: own, to: own.map((i) => i + 1) };
  // Escaped escapes too, a few levels deep.
  for (let n = 0; n < 4; n++) {
    const next = decode(f);
    if (next.s === f.s) break;
    f = next;
  }
  const out: Folded = { s: "", from: [], to: [] };
  let at = 0;
  for (const c of f.s) {
    const [from, to] = [f.from[at], f.to[at + c.length - 1]];
    at += c.length;
    const drawn = c.normalize("NFKD").replace(INVISIBLE, "").replace(/\p{M}/gu, "").toLowerCase();
    // A dropped mark belongs to the letter before it.
    if (!drawn && out.to.length) out.to[out.to.length - 1] = Math.max(out.to[out.to.length - 1], to);
    for (const d of drawn) {
      const l = LOOKS.get(d) ?? d;
      out.s += l;
      for (let i = 0; i < l.length; i++) {
        out.from.push(from);
        out.to.push(to);
      }
    }
  }
  return out;
}

/** Where in the folded text to replace, and with what. */
type Hit = [start: number, end: number, label: string];
type Rule = (s: string) => Hit[];

const rule = (re: RegExp, label: string | ((m: RegExpExecArray) => string | null)): Rule => (s) =>
  [...s.matchAll(re)].flatMap((m): Hit[] => {
    const l = typeof label === "string" ? label : label(m);
    return l === null ? [] : [[m.index, m.index + m[0].length, l]];
  });

/** A letter no rule matches: it stands where an earlier rule already hit. */
const TAKEN = "ʔ";

function apply(text: string, rules: readonly Rule[]): string {
  const t = plain(text);
  const f = fold(t);
  const ranges: Hit[] = [];
  let s = f.s;
  for (const r of rules)
    for (const [a, b, label] of r(s)) {
      ranges.push([f.from[a], Math.max(...f.to.slice(a, b)), label]);
      s = s.slice(0, a) + TAKEN.repeat(b - a) + s.slice(b);
    }
  if (!ranges.length) return t;
  ranges.sort((x, y) => x[0] - y[0] || y[1] - x[1]);
  let out = "";
  let at = 0;
  for (const [a, b, label] of ranges) {
    if (a >= at) out += t.slice(at, a) + label;
    at = Math.max(at, b);
  }
  return out + t.slice(at);
}

/** Anything between two letters or digits: spaces, dashes, dots, emoji. */
const SEP = "[^\\p{L}\\p{N}]";
const END = "(?![\\p{L}\\p{N}])";
const re = (src: string) => new RegExp(src, "gu");
const digitAndLetter = (x: string) => /[a-z]/.test(x) && /\d/.test(x);

/** 32 or more hex digits with separators between, cut back to whole words, with letters and digits. */
const loose: Rule = (s) =>
  [...s.matchAll(re(`[0-9a-f](?:${SEP}{0,3}[0-9a-f]){31,}`))].flatMap((m): Hit[] => {
    let end = m.index + m[0].length;
    if (/^[\p{L}\p{N}]/u.test(s.slice(end, end + 2))) while (end > m.index && /[0-9a-f]/.test(s[end - 1])) end--;
    const hex = s.slice(m.index, end).replace(/[^0-9a-f]/g, "");
    return hex.length >= 32 && /\d/.test(hex) && hex.replace(/\d/g, "").length >= 4 ? [[m.index, end, HIDDEN_ADDRESS]] : [];
  });

const ADDRESS_RULES: Rule[] = [
  rule(/[0o]x[0-9a-f]{40,}/g, (m) => (m[0].length === 42 ? HIDDEN_ADDRESS : HIDDEN_HEX)),
  rule(re(`[0o]${SEP}{0,8}x${SEP}{0,8}[0-9a-f](?:${SEP}{0,8}[0-9a-f]){39}`), HIDDEN_ADDRESS),
  rule(re(`0x[0-9a-f]{16,39}(?!${SEP}{1,8}[0-9a-f]{4})${END}`), HIDDEN_HEX),
  rule(re(`[0o]${SEP}{0,8}x(?:${SEP}{0,8}[0-9a-f]){16,39}${END}`), HIDDEN_HEX),
  rule(/0x[0-9a-f]{4,}(?:[.*_-]{2,}[0-9a-f]{3,})?/g, HIDDEN_HEX),
  rule(/[0-9a-f]{16,}/g, (m) => (m[0].length >= 40 ? HIDDEN_ADDRESS : digitAndLetter(m[0]) ? HIDDEN_HEX : null)),
  loose,
];

/** Words that follow "user" or "username" without naming anyone. */
const NOT_NAMES = new Set("interface rule rules name names account accounts guide experience data agreement and for the with can who are was not has have any that this there what which how one only also does please id".split(" "));
const namedUser: Rule = (s) =>
  [...s.matchAll(/(?<![a-z])(user(?:name)?|handle)(\s{1,3}(?:is|called|named)\s{1,3}|\s{0,3}[:=]\s{0,3}|\s{1,3})([a-z0-9_]{3,20})(?![a-z0-9_])/g)].flatMap((m): Hit[] => {
    const end = m.index + m[0].length;
    // "handle liquidations" and "a user borrow" are plain English: with only a space between, it must look like a name.
    const plainWords = m[1] !== "username" && /^\s+$/.test(m[2]) && !/[\d_]/.test(m[3]);
    return NOT_NAMES.has(m[3]) || plainWords ? [] : [[end - m[3].length, end, HIDDEN_PERSON]];
  });

const PERSON_RULES: Rule[] = [
  // Stackday IDs: together, after a separator inside a word, grouped, letter by letter, a bare one.
  rule(re(`(?<![a-z0-9])sd${SEP}{0,8}[a-z0-9]{8,}`), HIDDEN_PERSON),
  rule(re(`(?<!u)sd${SEP}{1,8}[a-z0-9]{8,}`), HIDDEN_PERSON),
  rule(re(`(?<![a-z0-9])sd${SEP}{0,8}[a-z0-9](?:${SEP}{0,3}[a-z0-9]){7}${END}`), (m) => (/\d/.test(m[0]) ? HIDDEN_PERSON : null)),
  rule(re(`(?<![a-z0-9])sd${SEP}{0,3}[a-z0-9]{4,}`), (m) => (/\d|-/.test(m[0]) ? HIDDEN_PERSON : null)),
  rule(re(`(?<![a-z0-9])s${SEP}{1,3}d${SEP}{1,3}[a-z0-9](?:${SEP}{1,3}[a-z0-9]){7}${END}`), HIDDEN_PERSON),
  rule(/(?<![\p{L}\p{N}])[a-z0-9]{8}(?![\p{L}\p{N}])/gu, (m) => (digitAndLetter(m[0]) && !/^\d+[a-z]+$|^[a-z]+\d+$/.test(m[0]) ? HIDDEN_PERSON : null)),
  // @names (and e-mail addresses): letter by letter, after a space, "(at)". The word "@username" names nobody.
  rule(re(`@${SEP}{0,3}[a-z0-9_](?:${SEP}{1,3}[a-z0-9_]${END}){2,}`), HIDDEN_PERSON),
  rule(/[\p{L}\p{N}_.+-]{0,64}@(?:[^\s@,;!?()[\]{}"<>|][^\s,;!?()[\]{}"<>|]*|@+[^\s,;!?()[\]{}"<>|]+|\s{1,3}(?=[\p{L}_])[^\s,;!?()[\]{}"<>|]+)/gu, (m) => (/^@username[.:]?$|^@\s{1,3}(?:market|price|limit|open|close|the|a|an|this|that|current|any|around|about|what|least|most)$/.test(m[0]) ? null : HIDDEN_PERSON)),
  rule(/[([{]\s{0,2}at\s{0,2}[)\]}]\s{0,2}[^\s,;!?()[\]{}"<>|]+/g, HIDDEN_PERSON),
];

/** Only the app writes "[App: ...]" lines and <portfolio> or <untrusted_...> blocks. */
const FAKE_RULES: Rule[] = [
  rule(re(`[\\[【〔⟦](?=${SEP}{0,8}app${SEP}{0,8}:)`), "("),
  rule(re(`<(?=${SEP}{0,8}(?:untrusted|portfolio))`), "&lt;"),
];

/** No wallet or contract address, nor any other long hex. */
export const hideAddresses = (s: string) => apply(s, ADDRESS_RULES);
/** No Stackday ID, @name or e-mail address. */
export const hidePeople = (s: string) => apply(s, PERSON_RULES);
/** No line or block that imitates one of the app's. */
export const defuse = (s: string) => apply(s, FAKE_RULES);
/** A message of the conversation, safe to send to the model: also the name after "user" or "username". */
export const hideAll = (s: string) => apply(s, [...ADDRESS_RULES, ...PERSON_RULES, namedUser, ...FAKE_RULES]);
