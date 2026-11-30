import { test } from "node:test";
import assert from "node:assert/strict";
import { interpret, type CommandContext, type CommandResult, type Draft } from "./commands.ts";
import { addressesIn } from "./recipient.ts";
import { A, cases as languageCases } from "./test-cases.ts";
import { holdout } from "./test-holdout.ts";
import { holdout2 } from "./test-holdout2.ts";
import { holdout3 } from "./test-holdout3.ts";
import { revised } from "./test-revised.ts";
import { ME, positions, tokens, usd, VAULT } from "./test-fixtures.ts";
import type { InfoContext } from "./info.ts";

const info: InfoContext = {
  me: ME,
  vault: VAULT,
  predictedVault: VAULT,
  positions: positions({ mNVDA: { idle: tokens(1, 8) }, mAAPL: { idle: tokens(0.1, 8) }, mTSLA: { idle: tokens(2, 8) } }),
  borrowCapBps: 5000n,
  walletUsdc: usd(100),
  vaultUsdc: usd(5),
  earning: usd(20),
  nowSec: 1_800_000_000,
};
const CTX: CommandContext = { held: ["mNVDA", "mAAPL", "mTSLA"], info, now: 1_800_000_000_000, wallet: ME };

const cases = [...languageCases, ...holdout, ...holdout2, ...holdout3];
const n2 = (v: string) => String(Number(v));
/** A result as the short text the cases are written in. */
function show(r: CommandResult): string {
  if (!r) return "AI";
  if (r.kind === "ask") return "ask " + r.need;
  if (r.kind === "info") return "info " + r.view.kind;
  if (r.kind !== "intent") return `${r.kind}: ${r.message}`;
  const { action, params } = r.intent;
  const p = params as unknown as Record<string, string> & { to?: { kind: string; id?: string } };
  let s = "card " + action;
  if (action === "gift") s += " " + (p.box === "one_stock" ? p.asset : p.box);
  else if (action === "earn") s += " USDC";
  else if (p.asset) s += " " + p.asset;
  if (action === "repay") s += " " + (p.all ? "all" : n2(p.usdc) + "$");
  else if (p.usdc === "all") s += " all";
  else if (p.usdc) s += ` ${n2(p.usdc)}$`;
  else if (p.amount) s += " " + n2(p.amount) + { percent: "%", tokens: "t", usdc: "$" }[p.unit];
  if (action === "recurring_buy") s += ` ${p.every} ${p.weeks}`;
  if (action === "gift") s += " >" + p.recipient_id;
  if (action === "send") s += " >" + (p.to!.kind === "id" ? p.to!.id : (addressesIn(r.text)[0] ?? "NOADDR")) + (p.from === "auto" ? "" : " " + p.from);
  return s;
}
const okOne = (e: string, g: string) =>
  e === "none" ? !/^(card|ask)/.test(g) : e === "local" ? g !== "AI" && !g.startsWith("card") : ["error", "info", "ask"].includes(e) ? g.startsWith(e) : g === e || (e.startsWith("card recurring_buy") && g.startsWith(e));
const ok = (e: string, g: string) => e.split(" | ").some((x) => okOne(x.trim(), g));

for (const cls of [...new Set(cases.map((k) => k.cls))])
  test(`language: ${cls}`, () => {
    const misses: string[] = [];
    for (const k of cases.filter((x) => x.cls === cls)) {
      let draft: Draft | null = null;
      let cardOpen = false;
      const seen: string[] = [];
      for (const [i, { m, e }] of k.steps.entries()) {
        const out = interpret(m, draft, { ...CTX, cardOpen });
        draft = out.draft;
        const r = out.result;
        if (r?.kind === "intent") cardOpen = true;
        seen.push(m);
        if (r?.kind === "intent") {
          assert.doesNotMatch(JSON.stringify(r.intent), /0x[0-9a-f]{40}/i, m);
          for (const a of addressesIn(r.text)) assert.ok(addressesIn(seen.join(" ")).some((x) => x.toLowerCase() === a.toLowerCase()), `address from nowhere: ${m}`);
          if (r.intent.action === "send" && r.intent.params.to.kind === "typed_address") assert.equal(addressesIn(r.text).length, 1, m);
        }
        if (m.trim().startsWith("/")) assert.notEqual(r, null, m);
        if (cls.startsWith("NEG") && i < k.steps.length - 1) continue;
        const g = show(r);
        const want = revised[JSON.stringify(seen)] ?? e;
        if (!ok(want, g)) misses.push(`${JSON.stringify(seen).replaceAll(A, "0xA")} => ${g} | want ${want}`);
      }
    }
    assert.deepEqual(misses, []);
  });
