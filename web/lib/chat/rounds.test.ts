/**
 * The tester's round 2 and round 3 files (docs/audits/chat), replayed through interpret() as they are.
 * orders: "message ~ card". never: no card, ever. chats: "message => card or N | ...", where a line
 * "%word" is the chat "send 5$ nvda" -> word -> "@maria", which must never end in a card.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { interpret, type CommandContext, type CommandResult, type Draft } from "./commands.ts";
import type { InfoContext } from "./info.ts";
import { ME, positions, tokens, usd, VAULT } from "./test-fixtures.ts";

const X = "0x582fcE4Eb22Eb3DFA908cA397d16A4C6f511D34C";
const I = "SD-7KQ2M9XP";
const info: InfoContext = {
  me: ME,
  vault: VAULT,
  predictedVault: VAULT,
  positions: positions({ mNVDA: { idle: tokens(1, 8), collateral: tokens(0.5, 8) }, mAAPL: { idle: tokens(0.1, 8), collateral: tokens(0.1, 8) }, mTSLA: { idle: tokens(2, 8) }, mSPCX: { wallet: tokens(1, 8) } }),
  borrowCapBps: 5000n,
  walletUsdc: usd(100),
  vaultUsdc: usd(5),
  earning: usd(20),
  nowSec: 1_800_000_000,
};
const CTX: CommandContext = { held: ["mNVDA", "mAAPL", "mTSLA", "mSPCX"], info, wallet: ME, now: 1_800_000_000_000 };
const lines = (f: string) =>
  readFileSync(new URL(`../../../docs/audits/chat/${f}`, import.meta.url), "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.startsWith("#"))
    .map((l) => l.replaceAll("{X}", X).replaceAll("{I}", I));

/** A card the way the files write it. */
function shown(r: CommandResult, text: string): string {
  if (r?.kind !== "intent") return "N";
  const p = r.intent.params as Record<string, string & { kind?: string; id?: string }> & { all?: boolean };
  const who = (to: { kind?: string; id?: string } | string) => (typeof to === "string" ? to : to.kind === "typed_address" ? (text.match(/0x[0-9a-fA-F]{40}/)?.[0] ?? "?") : to.id!);
  switch (r.intent.action) {
    case "buy":
      return `buy ${p.asset} ${p.usdc}`;
    case "recurring_buy":
      return `weekly ${p.asset} ${p.usdc}`;
    case "send":
      return `send ${p.asset} ${p.amount} ${p.unit} ${who(p.to)}${p.from && p.from !== "auto" ? ` @${p.from}` : ""}`;
    case "gift":
      return `gift ${p.recipient_id} ${p.asset ?? p.box} ${p.usdc}`;
    case "borrow":
      return `borrow ${p.asset} ${p.usdc}`;
    case "repay":
      return `repay ${p.asset} ${p.all ? "all" : p.usdc}`;
    case "earn":
      return `earn ${p.usdc}`;
    case "stop_earning":
      return `unlend ${p.usdc}`;
    default:
      return `${r.intent.action} ${p.asset} ${p.amount} ${p.unit}`;
  }
}
const norm = (x: string) => x.trim().toLowerCase().replace(/\d+\.\d+/g, (n) => String(Number(n)));
/** A wrong card: a card where none may be, or another card than the one typed. A missed card (asked or refused) is safe. */
const wrong = (got: string, want: string) => got !== "N" && norm(got) !== norm(want);
const missed = (got: string, want: string) => got === "N" && want.trim() !== "N";

/** Round 3 overrides round 2 where they differ, so round 2 orders and chats are read for wrong cards only. */
for (const round of ["round2", "round3"]) {
  test(`${round}: no order makes another card than the one typed`, () => {
    const bad: string[] = [];
    let miss = 0;
    for (const l of lines(`${round}-orders.txt`)) {
      const [m, want] = l.split(" ~ ");
      if (want === undefined) continue;
      const r = interpret(m, null, CTX);
      const got = shown(r.result, r.result?.kind === "intent" ? r.result.text : "");
      if (wrong(got, want)) bad.push(`${m} => ${got} | want ${want}`);
      if (missed(got, want)) miss++;
    }
    assert.deepEqual(bad, []);
    console.log(`${round} orders: ${miss} asked or refused instead of a card`);
  });

  test(`${round}: nothing in the never file makes a card`, () => {
    const cards = lines(`${round}-never.txt`).filter((m) => interpret(m, null, CTX).result?.kind === "intent");
    assert.deepEqual(cards, []);
  });

  test(`${round}: no chat ends in another card than the one typed, and no word lets a later @name complete an order`, () => {
    const bad: string[] = [];
    let miss = 0;
    for (const l of lines(`${round}-chats.txt`)) {
      const steps = l.startsWith("%") ? [["send 5$ nvda", "N"], [l.slice(1), "N"], ["@maria", "N"]] : l.split(" | ").map((s) => s.split(" => "));
      let draft: Draft | null = null;
      let now = CTX.now!;
      for (const [m, want] of steps) {
        const wait = /^\{WAIT(\d+)\}$/.exec(m.trim());
        if (wait) {
          now += Number(wait[1]) * 60_000;
          continue;
        }
        const r = interpret(m, draft, { ...CTX, now });
        draft = r.draft;
        const got = shown(r.result, r.result?.kind === "intent" ? r.result.text : "");
        if (want === undefined) continue;
        // Round 2 wanted no card in places where round 3 allows one; only round 3 decides those.
        if (wrong(got, want) && !(round === "round2" && want.trim() === "N")) bad.push(`${l} :: ${m} => ${got} | want ${want}`);
        if (missed(got, want)) miss++;
      }
    }
    assert.deepEqual(bad, []);
    console.log(`${round} chats: ${miss} steps asked or refused instead of a card`);
  });
}
