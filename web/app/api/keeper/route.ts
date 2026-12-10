import { createPublicClient, createWalletClient, erc20Abi, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { CHAIN, FEATURES, transportFor } from "@/lib/network";
import { giftBoxAbi, limitOrdersAbi, payrollAbi, routerAbi } from "@/lib/abis";
import { withSuffix } from "@/lib/builderCode";
import { ADDR, GIFT_BOX, LIMIT_ORDERS } from "@/lib/contracts";
import { toOrder } from "@/lib/orders";
import { configured, db, json } from "@/lib/server/backend";
import { MAX_ORDER_TX_PER_RUN, MAX_TX_PER_RUN, keeperAuthorized, planDecision, refundExpiredGifts, runDueOrders, scheduleDecision } from "@/lib/server/keeper";

/**
 * The trigger bot. Vercel's cron calls this on a timer (vercel.json). It runs every due payroll
 * schedule and every due recurring buy, so "invest on a schedule" happens without anyone clicking.
 * It also sends expired, unopened gift boxes back to their senders (GiftBox.refundExpired), and runs due
 * limit orders and take profits (LimitOrders.fill, latch, fillLeg), which only ever pay the order's owner.
 *
 * Server-only settings (set in Vercel, never in the repo or chat):
 *   CRON_SECRET          shared secret Vercel sends with each cron call
 *   KEEPER_SECRET        optional second secret that opens only this route (GitHub workflow keeper.yml)
 *   KEEPER_PRIVATE_KEY   a dedicated bot wallet that only pays gas (holds no user money)
 *   KEEPER_RPC_URL       optional, defaults to the public Base Sepolia RPC
 * Without them the route does nothing and says it is not set up.
 */
export const maxDuration = 60;

type Tx = { kind: "payday" | "buy" | "gift-refund" | "order"; id: string; hash?: string; error?: string };

export async function GET(request: Request) {
  // The keeper triggers buys with a server wallet: never on the Base mainnet pilot (lib/network.ts).
  if (!FEATURES.keeper) return json({ error: "Not available on this network." }, 404);
  if (!keeperAuthorized(request.headers.get("authorization"), process.env)) return json({ error: "Not allowed." }, 401);
  const key = process.env.KEEPER_PRIVATE_KEY;
  if (!key || !/^0x[0-9a-fA-F]{64}$/.test(key)) return json({ error: "The trigger bot is not set up." }, 503);

  const transport = transportFor(process.env.KEEPER_RPC_URL || process.env.NEXT_PUBLIC_RPC_URL);
  const pub = createPublicClient({ chain: CHAIN, transport });
  const account = privateKeyToAccount(key as `0x${string}`);
  const wallet = createWalletClient({ chain: CHAIN, transport, account });
  const now = Math.floor(Date.now() / 1000);
  const started = Date.now();
  let buysFailed = false;
  const sent: Tx[] = [];
  const skipped: Record<string, number> = {};
  const skip = (why: string) => (skipped[why] = (skipped[why] ?? 0) + 1);

  // Simulate first (the contract's own checks decide), then send. A failure is reported, never retried here.
  async function send(kind: Tx["kind"], id: string, call: Parameters<typeof pub.simulateContract>[0]) {
    if (sent.length >= MAX_TX_PER_RUN) return skip("run-limit");
    try {
      const { request: req } = await pub.simulateContract({ ...call, account, ...withSuffix() }); // Base Builder Code, if set: the request carries it into the send
      const hash = await wallet.writeContract(req);
      await pub.waitForTransactionReceipt({ hash });
      sent.push({ kind, id, hash });
    } catch (e) {
      sent.push({ kind, id, error: e instanceof Error ? e.message.split("\n")[0].slice(0, 160) : "failed" });
    }
  }

  // 1. Payroll schedules: every schedule ever created is numbered 1..scheduleCount.
  const count = Number(await pub.readContract({ address: ADDR.payroll, abi: payrollAbi, functionName: "scheduleCount" }));
  for (let id = 1; id <= count; id++) {
    const s = (await pub.readContract({ address: ADDR.payroll, abi: payrollAbi, functionName: "getSchedule", args: [BigInt(id)] })) as readonly [
      Address, number, number, boolean, bigint, readonly Address[], readonly bigint[],
    ];
    const balance = await pub.readContract({ address: ADDR.payroll, abi: payrollAbi, functionName: "employerBalance", args: [s[0]] });
    const d = scheduleDecision({ active: s[3], nextPayAt: Number(s[2]), total: s[4], employerBalance: balance as bigint }, now);
    if (d !== "run") skip(`payday-${d}`);
    else await send("payday", String(id), { address: ADDR.payroll, abi: payrollAbi, functionName: "runSchedule", args: [BigInt(id)] });
  }

  // 2. Gift boxes: every box is numbered 1..nextId-1 on the contract (no database needed). A pending box
  // past its expiry is refunded; the contract only ever pays the sender. Runs before the database step,
  // which can stop the run early.
  const giftBox = GIFT_BOX;
  if (giftBox) {
    try {
      await refundExpiredGifts(
        {
          nextId: async () => (await pub.readContract({ address: giftBox, abi: giftBoxAbi, functionName: "nextId" })) as bigint,
          giftsOf: async (ids) =>
            (await pub.multicall({
              allowFailure: false,
              contracts: ids.map((id) => ({ address: giftBox, abi: giftBoxAbi, functionName: "giftOf", args: [id] }) as const),
            })) as { status: number; expiresAt: number }[],
          refund: async (id) => {
            await send("gift-refund", String(id), { address: giftBox, abi: giftBoxAbi, functionName: "refundExpired", args: [id] });
          },
          skip,
        },
        now,
      );
    } catch {
      skip("gifts-read-failed"); // a read error never stops the recurring buys below
    }
  } else skip("gifts-not-deployed");

  // 3. Recurring buys: the plans people registered when they saved them (account database).
  if (configured()) {
    const { data, error } = await db().from("recurring_plans").select("wallet, asset").limit(500);
    if (error) buysFailed = true;
    for (const row of error ? [] : (data ?? [])) {
      const user = row.wallet as Address;
      const asset = row.asset as Address;
      // One plan's read error skips that plan only, so it cannot stop the other plans or the order step.
      const reads = await Promise.all([
        pub.readContract({ address: ADDR.router, abi: routerAbi, functionName: "planOf", args: [user, asset] }),
        pub.readContract({ address: ADDR.usdc, abi: erc20Abi, functionName: "allowance", args: [user, ADDR.router] }),
        pub.readContract({ address: ADDR.usdc, abi: erc20Abi, functionName: "balanceOf", args: [user] }),
      ]).catch(() => undefined);
      if (!reads) {
        skip("buy-read-failed");
        continue;
      }
      const [plan, allowance, walletUsdc] = reads;
      const p = plan as readonly [Address, bigint, number, number, number];
      const d = planDecision({ usdcPerBuy: p[1], nextBuyAt: Number(p[3]), allowance, walletUsdc }, now);
      if (d === "cancelled") {
        await db().from("recurring_plans").delete().eq("wallet", row.wallet).eq("asset", row.asset);
        skip("buy-cancelled");
      } else if (d !== "run") skip(`buy-${d}`);
      else await send("buy", `${user}:${asset}`, { address: ADDR.router, abi: routerAbi, functionName: "executePlan", args: [user, asset] });
    }
  } else skip("buys-no-database");

  // 4. Limit orders and take profits (issue #109). Last, with their own budget and deadline, so they can never
  // crowd out paydays or recurring buys. Every order is numbered 1..nextId-1 on the contract. The contract
  // decides in the simulation whether an order is due (oracle gate, the owner's floor, wallet and approval);
  // an order that is not due simply fails the simulation and nothing is sent.
  const limitOrders = LIMIT_ORDERS;
  let orderTx = 0;
  // Orders get their own 20 second window, and the whole run stops sending at 50 seconds (maxDuration is 60), so
  // the route always returns its report.
  const orderDeadline = Math.min(Date.now() + 20_000, started + 50_000);
  if (limitOrders) {
    try {
      await runDueOrders({
        nextId: async () => (await pub.readContract({ address: limitOrders, abi: limitOrdersAbi, functionName: "nextId" })) as bigint,
        statesOf: async (ids) =>
          (
            (await pub.multicall({
              allowFailure: false,
              contracts: ids.map((id) => ({ address: limitOrders, abi: limitOrdersAbi, functionName: "stateOf", args: [id] }) as const),
            })) as number[]
          ).map(Number),
        // Moves on every 15 minutes, so each run starts somewhere else in the list of live orders.
        start: Math.floor(started / 900_000),
        ordersOf: async (ids) => {
          const r = await pub.multicall({
            allowFailure: false,
            contracts: ids.flatMap((id) => [
              { address: limitOrders, abi: limitOrdersAbi, functionName: "getOrder", args: [id] } as const,
              { address: limitOrders, abi: limitOrdersAbi, functionName: "stateOf", args: [id] } as const,
              { address: limitOrders, abi: limitOrdersAbi, functionName: "legsOf", args: [id] } as const,
              { address: limitOrders, abi: limitOrdersAbi, functionName: "soldMask", args: [id] } as const,
            ]),
          });
          return ids.map((id, i) =>
            toOrder(id, r[i * 4] as Parameters<typeof toOrder>[1], Number(r[i * 4 + 1]), r[i * 4 + 2] as Parameters<typeof toOrder>[3], r[i * 4 + 3] as bigint),
          );
        },
        attempt: async (step) => {
          // Own budget and a deadline well inside maxDuration, so the run always returns its report.
          if (sent.length >= MAX_TX_PER_RUN || orderTx >= MAX_ORDER_TX_PER_RUN || Date.now() > orderDeadline) return "stop";
          const call = { address: limitOrders, abi: limitOrdersAbi, functionName: step.fn, args: step.args } as Parameters<typeof pub.simulateContract>[0];
          try {
            await pub.simulateContract({ ...call, account });
          } catch {
            return "not-due"; // not due (or no longer possible): leave it, the next run tries again
          }
          orderTx++;
          await send("order", step.tag, call);
          return sent.at(-1)?.error ? "failed" : "sent";
        },
        skip,
      });
    } catch {
      skip("orders-read-failed"); // a read error still returns the report of the steps above
    }
  } else skip("orders-not-deployed");

  // A database outage still fails the run (HTTP 500, as before), after the order step has had its turn.
  if (buysFailed) return json({ error: "Could not load plans.", bot: account.address, sent, skipped }, 500);
  return json({ bot: account.address, sent, skipped });
}
