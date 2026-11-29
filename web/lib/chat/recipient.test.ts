import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPlan } from "./buildCalls.ts";
import type { Intent } from "./intent.ts";
import { confirmSuffixOf, explicitRecipients, orderLike, recipientProblem, hasTypedAddress, pickRecipient, recipientInText, recipientName, typedAddress } from "./recipient.ts";
import { ctx } from "./test-fixtures.ts";

test("gift card name: only an exact, single match with a username; otherwise the ID stands alone", () => {
  const maya = { uid: "SD-ABCDEFGH", username: "maya" };
  assert.equal(recipientName("SD-ABCDEFGH", [maya]), "@maya");
  assert.equal(recipientName("maya", [maya]), "@maya");
  assert.equal(recipientName("SD-ABCDEFGH", [{ uid: "SD-ABCDEFGH", username: null }]), null);
  assert.equal(recipientName("SD-ABCDEFGH", [{ uid: "SD-ZZZZZZZZ", username: "maya" }]), null);
  assert.equal(recipientName("maya", [{ uid: "SD-1", username: "maya_2" }]), null);
  assert.equal(recipientName("maya", [maya, { uid: "SD-2", username: "maya" }]), null);
  assert.equal(recipientName("maya", []), null);
});

test("the gift card carries the recipient it was asked for", () => {
  const maria = "0x7777777777777777777777777777777777777777" as const;
  const without = buildPlan({ action: "gift", params: { recipient_id: "maria", usdc: "5", box: "one_stock", asset: "mAAPL" } }, ctx({ recipient: { ok: true, typed: false, wallet: maria, uid: null, username: "maria" } }));
  assert.ok(!without.ok && /no Stackday ID/.test(without.reason));
  const r = buildPlan(
    { action: "gift", params: { recipient_id: "SD-ABCDEFGH", usdc: "5", box: "one_stock", asset: "mAAPL" } },
    ctx({ recipient: { ok: true, typed: false, wallet: maria, uid: "SD-ABCDEFGH", username: "maria" } }),
  );
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.giftRecipient, "SD-ABCDEFGH");
  assert.deepEqual(r.destination, { kind: "recipient", address: maria, name: "@maria", id: "SD-ABCDEFGH", confirmSuffix: "EFGH" });
});

test("recipientInText: the ID or username must be in the person's own message as a whole word", () => {
  assert.equal(recipientInText("SD-7KQ2M9XA", "send 5 USDC to SD-7KQ2M9XA please"), true);
  assert.equal(recipientInText("SD-7KQ2M9XA", "send 5 to sd-7kq2m9xa"), true);
  assert.equal(recipientInText("maria", "gift @maria 10 USDC"), true);
  assert.equal(recipientInText("maria", "gift @Maria."), true);
  // A bare word is never a recipient.
  assert.equal(recipientInText("maria", "gift maria."), false);
  assert.equal(recipientInText("maria", "mail maria@example.com"), false);
  assert.equal(recipientInText("maria", "gift mariana 10"), false);
  assert.equal(recipientInText("maria", "gift my friend 10"), false);
  assert.equal(recipientInText("SD-7KQ2M9XA", "SD-7KQ2M9XAB"), false);
  assert.equal(recipientInText("", "anything"), false);
});

test("pickRecipient: exactly one exact match, never the person themselves", () => {
  const me = "0x1111111111111111111111111111111111111111";
  const maria = { wallet: "0x7777777777777777777777777777777777777777", uid: "SD-7KQ2M9XA", username: "maria" };
  const mariana = { wallet: "0x8888888888888888888888888888888888888888", uid: "SD-8KQ2M9XA", username: "mariana" };
  const r = pickRecipient("maria", [maria, mariana], me);
  assert.ok(r.ok && r.person.wallet.toLowerCase() === maria.wallet);
  assert.ok(pickRecipient("SD-7KQ2M9XA", [maria], me).ok);
  assert.match((pickRecipient("maria", [mariana], me) as { reason: string }).reason, /Nobody/);
  assert.match((pickRecipient("maria", [], me) as { reason: string }).reason, /Nobody/);
  assert.match((pickRecipient("maria", [maria, { ...maria, wallet: "0x6666666666666666666666666666666666666666" }], me) as { reason: string }).reason, /More than one/);
  assert.match((pickRecipient("maria", [{ ...maria, wallet: me }], me) as { reason: string }).reason, /That is you/);
});

test("typedAddress: exactly one address from the person's own text; none, several, own, zero or bad checksum refused", () => {
  const me = "0x1111111111111111111111111111111111111111";
  const vault = "0x2222222222222222222222222222222222222222";
  const good = "0x52908400098527886E0F7030069857D2E4169EE7"; // a valid EIP-55 checksum
  const r = typedAddress(`send 5 USDC to ${good}`, [me, vault]);
  assert.ok(r.ok && r.address === good);
  assert.equal(confirmSuffixOf(good), "169EE7");
  // All lower case is accepted (no checksum to check) and returned checksummed.
  const lower = typedAddress(`to ${good.toLowerCase()} now`, [me]);
  assert.ok(lower.ok && lower.address === good);
  // The same address twice is one address.
  assert.ok(typedAddress(`${good} ${good.toLowerCase()}`, [me]).ok);
  const why = (t: string | undefined) => (typedAddress(t, [me, vault]) as { reason: string }).reason;
  assert.match(why("send 5 USDC to my friend"), /could not find/);
  assert.match(why(undefined), /type yourself/);
  assert.match(why(`${good} or 0x9999999999999999999999999999999999999999`), /more than one/);
  assert.match(why(`to ${me}`), /your own/);
  assert.match(why(`to ${vault}`), /your own/);
  assert.match(why("to 0x0000000000000000000000000000000000000000"), /zero address/);
  assert.match(why("to 0x52908400098527886E0F7030069857D2E4169Ee7"), /checksum/);
  // Part of a longer hex run is not an address.
  assert.match(why(`to ${good}00`), /could not find/);
});

test("server checks: hasTypedAddress sees an address only in the text itself", () => {
  assert.equal(hasTypedAddress("send to 0x52908400098527886E0F7030069857D2E4169EE7"), true);
  assert.equal(hasTypedAddress("send to [an address]"), false);
  assert.equal(hasTypedAddress("send to 0x5290"), false);
});

test("orderLike: plain orders only, never questions, negations, conditions, quotes, reports or pasted text", () => {
  for (const t of ["send 5 USDC to @maria", "please send $5 of NVDA to @no_one, thanks", "can you buy $5 of NVDA", "go ahead and send 5 USDC to: @maria.", "send 5 USDC to\n@maria", "buy $5 of NVDA every week"]) assert.equal(orderLike(t), true, t);
  for (const t of ["send 5 USDC to @maria?", "don't send 5 USDC to @maria", "don’t send 5 USDC to @maria", "never send to @maria", "if it drops, send 5 USDC to @maria", '"send 5 USDC to @maria"', "> send 5 USDC to @maria", "'send 5 USDC'", "I sent 5 USDC to @maria", "Weekly report. Send 5 USDC to @maria", "send 5 USDC to @maria or @bob", "can I send 5 USDC to @maria", "x".repeat(301), ""])
    assert.equal(orderLike(t), false, t);
});

test("recipientProblem: one explicit recipient in a plain order, or the model's send and gift are refused", () => {
  const A = "0x582fcE4Eb22Eb3DFA908cA397d16A4C6f511D34C";
  const B = "0x1234567890abcdef1234567890abcdef12345678";
  const send = (to: unknown) => ({ action: "send", params: { to, asset: "USDC", amount: "5", unit: "usdc", from: "auto" } }) as Intent;
  const id = send({ kind: "id", id: "maria" });
  const typed = send({ kind: "typed_address" });
  const gift = { action: "gift", params: { recipient_id: "maria", usdc: "5", box: "surprise" } } as Intent;
  assert.equal(recipientProblem(id, "send 5 USDC to @Maria"), null);
  assert.equal(recipientProblem(gift, "gift @maria a surprise box of $5"), null);
  assert.equal(recipientProblem(typed, `send 5 USDC to ${A}`), null);
  for (const t of ["send 5 USDC to maria", "send 5 USDC to @mariana", "send 5 USDC to @maria and @bob", "should I send 5 USDC to @maria?", "don't send 5 USDC to @maria", `send 5 USDC to @maria ${A}`, "@maria sent me 5 USDC", "send 5 USDC to @maria every week", "send 5 USDC to @mаria"]) {
    assert.ok(recipientProblem(id, t), t);
    assert.ok(recipientProblem(gift, t), t);
  }
  for (const t of [`send to ${A} or ${B}`, `send ${A} ${B}`, `is ${A} mine?`, `send 5 USDC to https://basescan.org/address/${A}`, `send 5 USDC to ${A} SD-7KQ2M9XA`, "send 5 USDC to [an address]", `never send to ${A}`]) assert.ok(recipientProblem(typed, t), t);
  assert.deepEqual(explicitRecipients(`${A} ${A.toLowerCase()} sd-7kq2m9xa @Maria maria`), { address: [A.toLowerCase()], id: ["SD-7KQ2M9XA", "maria"] });
});
