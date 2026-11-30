# Real wallet check (about 10 minutes, plus optional extras)

For growthmindsetgg, with a real browser wallet on Base Sepolia. This checks the release candidate by hand, the way a judge would click it. Nothing here touches Base mainnet or real money.

## Before you start

- **Where:** the Vercel preview of the release candidate (the link Vercel posts on the release candidate's pull request), or a local build (`cd web; npm install; npm run dev`, then http://localhost:3000). Do NOT use the production site https://stackday-rho.vercel.app unless Justin says he has deployed the release candidate there.
- **Wallet:** a test-only wallet, set to Base Sepolia. Never use a wallet that holds real money.
- **Test money:** about 10 test USDC from https://faucet.circle.com (choose Base Sepolia) and a little Base Sepolia test ETH for gas (for example from the Coinbase Developer Platform faucet). A second test wallet is needed for steps 7 to 9; without one, skip them and write "not checked".
- **Fees you should see:** the preview reads the live testnet contracts, so it shows the OLD fees until Justin's redeploy: 0.15% on recurring buys and 0.1% a year in the borrow rate. That is expected. After the redeploy it should show 0.1% and no borrow fee.
- **Not in this check:** limit orders and take profit. Their Orders section on Invest stays hidden until the founder deploys their contract with the next redeploy.
- If a sign-in, profile or chat step says the database or the assistant is "not switched on", the preview is missing its server keys. Write that down and go on.

## Steps

1. **Wrong network first (30 seconds).** Switch your wallet to another network (for example Ethereum Sepolia), open the site and connect. Expect: a red **Switch to Base Sepolia** button. Try any action: it is refused with "Your wallet is on another network. Switch it to Base Sepolia, then try again." No wallet popup asks you to sign. Press **Switch to Base Sepolia** and accept in the wallet.
2. **Connect and set up Personal (1 minute).** Press Start, connect, sign the free sign-in message (no gas). Choose **Personal** and press **Open Personal**. Expect: you land on Home, with a Stackday ID like SD-XXXXXXXX.
3. **One-time buy (1 minute).** Invest, **Buy once**, asset Apple, amount 1. Press **Buy Apple** and sign. Expect: "Bought. The Apple is in your vault." Home shows a little Apple. One-time buys have no fee.
4. **Recurring buy: set, set again, cancel (2 minutes).** On Invest, under **Buy on a schedule**: Each time $5, How often Weekly, How long 4 weeks. Press **Start a recurring buy** and sign (the wallet asks for the plan and an approval of 20 USDC). Expect under **Your recurring buys**: "Approved for all recurring buys: $20.00 in total". Now press **Replace the recurring buy** with exactly the same settings. Expect: the approval still says **$20.00**, not $40.00 (the approval is set, never added). Then press **Cancel** on the plan and sign. Expect: "Recurring plan cancelled.", "No recurring buys yet." and no leftover approval warning. The fee line under the button says 0.15% on the live testnet.
5. **Borrow a tiny amount and repay (2 minutes).** Borrow page: lock your Apple (**Lock $... as collateral**), then borrow 0.1 USDC at **Low risk** (**Borrow USDC**). Expect: the USDC arrives in your wallet, health and the liquidation price show. Then **Repay all** and sign. Expect: the loan shows 0. Testnet markets hold only about 4 test USDC each, so keep it tiny.
6. **Withdraw (30 seconds).** Borrow page, **Take assets out**, asset Apple, **Withdraw**. Expect: the Apple token goes to your wallet (locked assets are released automatically once the loan allows).
7. **Optional extra: gift (1 minute, needs a second wallet or a teammate's Stackday ID).** Gifts, **Send a gift**: 1 test USDC, one stock, to the other wallet or Stackday ID. Press **Send $1.00 gift** and sign. Expect: it shows under Sent. No fee. You can take it back afterwards.
8. **Business: pay one person once (2 minutes, needs a second wallet).** Pick **Business** in the Personal / Business switch at the top (set up as a business owner if asked). On Payroll, add 1 test USDC to the treasury (**Fund treasury**). In **Pay the team**, add one person (your second wallet), salary 1, choose **Once, now**, and press **Pay all 1 · $1.00**. Sign. Expect: the payment confirms, the button does not offer to pay the same person again, and the payday log shows the payment with its transaction link. Pressing the button again must not pay twice.
9. **Optional extra: private payroll screen (1 minute, signing optional).** On Payroll, check that the private payroll balance and **Turn on private pay** or **Unlock private balance** appear. The line **Stackday fee, 0.1% of private payroll** only appears when your own (the owner's) private pay is turned on AND at least one team member has private pay on and is ticked Private, which needs a second wallet that turned on private pay from its team invite. If you have that, tick Private for them and check the fee line (0.1% of their salary, rounded up to the cent). Signing Fairblock steps is optional. If you cannot set it up, write "not checked".
10. **Chat dock (1 minute).** On any app page, the **Ask** button is visible (the site is on Base Sepolia). Ask "how is my loan?" and expect a plain answer. Type `/buy $AAPL 1$` and expect a card with the amounts, which you can close without confirming. Then switch the wallet to another network. Expect, as the code is written: the Ask button STAYS (the chat is tied to the site's network, not the wallet's), but the card says "Switch your wallet to Base Sepolia to confirm" and Confirm stays off. The dock only disappears on a site set up for another network. Switch back to Base Sepolia.
11. **Pages load (30 seconds).** Open Research and its My themes tab, then the Risk page. Expect: no error page. If a number shows a dash with a Retry or Try again button instead of a value, that means a read failed; press it once and write down whether it recovers.
12. **Phone width (30 seconds).** Open the site on a phone, or make the browser window very narrow (about 375 pixels). Check Home, Invest and the chat dock. Expect: nothing cut off, no sideways scrolling, buttons can be tapped.

## Write down

Copy this box into the pull request or an issue, one line per step.

```
Date and time:
Where (preview link or local):
Wallet (name only, never the key):
1  Wrong network refused, switch works:     pass / fail / not checked   notes:
2  Connect, sign in, Personal set up:       pass / fail / not checked   notes:
3  One-time buy 1 USDC:                     pass / fail / not checked   notes:
4  Recurring set 5 x 4 = $20, set again
   still $20, cancel to 0:                  pass / fail / not checked   notes:
5  Borrow 0.1 and repay all:                pass / fail / not checked   notes:
6  Withdraw:                                pass / fail / not checked   notes:
7  Gift 1 USDC:                             pass / fail / not checked   notes:
8  Business pay once, no double pay:        pass / fail / not checked   notes:
9  Private payroll screen, 0.1% fee line:   pass / fail / not checked   notes:
10 Chat dock on Base Sepolia, Confirm off
   on another network:                      pass / fail / not checked   notes:
11 Research, My themes, Risk load:          pass / fail / not checked   notes:
12 Phone width:                             pass / fail / not checked   notes:
Fees shown (recurring / borrow):
Anything confusing or broken:
Transaction links worth keeping:
```
