/**
 * Reads the receiver, the floor, the tokens and the amount out of a built swap's calldata, per provider, with the
 * routers' own function signatures (red-team L-1: a substring match is not enough). Only the functions below are
 * accepted; any other selector on an allowlisted router is refused.
 *
 *   - LI.FI Diamond, GenericSwapFacetV3 / GenericSwapFacet: swapTokensMultipleV3ERC20ToERC20,
 *     swapTokensSingleV3ERC20ToERC20, swapTokensGeneric. Arguments: (txId, integrator, referrer, receiver,
 *     minAmountOut, swapData). The first swap step must spend USDC (the whole amount), the last must buy the asset.
 *   - KyberSwap MetaAggregationRouterV2: swap(SwapExecutionParams). desc.dstReceiver, desc.minReturnAmount, and no
 *     extra fee in desc.feeAmounts.
 *   - Velora Augustus v6.2: swapExactAmountIn(executor, swapData, partnerAndFee, permit, executorData).
 *     swapData.beneficiary and swapData.toAmount.
 *
 * Checked against recorded live calldata from all three (fixtures, December 10, 2026).
 */
import { decodeFunctionData, parseAbi } from "viem";
import type { Address, ProviderId } from "./core.ts";

const LIFI_ABI = parseAbi([
  "struct SwapData { address callTo; address approveTo; address sendingAssetId; address receivingAssetId; uint256 fromAmount; bytes callData; bool requiresDeposit; }",
  "function swapTokensMultipleV3ERC20ToERC20(bytes32 txId, string integrator, string referrer, address receiver, uint256 minAmountOut, SwapData[] swapData)",
  "function swapTokensSingleV3ERC20ToERC20(bytes32 txId, string integrator, string referrer, address receiver, uint256 minAmountOut, SwapData swapData)",
  "function swapTokensGeneric(bytes32 txId, string integrator, string referrer, address receiver, uint256 minAmountOut, SwapData[] swapData)",
]);

const KYBER_ABI = parseAbi([
  "struct SwapDescriptionV2 { address srcToken; address dstToken; address[] srcReceivers; uint256[] srcAmounts; address[] feeReceivers; uint256[] feeAmounts; address dstReceiver; uint256 amount; uint256 minReturnAmount; uint256 flags; bytes permit; }",
  "struct SwapExecutionParams { address callTarget; address approveTarget; bytes targetData; SwapDescriptionV2 desc; bytes clientData; }",
  "function swap(SwapExecutionParams execution)",
]);

const VELORA_ABI = parseAbi([
  "struct GenericData { address srcToken; address destToken; uint256 fromAmount; uint256 toAmount; uint256 quotedAmount; bytes32 metadata; address beneficiary; }",
  "function swapExactAmountIn(address executor, GenericData swapData, uint256 partnerAndFee, bytes permit, bytes executorData)",
]);

export type Decoded = { receiver: Address; minOut: bigint; srcToken: Address; dstToken: Address; amountIn: bigint };

type SwapData = { sendingAssetId: Address; receivingAssetId: Address; fromAmount: bigint };

/** The decoded swap, or null when the calldata is not one of the accepted functions for this provider. */
export function decodeSwap(provider: ProviderId, data: `0x${string}`): Decoded | null {
  try {
    if (provider === "lifi") {
      const d = decodeFunctionData({ abi: LIFI_ABI, data });
      const args = d.args as unknown as readonly [unknown, unknown, unknown, Address, bigint, SwapData | readonly SwapData[]];
      const steps: readonly SwapData[] = Array.isArray(args[5]) ? (args[5] as readonly SwapData[]) : [args[5] as SwapData];
      if (steps.length === 0) return null;
      return { receiver: args[3], minOut: args[4], srcToken: steps[0].sendingAssetId, dstToken: steps[steps.length - 1].receivingAssetId, amountIn: steps[0].fromAmount };
    }
    if (provider === "kyberswap") {
      const d = decodeFunctionData({ abi: KYBER_ABI, data });
      const desc = (d.args[0] as { desc: { srcToken: Address; dstToken: Address; feeAmounts: readonly bigint[]; dstReceiver: Address; amount: bigint; minReturnAmount: bigint } }).desc;
      // Stackday never asks KyberSwap for an extra fee: refuse any.
      if (desc.feeAmounts.some((f) => f !== 0n)) return null;
      return { receiver: desc.dstReceiver, minOut: desc.minReturnAmount, srcToken: desc.srcToken, dstToken: desc.dstToken, amountIn: desc.amount };
    }
    const d = decodeFunctionData({ abi: VELORA_ABI, data });
    const s = d.args[1] as { srcToken: Address; destToken: Address; fromAmount: bigint; toAmount: bigint; beneficiary: Address };
    return { receiver: s.beneficiary, minOut: s.toAmount, srcToken: s.srcToken, dstToken: s.destToken, amountIn: s.fromAmount };
  } catch {
    return null;
  }
}
