import { erc20Abi } from "viem";
import { mockSellDeskAbi, vaultAbi } from "../abis.ts";
import {
  HIGH_CAP_BPS,
  LEVELS,
  MAX_BUY_SLIPPAGE_BPS,
  PLAN_SLIPPAGE_BPS,
  activePlans,
  approvalIfNeeded,
  borrowCalls,
  buysFor,
  cancelPlanCall,
  createVaultCall,
  investCall,
  legOf,
  lockCalls,
  minOutAfterSlippage,
  repayApprovalAmount,
  repayCalls,
  routerApprovalCalls,
  setPlanCall,
  MIN_RECURRING_USDC,
  withdrawCall,
} from "../actions.ts";
import { isUnlimited } from "../planAllowance.ts";
import { splitRepay } from "../basket.ts";
import { vaultBatch } from "../batch.ts";
import { BRAND } from "../brand.ts";
import deployment from "../deployment.json" with { type: "json" };
import { ADDR, ASSETS, GIFT_BOX, MAX_UINT, ZERO, type Address, type Asset } from "../contracts.ts";
import { FILE_FEES, type FeeBps } from "./fees.ts";
import { assetForUsdc, assetValue, fmtAssetExact, fmtHealth, fmtPct, fmtPrice, fmtUsdc, parseAmount, parseUsdc, shortAddr, WAD } from "../format.ts";
import { buildCreateCalls } from "../gifts/calls.ts";
import { amountProblem, expiryFrom, oneStockMix, ratiosToBps, type MixLeg } from "../gifts/mix.ts";
import { DEFAULT_SLOT, nextSlot, slotLabel } from "../slots.ts";
import type { Position } from "../usePortfolio.ts";
import type { Call } from "../useTx.ts";
import { CARD_CAP_UNITS, SEND_CAP_UNITS, type Intent } from "./intent.ts";
import { confirmSuffixOf, idSuffixOf } from "./recipient.ts";

/**
 * Turns a validated intent into the exact calls the Invest and Borrow pages make (shared helpers in
 * lib/actions.ts), plus the card that shows them. Pure: every input is passed in, nothing is read here.
 *
 * - The card rows and the calls come from the same numbers in one function, so they cannot disagree.
 * - The receiver is the connected wallet (`ctx.me`) or its own vault, except for a gift or a send,
 *   whose one recipient address was resolved in the browser (usePlan: a Stackday ID with exactly one
 *   match, or the one address the person typed) and is the only extra address the allowlist accepts.
 * - minOut comes from the on-chain oracle quote and the slippage setting, never from the model.
 * - Each asset's own decimals are used everywhere; nothing assumes 8.
 * - checkCalls() refuses any call to, or address argument for, anything outside the allowlist.
 */

export const CARD_TTL_SEC = 120;
export const CARD_CAP_LABEL = `${fmtUsdc(CARD_CAP_UNITS, 0)} test USDC`;
export const SEND_CAP_LABEL = `${fmtUsdc(SEND_CAP_UNITS, 0)} test USDC`;

export type PositionLike = Pick<Position, "asset" | "price" | "idle" | "wallet" | "collateral" | "debt" | "fee" | "liquidity" | "transfersPaused" | "recurring">;

/** Who a gift or send goes to, resolved in the browser (lib/chat/usePlan.ts). */
export type RecipientInfo =
  | {
      ok: true;
      /** True for a raw address the person typed; false for a Stackday ID or username. */
      typed: boolean;
      wallet: Address;
      uid?: string | null;
      username?: string | null;
      /** The recipient's own Stackday vault (factory.vaultOf), if they have one. */
      vault?: Address;
    }
  | { ok: false; reason: string };

export type BuildContext = {
  /** The connected wallet. The only receiver most calls may name. */
  me: Address;
  /** Fees read from the contracts (lib/chat/fees.ts). Missing: the deployment file's values. */
  fees?: FeeBps;
  vault?: Address;
  /** The vault's address before it exists (factory.predictVault). */
  predictedVault?: Address;
  positions: PositionLike[];
  borrowCapBps: bigint;
  walletUsdc: bigint;
  /** USDC the person allowed the SipRouter to take. */
  routerAllowance: bigint;
  /** USDC the person allowed their vault to take (repayments, earning). */
  vaultUsdcAllowance: bigint;
  /** Allowances of the intent's asset: to the vault (lock from wallet) and to the sell desk. */
  assetAllowance: { toVault: bigint; toDesk: bigint };
  /** On-chain reads: SipRouter.quoteAtOracle for a buy, the sell desk's spread and USDC reserve for a sell. */
  quotes: { oracleOut?: bigint; deskSpreadBps?: bigint; deskReserve?: bigint };
  nowSec: number;
  /** Idle USDC in the vault (not earning). */
  vaultUsdc?: bigint;
  /** USDC earning interest: balance with interest, principal put in, Stackday earn fee owed now. */
  earning?: { balance: bigint; principal: bigint; feeOwed: bigint };
  /** factory.yieldAdapter(). Zero or unknown means earning is not available. */
  yieldAdapter?: Address;
  /** Gift or send recipient, resolved in the browser. */
  recipient?: RecipientInfo;
  /** Gift reads: USDC allowance to the GiftBox, the surprise mix picked in the browser, research ready. */
  gift?: { allowance: bigint; surprise?: MixLeg[]; researchReady?: boolean };
  /** Reads that failed, by name (usePortfolio, usePlan). A card that depends on one is refused. */
  unread?: ReadonlySet<string>;
};

export type Row = { label: string; value: string };

/** Where the money on a card ends up. */
export type Destination = {
  kind: "own_vault" | "own_wallet" | "recipient" | "none";
  address?: Address;
  name?: string;
  id?: string;
  /** Sends and gifts: what the person must type before Confirm is enabled (compare without case). The last 6 hex chars of a typed address, else the last 4 characters of the Stackday ID (`id`). */
  confirmSuffix?: string;
};

export type Plan = {
  ok: true;
  action: Intent["action"];
  title: string;
  /** One plain sentence, for example "You buy $5.00 of NVIDIA at $182.40 each". */
  headline: string;
  /** Where the money ends up. */
  destination: Destination;
  /** Loan health factor before and after, for borrow, repay, lock and unlock (null = no loan). */
  health?: { before: number | null; after: number | null };
  rows: Row[];
  /** Stackday fee line, always shown. */
  fee: string;
  /** The connected wallet (kept for compatibility; see destination for where money goes). */
  receiver: Address;
  receiverLabel: string;
  notes: string[];
  calls: Call[];
  /** USDC moved or valued by this card, checked against the cap. */
  usdcValue: bigint;
  doneMessage: string;
  expiresAt: number;
  /** After a recurring plan is saved, let the trigger bot know (as the Invest page does). */
  registerKeeper?: Address;
  /**
   * On a sell: the most the person could borrow against the same asset instead (`usdc`, the "you could
   * borrow against it instead" note), and `offer`, the largest amount a Mid risk borrow card accepts
   * right now (0 if none). Only used for the "Borrow instead" option chip.
   */
  borrowInstead?: { asset: string; usdc: bigint; offer: bigint };
  /** On a gift: the recipient's Stackday ID or username as asked, so the card can show their name. */
  giftRecipient?: string;
};
export type Refusal = { ok: false; reason: string };
export type BuildResult = Plan | Refusal;

const refuse = (reason: string): Refusal => ({ ok: false, reason });
/** A USDC amount in full: at least cents, and every further decimal it has. What is shown is what is sent. */
export const exactUsdc = (v: bigint) => fmtUsdc(v, 6).replace(/(\.\d\d\d*?)0+$/, "$1");
const usd = (v: bigint) => `${exactUsdc(v)} USDC`;
/** Every decimal: a card never shows less (or more) than its calls move. */
const amt = (v: bigint, a: Asset) => `${fmtAssetExact(v, a.decimals)} ${a.symbol}`;
/** Dollars for a USDC amount (6 decimals), for plain-language card lines, for example "$5.00". */
const dollars = (v: bigint) => "$" + exactUsdc(v);
/** A price for one token, to the cent. */
const price2 = (v: bigint) => "$" + fmtUsdc(v);
/** Price of one whole token in USDC units, from a USDC amount and the tokens it buys or sells for. */
const perToken = (usdcUnits: bigint, tokenUnits: bigint, a: Asset) => (tokenUnits > 0n ? (usdcUnits * 10n ** BigInt(a.decimals)) / tokenUnits : 0n);
const RISK_LABEL = { low: "Low", mid: "Mid", high: "High" } as const;
const ownVault = (ctx: BuildContext): Destination => ({ kind: "own_vault", address: ctx.vault ?? ctx.predictedVault });
const ownWallet = (ctx: BuildContext): Destination => ({ kind: "own_wallet", address: ctx.me });

export const assetBySymbol = (symbol: string) => ASSETS.find((a) => a.symbol === symbol);

/** Health (WAD) a level keeps: borrowing pct% of the liquidation limit leaves health 100 / pct. */
export const minHealthFor = (risk: keyof typeof RISK_LABEL) => (100n * WAD) / LEVELS.find((l) => l.key === risk)!.pct;

/** Health factor as a number (2 decimals of precision kept), or null when there is no loan. */
export function healthNumber(pos: Pick<PositionLike, "asset" | "price">, collateral: bigint, debt: bigint): number | null {
  if (debt <= 0n || !pos.price) return null;
  const maxDebt = (assetValue(collateral, pos.price, pos.asset.decimals) * pos.asset.lltv) / WAD;
  return Number((maxDebt * 10_000n) / debt) / 10_000;
}

/**
 * Earn fee owed right now: the stored amount plus what built up since it was last updated, the same
 * maths as EmployeeVault._accrueEarnFee.
 */
export function earnFeeNow(owed: bigint, principal: bigint, updatedAt: bigint, bps: bigint, nowSec: number): bigint {
  if (bps === 0n || principal === 0n || updatedAt === 0n || BigInt(nowSec) <= updatedAt) return owed;
  return owed + (principal * bps * (BigInt(nowSec) - updatedAt)) / (10_000n * 365n * 86_400n);
}

/** What to add to "your wallet has too little": USDC waiting in the vault, if any. */
const idleNote = (ctx: BuildContext) => (ctx.vault && (ctx.vaultUsdc ?? 0n) > 0n ? ` Your vault has ${usd(ctx.vaultUsdc!)} idle: withdraw it to your wallet first to use it.` : "");

/** Assets free to sell or withdraw from the vault: idle, plus locked only when there is no loan on it. */
const freeInVault = (p: PositionLike) => (p.debt > 0n ? p.idle : p.idle + p.collateral);

function resolveAmount(params: { amount: string; unit: "percent" | "tokens" | "usdc" }, pos: PositionLike): bigint | string {
  const a = pos.asset;
  const free = freeInVault(pos);
  let out: bigint;
  if (params.unit === "percent") {
    const bps = parseAmount(params.amount, 2); // "50" -> 5000, "12.5" -> 1250
    if (bps <= 0n || bps > 10_000n) return "The percent must be between 0 and 100.";
    out = (free * bps) / 10_000n;
  } else if (params.unit === "tokens") {
    out = parseAmount(params.amount, a.decimals);
  } else {
    if (!pos.price) return `There is no price for ${a.name} right now.`;
    const want = parseUsdc(params.amount);
    out = assetForUsdc(want, pos.price, a.decimals);
    if (assetValue(out, pos.price, a.decimals) < want) out += 1n;
  }
  const wallet = pos.wallet > 0n ? ` Your wallet has ${amt(pos.wallet, a)}.` : "";
  if (params.unit !== "percent" && out <= 0n) return "Enter an amount above zero.";
  if (out <= 0n)
    return pos.debt > 0n && pos.collateral > 0n
      ? `You have no free ${a.name} in your vault: ${amt(pos.collateral, a)} is locked for your loan. Repay first to free it.${wallet}`
      : `You have no ${a.name} in your vault.${wallet}`;
  if (out > free) {
    return pos.debt > 0n && pos.collateral > 0n
      ? `Only ${amt(free, a)} is free. The other ${amt(pos.collateral, a)} is locked for your loan: repay first to take it out.${wallet}`
      : `You have ${amt(free, a)} in your vault, less than ${amt(out, a)}.${wallet}`;
  }
  return out;
}

/** Every address a chat card may call, and every address argument it may contain besides the wallet. */
function allowlist(ctx: BuildContext) {
  const contracts = new Set([ADDR.usdc, ADDR.router, ADDR.factory, ADDR.sellDesk, ...(GIFT_BOX ? [GIFT_BOX] : []), ...ASSETS.map((a) => a.token)].map((x) => x.toLowerCase()));
  if (ctx.vault) contracts.add(ctx.vault.toLowerCase());
  if (ctx.predictedVault) contracts.add(ctx.predictedVault.toLowerCase());
  return contracts;
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

/**
 * Last check before a card is shown: each call goes to an allowlisted contract, and every address in
 * its arguments is an allowlisted contract, the connected wallet, or one of `extra` (the one resolved
 * recipient of a gift or send). Returns the first problem found.
 */
export function checkCalls(calls: Call[], ctx: BuildContext, extra: readonly Address[] = []): string | null {
  const ok = allowlist(ctx);
  const me = ctx.me.toLowerCase();
  const others = new Set(extra.map((x) => x.toLowerCase()));
  const walk = (v: unknown): string | null => {
    if (typeof v === "string" && ADDRESS_RE.test(v)) {
      const l = v.toLowerCase();
      return ok.has(l) || l === me || others.has(l) ? null : v;
    }
    if (Array.isArray(v)) {
      for (const x of v) {
        const bad = walk(x);
        if (bad) return bad;
      }
    }
    return null;
  };
  for (const c of calls) {
    if (!ok.has(c.address.toLowerCase())) return `call to an address outside the allowlist (${c.label})`;
    const bad = walk(c.args ?? []);
    if (bad) return `an address outside the allowlist in "${c.label}"`;
  }
  return null;
}

/** Actions with no card limit: they only lower risk or bring money back to the person's own wallet. */
const UNCAPPED: ReadonlySet<Intent["action"]> = new Set(["repay", "unlock", "withdraw", "stop_earning", "cancel_plan"]);

/** The most a card of this action may move, or undefined for no limit. */
export const capFor = (action: Intent["action"]): bigint | undefined => (action === "send" ? SEND_CAP_UNITS : UNCAPPED.has(action) ? undefined : CARD_CAP_UNITS);

function finish(plan: Omit<Plan, "ok" | "expiresAt" | "receiver">, ctx: BuildContext, extra: readonly Address[] = []): BuildResult {
  const cap = capFor(plan.action);
  if (cap !== undefined && plan.usdcValue > cap)
    return refuse(plan.action === "send" ? `A send from chat can move at most ${SEND_CAP_LABEL}. Use a smaller amount.` : `A chat card can move at most ${CARD_CAP_LABEL}. Use a smaller amount, or the page itself.`);
  const problem = checkCalls(plan.calls, ctx, extra);
  if (problem) return refuse(`Stopped for safety: ${problem}.`);
  return { ok: true, receiver: ctx.me, expiresAt: ctx.nowSec + CARD_TTL_SEC, ...plan };
}

function buy(params: { asset: string; usdc: string }, ctx: BuildContext): BuildResult {
  const a = assetBySymbol(params.asset);
  if (!a) return refuse("That asset is not available.");
  const usdc = parseUsdc(params.usdc);
  if (usdc <= 0n) return refuse("Enter an amount above zero.");
  if (usdc > ctx.walletUsdc) return refuse(`Your wallet has ${usd(ctx.walletUsdc)}, less than ${usd(usdc)}.${idleNote(ctx)}`);
  const quote = ctx.quotes.oracleOut;
  if (!quote || quote <= 0n) return refuse(`There is no oracle price for ${a.name} right now. Try again later.`);
  const minOut = minOutAfterSlippage(quote, MAX_BUY_SLIPPAGE_BPS);
  // Same rule as the Invest page (lib/planAllowance.ts): with plans running, the approval adds this buy
  // on top of what they need and the buy spends it at once; with no plan, it is exactly this buy.
  const plans = activePlans(ctx.positions);
  const hasPlans = plans.length > 0;
  const unlimited = isUnlimited(ctx.routerAllowance);
  const { calls } = routerApprovalCalls(ctx.routerAllowance, plans, { kind: "buyOnce", usdc }, [investCall(a, usdc, minOut)], `Allow ${BRAND.name} to take the USDC`);
  const price = perToken(usdc, quote, a);
  return finish(
    {
      action: "buy",
      title: `Buy ${a.name}`,
      headline: `You buy ${dollars(usdc)} of ${a.name} at ${price2(price)} each`,
      destination: ownVault(ctx),
      rows: [
        { label: "You buy", value: `${dollars(usdc)} of ${a.name} at ${price2(price)} each` },
        { label: "You get about", value: amt(quote, a) },
        { label: "At least", value: `${amt(minOut, a)} (${fmtPct(MAX_BUY_SLIPPAGE_BPS)} slippage floor)` },
        { label: "Paid from", value: `${usd(usdc)} in your wallet` },
      ],
      fee: "None: one-time buys are free.",
      receiverLabel: "Goes into your own vault, controlled only by your wallet",
      notes: [
        "Bought assets land in your vault as free, not locked.",
        ...(hasPlans && !unlimited ? [`The approval becomes ${usd(ctx.routerAllowance + usdc)}: the ${usd(ctx.routerAllowance)} your recurring buys may still take, plus this buy.`] : []),
      ],
      calls,
      usdcValue: usdc,
      doneMessage: `Bought. The ${a.name} is in your vault.`,
    },
    ctx,
  );
}

const INTERVAL_DAYS = { weekly: 7, every_2_weeks: 14, every_4_weeks: 28 } as const;
const INTERVAL_LABEL = { weekly: "every week", every_2_weeks: "every 2 weeks", every_4_weeks: "every 4 weeks" } as const;

function recurring(params: { asset: string; usdc: string; every: keyof typeof INTERVAL_DAYS; weeks: number }, ctx: BuildContext): BuildResult {
  const a = assetBySymbol(params.asset);
  if (!a) return refuse("That asset is not available.");
  const perBuy = parseUsdc(params.usdc);
  if (perBuy <= 0n) return refuse("Enter an amount above zero.");
  if (perBuy < MIN_RECURRING_USDC) return refuse("A recurring buy needs at least $5 each time.");
  const days = INTERVAL_DAYS[params.every];
  const count = buysFor(params.weeks, days);
  if (count <= 0) return refuse("Choose how many weeks the plan runs.");
  const total = perBuy * BigInt(count);
  if (total > CARD_CAP_UNITS)
    return refuse(`That plan is ${usd(total)} in total (${count} buys). A chat card can set up at most ${CARD_CAP_LABEL}: use fewer weeks, a smaller amount, or the Invest page.`);
  const SIP_FEE_BPS = (ctx.fees ?? FILE_FEES).sip;
  const feePerBuy = (perBuy * SIP_FEE_BPS) / 10_000n;
  const first = nextSlot(DEFAULT_SLOT.day, DEFAULT_SLOT.time, ctx.nowSec);
  const pos = ctx.positions.find((p) => p.asset.symbol === a.symbol);
  // The approval is SET to what every plan needs for these weeks, never added (issue #108).
  const plans = activePlans(ctx.positions);
  const others = plans.filter((p) => p.key !== a.symbol).length;
  const { calls, next: approved } = routerApprovalCalls(
    ctx.routerAllowance,
    plans,
    { kind: "set", key: a.symbol, usdcPerBuy: perBuy, interval: days * 86400, weeks: params.weeks },
    [setPlanCall(a, perBuy, days * 86400, PLAN_SLIPPAGE_BPS, first)],
  );
  // A chat card never sets up more than its cap, counting every plan the shared approval covers.
  if (approved > CARD_CAP_UNITS)
    return refuse(
      `Your recurring buys share one approval. With this plan it would be ${usd(approved)}, over ${CARD_CAP_LABEL}, the most a chat card can set up. Use the Invest page, or stop the other plan first.`,
    );
  return finish(
    {
      action: "recurring_buy",
      title: `Recurring buy: ${a.name}`,
      headline: `You buy ${dollars(perBuy)} of ${a.name} ${INTERVAL_LABEL[params.every]}, ${count} times`,
      destination: ownVault(ctx),
      rows: [
        { label: "Each buy", value: `${usd(perBuy)} from your wallet, ${INTERVAL_LABEL[params.every]}` },
        { label: "Buys", value: others > 0 ? `${count} planned, ${usd(total)} in total` : `${count}, ${usd(total)} in total, then it stops` },
        ...(others > 0 ? [{ label: "Approval after", value: `${usd(approved)}, for all your recurring buys together` }] : []),
        { label: "First buy", value: `${slotLabel(DEFAULT_SLOT.day, DEFAULT_SLOT.time)} New York time` },
        { label: "Slippage limit", value: fmtPct(PLAN_SLIPPAGE_BPS) },
      ],
      fee: `${fmtPct(SIP_FEE_BPS)} on each buy: ${usd(feePerBuy)} per buy, ${usd(feePerBuy * BigInt(count))} in total.`,
      receiverLabel: "Each buy goes into your own vault, controlled only by your wallet",
      notes: [
        ...(pos?.recurring ? [`This replaces your current ${a.name} plan.`] : []),
        others > 0
          ? `Your plans share one approval, so your ${others === 1 ? "other plan also runs" : `${others} other plans also run`} ${params.weeks} more weeks: the approval for all recurring buys is set to ${usd(approved)}. You can cancel any time.`
          : "The approval is set to exactly these buys. You can cancel any time.",
      ],
      calls,
      usdcValue: total,
      doneMessage: "Recurring plan saved.",
      registerKeeper: a.token,
    },
    ctx,
  );
}

function cancel(params: { asset: string }, ctx: BuildContext): BuildResult {
  const a = assetBySymbol(params.asset);
  if (!a) return refuse("That asset is not available.");
  const pos = ctx.positions.find((p) => p.asset.symbol === a.symbol);
  if (!pos?.recurring) return refuse(`You have no recurring plan for ${a.name}.`);
  return finish(
    {
      action: "cancel_plan",
      title: `Stop the ${a.name} plan`,
      headline: `You stop the ${a.name} recurring buy`,
      destination: { kind: "none" },
      rows: [{ label: "Plan", value: `${usd(pos.recurring.usdcPerBuy)} per buy into ${a.name}` }],
      fee: "None.",
      receiverLabel: "Nothing is sent anywhere",
      notes: ["No more buys run for this plan. What you already bought stays in your vault.", "The recurring buy approval is lowered by this plan's part first."],
      // Lower the shared approval by this plan's part (to 0 for the last plan) before cancelling.
      calls: routerApprovalCalls(ctx.routerAllowance, activePlans(ctx.positions), { kind: "cancel", key: a.symbol }, [cancelPlanCall(a)]).calls,
      usdcValue: 0n,
      doneMessage: "Recurring plan cancelled.",
    },
    ctx,
  );
}

/** "You could borrow against it instead": the most the person could borrow against this asset at their vault cap. */
function borrowInstead(pos: PositionLike, cap: bigint): bigint {
  if (!pos.asset.borrowable || !pos.price) return 0n;
  const value = assetValue(pos.idle + pos.collateral, pos.price, pos.asset.decimals);
  const limit = (((value * pos.asset.lltv) / WAD) * cap) / 10_000n;
  return limit > pos.debt ? limit - pos.debt : 0n;
}

/** A USDC amount (6 decimals) floored to cents, as the plain decimal text an intent carries: 3.5 -> "3.50". */
export function usdcText(units: bigint): string {
  const c = units / 10_000n;
  return `${c / 100n}.${String(c % 100n).padStart(2, "0")}`;
}

/**
 * The largest USDC amount, to the cent and at most one card, that a borrow card against this asset at
 * `risk` accepts right now: the level's share of the liquidation limit (capped by the vault's own cap;
 * High raises the cap to 65% as borrow() does), a 1% buffer for interest, what the market can lend, and
 * the card cap. The same borrow() below decides. 0 when none does (no price, nothing held, invest only).
 */
export function maxBorrowAt(pos: PositionLike, ctx: BuildContext, risk: "low" | "mid" | "high"): bigint {
  const a = pos.asset;
  if (!a.borrowable || !pos.price) return 0n;
  const levelBps = LEVELS.find((l) => l.key === risk)!.pct * 100n;
  let limitBps = levelBps < ctx.borrowCapBps ? levelBps : ctx.borrowCapBps;
  if (risk === "high" && ctx.borrowCapBps < HIGH_CAP_BPS) limitBps = HIGH_CAP_BPS;
  const held = pos.collateral + (pos.transfersPaused ? 0n : pos.idle + pos.wallet);
  const maxDebt = (((assetValue(held, pos.price, a.decimals) * a.lltv) / WAD) * limitBps) / 10_000n;
  const room = (maxDebt * 100n) / 101n;
  let usdc = room > pos.debt ? room - pos.debt : 0n;
  if (usdc > CARD_CAP_UNITS) usdc = CARD_CAP_UNITS;
  if (pos.liquidity !== undefined && usdc > pos.liquidity) usdc = pos.liquidity;
  usdc = (usdc / 10_000n) * 10_000n;
  // Rounding of the collateral can make the estimate a hair too high: step down until borrow() accepts it.
  for (let i = 0; i < 8 && usdc >= 10_000n; i++) {
    if (borrow({ asset: a.symbol, usdc: usdcText(usdc), risk }, ctx).ok) return usdc;
    usdc = ((usdc * 98n) / 100n / 10_000n) * 10_000n;
  }
  return 0n;
}

/** For the "Borrow instead" chip on a sell card: the most a Mid risk borrow card accepts right now. */
const midRiskOffer = (pos: PositionLike, ctx: BuildContext) => maxBorrowAt(pos, ctx, "mid");

/** Idle USDC in the vault to the connected wallet. Not capped: it is the person's own money coming home. */
function withdrawUsdc(params: { amount: string; unit: "percent" | "tokens" | "usdc" }, ctx: BuildContext): BuildResult {
  if (!ctx.vault) return refuse("You have no vault yet, so there is no USDC in it to take out.");
  const idle = ctx.vaultUsdc ?? 0n;
  if (idle <= 0n) return refuse("There is no idle USDC in your vault. USDC that is earning interest comes back with stop earning.");
  let amount: bigint;
  if (params.unit === "percent") {
    const bps = parseAmount(params.amount, 2);
    if (bps <= 0n || bps > 10_000n) return refuse("The percent must be between 0 and 100.");
    amount = (idle * bps) / 10_000n;
  } else amount = parseUsdc(params.amount);
  if (amount <= 0n) return refuse("Enter an amount above zero.");
  if (amount > idle) return refuse(`Your vault has ${usd(idle)} idle, less than ${usd(amount)}. Your wallet has ${usd(ctx.walletUsdc)}.`);
  return finish(
    {
      action: "withdraw",
      title: "Withdraw USDC",
      headline: `You take ${usd(amount)} out of your vault to your wallet`,
      destination: ownWallet(ctx),
      rows: [
        { label: "Take out", value: usd(amount) },
        { label: "Idle in your vault after", value: usd(idle - amount) },
      ],
      fee: "None.",
      receiverLabel: "Goes to your wallet",
      notes: [],
      calls: [{ label: "Withdraw USDC to your wallet", address: ctx.vault, abi: vaultAbi, functionName: "withdraw", args: [ADDR.usdc, amount, ctx.me] }],
      usdcValue: amount,
      doneMessage: "USDC sent to your wallet.",
    },
    ctx,
  );
}

function withdrawOrSell(kind: "sell" | "withdraw", params: { asset: string; amount: string; unit: "percent" | "tokens" | "usdc" }, ctx: BuildContext): BuildResult {
  if (kind === "withdraw" && params.asset === "USDC") return withdrawUsdc(params, ctx);
  const a = assetBySymbol(params.asset);
  if (!a) return refuse("That asset is not available.");
  if (!ctx.vault) return refuse("You have no vault yet, so there is nothing to take out.");
  const pos = ctx.positions.find((p) => p.asset.symbol === a.symbol);
  if (!pos) return refuse("That asset is not available.");
  if (pos.transfersPaused) return refuse(`Transfers of ${a.name} are paused right now.`);
  if (!pos.price) return refuse(`There is no price for ${a.name} right now.`);
  const amount = resolveAmount(params, pos);
  if (typeof amount === "string") return refuse(amount);
  const value = assetValue(amount, pos.price, a.decimals);
  const out = withdrawCall(ctx.vault, a, amount, ctx.me);

  if (kind === "withdraw") {
    return finish(
      {
        action: "withdraw",
        title: `Withdraw ${a.name}`,
        headline: `You take ${amt(amount, a)} (${a.name}) out of your vault to your wallet`,
        destination: ownWallet(ctx),
        rows: [
          { label: "Take out", value: amt(amount, a) },
          { label: "Worth about", value: `${usd(value)} at the test price` },
        ],
        fee: "None.",
        receiverLabel: "Goes to your wallet",
        notes: [],
        calls: [out],
        usdcValue: value,
        doneMessage: `${a.name} sent to your wallet.`,
      },
      ctx,
    );
  }

  const spread = ctx.quotes.deskSpreadBps;
  const reserve = ctx.quotes.deskReserve;
  if (spread === undefined || reserve === undefined) return refuse("Could not read the sell desk right now. Try again.");
  // Same maths as MockSellDesk.quote: the oracle value less the desk's fixed spread.
  const expected = (value * (10_000n - spread)) / 10_000n;
  const minUsdcOut = (value * (10_000n - spread - MAX_BUY_SLIPPAGE_BPS)) / 10_000n;
  if (expected <= 0n) return refuse("That amount is too small to sell.");
  if (expected > reserve) return refuse(`The testnet sell desk holds only ${usd(reserve)} right now. Try a smaller amount.`);
  const calls: Call[] = [
    out,
    ...approvalIfNeeded(a.token, ADDR.sellDesk, amount, ctx.assetAllowance.toDesk, `Allow the sell desk to take your ${a.name}`),
    { label: `Sell ${a.name} for USDC to your wallet`, address: ADDR.sellDesk, abi: mockSellDeskAbi, functionName: "swapExactStockForUsdc", args: [a.token, amount, minUsdcOut, ctx.me] },
  ];
  const instead = ctx.unread?.has("borrowCap") ? 0n : borrowInstead(pos, ctx.borrowCapBps);
  return finish(
    {
      action: "sell",
      title: `Sell ${a.name}`,
      headline: `You sell ${amt(amount, a)} (${a.name}) for about ${dollars(expected)}`,
      destination: ownWallet(ctx),
      rows: [
        { label: "You sell", value: `${amt(amount, a)} (${a.name}) at ${price2(perToken(value, amount, a))} each` },
        { label: "You get about", value: `${dollars(expected)} (${usd(expected)} to your wallet)` },
        { label: "At least", value: `${usd(minUsdcOut)} (${fmtPct(MAX_BUY_SLIPPAGE_BPS)} slippage floor)` },
      ],
      fee: `No ${BRAND.name} fee. The mock sell desk pays the test price less ${fmtPct(spread)}.`,
      receiverLabel: "USDC goes to your wallet",
      notes: [
        ...(instead > 0n ? [`You could borrow against it instead: up to ${usd(instead)} against your ${a.name} at your vault's safety cap, and keep the position.`] : []),
        "Testnet: a MOCK sell desk stands in for a real exchange route.",
      ],
      calls,
      usdcValue: value,
      doneMessage: `Sold. The USDC is in your wallet.`,
      ...(instead > 0n ? { borrowInstead: { asset: a.symbol, usdc: instead, offer: midRiskOffer(pos, ctx) } } : {}),
    },
    ctx,
  );
}

function borrow(params: { asset: string; usdc: string; risk: "low" | "mid" | "high" }, ctx: BuildContext): BuildResult {
  const a = assetBySymbol(params.asset);
  if (!a) return refuse("That asset is not available.");
  if (!a.borrowable) return refuse(`${a.name} is invest only: there is no lending market to borrow against it.`);
  const vault = ctx.vault ?? ctx.predictedVault;
  if (!vault) return refuse("Could not find your vault address. Try again.");
  const pos = ctx.positions.find((p) => p.asset.symbol === a.symbol);
  if (!pos?.price) return refuse(`There is no price for ${a.name} right now.`);
  const usdc = parseUsdc(params.usdc);
  if (usdc <= 0n) return refuse("Enter an amount above zero.");
  if (pos.liquidity !== undefined && usdc > pos.liquidity) return refuse(`The ${a.name} market can lend only ${usd(pos.liquidity)} right now.`);

  const level = LEVELS.find((l) => l.key === params.risk)!;
  const levelBps = level.pct * 100n;
  const debtAfter = pos.debt + usdc;
  // Collateral needed so the loan stays inside `limitBps` of the liquidation limit, rounded up, with a
  // 1% buffer: interest keeps building on an open loan until the transaction lands.
  const target = debtAfter + debtAfter / 100n;
  const collateralFor = (limitBps: bigint) => {
    const value = (target * 10_000n * WAD + limitBps * a.lltv - 1n) / (limitBps * a.lltv);
    let tokens = assetForUsdc(value, pos.price!, a.decimals);
    while (assetValue(tokens, pos.price!, a.decimals) < value) tokens += 1n;
    return tokens;
  };
  // The vault's own cap is the person's earlier choice; High raises it to 65% only when needed (as on the Borrow page).
  let raiseCap = false;
  let limitBps = levelBps < ctx.borrowCapBps ? levelBps : ctx.borrowCapBps;
  if (params.risk === "high" && ctx.borrowCapBps < HIGH_CAP_BPS && collateralFor(limitBps) > pos.collateral) {
    raiseCap = true;
    limitBps = HIGH_CAP_BPS;
  }
  const needed = collateralFor(limitBps);
  const extra = needed > pos.collateral ? needed - pos.collateral : 0n;
  const free = pos.transfersPaused ? 0n : pos.idle + pos.wallet;
  if (extra > free)
    return refuse(
      `At ${RISK_LABEL[params.risk]} risk, borrowing ${usd(usdc)} needs ${amt(needed, a)} locked; you have ${amt(pos.collateral, a)} locked and ${amt(free, a)} free. Borrow less or add more ${a.name}.`,
    );
  const collateralAfter = pos.collateral + extra;
  const maxDebtAfter = (assetValue(collateralAfter, pos.price, a.decimals) * a.lltv) / WAD;
  const healthAfter = (maxDebtAfter * WAD) / debtAfter;
  // Refuse, not warn, below the chosen level (guardrail 5).
  if (healthAfter < minHealthFor(params.risk)) return refuse(`That would leave health at ${fmtHealth(healthAfter)}, below your ${RISK_LABEL[params.risk]} risk level.`);
  const liquidationPrice = (pos.price * debtAfter) / maxDebtAfter;
  const dropPct = 100n - (liquidationPrice * 100n) / pos.price;

  const fromIdle = extra < pos.idle ? extra : pos.idle;
  const fromWallet = extra - fromIdle;
  const steps: Call[] = [];
  if (!ctx.vault) steps.push(createVaultCall(ctx.me));
  if (extra > 0n) steps.push(...lockCalls(vault, a, fromIdle, fromWallet, approvalIfNeeded(a.token, vault, fromWallet, ctx.assetAllowance.toVault, `Allow your vault to take your ${a.name}`)));
  steps.push(...borrowCalls(vault, [{ asset: a, usdc }], ctx.me, raiseCap));
  const problem = checkCalls(steps, ctx);
  if (problem) return refuse(`Stopped for safety: ${problem}.`);
  return finish(
    {
      action: "borrow",
      title: `Borrow against ${a.name}`,
      headline: `You borrow ${dollars(usdc)} USDC against ${a.name}`,
      destination: ownWallet(ctx),
      health: { before: healthNumber(pos, pos.collateral, pos.debt), after: healthNumber(pos, collateralAfter, debtAfter) },
      rows: [
        { label: "Borrow", value: usd(usdc) },
        ...(extra > 0n ? [{ label: "Lock first", value: `${amt(extra, a)}${fromWallet > 0n ? ` (${amt(fromWallet, a)} from your wallet)` : ""}` }] : []),
        { label: "Loan after", value: usd(debtAfter) },
        { label: "Health after", value: `${fmtHealth(healthAfter)} (${RISK_LABEL[params.risk]} risk keeps it at ${fmtHealth(minHealthFor(params.risk))} or more)` },
        { label: "Liquidation price", value: `$${fmtPrice(liquidationPrice)} per ${a.symbol} (now $${fmtPrice(pos.price)}, a ${dropPct}% fall)` },
        ...(raiseCap ? [{ label: "Vault safety cap", value: "Raised to 65% (your High risk choice)" }] : []),
      ],
      fee:
        (ctx.fees ?? FILE_FEES).borrow > 0n
          ? `${fmtPct((ctx.fees ?? FILE_FEES).borrow)} a year on the loan, paid when you repay. You receive the full amount. The lending market also charges variable interest.`
          : `No ${BRAND.name} fee. You receive the full amount. The lending market charges its own variable interest.`,
      receiverLabel: "USDC goes to your wallet",
      notes: ["If prices fall far enough, part of the collateral can be sold to repay the loan. Not investment advice."],
      calls: vaultBatch(vault, steps, `Borrow ${usd(usdc)} against your ${a.name}`),
      usdcValue: usdc,
      doneMessage: "Borrowed. The USDC is in your wallet.",
    },
    ctx,
  );
}

/** The lowest health across some loans (null when none of them has debt). */
function lowestHealth(items: { pos: PositionLike; debt: bigint }[]): number | null {
  const hs = items.map((x) => healthNumber(x.pos, x.pos.collateral, x.debt)).filter((h): h is number => h !== null);
  return hs.length ? Math.min(...hs) : null;
}

function repay(params: { asset: string; usdc: string; all: boolean }, ctx: BuildContext): BuildResult {
  if (!ctx.vault) return refuse("You have no loan to repay.");
  const loans = ctx.positions.filter((p) => p.asset.borrowable && p.debt > 0n);
  const scope = params.asset === "every_loan" ? loans : loans.filter((p) => p.asset.symbol === params.asset);
  if (!scope.length) return refuse(params.asset === "every_loan" ? "You have no loan to repay." : `You have no loan against ${assetBySymbol(params.asset)?.name ?? params.asset}.`);
  const owed = scope.reduce((s, p) => s + p.debt + p.fee, 0n);
  if (owed === 0n) return refuse("You owe nothing on that loan, so there is nothing to repay.");
  const wanted = params.all ? owed : parseUsdc(params.usdc);
  if (wanted <= 0n) return refuse("Enter an amount above zero.");
  const all = params.all || wanted >= owed;
  let parts: { asset: Asset; usdc: bigint }[];
  if (all) parts = scope.map((p) => ({ asset: p.asset, usdc: p.debt + p.fee }));
  else if (scope.length === 1) parts = [{ asset: scope[0].asset, usdc: wanted }];
  else {
    const borrowable = ctx.positions.filter((p) => p.asset.borrowable);
    const split = splitRepay(wanted, borrowable.map((p) => legOf(p)), ctx.borrowCapBps);
    parts = borrowable.map((p, i) => ({ asset: p.asset, usdc: split[i] }));
  }
  const total = parts.reduce((s, p) => s + p.usdc, 0n);
  if (total > ctx.walletUsdc) return refuse(`Your wallet has ${usd(ctx.walletUsdc)}; this repayment needs ${usd(total)}.${idleNote(ctx)}`);
  const approve = repayApprovalAmount(total, all);
  const steps = [...approvalIfNeeded(ADDR.usdc, ctx.vault, approve, ctx.vaultUsdcAllowance, "Allow your vault to take the USDC"), ...repayCalls(ctx.vault, parts, all)];
  const problem = checkCalls(steps, ctx);
  if (problem) return refuse(`Stopped for safety: ${problem}.`);
  const fees = scope.reduce((s, p) => s + p.fee, 0n);
  // Health after: the fee is paid first, then the rest lowers the loan.
  const after = scope.map((p) => {
    const paid = parts.find((x) => x.asset.symbol === p.asset.symbol)?.usdc ?? 0n;
    const toLoan = paid > p.fee ? paid - p.fee : 0n;
    return { pos: p, debt: all || toLoan >= p.debt ? 0n : p.debt - toLoan };
  });
  const name = params.asset === "every_loan" ? "your loans" : `your ${scope[0].asset.name} loan`;
  return finish(
    {
      action: "repay",
      title: all ? "Repay in full" : "Repay part of your loan",
      headline: all ? `You repay ${name} in full, about ${dollars(total)} USDC` : `You repay ${dollars(total)} USDC of ${name}`,
      destination: ownVault(ctx),
      // Without every price the health is not known, so none is shown.
      ...(scope.every((p) => p.price) ? { health: { before: lowestHealth(scope.map((p) => ({ pos: p, debt: p.debt }))), after: lowestHealth(after) } } : {}),
      rows: [
        { label: "You pay", value: `${all ? "about " : ""}${usd(total)} from your wallet` },
        { label: "Owed now", value: usd(owed) },
        ...(fees > 0n ? [{ label: `${BRAND.name} fee owed`, value: `${usd(fees)} (paid first)` }] : []),
        { label: "Owed after", value: all ? "0 USDC" : usd(owed > total ? owed - total : 0n) },
      ],
      fee:
        fees > 0n || (ctx.fees ?? FILE_FEES).borrow > 0n
          ? `${fmtPct((ctx.fees ?? FILE_FEES).borrow)} a year on the loan, built up so far and paid first. Included above.`
          : `No ${BRAND.name} fee.`,
      receiverLabel: "Paid from your wallet into your own vault's loan",
      notes: all ? ["Repaying all also covers interest that builds up until the transaction lands."] : [],
      calls: vaultBatch(ctx.vault, steps, all ? "Repay every loan" : "Repay your loans"),
      usdcValue: total,
      doneMessage: all ? "Loan fully repaid." : "Repayment made.",
    },
    ctx,
  );
}

/** "@maria (SD-7KQ2M9XA)", "SD-7KQ2M9XA", or a short address with a name if the address has a profile. */
function whoLabel(r: Extract<RecipientInfo, { ok: true }>): string {
  const name = r.username ? `@${r.username}` : null;
  if (!r.typed) return name && r.uid ? `${name} (${r.uid})` : (name ?? r.uid ?? shortAddr(r.wallet));
  return name ? `${shortAddr(r.wallet)} (${name})` : shortAddr(r.wallet);
}

/** Every address in deployment.json, whatever it is: tokens, feeds, adapters, markets, the vault code, the deployer. */
const DEPLOYED: ReadonlySet<string> = (() => {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "string" && ADDRESS_RE.test(v)) out.add(v.toLowerCase());
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(deployment);
  return out;
})();
/** Nobody's: what is sent to a burn address or a precompile is gone. */
const NOBODY = /^0x(?:0{38}[0-9a-f]{2}|0{36}dead|dead000000000000000042069420694206942069)$/;

/** Gifts and sends never go to the person themselves, to a contract of the app or to nobody. */
function badDestination(dest: Address, ctx: BuildContext): string | null {
  const l = dest.toLowerCase();
  if (l === ZERO.toLowerCase()) return "That is the zero address. Nothing can be sent there.";
  if (l === ctx.me.toLowerCase() || l === ctx.vault?.toLowerCase() || l === ctx.predictedVault?.toLowerCase()) return "That is your own wallet or vault. Sends go to someone else.";
  if (NOBODY.test(l)) return "Nobody owns that address: what is sent there is gone.";
  if (DEPLOYED.has(l)) return `That address belongs to ${BRAND.name} (a contract or its own account), not to a person. Sends go to a person's wallet.`;
  if (allowlist(ctx).has(l)) return `That is a ${BRAND.name} contract, not a person. Sends go to a person's wallet.`;
  return null;
}

const NO_UID = "That person has no Stackday ID to check, so nothing was prepared. Ask them for their ID or wallet address.";
const BOX_TEXT = { one_stock: "one stock", my_mix: "your mix", surprise: "surprise", research_pick: "research pick" } as const;
const BOX_HEADLINE = { one_stock: "a one-stock gift box", my_mix: "a gift box of your mix", surprise: "a surprise gift box", research_pick: "a research pick gift box" } as const;

/** The person's own holdings by value (top 6), as a gift mix. */
function myMix(ctx: BuildContext): MixLeg[] | string {
  const held = ctx.positions
    .filter((p) => p.price && p.idle + p.collateral > 0n)
    .map((p) => ({ token: p.asset.token, value: assetValue(p.idle + p.collateral, p.price!, p.asset.decimals) }))
    .filter((x) => x.value > 0n)
    .sort((a, b) => (b.value > a.value ? 1 : b.value < a.value ? -1 : 0))
    .slice(0, 6);
  if (!held.length) return "You hold nothing yet to copy as your mix. Ask for one stock, a surprise or a research pick instead.";
  const r = ratiosToBps(held.map((x) => ({ token: x.token, ratio: Number(x.value) })));
  return r.ok ? r.value : r.error;
}

function gift(params: { recipient_id: string; usdc: string; box: keyof typeof BOX_TEXT; asset?: string }, ctx: BuildContext): BuildResult {
  if (!GIFT_BOX) return refuse("Gift boxes are not deployed on this network.");
  const r = ctx.recipient;
  if (!r) return refuse("Could not look up who the gift is for. Try again.");
  if (!r.ok) return refuse(r.reason);
  if (r.typed) return refuse("A gift box goes to a Stackday ID or username.");
  if (!r.uid) return refuse(NO_UID);
  const bad = badDestination(r.wallet, ctx);
  if (bad) return refuse(bad);
  const amount = parseUsdc(params.usdc);
  const problem = amountProblem(amount, ctx.walletUsdc);
  if (problem) return refuse(problem);
  let mix: MixLeg[] | "research";
  let what: string;
  if (params.box === "one_stock") {
    const a = params.asset ? assetBySymbol(params.asset) : undefined;
    if (!a) return refuse("Which stock should the box hold? Say the asset too.");
    mix = oneStockMix(a.token);
    what = a.name;
  } else if (params.box === "my_mix") {
    const m = myMix(ctx);
    if (typeof m === "string") return refuse(m);
    mix = m;
    what = m.map((l) => `${ASSETS.find((a) => a.token.toLowerCase() === l.token.toLowerCase())?.name ?? "?"} ${l.weightBps / 100}%`).join(", ");
  } else if (params.box === "surprise") {
    if (!ctx.gift?.surprise?.length) return refuse("Could not pick a surprise mix right now. Try again.");
    mix = ctx.gift.surprise;
    what = "A surprise mix of 2 to 4 assets, picked in your browser";
  } else {
    if (!ctx.gift?.researchReady) return refuse("There is no approved research to pick from yet. Ask for another box.");
    mix = "research";
    what = `Picked from the newest approved ${BRAND.name} research when they open it`;
  }
  let calls: Call[];
  try {
    calls = buildCreateCalls({ giftBox: GIFT_BOX, usdc: ADDR.usdc, sender: ctx.me, recipient: r.wallet, amount, expiresAt: expiryFrom(ctx.nowSec, 30), mix, allowance: ctx.gift?.allowance ?? 0n }) as Call[];
  } catch (e) {
    return refuse(e instanceof Error ? e.message : "Could not prepare the gift.");
  }
  const who = whoLabel(r);
  return finish(
    {
      action: "gift",
      title: "Send a gift box",
      headline: `You send ${BOX_HEADLINE[params.box]} of ${usd(amount)} to ${who}`,
      destination: { kind: "recipient", address: r.wallet, ...(r.username ? { name: `@${r.username}` } : {}), id: r.uid, confirmSuffix: idSuffixOf(r.uid) },
      rows: [
        { label: "To", value: who },
        { label: "Amount", value: `${usd(amount)} from your wallet` },
        { label: "Box", value: BOX_TEXT[params.box] },
        { label: "Holds", value: what },
        { label: "Expires", value: "In 30 days, then it goes back to you" },
      ],
      fee: "None: gifts have no fee.",
      receiverLabel: "Waits in the gift box until they open it, then buys into their own vault",
      notes: ["You can take the gift back until it is opened. Add a message from the Gifts page if you like."],
      calls,
      usdcValue: amount,
      doneMessage: "Gift sent. It waits in the gift box until they open it.",
      giftRecipient: params.recipient_id,
    },
    ctx,
    [r.wallet],
  );
}

function send(
  params: { to: { kind: "id"; id: string } | { kind: "typed_address" }; asset: string; amount: string; unit: "tokens" | "usdc"; from: "wallet" | "vault" | "auto" },
  ctx: BuildContext,
): BuildResult {
  const r = ctx.recipient;
  if (!r) return refuse("Could not look up who this is for. Try again.");
  if (!r.ok) return refuse(r.reason);
  if ((params.to.kind === "typed_address") !== r.typed) return refuse("Who this is for changed. Ask again.");
  if (!r.typed && !r.uid) return refuse(NO_UID);
  const who = whoLabel(r);
  const isUsdc = params.asset === "USDC";
  const a = isUsdc ? undefined : assetBySymbol(params.asset);
  if (!isUsdc && !a) return refuse("That asset is not available.");
  // USDC goes to the person's wallet; an asset goes into their own Stackday vault, or straight to a typed address.
  let dest: Address;
  if (isUsdc || r.typed) dest = r.wallet;
  else if (r.vault && r.vault !== ZERO) dest = r.vault;
  else return refuse(`${who} has no ${BRAND.name} vault yet, so an asset cannot be sent to them. You can send USDC or a gift box instead.`);
  const bad = badDestination(dest, ctx);
  if (bad) return refuse(bad);
  if (params.from === "vault" && !ctx.vault) return refuse("You have no vault yet. Send from your wallet instead.");

  // Where it comes from: what the person said, else the vault if it alone has enough free, else the wallet.
  const source = (need: bigint, inVault: bigint, inWallet: bigint): "wallet" | "vault" | null => {
    if (params.from !== "wallet" && ctx.vault && inVault >= need) return "vault";
    return params.from !== "vault" && inWallet >= need ? "wallet" : null;
  };
  const where = params.from === "auto" ? "" : ` in your ${params.from}`;
  let from: "wallet" | "vault" | null;
  let units: bigint;
  let value: bigint;
  let call: Call;
  let what: string;
  if (isUsdc) {
    units = parseUsdc(params.amount);
    if (units <= 0n) return refuse("Enter an amount above zero.");
    if (units > SEND_CAP_UNITS) return refuse(`A send from chat can move at most ${SEND_CAP_LABEL}. Use a smaller amount.`);
    const idle = ctx.vault ? (ctx.vaultUsdc ?? 0n) : 0n;
    from = source(units, idle, ctx.walletUsdc);
    if (!from) return refuse(`That needs ${usd(units)}${where}. Your wallet has ${usd(ctx.walletUsdc)} and your vault has ${usd(idle)} idle.${params.from === "auto" ? " A send uses one of them, not both." : ""}`);
    value = units;
    what = usd(units);
    call =
      from === "wallet"
        ? { label: `Send USDC to ${who}`, address: ADDR.usdc, abi: erc20Abi, functionName: "transfer", args: [dest, units] }
        : { label: `Send USDC from your vault to ${who}`, address: ctx.vault!, abi: vaultAbi, functionName: "withdraw", args: [ADDR.usdc, units, dest] };
  } else {
    const asset = a!;
    const pos = ctx.positions.find((p) => p.asset.symbol === asset.symbol);
    if (!pos?.price) return refuse(`There is no price for ${asset.name} right now.`);
    if (pos.transfersPaused) return refuse(`Transfers of ${asset.name} are paused right now.`);
    // The cap on the exact value, before it is rounded to USDC's 6 decimals.
    const price = pos.price;
    const overCap = (u: bigint) => u * price > SEND_CAP_UNITS * 10n ** BigInt(asset.decimals + 2);
    if (params.unit === "tokens") units = parseAmount(params.amount, asset.decimals);
    else {
      const want = parseUsdc(params.amount);
      units = assetForUsdc(want, pos.price, asset.decimals);
      // Rounded up to at least what was asked, unless that would pass the send cap: then down.
      if (units > 0n && assetValue(units, pos.price, asset.decimals) < want && !overCap(units + 1n)) units += 1n;
    }
    if (units <= 0n) return refuse("Enter an amount above zero.");
    if (overCap(units)) return refuse(`A send from chat can move at most ${SEND_CAP_LABEL}. Use a smaller amount.`);
    const free = ctx.vault ? freeInVault(pos) : 0n;
    from = source(units, free, pos.wallet);
    if (!from) {
      const locked = pos.debt > 0n && pos.collateral > 0n ? ` Another ${amt(pos.collateral, asset)} is locked for your loan: repay first to free it.` : "";
      if (pos.wallet === 0n && free === 0n && !locked) return refuse(`You have no ${asset.name} in your wallet or your vault. Buy some first, for example: /buy $${asset.symbol.replace(/^m/, "")} 5$`);
      return refuse(`That needs ${amt(units, asset)}${where}. Your wallet has ${amt(pos.wallet, asset)} and your vault has ${amt(free, asset)} free.${locked}`);
    }
    value = assetValue(units, pos.price, asset.decimals);
    what = `${amt(units, asset)} (${asset.name})`;
    call =
      from === "wallet"
        ? { label: `Send ${asset.name} to ${who}`, address: asset.token, abi: erc20Abi, functionName: "transfer", args: [dest, units] }
        : { label: `Send ${asset.name} from your vault to ${who}`, address: ctx.vault!, abi: vaultAbi, functionName: "withdraw", args: [asset.token, units, dest] };
  }
  const notes = r.typed
    ? [
        "Sends cannot be undone. Check the full address.",
        ...(isUsdc ? [] : [`The tokens go straight to that address and leave ${BRAND.name}: they do not land in a ${BRAND.name} vault.`]),
      ]
    : ["Sends cannot be undone.", ...(isUsdc ? [] : ["It lands in their own vault as free, not locked."])];
  return finish(
    {
      action: "send",
      title: isUsdc ? "Send USDC" : `Send ${a!.name}`,
      headline: `You send ${what} to ${who}`,
      destination: {
        kind: "recipient",
        address: dest,
        ...(r.username ? { name: `@${r.username}` } : {}),
        ...(r.uid ? { id: r.uid } : {}),
        confirmSuffix: r.typed ? confirmSuffixOf(dest) : idSuffixOf(r.uid!),
      },
      rows: [
        { label: "To", value: r.typed ? dest : who },
        { label: "Amount", value: what },
        ...(isUsdc ? [] : [{ label: "Worth about", value: `${usd(value)} at the test price` }]),
        { label: "From", value: from === "wallet" ? "Your wallet" : "Your vault" },
      ],
      fee: "None.",
      receiverLabel: r.typed ? "Goes to the address you typed" : isUsdc ? `Goes to ${who}'s wallet` : `Goes into ${who}'s own vault`,
      notes,
      calls: [call],
      usdcValue: value,
      doneMessage: `Sent to ${who}.`,
    },
    ctx,
    [dest],
  );
}

function earn(params: { usdc: string }, ctx: BuildContext): BuildResult {
  if (!ctx.yieldAdapter || ctx.yieldAdapter.toLowerCase() === ZERO.toLowerCase()) return refuse("Earning interest is not available on this network right now.");
  const vault = ctx.vault ?? ctx.predictedVault;
  if (!vault) return refuse("Could not find your vault address. Try again.");
  const amount = parseUsdc(params.usdc);
  if (amount <= 0n) return refuse("Enter an amount above zero.");
  const idle = ctx.vault ? (ctx.vaultUsdc ?? 0n) : 0n;
  const fromVault = amount < idle ? amount : idle;
  const fromWallet = amount - fromVault;
  if (fromWallet > ctx.walletUsdc) return refuse(`That needs ${usd(amount)}. Your vault has ${usd(idle)} idle and your wallet has ${usd(ctx.walletUsdc)}.`);
  const calls: Call[] = [];
  if (!ctx.vault) calls.push(createVaultCall(ctx.me));
  calls.push(...approvalIfNeeded(ADDR.usdc, vault, fromWallet, ctx.vaultUsdcAllowance, "Allow your vault to take the USDC"));
  calls.push({ label: "Start earning interest", address: vault, abi: vaultAbi, functionName: "earn", args: [amount] });
  const now = ctx.earning?.balance ?? 0n;
  return finish(
    {
      action: "earn",
      title: "Earn interest on USDC",
      headline: `You put ${usd(amount)} to work earning interest`,
      destination: ownVault(ctx),
      rows: [
        { label: "Put to work", value: usd(amount) },
        ...(fromVault > 0n ? [{ label: "From your vault", value: usd(fromVault) }] : []),
        ...(fromWallet > 0n ? [{ label: "From your wallet", value: usd(fromWallet) }] : []),
        { label: "Earning after", value: `about ${usd(now + amount)}` },
      ],
      fee: (ctx.fees ?? FILE_FEES).earn > 0n ? `${fmtPct((ctx.fees ?? FILE_FEES).earn)} a year of the amount earning, taken only out of the interest.` : `No ${BRAND.name} fee.`,
      receiverLabel: "Stays in your own vault's name, controlled only by your wallet",
      notes: ["Testnet: a MOCK interest venue stands in for a Morpho vault.", "Interest is variable and not guaranteed. You can take it back any time."],
      calls,
      usdcValue: amount,
      doneMessage: "Your USDC is now earning interest.",
    },
    ctx,
  );
}

function stopEarning(params: { usdc: string }, ctx: BuildContext): BuildResult {
  if (!ctx.vault) return refuse("You have nothing earning interest.");
  if (!ctx.yieldAdapter || ctx.yieldAdapter.toLowerCase() === ZERO.toLowerCase()) return refuse("Earning interest is not available on this network right now.");
  const e = ctx.earning;
  if (!e || e.balance === 0n) return refuse("You have nothing earning interest.");
  const interest = e.balance > e.principal ? e.balance - e.principal : 0n;
  const fee = e.feeOwed < interest ? e.feeOwed : interest;
  const available = e.balance - fee;
  const all = params.usdc === "all";
  let amount: bigint;
  if (all) amount = available;
  else {
    amount = parseUsdc(params.usdc);
    if (amount <= 0n) return refuse("Enter an amount above zero.");
    if (amount > available) return refuse(`You can take back up to ${usd(available)} right now (after the ${BRAND.name} fee on the interest). Say "all" to take everything.`);
  }
  return finish(
    {
      action: "stop_earning",
      title: all ? "Take all earning USDC back" : "Take earning USDC back",
      headline: all ? `You take all your earning USDC back to your wallet, about ${usd(available)} with its interest` : `You take ${usd(amount)} back from earning to your wallet`,
      destination: ownWallet(ctx),
      rows: [
        { label: "You get", value: `${all ? "about " : ""}${usd(amount)} to your wallet` },
        { label: "Earning now", value: usd(e.balance) },
        { label: "Interest so far", value: usd(interest) },
        ...(fee > 0n ? [{ label: `${BRAND.name} fee`, value: `${usd(fee)}, only out of the interest` }] : []),
        ...(all ? [] : [{ label: "Still earning after", value: `about ${usd(available - amount)}` }]),
      ],
      fee:
        fee > 0n || (ctx.fees ?? FILE_FEES).earn > 0n
          ? `${fmtPct((ctx.fees ?? FILE_FEES).earn)} a year of the amount earning, taken only out of the interest. Included above.`
          : `No ${BRAND.name} fee.`,
      receiverLabel: "Goes to your wallet",
      notes: all ? ["Interest keeps building until the transaction lands, so you may get a little more."] : [],
      calls: [{ label: all ? "Take all earning USDC back" : "Take earning USDC back", address: ctx.vault, abi: vaultAbi, functionName: "stopEarning", args: [all ? MAX_UINT : amount, ctx.me] }],
      usdcValue: amount,
      doneMessage: "USDC is back in your wallet.",
    },
    ctx,
  );
}

/**
 * Lock free assets in the vault as collateral, or unlock locked ones back to free. One vault call,
 * one signature. Only borrowable assets. An unlock that would leave a loan above the vault's own
 * safety cap is refused (the vault would refuse it too).
 */
function lockOrUnlock(kind: "lock" | "unlock", params: { asset: string; amount: string; unit: "percent" | "tokens" | "usdc" }, ctx: BuildContext): BuildResult {
  const a = assetBySymbol(params.asset);
  if (!a) return refuse("That asset is not available.");
  if (!a.borrowable) return refuse(`${a.name} is invest only: it cannot be locked as collateral.`);
  if (!ctx.vault) return refuse("You have no vault yet. Buy something first, then lock it.");
  const pos = ctx.positions.find((p) => p.asset.symbol === a.symbol);
  if (!pos?.price) return refuse(`There is no price for ${a.name} right now.`);
  const base = kind === "lock" ? pos.idle : pos.collateral;
  if (base <= 0n) return refuse(kind === "lock" ? `You have no free ${a.name} in your vault to lock.${pos.collateral > 0n ? ` ${amt(pos.collateral, a)} is locked already.` : ""}${pos.wallet > 0n ? ` Your wallet has ${amt(pos.wallet, a)}.` : ""}` : `You have no ${a.name} locked.`);
  let amount: bigint;
  if (params.unit === "percent") {
    const bps = parseAmount(params.amount, 2);
    if (bps <= 0n || bps > 10_000n) return refuse("The percent must be between 0 and 100.");
    amount = (base * bps) / 10_000n;
  } else if (params.unit === "tokens") {
    amount = parseAmount(params.amount, a.decimals);
  } else {
    const want = parseUsdc(params.amount);
    amount = assetForUsdc(want, pos.price, a.decimals);
    if (assetValue(amount, pos.price, a.decimals) < want) amount += 1n;
  }
  if (amount <= 0n) return refuse("Enter an amount above zero.");
  if (amount > base) return refuse(`You have ${amt(base, a)} ${kind === "lock" ? "free in your vault" : "locked"}, less than ${amt(amount, a)}.`);
  const value = assetValue(amount, pos.price, a.decimals);
  const collateralAfter = kind === "lock" ? pos.collateral + amount : pos.collateral - amount;
  const rows: Row[] = [
    { label: kind === "lock" ? "You lock" : "You unlock", value: `${amt(amount, a)} (${a.name}), worth about ${dollars(value)}` },
    { label: "Locked after", value: amt(collateralAfter, a) },
  ];
  if (pos.debt > 0n) {
    const maxDebtAfter = (assetValue(collateralAfter, pos.price, a.decimals) * a.lltv) / WAD;
    if (kind === "unlock" && pos.debt + pos.fee > (maxDebtAfter * ctx.borrowCapBps) / 10_000n)
      return refuse(`Unlocking that much would leave your ${a.name} loan above your vault's safety cap. Repay first, or unlock less.`);
    rows.push({ label: "Health after", value: fmtHealth((maxDebtAfter * WAD) / pos.debt) });
  }
  const call: Call = {
    label: kind === "lock" ? `Lock ${a.name} as collateral` : `Unlock ${a.name}`,
    address: ctx.vault,
    abi: vaultAbi,
    functionName: kind === "lock" ? "addCollateral" : "removeCollateral",
    args: [a.token, amount],
  };
  return finish(
    {
      action: kind,
      title: kind === "lock" ? `Lock ${a.name} as collateral` : `Unlock ${a.name}`,
      headline: `You ${kind} ${amt(amount, a)} (${a.name}), worth about ${dollars(value)}`,
      destination: ownVault(ctx),
      health: { before: healthNumber(pos, pos.collateral, pos.debt), after: healthNumber(pos, collateralAfter, pos.debt) },
      rows,
      fee: "None.",
      receiverLabel: "Stays in your own vault, controlled only by your wallet",
      notes: [
        kind === "lock"
          ? "Locked assets can back a loan. They stay yours and in your vault; unlock them any time the loan allows."
          : "Unlocked assets are free again: you can sell, withdraw or gift them.",
      ],
      calls: [call],
      usdcValue: value,
      doneMessage: kind === "lock" ? `Locked. Your ${a.name} can now back a loan.` : `Unlocked. Your ${a.name} is free again.`,
    },
    ctx,
  );
}

/** Names of the reads that a card for this intent stands on, with the words for them. */
function dependsOn(intent: Intent, ctx: BuildContext): [name: string, what: string][] {
  const of = (kind: string, what: string, symbols: string[]): [string, string][] => symbols.map((s) => [`${kind}:${s}`, `${what} ${assetBySymbol(s)?.name ?? s}`]);
  const all = ASSETS.map((a) => a.symbol);
  const allowance: [string, string] = ["allowance", "what you already allowed"];
  const vault: [string, string][] = ctx.vault ? [] : [["vault", "your vault's address"]];
  switch (intent.action) {
    case "buy":
      return [["routerAllowance", "your approval for buys"], ...of("plan", "your recurring buy of", all), ["quote", "the price"], ...vault];
    case "recurring_buy":
      return [["routerAllowance", "your approval for buys"], ...of("plan", "your recurring buy of", all), ...vault];
    case "cancel_plan":
      return of("plan", "your recurring buy of", [intent.params.asset]);
    case "sell":
      return [...of("price", "the price of", [intent.params.asset]), ["desk", "the sell desk"], allowance];
    case "withdraw":
      return intent.params.asset === "USDC" ? [] : of("price", "the price of", [intent.params.asset]);
    case "borrow":
      return [...of("price", "the price of", [intent.params.asset]), ["borrowCap", "your vault's safety cap"], ...of("liquidity", "what the market can lend against", [intent.params.asset]), allowance, ...vault];
    case "repay": {
      const loans = ctx.positions.filter((p) => p.debt > 0n && (intent.params.asset === "every_loan" || p.asset.symbol === intent.params.asset)).map((p) => p.asset.symbol);
      const split: [string, string][] = loans.length > 1 && !intent.params.all ? [...of("price", "the price of", loans), ["borrowCap", "your vault's safety cap"]] : [];
      return [...of("fee", "the fee on your loan against", loans), ...split, allowance];
    }
    case "lock":
      return of("price", "the price of", [intent.params.asset]);
    case "unlock":
      return [...of("price", "the price of", [intent.params.asset]), ["borrowCap", "your vault's safety cap"], ...of("fee", "the fee on your loan against", [intent.params.asset])];
    case "gift":
      return [allowance, ...(intent.params.box === "research_pick" ? [["research", "the research pick"] as [string, string]] : []), ...(intent.params.box === "my_mix" ? of("price", "the price of", ctx.positions.filter((p) => p.idle + p.collateral > 0n).map((p) => p.asset.symbol)) : [])];
    case "earn":
      return [["earning", "your earning position"], allowance, ...vault];
    case "stop_earning":
      return [["earning", "your earning position"]];
    case "send":
      return intent.params.asset === "USDC" ? [] : [...of("price", "the price of", [intent.params.asset]), ["recipientVault", "their vault's address"]];
  }
}

/** Intent to card and calls. Refuses instead of guessing. */
export function buildPlan(intent: Intent, ctx: BuildContext): BuildResult {
  const missing = ctx.unread?.size ? dependsOn(intent, ctx).find(([name]) => ctx.unread!.has(name)) : undefined;
  if (missing) return refuse(`${missing[1][0].toUpperCase()}${missing[1].slice(1)} could not be read right now, so nothing was prepared. Try again in a moment.`);
  switch (intent.action) {
    case "buy":
      return buy(intent.params, ctx);
    case "recurring_buy":
      return recurring(intent.params, ctx);
    case "cancel_plan":
      return cancel(intent.params, ctx);
    case "sell":
      return withdrawOrSell("sell", intent.params, ctx);
    case "withdraw":
      return withdrawOrSell("withdraw", intent.params, ctx);
    case "borrow":
      return borrow(intent.params, ctx);
    case "repay":
      return repay(intent.params, ctx);
    case "lock":
      return lockOrUnlock("lock", intent.params, ctx);
    case "unlock":
      return lockOrUnlock("unlock", intent.params, ctx);
    case "gift":
      return gift(intent.params, ctx);
    case "earn":
      return earn(intent.params, ctx);
    case "stop_earning":
      return stopEarning(intent.params, ctx);
    case "send":
      return send(intent.params, ctx);
  }
}
