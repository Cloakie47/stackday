// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RTForkBase} from "./RTForkBase.sol";
import {MarketParams} from "../../../src/interfaces/IMorpho.sol";
import {EmployeeVault} from "../../../src/EmployeeVault.sol";
import {SlipstreamSwapAdapter} from "../../../src/adapters/SlipstreamSwapAdapter.sol";

interface IMorphoLiq {
    function liquidate(MarketParams memory, address, uint256, uint256, bytes memory) external returns (uint256, uint256);
    function withdrawCollateral(MarketParams memory, uint256, address, address) external;
    function borrow(MarketParams memory, uint256, uint256, address, address) external returns (uint256, uint256);
}

/// Liquidator that tries to abuse the Morpho callback to take value out of the vault it liquidates.
contract RTEvilLiquidator {
    IMorphoLiq immutable morpho;
    IERC20 immutable usdc;
    EmployeeVault public target;
    address public stock;
    bytes public withdrawErr;
    bytes public removeErr;

    constructor(address morpho_, IERC20 usdc_) {
        morpho = IMorphoLiq(morpho_);
        usdc = usdc_;
    }

    function go(MarketParams memory p, EmployeeVault v, uint256 seize) external {
        target = v;
        stock = p.collateralToken;
        usdc.approve(address(morpho), type(uint256).max);
        morpho.liquidate(p, address(v), seize, 0, hex"01");
    }

    function onMorphoLiquidate(uint256, bytes calldata) external {
        try target.withdraw(stock, 1, address(this)) {} catch (bytes memory e) { withdrawErr = e; }
        try target.removeCollateral(stock, 1) {} catch (bytes memory e) { removeErr = e; }
    }
}

/// Red team: vault access, borrow limits, health checks, liquidation, approvals and callbacks on the real market.
contract RTForkVaultTest is RTForkBase {
    function _params() internal view returns (MarketParams memory) {
        return lending.marketParams();
    }

    // ------------------------------------------------------------- borrow limit and health

    function test_V1_borrowCap_pos_underCap_ok_neg_overCap_reverts() public {
        (EmployeeVault vault, uint256 bought) = _aliceBuys(1000 * U, 2000);
        vm.prank(alice);
        vault.addCollateral(address(aaplc), bought);
        uint256 limit = vault.borrowLimit(address(aaplc));
        console2.log("borrow limit at the default 50% cap", limit);
        vm.prank(alice);
        vm.expectRevert(); // BorrowCapExceeded(debt, allowed)
        vault.borrow(address(aaplc), 0, limit + 2, aliceBank);
        vm.prank(alice);
        vault.borrow(address(aaplc), 0, limit - 1, aliceBank);
        assertGe(vault.healthFactor(address(aaplc)), 1.99e18, "health about 2 at the 50% cap");
    }

    function test_V2_capRange_neg_8501_and_0_revert_pos_8500_ok() public {
        (EmployeeVault vault,) = _aliceBuys(1000 * U, 1000);
        vm.startPrank(alice);
        vm.expectRevert(EmployeeVault.CapOutOfRange.selector);
        vault.setBorrowCapBps(8501);
        vm.expectRevert(EmployeeVault.CapOutOfRange.selector);
        vault.setBorrowCapBps(0);
        vault.setBorrowCapBps(8500);
        vm.stopPrank();
        assertEq(vault.borrowCapBps(), 8500);
    }

    function test_V3_withdraw_neg_breaksCap_reverts_pos_afterRepay_ok() public {
        (EmployeeVault vault, uint256 bought) = _aliceBuys(1000 * U, 2000);
        vm.prank(alice);
        vault.borrow(address(aaplc), bought, 50 * U, aliceBank);
        vm.prank(alice);
        vm.expectRevert();
        vault.withdraw(address(aaplc), bought, alice); // would leave the loan with no collateral
        vm.prank(alice);
        vm.expectRevert();
        vault.removeCollateral(address(aaplc), bought / 2);
        uint256 owed = vault.totalOwed(address(aaplc));
        vm.startPrank(aliceBank);
        usdc.approve(address(vault), owed);
        vault.repay(address(aaplc), type(uint256).max);
        vm.stopPrank();
        vm.prank(alice);
        vault.withdraw(address(aaplc), bought, alice);
        assertEq(aaplc.balanceOf(alice), bought);
        _assertNoLeftoverAllowances(address(vault));
        _noFunds();
    }

    /// App-only limits: a direct caller is not bound by the 100 USDC wallet cap or the 50% max cap.
    function test_FINDING_appOnlyLimits_directCallerBorrowsPast100UsdcAt85pct() public {
        (EmployeeVault vault, uint256 bought) = _aliceBuys(1000 * U, 6000);
        vm.startPrank(alice);
        vault.setBorrowCapBps(8500); // the app refuses above 5000
        vault.borrow(address(aaplc), bought, 250 * U, alice); // the app caps a wallet at 100
        vm.stopPrank();
        assertEq(vault.debtOf(address(aaplc)) >= 250 * U, true);
        console2.log("health after a direct 250 USDC borrow at the 85% cap", vault.healthFactor(address(aaplc)));
        assertLt(vault.healthFactor(address(aaplc)), 2e18, "below the app's health 2.0 floor");
    }

    // ------------------------------------------------------------- weekend and liquidation

    /// The vault and Morpho both accept a 54-hour-old price: borrowing over the weekend is only stopped by the app.
    function test_FINDING_weekend_borrowAtStalePrice_allowedOnChain() public {
        (EmployeeVault vault, uint256 bought) = _aliceBuys(1000 * U, 2000);
        vm.warp(block.timestamp + 54 hours);
        (,,, uint256 updatedAt,) = _round();
        assertGt(block.timestamp - updatedAt, 26 hours);
        vm.startPrank(alice);
        vault.setBorrowCapBps(8500);
        vault.addCollateral(address(aaplc), bought);
        uint256 limit = vault.borrowLimit(address(aaplc));
        vault.borrow(address(aaplc), 0, limit - 1, aliceBank);
        vm.stopPrank();
        assertGt(vault.debtOf(address(aaplc)), 0, "borrowed at a stale price");
    }

    /// Monday gap: borrowed at the 85% cap on a stale Friday price, AAPL opens 20% lower, a liquidator takes collateral
    /// through the real Morpho market. After it, the owner can still repay and withdraw what is left.
    function test_V4_liquidation_priceDrop_realMorpho_thenOwnerRecovers() public {
        (EmployeeVault vault, uint256 bought) = _aliceBuys(1000 * U, 2000);
        vm.startPrank(alice);
        vault.setBorrowCapBps(8500);
        uint256 limit;
        vault.addCollateral(address(aaplc), bought);
        limit = vault.borrowLimit(address(aaplc));
        vault.borrow(address(aaplc), 0, limit - 1, aliceBank);
        vm.stopPrank();
        uint256 coll = vault.collateralOf(address(aaplc));

        // negative: a healthy loan cannot be liquidated
        MarketParams memory p = _params();
        deal(address(usdc), liquidator, 1000 * U);
        vm.startPrank(liquidator);
        usdc.approve(address(morpho), type(uint256).max);
        vm.expectRevert();
        IMorphoLiq(address(morpho)).liquidate(p, address(vault), coll / 4, 0, "");
        vm.stopPrank();

        vm.warp(block.timestamp + 64 hours);
        (, int256 answer,,,) = _round();
        _mockFeed((answer * 80) / 100, block.timestamp); // Monday open, 20% lower
        console2.log("health after the gap", vault.healthFactor(address(aaplc)));
        assertLt(vault.healthFactor(address(aaplc)), 1e18);

        vm.prank(liquidator);
        (uint256 seized, uint256 repaidAssets) =
            IMorphoLiq(address(morpho)).liquidate(p, address(vault), coll / 4, 0, "");
        console2.log("seized AAPLc", seized, "repaid USDC", repaidAssets);
        assertEq(aaplc.balanceOf(liquidator), seized);
        assertEq(vault.collateralOf(address(aaplc)), coll - seized);

        // owner recovers: repay the rest, withdraw what is left
        uint256 owed = vault.totalOwed(address(aaplc));
        deal(address(usdc), alice, owed);
        vm.startPrank(alice);
        usdc.approve(address(vault), owed);
        vault.repay(address(aaplc), type(uint256).max);
        vault.withdraw(address(aaplc), coll - seized, alice);
        vm.stopPrank();
        assertEq(aaplc.balanceOf(alice), coll - seized);
    }

    /// Reentrancy through the Morpho liquidation callback: the callback cannot take anything out of the vault.
    function test_V5_reentrancy_morphoLiquidateCallback_cannotTouchVault() public {
        (EmployeeVault vault, uint256 bought) = _aliceBuys(1000 * U, 2000);
        vm.startPrank(alice);
        vault.setBorrowCapBps(8500);
        vault.addCollateral(address(aaplc), bought);
        vault.borrow(address(aaplc), 0, vault.borrowLimit(address(aaplc)) - 1, aliceBank);
        vm.stopPrank();
        (, int256 answer,,,) = _round();
        _mockFeed((answer * 80) / 100, block.timestamp);
        RTEvilLiquidator evil = new RTEvilLiquidator(address(morpho), usdc);
        deal(address(usdc), address(evil), 1000 * U);
        uint256 coll = vault.collateralOf(address(aaplc));
        evil.go(_params(), vault, coll / 4);
        assertEq(_sel(evil.withdrawErr()), EmployeeVault.NotOwner.selector);
        assertEq(_sel(evil.removeErr()), EmployeeVault.NotOwner.selector);
    }

    // ------------------------------------------------------------- access at the market and the adapters

    function test_V6_access_attackerCannotMoveVaultPositionAtMorphoOrAdapter() public {
        (EmployeeVault vault, uint256 bought) = _aliceBuys(1000 * U, 2000);
        vm.prank(alice);
        vault.borrow(address(aaplc), bought, 10 * U, aliceBank); // vault has authorised the adapter at Morpho
        MarketParams memory p = _params();
        vm.startPrank(attacker);
        vm.expectRevert(); // Morpho: unauthorized
        IMorphoLiq(address(morpho)).withdrawCollateral(p, 1, address(vault), attacker);
        vm.expectRevert();
        IMorphoLiq(address(morpho)).borrow(p, 1, 0, address(vault), attacker);
        vm.expectRevert(); // adapter acts on the attacker's own (empty, unauthorised) position
        lending.withdrawCollateral(1, attacker);
        vm.expectRevert();
        lending.borrow(1, attacker);
        vm.expectRevert(EmployeeVault.NotOwner.selector);
        vault.withdraw(address(aaplc), 1, attacker);
        vm.expectRevert(EmployeeVault.NotOwner.selector);
        vault.borrow(address(aaplc), 0, 1, attacker);
        vm.stopPrank();
        assertEq(vault.collateralOf(address(aaplc)), bought);
        // positive: the owner can
        vm.prank(alice);
        vault.borrow(address(aaplc), 0, 1 * U, alice);
        assertEq(usdc.balanceOf(alice), 1 * U);
    }

    // ------------------------------------------------------------- approvals

    function test_A1_approvals_pos_fullFlowLeavesZero_neg_spendersCannotPull() public {
        (EmployeeVault vault, uint256 bought) = _aliceBuys(1000 * U, 2000);
        _pay(makeAddr("bob"), 5000 * U); // other salary sits in Payroll
        vm.prank(alice);
        vault.borrow(address(aaplc), bought, 20 * U, aliceBank);
        vm.startPrank(aliceBank);
        usdc.approve(address(vault), 10 * U);
        vault.repay(address(aaplc), 10 * U); // partial repay path
        vm.stopPrank();
        _assertNoLeftoverAllowances(address(vault));
        _noFunds();
        // negative: the adapters cannot pull from Payroll or the vault
        vm.prank(address(swapper));
        vm.expectRevert();
        usdc.transferFrom(address(payroll), attacker, 1);
        vm.prank(address(lending));
        vm.expectRevert();
        aaplc.transferFrom(address(vault), attacker, 1);
        vm.prank(address(morpho));
        vm.expectRevert();
        usdc.transferFrom(address(lending), attacker, 1);
    }

    // ------------------------------------------------------------- swap callback

    function test_R1_swapCallback_neg_directAndOutOfSwap_pos_swapWorks() public {
        deal(address(usdc), address(swapper), 100 * U); // bait
        vm.prank(attacker);
        vm.expectRevert(SlipstreamSwapAdapter.NotActivePool.selector);
        swapper.uniswapV3SwapCallback(int256(100 * U), 0, "");
        vm.prank(pool); // even the real pool, outside a swap
        vm.expectRevert(SlipstreamSwapAdapter.NotActivePool.selector);
        swapper.uniswapV3SwapCallback(int256(100 * U), 0, "");
        deal(address(usdc), address(swapper), 0);
        uint256 got = _buy(attacker, 100 * U);
        assertGt(got, 0);
        assertEq(usdc.balanceOf(address(swapper)), 0);
    }

    /// Observation: USDC sent to the lending adapter by mistake is swept by the next repayAll caller.
    function test_INFO_strayUsdcInLendingAdapter_sweptByNextRepayAll() public {
        (EmployeeVault vault, uint256 bought) = _aliceBuys(1000 * U, 2000);
        vm.prank(alice);
        vault.borrow(address(aaplc), bought, 10 * U, aliceBank);
        deal(address(usdc), address(lending), 7 * U); // someone's mistake
        uint256 owed = vault.totalOwed(address(aaplc));
        vm.startPrank(aliceBank);
        usdc.approve(address(vault), owed);
        vault.repay(address(aaplc), type(uint256).max);
        vm.stopPrank();
        assertEq(usdc.balanceOf(address(vault)), 7 * U, "stray USDC ended in Alice's vault");
    }

    /// Real Sunday block (Nov 29, 2026): the feed is about 54 hours old and Morpho's oracle still answers with it.
    function test_INFO_realSunday_morphoOracleAnswersStalePrice() public {
        address oracle = lending.oracle();
        vm.createSelectFork(vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org")), 63_981_722);
        (,,, uint256 updatedAt,) = _round();
        console2.log("feed age on Sunday (hours)", (block.timestamp - updatedAt) / 3600);
        assertGt(block.timestamp - updatedAt, 26 hours);
        (bool ok, bytes memory ret) = oracle.staticcall(abi.encodeWithSignature("price()"));
        assertTrue(ok, "Morpho oracle has no age check");
        assertGt(abi.decode(ret, (uint256)), 0);
    }
}
