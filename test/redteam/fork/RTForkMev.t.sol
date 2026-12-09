// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {console2} from "forge-std/Test.sol";
import {RTForkBase, RTSeller} from "./RTForkBase.sol";

/// Red team: sandwiching the claim buy on the real Aerodrome AAPLc/USDC pool.
contract RTForkMevTest is RTForkBase {
    /// Runs front-run -> victim claim (minOut 0) -> back-run. Returns attacker profit (signed, 6 dp)
    /// and the victim's AAPLc and whether the buy happened.
    function _sandwich(uint256 victimUsdc, uint256 frontUsdc)
        internal
        returns (int256 profit, uint256 victimGot, bool bought)
    {
        uint256 runId = _pay(alice, victimUsdc);
        RTSeller seller = new RTSeller(pool, aaplc, usdc);
        if (frontUsdc > 0) {
            deal(address(usdc), attacker, frontUsdc);
            vm.startPrank(attacker);
            usdc.approve(address(swapper), frontUsdc);
            swapper.swapExactUsdcForStock(address(aaplc), frontUsdc, 0, address(seller));
            vm.stopPrank();
        }
        vm.prank(alice);
        payroll.claimWithSip(runId, aliceBank, address(aaplc), 10_000, 0);
        address v = factory.predictVault(alice);
        victimGot = aaplc.balanceOf(v);
        bought = victimGot > 0;
        if (frontUsdc > 0) {
            uint256 back = seller.sellAll(attacker);
            profit = int256(back) - int256(frontUsdc);
        }
    }

    /// Measures, for a 10,000 USDC claim buy, the largest front-run that still lets the buy through, the victim's
    /// fill against the oracle and against an un-attacked buy, and the attacker's result after selling back.
    function test_MEV_sandwichWindow_measure() public {
        uint256 victim = 10_000 * U;
        uint256 oracleAmt = _oracleAmount(victim);
        uint256 snap = vm.snapshotState();
        (, uint256 clean,) = _sandwich(victim, 0);
        vm.revertToState(snap);
        console2.log("oracle amount for 10k (8dp)", oracleAmt);
        console2.log("clean fill (8dp)", clean, "bps of oracle", clean * 10_000 / oracleAmt);

        uint256[9] memory sizes =
            [uint256(2_000), 5_000, 10_000, 15_000, 20_000, 25_000, 30_000, 40_000, 50_000];
        int256 bestProfit = type(int256).min;
        uint256 bestSize;
        uint256 worstVictim = clean;
        for (uint256 i; i < sizes.length; ++i) {
            snap = vm.snapshotState();
            (int256 p, uint256 got, bool ok) = _sandwich(victim, sizes[i] * U);
            vm.revertToState(snap);
            console2.log("front-run USDC", sizes[i]);
            console2.log("  victim bought?", ok, "fill bps of oracle", got * 10_000 / oracleAmt);
            console2.logInt(p);
            if (ok) {
                // the floor always holds
                assertGe(got, (oracleAmt * 9950) / 10_000, "floor breached");
                if (got < worstVictim) worstVictim = got;
                if (p > bestProfit) {
                    bestProfit = p;
                    bestSize = sizes[i];
                }
            }
        }
        console2.log("worst victim fill vs clean, bps lost", (clean - worstVictim) * 10_000 / clean);
        console2.log("best attacker size (USDC)", bestSize);
        console2.logInt(bestProfit);
    }

    /// Lead: the floor is relative to a price that may be up to 26 hours old. The pool trades all the time. When AAPL
    /// falls after the feed's last update (after hours, a holiday eve), the pool is below the oracle, the victim's floor
    /// is far under a fair fill, and a sandwich can take the whole gap. Modelled with the feed 5% above the pool,
    /// updated 20 hours ago (inside the 26 hour window).
    function test_FINDING_staleGap_sandwichTakesTheGap() public {
        (, int256 answer,,,) = _round();
        _mockFeed((answer * 105) / 100, block.timestamp - 20 hours);
        uint256 victim = 10_000 * U;
        uint256 oracleAmt = _oracleAmount(victim);
        uint256 snap = vm.snapshotState();
        (, uint256 clean,) = _sandwich(victim, 0);
        vm.revertToState(snap);
        console2.log("clean fill (8dp)", clean, "floor", (oracleAmt * 9950) / 10_000);

        uint256[7] memory sizes = [uint256(50_000), 100_000, 150_000, 200_000, 250_000, 300_000, 400_000];
        int256 bestProfit = type(int256).min;
        uint256 bestSize;
        uint256 worstVictim = clean;
        for (uint256 i; i < sizes.length; ++i) {
            snap = vm.snapshotState();
            (int256 p, uint256 got, bool ok) = _sandwich(victim, sizes[i] * U);
            vm.revertToState(snap);
            console2.log("front-run USDC", sizes[i], ok ? "victim bought" : "victim skipped");
            console2.log("  victim fill bps of clean", ok ? got * 10_000 / clean : 0);
            console2.logInt(p);
            if (ok) {
                assertGe(got, (oracleAmt * 9950) / 10_000, "floor holds against the (stale) oracle");
                if (got < worstVictim) worstVictim = got;
                if (p > bestProfit) {
                    bestProfit = p;
                    bestSize = sizes[i];
                }
            }
        }
        uint256 lostBps = (clean - worstVictim) * 10_000 / clean;
        console2.log("victim loss vs clean fill, bps", lostBps);
        console2.log("best attacker size (USDC)", bestSize);
        console2.logInt(bestProfit);
        assertGt(lostBps, 100, "victim loses far more than the 50 bps the floor suggests");
        assertGt(bestProfit, 0, "the sandwich is profitable");
    }
}
