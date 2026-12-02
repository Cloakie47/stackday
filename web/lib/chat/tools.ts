import { ASSETS } from "../contracts.ts";
import { FILE_FEES, type FeeBps } from "./fees.ts";
import { fmtPct } from "../format.ts";
import { ASSET_SYMBOLS, SEND_CAP_USDC } from "./intent.ts";

/**
 * The read tools sent to the model (JSON Schema, strict). There are no action tools: the model cannot
 * propose an action. Cards are built in code from what the person types (commands.ts).
 */

type JsonSchema = Record<string, unknown>;
export type ToolDef = { name: string; description: string; strict: true; input_schema: JsonSchema };

/** An object schema. Every property is required. */
const obj = (properties: Record<string, JsonSchema>): JsonSchema => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const asset = { type: "string", enum: ASSET_SYMBOLS, description: "Asset symbol from the list in the instructions." };

export const READ_TOOL_NAMES = ["get_portfolio", "get_loan", "get_prices", "get_weekly_view", "explain"] as const;
export type ReadToolName = (typeof READ_TOOL_NAMES)[number];
export const EXPLAIN_TOPICS = ["fees", "borrowing", "selling", "recurring_buys", "vault", "testnet", "gifts", "earn", "sending"] as const;
export type ExplainTopic = (typeof EXPLAIN_TOPICS)[number];

export const READ_TOOLS: ToolDef[] = [
  {
    name: "get_portfolio",
    description: "The person's own balances: wallet USDC, idle USDC in the vault, USDC earning interest (with interest and fee so far), each asset in their vault (free and locked) with its value, loans, health and recurring plans. Read only.",
    strict: true,
    input_schema: obj({}),
  },
  { name: "get_loan", description: "One loan: amount owed, Stackday fee owed, health, borrow limit use, the price fall it survives and the liquidation price. Read only.", strict: true, input_schema: obj({ asset }) },
  { name: "get_prices", description: "Current test prices of up to 6 assets (mock price feeds on Base Sepolia). Read only.", strict: true, input_schema: obj({ assets: { type: "array", items: asset } }) },
  {
    name: "get_weekly_view",
    description: 'The general view from the latest APPROVED Stackday weekly research report, with its date. asset "all" gives the view on every researched asset. General research, not personal advice.',
    strict: true,
    input_schema: obj({ asset: { type: "string", enum: [...ASSET_SYMBOLS, "all"] } }),
  },
  { name: "explain", description: "Stackday's own explanation of a topic (fees, how borrowing works, earning interest, and so on).", strict: true, input_schema: obj({ topic: { type: "string", enum: EXPLAIN_TOPICS } }) },
];

/**
 * The only lines the model may show for something the person wants done, copied into its instructions.
 * AMOUNT, TICKER and RECIPIENT are for the person to replace: as they stand these are never an order.
 */
export const EXAMPLE_LINES = [
  "/buy TICKER AMOUNT$",
  "/sell TICKER AMOUNT$",
  "/send TICKER AMOUNT$ to RECIPIENT",
  "/gift RECIPIENT AMOUNT$ TICKER",
  "/weekly TICKER AMOUNT$ for 12 weeks",
  "/cancel-plan TICKER",
  "/borrow TICKER AMOUNT$",
  "/repay TICKER AMOUNT$",
  "/lock TICKER AMOUNT$",
  "/unlock TICKER AMOUNT$",
  "/withdraw TICKER AMOUNT$",
  "/earn AMOUNT$",
  "/stop-earning AMOUNT$",
] as const;

/** The asset list for the instructions: symbols and names only, never token addresses. */
export const ASSET_LIST = ASSETS.map((a) => `${a.symbol} = ${a.name} (${a.kind}${a.borrowable ? ", can borrow against it" : ", invest only"}, ${a.decimals} decimals)`).join("\n");

const fee = (bps: bigint) => fmtPct(bps);

/**
 * Stackday's own wording, from the fee rules in CLAUDE.md and README.md. Trusted text. The fees are the ones
 * the contracts charge (read on chain by the caller, lib/chat/fees.ts); the deployment file's values otherwise.
 */
export const explanations = ({ sip: SIP_FEE_BPS, borrow: BORROW_FEE_BPS, earn: EARN_FEE_BPS }: FeeBps = FILE_FEES): Record<ExplainTopic, string> => ({
  fees: [
    "Stackday's on-chain fees are fixed when the contracts are deployed and capped in code at 0.2%. Nobody can change them.",
    `Recurring buys: ${fee(SIP_FEE_BPS)} of the USDC each recurring buy or payday share puts into an asset. One-time buys, limit orders, take profit and gifts are free.`,
    BORROW_FEE_BPS > 0n
      ? `Borrowing: ${fee(BORROW_FEE_BPS)} a year on the amount you owe, built up by the second and paid when you repay, before the loan. You receive the full amount you borrow. If a loan is liquidated, the unpaid fee is dropped.`
      : "Borrowing: no Stackday fee. You receive the full amount you borrow.",
    EARN_FEE_BPS > 0n ? `Earning interest on idle USDC: ${fee(EARN_FEE_BPS)} a year of the amount earning, taken only out of the interest.` : "Earning interest on idle USDC: no Stackday fee.",
    "Private payroll: a business that pays salaries privately pays a 0.1% fee on top of those salaries, as one private transfer per payday. Employees receive their full pay.",
    "Stackday never charges salary paid out and never takes money from a vault or from collateral. The lending market charges its own variable interest on loans.",
  ].join("\n"),
  borrowing: [
    "You borrow USDC against assets in your own vault through an existing Morpho market; Stackday is not a lender.",
    "You lock some of an asset as collateral, then borrow. Health is the liquidation limit divided by what you owe: 1.00 is the liquidation line, higher is safer.",
    "Risk levels: low borrows up to 30% of the liquidation limit (survives about a 70% price fall), mid up to 50%, high up to 65%. Your vault's own safety cap is 50% unless you raise it.",
    "If prices fall far enough, part of the collateral can be sold to repay the loan. Repaying is manual and there is no forced repayment.",
    "Borrowing instead of selling keeps your position. Every payday share can add more collateral, so a loan can get safer over time.",
  ].join("\n"),
  selling: "On testnet, selling uses a MOCK sell desk: it takes the asset out of your vault to your wallet, then buys it for test USDC at the mock price minus a small spread. On mainnet this would go through a real exchange route. You could borrow against an asset instead of selling it.",
  recurring_buys: `A recurring buy takes the same USDC amount from your wallet on a schedule (weekly, every 2 or 4 weeks, at 11:00 New York time) and buys into your vault. ${fee(SIP_FEE_BPS)} fee on each buy. It stops after the approved number of buys, or when you cancel it.`,
  vault: "Every person has one vault contract that only they control. No admin can move money out of it. Buys land there as free (not locked) assets; you lock them yourself if you want to borrow.",
  testnet: "Stackday runs on Base Sepolia testnet with test USDC and mock tokens that stand in for Coinbase tokenized stocks, gold, Bitcoin and Ether. Prices are mock feeds. Nothing here is real money.",
  gifts: "A gift box holds the sender's test USDC until the recipient opens it, then buys one stock, a chosen mix, a surprise mix or a research pick into the recipient's own vault. The sender can take it back until it is opened. You can send one from the Gifts page, or type /gift in the chat with the person's Stackday ID or @username and confirm the card in your wallet.",
  earn: [
    "Idle USDC in your own vault can earn interest. On testnet the interest venue is a MOCK standing in for a Morpho vault on mainnet.",
    "Putting USDC to work uses USDC already in your vault first, then takes the rest from your wallet. It stays in your vault's name only.",
    EARN_FEE_BPS > 0n
      ? `Interest is variable and not guaranteed. ${fee(EARN_FEE_BPS)} a year Stackday fee, taken only out of the interest, never from what you put in.`
      : "Interest is variable and not guaranteed. No Stackday fee.",
    "You can take it back any time: all of it with its interest, or part of it, to your wallet.",
  ].join("\n"),
  sending: `You can send USDC or an asset to another person: to their Stackday ID or username, or to a 0x address you type yourself. At most ${SEND_CAP_USDC} test USDC in value per card. Stock sent to a Stackday user goes into their own vault; stock sent to a plain address leaves Stackday. Sends cannot be undone, so check the name or the full address before you confirm.`,
});

/** The explanations with the deployment file's fees (kept for callers that have no chain read). */
export const EXPLANATIONS: Record<ExplainTopic, string> = explanations();
