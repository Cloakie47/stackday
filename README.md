# Stackday

Stackday, salary maxxing on Base.

A payroll and investing app on Base. Teams paid in USDC can send a share of every payday into tokenized stocks, cbBTC or Ether, and anyone can invest on a schedule from their own wallet, then borrow against what they hold instead of selling. Built for the Base Stocks Maxxing competition, Track 3. Confidential salary payments: private pay with Fairblock runs on Base Sepolia today (real, not mocked, beside the Payroll contract); confidential salaries inside Payroll are the next step.

Live site: https://stackday-rho.vercel.app (Base Sepolia testnet demo)

New here? Read docs/START-HERE.md first.

Status: contracts are deployed on Base Sepolia (testnet) and the web app is live. Nothing is on Base mainnet and there has been no independent security audit (audit pending). See docs/ANCHOR.md for what we are building and the status of each part, and docs/PLAN.md for the history.

## What it does

- Employers fund a USDC treasury and pay their team once, or on a schedule (daily, weekly, every 2 weeks, monthly) that keeps running while the treasury is funded.
- Employees claim each salary to any wallet. Before claiming they choose a share (the site suggests 10 or 20 percent) and what it buys: tokenized stocks, Bitcoin or Ether tokens. Once, or as a standing plan for every payday.
- What they buy lands in a vault only they control. One vault per person, no admin, no pooled money.
- Idle USDC in the vault can earn interest.
- They can borrow USDC against what they hold through an existing Morpho market instead of selling. New buys stay free in the vault until the person locks them; locking each payday's buy makes the loan safer over time. Only the opt-in emergency rule locks a payday share automatically.
- People without an employer can use the same vault, with one-time or recurring buys from their own wallet.
- A dashboard shows holdings, plans and loans. A risk screen shows cost, limits, liquidation price and a stress test.
- Private pay: a business can pay salaries with Fairblock confidential transfers, so the amounts are encrypted on chain (real, not mocked, on Base Sepolia; the keys stay in each person's browser).
- Gift boxes: send test USDC as a box of one stock, your own mix, a surprise mix or a research pick, opened into the recipient's own vault.
- A weekly research report and a Themes tab that suggests a split of assets by theme (information, not advice).
- Limit buys, limit sells and take profit (live on the testnet since the fourteenth deployment, December 2, 2026; the trigger bot is asked to check for due orders every 15 minutes, best effort, see Known limitations). No fee; USDC and holdings stay in your wallet until the order runs, and every fill lands in your own vault. On testnet, sells go to the mock sell desk.
- A chat assistant, on Base Sepolia only, that answers questions about your own balances, loans and the research, and turns an order you type into a card you check and sign in your own wallet. The AI only reads and explains; the cards are built in code.
- Optional account database (Supabase): a unique name per wallet, saved team lists, and a daily attendance check-in.

## Revenue model

Status: founder decision November 30, 2026 (issue #108, PR #106), live on the testnet since the fourteenth deployment (December 2, 2026): 0.1 percent on recurring buys, 0.1 percent on private payroll paid by the business, and no borrow or earn fee. The screens read the fees from the deployed contracts (web/lib/useFees.ts), so they always show what is really charged. The figures below are illustrations to show the size of each stream, not forecasts.

| Stream | Who pays | How it works | Status |
|---|---|---|---|
| 1. Recurring buy fee | The person investing | 0.1 percent of the USDC that a recurring plan puts into assets (an every payday plan, or a recurring buy). One-time buys, limit orders and take profit are free. Fixed in the contract, cannot be changed, never charged on salary paid out | Built and live: the testnet contracts charge 0.1 percent (10 bps, read on chain from Payroll and SipRouter). The app reads the fee from the contracts |
| 2. Private payroll fee | The business | 0.1 percent of what a business actually pays privately in a payday, on top of salaries. Employees receive their full pay. Paid as one confidential (Fairblock) transfer per payday after the salaries, so the fee amount is encrypted too, and rounded up to the next whole cent (web/lib/payrollFee.ts). No fee on adding money to a private balance, withdrawing, collecting or any private transfer outside payroll. Collected by the app, not on chain: paying through Fairblock directly avoids it | Built. Shown on Pay the team as "Stackday fee, 0.1% of private payroll". A fee that cannot be paid yet is kept as unpaid and collected with a later payday; it never blocks pay. The testnet fee wallet (the demo wallet) has a Fairblock account, so the fee can be received |
| No borrow or earn fee | Nobody | Borrowing against holdings and earning interest on idle USDC carry no Stackday fee. The contracts can hold such a fee (capped at 0.2 percent); the deploy script sets both to 0 (script/Deploy.s.sol) | Live: the testnet contracts charge 0 on both (read on chain) |
| Later ideas | | A business subscription, a Stackday-curated Morpho lending vault, a Themes plan | Not built, after the competition |

Rough sizes. Take a business with 20 employees paid 3,000 USDC a month, each investing 15 percent:

- Recurring buys: 9,000 USDC a month goes into assets, so the fee is 9 USDC a month.
- Private payroll: if the whole 60,000 USDC payroll is paid privately, the fee is 60 USDC a month.

What this shows: both fees are small on purpose, and private payroll is the larger line.

Rules for any fee: on-chain fees are fixed when the contract is deployed and capped in code at 0.2 percent, every fee is visible on the site before the person confirms, none is taken out of a vault, from collateral or from salary paid out, and nobody can change a fee later. Charging nothing on lending and borrowing also keeps Stackday from looking like a lending business; checking the rules is still the team's responsibility.

## Run the tests (PowerShell)

Local tests (real Morpho code, mock asset tokens, mock price feeds, mock exchange), 69 tests:

    forge test

Base mainnet fork tests (real AAPLc, real Morpho market, real Aerodrome pool, real Morpho interest vault, and borrowing against the real S&P 500 fund token deSPXA in its real Morpho market, costs nothing):

    $env:FOUNDRY_PROFILE="fork"; forge test; Remove-Item Env:FOUNDRY_PROFILE

Needs Foundry 1.8.4 or later.

Web app unit tests (Node's own test runner, no extra packages, needs Node 22.18 or later):

    cd web; npm test

Test files sit next to the code they test, named `*.test.ts`, and import it with the `.ts` ending (for example `import { fmtUsdc } from "./format.ts"`).

## What is mocked

Everything in src/mocks/Mocks.sol is a mock for testnet and tests only: the asset tokens (MockStockToken, testnet stand-ins for the Coinbase tokenized stocks, the fund tokens, gold, cbBTC and WETH), their prices (MockPriceFeed, set by the demo wallet, not live), the exchange for buys (MockSwapAdapter, which trades at the feed price; the real SlipstreamSwapAdapter is for Base mainnet only), the sell desk (MockSellDesk, buys mock assets back for test USDC so the chat can demo selling), the interest venue (MockYieldVault) and USDC (MockUSDC, local tests only).

Real on testnet: the Morpho markets (Morpho's own contract on Base Sepolia, with markets Stackday created and funded with test USDC), Circle test USDC, Fairblock confidential transfers for private pay, GiftBox, LimitOrders and the rest of Stackday's own contracts. The mocks have an owner so stress scenarios can be triggered. Payroll, SipRouter, GiftBox, LimitOrders, VaultFactory, EmployeeVault and the adapters have no owner. The mock tokens pay no dividends.

Price charts (Invest page and Holdings) show REAL market prices of the real assets (for example Apple on Nasdaq, BTC/USD on Coinbase), drawn by TradingView's free widgets. They are for reference only: buys, loans and health on testnet use the mock price feeds above, and the page says so next to every chart.

## Live on Base Sepolia (testnet)

Deployed December 2, 2026 (fourteenth deployment: new fees 0.1 percent on recurring buys and none on borrowing or earning, GiftBox, mock sell desk and LimitOrders; PR #128; 15 assets, 9 of them can be borrowed against). Machine-readable copy: deployments/base-sepolia.json, plus deployments/base-sepolia-limit-orders.json for LimitOrders. Earlier deployments are retired and kept in deployments/base-sepolia-v1-retired.json to deployments/base-sepolia-v13-retired.json.

Source code can be checked on Sourcify once each contract is verified (the founder verifies every deployment): https://repo.sourcify.dev/84532/ADDRESS

Stackday contracts (real, no owner):

| Contract | Address |
|---|---|
| Payroll | 0x9765224CD72EE2a859333aD84CBF1Bf4893f0208 |
| SipRouter | 0xcB510fD1f5d4994551C47362950277117De99035 |
| GiftBox (issue #77) | 0xB86Bad866cd566a3F687c6F2fc8cb57b62C5Ed54 |
| LimitOrders (limit buys, limit sells, take profit; issue #109) | 0x13813A504c1861D2c8ca23Df2ed31083902073FC |
| VaultFactory | 0x645C715945f2152dc0F360Fe3C8deAE10Dc461d7 |
| EmployeeVault (code every vault uses) | 0x258d7BAFDD1db21AC458f700624C8B8cd3272827 |
| Price adapter | 0x66F3c08113a6bc276645bF1531E0AA75333899f5 |
| Interest adapter (ERC-4626) | 0x13483E1742d11a13B9744F861b31B2a66C30100e |
| Morpho lending adapter, mAAPL | 0x6dBc03f96B4f0D74c27d83C74De68D796df0E1C3 |
| Morpho lending adapter, mNVDA | 0x1525C86dd7c0993f84C6ff3e69e83362E3429ADC |
| Morpho lending adapter, mcbBTC | 0xb99D4aB39fb5d7D29a3d01d661050fE8503b250f |
| Morpho lending adapter, mWETH | 0xE56EAd2Cc48a0bC1a27f07c4A3a698900CaD4605 |
| Morpho lending adapter, mGOOGL | 0x99CdeaeD51B38893cFeC17E14023741dAD080964 |
| Morpho lending adapter, mMETA | 0xe3C57B4233cDE5C734f5Ea5b831B64C741444567 |
| Morpho lending adapter, mSPCX | 0xC8758C5e06FEB5187e2DAdc889B83031B242929B |
| Morpho lending adapter, mPAXG | 0xB16245E4F9061B9BB5065ec611d095BC242a4D19 |
| Morpho lending adapter, mSPX | 0x449F661FaAE8b42D9935114195fDAD16C1c031F6 |
| Price oracle for Morpho, mAAPL | 0x4561B0fbfA491ca35fd59FB151833A641BC6f604 |
| Price oracle for Morpho, mNVDA | 0x0a898E668ABac0bdF647F16fD6C1221DC905b023 |
| Price oracle for Morpho, mcbBTC | 0x0776bF96d199a12d15a71ecC531BEe5461E79941 |
| Price oracle for Morpho, mWETH | 0x9A8c1FA8B17D203D09953218f7AfAED90b2269a9 |
| Price oracle for Morpho, mGOOGL | 0x6540d351A066a802db2f380e4c867571Ac5a21Ec |
| Price oracle for Morpho, mMETA | 0x075e1E6B6F67Ae3daB0594Bce9879Fa4c297b533 |
| Price oracle for Morpho, mSPCX | 0x2809e11D8568A866D4217bd15a40817F991c93D0 |
| Price oracle for Morpho, mPAXG | 0x0D6AF0C5888882d7b9B2F19f37dD38937153d2c2 |
| Price oracle for Morpho, mSPX | 0x3b5253925a07a552911775d710C07E120Ab3080c |

Existing protocols used as they are (real):

| What | Address |
|---|---|
| Morpho | 0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb |
| Morpho interest rate model | 0x46415998764C29aB2a25CbeA6254146D50D22687 |
| USDC (Circle test USDC) | 0x036CbD53842c5426634e7929541eC2318f3dCF7e |

The exact lending markets (Morpho, USDC loan, created by the Stackday deploy script, funded with 2 test USDC each). The liquidation limits match the main real markets on Base for each kind of asset:

| Market | Liquidation limit | Morpho market id |
|---|---|---|
| mAAPL / USDC | 62.5% | 0x9bc833822dd87f2b357daed46cf3033f7c9b47d2d5062a34e1d45aeb351631bd |
| mNVDA / USDC | 62.5% | 0x1bc3ed4e1905d559f032363fd939c03ddc75a2d02f7c4038a46321871715b23f |
| mcbBTC / USDC | 86.0% | 0x603821bc4164089c6e8e3088aee50173147eeaded85203523f0258123946aafb |
| mWETH / USDC | 86.0% | 0xea27158c849e7363d86f68cd65eccd53be30816ad5779807df3d61ae04dc3340 |
| mGOOGL / USDC | 77.0% | 0xedebcf318c4e5d79fcf012dfed0bfb127313c42cdbace059e9ffa33535203baf |
| mMETA / USDC | 62.5% | 0xaae68c9d57387db7886a271cf34c4f7ebda64cdf0489063139d25b6415d0de25 |
| mSPCX / USDC | 62.5% | 0x2a77e7d499b399431276788a2651610b98f7a805953c427460133fff1be50373 |
| mPAXG / USDC | 77.0% | 0xb9b283df62e68aaf9238fdb924cffedee7965fd1db65d1c2f6802a19e6162158 |
| mSPX / USDC | 77.0% | 0x689dd5cbd3bdf1c233cfc3228b1e2cb70cc62e664978df44caa73e2725608993 |

MOCKS (testnet stand-ins, owned by the demo wallet so stress scenarios can be triggered):

| Mock | Address |
|---|---|
| mAAPL mock token, stands in for AAPLc (Apple stock) | 0x563f78B55f7542A0F27BcEe2d0Db97B235cb4A0c |
| mAAPL mock price feed | 0x0081778dD5FB920bdb804574DC698a83fae93c68 |
| mNVDA mock token, stands in for NVDAc (NVIDIA stock) | 0x1Ac3d9feA0f157f1ba3757F9AE0f5C3802604e8f |
| mNVDA mock price feed | 0x49a01173545C2F825b698747FeB4253Ae86C0605 |
| mcbBTC mock token, stands in for cbBTC (Coinbase Wrapped BTC) | 0x6A2232651A1ad99b9533D37B883bfb6dad5a5867 |
| mcbBTC mock price feed | 0xE1Ca16B1aB73CF31CCD50ffDCcE6a6369e0c1480 |
| mWETH mock token, stands in for WETH (Ether) | 0xD0D4B84dfb9c3f027743361795925C0709568B65 |
| mWETH mock price feed | 0xf2cA1c84cD5f13023424D4BA7974931313A6899B |
| mGOOGL mock token, stands in for GOOGLc (Alphabet stock) | 0xEF8d8F3a1DB307068919271b3b93a00CAB09eD89 |
| mGOOGL mock price feed | 0x287121e08AC9FEaff8BbD313F608C56939d60205 |
| mMETA mock token, stands in for METAc (Meta stock) | 0xD4305d9bD2E8bEce0CC65d84EA5CBBD4ff890565 |
| mMETA mock price feed | 0x4a88609e9dB4fD51D787e2de6B6b0B8Bd88E684A |
| mSPCX mock token, stands in for SPCXc (SpaceX tokenized share) | 0x55d9D0f95ae080E8B37DBE0A022C0858117de0ed |
| mSPCX mock price feed | 0xc08fd0EDD83299dE0737Be3CEf8EcDCDA0e74E66 |
| mPAXG mock token, stands in for PAXG (PAX Gold, one troy ounce) | 0x6CaC1bF8f039287C902F61CadBA383045DB5f66E |
| mPAXG mock price feed | 0x752b607Fdb5e1adF668FDE7FafbA5c2f11891799 |
| mTSLA mock token, stands in for TSLAc (Tesla stock), invest only | 0x5AC71595667b8f256d500a8A9Af81d1D1d964942 |
| mTSLA mock price feed | 0xB33867d7416887C1d3Ec3EbDA8b9088A5FFB7C51 |
| mAMZN mock token, stands in for AMZNc (Amazon stock), invest only | 0xAb170e80738c89675a707eDE7d6A5836ad3c2072 |
| mAMZN mock price feed | 0x8c7019CcDeCA2e60Cd390A2CBf9Eb4f489710510 |
| mMSFT mock token, stands in for MSFTc (Microsoft stock), invest only | 0x03a96C0D9440A3b274d90133Bf859740785e3FE2 |
| mMSFT mock price feed | 0x08bfeD39Ae8d6872689C06eA17938B3106c59DB4 |
| mMSTR mock token, stands in for MSTRc (Strategy stock), invest only | 0x2031568E68EC88653EFeE11095F2be02127B49B1 |
| mMSTR mock price feed | 0x7C65ee865ad3C9Fa233C594C81dAc3bf63692Df0 |
| mAMD mock token, stands in for AMDc (AMD stock), invest only | 0x7b1FA3EC4927426f0A696Aa0deaEb5057BC6940E |
| mAMD mock price feed | 0xCA98350b3ECc0552713880Cecb4DDF0D9cBe5fc0 |
| mSPX mock token, stands in for deSPXA (S&P 500 fund token) | 0xb69D3f9c140439AC2A4E69944636fd4CA26E0B03 |
| mSPX mock price feed | 0xB5AB9D28588d7c23a014598618AC54f59c3381c2 |
| mSGOV mock token, stands in for wtSGOV (0-3 month US Treasuries), invest only | 0xF36e571290B9Aa019d388013da2a373537E80Df3 |
| mSGOV mock price feed | 0xED87Ee4eA81C7ab42Ffc5497Ea58f4AC634001E6 |
| Mock exchange | 0x551CcBb51D5f0155db23220783bb8D7c175fB088 |
| Mock sell desk (buys mock assets back for test USDC, 10 test USDC reserve) | 0x4118Cdd7aC0Ea1f24cF611b888D980f520c0Cba2 |
| Mock interest vault | 0xa854B8872512FA930860A9A9B15FD336745c0922 |

Fees, fixed at deployment: the live testnet contracts charge 0.1 percent (10 bps) on recurring buys and 0 on borrowing and earning (founder decision November 30, 2026). One-time buys, limit orders, take profit, gifts and withdrawals are free. On-chain fees cannot be changed and are capped in code at 0.2 percent. The 0.1 percent private payroll fee is collected by the app, paid by the business on top of salaries as one confidential Fairblock transfer per payday (employees receive their full pay). Fee wallet on testnet: the demo wallet 0xC0F2c3CDd7D11FC9eC388ff2B2F57d81A38190df, which has a Fairblock account so private payroll fees can be received. LimitOrders runs with no price age limit on testnet (limitOrdersMaxPriceAge 0), because the mock feeds only move when the demo wallet changes them. Shortest payroll rhythm on testnet: 60 seconds (so a schedule can be shown in a demo). On mainnet it would be 1 day.

### The judges' sequence on testnet (December 2, 2026)

Run on the current (fourteenth) deployment, addresses above. It first ran on November 14, 2026 on the third deployment (deployments/base-sepolia-v3-retired.json); the table below is the run on the current contracts.

Deposit, borrow, repay, withdraw, with a stress scenario, in the mAAPL / USDC market on Morpho. One test wallet played employer, employee and demo operator. Raw output: deployments/judge-sequence.txt.

| Step | Transaction |
|---|---|
| 0. Employee sets emergency rule (health <= 1.5 -> 50% of salary) | https://sepolia.basescan.org/tx/0x76854ca69ae15605cb4a973d55f8f218e0c46dc57383f6b15e4950bc713a7cf4 |
| 1a. Employer approves USDC | https://sepolia.basescan.org/tx/0xb04a8930d91256abae6d423787b1eca0d1afab33ebc5c4599879023c0320b6d3 |
| 1b. Employer runs payroll (5 USDC salary) | https://sepolia.basescan.org/tx/0xe1ab8d779ce38959bae37b532eb39f8ce6d9bfbd931976cf594fdc8f0eaf82c5 |
| 2. DEPOSIT: employee claims, 40% SIP buys mAAPL into the vault | https://sepolia.basescan.org/tx/0xc34e213b069a204ad439abc2b8da9eff1781573a72e8d4c65a5e59eb8297e734 |
|  | Result: vault 0x4693Ad18d85b9CEf0A7BF951d98B2D5DF6718771 holds 560224 mAAPL (8 decimals) |
| 3. BORROW: vault posts the stock and borrows 0.60 USDC from Morpho | https://sepolia.basescan.org/tx/0xa54e2a8f38af0445f61556a839b8d2a88404456076ca1e336d86ecc85ab4fc9a |
|  | Result: loan health 2083331666666666666 (1e18 = liquidation line) |
| 4a. STRESS: overnight gap, mock price drops 30% (357 -> 249.90) | https://sepolia.basescan.org/tx/0x3108ca2ae24e63192427a821d36855187d67849a0773b1ac47fb1f4167287c5d |
|  | Result: loan health after the gap 1458331666666666666, emergency rule active: true |
| 4b. Employer runs the next payroll (4 USDC) | https://sepolia.basescan.org/tx/0x269b8857b1bcd505bf4f358e552ba791313d10273120bfd7d4e47ba88592cb55 |
| 4c. EMERGENCY RULE: payday while the loan is risky, 50% of salary buys stock for collateral | https://sepolia.basescan.org/tx/0xeee2b5038526180a4aaf4dd2f31f365b9c80f839b10ac95a33937832bb416499 |
|  | Result: collateral went from 560224 to 1359743, loan health now 3539580000000000000 |
| 4d. STRESS: transfers of the mock stock are paused | https://sepolia.basescan.org/tx/0xdf4cb679609fb9315de0a876e2d0dcd2a0f9eab9517f217c80f23dccad97ac48 |
| 4e. Approve USDC for repaying | https://sepolia.basescan.org/tx/0xff629b55ed1cfc4e2a517a7e72f46983af18b64955c29419880ce8d706983065 |
| 4f. REPAY during the pause still works (0.20 USDC) | https://sepolia.basescan.org/tx/0x4eb34a9d8f46d7e94fc7b6d17e3754fc093bf3d569813f6b37fe2bf6fbc02205 |
|  | Result: checked: taking collateral out during the pause is refused |
| 4g. Transfers resume | https://sepolia.basescan.org/tx/0x0944a499e0ea728ef3177fff98fee2c86d26881e890d596eed5d37184dd76f54 |
| 4h. Price recovers to 357 | https://sepolia.basescan.org/tx/0xd7731da8446b978412dabe73c79315d2865d18c91472d9e8b5598fdbf5b2f6f8 |
| 5. REPAY: the whole loan | https://sepolia.basescan.org/tx/0x7cbf594f248ef20b3df0dcf061e79de2534bbdabcd2fce6c9eecaa9a3375b3a1 |
| 5b. Remove the USDC allowance | https://sepolia.basescan.org/tx/0xaf77a725128b916fb8855fffc08022fa3a4d94ca73c377b6fcb3c7fbec69bc76 |
| 6. WITHDRAW: all stock back to the wallet | https://sepolia.basescan.org/tx/0x3492a54ec7f62673f1a3deb6309a6f43c8938462d97fc97eacf1491d81eadd8c |
|  | Result: final: debt 0, collateral 0, wallet mAAPL 1359743 |

Numbers in the results use raw units: the stock token has 8 decimals, and loan health is scaled so that 1000000000000000000 is the liquidation line.

### Recurring payroll on testnet (November 14, 2026)

The employer funds the treasury once, starts a schedule, and two paydays are released a minute apart. Run on an earlier deployment that is now retired, so the transactions point to old contracts. Raw output: deployments/schedule-demo.txt.

| Step | Transaction |
|---|---|
| S1. Employer approves USDC | https://sepolia.basescan.org/tx/0x06d603db337df23fa0e9ce78d34fb2a020ef69a6b73c5c5b44b387a92322b107 |
| S2. Employer funds the treasury with 3 USDC | https://sepolia.basescan.org/tx/0x1f7ea014b3a868d0b8b45a2f31d5a7c55001f7af4ee2391df3780a120bd9623d |
| S3. Employer starts a recurring payroll (1 USDC, every minute on testnet) | https://sepolia.basescan.org/tx/0x9632d14291ce36b17f84d968cdd2c00bf39bc1288e3bf2ece257c6baecc82786 |
| S4. First payday released from the treasury | https://sepolia.basescan.org/tx/0x8e621029c5706f5a92fa72e19841f37dd1517d6f5bafa1b8fcc1638500c70ee6 |
| S5. Second payday released a minute later | https://sepolia.basescan.org/tx/0x4f614c1e9fc40a8b68a7df37e0982ef96162d3e6daafee601694d1ca2f39506b |
| S6. Employer pauses the schedule | https://sepolia.basescan.org/tx/0x12c9bbe6b105af89d338fe11aa0d44207796d9741201f28726b3365ed8a490dc |
| S7. Employer withdraws the unused treasury | https://sepolia.basescan.org/tx/0x17a14a9b8d08edd8b641e4c3e3e5e769c18286c69375988ee9be0b136c3d7da2 |
|  | Result: claimable for the employee: 2000000 [2e6] |

### Deploy and run commands (PowerShell)

    forge script script/Deploy.s.sol --rpc-url base_sepolia --broadcast --slow --gas-estimate-multiplier 150
    & "C:\Program Files\Git\bin\bash.exe" script/judge-sequence.sh

Both read the test wallet key from .env, which is never committed. Both refuse to run on any network other than Base Sepolia.

## Frontend

The web app lives in the `web` folder (Next.js, TypeScript, wagmi, viem, Tailwind).

Pages:

- Home: what Stackday is, what is real and what is mocked, the risk note.
- Home: net worth in your vault, holdings, your plans (recurring salary, payday plan, recurring buys, emergency rule), loans, your name and attendance check-in.
- My pay: release a due payday, claim to any address, choose a share (0, 10, 20 percent or custom) and split it across assets, once or every payday.
- Invest: buy once or on a schedule without an employer, one plan per asset. Earn interest on idle USDC.
- Borrow: borrow, repay, withdraw, and the emergency rule.
- Risk: borrowing cost, borrow limit, loan health, liquidation price, repayment options, a stress test for 10, 20 and 30 percent gaps (plus your own), what paused collateral transfers do, price freshness, and the exact Morpho market used.
- Payroll: treasury, team list, pay once or start a schedule, pause and resume, attendance, past paydays. Pay the team pays normal and private (Fairblock) salaries with one Pay all button that never pays anyone twice, and shows the 0.1 percent private payroll fee before you pay.
- Research: the weekly report, and My themes.
- Gifts: send, open, decline or take back a gift box.
- Chat assistant: a dock on every app page, on Base Sepolia only.
- Demo panel (testnet only): price drop, market closed and reopened lower, paused transfers, price recovery, quick payday. Only the demo wallet that owns the mocks can use the market switches.

Run it on your computer (PowerShell):

    cd web
    npm install
    npm run dev

Then open http://localhost:3000. To look at any address without connecting a wallet, add `?view=0x...` to an app page address, for example http://localhost:3000/dashboard?view=0xC0F2c3CDd7D11FC9eC388ff2B2F57d81A38190df

After redeploying contracts, refresh the app's addresses and contract interfaces with:

    forge build
    python web/scripts/gen-abis.py

Publish a new version of the site (from the web folder, after signing in once with `vercel login`):

    & "C:\Users\Cloakie\.npm-global\vercel.cmd" --prod --yes

## Account database (Supabase), optional

Status: connected on the live site since November 14, 2026 (created through Vercel's Supabase integration, which supplies the keys automatically). Checked with web/scripts/test-account-api.sh: 21 of 21 checks pass.

Names, saved team lists and attendance are stored in a Supabase database. Money never depends on it: salaries, vaults and loans live on-chain. Without the database the site still works and those three features switch themselves off.

To connect it:

1. Create a free project at https://supabase.com.
2. In the project, open the SQL editor, paste the contents of supabase/schema.sql and run it.
3. In Project Settings, API, copy the Project URL and the service_role secret key.
4. In Vercel, open the stackday project, Settings, Environment Variables, and add `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and `SESSION_SECRET` (any long random text). Then publish again.
5. For local development put the same three lines in web/.env.local (see web/.env.example).

The service_role key is a secret. Never commit it and never paste it into a chat.

How it is protected: every table has row level security on with no public policies, so browsers cannot read or write the database directly. The site's server does, and only after checking a signature from the wallet (a free signature, not a transaction). An employer can only see and change their own team list. Attendance is a record for the employer to look at and does not change anyone's pay.

## Working together

Two people build Stackday, each with their own AI coding assistant: the founder (Cloakie47) and a contributor (growthmindsetgg). GitHub is the single source of truth. Whatever is on the `main` branch is the real product.

### The loop

1. Pick one task. Tasks live in GitHub Issues. Assign it to yourself so the other person does not start the same thing.
2. Get the latest code: `git pull` on `main`.
3. Make a branch named after you and the task, for example `gg/sign-in-nonce` or `cloakie/landing-copy`.
4. Build it. Run the checks: `forge test` for contracts, and `npm run build` inside `web` for the site.
5. Push the branch and open a pull request. Say what changed, what was tested and what was not.
6. The automatic checks run on the pull request. The other person reads it and approves.
7. Merge into `main`. Delete the branch.
8. The founder publishes the site from `main`.

Never push straight to `main`. Small pull requests, merged often, are better than one large one: two assistants editing the same files for days will collide.

### Who does what

| Area | Lead |
|---|---|
| Product decisions, the anchor, what is in or out | Founder |
| Publishing the live site, the testnet deployment, the database | Founder (they hold the accounts and keys) |
| Design feedback, wording, the submission video and posts | Founder |
| Building features, contracts, research, security fixes | Contributor, with the founder building alongside on separate tasks |
| Reviewing each other's pull requests | Both |

Split work by area so two people are not in the same files: for example one on `src/` and `test/`, the other on `web/`.

### Shared things and how not to break them

- The live site: only published from `main`, by the founder. Do not publish from a branch.
- The testnet deployment: `deployments/base-sepolia.json` is the official one that the live site uses. Do not overwrite it. To deploy your own copy for testing, write to a different file: set `DEPLOYMENTS_FILE=deployments/local-yourname.json` before running the deploy script.
- The demo panel: its price and pause switches only work for the wallet that deployed the mocks. A contributor who needs them deploys their own copy as above.
- The database: there is one live database. Most work does not need it. For database work, create your own free Supabase project, run `supabase/schema.sql` in it, and put its keys in your own `web/.env.local`.
- Secrets: every person uses their own test wallet and their own keys. Keys are never shared in chat, in issues, in pull requests or in git.
- Contract changes mean a new deployment, new addresses and a site update. Agree on them in an issue first, and do them one at a time.

### The docs each assistant should read first

`docs/START-HERE.md`, then `CLAUDE.md` (the rules), then `docs/ANCHOR.md` (what we are building and what is left) and `docs/SECURITY-CHECKLIST.md`.

## Feedback loop

The plan is to get a working product in front of team members as early as possible, collect what they say, and keep upgrading it.

1. Ship early. Anything merged to `main` and working goes onto the live site, even if it is rough.
2. Ask team members to try it. They need a browser wallet on Base Sepolia with test USDC from https://faucet.circle.com. People who only want to look can open any page with `?view=` and a wallet address.
3. Collect feedback in one place: a GitHub Issue with the label `feedback`, one issue per point, in the person's own words, with the page and what they expected.
4. Triage twice a week. Each item becomes one of: fix now, later, or not doing (with the reason).
5. Fix, publish, and tell the person who reported it.
6. Keep a short list of what changed, so testers know what to look at again.

What we ask testers: could you do the thing without help, did anything confuse or worry you, did the risk screen make the risk clear, and would you actually send part of your salary this way.

## Security review (self-review, November 14, 2026)

This is a review by the builder, not an independent audit (audit pending). Later fixes, including the wallet network check, payday safety, the recurring buy approval and the chat network gate, are listed in docs/SECURITY-CHECKLIST.md under "Release candidate checks".

Fixed:

- Recurring buys in SipRouter can be triggered by anyone and rely on the oracle price for protection. When stock markets are closed that price is frozen. Added a maximum price age (`maxPriceAge`) so a recurring buy refuses a stale price. It is switched off on testnet (the mock feed only moves when the demo operator changes it) and must be set to about 26 hours on mainnet.
- The web app adds a gas margin on every transaction, because Morpho interest accrual makes real gas use higher than the estimate (this caused one failed testnet transaction on November 13).
- The web app no longer tries to post free assets as collateral when borrowing during a transfer pause.

Checked and found sound (each has a test): only the vault owner can move value out, the vault cannot be re-initialised or hijacked, creating someone else's vault first is harmless, the lending and interest adapters only act on the caller's own position and hold nothing between calls, employer treasuries are separate (a schedule can only spend its own employer's treasury), over-repaying only takes the debt, a failed purchase never blocks a salary (with several assets, only the failed part is paid in cash), the fee is fixed and capped and its wallet has no powers, a paused schedule pays nothing and resuming gives no back pay for the paused time.

Not fixed, known limitations:

- No independent audit. Do not use with real money.
- A stranger can send tiny "paydays" to an address. They cannot take or block anything, but they add entries to that address's payday list. The app looks at the latest 60 entries, so heavy spam could hide an older unclaimed salary from the screen (it stays claimable).
- A recurring payroll does not pay itself. Someone has to press the button when a payday is due: the employer, the employee, or the app's trigger bot (/api/keeper, called by a Vercel cron on weekdays at 16:00 UTC and by a GitHub Actions trigger, .github/workflows/keeper.yml, every 15 minutes; both are on). GitHub runs scheduled jobs on a best-effort basis, so a run can start late or be skipped; the weekday Vercel cron and Run now are the fallback. Between runs, a due payday waits.
- If the treasury is short, a due payday waits. Employees are not guaranteed future paydays: nothing is locked in advance.
- The emergency rule only acts when a salary is claimed. It is not automatic protection between paydays.
- The mainnet exchange adapter buys from a single Aerodrome pool and has only been tested with a stock token. BTC and ETH on mainnet would need their own pools configured.
- The real stock tokens have an issuer who can pause, block or seize tokens. No contract can protect against that. During a pause a loan cannot be topped up, only repaid.
- A vault has one owner key and no recovery. Losing the key loses access to the vault.
- Morpho, the interest venue, USDC and the price feeds are outside code that Stackday depends on.
- The 180-day take-back lets an employer recover a salary that was never claimed.
- The account database is a normal web service. Names, team lists (including salaries the employer typed in) and attendance stored there are only as private as that database and its keys.
- Limit orders (src/LimitOrders.sol, deployed on the testnet December 2, 2026): each order's price floor is fixed when it is placed. On testnet the routes are mocks at the feed price, so nothing can be taken. On mainnet, a take profit that is reached, or a limit sell triggered long after the price ran past the limit, could be sandwiched by whoever triggers it, up to the gap between the floor and the market. The floor needs tightening before any mainnet use (see the contract notes).
- On testnet the demo wallet owns the mocks, so it can change prices, pause the mock tokens and mint them. That is deliberate and is not part of the real contracts.
