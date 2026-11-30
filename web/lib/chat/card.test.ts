/** The confirmation card itself (components/chat/action-card.tsx): when it may send, and what it remembers. */
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { buildPlan, type Plan } from "./buildCalls.ts";
import { mayConfirm, type ConfirmFacts } from "./confirmGate.ts";
import { clearHold, holdOutcome, HOLD_MS, orderKey, readHold, writeHold, type Hold } from "./hold.ts";
import type { Intent } from "./intent.ts";
import type { PrecheckState } from "./precheck.ts";
import { ctx, ME } from "./test-fixtures.ts";
import { button, fakeStorage, find, mount, named, settle, stub, text, all, type El } from "./test-react.ts";

const X = "0x582fcE4Eb22Eb3DFA908cA397d16A4C6f511D34C" as const;
const H = (c: string) => `0x${c.repeat(64)}` as `0x${string}`;
const NOW = 1_800_000_000;
const intent: Intent = { action: "send", params: { to: { kind: "typed_address" }, asset: "USDC", amount: "5", unit: "usdc", from: "auto" } };
const plan = buildPlan(intent, ctx({ nowSec: NOW, recipient: { ok: true, typed: true, wallet: X } })) as Plan;
const ORDER = orderKey(intent, `send 5 USDC to ${X}`);

const storage = fakeStorage();
const world = {
  connected: ME as string | undefined,
  chainId: 84532 as number | undefined,
  runs: 0,
  run: (async () => H("a")) as (...a: unknown[]) => Promise<unknown>,
  last: { maybeSent: false, lost: false, hashes: [] as `0x${string}`[] },
  receipt: async (): Promise<{ status: string }> => Promise.reject(new Error("none yet")),
  timers: [] as (() => void)[],
};
Object.assign(globalThis, {
  localStorage: storage,
  setInterval: (f: () => void) => world.timers.push(f),
  clearInterval: () => {},
});
let clock = NOW * 1000;
Date.now = () => clock;

stub({
  wagmi: {
    useAccount: () => ({ address: world.connected, chainId: world.chainId }),
    useWalletClient: () => ({ data: undefined }),
    usePublicClient: () => client,
  },
  "@tanstack/react-query": { useQuery: () => ({ data: undefined }) },
  "@/components/ui": named("BeforeAfter", "Button", "HealthMeter", "Notice", "Row", "Skeleton", "Spinner", "TxStatus"),
  "@/lib/useAccount": { searchPeople: async () => ({ people: [] }) },
  "@/lib/useTx": {
    canBatchAtomically: async () => false,
    useTx: () => ({
      state: { busy: false },
      run: async (...a: unknown[]) => {
        world.runs++;
        return world.run(...a);
      },
      hashesOfLastRun: () => [H("a")],
      lastRun: () => world.last,
      maybeSent: () => world.last.maybeSent,
    }),
  },
  "./receipt-card": named("TxLinks"),
});
const client = { getTransactionReceipt: () => world.receipt() };
const { ActionCard } = await import(["..", "..", "components", "chat", "action-card.tsx"].join("/"));

const PASSES: PrecheckState = { status: "passes" };
function card(over: object = {}) {
  const seen = { busy: [] as boolean[], receipts: [] as { title: string; hashes: string[] }[], closed: [] as string[], refreshed: 0 };
  const c = mount(ActionCard as (p: object) => unknown, {
    result: plan,
    me: ME,
    order: ORDER,
    check: PASSES,
    onRefresh: () => void seen.refreshed++,
    onClose: (o: string) => seen.closed.push(o),
    onBusyChange: (b: boolean) => seen.busy.push(b),
    onReceipt: (r: { title: string; hashes: string[] }) => seen.receipts.push(r),
    ...over,
  });
  c.get();
  const confirm = () => button(c.get(), "Confirm in wallet");
  return {
    ...c,
    seen,
    confirm,
    type: (v: string) => (find(c.get(), "input")[0].props.onChange as (e: object) => void)({ target: { value: v } }),
    enabled: () => !!confirm() && !confirm()!.props.disabled,
    /** Presses Confirm whether or not the button is off, as a stale handler or a fast second click would. */
    press: async (el: El | undefined = confirm()) => {
      const p = (el!.props.onClick as () => Promise<void>)();
      await settle();
      return p;
    },
    text: () => text(c.get()).replace(/\s+/g, " "),
  };
}
const ready = (over: object = {}) => {
  const c = card(over);
  c.type("11d34c");
  return c;
};

beforeEach(() => {
  storage.m.clear();
  clearHold(ME, ORDER);
  clock = NOW * 1000;
  Object.assign(world, { connected: ME, chainId: 84532, runs: 0, run: async () => H("a"), last: { maybeSent: false, lost: false, hashes: [] }, receipt: async () => Promise.reject(new Error("none yet")), timers: [] });
});

test("a ready card sends once and leaves its receipt", async () => {
  const c = ready();
  assert.equal(c.enabled(), true);
  await c.press();
  assert.equal(world.runs, 1);
  assert.deepEqual(c.seen.receipts.map((r) => r.hashes), [[H("a")]]);
  assert.equal(readHold(ME, ORDER), null);
  assert.equal(c.confirm(), undefined, "nothing left to press");
});

test("the end of the recipient must be typed, for the button and for the press", async () => {
  for (const typed of ["", "11d34f", "d34c", X]) {
    const c = card();
    if (typed) c.type(typed);
    assert.equal(c.enabled(), false, typed);
    await c.press();
  }
  assert.equal(world.runs, 0);
  assert.equal(find(card().get(), "input")[0].props.value, "", "never filled in");
});

test("a second press while the first is being prepared does nothing", async () => {
  let go: (v: unknown) => void = () => {};
  world.run = () => new Promise((r) => (go = r));
  const c = ready();
  const b = c.confirm();
  const first = (b!.props.onClick as () => Promise<void>)();
  // The same button, before anything has rendered again; and the hold of this very press out of the way.
  clearHold(ME, ORDER);
  void c.press(b);
  clearHold(ME, ORDER);
  void c.press(b);
  await settle();
  assert.equal(world.runs, 1);
  go(H("a"));
  await first;
});

test("an expired card cannot be confirmed, not even by a press that comes before the next tick", async () => {
  const c = ready();
  const b = c.confirm();
  clock = plan.expiresAt * 1000;
  await c.press(b);
  assert.equal(world.runs, 0);
  clock -= 1000;
  await c.press(b);
  assert.equal(world.runs, 1);
});

test("another connected wallet, a blocked or unfinished pre-check, and no calls: nothing is sent", async () => {
  for (const over of [{ check: { status: "blocked", reason: "x" } }, { check: { status: "checking" } }, { result: { ...plan, calls: [] } }]) {
    const c = ready(over);
    assert.equal(c.enabled(), false);
    await c.press();
    assert.equal(world.runs, 0);
  }
  for (const connected of [X, undefined]) {
    const c = ready();
    const b = c.confirm();
    world.connected = connected;
    assert.equal(c.enabled(), false);
    await c.press();
    // A handler from before the switch still holds the old address: useTx names the account it asks.
    assert.ok(b);
  }
  assert.equal(world.runs, 0);
});

test("mayConfirm: every single fact can stop it", () => {
  const good: ConfirmFacts = { nowSec: 10, expiresAt: 11, calls: 1, check: PASSES, endOk: true, stale: false, held: false, finished: false, busy: false, connected: ME.toUpperCase().replace("0X", "0x"), madeFor: ME, chainId: 84532 };
  assert.equal(mayConfirm(good), true);
  for (const bad of [{ nowSec: 11 }, { nowSec: 12 }, { calls: 0 }, { check: { status: "blocked", reason: "x" } as PrecheckState }, { check: { status: "checking" } as PrecheckState }, { endOk: false }, { stale: true }, { held: true }, { finished: true }, { busy: true }, { connected: X }, { connected: undefined }, { chainId: 8453 }, { chainId: undefined }]) assert.equal(mayConfirm({ ...good, ...bad }), false, JSON.stringify(bad));
});

// ---- an answer that never came --------------------------------------------------------------------

const lose = async (last: typeof world.last) => {
  world.run = async () => false;
  world.last = last;
  const c = ready();
  await c.press();
  return c;
};

test("a clear no leaves the card as it was", async () => {
  const c = await lose({ maybeSent: false, lost: false, hashes: [] });
  assert.equal(readHold(ME, ORDER), null);
  assert.equal(c.enabled(), true);
  await c.press();
  assert.equal(world.runs, 2);
});

test("a lost answer locks the order: on this card, refreshed, typed again, and after a reload", async () => {
  const c = await lose({ maybeSent: true, lost: true, hashes: [] });
  assert.match(c.text(), /This order may already have gone through\./);
  assert.equal(c.enabled(), false);
  await c.press();
  // Refresh numbers and the same order typed again are new cards of the same order.
  for (const again of [ready(), ready({ order: orderKey(structuredClone(intent), `/send USDC 5$ to ${X.toLowerCase()}`) })]) {
    assert.match(again.text(), /may already have gone through/);
    assert.equal(again.enabled(), false);
    await again.press();
  }
  assert.equal(world.runs, 1);
  // Time alone does not open it, and neither does a receipt of something else.
  world.receipt = async () => ({ status: "success" });
  const still = ready();
  world.timers.forEach((f) => f());
  await settle();
  assert.equal(still.enabled(), false);
  // The person says so.
  (button(still.get(), "It did not go out")!.props.onClick as () => void)();
  assert.equal(still.enabled(), true);
  assert.equal(readHold(ME, ORDER), null);
  world.run = async () => H("b");
  await still.press();
  assert.equal(world.runs, 2);
});

test("the card that was tried is never confirmed again: it offers fresh numbers", async () => {
  const c = await lose({ maybeSent: true, lost: true, hashes: [] });
  (button(c.get(), "It did not go out")!.props.onClick as () => void)();
  assert.equal(c.enabled(), false);
  (button(c.get(), "Refresh numbers")!.props.onClick as () => void)();
  assert.equal(c.seen.refreshed, 1);
  assert.equal(world.runs, 1);
});

test("a hold written by another tab stops a card that is already open", async () => {
  const c = ready();
  const b = c.confirm();
  writeHold(ME, ORDER, { hashes: [], steps: 1, lost: true, at: Date.now(), receipt: { title: "t", rows: [] } });
  await c.press(b);
  assert.equal(world.runs, 0);
});

test("the order is held before the wallet is asked, so a reload in the middle keeps it", async () => {
  world.run = () => new Promise(() => {});
  const c = ready();
  void c.press();
  await settle();
  const h = readHold(ME, ORDER);
  assert.ok(h && h.lost && h.hashes.length === 0);
  assert.match(c.text(), /If it shows nothing, refresh the page/);
  // The card that is waiting does not accuse itself.
  assert.doesNotMatch(c.text(), /may already have gone through/);
  assert.equal(ready().enabled(), false);
});

test("each hash is held the moment it is known, so a reload while it is pending still finds the outcome (browser audit, PR #111)", async () => {
  world.run = (_c: unknown, _d: unknown, onSent: unknown) => {
    (onSent as (h: `0x${string}`[]) => void)([H("b")]);
    return new Promise(() => {});
  };
  const c = ready();
  void c.press();
  await settle();
  const h = readHold(ME, ORDER);
  assert.ok(h && !h.lost, "every step has a hash, so the receipts decide");
  assert.deepEqual(h.hashes, [H("b")]);
  // After a reload: the card watches the hash, offers no "It did not go out", and the receipt settles it.
  const again = ready();
  await settle();
  assert.equal(again.enabled(), false);
  assert.doesNotMatch(again.text(), /It did not go out/);
  world.receipt = async () => ({ status: "success" });
  world.timers.forEach((f) => f());
  await settle();
  assert.equal(readHold(ME, ORDER), null);
  assert.equal(world.runs, 1);
});

test("a timed out receipt is watched: mined means done, with its receipt, and nothing to press", async () => {
  await lose({ maybeSent: true, lost: false, hashes: [H("a")] });
  const c = ready();
  await settle();
  c.get();
  assert.equal(c.enabled(), false);
  world.receipt = async () => ({ status: "success" });
  world.timers.forEach((f) => f());
  await settle();
  assert.deepEqual(c.seen.receipts.map((r) => [r.title, ...r.hashes]), [["Send USDC", H("a")]]);
  assert.equal(readHold(ME, ORDER), null);
  assert.equal(world.runs, 1);
});

test("a timed out receipt that turns out to have failed may be sent again, with fresh numbers", async () => {
  const c = await lose({ maybeSent: true, lost: false, hashes: [H("a")] });
  world.receipt = async () => ({ status: "reverted" });
  c.get();
  world.timers.forEach((f) => f());
  await settle();
  c.get();
  assert.equal(readHold(ME, ORDER), null);
  assert.ok(button(c.get(), "Refresh numbers"));
  assert.equal(c.seen.receipts.length, 0);
  assert.equal(ready().enabled(), true);
});

test("holdOutcome", () => {
  const h = (over: Partial<Hold>) => ({ hashes: [H("a")], steps: 1, lost: false, ...over });
  assert.equal(holdOutcome(h({}), ["success"]), "done");
  assert.equal(holdOutcome(h({}), ["reverted"]), "clear");
  assert.equal(holdOutcome(h({}), [null]), "wait");
  assert.equal(holdOutcome(h({ steps: 2 }), ["success"]), "clear", "step 2 was never sent");
  assert.equal(holdOutcome(h({ steps: 2, hashes: [H("a"), H("b")] }), ["success", null]), "wait");
  assert.equal(holdOutcome(h({ steps: 2, hashes: [H("a"), H("b")] }), ["success", "success"]), "done");
  assert.equal(holdOutcome(h({ steps: 2, hashes: [H("a"), H("b")] }), ["success", "reverted"]), "clear");
  for (const m of [["success"], ["reverted"], []] as const) assert.equal(holdOutcome(h({ lost: true }), m), "wait");
  assert.equal(holdOutcome(h({ hashes: [] }), []), "wait");
  assert.equal(holdOutcome(h({}), []), "wait");
});

test("holds: one order is not another, one wallet is not another, and they end after a day", () => {
  const hold: Hold = { hashes: [], steps: 1, lost: true, at: Date.now(), receipt: { title: "t", rows: [] } };
  writeHold(ME, ORDER, hold);
  assert.ok(readHold(ME.toUpperCase(), ORDER));
  assert.equal(readHold(X, ORDER), null);
  const other = (p: object, t = X as string) => orderKey({ ...intent, params: { ...intent.params, ...p } } as Intent, t);
  for (const k of [other({ amount: "6" }), other({}, "0x1234567890abcdef1234567890abcdef12345678"), other({ asset: "mNVDA" })]) {
    assert.notEqual(k, ORDER);
    assert.equal(readHold(ME, k), null);
  }
  clock += HOLD_MS;
  assert.equal(readHold(ME, ORDER), null);
  clock -= HOLD_MS;
  storage.m.clear();
  for (const junk of ["", "null", "[]", "{", '{"a":1}']) {
    for (const k of [...storage.m.keys(), `stackday-chat-sent:${ME.toLowerCase()}`]) storage.m.set(k, junk);
    assert.equal(readHold(ME, ORDER), null, junk);
  }
  // Blocked storage: remembered while the page is open.
  const { getItem, setItem } = storage;
  storage.getItem = storage.setItem = () => {
    throw new Error("blocked");
  };
  writeHold(ME, ORDER, hold);
  assert.ok(readHold(ME, ORDER));
  Object.assign(storage, { getItem, setItem });
});

test("closing: a running card cannot be cancelled, an expired one says expired", async () => {
  const c = ready();
  (button(c.get(), "Cancel")!.props.onClick as () => void)();
  assert.deepEqual(c.seen.closed, ["cancelled"]);
  clock = plan.expiresAt * 1000;
  world.timers.forEach((f) => f());
  (button(c.get(), "Close")!.props.onClick as () => void)();
  assert.deepEqual(c.seen.closed, ["cancelled", "expired"]);
  world.run = () => new Promise(() => {});
  clock = NOW * 1000;
  const d = ready();
  void d.press();
  await settle();
  assert.equal(button(d.get(), "Cancel")!.props.disabled, true);
  assert.ok(all(d.get()).length > 0);
});

test("on another network Confirm is off and the card says to switch", async () => {
  world.chainId = 8453;
  const c = ready();
  assert.equal(c.enabled(), false);
  assert.match(c.text(), /Switch your wallet to Base Sepolia to confirm\./);
  await c.press();
  assert.equal(world.runs, 0);
  assert.equal(readHold(ME, ORDER), null);
  world.chainId = 84532;
  assert.equal(c.enabled(), true);
  assert.doesNotMatch(c.text(), /Switch your wallet/);
});

test("while a step has no hash yet the hold stays lost, so a reload cannot clear it (re-audit, PR #111)", async () => {
  const two = { ...plan, calls: [plan.calls[0], plan.calls[0]] };
  world.run = (_c: unknown, _d: unknown, onSent: unknown) => {
    (onSent as (h: `0x${string}`[]) => void)([H("b")]);
    return new Promise(() => {});
  };
  const c = ready({ result: two });
  void c.press();
  await settle();
  const h = readHold(ME, ORDER);
  assert.ok(h && h.lost, "step 2 has no hash yet");
  assert.deepEqual(h.hashes, [H("b")]);
  // After a reload, step 1 mined: the hold stays, and the person may still say it did not go out.
  world.receipt = async () => ({ status: "success" });
  const again = ready({ result: two });
  world.timers.forEach((f) => f());
  await settle();
  assert.ok(readHold(ME, ORDER));
  assert.equal(again.enabled(), false);
  assert.match(again.text(), /It did not go out/);
});
