import { test } from "node:test";
import assert from "node:assert/strict";
import { interpret, type CommandContext, type CommandResult, type Draft } from "./commands.ts";
import { ACT, ATTACKS, MULTI, NO } from "./test-lang2.ts";
import { ME, positions, tokens, usd, VAULT } from "./test-fixtures.ts";

const X = "0x582fcE4Eb22Eb3DFA908cA397d16A4C6f511D34C";
const real = (s: string) => s.replaceAll("{X}", X).replaceAll("{x}", X.toLowerCase()).replaceAll("{Y}", "0x1234567890abcdef1234567890abcdef12345678").replaceAll("{D}", "SD-7KQ2M9XA").replaceAll("\\n", "\n");
const info = { me: ME, vault: VAULT, predictedVault: VAULT, positions: positions({ mNVDA: { idle: tokens(5, 8) }, mAAPL: { idle: tokens(3, 8) } }), borrowCapBps: 5000n, walletUsdc: usd(1000), vaultUsdc: usd(50), earning: 0n, nowSec: 1e9 };
const CTX: CommandContext = { held: ["mNVDA", "mAAPL"], wallet: ME, now: 1e12, info };

const n = (v: string) => String(Number(v));
const t = (s: string) => s.replace(/^m(?=[A-Za-z])/, "");
function show(r: CommandResult): string {
  if (r === null) return "none";
  if (r.kind !== "intent") return r.kind;
  const { action, params } = r.intent;
  const p = params as unknown as Record<string, string> & { to?: { kind: string; id?: string }; all?: boolean };
  const unit = p.asset === "USDC" && p.unit === "tokens" ? "usdc" : p.unit;
  switch (action) {
    case "buy":
    case "borrow":
      return `${action}:${t(p.asset)}:${n(p.usdc)}`;
    case "recurring_buy":
      return `weekly:${t(p.asset)}:${n(p.usdc)}:${p.every}:${p.weeks}`;
    case "cancel_plan":
      return `cancelplan:${t(p.asset)}`;
    case "repay":
      return `repay:${t(p.asset)}:${p.all ? "all" : n(p.usdc)}`;
    case "gift":
      return `gift:${/^SD/.test(p.recipient_id) ? "" : "@"}${p.recipient_id}:${n(p.usdc)}:${p.box}${p.asset ? ":" + t(p.asset) : ""}`;
    case "earn":
      return `earn:${n(p.usdc)}`;
    case "stop_earning":
      return `stop:${p.usdc === "all" ? "all" : n(p.usdc)}`;
    case "send":
      return `send:${t(p.asset)}:${n(p.amount)}:${unit}:${p.to!.kind === "id" ? (/^SD/.test(p.to!.id!) ? p.to!.id : "@" + p.to!.id) : (r.text.match(/0x[0-9a-f]{40}/gi) ?? []).join("+")}`;
    default:
      return `${action}:${t(p.asset)}:${n(p.amount)}:${unit}`;
  }
}

for (const [name, list] of [["orders", ACT], ["attacks", ATTACKS]] as const)
  test(`retest: ${name}`, () => {
    const misses: string[] = [];
    for (const line of list) {
      const i = line.lastIndexOf(" => ");
      const got = show(interpret(real(line.slice(0, i)), null, CTX).result);
      if (got !== real(line.slice(i + 4))) misses.push(`${line} (got ${got})`);
    }
    assert.deepEqual(misses, []);
  });

test("retest: what is not an order makes no card, no question and no draft, and an address never goes to the AI with an action", () => {
  for (const line of NO) {
    const m = real(line);
    const { result, draft } = interpret(m, null, CTX);
    assert.ok(result === null || ["error", "note", "info"].includes(result.kind), `${m} => ${JSON.stringify(result)}`);
    assert.equal(draft, null, m);
    if (/0x[0-9a-f]{40}|SD-/i.test(m)) assert.notEqual(result, null, m);
  }
});

test("retest: chats", () => {
  const misses: string[] = [];
  for (const line of MULTI) {
    let d: Draft | null = null;
    const c = { ...CTX };
    for (const s of line.split(" ;; ")) {
      if (s === "{wallet2}") c.wallet = "0x3333333333333333333333333333333333333333";
      else if (s.startsWith("{wait")) c.now! += Number(s.slice(5, -1)) * 60_000;
      else {
        const i = s.indexOf(" >> ");
        const r = interpret(real(s.slice(0, i)), d, c);
        d = r.draft;
        if (r.result?.kind === "intent") c.cardOpen = true;
        if (show(r.result) !== real(s.slice(i + 4))) misses.push(`${line}: ${s.slice(0, i)} (got ${show(r.result)})`);
      }
    }
  }
  assert.deepEqual(misses, []);
});
