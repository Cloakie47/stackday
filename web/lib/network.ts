import { fallback, http, type Transport } from "viem";
import { base, baseSepolia, type Chain } from "viem/chains";
import sepoliaDeployment from "./deployment.json" with { type: "json" };
import mainnetDeployment from "./deployment.base.json" with { type: "json" };

/**
 * The ONE place that says which network the site runs on (issue #105). Chain id, chain object, RPC
 * addresses, explorer links, deployment file and the features a network allows all come from here.
 *
 * Chosen at build time by NEXT_PUBLIC_NETWORK: unset (the default) means Base Sepolia, so nothing changes
 * for the testnet release. "base" means Base mainnet. Any other value stops the build.
 *
 * Base mainnet (issue #137) has the testnet's workflows with real assets: payroll, claim with a buy and the "every
 * payday" plan, borrow, repay, interest on idle USDC, gifts and Fairblock private pay. Buys from a wallet go through
 * aggregators, recurring buys and limit orders through CoW Protocol (each behind its build switch below), because
 * SipRouter and LimitOrders are not deployed there. Mock pages, the keeper and the chat assistant are off. Until a
 * real deployment file is in deployment.base.json the site refuses every transaction on mainnet (`deploymentProblem`).
 */

export type NetworkKey = "base-sepolia" | "base";

export type Features = {
  /** Testnet-only mock contracts: demo price page, mock exchange quote, mock sell desk, mock feed/token reads. */
  mocks: boolean;
  /** The chat assistant (dock and /api/chat). Off on mainnet (issue #108, decision 3). */
  chat: boolean;
  /** Buys from the person's own wallet through SipRouter (Invest page, Themes buys). */
  walletBuys: boolean;
  /** Recurring buys: SipRouter plans and Payroll's "every payday" plan. Out of the mainnet pilot. */
  recurringBuys: boolean;
  /** Stock gift boxes (GiftBox). */
  gifts: boolean;
  /** Private payroll through Fairblock (testnet only). */
  privatePay: boolean;
  /** The server wallet that triggers recurring buys (/api/keeper). */
  keeper: boolean;
  /**
   * One-time buys through an aggregator route the person picks (LI.FI, KyberSwap, ...), delivered straight
   * into their own vault. No Stackday contract and no Stackday fee in between. Mainnet only: aggregators do
   * not trade the testnet mock tokens.
   */
  aggregatorBuys: boolean;
  /**
   * Recurring buys as CoW Protocol TWAP orders from the person's own wallet, delivered into their vault.
   * CoW's own watch-tower places each buy; Stackday runs no trigger. Mainnet only.
   */
  cowRecurring: boolean;
  /**
   * Limit buys, limit sells and take profit as CoW Protocol limit orders from the person's own wallet (pre-signed on
   * chain, cancel any time). Mainnet only; the testnet uses the LimitOrders contract instead.
   */
  cowLimits: boolean;
};

/**
 * Extra limits the app applies on the mainnet pilot (issue #114). They are app rules only: someone calling the
 * contracts directly is not bound by them. Set at build time; the defaults are deliberately small.
 */
export type PilotLimits = {
  /** Most the app lets a wallet borrow in total, in USDC (6 decimals). NEXT_PUBLIC_PILOT_WALLET_BORROW_CAP_USDC, default 100. */
  walletDebtCapUsdc: bigint;
  /** Highest share of the liquidation line the app will borrow to, in bps. NEXT_PUBLIC_PILOT_MAX_CAP_BPS, default 5000 (the vault allows 8500). */
  maxCapBps: bigint;
  /** Kill switch for NEW risk (deposits, payroll runs, locks, borrows, buys). Withdraw, repay and claim always work. NEXT_PUBLIC_PILOT_PAUSED=true. */
  paused: boolean;
};

/** Reads the pilot limits from the build environment, refusing nonsense values (they stop the build). */
export function pilotLimits(env: { paused?: string; walletCapUsdc?: string; maxCapBps?: string }): PilotLimits {
  const cap = (env.walletCapUsdc ?? "").trim() || "100";
  if (!/^\d{1,9}$/.test(cap)) throw new Error(`NEXT_PUBLIC_PILOT_WALLET_BORROW_CAP_USDC="${env.walletCapUsdc}" must be whole USDC.`);
  const bps = Number((env.maxCapBps ?? "").trim() || "5000");
  if (!Number.isInteger(bps) || bps < 100 || bps > 8500) throw new Error(`NEXT_PUBLIC_PILOT_MAX_CAP_BPS="${env.maxCapBps}" must be 100 to 8500.`);
  const paused = (env.paused ?? "").trim().toLowerCase();
  if (paused !== "" && paused !== "true" && paused !== "false") throw new Error(`NEXT_PUBLIC_PILOT_PAUSED="${env.paused}" must be true or false.`);
  return { walletDebtCapUsdc: BigInt(cap) * 1_000_000n, maxCapBps: BigInt(bps), paused: paused === "true" };
}

export type Network = {
  key: NetworkKey;
  name: string;
  chain: Chain;
  chainId: number;
  isMainnet: boolean;
  /** Public RPC addresses, tried in order. */
  rpcUrls: readonly string[];
  explorer: string;
  /** Blockscout API for read-only lookups. */
  explorerApi: string;
  deployment: Record<string, unknown>;
  /** Oldest oracle price (seconds) a buy may be prepared with. null: no check (the testnet mock feed is moved by hand). */
  maxPriceAgeS: number | null;
  features: Features;
  /** Mainnet pilot limits; null on testnet (no extra limits). */
  pilot: PilotLimits | null;
};

const ALL_ON: Features = { mocks: true, chat: true, walletBuys: true, recurringBuys: true, gifts: true, privatePay: true, keeper: true, aggregatorBuys: false, cowRecurring: false, cowLimits: false };
/** Base mainnet: everything the deployed contracts and Fairblock support; the CoW and aggregator paths by switch. */
const MAINNET: Features = { mocks: false, chat: false, walletBuys: false, recurringBuys: true, gifts: true, privatePay: true, keeper: false, aggregatorBuys: false, cowRecurring: false, cowLimits: false };

/**
 * Mainnet buy paths that have not yet run with a real wallet are opt-in at build time (default off), so a merge
 * alone never ships them: NEXT_PUBLIC_AGGREGATOR_BUYS=true, NEXT_PUBLIC_COW_RECURRING=true and
 * NEXT_PUBLIC_COW_LIMITS=true switch them on. Anything but true, false or empty stops the build, so a typo never ships.
 */
export function pilotBuyFlags(env: { aggregator?: string; cow?: string; limits?: string }): Pick<Features, "aggregatorBuys" | "cowRecurring" | "cowLimits"> {
  const flag = (raw: string | undefined, name: string) => {
    const v = (raw ?? "").trim().toLowerCase();
    if (v !== "" && v !== "true" && v !== "false") throw new Error(`${name}="${raw}" must be true or false.`);
    return v === "true";
  };
  return {
    aggregatorBuys: flag(env.aggregator, "NEXT_PUBLIC_AGGREGATOR_BUYS"),
    cowRecurring: flag(env.cow, "NEXT_PUBLIC_COW_RECURRING"),
    cowLimits: flag(env.limits, "NEXT_PUBLIC_COW_LIMITS"),
  };
}

export const NETWORKS: Record<NetworkKey, Network> = {
  "base-sepolia": {
    key: "base-sepolia",
    name: "Base Sepolia",
    chain: baseSepolia,
    chainId: baseSepolia.id,
    isMainnet: false,
    rpcUrls: ["https://sepolia.base.org", "https://base-sepolia-rpc.publicnode.com", "https://base-sepolia.drpc.org"],
    explorer: "https://sepolia.basescan.org",
    explorerApi: "https://base-sepolia.blockscout.com",
    deployment: sepoliaDeployment as Record<string, unknown>,
    maxPriceAgeS: null,
    features: ALL_ON,
    pilot: null,
  },
  base: {
    key: "base",
    name: "Base",
    chain: base,
    chainId: base.id,
    isMainnet: true,
    rpcUrls: ["https://mainnet.base.org", "https://base-rpc.publicnode.com", "https://base.drpc.org"],
    explorer: "https://basescan.org",
    explorerApi: "https://base.blockscout.com",
    deployment: mainnetDeployment as Record<string, unknown>,
    // 26 hours, the same limit as script/DeployMainnet.s.sol. Stock feeds stop when the market closes, so
    // from Friday evening to Monday (and on US holidays) buys are refused and the salary is paid in USDC.
    maxPriceAgeS: 26 * 3600,
    // Read only for a mainnet build, so a stray variable can never change or stop a Base Sepolia build.
    features: {
      ...MAINNET,
      ...pilotBuyFlags(networkKey(process.env.NEXT_PUBLIC_NETWORK) !== "base" ? {} : {
        aggregator: process.env.NEXT_PUBLIC_AGGREGATOR_BUYS,
        cow: process.env.NEXT_PUBLIC_COW_RECURRING,
        limits: process.env.NEXT_PUBLIC_COW_LIMITS,
      }),
    },
    // Read only for a mainnet build, so a stray pilot variable can never stop a Base Sepolia build.
    pilot: pilotLimits(networkKey(process.env.NEXT_PUBLIC_NETWORK) !== "base" ? {} : {
      paused: process.env.NEXT_PUBLIC_PILOT_PAUSED,
      walletCapUsdc: process.env.NEXT_PUBLIC_PILOT_WALLET_BORROW_CAP_USDC,
      maxCapBps: process.env.NEXT_PUBLIC_PILOT_MAX_CAP_BPS,
    }),
  },
};

/** Reads NEXT_PUBLIC_NETWORK. Unset or empty: Base Sepolia. Unknown values throw, so a typo never ships. */
export function networkKey(raw: string | undefined): NetworkKey {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "" || v === "base-sepolia" || v === "sepolia" || v === "84532") return "base-sepolia";
  if (v === "base" || v === "base-mainnet" || v === "mainnet" || v === "8453") return "base";
  throw new Error(`NEXT_PUBLIC_NETWORK="${raw}" is not a known network. Use "base-sepolia" (default) or "base".`);
}

export const NETWORK: Network = NETWORKS[networkKey(process.env.NEXT_PUBLIC_NETWORK)];
/** "USDC" on mainnet, "test USDC" on the testnet. */
export const USDC_LABEL = NETWORK.isMainnet ? "USDC" : "test USDC";
export const CHAIN_ID = NETWORK.chainId;
export const CHAIN = NETWORK.chain;
export const EXPLORER = NETWORK.explorer;
export const FEATURES = NETWORK.features;

const isZero = (a: unknown) => typeof a !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(a) || /^0x0{40}$/.test(a);

/**
 * Why the site must not send any transaction on this network, or null when it may.
 * A missing, placeholder, dry-run or wrong-chain deployment file always blocks.
 */
export function deploymentProblem(net: Network = NETWORK): string | null {
  const d = net.deployment;
  if (d.placeholder === true) return `Stackday is not deployed on ${net.name} yet.`;
  if (d.dryRun === true) return `The ${net.name} deployment file is a dry run (simulated addresses), not a deployment.`;
  if (Number(d.chainId) !== net.chainId) return `The deployment file is for chain ${String(d.chainId)}, not ${net.name}.`;
  if (isZero(d.payroll) || isZero(d.vaultFactory) || isZero(d.usdc)) return `The ${net.name} deployment file is incomplete.`;
  return null;
}

/** RPC addresses to use: an explicit override (a local fork for click-testing) alone, else the network's list. */
export function rpcUrlsFor(net: Network = NETWORK, override: string | undefined = process.env.NEXT_PUBLIC_RPC_URL): readonly string[] {
  // A testnet RPC left in the mainnet build would make the app read Sepolia while the wallet signs on Base.
  if (override && net.isMainnet && /sepolia/i.test(override)) {
    throw new Error(`NEXT_PUBLIC_RPC_URL points at a Sepolia RPC but NEXT_PUBLIC_NETWORK is ${net.name}.`);
  }
  return override ? [override] : net.rpcUrls;
}

/**
 * True when an oracle price may be used to prepare a buy. On mainnet the price must exist, be at most
 * `maxPriceAgeS` old and not be from the future. On testnet (no limit) any known price is accepted.
 */
export function priceUsable(updatedAt: bigint | number | undefined, nowS: number, net: Network = NETWORK): boolean {
  if (updatedAt === undefined || updatedAt === null) return net.maxPriceAgeS === null;
  if (net.maxPriceAgeS === null) return true;
  const t = Number(updatedAt);
  if (!Number.isFinite(t) || t <= 0 || t > nowS + 60) return false;
  return nowS - t <= net.maxPriceAgeS;
}

/** "Your wallet is on another network..." with this network's name. Used by every send path. */
export const wrongNetworkMessage = (net: Network = NETWORK) =>
  `Your wallet is on another network. Switch it to ${net.name}, then try again.`;

/**
 * Why a send must be refused right now, or null. Every send path asks this first: no real deployment on
 * this network, or a wallet on another network (it would sign on the wrong chain while the app reads this one).
 */
export function sendBlocked(walletChainId: number | undefined, net: Network = NETWORK): string | null {
  const problem = deploymentProblem(net);
  if (problem) return problem;
  if (walletChainId !== net.chainId) return wrongNetworkMessage(net);
  return null;
}

/** Pages that do not exist on this network: their nav links are dropped and the page itself returns 404. */
export function hiddenRoutes(net: Network = NETWORK): readonly string[] {
  const f = net.features;
  return [
    // The Invest page exists when any buy path does: SipRouter (testnet) or aggregator and CoW orders (mainnet).
    ...(f.walletBuys || f.aggregatorBuys || f.cowRecurring || f.cowLimits ? [] : ["/invest"]),
    ...(f.walletBuys ? [] : ["/themes"]),
    ...(f.gifts ? [] : ["/gifts"]),
    ...(f.mocks ? [] : ["/demo"]),
  ];
}

export const isHiddenRoute = (pathname: string, net: Network = NETWORK) =>
  hiddenRoutes(net).some((r) => pathname === r || pathname.startsWith(r + "/"));

/** A viem transport over this network's RPC list (or one override, such as KEEPER_RPC_URL), for server clients. */
export function transportFor(override?: string, options?: { timeout?: number }, net: Network = NETWORK): Transport {
  return fallback(rpcUrlsFor(net, override).map((u) => http(u, options)));
}
