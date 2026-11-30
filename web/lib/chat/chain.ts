import { createPublicClient, erc20Abi, http, type Abi, type ContractFunctionParameters } from "viem";
import { baseSepolia } from "viem/chains";
import { factoryAbi, lendingAdapterAbi, mockFeedAbi, payrollAbi, routerAbi, vaultAbi } from "../abis.ts";
import { ADDR, ASSETS, ZERO, type Address, type Asset } from "../contracts.ts";
import { feesFrom } from "./fees.ts";
import { earnFeeNow } from "./buildCalls.ts";
import type { Holding, Snapshot } from "./summary.ts";

/**
 * Server only: reads one wallet's balances, loans and plans from Base Sepolia for the chat read
 * tools, with view calls only (never a transaction). The same contract reads usePortfolio makes in
 * the browser, in one multicall. Addresses stay here; summary.ts turns this into symbol-only text.
 *
 * All or nothing: a read that failed must never look like a zero balance, no loan, no plan or no price
 * to the model. If one read that decides a number fails, the whole snapshot is read once more, and then
 * fails, and the assistant is told the balances could not be read. Only reads that apply are made (no
 * vault reads without a vault, no loan reads for an invest-only asset), so every one of them must work.
 */

type ReadResult = { status: "success"; result: unknown } | { status: "failure"; error: Error };
/** The two calls this file makes, injectable for tests. */
export type ChainClient = {
  readContract: (call: { address: Address; abi: Abi; functionName: string; args: readonly unknown[] }) => Promise<unknown>;
  multicall: (p: { contracts: readonly ContractFunctionParameters[]; allowFailure: true }) => Promise<readonly ReadResult[]>;
};

/** Both attempts together. The route's 60 s limit also has to hold a model turn of up to 50 s. */
export const READ_BUDGET_MS = 8_000;
const ATTEMPTS = 2;

const realClient = () =>
  createPublicClient({ chain: baseSepolia, transport: http(process.env.NEXT_PUBLIC_RPC_URL || "https://sepolia.base.org", { timeout: 4_000, retryCount: 0 }) }) as unknown as ChainClient;

/** Says which read failed, never an address: this line is logged. */
const unreadable = (what: string) => new Error(`chain could not be read: ${what}`);

export async function readSnapshot(wallet: Address, o: { client?: ChainClient; pauseMs?: number; budgetMs?: number } = {}): Promise<Snapshot> {
  const client = o.client ?? realClient();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outOfTime = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(unreadable("out of time")), o.budgetMs ?? READ_BUDGET_MS);
  });
  const attempts = async () => {
    for (let n = 1; ; n++) {
      try {
        return await readOnce(wallet, client);
      } catch (e) {
        if (n >= ATTEMPTS) throw e;
        await new Promise((r) => setTimeout(r, o.pauseMs ?? 250));
      }
    }
  };
  try {
    return await Promise.race([attempts(), outOfTime]);
  } finally {
    clearTimeout(timer);
  }
}

/** One attempt. Values of two attempts are never mixed. */
async function readOnce(wallet: Address, client: ChainClient): Promise<Snapshot> {
  const vault = await client.readContract({ address: ADDR.factory, abi: factoryAbi as Abi, functionName: "vaultOf", args: [wallet] }).catch(() => undefined);
  // Only the zero address itself means "no vault".
  if (typeof vault !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(vault)) throw unreadable("vaultOf");
  const v = vault as Address;
  const hasVault = v !== ZERO;

  const names: string[] = [];
  const calls: unknown[] = [];
  const ask = (name: string, address: Address, abi: unknown, functionName: string, args: readonly unknown[] = []) => {
    names.push(name);
    calls.push({ address, abi, functionName, args });
  };
  const lends = (a: Asset) => a.borrowable && hasVault;
  for (const a of ASSETS) {
    const s = a.symbol;
    ask(`${s} price`, a.feed, mockFeedAbi, "latestRoundData");
    ask(`${s} wallet`, a.token, erc20Abi, "balanceOf", [wallet]);
    ask(`${s} plan`, ADDR.router, routerAbi, "planOf", [wallet, a.token]);
    if (hasVault) ask(`${s} idle`, a.token, erc20Abi, "balanceOf", [v]);
    if (a.borrowable) ask(`${s} liquidity`, a.adapter, lendingAdapterAbi, "availableLiquidity");
    if (!lends(a)) continue;
    ask(`${s} collateral`, a.adapter, lendingAdapterAbi, "collateralOf", [v]);
    ask(`${s} debt`, a.adapter, lendingAdapterAbi, "debtOf", [v]);
    ask(`${s} maxDebt`, a.adapter, lendingAdapterAbi, "maxDebt", [v]);
    ask(`${s} health`, a.adapter, lendingAdapterAbi, "healthFactor", [v]);
    ask(`${s} fee`, v, vaultAbi, "borrowFeeOf", [a.token]);
  }
  ask("wallet USDC", ADDR.usdc, erc20Abi, "balanceOf", [wallet]);
  ask("yield adapter", ADDR.factory, factoryAbi, "yieldAdapter");
  // Optional: unread, the deployment file's value is used (lib/chat/fees.ts).
  ask("payroll fee", ADDR.payroll, payrollAbi, "sipFeeBps");
  ask("router fee", ADDR.router, routerAbi, "sipFeeBps");
  ask("borrow fee", ADDR.factory, factoryAbi, "borrowFeeBps");
  ask("earn fee", ADDR.factory, factoryAbi, "earnFeeBps");
  if (hasVault) {
    ask("vault USDC", ADDR.usdc, erc20Abi, "balanceOf", [v]);
    ask("borrow cap", v, vaultAbi, "borrowCapBps");
    ask("earning balance", v, vaultAbi, "earningBalance");
    ask("earning principal", v, vaultAbi, "earnPrincipal");
    ask("earning fee", v, vaultAbi, "earnFeeOwed");
    ask("earning fee time", v, vaultAbi, "earnFeeUpdatedAt");
  }

  const res = await client.multicall({ contracts: calls as readonly ContractFunctionParameters[], allowFailure: true }).catch(() => {
    throw unreadable("multicall");
  });
  const got = new Map<string, unknown>();
  names.forEach((name, i) => {
    const r = res[i];
    if (r?.status === "success" && r.result !== undefined) got.set(name, r.result);
  });
  /** A value that must have been read. There is no default: a missing one fails the attempt. */
  const need = <T>(name: string): T => {
    if (!got.has(name)) throw unreadable(name);
    return got.get(name) as T;
  };

  const holdings: Holding[] = ASSETS.map((asset) => {
    const s = asset.symbol;
    const round = need<readonly [bigint, bigint, bigint, bigint, bigint]>(`${s} price`);
    // The contracts refuse such a price too. Here it would show a holding as worth nothing.
    if (round[1] <= 0n) throw unreadable(`${s} price is not above zero`);
    const plan = need<readonly [Address, bigint, number, number, number]>(`${s} plan`);
    const lend = lends(asset);
    return {
      asset,
      price: round[1],
      priceUpdatedAt: round[3],
      idle: hasVault ? need<bigint>(`${s} idle`) : 0n,
      wallet: need<bigint>(`${s} wallet`),
      collateral: lend ? need<bigint>(`${s} collateral`) : 0n,
      debt: lend ? need<bigint>(`${s} debt`) : 0n,
      maxDebt: lend ? need<bigint>(`${s} maxDebt`) : 0n,
      health: lend ? need<bigint>(`${s} health`) : undefined,
      // The one optional read: it is in no number the assistant shows, and unread it is undefined, not 0.
      liquidity: got.get(`${s} liquidity`) as bigint | undefined,
      recurring: plan[1] > 0n ? { usdcPerBuy: plan[1], interval: plan[2], nextBuyAt: plan[3] } : undefined,
      fee: lend ? need<bigint>(`${s} fee`) : 0n,
    };
  });
  const principal = hasVault ? need<bigint>("earning principal") : 0n;
  const fees = feesFrom({ payrollSip: got.get("payroll fee"), routerSip: got.get("router fee"), borrow: got.get("borrow fee"), earn: got.get("earn fee") });
  return {
    fees,
    earnAvailable: need<Address>("yield adapter") !== ZERO,
    earning: {
      balance: hasVault ? need<bigint>("earning balance") : 0n,
      principal,
      feeOwed: hasVault ? earnFeeNow(need<bigint>("earning fee"), principal, BigInt(need<number>("earning fee time")), fees.earn, Math.floor(Date.now() / 1000)) : 0n,
    },
    hasVault,
    walletUsdc: need<bigint>("wallet USDC"),
    vaultUsdc: hasVault ? need<bigint>("vault USDC") : 0n,
    // 5000 is the default every new vault starts with.
    borrowCapBps: BigInt(hasVault ? need<number>("borrow cap") : 5000),
    holdings,
  };
}
