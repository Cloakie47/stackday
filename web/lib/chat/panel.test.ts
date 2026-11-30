/** The dock itself (components/chat/chat-dock.tsx): one wallet, one message, one card at a time. */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { parseHistory, receiptsOf, storeKey } from "../../components/chat/dock-state.ts";
import { ASSETS } from "../contracts.ts";
import type { Intent } from "./intent.ts";
import { ME, positions, tokens, usd, VAULT } from "./test-fixtures.ts";
import { all, fakeStorage, find, mount, named, settle, stub, text, type El } from "./test-react.ts";

const OTHER = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
const X = "0x582fcE4Eb22Eb3DFA908cA397d16A4C6f511D34C";
const local = fakeStorage();
const session = fakeStorage();
Object.assign(globalThis, {
  localStorage: local,
  sessionStorage: session,
  window: { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), localStorage: local, sessionStorage: session },
  requestAnimationFrame: () => 0,
});

type Asked = { text: string; me: string; answer: (r: unknown) => void };
const portfolio = () => ({ user: ME, loading: false, failed: false, unread: new Set(), vault: VAULT, predictedVault: VAULT, positions: positions({ mSPCX: { wallet: tokens(1, 8) }, mNVDA: { idle: tokens(1, 8) } }), borrowCapBps: 5000n, walletUsdc: usd(100), vaultUsdc: 0n, earning: 0n, routerAllowance: 0n });
const world = { me: ME as string, signedIn: true, p: portfolio() as object & { loading?: boolean; failed?: boolean }, asked: [] as Asked[], planned: [] as [Intent | null, number, string | undefined][], plan: null as unknown };

stub({
  "@tanstack/react-query": { useQueryClient: () => ({ invalidateQueries: async () => {}, refetchQueries: async () => {} }) },
  "@/components/providers": { useViewer: () => ({ canAct: true, address: world.me }) },
  "@/components/ui": { ...named("Button", "Chip"), cx: (...x: unknown[]) => x.filter(Boolean).join(" ") },
  "@/lib/useAccount": { useSession: () => ({ signedIn: world.signedIn, configured: true, loading: false, busy: false, signIn: async () => true }) },
  "@/lib/usePortfolio": { usePortfolio: () => world.p },
  "@/lib/chat/usePlan": {
    usePlan: (i: Intent | null, nonce: number, _p: unknown, _me: unknown, t?: string) => {
      world.planned.push([i, nonce, t]);
      return { result: i ? world.plan : null, check: { status: "passes" } };
    },
  },
  "./ask": { askServer: (msgs: { text: string }[], me: string) => new Promise((answer) => world.asked.push({ text: msgs[msgs.length - 1].text, me, answer: (r) => answer(r) })) },
  "./action-card": named("ActionCard", "ActionCardSkeleton"),
  "./composer": named("Composer"),
  "./info-cards": named("InfoCard"),
  "./receipt-card": named("ReceiptCard", "ActivityList"),
  "./empty-state": named("EmptyState"),
  "./chips": named("ChipRow", "ChatChip"),
});
const { ChatDock } = await import(["..", "..", "components", "chat", "chat-dock.tsx"].join("/"));

/** The dock, opened. Closing and opening it again mounts a new panel, as in the page. */
function dock() {
  const d = mount(ChatDock as (p: object) => unknown, {});
  const opener = () => all(d.get())[0];
  (opener().props.onClick as () => void)();
  let el = opener();
  let panel = mount(el.type as (p: object) => unknown, el.props);
  panel.get();
  const tree = () => panel.get();
  const one = (name: string): El | undefined => find(tree(), name)[0];
  return {
    tree,
    one,
    text: () => text(tree()).replace(/\s+/g, " "),
    say: async (t: string) => {
      (one("Composer")!.props.onSubmit as (t: string) => void)(t);
      await settle();
      tree();
      await settle();
    },
    /** The submit handler as it is now, to be used later. */
    handler: () => one("Composer")!.props.onSubmit as (t: string) => void,
    card: () => one("ActionCard"),
    log: () => {
      const l = all(tree()).find((e) => e.props.role === "log");
      return l ? text(l).replace(/\s+/g, " ") : "";
    },
    press: (label: string) => (all(tree()).find((e) => e.props["aria-label"] === label || e.props.label === label)!.props.onClick as () => void)(),
    reopen: () => {
      (all(tree()).find((e) => e.props.label === "Close the assistant")!.props.onClick as () => void)();
      panel.unmount();
      (opener().props.onClick as () => void)();
      el = opener();
      panel = mount(el.type as (p: object) => unknown, el.props);
      panel.get();
    },
    unmount: () => panel.unmount(),
  };
}
const answered = (t: string, over: object = {}) => ({ outcome: "reply", reply: { text: t, kind: "answer", untrusted: false, tools: [], ...over } });
const pendingIntent = () => world.planned.at(-1)![0];

beforeEach(() => {
  local.m.clear();
  session.m.clear();
  Object.assign(world, { me: ME, signedIn: true, p: portfolio(), asked: [], planned: [], plan: { ok: true, action: "send", expiresAt: 9e9, calls: [{}], receiver: ME } });
});

test("the founder's four messages: two cards, a question, the recipient kept, no request", async () => {
  const d = dock();
  await d.say(`send 1$ mSPCX  to ${X}`);
  assert.deepEqual(d.card()?.props.me, ME);
  const key = d.card()!.props.order;
  await d.say(`/send  1$ mSPCX  to ${X}`);
  assert.equal(d.card()!.props.order, key, "the same order is the same order");
  await d.say("/send");
  await d.say(X);
  assert.match(d.log(), /Send \? of \? to 0x582f\.\.\.D34C/);
  assert.deepEqual(world.asked, []);
});

test("the draft is stored, null included: an answer completes it, a dropped one is gone", async () => {
  const d = dock();
  await d.say("/send 1$ mSPCX");
  assert.equal(pendingIntent(), null);
  await d.say(X);
  assert.equal(pendingIntent()?.action, "send");
  d.press("Clear the conversation");
  await d.say("/send 1$ mSPCX");
  await d.say("actually 2$");
  assert.match(d.log(), /I dropped that order/);
  await d.say("@maria");
  assert.match(d.log(), /Send \? of \? to @maria/);
});

test("the draft survives closing the panel and a reload, and never goes to another wallet", async () => {
  let d = dock();
  await d.say("/send 1$ mSPCX");
  d.reopen();
  await d.say("@maria");
  assert.equal(pendingIntent()?.action, "send");
  d.press("Clear the conversation");
  await d.say("/send 1$ mSPCX");
  d = dock(); // a reload: nothing in memory
  await d.say("@maria");
  assert.equal(pendingIntent()?.action, "send");
  await d.say("/send 1$ mSPCX");
  d.press("Clear the conversation");
  d = dock();
  await d.say("@maria");
  assert.match(d.log(), /Send \? of \? to @maria/, "Clear forgets it too");

  await d.say("/send 2$ mSPCX");
  world.me = OTHER;
  d.tree();
  world.planned = [];
  await d.say("@maria");
  assert.ok(world.planned.every(([i]) => i === null));
  assert.match(d.log(), /Send \? of \? to @maria/);
});

test("a draft of another wallet is not used even in the render before the effects ran", async () => {
  const d = dock();
  await d.say("/send 2$ mSPCX");
  session.m.clear();
  // The wallet is another one now, but the handler runs before any effect.
  world.me = OTHER;
  const submit = find(d.tree(), "Composer")[0].props.onSubmit as (t: string) => void;
  submit("@maria");
  await settle();
  assert.equal(pendingIntent(), null);
});

test("switching wallets drops the card, the question on screen and the answer on its way", async () => {
  const d = dock();
  await d.say(`send 1$ mSPCX to ${X}`);
  assert.ok(d.card());
  world.me = OTHER;
  d.tree();
  assert.equal(d.card(), undefined);
  assert.equal(pendingIntent(), null);
  world.me = ME;
  d.tree();
  assert.equal(d.card(), undefined);

  await d.say("what are the fees?");
  world.me = OTHER;
  d.tree();
  world.asked[0].answer(answered("The fees are small."));
  await settle();
  assert.ok(!d.log().includes("The fees are small"), "the late answer is for the other wallet");
  assert.ok(![...local.m].some(([k, v]) => k === storeKey(OTHER) && v.includes("fees")));
});

test("an answer that comes after Clear is dropped", async () => {
  const d = dock();
  await d.say("what are the fees?");
  d.press("Clear the conversation");
  world.asked[0].answer(answered("The fees are small."));
  await settle();
  assert.ok(!d.text().includes("The fees are small"));
  await d.say("what is real here?");
  assert.equal(world.asked.length, 2);
});

test("one message at a time: a second Enter in the same moment is ignored, and so is one while a card is being signed", async () => {
  const d = dock();
  const submit = d.handler();
  submit("what are the fees?");
  submit("what are the fees?");
  await settle();
  assert.equal(world.asked.length, 1);
  world.asked[0].answer(answered("Small."));
  await settle();
  await d.say(`send 1$ mSPCX to ${X}`);
  const typing = d.handler();
  (d.card()!.props.onBusyChange as (b: boolean) => void)(true);
  typing("what is real here?");
  typing("send 5 USDC to @maria");
  await settle();
  assert.equal(world.asked.length, 1);
  assert.equal((pendingIntent() as { params: { asset?: string } }).params.asset, "mSPCX", "the card being signed is not replaced");
  // Nothing closes or clears it either.
  d.press("Close the assistant");
  d.press("Clear the conversation");
  assert.ok(d.card());
});

test("a reply with an intent in it opens nothing", async () => {
  const d = dock();
  await d.say("what are the fees?");
  world.asked[0].answer(answered("Ready.", { intent: { action: "send", params: {} } }));
  await settle();
  assert.equal(d.card(), undefined);
  assert.equal(pendingIntent(), null);
});

test("refresh rebuilds the same order under a new number, and the card is told the same order", async () => {
  const d = dock();
  await d.say(`send 1$ mSPCX to ${X}`);
  const [i, n, t] = world.planned.at(-1)!;
  const order = d.card()!.props.order;
  (d.card()!.props.onRefresh as () => void)();
  d.tree();
  const [j, m, u] = world.planned.at(-1)!;
  assert.ok(i === j && m !== n && t === u);
  assert.equal(d.card()!.props.order, order);
});

test("a receipt goes to the wallet that signed, also when another one is connected by then", async () => {
  const receipt = { title: "Send", rows: [], hashes: [`0x${"ab".repeat(32)}`], at: 5 };
  const d = dock();
  await d.say(`send 1$ mSPCX to ${X}`);
  const done = d.card()!.props.onReceipt as (r: object) => void;
  world.me = OTHER;
  d.tree();
  done(receipt);
  d.tree();
  const kept = (who: string) => receiptsOf(parseHistory(local.getItem(storeKey(who)))).length;
  assert.deepEqual([kept(ME), kept(OTHER)], [1, 0]);

  // The panel is gone (another page): it is kept all the same.
  local.m.clear();
  world.me = ME;
  const e = dock();
  await e.say(`send 1$ mSPCX to ${X}`);
  const late = e.card()!.props.onReceipt as (r: object) => void;
  e.unmount();
  late(receipt);
  assert.equal(kept(ME), 1);

  // The usual case: the receipt takes the card's place.
  local.m.clear();
  const f = dock();
  await f.say(`send 1$ mSPCX to ${X}`);
  (f.card()!.props.onReceipt as (r: object) => void)(receipt);
  f.tree();
  assert.equal(f.card(), undefined);
  assert.equal(kept(ME), 1);
});

test('"cancel" with a card open closes the card and says so, with or without a question open', async () => {
  for (const extra of [[], ["/send"]]) {
    for (const word of ["cancel", "/cancel", "Never mind.", "no"]) {
      const d = dock();
      await d.say(`send 1$ mSPCX to ${X}`);
      for (const t of extra) await d.say(t);
      await d.say(word);
      assert.equal(d.card(), undefined, word);
      assert.match(d.log(), /I closed the card\. Nothing new was sent\./);
      d.press("Clear the conversation");
    }
  }
  const d = dock();
  await d.say("/send");
  await d.say("cancel");
  assert.match(d.log(), /Cancelled\. Nothing was sent\./);
  // "yes" never confirms, and leaves the card where it is.
  await d.say(`send 1$ mSPCX to ${X}`);
  await d.say("yes");
  assert.ok(d.card());
});

test("balances: a message waits for them, and no card is made from balances that could not be read", async () => {
  world.p = { ...portfolio(), loading: true };
  const d = dock();
  await d.say(`send 1$ mSPCX to ${X}`);
  assert.equal(pendingIntent(), null);
  assert.match(d.text(), /Still loading your balances/);
  world.p = portfolio();
  d.tree();
  await new Promise((r) => setTimeout(r, 5));
  d.tree();
  assert.equal(pendingIntent()?.action, "send");
  assert.deepEqual(world.asked, []);
  d.press("Clear the conversation");
  world.p = { ...portfolio(), failed: true };
  d.tree();
  await d.say(`send 1$ mSPCX to ${X}`);
  assert.equal(pendingIntent(), null);
  assert.match(d.text(), /Could not read your balances/);
});

test("signed out, nothing is read or sent", async () => {
  const d = dock();
  const submit = d.handler();
  world.signedIn = false;
  d.tree();
  assert.equal(d.one("Composer"), undefined);
  void submit;
  assert.ok(ASSETS.length > 0);
});

test("closing the panel while the assistant answers, or while balances load, keeps the message in the box", async () => {
  const d = dock();
  await d.say("what are the fees?");
  d.reopen();
  assert.equal(d.one("Composer")!.props.value, "what are the fees?");
  assert.ok(!d.log().includes("what are the fees?"), "not twice");
  world.asked[0].answer(answered("Small."));
  await settle();
  assert.ok(!d.log().includes("Small."));
  d.press("Close the assistant");

  session.m.clear();
  local.m.clear();
  world.p = { ...portfolio(), loading: true };
  const e = dock();
  await e.say(`send 1$ mSPCX to ${X}`);
  e.reopen();
  assert.equal(e.one("Composer")!.props.value, `send 1$ mSPCX to ${X}`);
  // Only once.
  e.reopen();
  assert.equal(e.one("Composer")!.props.value, `send 1$ mSPCX to ${X}`, "what is still in the box is kept too");

  // An answered message is not put back.
  session.m.clear();
  local.m.clear();
  world.p = portfolio();
  const f = dock();
  await f.say("what is real here?");
  world.asked.at(-1)!.answer(answered("All test."));
  await settle();
  f.reopen();
  assert.equal(f.one("Composer")!.props.value, "");
  assert.match(f.log(), /All test/);
});

test("text in the box of one wallet is not put into another one's", async () => {
  const d = dock();
  await d.say("what are the fees?");
  world.me = OTHER;
  d.tree();
  d.reopen();
  assert.equal(d.one("Composer")!.props.value, "");
});

test("a very long message is shortened in its bubble and in what is kept, not in the box it goes back to", async () => {
  for (const long of ["why ".repeat(900), `send 1$ mSPCX ${"please ".repeat(400)}`]) {
    session.m.clear();
    local.m.clear();
    const d = dock();
    await d.say(long);
    const own = text(find(d.tree(), "div").find((e) => text(e).startsWith(long.slice(0, 30)) && String(e.props.className).includes("max-w-[85%]")));
    assert.ok(own.trim().length > 1900 && own.trim().length <= 2010, String(own.length));
    assert.ok(own.trim().endsWith("(shortened)"));
    assert.ok(parseHistory(local.getItem(storeKey(ME))).every((m) => m.text.length <= 2010));
    const a = world.asked.at(-1);
    if (a) {
      a.answer({ outcome: "failed", message: "No." });
      await settle();
      assert.equal(d.one("Composer")!.props.value, long.trim());
      world.asked = [];
    }
    d.press("Close the assistant");
  }
});
