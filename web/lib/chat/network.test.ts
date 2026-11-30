/** The chat assistant is on the test network only (issue #108): the dock and POST /api/chat both read CHAT_ON. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { base, baseSepolia, mainnet } from "viem/chains";
import { CHAIN_ID } from "../contracts.ts";
import { CHAT_OFF, CHAT_ON, chatAllowed } from "./version.ts";

const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

test("only Base Sepolia allows the chat, and CHAT_ON follows the app's one network setting", () => {
  assert.equal(chatAllowed(baseSepolia.id), true);
  for (const id of [base.id, mainnet.id, 0, 31337, Number.NaN]) assert.equal(chatAllowed(id), false, String(id));
  assert.equal(CHAT_ON, chatAllowed(CHAIN_ID));
  assert.match(CHAT_OFF, /only available on the Base Sepolia test network/);
});

test("the route refuses before anything else when the chat is off", () => {
  const route = src("../../app/api/chat/route.ts");
  const body = route.slice(route.indexOf("export async function POST"));
  const first = body.split("\n").find((l) => /^\s+if \(/.test(l));
  assert.match(first ?? "", /if \(!CHAT_ON\) return json\(\{ kind: "failed", error: CHAT_OFF, code: "off" \}, 403\);/);
});

test("the dock is mounted only when the chat is on, and in no other place", () => {
  const layout = src("../../app/(app)/layout.tsx");
  assert.match(layout, /\{CHAT_ON \? <ChatDock \/> : null\}/);
  assert.equal(layout.match(/<ChatDock/g)?.length, 1);
});

test("no chat file names a chain id of its own", () => {
  for (const f of ["./version.ts", "../../app/api/chat/route.ts", "../../app/(app)/layout.tsx", "../../components/chat/chat-dock.tsx"]) assert.doesNotMatch(src(f), /\b(?:84532|8453)\b/, f);
});
