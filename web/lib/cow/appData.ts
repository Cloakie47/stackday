/**
 * The app data document of a CoW recurring buy: the pollFunds pre-hook that pulls one part from the wallet just in time.
 * Its hash (keccak256 of the exact JSON string) goes into every part order, and the document must be uploaded to CoW
 * before the setup transaction, or solvers cannot see the hook.
 *
 * The shape copies live EOA TWAP orders on Base byte for byte (see appData.test.ts, which rebuilds a real one):
 * keys sorted, no spaces, as @cowprotocol/app-data does with json-stringify-deterministic. Only appCode, the hook
 * callData and the slippage note differ. No partner fee (no Stackday fee on this path).
 */
import { decodeFunctionData, encodeFunctionData, keccak256, stringToBytes } from "viem";
import { APP_CODE, APP_DATA_VERSION, COW, POLL_FUNDS_DAPP_ID, POLL_FUNDS_HOOK_GAS_LIMIT, pollerAbi, type Hex } from "./constants.ts";

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };

/** JSON with object keys sorted at every level and no whitespace (json-stringify-deterministic for plain data). */
export function stringifyDeterministic(v: Json): string {
  if (v === null || typeof v !== "object") {
    if (typeof v === "number" && !Number.isFinite(v)) throw new Error("non-finite number");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(stringifyDeterministic).join(",")}]`;
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stringifyDeterministic(v[k])}`).join(",")}}`;
}

export const pollFundsCalldata = (scheduleId: Hex): Hex =>
  encodeFunctionData({ abi: pollerAbi, functionName: "pollFunds", args: [scheduleId] });

export type AppDataOptions = {
  scheduleId: Hex;
  /** The plan's headroom in basis points, recorded as the quote slippage note (informational only). */
  slippageBips: number;
  appCode?: string;
};

export type AppDataInfo = { fullAppData: string; hash: Hex };

/** Builds the document and its hash. */
export function buildAppData({ scheduleId, slippageBips, appCode = APP_CODE }: AppDataOptions): AppDataInfo {
  if (!/^0x[0-9a-fA-F]{64}$/.test(scheduleId)) throw new Error("schedule id must be bytes32");
  if (!Number.isInteger(slippageBips) || slippageBips < 0 || slippageBips > 10_000) throw new Error("bad slippage");
  const doc: Json = {
    appCode,
    environment: "production",
    metadata: {
      hooks: {
        pre: [
          {
            callData: pollFundsCalldata(scheduleId),
            dappId: POLL_FUNDS_DAPP_ID,
            gasLimit: POLL_FUNDS_HOOK_GAS_LIMIT,
            target: COW.poller,
          },
        ],
      },
      orderClass: { orderClass: "twap" },
      quote: { slippageBips },
    },
    version: APP_DATA_VERSION,
  };
  const fullAppData = stringifyDeterministic(doc);
  return { fullAppData, hash: appDataHash(fullAppData) };
}

/** CoW's app data hash: keccak256 of the UTF-8 bytes of the exact JSON string. */
export const appDataHash = (fullAppData: string): Hex => keccak256(stringToBytes(fullAppData));

/** Longest document the proxy accepts (ours is about 450 bytes). */
export const MAX_APP_DATA_BYTES = 2_000;

/**
 * Server-side check before uploading: accept only a document this app builds, that is a single pollFunds pre-hook on
 * the poller with appCode "Stackday". Returns the options it was built from, or null. Rebuilding and comparing the
 * exact string means nothing else can ride along (the proxy is not a general app data pin service).
 */
export function parseOwnAppData(fullAppData: unknown): AppDataOptions | null {
  if (typeof fullAppData !== "string" || fullAppData.length === 0 || fullAppData.length > MAX_APP_DATA_BYTES) return null;
  let doc: unknown;
  try {
    doc = JSON.parse(fullAppData);
  } catch {
    return null;
  }
  const d = doc as { metadata?: { hooks?: { pre?: { callData?: unknown }[] }; quote?: { slippageBips?: unknown } } };
  const pre = d?.metadata?.hooks?.pre;
  const slippageBips = d?.metadata?.quote?.slippageBips;
  if (!Array.isArray(pre) || pre.length !== 1 || typeof pre[0]?.callData !== "string" || typeof slippageBips !== "number") return null;
  let scheduleId: Hex;
  try {
    const call = decodeFunctionData({ abi: pollerAbi, data: pre[0].callData as Hex });
    if (call.functionName !== "pollFunds") return null;
    scheduleId = (call.args as readonly [Hex])[0];
  } catch {
    return null;
  }
  try {
    const opts = { scheduleId, slippageBips };
    return buildAppData(opts).fullAppData === fullAppData ? opts : null;
  } catch {
    return null;
  }
}
