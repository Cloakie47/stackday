/**
 * CoW Protocol on Base mainnet: the fixed addresses, ABIs and constants behind recurring buys as EOA TWAP orders.
 * Every address was checked to have code on Base. The flow mirrors CoW Swap's own EOA TWAP
 * (cowprotocol/cowswap, apps/cowswap-frontend/src/modules/twap/services/twap/eoa). viem only, no CoW SDK.
 */

export type Address = `0x${string}`;
export type Hex = `0x${string}`;

export const COW_CHAIN_ID = 8453;

export const COW = {
  composableCow: "0xfdaFc9d1902f4e0b84f65F49f244b32b31013b74",
  /** TWAP conditional order handler (same CREATE2 address on every chain). */
  twapHandler: "0x6cF1e9cA41f7611dEf408122793c358a3d11E5a5",
  /** ComposableCowPoller v1.1: pulls one part from the wallet to the shed just in time (pollFunds pre-hook). */
  poller: "0xd8088f0d57dB91AC6404FB3a9723A890100a6bB3",
  /** COWShedFactoryForComposableCoW (cow-shed 2.1.0): deploys the per-wallet shed that owns the orders. */
  shedFactory: "0x221c28ec177cf7da6f837dfd0052ba8f265fb4ca",
  shedImplementation: "0xf0d400089d5b9faca64e3422ad6614546587cffb",
  settlement: "0x9008D19f58AAbD9eD0D60971565AA8510560ab41",
  vaultRelayer: "0xC92E8bdf79f0507f65a392b0ab4667716BFE0110",
  usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
} as const satisfies Record<string, Address>;

/** The orderbook API (app data upload and lookup). Called only from the server proxy (app/api/cow). */
export const COW_API_BASE = "https://api.cow.fi/base/api/v1";
/** CoW's indexer for programmatic (TWAP) orders. GraphQL. Called only from the server proxy. */
export const PROGRAMMATIC_ORDERS_GRAPHQL = "https://programmatic-orders.cow.fi/graphql";

/** Gas budget CoW Swap declares for the pollFunds pre-hook (entities/twap/composable-cow-poller.constants.ts). */
export const POLL_FUNDS_HOOK_GAS_LIMIT = "350000";
/** CoW Swap's hook id for the pollFunds pre-hook (@cowprotocol/hook-dapp-lib EOA_TWAP_POLL_FUNDS_DAPP_ID). */
export const POLL_FUNDS_DAPP_ID = "cow-swap://libs/hook-dapp-lib/twap/eoa-poll-funds";
/** App data schema version used by live EOA TWAP orders on Base (December 2026). */
export const APP_DATA_VERSION = "1.16.0";
export const APP_CODE = "Stackday";
/** First registration epoch of a poller schedule (COMPOSABLE_COW_POLLER_INITIAL_AUTH_EPOCH). */
export const POLLER_INITIAL_AUTH_EPOCH = 0n;

export const MAX_UINT256 = (1n << 256n) - 1n;

const SCHEDULE_COMPONENTS = [
  { name: "handler", type: "address" },
  { name: "authEpoch", type: "uint96" },
  { name: "funder", type: "address" },
  { name: "owner", type: "address" },
  { name: "salt", type: "bytes32" },
  { name: "staticInput", type: "bytes" },
] as const;

export const pollerAbi = [
  { type: "function", name: "pollFunds", stateMutability: "nonpayable", inputs: [{ name: "id", type: "bytes32" }], outputs: [{ name: "", type: "bool" }] },
  {
    type: "function",
    name: "registerFromShed",
    stateMutability: "nonpayable",
    inputs: [{ name: "schedule", type: "tuple", components: SCHEDULE_COMPONENTS }],
    outputs: [{ name: "id", type: "bytes32" }],
  },
  { type: "function", name: "schedules", stateMutability: "view", inputs: [{ name: "", type: "bytes32" }], outputs: SCHEDULE_COMPONENTS },
] as const;

const PARAMS_COMPONENTS = [
  { name: "handler", type: "address" },
  { name: "salt", type: "bytes32" },
  { name: "staticInput", type: "bytes" },
] as const;

const GPV2_ORDER_COMPONENTS = [
  { name: "sellToken", type: "address" },
  { name: "buyToken", type: "address" },
  { name: "receiver", type: "address" },
  { name: "sellAmount", type: "uint256" },
  { name: "buyAmount", type: "uint256" },
  { name: "validTo", type: "uint32" },
  { name: "appData", type: "bytes32" },
  { name: "feeAmount", type: "uint256" },
  { name: "kind", type: "bytes32" },
  { name: "partiallyFillable", type: "bool" },
  { name: "sellTokenBalance", type: "bytes32" },
  { name: "buyTokenBalance", type: "bytes32" },
] as const;

export const composableCowAbi = [
  {
    type: "function",
    name: "create",
    stateMutability: "nonpayable",
    inputs: [
      { name: "params", type: "tuple", components: PARAMS_COMPONENTS },
      { name: "dispatch", type: "bool" },
    ],
    outputs: [],
  },
  { type: "function", name: "remove", stateMutability: "nonpayable", inputs: [{ name: "singleOrderHash", type: "bytes32" }], outputs: [] },
  {
    type: "function",
    name: "singleOrders",
    stateMutability: "view",
    inputs: [
      { name: "", type: "address" },
      { name: "", type: "bytes32" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
  {
    type: "function",
    name: "getTradeableOrderWithSignature",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "params", type: "tuple", components: PARAMS_COMPONENTS },
      { name: "offchainInput", type: "bytes" },
      { name: "proof", type: "bytes32[]" },
    ],
    outputs: [
      { name: "order", type: "tuple", components: GPV2_ORDER_COMPONENTS },
      { name: "signature", type: "bytes" },
    ],
  },
] as const;

const SHED_CALL_COMPONENTS = [
  { name: "target", type: "address" },
  { name: "value", type: "uint256" },
  { name: "callData", type: "bytes" },
  { name: "allowFailure", type: "bool" },
  { name: "isDelegateCall", type: "bool" },
] as const;

/** The factory: `executeOwnHooks` deploys the caller's shed if needed and runs the calls as that shed. */
export const shedFactoryAbi = [
  {
    type: "function",
    name: "executeOwnHooks",
    stateMutability: "payable",
    inputs: [{ name: "calls", type: "tuple[]", components: SHED_CALL_COMPONENTS }],
    outputs: [{ name: "proxy", type: "address" }],
  },
  { type: "function", name: "proxyOf", stateMutability: "view", inputs: [{ name: "who", type: "address" }], outputs: [{ name: "", type: "address" }] },
] as const;

/** A deployed shed: its owner calls `trustedExecuteHooks` directly (buildEoaTwapTrustedExecuteTx.ts). */
export const shedAbi = [
  {
    type: "function",
    name: "trustedExecuteHooks",
    stateMutability: "nonpayable",
    inputs: [{ name: "calls", type: "tuple[]", components: SHED_CALL_COMPONENTS }],
    outputs: [],
  },
] as const;

export const settlementAbi = [
  { type: "function", name: "invalidateOrder", stateMutability: "nonpayable", inputs: [{ name: "orderUid", type: "bytes" }], outputs: [] },
] as const;
