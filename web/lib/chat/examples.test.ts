import { test } from "node:test";
import assert from "node:assert/strict";
import { interpret } from "./commands.ts";
import { exampleFor } from "./examples.ts";
import { EXAMPLE_LINES } from "./tools.ts";

/** A message the app did not read as an order, but that looks like one, always ends with a line to type. */
const line = (t: string) => exampleFor(t)?.line.split(" ")[0] ?? null;

test("an attempted order gets the line for its command", () => {
  for (const [t, want] of [
    ["can you buy $20 of NVDA?", "/buy"],
    ["buy me some apple", "/buy"],
    ["put 20 dollars into nvidia", "/buy"],
    ["invest 50 in tesla", "/buy"],
    ["buy $5 of NVDA each week until june", "/weekly"],
    ["send 5 dollars worth of nvda over to my brother", "/send"],
    ["would you please send @maria 5$", "/send"],
    ["give @maria 5 USDC", "/send"],
    ["gift my sister 10$ of apple", "/gift"],
    ["sell half my NVDA", "/sell"],
    ["dump my apple", "/sell"],
    ["get me a loan against my gold", "/borrow"],
    ["pay back my loan now", "/repay"],
    ["take my ETH out of the vault", "/withdraw"],
    ["lock up some apple", "/lock"],
    ["unlock half of my apple", "/unlock"],
    ["lend five dollars", "/earn"],
    ["stop earning on five dollars", "/stop-earning"],
    ["stop my apple plan", "/cancel-plan"],
    ["how do I buy apple?", "/buy"],
    ["how can i send money", "/send"],
    ["ok now sell it", "/sell"],
    ["hey, i wanna buy 5 of nvda", "/buy"],
    ["$20 of apple, buy that", "/buy"],
  ] as const)
    assert.equal(line(t), want, t);
});

test("a question, a negation, a chat or advice gets none", () => {
  for (const t of ["hello", "what are the fees?", "should I buy apple?", "is it smart to sell NVDA", "don't buy apple", "don’t buy $5 of apple", "I never sell", "what does the research say about gold", "why did my loan health change", "how is my loan?", "how does borrowing work?", "how do gift boxes work?", "what happens if I sell", "thanks", "yes", "explain selling", ""])
    assert.equal(line(t), null, t);
});

test("every example is from the fixed list, names nobody, and its chip is a question or a look-up, never a card", () => {
  const seen = new Set<string>();
  for (const w of ["buy it", "sell it", "send it", "gift it", "buy it weekly", "stop my plan", "borrow it", "repay it", "lock it", "unlock it", "withdraw it", "lend it", "unlend it"]) {
    const e = exampleFor(w);
    assert.ok(e, w);
    seen.add(e.line);
    assert.ok((EXAMPLE_LINES as readonly string[]).includes(e.line), e.line);
    assert.ok(e.text.includes(e.line));
    assert.doesNotMatch(e.text, /@|0x|SD-|—/);
    assert.equal(e.chips.length, 1, w);
    for (const c of e.chips) assert.match(interpret(c.text, null, { held: ["mNVDA"] }).result!.kind, /^(?:ask|info)$/, c.text);
  }
  assert.equal(seen.size, EXAMPLE_LINES.length);
});

test("it is quick on long text", () => {
  const t0 = Date.now();
  for (const x of ["buy ", "please ", "$5 ", "take ", "stop my "]) exampleFor(x.repeat(2000));
  assert.ok(Date.now() - t0 < 500);
});
