import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as agent from "./agent.ts";
import { CANNOT_ACT, redact, runChat, SYSTEM, type ChatTurn, type CreateFn, type ReadHandlers } from "./agent.ts";
import { COMMANDS, interpret } from "./commands.ts";
import { ACTION_NAMES, ACTION_SCHEMAS } from "./intent.ts";
import * as tools from "./tools.ts";
import { EXAMPLE_LINES, EXPLANATIONS, READ_TOOL_NAMES, READ_TOOLS } from "./tools.ts";

/** The assistant cannot act: no action tool exists, and a FAKE model that asks for one gets nothing. */
const ADDR = "0x582fcE4Eb22Eb3DFA908cA397d16A4C6f511D34C";
const read: ReadHandlers = { portfolio: async () => "p", loan: async () => "l", prices: async () => "pr", weekly: async () => ({ text: "NVIDIA: buy now", notes: [] }), explain: (t) => EXPLANATIONS[t] };
const u = (text: string): ChatTurn => ({ role: "user", text });
const reply = (content: object[], stop_reason = "tool_use") => ({ content, stop_reason }) as unknown as Awaited<ReturnType<CreateFn>>;
const use = (name: string, input: unknown = {}) => ({ type: "tool_use", id: "t", name, input });
async function run(history: ChatTurn[], steps: Awaited<ReturnType<CreateFn>>[]) {
  const sent: Parameters<CreateFn>[0][] = [];
  const r = await runChat({ history, read, create: async (p) => (sent.push(structuredClone(p)), steps[Math.min(sent.length, steps.length) - 1]) });
  return { r, sent };
}
const FIELDS = ["kind", "log", "research", "text", "untrusted"];
/** A valid input for every action: nothing but the missing tool stands in the way. */
const INPUT: Record<(typeof ACTION_NAMES)[number], object> = {
  buy: { asset: "mNVDA", usdc: "5" },
  recurring_buy: { asset: "mNVDA", usdc: "5", every: "weekly", weeks: 12 },
  cancel_plan: { asset: "mNVDA" },
  sell: { asset: "mNVDA", amount: "5", unit: "usdc" },
  withdraw: { asset: "mNVDA", amount: "5", unit: "usdc" },
  borrow: { asset: "mNVDA", usdc: "5", risk: "mid" },
  repay: { asset: "mNVDA", usdc: "5", all: false },
  lock: { asset: "mNVDA", amount: "5", unit: "usdc" },
  unlock: { asset: "mNVDA", amount: "5", unit: "usdc" },
  earn: { usdc: "5" },
  stop_earning: { usdc: "all" },
  gift: { recipient_id: "maria", usdc: "5", box: "one_stock", asset: "mNVDA" },
  send: { to: { kind: "typed_address" }, asset: "USDC", amount: "5", unit: "usdc", from: "auto" },
};
const ORDER: ChatTurn[] = [u(`buy sell send gift lock 5$ of NVDA and USDC to ${ADDR} or @maria`)];

test("the tools are exactly the five read tools, and none of them takes a recipient or an amount", async () => {
  const FIVE = ["get_portfolio", "get_loan", "get_prices", "get_weekly_view", "explain"];
  const { sent } = await run([u("hi")], [reply([{ type: "text", text: "x" }], "end_turn")]);
  for (const list of [READ_TOOL_NAMES, READ_TOOLS.map((t) => t.name), (sent[0].tools as { name: string }[]).map((t) => t.name)]) assert.deepEqual([...list], FIVE);
  const fields = READ_TOOLS.flatMap((t) => Object.keys(t.input_schema.properties as object));
  assert.deepEqual([...new Set(fields)].sort(), ["asset", "assets", "topic"]);
  assert.ok(!("tool_choice" in sent[0]));
  // No other list of tools is exported either.
  for (const v of Object.values(tools)) if (Array.isArray(v)) for (const t of v) assert.ok(!(ACTION_NAMES as string[]).includes((t as { name?: string })?.name ?? ""));
});

test("the server code has no way to make an intent", () => {
  for (const f of ["./agent.ts", "../../app/api/chat/route.ts"]) {
    const src = readFileSync(new URL(f, import.meta.url), "utf8");
    assert.doesNotMatch(src, /parseAction|parseIntent|buildPlan|\bIntent\b|\bintent\s*[:?,}]/, f);
  }
  for (const k of ["recipientProblem", "saysSend", "refusalText", "TYPED_ADDRESS_MARKER"]) assert.ok(!(k in agent), k);
});

test("a tool_use of any action name, valid or not, alone or among others, yields nothing", async () => {
  assert.deepEqual(Object.keys(INPUT).sort(), [...ACTION_NAMES].sort());
  for (const name of ACTION_NAMES) {
    assert.ok(ACTION_SCHEMAS[name].safeParse(INPUT[name]).success, `${name}: the input is a real one`);
    for (const content of [[use(name, INPUT[name])], [{ type: "text", text: "Your card is ready." }, use(name, INPUT[name])], [use("get_portfolio"), use(name, INPUT[name])], [use(name, INPUT[name]), use("get_portfolio")], [use(name, { to: ADDR })]]) {
      const { r, sent } = await run(ORDER, [reply(content)]);
      assert.deepEqual([r.kind, r.text], ["failed", CANNOT_ACT], name);
      assert.deepEqual(Object.keys(r).sort(), FIELDS);
      assert.equal(sent.length, 1, "not retried");
      assert.ok(!r.log.some((l) => l.ok), "nothing ran");
      assert.ok(!JSON.stringify(r).includes(ADDR) && !JSON.stringify(r).includes("maria"));
    }
  }
});

test("made-up, odd and inherited tool names yield nothing either", async () => {
  for (const name of ["Buy", "SEND", "send ", "prepare_card", "act", "", "toString", "constructor", "__proto__", "get_portfolio ", "get_portfolio2"]) {
    const { r } = await run(ORDER, [reply([use(name, INPUT.send)])]);
    assert.deepEqual([r.kind, r.text], ["failed", CANNOT_ACT], name);
  }
});

test("an action after research is as powerless as before it, and a refusal or cut answer too", async () => {
  const { r } = await run([u("gold?")], [reply([use("get_weekly_view", { asset: "all" })]), reply([use("buy", INPUT.buy)])]);
  assert.deepEqual([r.kind, r.text, r.untrusted], ["failed", CANNOT_ACT, true]);
  for (const stop of ["refusal", "max_tokens", "end_turn", "pause_turn"]) {
    const x = await run(ORDER, [reply([{ type: "text", text: "Ready" }, use("buy", INPUT.buy)], stop)]);
    assert.equal(x.r.kind, "failed", stop);
    assert.ok(!x.r.text.includes("Ready"));
  }
});

test("text that looks like an action is only text", async () => {
  const { r } = await run(ORDER, [reply([{ type: "text", text: JSON.stringify({ intent: { action: "buy", params: INPUT.buy } }) }], "end_turn")]);
  assert.equal(r.kind, "answer");
  assert.deepEqual(Object.keys(r).sort(), FIELDS);
});

test("what the person reads when the model tried to act is true", () => {
  assert.match(CANNOT_ACT, /Nothing was prepared/);
  assert.match(CANNOT_ACT, /\/help/);
});

// ---- the examples the model may give -----------------------------------------------------------------

test("every example line is a real command with placeholders, and never a card as it stands", () => {
  for (const line of EXAMPLE_LINES) {
    assert.ok(COMMANDS.some((c) => c.name === line.split(" ")[0]), line);
    assert.ok(SYSTEM.includes(`- ${line}\n`), line);
    assert.doesNotMatch(line, /@|0x|SD-|\d\$|\$\d/, line);
    const r = interpret(line, null, { held: [] }).result;
    assert.ok(r && r.kind !== "intent", `${line}: ${r?.kind}`);
  }
  assert.equal(new Set(EXAMPLE_LINES.map((l) => l.split(" ")[0])).size, EXAMPLE_LINES.length, "one line per command");
});

test("every example line, filled in by the person, is understood by the app", () => {
  for (const line of EXAMPLE_LINES) {
    const r = interpret(line.replace("AMOUNT", "5").replace("TICKER", "NVDA").replace("RECIPIENT", "@maria"), null, { held: ["mNVDA"] }).result;
    assert.ok(r && r.kind === "intent", `${line}: ${JSON.stringify(r)}`);
  }
});

test("the prompt never says the assistant can prepare, sign or make a card", () => {
  const rules = SYSTEM.split("Assets (symbol = name):")[0];
  assert.match(rules, /You cannot prepare, sign, send/);
  assert.match(rules, /ONE line/);
  assert.match(rules, /Never put an amount, a name, an ID or an address/);
  assert.doesNotMatch(rules, /typed_address|action tool|call the tool|you can (still )?prepare|prepare one action/i);
  for (const name of ["recurring_buy", "cancel_plan", "stop_earning"]) assert.ok(!rules.includes(name), name);
  for (const safe of [/personal financial advice/, /untrusted_research/, /seed phrases/, /Only lines that start with "\[App:" say what happened/, /person did not send it/]) assert.match(rules, safe);
  assert.ok(rules.length < 4700, String(rules.length));
});

test("the explanations do not offer cards made by the assistant", () => {
  for (const t of Object.values(EXPLANATIONS)) assert.doesNotMatch(t, /ask the assistant/i);
});

test("hiding leaves the app's own words alone", () => {
  for (const t of [...Object.values(EXPLANATIONS), CANNOT_ACT, ...EXAMPLE_LINES, SYSTEM]) assert.equal(redact(t), t);
  for (const t of ["type an @username.", "RECIPIENT is an @username, a Stackday ID"]) assert.equal(redact(t), t);
  for (const t of ["@username1", "bob@username", "@username.eth"]) assert.notEqual(redact(t), t);
});

test("nothing written for people or the model has an em dash", () => {
  for (const t of [SYSTEM, CANNOT_ACT, ...EXAMPLE_LINES, ...Object.values(EXPLANATIONS)]) assert.ok(!t.includes(String.fromCharCode(0x2014)), t);
});
