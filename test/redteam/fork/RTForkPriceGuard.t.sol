// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RTForkBase} from "./RTForkBase.sol";
import {Payroll} from "../../../src/Payroll.sol";
import {EmployeeVault} from "../../../src/EmployeeVault.sol";
import {SlipstreamSwapAdapter} from "../../../src/adapters/SlipstreamSwapAdapter.sol";

/// Red team: the Payroll on-chain price floor and price-age rule on every claim path, on the real pool.
contract RTForkPriceGuardTest is RTForkBase {
    /// Pushes the pool price up with a big buy so any claim buy falls under the 0.5% floor.
    function _frontRun(uint256 usdcIn) internal {
        _buy(attacker, usdcIn);
    }

    // ---------------------------------------------------------------- claimWithSip

    function test_PG1_claimWithSip_pos_minOutZero_buysAtOrAboveFloor() public {
        uint256 runId = _pay(alice, 1000 * U);
        uint256 floor = _floor(200 * U);
        vm.prank(alice);
        payroll.claimWithSip(runId, aliceBank, address(aaplc), 2000, 0);
        assertEq(usdc.balanceOf(aliceBank), 800 * U);
        assertGe(aaplc.balanceOf(factory.vaultOf(alice)), floor);
        _noFunds();
    }

    function test_PG1_claimWithSip_neg_frontRunMinOutZero_skippedBySlippage() public {
        uint256 runId = _pay(alice, 1000 * U);
        _frontRun(60_000 * U);
        vm.recordLogs();
        vm.prank(alice);
        payroll.claimWithSip(runId, aliceBank, address(aaplc), 2000, 0);
        assertEq(_sel(_skipReason()), SlipstreamSwapAdapter.SlippageExceeded.selector, "refused by the floor");
        assertEq(usdc.balanceOf(aliceBank), 1000 * U, "whole salary paid in USDC");
        assertEq(aaplc.balanceOf(factory.predictVault(alice)), 0);
        assertEq(usdc.balanceOf(address(payroll)), 0, "nothing stuck");
    }

    // ---------------------------------------------------------------- claim (standing plan)

    function test_PG2_claim_pos_plan_buysAndPays10bps() public {
        uint256 runId = _pay(alice, 1000 * U);
        vm.prank(alice);
        payroll.setSipPlan(address(aaplc), 1000);
        uint256 fee0 = usdc.balanceOf(A_REAL_SAFE);
        uint256 floor = _floor(100 * U - 0.1e6);
        vm.prank(alice);
        payroll.claim(runId, aliceBank, 0);
        assertEq(usdc.balanceOf(A_REAL_SAFE) - fee0, 0.1e6);
        assertEq(usdc.balanceOf(aliceBank), 900 * U);
        assertGe(aaplc.balanceOf(factory.vaultOf(alice)), floor);
    }

    function test_PG2_claim_neg_plan_frontRun_skipped_noFeeCharged() public {
        uint256 runId = _pay(alice, 1000 * U);
        vm.prank(alice);
        payroll.setSipPlan(address(aaplc), 1000);
        _frontRun(60_000 * U);
        uint256 fee0 = usdc.balanceOf(A_REAL_SAFE);
        vm.recordLogs();
        vm.prank(alice);
        payroll.claim(runId, aliceBank, 0);
        assertEq(_sel(_skipReason()), SlipstreamSwapAdapter.SlippageExceeded.selector);
        assertEq(usdc.balanceOf(A_REAL_SAFE), fee0, "no fee on a refused buy");
        assertEq(usdc.balanceOf(aliceBank), 1000 * U);
    }

    // ---------------------------------------------------------------- claimMany / claimWithSipMany

    function test_PG3_claimMany_pos_emptyMinOuts_buys() public {
        uint256 runId = _pay(alice, 1000 * U);
        vm.prank(alice);
        payroll.setSipPlan(address(aaplc), 1000);
        vm.prank(alice);
        payroll.claimMany(runId, aliceBank, new uint256[](0));
        assertEq(usdc.balanceOf(aliceBank), 900 * U);
        assertGt(aaplc.balanceOf(factory.vaultOf(alice)), 0);
    }

    function test_PG3_claimMany_neg_emptyMinOuts_frontRun_skipped() public {
        uint256 runId = _pay(alice, 1000 * U);
        vm.prank(alice);
        payroll.setSipPlan(address(aaplc), 1000);
        _frontRun(60_000 * U);
        vm.recordLogs();
        vm.prank(alice);
        payroll.claimMany(runId, aliceBank, new uint256[](0));
        assertEq(_sel(_skipReason()), SlipstreamSwapAdapter.SlippageExceeded.selector);
        assertEq(usdc.balanceOf(aliceBank), 1000 * U);
    }

    function test_PG4_claimWithSipMany_neg_frontRun_skipped_pos_after() public {
        uint256 runId = _pay(alice, 1000 * U);
        uint256 runId2 = _pay(alice, 1000 * U);
        address[] memory a = new address[](1);
        uint16[] memory b = new uint16[](1);
        a[0] = address(aaplc);
        b[0] = 3000;
        // positive first (fresh pool)
        vm.prank(alice);
        payroll.claimWithSipMany(runId, aliceBank, a, b, new uint256[](0));
        assertEq(usdc.balanceOf(aliceBank), 700 * U);
        // negative after a front-run
        _frontRun(60_000 * U);
        vm.recordLogs();
        vm.prank(alice);
        payroll.claimWithSipMany(runId2, aliceBank, a, b, new uint256[](0));
        assertEq(_sel(_skipReason()), SlipstreamSwapAdapter.SlippageExceeded.selector);
        assertEq(usdc.balanceOf(aliceBank), 1700 * U);
    }

    // ---------------------------------------------------------------- price age

    function test_PG5_age_pos_exactly26h_stillBuys() public {
        (,,, uint256 updatedAt,) = _round();
        uint256 runId = _pay(alice, 1000 * U);
        vm.warp(updatedAt + 26 hours);
        vm.prank(alice);
        payroll.claimWithSip(runId, aliceBank, address(aaplc), 2000, 0);
        assertEq(usdc.balanceOf(aliceBank), 800 * U, "26h exactly is accepted");
    }

    function test_PG5_age_neg_26hPlus1_skippedStale() public {
        (,,, uint256 updatedAt,) = _round();
        uint256 runId = _pay(alice, 1000 * U);
        vm.warp(updatedAt + 26 hours + 1);
        vm.recordLogs();
        vm.prank(alice);
        payroll.claimWithSip(runId, aliceBank, address(aaplc), 2000, 0);
        assertEq(_sel(_skipReason()), Payroll.StalePrice.selector);
        assertEq(usdc.balanceOf(aliceBank), 1000 * U);
    }

    function test_PG6_age_neg_futureTimestamp_skippedStale() public {
        (, int256 answer,,,) = _round();
        uint256 runId = _pay(alice, 1000 * U);
        _mockFeed(answer, block.timestamp + 1);
        vm.recordLogs();
        vm.prank(alice);
        payroll.claimWithSip(runId, aliceBank, address(aaplc), 2000, 0);
        assertEq(_sel(_skipReason()), Payroll.StalePrice.selector);
        assertEq(usdc.balanceOf(aliceBank), 1000 * U);
    }

    function test_PG7_weekend_neg_54hStale_allClaimPathsSkip() public {
        uint256 r1 = _pay(alice, 1000 * U);
        uint256 r2 = _pay(alice, 1000 * U);
        vm.warp(block.timestamp + 54 hours); // Friday close to Sunday night
        vm.prank(alice);
        payroll.setSipPlan(address(aaplc), 1000);
        vm.prank(alice);
        payroll.claim(r1, aliceBank, 0);
        vm.prank(alice);
        payroll.claimWithSip(r2, aliceBank, address(aaplc), 5000, 0);
        assertEq(usdc.balanceOf(aliceBank), 2000 * U, "no buy at a weekend price");
    }

    // ---------------------------------------------------------------- emergency rule

    function _aliceLoanForEmergency() internal returns (EmployeeVault vault) {
        uint256 bought;
        (vault, bought) = _aliceBuys(1000 * U, 2000);
        vm.prank(alice);
        vault.borrow(address(aaplc), bought, 50 * U, aliceBank);
        vm.prank(alice);
        payroll.setEmergencyRule(address(aaplc), 1000, 10e18); // health ~2.4 is under 10: rule active
        assertTrue(payroll.emergencyActive(alice));
    }

    function test_PG8_emergency_pos_fresh_locksAsCollateral_aboveFloor() public {
        EmployeeVault vault = _aliceLoanForEmergency();
        uint256 coll0 = vault.collateralOf(address(aaplc));
        uint256 runId = _pay(alice, 1000 * U);
        uint256 floor = _floor(100 * U);
        vm.prank(alice);
        payroll.claimWithSip(runId, aliceBank, address(0), 0, 0); // no share chosen, minOut 0
        assertGe(vault.collateralOf(address(aaplc)) - coll0, floor, "10% bought and locked, at or above the floor");
        _assertNoLeftoverAllowances(address(vault));
    }

    function test_PG8_emergency_neg_frontRun_minOutZero_skipped() public {
        EmployeeVault vault = _aliceLoanForEmergency();
        uint256 coll0 = vault.collateralOf(address(aaplc));
        uint256 runId = _pay(alice, 1000 * U);
        uint256 bank0 = usdc.balanceOf(aliceBank);
        _frontRun(60_000 * U);
        vm.recordLogs();
        vm.prank(alice);
        payroll.claimWithSip(runId, aliceBank, address(0), 0, 0);
        assertEq(_sel(_skipReason()), SlipstreamSwapAdapter.SlippageExceeded.selector);
        assertEq(vault.collateralOf(address(aaplc)), coll0);
        assertEq(usdc.balanceOf(aliceBank) - bank0, 1000 * U);
    }

    /// Observation: the emergency rule does nothing on a weekend, the time a Monday gap is most likely.
    function test_PG8_emergency_neg_weekend_ruleSilentlySkips() public {
        EmployeeVault vault = _aliceLoanForEmergency();
        uint256 coll0 = vault.collateralOf(address(aaplc));
        uint256 runId = _pay(alice, 1000 * U);
        vm.warp(block.timestamp + 54 hours);
        assertTrue(payroll.emergencyActive(alice), "rule is active (Morpho oracle has no age check)");
        vm.recordLogs();
        vm.prank(alice);
        payroll.claimWithSip(runId, aliceBank, address(0), 0, 0);
        assertEq(_sel(_skipReason()), Payroll.StalePrice.selector);
        assertEq(vault.collateralOf(address(aaplc)), coll0, "no collateral added over the weekend");
    }

    // ---------------------------------------------------------------- caller's own minOut still binds

    function test_PG9_callerMinOutAboveFloor_isRespected() public {
        uint256 runId = _pay(alice, 1000 * U);
        uint256 high = _oracleAmount(200 * U) * 2; // impossible
        vm.recordLogs();
        vm.prank(alice);
        payroll.claimWithSip(runId, aliceBank, address(aaplc), 2000, high);
        assertEq(_sel(_skipReason()), SlipstreamSwapAdapter.SlippageExceeded.selector);
        assertEq(usdc.balanceOf(aliceBank), 1000 * U);
    }

    // ---------------------------------------------------------------- salary never stuck

    function test_S1_poolDown_buySkipped_salaryPaid_pos_poolBack() public {
        uint256 r1 = _pay(alice, 1000 * U);
        uint256 r2 = _pay(alice, 1000 * U);
        vm.mockCallRevert(pool, abi.encodeWithSelector(bytes4(keccak256("swap(address,bool,int256,uint160,bytes)"))), bytes("POOL_DOWN"));
        vm.recordLogs();
        vm.prank(alice);
        payroll.claimWithSip(r1, aliceBank, address(aaplc), 10_000, 0);
        assertEq(_skipReason(), bytes("POOL_DOWN"));
        assertEq(usdc.balanceOf(aliceBank), 1000 * U, "100% share still paid in USDC");
        assertEq(usdc.balanceOf(address(payroll)), 1000 * U, "only the other unclaimed salary remains");
        vm.clearMockedCalls();
        vm.prank(alice);
        payroll.claimWithSip(r2, aliceBank, address(aaplc), 10_000, 0);
        assertEq(usdc.balanceOf(aliceBank), 1000 * U);
        assertGt(aaplc.balanceOf(factory.vaultOf(alice)), 0);
        assertEq(usdc.balanceOf(address(payroll)), 0);
    }
}
