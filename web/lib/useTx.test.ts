/**
 * The double send guard, tested on the real hook file (lib/useTx.ts). React, wagmi and React Query are
 * replaced by tiny stand-ins, so each test controls when the wallet answers and counts what it was asked.
 */
import assert from "node:assert/strict";
import * as nodeModule from "node:module";
import { beforeEach, test } from "node:test";

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => ([resolve, reject] = [a, b]));
  return { promise, resolve, reject };
}
const ticks = async (n = 30) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

const A = "0xabababababababababababababababababababab";
const B = "0x2222222222222222222222222222222222222222";
const TO = "0x3333333333333333333333333333333333333333";
const hash = (c: string) => `0x${c.repeat(64)}`;
const call = (label = "Send") => ({ label, address: TO as `0x${string}`, abi: [], functionName: "transfer", args: [] });
const WENT_OUT = "reached the wallet";
/** The result of a run that should end at once, or WENT_OUT if it is waiting on the wallet instead. */
const atOnce = (p: Promise<unknown>) => Promise.race([p, ticks().then(() => WENT_OUT)]);

/** What the hook sees, and what it did. */
const world = {
  address: A as string | undefined,
  sends: 0,
  batches: 0,
  capabilities: undefined as Promise<unknown> | undefined,
  write: undefined as (() => Promise<string>) | undefined,
  batchStatus: "success",
  slots: [] as unknown[],
  cursor: 0,
};
(globalThis as Record<string, unknown>).__txWorld = {
  useState(initial: unknown) {
    const slots = world.slots;
    const i = world.cursor++;
    if (!(i in slots)) slots[i] = initial;
    return [slots[i], (v: unknown) => (slots[i] = v)];
  },
  useRef(initial: unknown) {
    const i = world.cursor++;
    if (!(i in world.slots)) world.slots[i] = { current: initial };
    return world.slots[i];
  },
  useCallback: (f: unknown) => f,
  useQueryClient: () => ({ invalidateQueries: async () => {}, refetchQueries: async () => {} }),
  useAccount: () => ({ address: world.address, chainId: 84532 }),
  usePublicClient: () => ({
    simulateContract: async () => ({}),
    estimateContractGas: async () => 100n,
    waitForTransactionReceipt: async () => ({ status: "success" }),
  }),
  useWriteContract: () => ({
    writeContractAsync: async () => {
      world.sends++;
      return world.write ? world.write() : hash("a");
    },
  }),
  useWalletClient: () => ({
    data: {
      getChainId: async () => 84532,
      getCapabilities: () => world.capabilities ?? Promise.reject(new Error("unsupported")),
      sendCalls: async () => {
        world.batches++;
        return { id: "1" };
      },
      waitForCallsStatus: async () => {
        if (world.batchStatus === "timeout") throw new Error("timed out");
        return { status: world.batchStatus, receipts: [{ transactionHash: hash("b") }] };
      },
    },
  }),
};

const STUBS: Record<string, string[]> = {
  react: ["useCallback", "useRef", "useState"],
  wagmi: ["useAccount", "usePublicClient", "useWalletClient", "useWriteContract"],
  "@tanstack/react-query": ["useQueryClient"],
};
// Node 24 has registerHooks; the installed type package (Node 20) does not describe it yet.
type Next = (specifier: string, context: { parentURL?: string }) => unknown;
const { registerHooks } = nodeModule as unknown as { registerHooks: (h: { resolve: (specifier: string, context: { parentURL?: string }, next: Next) => unknown }) => void };
registerHooks({
  resolve(specifier, context, next) {
    if (STUBS[specifier]) {
      const src = STUBS[specifier].map((n) => `export const ${n} = (...a) => globalThis.__txWorld.${n}(...a);`).join("\n");
      return { url: `data:text/javascript,${encodeURIComponent(src)}`, shortCircuit: true };
    }
    if (/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) && context.parentURL?.includes("/web/lib/")) return next(`${specifier}.ts`, context);
    return next(specifier, context);
  },
});
const { useTx: hook } = await import("./useTx.ts");

/** One component using the hook. `render()` runs the hook again on the same state, as React does. */
function component() {
  const slots: unknown[] = [];
  return {
    render() {
      world.slots = slots;
      world.cursor = 0;
      return hook();
    },
  };
}

beforeEach(() => {
  Object.assign(world, { address: A, sends: 0, batches: 0, capabilities: undefined, write: undefined, batchStatus: "success" });
});

test("two calls in one tick send once", async () => {
  const tx = component().render();
  const [first, second] = await Promise.all([tx.run([call()]), tx.run([call()])]);
  assert.equal(world.sends, 1);
  assert.ok(first);
  assert.equal(second, false);
});

test("three clicks while the wallet window is open send once, also after a re-render", async () => {
  const open = deferred<string>();
  world.write = () => open.promise;
  const c = component();
  const first = c.render().run([call()]);
  await ticks();
  const again = [await atOnce(c.render().run([call()])), await atOnce(c.render().run([call()]))];
  open.resolve(hash("c"));
  assert.ok(await first);
  assert.deepEqual(again, [false, false]);
  assert.equal(world.sends, 1);
  // The ignored clicks did not wipe the result of the real one.
  assert.deepEqual(c.render().hashesOfLastRun(), [hash("c")]);
  assert.equal(c.render().state.done, "Done.");
});

test("a second click while the wallet answers getCapabilities sends one batch", async () => {
  const caps = deferred<unknown>();
  world.capabilities = caps.promise;
  const tx = component().render();
  const both = Promise.all([tx.run([call("Approve"), call("Buy")]), tx.run([call("Approve"), call("Buy")])]);
  await ticks();
  caps.resolve({ atomic: { status: "supported" } });
  const [first, second] = await both;
  assert.equal(world.batches, 1);
  assert.ok(first);
  assert.equal(second, false);
});

test("a second click during a slow, refused getCapabilities sends each step once", async () => {
  const caps = deferred<unknown>();
  world.capabilities = caps.promise;
  const tx = component().render();
  const both = Promise.all([tx.run([call("Approve"), call("Buy")]), tx.run([call("Approve"), call("Buy")])]);
  caps.reject(new Error("unsupported"));
  await both;
  assert.equal(world.sends, 2);
});

test("two components cannot send at once for the same wallet, and the second says why", async () => {
  const open = deferred<string>();
  world.write = () => open.promise;
  const page = component();
  const chat = component();
  const first = page.render().run([call()]);
  await ticks();
  // The same wallet in another letter case is the same wallet.
  world.address = A.toUpperCase().replace("0X", "0x");
  const second = await atOnce(chat.render().run([call()]));
  open.resolve(hash("d"));
  assert.ok(await first);
  assert.equal(second, false);
  assert.match(chat.render().state.error ?? "", /another transaction/i);
  assert.equal(world.sends, 1);
});

test("another wallet is not held up", async () => {
  const open = deferred<string>();
  world.write = () => (world.sends === 1 ? open.promise : Promise.resolve(hash("e")));
  const first = component().render().run([call()]);
  await ticks();
  world.address = B;
  assert.ok(await component().render().run([call()]));
  open.resolve(hash("f"));
  await first;
  assert.equal(world.sends, 2);
});

test("the lock opens again after a rejection, a missing wallet and a success", async () => {
  const c = component();
  world.write = () => Promise.reject(new Error("User rejected the request."));
  assert.equal(await c.render().run([call()]), false);
  world.write = undefined;
  assert.ok(await c.render().run([call()]));
  assert.ok(await component().render().run([call()]));
  world.address = undefined;
  assert.equal(await c.render().run([call()]), false);
  world.address = A;
  assert.ok(await c.render().run([call()]));
});

test("maybeSent tells a rejection (nothing left the wallet) from something that went out", async () => {
  const c = component();
  world.write = () => Promise.reject(new Error("User rejected the request."));
  await c.render().run([call()]);
  assert.equal(c.render().maybeSent(), false);
  // The approval went out, the second step was rejected.
  let n = 0;
  world.write = () => (++n === 1 ? Promise.resolve(hash("1")) : Promise.reject(new Error("User rejected the request.")));
  await c.render().run([call("Approve"), call("Buy")]);
  assert.equal(c.render().maybeSent(), true);
  // A batch was signed, but its result never came back.
  world.capabilities = Promise.resolve({ atomic: { status: "supported" } });
  world.batchStatus = "timeout";
  await c.render().run([call("Approve"), call("Buy")]);
  assert.equal(c.render().maybeSent(), true);
  // A batch that failed on chain is all or nothing: nothing in it was applied.
  world.batchStatus = "failure";
  await c.render().run([call("Approve"), call("Buy")]);
  assert.equal(c.render().maybeSent(), false);
});
