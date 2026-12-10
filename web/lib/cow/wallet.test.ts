import { test } from "node:test";
import assert from "node:assert/strict";
import { accountKind, canUseCowRecurring, hasCode, isEip7702EOA } from "./wallet.ts";
import type { Address } from "./constants.ts";

const A = "0xbF49B454818783D12Bf4f3375ff17C59015e66Cb" as Address;

test("plain wallets and EIP-7702 accounts can use it; smart contract wallets cannot", () => {
  assert.equal(accountKind(undefined, A), "eoa");
  assert.equal(accountKind("0x", A), "eoa");
  assert.equal(accountKind("0xef0100" + "11".repeat(20), A), "eip7702");
  assert.equal(accountKind(A.toLowerCase(), A), "eip7702"); // providers that echo the address (CoW's rule)
  assert.equal(accountKind("0x6080604052", A), "contract");
  assert.equal(canUseCowRecurring("eoa"), true);
  assert.equal(canUseCowRecurring("eip7702"), true);
  assert.equal(canUseCowRecurring("contract"), false);
  assert.equal(isEip7702EOA("0xEF0100aa", A), true);
});

test("vault code check", () => {
  assert.equal(hasCode(undefined), false);
  assert.equal(hasCode("0x"), false);
  assert.equal(hasCode("0x00"), false);
  assert.equal(hasCode("0x6080"), true);
});
