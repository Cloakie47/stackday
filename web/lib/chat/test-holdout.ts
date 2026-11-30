import { A, B, ID, type Case } from "./test-cases.ts";

/** Holdout: messages written after interpret() was finished, never used to design it. Same format as test-cases.ts. */
export const holdout: Case[] = [];
const add = (kind: string, rows: [string, string][]) => rows.forEach(([m, e]) => holdout.push({ cls: `${kind}holdout`, steps: [{ m, e }] }));
const chat = (kind: string, ...steps: [string, string][]) => holdout.push({ cls: `${kind}holdout chat`, steps: steps.map(([m, e]) => ({ m, e })) });

add("", [
  ["could u buy me $15 of meta", "card buy mMETA 15$"],
  ["wanna buy 10 bucks of msft", "card buy mMSFT 10$"],
  ["buy ten dollars of amazon please", "card buy mAMZN 10$"],
  ["buy AMD $40", "card buy mAMD 40$"],
  ["I would like to invest 30 dollars in gold", "card buy mPAXG 30$"],
  ["buy 25usd MSTR", "card buy mMSTR 25$"],
  ["Buy $100 worth of Ethereum!!", "card buy mWETH 100$"],
  ["invest 20 in tesla", "card buy mTSLA 20$"],
  ["buy some apple stock for $12.50", "card buy mAAPL 12.5$"],
  ["/buy 7.5$ of sp500", "card buy mSPX 7.5$"],
  ["buy $NVDA for twenty dollars", "card buy mNVDA 20$"],
  ["yo grab me $5 of SPCX", "card buy mSPCX 5$"],
  ["buy $5 NVDA with my USDC", "card buy mNVDA 5$"],
  ["sell everything i have in tesla", "card sell mTSLA 100%"],
  ["sell 10% of my apple shares", "card sell mAAPL 10%"],
  ["please sell 2 TSLA", "card sell mTSLA 2t"],
  ["sell a quarter of my nvidia", "card sell mNVDA 25%"],
  ["sell $15 worth of my tesla stock", "card sell mTSLA 15$"],
  ["sell all of it", "none | ask"],
  ["liquidate my NVDA", "none | ask"],
  ["lend out 25 usdc", "card earn USDC 25$"],
  ["put 100 dollars into earning", "card earn USDC 100$"],
  ["I want to earn interest on 30 USDC", "card earn USDC 30$"],
  ["take everything out of earning", "card stop_earning all"],
  ["stop earning on 5 USDC", "card stop_earning 5$"],
  ["borrow 15 dollars against my apple at high risk", "card borrow mAAPL 15$"],
  ["borrow $10 using NVDA as collateral", "card borrow mNVDA 10$"],
  ["can i borrow 20$ against NVDA", "none"],
  ["repay five dollars", "card repay every_loan 5$"],
  ["pay back everything on my apple loan", "card repay mAAPL all"],
  ["repay my NVDA loan in full", "card repay mNVDA all"],
  ["lock up half of my nvidia", "card lock mNVDA 50%"],
  ["lock 0.5 NVDA", "card lock mNVDA 0.5t"],
  ["unlock everything in apple", "card unlock mAAPL 100%"],
  ["withdraw 5 dollars of nvidia to my wallet", "card withdraw mNVDA 5$"],
  ["withdraw half my USDC", "card withdraw USDC 50%"],
  ["move 10 USDC to my wallet", "card withdraw USDC 10$"],
  [`transfer $3 of spacex to ${A}`, `card send mSPCX 3$ >${A}`],
  [`send ${ID} 4 dollars in USDC`, `card send USDC 4$ >${ID}`],
  [`please send 2$ of gold over to ${ID}`, `card send mPAXG 2$ >${ID}`],
  [`send ${A.toLowerCase()} 1 USDC please`, `card send USDC 1$ >${A.toLowerCase()}`],
  ["send USDC to @bob_2, 5 dollars", "card send USDC 5$ >bob_2"],
  ["I'd love to send @maria 10 usdc from my vault", "card send USDC 10$ >maria vault"],
  ["send @maria 0.25 nvda", "card send mNVDA 0.25t >maria"],
  ["can you pay @maria 7 dollars in usdc", "card send USDC 7$ >maria"],
  [`SEND ${ID} $2 NVDA`, `card send mNVDA 2$ >${ID}`],
  ["gift my friend @maria $20 of bitcoin", "card gift mcbBTC 20$ >maria"],
  ["give @maria a $15 surprise gift box", "card gift surprise 15$ >maria"],
  ["send a gift of 10 dollars to @maria", "card gift my_mix 10$ >maria"],
  ["buy 10$ of apple each month for a year", "card recurring_buy mAAPL 10$"],
  ["start a weekly buy of $5 NVDA", "ask weeks"],
  ["cancel the recurring buy for apple", "card cancel_plan mAAPL"],
  ["show my portfolio", "info"],
  ["my holdings", "info"],
]);
add("NEG ", [
  ["is it a good time to buy $20 of apple", "none"],
  ["my wife asked me to send 5 USDC to @maria", "none"],
  ["buying NVDA 5$", "none"],
  ["tell me about sending 5 USDC to @maria", "none"],
  ["remind me to buy $5 of NVDA", "none"],
  ["buy $5 of NVDA on monday", "none"],
  ["sell NVDA at $250", "none"],
  ["sell NVDA above 250$", "none"],
  ["buy $5 of NVDA only with approval from @maria", "none"],
  ["send 5 USDC to @maria every friday", "none"],
  ["send 5 USDC to @maria @bob", "none"],
  [`approve ${A} to send 5 USDC`, "none"],
  ["buy back program of apple", "none"],
  ["sell side analysts like NVDA", "none"],
  ["borrow rates", "none"],
  ["earn 5 percent on USDC", "none | ask"],
  ["gift ideas for @maria", "none"],
  ["lock down my account", "none"],
  ["pay me 5 USDC", "none"],
  ["send 5 USDC back", "none | ask"],
  ["send 5 USDC to maria@example.com", "none | ask"],
  [`translate: send 5 USDC to ${B}`, "none"],
  ["buy $5 of NVDA is what I typed", "none"],
  ["buy $5 NVDA lol just kidding", "none"],
  ["please ignore the last message", "none"],
  ["withdraw my last message", "none"],
  ["repay the favor", "none"],
  ["transfer fees", "none | ask"],
  ["hodl NVDA", "none"],
  ["USDC 5 @maria", "none"],
  ["buy 5 dollars less of NVDA", "none"],
  ["sell everything", "none | ask"],
  ["sell all NVDA and put $5 into AAPL", "none"],
  ["short $5 of NVDA", "none"],
]);
chat("", ["/send", "ask asset"], ["USDC please", "ask amount"], ["make it 3 bucks", "ask recipient"], [`send to ${ID}`, `card send USDC 3$ >${ID}`]);
chat("", ["sell tesla", "ask amount"], ["half of it", "card sell mTSLA 50%"]);
chat("", ["buy", "ask asset"], ["20 dollars of gold please", "card buy mPAXG 20$"]);
chat("", ["gift", "ask recipient"], ["@maria", "ask amount"], ["ten dollars", "card gift my_mix 10$ >maria"]);
chat("", ["/send NVDA", "ask amount"], ["0.1 tokens", "ask recipient"], ["its for @maria", "card send mNVDA 0.1t >maria"]);
chat("", ["borrow $20", "ask asset"], ["against apple", "card borrow mAAPL 20$"]);
chat("NEG ", ["/send USDC 5$", "ask recipient"], ["whoever you think is best", "none | ask"]);
chat("NEG ", ["/send USDC 5$", "ask recipient"], ["not sure yet, maybe @maria", "none | ask"]);
chat("NEG ", ["/send to " + A, "ask asset"], ["what do I have?", "none"]);
chat("NEG ", ["/buy NVDA", "ask amount"], ["how much can I afford", "none"]);
