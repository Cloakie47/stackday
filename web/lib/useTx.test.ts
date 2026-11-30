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

/** What a wallet answers when the person says no. viem wraps it, so the code sits on a cause. */
const rejected = () => Object.assign(new Error("The request failed."), { cause: Object.assign(new Error("User rejected the request."), { code: 4001 }) });

/** What the hook sees, and what it did. */
const world = {
  address: A as string | undefined,
  sends: 0,
  batches: 0,
  capabilities: undefined as Promise<unknown> | undefined,
  write: undefined as (() => Promise<string>) | undefined,
  batchStatus: "success",
  statusCode: undefined as number | undefined,
  sendCalls: undefined as (() => Promise<{ id: string }>) | undefined,
  chainId: 84532,
  noWallet: false,
  liveChain: () => 84532 as number,
  liveAccounts: () => [world.address] as (string | undefined)[],
  connector: undefined as { type?: string; getProvider?: () => Promise<unknown> } | undefined,
  batchChain: undefined as unknown,
  simulate: undefined as (() => Promise<unknown>) | undefined,
  receipt: undefined as ((p: { hash: string; onReplaced?: (r: { reason: string; transaction: { hash: string } }) => void }) => Promise<{ status: string }>) | undefined,
  refresh: undefined as Promise<unknown> | undefined,
  asked: [] as { account?: string; chainId?: number }[],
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
  useQueryClient: () => ({ invalidateQueries: () => world.refresh ?? Promise.resolve(), refetchQueries: async () => {} }),
  useAccount: () => ({ address: world.address, chainId: world.chainId, connector: world.connector }),
  usePublicClient: () => ({
    simulateContract: async () => world.simulate?.() ?? {},
    estimateContractGas: async () => 100n,
    waitForTransactionReceipt: async (p: { hash: string; onReplaced?: (r: { reason: string; transaction: { hash: string } }) => void }) => (world.receipt ? world.receipt(p) : { status: "success" }),
  }),
  useWriteContract: () => ({
    writeContractAsync: async (p: { account?: string; chainId?: number }) => {
      world.sends++;
      world.asked.push(p);
      return world.write ? world.write() : hash("a");
    },
  }),
  useWalletClient: () => ({
    data: world.noWallet ? undefined : {
      getChainId: async () => world.liveChain(),
      getAddresses: async () => world.liveAccounts(),
      getCapabilities: () => world.capabilities ?? Promise.reject(new Error("unsupported")),
      sendCalls: async (p: { chain?: { id: number } }) => {
        world.batchChain = p.chain?.id;
        world.batches++;
        if (world.sendCalls) return world.sendCalls();
        return { id: "1" };
      },
      waitForCallsStatus: async () => {
        if (world.batchStatus === "timeout") throw new Error("timed out");
        return { status: world.batchStatus, statusCode: world.statusCode, receipts: [{ transactionHash: hash("b") }] };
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
  Object.assign(world, { address: A, sends: 0, batches: 0, capabilities: undefined, write: undefined, batchStatus: "success", statusCode: undefined, sendCalls: undefined, chainId: 84532, noWallet: false, liveChain: () => 84532, liveAccounts: () => [world.address], connector: undefined, simulate: undefined, receipt: undefined, refresh: undefined, asked: [] });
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
  world.write = () => Promise.reject(rejected());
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
  world.write = () => Promise.reject(rejected());
  await c.render().run([call()]);
  assert.equal(c.render().maybeSent(), false);
  // The approval went out, the second step was rejected.
  let n = 0;
  world.write = () => (++n === 1 ? Promise.resolve(hash("1")) : Promise.reject(rejected()));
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

test("a wallet that fails after it broadcast: it may have gone out, and the error says to check", async () => {
  for (const e of [new Error("connection lost after the wallet broadcast it"), Object.assign(new Error("Request expired"), { code: -32000 }), "odd"]) {
    const c = component();
    world.write = () => Promise.reject(e);
    assert.equal(await c.render().run([call()]), false);
    assert.deepEqual(c.render().lastRun(), { maybeSent: true, lost: true, hashes: [] });
    assert.match(c.render().state.error ?? "", /may have gone through\. Check your wallet's activity/);
  }
  world.capabilities = Promise.resolve({ atomic: { status: "supported" } });
  world.sendCalls = () => Promise.reject(new Error("session expired"));
  const c = component();
  await c.render().run([call("Approve"), call("Buy")]);
  assert.deepEqual(c.render().lastRun(), { maybeSent: true, lost: true, hashes: [] });
});

test("only a clear no, or a wallet that was never asked, counts as nothing sent", async () => {
  for (const e of [rejected(), Object.assign(new Error("x"), { code: 5000 }), Object.assign(new Error("x"), { name: "UserRejectedRequestError" }), Object.assign(new Error("x"), { name: "ConnectorAccountNotFoundError" })]) {
    const c = component();
    world.write = () => Promise.reject(e);
    await c.render().run([call()]);
    assert.deepEqual(c.render().lastRun(), { maybeSent: false, lost: false, hashes: [] });
    assert.doesNotMatch(c.render().state.error ?? "", /may have gone through/);
  }
  // Its own words are not enough.
  world.write = () => Promise.reject(new Error("User rejected the request."));
  const c = component();
  await c.render().run([call()]);
  assert.equal(c.render().maybeSent(), true);
  // A failed simulation never reached the wallet.
  world.simulate = () => Promise.reject(new Error("would revert"));
  await c.render().run([call()]);
  assert.deepEqual([c.render().lastRun().maybeSent, world.sends > 0], [false, true], "the earlier run's answer is gone");
});

test("a receipt that does not come keeps the hash and says to check", async () => {
  world.receipt = () => Promise.reject(new Error("Timed out"));
  const c = component();
  assert.equal(await c.render().run([call()]), false);
  assert.deepEqual(c.render().lastRun(), { maybeSent: true, lost: false, hashes: [hash("a")] });
  assert.match(c.render().state.error ?? "", /^Timed out\. This may have gone through/);
  // A transaction that failed on chain is known: nothing to check.
  world.receipt = async () => ({ status: "reverted" });
  await c.render().run([call()]);
  assert.doesNotMatch(c.render().state.error ?? "", /may have gone through/);
});

test("a batch that was applied in part is not nothing", async () => {
  world.capabilities = Promise.resolve({ atomic: { status: "supported" } });
  world.batchStatus = "failure";
  world.statusCode = 600;
  const c = component();
  await c.render().run([call("Approve"), call("Buy")]);
  assert.deepEqual(c.render().lastRun(), { maybeSent: true, lost: true, hashes: [hash("b")] });
  assert.match(c.render().state.error ?? "", /part of the batch/);
  world.batchStatus = "pending";
  world.statusCode = 100;
  await c.render().run([call("Approve"), call("Buy")]);
  assert.equal(c.render().maybeSent(), true, "still pending is not a failure");
});

test("every step names the account it was prepared for", async () => {
  await component().render().run([call("Approve"), call("Buy")]);
  assert.deepEqual(world.asked.map((p) => p.account), [A, A]);
});

test("a refetch that hangs does not hold up the other buttons of the wallet", async () => {
  world.refresh = new Promise(() => {});
  const first = component().render().run([call()]);
  await ticks(60);
  assert.equal(world.sends, 1);
  world.refresh = undefined;
  assert.ok(await component().render().run([call()]), "another button sends while the first one still refetches");
  world.refresh = undefined;
  assert.ok(await first);
});

test("a second click leaves the running one's state alone", async () => {
  const open = deferred<string>();
  world.write = () => open.promise;
  const c = component();
  const first = c.render().run([call()]);
  await ticks();
  await atOnce(c.render().run([call()]));
  assert.equal(c.render().state.busy, true);
  assert.equal(c.render().state.error, undefined);
  open.resolve(hash("c"));
  await first;
});

const WRONG = "Your wallet is on another network. Switch it to Base Sepolia, then try again.";

test("a wallet on another network is asked nothing: known at once, or found out right before", async () => {
  const c = component();
  for (const set of [() => (world.chainId = 8453), () => (world.liveChain = () => 8453)]) {
    Object.assign(world, { chainId: 84532, liveChain: () => 84532 });
    set();
    for (const calls of [[call()], [call("Approve"), call("Buy")]]) {
      assert.equal(await c.render().run(calls), false);
      assert.equal(c.render().state.error, WRONG);
      assert.deepEqual(c.render().lastRun(), { maybeSent: false, lost: false, hashes: [] });
      world.capabilities = Promise.resolve({ atomic: { status: "supported" } });
      assert.equal(await c.render().run(calls), false);
      world.capabilities = undefined;
    }
  }
  assert.deepEqual([world.sends, world.batches], [0, 0]);
});

test("the network or the account changes between two steps: the second is never asked", async () => {
  for (const change of [() => (world.liveChain = () => 8453), () => (world.liveAccounts = () => [B, A]), () => (world.liveAccounts = () => [])]) {
    Object.assign(world, { sends: 0, liveChain: () => 84532, liveAccounts: () => [A] });
    const c = component();
    world.receipt = async () => (change(), { status: "success" });
    assert.equal(await c.render().run([call("Approve"), call("Buy")]), false);
    assert.equal(world.sends, 1);
    assert.deepEqual(c.render().lastRun(), { maybeSent: true, lost: false, hashes: [hash("a")] });
    assert.doesNotMatch(c.render().state.error ?? "", /may have gone through/);
  }
});

test("the account changes while the step is simulated: nothing is asked", async () => {
  world.simulate = async () => void (world.liveAccounts = () => [B]);
  const c = component();
  assert.equal(await c.render().run([call()]), false);
  assert.equal(world.sends, 0);
  assert.match(c.render().state.error ?? "", /switched to another account/);
  assert.equal(c.render().maybeSent(), false);
});

test("a wallet that cannot be asked where it is, is not asked to sign", async () => {
  world.noWallet = true;
  assert.equal(await component().render().run([call()]), false);
  world.noWallet = false;
  world.liveAccounts = () => {
    throw new Error("gone");
  };
  assert.equal(await component().render().run([call()]), false);
  assert.equal(world.sends, 0);
});

test("every request names Base Sepolia, and another letter case is the same account", async () => {
  world.liveAccounts = () => [A.toUpperCase().replace("0X", "0x")];
  await component().render().run([call("Approve"), call("Buy")]);
  assert.deepEqual(world.asked.map((p) => p.chainId), [84532, 84532]);
  world.capabilities = Promise.resolve({ atomic: { status: "supported" } });
  await component().render().run([call("Approve"), call("Buy")]);
  assert.equal(world.batchChain, 84532);
  world.liveAccounts = () => [B];
  const c = component();
  assert.equal(await c.render().run([call("Approve"), call("Buy")]), false);
  assert.equal(world.batches, 1, "a batch checks the account too");
});

test("a second click on the wrong network does not touch the running one's state", async () => {
  const open = deferred<string>();
  world.write = () => open.promise;
  const c = component();
  const first = c.render().run([call()]);
  await ticks();
  world.chainId = 8453;
  assert.equal(await atOnce(c.render().run([call()])), false);
  assert.equal(c.render().state.busy, true);
  assert.equal(c.render().state.error, undefined);
  world.chainId = 84532;
  open.resolve(hash("c"));
  assert.ok(await first);
  // And the lock is not taken by a run that was refused.
  world.chainId = 8453;
  world.write = undefined;
  await c.render().run([call()]);
  world.chainId = 84532;
  assert.ok(await component().render().run([call()]));
});

test("a step that reverted alone changed nothing; after an earlier step something did happen", async () => {
  world.receipt = async () => ({ status: "reverted" });
  const c = component();
  await c.render().run([call()]);
  assert.equal(c.render().maybeSent(), false);
  let n = 0;
  world.receipt = async () => ({ status: n++ ? "reverted" : "success" });
  await c.render().run([call("Approve"), call("Buy")]);
  assert.deepEqual([c.render().maybeSent(), c.render().lastRun().lost], [true, false]);
});

test("onSent hears every hash the moment it is known, one by one and for a batch", async () => {
  const seen: string[][] = [];
  let n = 0;
  world.write = async () => hash(String.fromCharCode(99 + n++));
  assert.ok(await component().render().run([call("Approve"), call("Buy")], "Done.", (h) => seen.push([...h])));
  assert.deepEqual(seen, [[hash("c")], [hash("c"), hash("d")]]);
  seen.length = 0;
  world.capabilities = Promise.resolve({ atomic: { status: "supported" } });
  assert.ok(await component().render().run([call("Approve"), call("Buy")], "Done.", (h) => seen.push([...h])));
  assert.deepEqual(seen, [[hash("b")]]);
});

// Release candidate merge (#110 options with #111's function form): the options object.
test("options onSent: no one-signature batch, every hash heard before its receipt", async () => {
  const seen: string[] = [];
  const hashesSeen: string[][] = [];
  let n = 0;
  world.capabilities = Promise.resolve({ atomic: { status: "supported" } });
  world.write = async () => hash(String.fromCharCode(99 + n++));
  assert.ok(await component().render().run([call("Approve"), call("Pay")], "Done.", { onSent: (h) => seen.push(h), onHashes: (h) => hashesSeen.push([...h]) }));
  assert.equal(world.batches, 0, "a payday that records each hash is never batched");
  assert.deepEqual(seen, [hash("c"), hash("d")]);
  assert.deepEqual(hashesSeen, [[hash("c")], [hash("c"), hash("d")]]);
});

test("a sped-up transaction: the new hash is heard, returned and shown, and it counts as done", async () => {
  const seen: string[] = [];
  world.receipt = async (p) => {
    p.onReplaced?.({ reason: "repriced", transaction: { hash: hash("e") } });
    return { status: "success" };
  };
  const c = component();
  const out = await c.render().run([call("Pay")], "Done.", { onSent: (h) => seen.push(h) });
  assert.equal(out, hash("e"));
  assert.deepEqual(seen, [hash("a"), hash("e")]);
  const st = c.render().state;
  assert.deepEqual([st.hash, st.hashes, st.done], [hash("e"), [hash("e")], "Done."]);
});

test("a cancelled or replaced transaction did not run: onReplaced gets the sent hash and the run fails", async () => {
  for (const reason of ["cancelled", "replaced"]) {
    const replacedSeen: string[] = [];
    world.receipt = async (p) => {
      p.onReplaced?.({ reason, transaction: { hash: hash("f") } });
      return { status: "success" };
    };
    const c = component();
    assert.equal(await c.render().run([call("Pay")], "Done.", { onReplaced: (h) => replacedSeen.push(h) }), false, reason);
    assert.deepEqual(replacedSeen, [hash("a")], reason);
    assert.equal(c.render().maybeSent(), false, `${reason}: a single cancelled step changed nothing`);
    assert.match(c.render().state.error ?? "", /cancelled or replaced/);
    let n = 0;
    world.receipt = async (p) => {
      if (n++) p.onReplaced?.({ reason, transaction: { hash: hash("f") } });
      return { status: "success" };
    };
    assert.equal(await c.render().run([call("Approve"), call("Pay")], "Done.", {}), false);
    assert.equal(c.render().maybeSent(), true, `${reason}: the earlier step did run`);
  }
});

test("the local pretend wallet is asked for its own account, a real wallet still live (release audit 10)", async () => {
  // wagmi's mock connector passes eth_accounts on to anvil, which answers with the node's accounts.
  const mock = (accounts: string[]) => ({ type: "mock", getProvider: async () => ({ request: async ({ method }: { method: string }) => (method === "eth_requestAccounts" ? accounts : [B]) }) });
  world.liveAccounts = () => [B];
  world.connector = mock([A]);
  assert.ok(await component().render().run([call()]));
  assert.equal(world.sends, 1);
  // The pretend wallet set up for another account is refused like a real one.
  world.connector = mock([B]);
  assert.equal(await component().render().run([call()]), false);
  assert.equal(world.sends, 1);
  // Any other connector is asked live, so a real wallet that switched is still refused.
  world.connector = { type: "injected", getProvider: async () => ({ request: async () => [A] }) };
  assert.equal(await component().render().run([call()]), false);
  assert.equal(world.sends, 1);
});
