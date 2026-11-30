// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Errors} from "@openzeppelin/contracts/interfaces/draft-IERC6093.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {LimitOrders} from "../src/LimitOrders.sol";
import {EmployeeVault} from "../src/EmployeeVault.sol";
import {ISwapAdapter, ISellAdapter} from "../src/interfaces/IAdapters.sol";
import {MockStockToken} from "../src/mocks/Mocks.sol";
import {LimitOrdersBase, RiggedRoute} from "./LimitOrdersBase.sol";

/// @dev A sell route that tries to re-enter LimitOrders in the middle of a fill, through every entry point.
/// Each re-entry would otherwise succeed or fail with a different error, so only the guard explains the revert.
contract ReentrantRoute is ISellAdapter {
    LimitOrders public lo;
    uint256 public targetId;
    uint8 public mode; // 1 fill, 2 cancel (an order this route owns), 3 fillLeg, 4 latch, 5 cancelAll, 6 place

    function arm(LimitOrders lo_, uint256 id, uint8 m) external {
        lo = lo_;
        targetId = id;
        mode = m;
    }

    function placeOwn(LimitOrders lo_, address asset) external returns (uint256) {
        return lo_.placeLimitBuy(asset, 1e6, 1e30, 0, uint40(block.timestamp + 1 days));
    }

    function swapExactStockForUsdc(address asset, uint256, uint256, address) external returns (uint256) {
        if (mode == 1) lo.fill(targetId);
        else if (mode == 2) lo.cancel(targetId);
        else if (mode == 3) lo.fillLeg(targetId, 0);
        else if (mode == 4) lo.latch(targetId);
        else if (mode == 5) lo.cancelAll();
        else lo.placeLimitBuy(asset, 1e6, 1e30, 0, uint40(block.timestamp + 1 days));
        return 0;
    }
}

contract LimitOrdersTest is LimitOrdersBase {
    // ================================================================== limit buy

    function test_limitBuy_fillsIntoOwnVault_atOrBelowLimit() public {
        _give(alice, address(usdc), 1000 * U);
        _approve(alice, address(usdc), 700 * U);
        uint256 id = _buy(alice, address(aapl), 700 * U, 340e18, 100);

        // price 350 > limit 340: no fill, order stays open
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(LimitOrders.PriceNotReached.selector, 350e18, 340e18));
        lo.fill(id);
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Open));

        _price(aaplFeed, 340e8);
        vm.prank(keeper);
        uint256 out = lo.fill(id);

        assertEq(out, (700 * U * 1e8) / 340e6, "bought at the feed price");
        assertEq(aapl.balanceOf(_vault(alice)), out, "asset in alice's vault");
        assertEq(EmployeeVault(_vault(alice)).owner(), alice);
        assertEq(usdc.balanceOf(alice), 300 * U, "exactly the order amount left the wallet");
        assertEq(aapl.balanceOf(keeper) + usdc.balanceOf(keeper), 0, "keeper gets nothing");
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Filled));
        _assertHoldsNothing();
    }

    function test_limitBuy_floorIsLimitMinusSlippage_roundedUp() public {
        _give(alice, address(usdc), 1000 * U);
        uint256 id = _buy(alice, address(aapl), 700 * U, 350e18, 100);
        LimitOrders.Order memory o = lo.getOrder(id);
        // 700 / 350 = 2 tokens, minus 1% = 1.98 tokens
        assertEq(o.minOut, 198_000_000);
        assertEq(o.amountIn, 700 * U);
        assertEq(o.owner, alice);
        assertEq(o.asset, address(aapl));
    }

    // ================================================================== limit sell

    function test_limitSell_fillsUsdcIntoOwnVault_atOrAboveLimit() public {
        _give(alice, address(aapl), 3e8);
        _approve(alice, address(aapl), 2e8);
        uint256 id = _sell(alice, address(aapl), 2e8, 400e18, 100);

        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(LimitOrders.PriceNotReached.selector, 350e18, 400e18));
        lo.fill(id);

        _price(aaplFeed, 400e8);
        vm.prank(keeper);
        uint256 out = lo.fill(id);
        assertEq(out, 796 * U, "desk pays 800 minus 0.5%");
        assertEq(usdc.balanceOf(_vault(alice)), 796 * U, "USDC in alice's vault");
        assertEq(usdc.balanceOf(alice), 0, "nothing to the wallet");
        assertEq(aapl.balanceOf(alice), 1e8, "exactly the order amount left the wallet");
        assertEq(usdc.balanceOf(keeper), 0);
        _assertHoldsNothing();
    }

    function test_limitSell_neverBelowFloor_deskSpreadBlocksZeroSlippage() public {
        _give(alice, address(aapl), 2e8);
        _approve(alice, address(aapl), 2e8);
        uint256 id = _sell(alice, address(aapl), 2e8, 400e18, 0); // floor = exactly 800 USDC
        _price(aaplFeed, 400e8);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(MockSellDeskSlippage, 796 * U, 800 * U));
        lo.fill(id);
        // stays open; fills once the market pays at least the floor
        _price(aaplFeed, 403e8);
        vm.prank(keeper);
        uint256 out = lo.fill(id);
        assertGe(out, 800 * U);
    }

    bytes4 internal constant MockSellDeskSlippage = bytes4(keccak256("SlippageExceeded(uint256,uint256)"));

    // ================================================================== take profit

    function _tp(address who, uint32 gainBps, uint256 start) internal returns (uint256 id) {
        address[] memory a = new address[](2);
        uint128[] memory m = new uint128[](2);
        (a[0], a[1]) = (address(aapl), address(weth));
        (m[0], m[1]) = (2e8, 1e17); // 700 + 350 = 1050 USDC
        vm.prank(who);
        id = lo.placeTakeProfit(a, m, gainBps, start, 100, _in(30 days));
    }

    function test_takeProfit_latchesAtTarget_thenEachAssetSellsSeparately() public {
        _give(alice, address(aapl), 2e8);
        _give(alice, address(weth), 1e17);
        _approve(alice, address(aapl), 2e8);
        _approve(alice, address(weth), 1e17);
        uint256 id = _tp(alice, 1000, 0); // +10%: target 1155
        LimitOrders.Order memory o = lo.getOrder(id);
        assertEq(o.startValue, 1050 * U);
        assertEq(o.targetValue, 1155 * U);
        LimitOrders.Leg[] memory legs = lo.legsOf(id);
        assertEq(legs[0].minUsdcOut, 693 * U); // 700 minus 1%
        assertEq(legs[1].minUsdcOut, 346_500_000); // 350 minus 1%

        vm.expectRevert(abi.encodeWithSelector(LimitOrders.NotReached.selector, 1050 * U, 1155 * U));
        lo.latch(id);
        vm.expectRevert(abi.encodeWithSelector(LimitOrders.NotReached.selector, 1050 * U, 1155 * U));
        lo.fillLeg(id, 0);

        _price(aaplFeed, 403e8); // 806 + 350 = 1156 >= 1155
        vm.prank(keeper);
        lo.latch(id);
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Reached));

        // the latch holds even if the price falls back; each sale still meets its own floor
        _price(aaplFeed, 360e8);
        vm.prank(keeper);
        uint256 out0 = lo.fillLeg(id, 0);
        assertEq(out0, (720 * U * 9950) / 10_000);
        vm.prank(keeper);
        lo.fillLeg(id, 1);
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Filled));
        assertEq(usdc.balanceOf(_vault(alice)), out0 + (350 * U * 9950) / 10_000);
        assertEq(aapl.balanceOf(alice) + weth.balanceOf(alice), 0);
        _assertHoldsNothing();
    }

    function test_takeProfit_missingAssetIsSkipped_othersStillSell() public {
        _give(alice, address(aapl), 2e8);
        _approve(alice, address(aapl), 2e8);
        _approve(alice, address(weth), 1e17); // approved, but alice has no weth any more
        uint256 id = _tp(alice, 1000, 0);
        _price(aaplFeed, 403e8);

        vm.prank(keeper);
        vm.expectPartialRevert(IERC20Errors.ERC20InsufficientBalance.selector); // weth not in the wallet: this leg stays open
        lo.fillLeg(id, 1);
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Open), "a failed leg does not latch");

        vm.prank(keeper);
        lo.fillLeg(id, 0); // latches inline and sells
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Reached));
        assertEq(lo.soldMask(id), 1);
        vm.prank(keeper);
        vm.expectRevert(LimitOrders.LegAlreadySold.selector);
        lo.fillLeg(id, 0);

        // weth comes back later: that leg can still sell
        _give(alice, address(weth), 1e17);
        vm.prank(keeper);
        lo.fillLeg(id, 1);
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Filled));
    }

    function test_takeProfit_legFloorFixedAtCreation_blocksCheapSale() public {
        _give(alice, address(aapl), 2e8);
        _give(alice, address(weth), 1e17);
        _approve(alice, address(aapl), 2e8);
        _approve(alice, address(weth), 1e17);
        uint256 id = _tp(alice, 1000, 0);
        _price(wethFeed, 6000e8); // weth leg 600: total 1300, reached
        lo.latch(id);
        _price(aaplFeed, 300e8); // aapl leg now 600, below its floor of 693
        vm.expectPartialRevert(MockSellDeskSlippage); // the desk pays less than the floor fixed at creation
        lo.fillLeg(id, 0);
        lo.fillLeg(id, 1); // weth still sells
        assertEq(lo.soldMask(id), 2);
    }

    function test_takeProfit_customStart_andRefusesAlreadyReached() public {
        // custom start 1000: +10% = 1100 > today's 1050, accepted
        uint256 id = _tp(alice, 1000, 1000 * U);
        assertEq(lo.getOrder(id).targetValue, 1100 * U);
        // custom start 600: +10% = 660 <= today's 700, would fire at once
        address[] memory a = new address[](1);
        uint128[] memory m = new uint128[](1);
        (a[0], m[0]) = (address(aapl), 2e8);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(LimitOrders.AlreadyReached.selector, 700 * U, 660 * U));
        lo.placeTakeProfit(a, m, 1000, 600 * U, 100, _in(1 days));
    }

    function test_takeProfit_laterDepositsNeverMoveTheTrigger() public {
        _give(alice, address(aapl), 2e8);
        uint256 id = _tp(alice, 1000, 0);
        _give(alice, address(aapl), 100e8); // alice buys a lot more
        vm.expectRevert(abi.encodeWithSelector(LimitOrders.NotReached.selector, 1050 * U, 1155 * U));
        lo.latch(id);
        assertEq(lo.takeProfitValue(id), 1050 * U);
    }

    function test_takeProfit_refusesBadInput() public {
        address[] memory a = new address[](2);
        uint128[] memory m = new uint128[](2);
        (a[0], a[1]) = (address(aapl), address(aapl));
        (m[0], m[1]) = (1e8, 1e8);
        vm.startPrank(alice);
        vm.expectRevert(LimitOrders.BadLegs.selector); // duplicate
        lo.placeTakeProfit(a, m, 1000, 0, 100, _in(1 days));
        a[1] = address(weth);
        m[1] = 0;
        vm.expectRevert(LimitOrders.BadLegs.selector); // zero amount
        lo.placeTakeProfit(a, m, 1000, 0, 100, _in(1 days));
        m[1] = 1e17;
        vm.expectRevert(LimitOrders.BadGain.selector);
        lo.placeTakeProfit(a, m, 99, 0, 100, _in(1 days));
        vm.expectRevert(LimitOrders.BadGain.selector);
        lo.placeTakeProfit(a, m, 100_001, 0, 100, _in(1 days));
        vm.expectRevert(LimitOrders.BadSlippage.selector);
        lo.placeTakeProfit(a, m, 1000, 0, 501, _in(1 days));
        vm.expectRevert(LimitOrders.BadLegs.selector);
        lo.placeTakeProfit(new address[](0), new uint128[](0), 1000, 0, 100, _in(1 days));
        vm.expectRevert(LimitOrders.BadLegs.selector);
        lo.placeTakeProfit(a, new uint128[](1), 1000, 0, 100, _in(1 days));
        address[] memory many = new address[](17);
        vm.expectRevert(LimitOrders.BadLegs.selector);
        lo.placeTakeProfit(many, new uint128[](17), 1000, 0, 100, _in(1 days));
        a[1] = address(usdc);
        vm.expectRevert(abi.encodeWithSelector(LimitOrders.UnsupportedAsset.selector, address(usdc)));
        lo.placeTakeProfit(a, m, 1000, 0, 100, _in(1 days));
        // under 1 USDC in total
        address[] memory one = new address[](1);
        uint128[] memory tiny = new uint128[](1);
        (one[0], tiny[0]) = (address(aapl), 1000); // 0.0035 USDC
        vm.expectRevert(LimitOrders.TooSmall.selector);
        lo.placeTakeProfit(one, tiny, 1000, 0, 100, _in(1 days));
        vm.stopPrank();
    }

    // ================================================================== cancel, expiry, nonces

    function test_cancel_onlyOwner_andCancelledNeverFills() public {
        _give(alice, address(usdc), 100 * U);
        _approve(alice, address(usdc), 100 * U);
        uint256 id = _buy(alice, address(aapl), 100 * U, 400e18, 100);
        vm.prank(bob);
        vm.expectRevert(LimitOrders.NotOwner.selector);
        lo.cancel(id);
        vm.prank(alice);
        lo.cancel(id);
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Cancelled));
        vm.expectRevert(LimitOrders.NotOpen.selector);
        lo.fill(id);
        vm.prank(alice);
        vm.expectRevert(LimitOrders.NotOpen.selector);
        lo.cancel(id);
        assertEq(usdc.balanceOf(alice), 100 * U);
    }

    function test_cancelAll_voidsEveryOlderOrder_notNewerOnes() public {
        _give(alice, address(usdc), 300 * U);
        _approve(alice, address(usdc), 300 * U);
        uint256 a = _buy(alice, address(aapl), 100 * U, 400e18, 100);
        uint256 b = _tp(alice, 1000, 0);
        vm.prank(alice);
        lo.cancelAll();
        uint256 c = _buy(alice, address(aapl), 100 * U, 400e18, 100);
        assertEq(uint256(lo.stateOf(a)), uint256(LimitOrders.State.Cancelled));
        assertEq(uint256(lo.stateOf(b)), uint256(LimitOrders.State.Cancelled));
        vm.expectRevert(LimitOrders.NotOpen.selector);
        lo.fill(a);
        vm.expectRevert(LimitOrders.NotOpen.selector);
        lo.latch(b);
        lo.fill(c);
        assertEq(uint256(lo.stateOf(c)), uint256(LimitOrders.State.Filled));
        uint256[] memory mine = lo.ordersOf(alice);
        assertEq(mine.length, 3);
        (uint256 m0, uint256 m1, uint256 m2) = (mine[0], mine[1], mine[2]);
        assertEq(m0, a);
        assertEq(m1, b);
        assertEq(m2, c);
        assertEq(lo.ordersOf(bob).length, 0);
    }

    function test_reachedTakeProfit_canBeCancelled_stopsRemainingLegs() public {
        _give(alice, address(aapl), 2e8);
        _give(alice, address(weth), 1e17);
        _approve(alice, address(aapl), 2e8);
        _approve(alice, address(weth), 1e17);
        uint256 id = _tp(alice, 1000, 0);
        _price(aaplFeed, 403e8);
        lo.fillLeg(id, 0);
        vm.prank(alice);
        lo.cancel(id);
        vm.expectRevert(LimitOrders.NotOpen.selector);
        lo.fillLeg(id, 1);
        assertEq(weth.balanceOf(alice), 1e17);
    }

    function test_expiry_neverFillsAfter_andMax90Days() public {
        _give(alice, address(usdc), 100 * U);
        _approve(alice, address(usdc), 100 * U);
        vm.startPrank(alice);
        vm.expectRevert(LimitOrders.BadExpiry.selector);
        lo.placeLimitBuy(address(aapl), 100 * U, 400e18, 100, uint40(block.timestamp + 90 days + 1));
        vm.expectRevert(LimitOrders.BadExpiry.selector);
        lo.placeLimitBuy(address(aapl), 100 * U, 400e18, 100, uint40(block.timestamp));
        uint256 id = lo.placeLimitBuy(address(aapl), 100 * U, 400e18, 100, uint40(block.timestamp + 90 days));
        vm.stopPrank();
        vm.warp(block.timestamp + 90 days);
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Expired));
        vm.expectRevert(LimitOrders.Expired.selector);
        lo.fill(id);
        uint256 tp = _tp(alice, 1000, 0);
        vm.warp(block.timestamp + 30 days);
        _price(aaplFeed, 1000e8);
        vm.expectRevert(LimitOrders.Expired.selector);
        lo.latch(tp);
        vm.expectRevert(LimitOrders.Expired.selector);
        lo.fillLeg(tp, 0);
    }

    function test_reachedTakeProfit_expires() public {
        _give(alice, address(aapl), 2e8);
        _approve(alice, address(aapl), 2e8);
        uint256 id = _tp(alice, 1000, 0);
        _price(aaplFeed, 403e8);
        lo.latch(id);
        vm.warp(block.timestamp + 30 days);
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Expired));
        vm.expectRevert(LimitOrders.Expired.selector);
        lo.fillLeg(id, 0);
    }

    function test_filledNeverFillsTwice() public {
        _give(alice, address(usdc), 300 * U);
        _approve(alice, address(usdc), 300 * U);
        uint256 id = _buy(alice, address(aapl), 100 * U, 400e18, 100);
        lo.fill(id);
        vm.expectRevert(LimitOrders.NotOpen.selector);
        lo.fill(id);
        vm.prank(alice);
        vm.expectRevert(LimitOrders.NotOpen.selector);
        lo.cancel(id);
        assertEq(usdc.balanceOf(alice), 200 * U);
    }

    function test_wrongKind_andUnknownId() public {
        uint256 tp = _tp(alice, 1000, 0);
        vm.expectRevert(LimitOrders.WrongKind.selector);
        lo.fill(tp);
        vm.expectRevert(LimitOrders.WrongKind.selector);
        lo.fill(999);
        _give(alice, address(usdc), 100 * U);
        uint256 b = _buy(alice, address(aapl), 100 * U, 400e18, 100);
        vm.expectRevert(LimitOrders.WrongKind.selector);
        lo.latch(b);
        vm.expectRevert(LimitOrders.WrongKind.selector);
        lo.fillLeg(b, 0);
        assertEq(uint256(lo.stateOf(999)), uint256(LimitOrders.State.None));
        _give(alice, address(aapl), 2e8);
        _approve(alice, address(aapl), 2e8);
        _price(aaplFeed, 403e8);
        vm.expectRevert(LimitOrders.BadLegs.selector);
        lo.fillLeg(tp, 2);
    }

    function test_place_refusesBadInput() public {
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(LimitOrders.UnsupportedAsset.selector, address(0xBEEF)));
        lo.placeLimitBuy(address(0xBEEF), 100 * U, 1e18, 100, _in(1 days));
        vm.expectRevert(abi.encodeWithSelector(LimitOrders.UnsupportedAsset.selector, address(usdc)));
        lo.placeLimitSell(address(usdc), 100 * U, 1e18, 100, _in(1 days));
        vm.expectRevert(LimitOrders.BadPrice.selector);
        lo.placeLimitBuy(address(aapl), 100 * U, 0, 100, _in(1 days));
        vm.expectRevert(LimitOrders.BadPrice.selector);
        lo.placeLimitBuy(address(aapl), 100 * U, 1e36 + 1, 100, _in(1 days));
        vm.expectRevert(LimitOrders.BadSlippage.selector);
        lo.placeLimitSell(address(aapl), 1e8, 350e18, 501, _in(1 days));
        vm.expectRevert(LimitOrders.TooSmall.selector);
        lo.placeLimitBuy(address(aapl), 999_999, 350e18, 100, _in(1 days));
        vm.expectRevert(LimitOrders.TooSmall.selector);
        lo.placeLimitSell(address(aapl), 0, 350e18, 100, _in(1 days));
        vm.expectRevert(LimitOrders.TooSmall.selector);
        lo.placeLimitSell(address(aapl), 28_000, 350e18, 100, _in(1 days)); // 0.98 USDC
        vm.stopPrank();
    }

    // ================================================================== approvals

    function test_revokedApproval_fillFails_orderStaysOpen_thenFillsAfterReapprove() public {
        _give(alice, address(aapl), 2e8);
        _approve(alice, address(aapl), 2e8);
        uint256 id = _sell(alice, address(aapl), 2e8, 350e18, 100);
        _approve(alice, address(aapl), 0);
        vm.expectPartialRevert(IERC20Errors.ERC20InsufficientAllowance.selector);
        lo.fill(id);
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Open));
        _approve(alice, address(aapl), 2e8);
        lo.fill(id);
        assertEq(aapl.allowance(alice, address(lo)), 0, "exact approval used up");
    }

    function test_twoOrdersShareOneApproval_eachTakesOnlyItsOwn() public {
        _give(alice, address(usdc), 1000 * U);
        _approve(alice, address(usdc), 300 * U); // enough for the first only
        uint256 a = _buy(alice, address(aapl), 200 * U, 400e18, 100);
        uint256 b = _buy(alice, address(weth), 200 * U, 4000e18, 100);
        lo.fill(a);
        assertEq(usdc.allowance(alice, address(lo)), 100 * U);
        vm.expectPartialRevert(IERC20Errors.ERC20InsufficientAllowance.selector);
        lo.fill(b);
        assertEq(uint256(lo.stateOf(b)), uint256(LimitOrders.State.Open));
        _approve(alice, address(usdc), 200 * U);
        lo.fill(b);
        assertEq(usdc.balanceOf(alice), 600 * U, "exactly 200 + 200 left the wallet");
        assertEq(usdc.allowance(alice, address(lo)), 0);
    }

    function test_walletShort_fillFails_orderStaysOpen() public {
        _give(alice, address(usdc), 50 * U);
        _approve(alice, address(usdc), 100 * U);
        uint256 id = _buy(alice, address(aapl), 100 * U, 400e18, 100);
        vm.expectPartialRevert(IERC20Errors.ERC20InsufficientBalance.selector);
        lo.fill(id);
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Open));
    }

    // ================================================================== stale price

    function test_stalePrice_blocksFill_whenAgeLimitSet() public {
        lo = _deploy(ISwapAdapter(address(swap)), ISellAdapter(address(desk)), 1 hours);
        _give(alice, address(usdc), 100 * U);
        _approve(alice, address(usdc), 100 * U);
        uint256 id = _buy(alice, address(aapl), 100 * U, 400e18, 100);
        vm.warp(block.timestamp + 1 hours + 1);
        vm.expectRevert(abi.encodeWithSelector(LimitOrders.StalePrice.selector, address(aapl), uint256(T0)));
        lo.fill(id);
        _price(aaplFeed, 350e8); // fresh again
        lo.fill(id);
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Filled));
    }

    function test_stalePrice_blocksTakeProfitLatch() public {
        lo = _deploy(ISwapAdapter(address(swap)), ISellAdapter(address(desk)), 1 hours);
        uint256 id = _tp(alice, 1000, 0);
        _price(aaplFeed, 500e8);
        vm.warp(block.timestamp + 2 hours);
        _price(aaplFeed, 500e8); // aapl fresh, weth stale
        vm.expectRevert(abi.encodeWithSelector(LimitOrders.StalePrice.selector, address(weth), uint256(T0)));
        lo.latch(id);
    }

    // ================================================================== malicious trigger, routes, reentrancy

    function test_maliciousTrigger_cannotRedirectOrOverspend() public {
        _give(alice, address(usdc), 1000 * U);
        _approve(alice, address(usdc), 1000 * U); // a generous approval
        uint256 id = _buy(alice, address(aapl), 100 * U, 400e18, 100);
        address mallory = makeAddr("mallory");
        vm.prank(mallory);
        lo.fill(id);
        assertEq(usdc.balanceOf(alice), 900 * U, "only the order amount");
        assertEq(aapl.balanceOf(mallory) + usdc.balanceOf(mallory), 0);
        vm.prank(mallory);
        vm.expectRevert(LimitOrders.NotOpen.selector);
        lo.fill(id);
        vm.prank(mallory);
        vm.expectRevert(LimitOrders.NotOwner.selector);
        lo.cancel(id);
        vm.prank(mallory);
        lo.cancelAll(); // only voids mallory's own (none)
        assertEq(lo.nonceOf(alice), 0);
    }

    function test_shortPayingRoute_reverts_onWhatWasActuallyReceived() public {
        RiggedRoute route = new RiggedRoute(IERC20(address(usdc)), prices);
        usdc.mint(address(route), 1_000_000 * U);
        vm.prank(admin);
        aapl.setMinter(address(route), true);
        lo = _deploy(ISwapAdapter(address(route)), ISellAdapter(address(route)), 0);

        _give(alice, address(aapl), 2e8);
        _approve(alice, address(aapl), 2e8);
        uint256 s = _sell(alice, address(aapl), 2e8, 350e18, 100); // floor 693
        route.set(9_800, 10_000); // pays 686
        vm.expectRevert(abi.encodeWithSelector(LimitOrders.ReceivedTooLittle.selector, 686 * U, 693 * U));
        lo.fill(s);

        _give(alice, address(usdc), 700 * U);
        _approve(alice, address(usdc), 700 * U);
        uint256 b = _buy(alice, address(aapl), 700 * U, 350e18, 100); // floor 1.98
        vm.expectRevert(abi.encodeWithSelector(LimitOrders.ReceivedTooLittle.selector, 196_000_000, 198_000_000));
        lo.fill(b);

        route.set(10_000, 9_000); // fair price, but leaves 10% of the input behind
        vm.expectRevert(LimitOrders.RouteLeftover.selector);
        lo.fill(s);
        vm.expectRevert(LimitOrders.RouteLeftover.selector);
        lo.fill(b);

        route.set(10_000, 10_000);
        lo.fill(s);
        lo.fill(b);
        _assertHoldsNothing();
    }

    /// Sandwich: the attacker pushes the pool before the trigger. The owner never gets less than the floor:
    /// the fill reverts and the order waits.
    function test_sandwich_neverPushesOwnerBelowFloor() public {
        RiggedRoute pool = new RiggedRoute(IERC20(address(usdc)), prices);
        usdc.mint(address(pool), 1_000_000 * U);
        lo = _deploy(ISwapAdapter(address(swap)), ISellAdapter(address(pool)), 0);
        _give(alice, address(aapl), 2e8);
        _approve(alice, address(aapl), 2e8);
        uint256 id = _sell(alice, address(aapl), 2e8, 350e18, 100); // floor 693
        for (uint256 r = 9_000; r < 9_900; r += 50) {
            pool.set(r, 10_000);
            vm.expectPartialRevert(LimitOrders.ReceivedTooLittle.selector);
            lo.fill(id);
        }
        pool.set(9_900, 10_000); // exactly the floor
        assertEq(lo.fill(id), 693 * U);
    }

    function test_reentrancy_blockedInEveryEntryPoint() public {
        ReentrantRoute evil = new ReentrantRoute();
        lo = _deploy(ISwapAdapter(address(swap)), ISellAdapter(address(evil)), 0);
        _give(alice, address(aapl), 10e8);
        _approve(alice, address(aapl), 10e8);
        uint256 a = _sell(alice, address(aapl), 1e8, 350e18, 100);
        uint256 b = _sell(alice, address(aapl), 1e8, 350e18, 100);
        uint256 own = evil.placeOwn(lo, address(aapl)); // the route may cancel this one itself
        uint256 tp = _tp(alice, 1000, 0); // target not reached: latch or fillLeg would fail with NotReached
        uint256[6] memory targets = [b, own, tp, tp, 0, 0];
        for (uint8 m = 1; m <= 6; m++) {
            evil.arm(lo, targets[m - 1], m);
            vm.expectRevert(ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
            lo.fill(a);
        }
        assertEq(uint256(lo.stateOf(a)), uint256(LimitOrders.State.Open));
        assertEq(uint256(lo.stateOf(own)), uint256(LimitOrders.State.Open));
        assertEq(lo.nonceOf(address(evil)), 0);
        assertEq(aapl.balanceOf(alice), 10e8);
    }

    /// A take profit part sold through a broken or pushed route: the owner gets at least the part's floor or
    /// nothing happens, and the latch stays.
    function test_takeProfitLeg_riggedRoute_floorOrNothing() public {
        RiggedRoute route = new RiggedRoute(IERC20(address(usdc)), prices);
        usdc.mint(address(route), 1_000_000 * U);
        lo = _deploy(ISwapAdapter(address(swap)), ISellAdapter(address(route)), 0);
        _give(alice, address(aapl), 2e8);
        _give(alice, address(weth), 1e17);
        _approve(alice, address(aapl), 2e8);
        _approve(alice, address(weth), 1e17);
        uint256 id = _tp(alice, 1000, 0); // floors: 693 and 346.5
        _price(aaplFeed, 403e8); // aapl leg worth 806
        lo.latch(id);
        route.set(8_500, 10_000); // pays 685.1 for the aapl leg: below its 693 floor
        vm.expectRevert(abi.encodeWithSelector(LimitOrders.ReceivedTooLittle.selector, 685_100_000, 693 * U));
        lo.fillLeg(id, 0);
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Reached));
        route.set(9_900, 10_000); // pays 346.5 for weth: exactly its floor
        assertEq(lo.fillLeg(id, 1), 346_500_000);
        assertEq(usdc.balanceOf(_vault(alice)), 346_500_000);
        _assertHoldsNothing();
    }

    function test_pausedAsset_doesNotBlockCancel() public {
        _give(alice, address(aapl), 2e8);
        _approve(alice, address(aapl), 2e8);
        uint256 id = _sell(alice, address(aapl), 2e8, 350e18, 100);
        vm.prank(admin);
        aapl.setTransfersPaused(true);
        vm.expectRevert(MockStockToken.TransfersPaused.selector);
        lo.fill(id);
        vm.prank(alice);
        lo.cancel(id);
    }

    function test_deskReserveTooLow_orderWaits() public {
        MockSellDeskSmall();
        _give(alice, address(aapl), 2e8);
        _approve(alice, address(aapl), 2e8);
        uint256 id = _sell(alice, address(aapl), 2e8, 350e18, 100);
        vm.expectPartialRevert(bytes4(keccak256("ReserveTooLow(uint256,uint256)")));
        lo.fill(id);
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Open));
    }

    function MockSellDeskSmall() internal {
        uint256 extra = usdc.balanceOf(address(desk)) - 10 * U;
        vm.prank(admin);
        desk.withdraw(IERC20(address(usdc)), admin, extra);
    }

    function test_constructor_refusesZeroAddresses() public {
        vm.expectRevert(LimitOrders.ZeroAddress.selector);
        new LimitOrders(IERC20(address(0)), factory, swap, desk, prices, 0);
        vm.expectRevert(LimitOrders.ZeroAddress.selector);
        new LimitOrders(IERC20(address(usdc)), factory, ISwapAdapter(address(0)), desk, prices, 0);
    }

    function test_donatedTokens_doNotChangeFills() public {
        usdc.mint(address(lo), 5 * U); // someone sends USDC straight to the contract
        _give(alice, address(aapl), 2e8);
        _approve(alice, address(aapl), 2e8);
        uint256 id = _sell(alice, address(aapl), 2e8, 350e18, 100);
        uint256 out = lo.fill(id);
        assertEq(usdc.balanceOf(_vault(alice)), out);
        assertEq(out, 6965 * U / 10);
        assertEq(usdc.balanceOf(address(lo)), 5 * U);
    }
}
