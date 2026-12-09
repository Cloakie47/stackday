// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RTForkBase} from "./RTForkBase.sol";
import {MarketParams} from "../../../src/interfaces/IMorpho.sol";
import {EmployeeVault} from "../../../src/EmployeeVault.sol";

interface IMorphoLiq2 {
    function liquidate(MarketParams memory, address, uint256, uint256, bytes memory) external returns (uint256, uint256);
}

/// Red team: AAPLc issuer controls (block, global pause, seize) and USDC blocklist, simulated on the fork with
/// vm.mockCallRevert on the real token address and pranked transfers for seize. These prove how Stackday reacts to a
/// reverting or drained token, not the live B20 transfer rules (the fork may run older B20 logic).
contract RTForkIssuerTest is RTForkBase {
    bytes4 constant TRANSFER = IERC20.transfer.selector;
    bytes4 constant TRANSFER_FROM = IERC20.transferFrom.selector;

    function _pause() internal {
        vm.mockCallRevert(address(aaplc), abi.encodeWithSelector(TRANSFER), bytes("PAUSED"));
        vm.mockCallRevert(address(aaplc), abi.encodeWithSelector(TRANSFER_FROM), bytes("PAUSED"));
    }

    function _loan(uint16 capBps) internal returns (EmployeeVault vault, uint256 coll) {
        uint256 bought;
        (vault, bought) = _aliceBuys(1000 * U, 2000);
        vm.startPrank(alice);
        vault.setBorrowCapBps(capBps);
        vault.addCollateral(address(aaplc), bought);
        vault.borrow(address(aaplc), 0, vault.borrowLimit(address(aaplc)) - 1, aliceBank);
        vm.stopPrank();
        coll = bought;
    }

    // ------------------------------------------------------------- blocked vault / blocked Payroll

    function test_I1_blockedVault_claimBuySkipped_salaryInUsdc_pos_afterUnblock() public {
        uint256 r1 = _pay(alice, 1000 * U);
        uint256 r2 = _pay(alice, 1000 * U);
        address v = factory.predictVault(alice);
        vm.mockCallRevert(address(aaplc), abi.encodeWithSelector(TRANSFER_FROM, address(payroll), v), bytes("BLOCKED_VAULT"));
        vm.recordLogs();
        vm.prank(alice);
        payroll.claimWithSip(r1, aliceBank, address(aaplc), 2000, 0);
        assertEq(_skipReason(), bytes("BLOCKED_VAULT"));
        assertEq(usdc.balanceOf(aliceBank), 1000 * U, "salary not stuck");
        assertEq(aaplc.balanceOf(address(payroll)), 0, "bought AAPLc was undone, not stranded");
        vm.clearMockedCalls();
        vm.prank(alice);
        payroll.claimWithSip(r2, aliceBank, address(aaplc), 2000, 0);
        assertGt(aaplc.balanceOf(v), 0);
    }

    function test_I2_blockedPayroll_poolCannotPayPayroll_buySkipped() public {
        uint256 r1 = _pay(alice, 1000 * U);
        vm.mockCallRevert(address(aaplc), abi.encodeWithSelector(TRANSFER, address(payroll)), bytes("BLOCKED_PAYROLL"));
        vm.recordLogs();
        vm.prank(alice);
        payroll.claimWithSip(r1, aliceBank, address(aaplc), 2000, 0);
        assertGt(_skipReason().length, 0);
        assertEq(usdc.balanceOf(aliceBank), 1000 * U);
        assertEq(usdc.balanceOf(address(payroll)), 0);
    }

    // ------------------------------------------------------------- global pause

    function test_I3_globalPause_claimSkipped_withdrawAndLiquidationRevert_repayWorks() public {
        (EmployeeVault vault, uint256 coll) = _loan(8500);
        uint256 r = _pay(alice, 1000 * U);
        uint256 bank0 = usdc.balanceOf(aliceBank);
        _pause();

        // salary still paid
        vm.recordLogs();
        vm.prank(alice);
        payroll.claimWithSip(r, aliceBank, address(aaplc), 2000, 0);
        assertEq(_skipReason(), abi.encodeWithSignature("Error(string)", "TF"), "pool's transfer of AAPLc failed");
        assertEq(usdc.balanceOf(aliceBank) - bank0, 1000 * U);

        // AAPLc cannot leave Morpho or the vault
        vm.prank(alice);
        vm.expectRevert();
        vault.removeCollateral(address(aaplc), 1);

        // a price gap during the pause: the loan is underwater but cannot be liquidated (lenders carry the risk)
        (, int256 answer,,,) = _round();
        _mockFeed((answer * 70) / 100, block.timestamp);
        assertLt(vault.healthFactor(address(aaplc)), 1e18);
        MarketParams memory p = lending.marketParams();
        deal(address(usdc), liquidator, 1000 * U);
        vm.startPrank(liquidator);
        usdc.approve(address(morpho), type(uint256).max);
        vm.expectRevert();
        IMorphoLiq2(address(morpho)).liquidate(p, address(vault), coll / 4, 0, "");
        vm.stopPrank();

        // repay in USDC still works
        uint256 owed = vault.totalOwed(address(aaplc));
        deal(address(usdc), alice, owed);
        vm.startPrank(alice);
        usdc.approve(address(vault), owed);
        vault.repay(address(aaplc), type(uint256).max);
        vm.stopPrank();
        assertEq(vault.debtOf(address(aaplc)), 0);

        // ...but the collateral stays stuck until the issuer lifts the pause
        vm.prank(alice);
        vm.expectRevert();
        vault.withdraw(address(aaplc), coll, alice);
        vm.clearMockedCalls();
        vm.prank(alice);
        vault.withdraw(address(aaplc), coll, alice);
        assertEq(aaplc.balanceOf(alice), coll);
    }

    /// Observation: an AAPLc pause does not stop new USDC borrows (only USDC moves), while liquidation is impossible.
    function test_INFO_globalPause_borrowStillWorks() public {
        (EmployeeVault vault, uint256 bought) = _aliceBuys(1000 * U, 2000);
        vm.prank(alice);
        vault.addCollateral(address(aaplc), bought);
        _pause();
        vm.prank(alice);
        vault.borrow(address(aaplc), 0, 20 * U, alice);
        assertEq(usdc.balanceOf(alice), 20 * U);
    }

    // ------------------------------------------------------------- blocked recipient

    function test_I4_blockedWithdrawRecipient_reverts_pos_otherRecipientWorks() public {
        (EmployeeVault vault, uint256 bought) = _aliceBuys(1000 * U, 2000);
        address blocked = makeAddr("blocked");
        vm.mockCallRevert(address(aaplc), abi.encodeWithSelector(TRANSFER, blocked), bytes("BLOCKED_TO"));
        vm.prank(alice);
        vm.expectRevert(bytes("BLOCKED_TO"));
        vault.withdraw(address(aaplc), bought, blocked);
        vm.prank(alice);
        vault.withdraw(address(aaplc), bought, alice);
        assertEq(aaplc.balanceOf(alice), bought);
    }

    function test_I5_usdcBlockedSalaryRecipient_claimReverts_salaryKept_pos_otherRecipient() public {
        uint256 r = _pay(alice, 1000 * U);
        vm.mockCallRevert(address(usdc), abi.encodeWithSelector(TRANSFER, aliceBank), bytes("USDC_BLACKLISTED"));
        vm.prank(alice);
        vm.expectRevert(bytes("USDC_BLACKLISTED"));
        payroll.claimWithSip(r, aliceBank, address(aaplc), 2000, 0);
        assertEq(payroll.claimable(r, alice), 1000 * U, "still claimable");
        address other = makeAddr("other");
        vm.prank(alice);
        payroll.claimWithSip(r, other, address(aaplc), 2000, 0);
        assertEq(usdc.balanceOf(other), 800 * U);
    }

    // ------------------------------------------------------------- seize

    function test_I6_seizeFromVault_vaultKeepsWorking() public {
        (EmployeeVault vault, uint256 bought) = _aliceBuys(1000 * U, 2000);
        address issuer = makeAddr("issuer");
        vm.prank(address(vault)); // simulates seize (skips allowances and policies)
        aaplc.transfer(issuer, bought);
        vm.prank(alice);
        vm.expectRevert();
        vault.withdraw(address(aaplc), bought, alice);
        // the vault keeps working for new pay
        uint256 r = _pay(alice, 1000 * U);
        vm.prank(alice);
        payroll.claimWithSip(r, aliceBank, address(aaplc), 2000, 0);
        uint256 now_ = aaplc.balanceOf(address(vault));
        vm.prank(alice);
        vault.withdraw(address(aaplc), now_, alice);
        assertEq(aaplc.balanceOf(alice), now_);
    }

    /// Seize from Morpho's shared balance: Morpho's books still credit Alice, but her collateral cannot be withdrawn.
    function test_I7_seizeFromMorpho_lockedCollateralStuck() public {
        (EmployeeVault vault, uint256 bought) = _aliceBuys(1000 * U, 2000);
        vm.prank(alice);
        vault.addCollateral(address(aaplc), bought);
        uint256 all = aaplc.balanceOf(address(morpho));
        vm.prank(address(morpho));
        aaplc.transfer(makeAddr("issuer"), all);
        assertEq(vault.collateralOf(address(aaplc)), bought, "books unchanged");
        vm.prank(alice);
        vm.expectRevert();
        vault.withdraw(address(aaplc), bought, alice);
    }
}
