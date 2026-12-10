/**
 * The wallet that receives Stackday's fees, checked before the app sends it anything. Refuses a
 * missing or zero address, the USDC token and any Stackday contract in the deployment file, so a bad
 * deployment file can never route a fee into a contract.
 */
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export function checkFeeRecipient(deployment: Record<string, unknown>): `0x${string}` | null {
  const fee = deployment.feeRecipient;
  if (typeof fee !== "string" || !ADDRESS.test(fee) || /^0x0{40}$/i.test(fee)) return null;
  const contracts = Object.entries(deployment)
    .filter(([k, v]) => k !== "feeRecipient" && k !== "deployer" && typeof v === "string" && ADDRESS.test(v))
    .map(([, v]) => (v as string).toLowerCase());
  return contracts.includes(fee.toLowerCase()) ? null : (fee as `0x${string}`);
}

/**
 * The Fairblock wallet for the private payroll fee (deployment key privateFeeRecipient), checked the same way, or null
 * when it is missing or bad (the caller then falls back to the fee wallet). A Safe cannot hold a Fairblock account.
 */
export function privateFeeRecipient(deployment: Record<string, unknown>): `0x${string}` | null {
  if (typeof deployment.privateFeeRecipient !== "string") return null;
  const { privateFeeRecipient: wallet, ...rest } = deployment;
  return checkFeeRecipient({ ...rest, feeRecipient: wallet });
}
