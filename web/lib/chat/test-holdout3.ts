import { A, B, ID, type Case } from "./test-cases.ts";

/** Round 3 holdout: written after the parser was finished and never used to design it. */
export const holdout3: Case[] = [];
const add = (kind: string, rows: [string, string][]) => rows.forEach(([m, e]) => holdout3.push({ cls: `${kind}holdout 3`, steps: [{ m, e }] }));
const chat = (kind: string, ...steps: [string, string][]) => holdout3.push({ cls: `${kind}holdout 3 chat`, steps: steps.map(([m, e]) => ({ m, e })) });

add("", [
  ["hello, can you buy me $14 of msft?", "card buy mMSFT 14$"],
  ["just buy 22$ gold thanks", "card buy mPAXG 22$"],
  ["okay buy amazon with 18$", "card buy mAMZN 18$"],
  ["buy 8 bucks in spacex", "card buy mSPCX 8$"],
  ["let's purchase $6 of alphabet stock now", "card buy mGOOGL 6$"],
  ["buy meta shares for 12 usd", "card buy mMETA 12$"],
  ["i wanna sell 3 tesla shares", "card sell mTSLA 3t"],
  ["sell 40 percent of my gold", "card sell mPAXG 40%"],
  ["hi sell all my amd stock", "card sell mAMD 100%"],
  ["sell tesla worth $30", "card sell mTSLA 30$"],
  [`send 4$ to ${ID} amd`, "card send mAMD 4$ >" + ID],
  [`send apple to @lena 9$`, "card send mAAPL 9$ >lena"],
  [`to @lena send $3 in gold`, "card send mPAXG 3$ >lena"],
  [`to wallet ${A} send 2 usdc`, `card send USDC 2$ >${A}`],
  [`please send 6$ of meta to wallet address ${B}`, `card send mMETA 6$ >${B}`],
  ["send from my wallet 7 usdc to user @lena", "card send USDC 7$ >lena wallet"],
  ["pay back 12$ of my google loan", "card repay mGOOGL 12$"],
  ["borrow 30 bucks on my bitcoin", "card borrow mcbBTC 30$"],
  ["borrow 15$ using eth as collateral at low risk", "none | card borrow mWETH 15$"],
  ["lock 2 nvda tokens as collateral", "card lock mNVDA 2t"],
  ["earn interest on 12.5 usdc", "card earn USDC 12.5$"],
  ["gift 11$ to @lena nvda", "card gift mNVDA 11$ >lena"],
  ["gift 9 dollars in apple to @lena", "card gift mAAPL 9$ >lena"],
  ["buy 4$ of eth each week for 26 weeks", "card recurring_buy mWETH 4$ weekly 26"],
  ["/buy msft 9", "ask amount"],
  ["pay @lena 5$", "ask asset"],
  ["withdraw 12$", "ask asset"],
  ["pay back my loans", "ask amount"],
  ["what are my loans?", "info"],
  ["how many tesla shares do i have?", "info"],
  ["buy 10$ mircosoft", "error"],
  ["wihtdraw 5 usdc", "error"],
  ["/gfit @lena 5$ nvda", "error"],
  ["trasfer 5 usdc to @lena", "error"],
]);
add("NEG ", [
  ["could you not send 5 usdc to @lena?", "none"],
  ["can you sell all my nvda or just half?", "none"],
  ["hey buy 5$ nvda and tsla", "none"],
  ["yes but buy 5$ nvda", "none"],
  ["okay don't sell 5$ tsla", "none"],
  ["send 5$ to @lena nvda tsla", "none"],
  ["send 5$ nvda to @lena 10$", "none"],
  ["to @lena send 5$ nvda to @joe_99", "none"],
  ["send nvda to @lena or @joe_99 5$", "none"],
  ["send 5 usdc to id @lena", "none"],
  ["send 5 usdc to my wallet " + A, "none"],
  ["buy in 5$ nvda", "none"],
  ["buy 5$ nvda for me and lena", "none"],
  ["sell nvda shares worth more than 5$", "none"],
  ["lock nvda 5$ as a joke", "none"],
  ["borrow 10$ on friday", "none"],
  ["sned nothing", "none"],
  ["sent 5$ nvda to @lena last week", "none"],
  ["buy 1.000 usdc of nvda", "none"],
  ["earn everything you can", "none"],
  ["please ok yes buy 5$ nvda", "none"],
  ["can you buy 5$ nvda? no", "none"],
]);
chat("", ["send 4$ gold", "ask recipient"], ["lena", "error"], ["user @lena", "card send mPAXG 4$ >lena"]);
chat("", ["buy 9$", "ask asset"], ["pepe", "error"], ["meta shares", "card buy mMETA 9$"]);
chat("", ["unlock all", "ask asset"], ["apple", "card unlock mAAPL 100%"]);
chat("NEG ", ["send 4$ gold", "ask recipient"], ["lenna @lena", "none"]);
chat("NEG ", ["send gold to @lena", "ask amount"], ["4$ to @joe_99", "none"]);
chat("NEG ", ["buy 9$", "ask asset"], ["nope meta", "none"]);
chat("NEG ", ["/buy msft 9", "ask amount"], ["12$", "none"]);
