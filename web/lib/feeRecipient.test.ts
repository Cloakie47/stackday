import { test } from "node:test";
import assert from "node:assert/strict";
import deployment from "./deployment.json" with { type: "json" };
import { checkFeeRecipient } from "./feeRecipient.ts";

const FEE = "0xC0F2c3CDd7D11FC9eC388ff2B2F57d81A38190df";

test("fee recipient: the deployment's fee wallet passes", () => {
  assert.equal(checkFeeRecipient(deployment as Record<string, unknown>)?.toLowerCase(), (deployment as { feeRecipient: string }).feeRecipient.toLowerCase());
});

test("fee recipient: zero, missing, the USDC token or any Stackday contract is refused", () => {
  const usdc = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
  assert.equal(checkFeeRecipient({ feeRecipient: "0x0000000000000000000000000000000000000000" }), null);
  assert.equal(checkFeeRecipient({}), null);
  assert.equal(checkFeeRecipient({ feeRecipient: "nope" }), null);
  assert.equal(checkFeeRecipient({ feeRecipient: usdc, usdc }), null);
  assert.equal(checkFeeRecipient({ feeRecipient: "0x775d1C133ef6883B36F2A33A89fa0a72f2DC097a", payroll: "0x775d1c133ef6883b36f2a33a89fa0a72f2dc097a" }), null);
  assert.equal(checkFeeRecipient({ feeRecipient: FEE, deployer: FEE, usdc }), FEE, "the deployer may be the fee wallet on testnet");
});
