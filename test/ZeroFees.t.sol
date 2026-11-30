// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {BaseTest} from "./Base.t.sol";
import {EmployeeVault} from "../src/EmployeeVault.sol";
import {VaultFactory} from "../src/VaultFactory.sol";

/// The revenue model of November 30, 2026: no borrowing or lending fees. A factory deployed with
/// borrow 0 and earn 0 (as script/Deploy.s.sol now does) must send nothing to the fee wallet on
/// borrow, repay or stop earning, even with a fee wallet set.
contract ZeroFeesTest is BaseTest {
    address internal treasury = makeAddr("treasury");
    VaultFactory internal zeroFactory;
    EmployeeVault internal vault;

    function setUp() public override {
        super.setUp();
        address[] memory tokens = new address[](1);
        address[] memory adapters = new address[](1);
        tokens[0] = address(stock);
        adapters[0] = address(adapter);
        zeroFactory = new VaultFactory(tokens, adapters, address(yieldAdapter), treasury, 0, 0);
        vault = EmployeeVault(zeroFactory.createVault(alice));

        vm.prank(demoAdmin);
        stock.setMinter(address(this), true);
        stock.mint(alice, 100 * S);
        vm.startPrank(alice);
        stock.approve(address(vault), type(uint256).max);
        vault.depositStock(address(stock), 100 * S);
        vault.addCollateral(address(stock), 100 * S);
        vm.stopPrank();
    }

    function test_noFee_onBorrowAndRepay_afterAYear() public {
        vm.prank(alice);
        vault.borrow(address(stock), 0, 1000 * U, aliceBank);
        assertEq(usdc.balanceOf(aliceBank), 1000 * U, "full amount received");
        vm.warp(block.timestamp + 365 days);
        assertEq(vault.borrowFeeOf(address(stock)), 0, "no fee builds up");
        uint256 total = vault.totalOwed(address(stock));
        assertEq(total, vault.debtOf(address(stock)), "owed is only the Morpho loan");
        usdc.mint(bob, total);
        vm.startPrank(bob);
        usdc.approve(address(vault), type(uint256).max);
        vault.repay(address(stock), type(uint256).max);
        vm.stopPrank();
        assertEq(vault.debtOf(address(stock)), 0, "loan closed");
        assertEq(usdc.balanceOf(treasury), 0, "nothing to the fee wallet");
    }

    function test_noFee_onStopEarning_withInterest() public {
        usdc.mint(address(vault), 10_000 * U);
        vm.prank(alice);
        vault.earn(10_000 * U);
        vm.warp(block.timestamp + 365 days);
        usdc.mint(address(yieldVault), 400 * U);
        vm.prank(alice);
        uint256 out = vault.stopEarning(type(uint256).max, aliceBank);
        assertApproxEqAbs(out, 10_400 * U, 3, "the person keeps all the interest");
        assertEq(usdc.balanceOf(treasury), 0, "nothing to the fee wallet");
        assertEq(vault.earnFeeOwed(), 0);
    }
}
