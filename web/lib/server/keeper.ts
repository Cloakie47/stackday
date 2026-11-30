import { keeperSteps, type KeeperStep, type Order } from "../orders.ts";

/**
 * The trigger bot's decisions, kept pure so they can be unit tested (keeper.test.ts).
 *
 * The contracts let anyone trigger a due recurring buy (SipRouter.executePlan) or a due payday
 * (Payroll.runSchedule), but they can only ever do what the person or employer set up: that amount,
 * that asset, into that person's own vault, within their price limit. The bot just presses the
 * button on time. It holds no user funds; its wallet only pays gas.
 */

export type PlanState = {
  usdcPerBuy: bigint;
  nextBuyAt: number;
  /** USDC the user still allows SipRouter to take. A plan's "how long" lives here. */
  allowance: bigint;
  walletUsdc: bigint;
};

export type PlanDecision = "run" | "not-due" | "cancelled" | "finished" | "no-usdc";

export function planDecision(p: PlanState, now: number): PlanDecision {
  if (p.usdcPerBuy === 0n) return "cancelled";
  if (p.nextBuyAt > now) return "not-due";
  if (p.allowance < p.usdcPerBuy) return "finished";
  if (p.walletUsdc < p.usdcPerBuy) return "no-usdc";
  return "run";
}

export type ScheduleState = {
  active: boolean;
  nextPayAt: number;
  total: bigint;
  employerBalance: bigint;
};

export type ScheduleDecision = "run" | "paused" | "not-due" | "underfunded";

export function scheduleDecision(s: ScheduleState, now: number): ScheduleDecision {
  if (!s.active) return "paused";
  if (s.nextPayAt > now) return "not-due";
  if (s.employerBalance < s.total) return "underfunded";
  return "run";
}

export type GiftState = { status: number; expiresAt: number };

export type GiftDecision = "refund" | "not-pending" | "not-expired";

/**
 * Gift boxes (src/GiftBox.sol): a box still pending (status 1) at or after its expiry can be
 * refunded by anyone, and the USDC can only ever go back to its sender. The bot presses that button.
 */
export function giftDecision(g: GiftState, now: number): GiftDecision {
  if (g.status !== 1) return "not-pending";
  if (now < g.expiresAt) return "not-expired";
  return "refund";
}

/** Most gift boxes one run reads, newest first (ids run 1 to nextId - 1). */
export const MAX_GIFTS_PER_RUN = 1000;
/** Boxes read per multicall. */
export const GIFT_READ_CHUNK = 100;

export type GiftStepDeps = {
  nextId(): Promise<bigint>;
  /** giftOf for each id, in the same order. */
  giftsOf(ids: bigint[]): Promise<GiftState[]>;
  /** Simulates and sends refundExpired(id); reports its own failures. */
  refund(id: bigint): Promise<void>;
  skip(why: string): void;
};

/**
 * The keeper's gift step: read the newest boxes in chunks and refund every pending box that has
 * expired. Returns the ids it tried to refund. The contract re-checks everything on the refund.
 */
export async function refundExpiredGifts(deps: GiftStepDeps, now: number): Promise<bigint[]> {
  const nextId = await deps.nextId();
  const ids: bigint[] = [];
  for (let id = nextId - 1n; id >= 1n && ids.length < MAX_GIFTS_PER_RUN; id--) ids.push(id);
  const tried: bigint[] = [];
  for (let i = 0; i < ids.length; i += GIFT_READ_CHUNK) {
    const chunk = ids.slice(i, i + GIFT_READ_CHUNK);
    const gifts = await deps.giftsOf(chunk);
    for (let j = 0; j < chunk.length; j++) {
      const d = giftDecision({ status: Number(gifts[j].status), expiresAt: Number(gifts[j].expiresAt) }, now);
      if (d === "refund") {
        tried.push(chunk[j]);
        await deps.refund(chunk[j]);
      } else if (d === "not-expired") deps.skip("gift-not-expired");
    }
  }
  return tried;
}

/** Most transactions one run may send, so a backlog cannot drain the bot's gas in one go. */
export const MAX_TX_PER_RUN = 25;

/** The cron call must carry the shared secret Vercel sends (Authorization: Bearer <CRON_SECRET>). */
export function cronAuthorized(header: string | null, secret: string | undefined): boolean {
  if (!secret || secret.length < 16 || !header) return false;
  const expected = `Bearer ${secret}`;
  if (header.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < header.length; i++) diff |= header.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/**
 * The trigger bot's own check: Vercel's CRON_SECRET, or KEEPER_SECRET. KEEPER_SECRET opens nothing but
 * /api/keeper, so the GitHub workflow that calls it every 15 minutes never holds the secret that also
 * starts the paid research runs. Neither counts when it is not set.
 */
export const keeperAuthorized = (header: string | null, env: Record<string, string | undefined>): boolean =>
  cronAuthorized(header, env.CRON_SECRET) || cronAuthorized(header, env.KEEPER_SECRET);

/** Order states read per multicall when scanning every order id (stateOf is a small read). */
export const STATE_READ_CHUNK = 500;
/** Full orders read per multicall, for live orders only. */
export const ORDER_READ_CHUNK = 50;
/** Most order transactions one run sends, inside the run's overall MAX_TX_PER_RUN. */
export const MAX_ORDER_TX_PER_RUN = 10;

export type AttemptResult = "sent" | "failed" | "not-due" | "stop";

export type OrderStepDeps = {
  nextId(): Promise<bigint>;
  /** LimitOrders.stateOf for these ids, in the same order (1 Open, 2 Reached are live). */
  statesOf(ids: bigint[]): Promise<number[]>;
  /** The full orders (state, legs, sold legs) for these ids, in the same order. */
  ordersOf(ids: bigint[]): Promise<Order[]>;
  /**
   * Simulates one step and sends it only if the simulation passes: "sent", "failed" (sent but did not succeed),
   * "not-due" (the simulation failed, nothing sent), or "stop" (out of time or transaction budget).
   */
  attempt(step: KeeperStep): Promise<AttemptResult>;
  skip(why: string): void;
  /** Where in the list of live orders this run starts (any integer; it wraps). Rotates between runs. */
  start: number;
};

/** The live orders in the order this run tries them: the whole list, starting at `start` and wrapping round. */
export function rotate<T>(list: T[], start: number): T[] {
  if (list.length === 0) return list;
  const k = ((start % list.length) + list.length) % list.length;
  return [...list.slice(k), ...list.slice(0, k)];
}

/**
 * The keeper's limit order step (src/LimitOrders.sol, issue #109). It scans EVERY order id (only the small
 * stateOf read), keeps the live ones (Open, or a take profit whose target was reached), and tries them from a
 * starting point that moves on every run, so cheap spam orders can delay a real order by a run or two but never
 * push it out of reach. For each live order it tries what the order allows (fill a limit order; latch a take
 * profit, then sell each unsold part). Whether an order is really due is decided by the contract in the
 * simulation (oracle gate, the owner's floor, wallet and approval), never here. A take profit whose latch fails
 * is not tried further this run. Stops as soon as an attempt says "stop". Returns how many transactions were sent.
 */
export async function runDueOrders(deps: OrderStepDeps): Promise<number> {
  const nextId = await deps.nextId();
  const all: bigint[] = [];
  for (let id = 1n; id < nextId; id++) all.push(id);
  const live: bigint[] = [];
  for (let i = 0; i < all.length; i += STATE_READ_CHUNK) {
    const chunk = all.slice(i, i + STATE_READ_CHUNK);
    const states = await deps.statesOf(chunk);
    chunk.forEach((id, j) => {
      if (states[j] === 1 || states[j] === 2) live.push(id);
      else deps.skip("order-not-live");
    });
  }
  const ordered = rotate(live, deps.start);
  let sent = 0;
  for (let i = 0; i < ordered.length; i += ORDER_READ_CHUNK) {
    const orders = await deps.ordersOf(ordered.slice(i, i + ORDER_READ_CHUNK));
    for (const o of orders) {
      const steps = keeperSteps(o);
      if (steps.length === 0) {
        deps.skip("order-not-live");
        continue;
      }
      for (const step of steps) {
        const r = await deps.attempt(step);
        if (r === "stop") {
          deps.skip("order-run-limit");
          return sent;
        }
        if (r === "sent") sent++;
        else if (r === "failed") deps.skip(`order-${step.fn}-failed`);
        else {
          deps.skip(`order-${step.fn}-not-due`);
          if (step.fn === "latch") break; // target not reached: its parts cannot sell yet
        }
      }
    }
  }
  return sent;
}
