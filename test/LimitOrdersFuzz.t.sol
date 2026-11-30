// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {LimitOrders} from "../src/LimitOrders.sol";
import {ISwapAdapter, ISellAdapter} from "../src/interfaces/IAdapters.sol";
import {MockStockToken, MockPriceFeed} from "../src/mocks/Mocks.sol";
import {LimitOrdersBase, RiggedRoute} from "./LimitOrdersBase.sol";

/// Fuzz tests across 6, 8 and 18 decimals: the floor math, rounding, and "never fills past the limit".
contract LimitOrdersFuzzTest is LimitOrdersBase {
    function _pick(uint256 seed) internal view returns (address) {
        uint256 k = seed % 3;
        return k == 0 ? address(aapl) : k == 1 ? address(weth) : address(six);
    }

    /// Limit sell: the stored floor is exactly ceil(amount x limit x (1 - slippage)), and a fill either reverts
    /// or pays the owner's vault at least that floor, only when the oracle is at or above the limit, taking
    /// exactly the order amount from the wallet.
    function testFuzz_limitSell_neverBelowLimitOrFloor(
        uint256 seed,
        uint256 priceCents,
        uint256 limitCents,
        uint256 valueUsdc,
        uint16 slip
    ) public {
        address asset = _pick(seed);
        priceCents = bound(priceCents, 1, 100_000_000); // 0.01 to 1,000,000 USD
        limitCents = bound(limitCents, 1, 100_000_000);
        valueUsdc = bound(valueUsdc, 1, 50_000);
        slip = uint16(bound(slip, 0, 500));
        uint256 unit = _unit(asset);
        uint256 limitWad = limitCents * 1e16;
        // an amount worth about valueUsdc at the limit price
        uint256 amount = Math.mulDiv(valueUsdc * 1e18, unit, limitWad, Math.Rounding.Ceil);
        vm.assume(amount > 0 && amount < type(uint128).max);

        _give(alice, asset, amount);
        _approve(alice, asset, amount);
        uint256 id = _sell(alice, asset, amount, limitWad, slip);
        uint256 floor = lo.getOrder(id).minOut;
        uint256 expected =
            Math.mulDiv(amount, limitWad * 1e6 * (10_000 - slip), unit * 1e18 * 10_000, Math.Rounding.Ceil);
        assertEq(floor, expected, "floor rounds up, never down");

        _price(_feedOf(asset), int256(priceCents * 1e6));
        uint256 vaultBefore = usdc.balanceOf(_vault(alice));
        vm.prank(keeper);
        try lo.fill(id) returns (uint256 out) {
            assertGe(priceCents * 1e16, limitWad, "filled below the limit price");
            assertGe(out, floor, "paid below the floor");
            assertEq(usdc.balanceOf(_vault(alice)) - vaultBefore, out, "all proceeds to the owner's vault");
            assertEq(IERC20(asset).balanceOf(alice), 0, "exactly the order amount");
        } catch {
            assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Open), "failed fill leaves it open");
            assertEq(IERC20(asset).balanceOf(alice), amount);
        }
        assertEq(usdc.balanceOf(keeper), 0);
        _assertHoldsNothing();
    }

    function testFuzz_limitBuy_neverAboveLimitOrBelowFloor(
        uint256 seed,
        uint256 priceCents,
        uint256 limitCents,
        uint256 usdcIn,
        uint16 slip
    ) public {
        address asset = _pick(seed);
        priceCents = bound(priceCents, 1, 100_000_000);
        limitCents = bound(limitCents, 1, 100_000_000);
        usdcIn = bound(usdcIn, U, 1_000_000 * U);
        slip = uint16(bound(slip, 0, 500));
        uint256 unit = _unit(asset);
        uint256 limitWad = limitCents * 1e16;
        uint256 expected =
            Math.mulDiv(usdcIn * (10_000 - slip), unit * 1e18, limitWad * 1e6 * 10_000, Math.Rounding.Ceil);
        vm.assume(expected > 0 && expected < type(uint128).max);

        _give(alice, address(usdc), usdcIn);
        _approve(alice, address(usdc), usdcIn);
        uint256 id = _buy(alice, asset, usdcIn, limitWad, slip);
        assertEq(lo.getOrder(id).minOut, expected);

        _price(_feedOf(asset), int256(priceCents * 1e6));
        vm.prank(keeper);
        try lo.fill(id) returns (uint256 out) {
            assertLe(priceCents * 1e16, limitWad, "bought above the limit price");
            assertGe(out, expected, "received below the floor");
            assertEq(IERC20(asset).balanceOf(_vault(alice)), out, "all of it in the owner's vault");
            assertEq(usdc.balanceOf(alice), 0, "exactly the order amount");
        } catch {
            assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Open));
            assertEq(usdc.balanceOf(alice), usdcIn);
        }
        _assertHoldsNothing();
    }

    /// Whatever a pushed or broken route pays, the owner gets at least the floor or nothing happens.
    function testFuzz_anyRoutePayout_ownerGetsFloorOrNothing(uint256 seed, uint256 ratioBps, bool isBuy) public {
        RiggedRoute route = new RiggedRoute(IERC20(address(usdc)), prices);
        usdc.mint(address(route), 1e12 * U);
        vm.startPrank(admin);
        aapl.setMinter(address(route), true);
        weth.setMinter(address(route), true);
        six.setMinter(address(route), true);
        vm.stopPrank();
        lo = _deploy(ISwapAdapter(address(route)), ISellAdapter(address(route)), 0);
        address asset = _pick(seed);
        route.set(bound(ratioBps, 0, 12_000), 10_000);
        // limit = today's price, so the oracle gate passes and the floor is the fair value minus 3%
        uint256 limitWad = lo.priceOf(asset);
        uint256 id;
        if (isBuy) {
            _give(alice, address(usdc), 500 * U);
            _approve(alice, address(usdc), 500 * U);
            id = _buy(alice, asset, 500 * U, limitWad, 300);
        } else {
            uint256 amount = 2 * _unit(asset);
            _give(alice, asset, amount);
            _approve(alice, asset, amount);
            id = _sell(alice, asset, amount, limitWad, 300);
        }
        uint256 floor = lo.getOrder(id).minOut;
        try lo.fill(id) returns (uint256 out) {
            assertGe(out, floor);
        } catch {
            assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Open));
        }
        _assertHoldsNothing();
    }

    /// Take profit latches exactly when the stored amounts are worth the target, never before.
    function testFuzz_takeProfit_latchesExactlyAtTarget(uint256 p1, uint256 p2, uint32 gain) public {
        gain = uint32(bound(gain, 100, 100_000));
        address[] memory a = new address[](2);
        uint128[] memory m = new uint128[](2);
        (a[0], a[1]) = (address(aapl), address(six));
        (m[0], m[1]) = (3e8, 500e6); // 1050 + 1000 = 2050
        vm.prank(alice);
        uint256 id = lo.placeTakeProfit(a, m, gain, 0, 100, _in(30 days));
        uint256 target = lo.getOrder(id).targetValue;
        assertEq(target, Math.mulDiv(2050 * U, 10_000 + gain, 10_000, Math.Rounding.Ceil));

        _price(aaplFeed, int256(bound(p1, 1e6, 1e13)));
        _price(sixFeed, int256(bound(p2, 1e6, 1e11)));
        uint256 value = lo.takeProfitValue(id);
        if (value >= target) {
            lo.latch(id);
            assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Reached));
        } else {
            vm.expectRevert(abi.encodeWithSelector(LimitOrders.NotReached.selector, value, target));
            lo.latch(id);
        }
    }

    /// Each take profit leg floor is its creation value minus slippage, rounded up, in every decimal.
    function testFuzz_takeProfit_legFloors(uint128 amtA, uint128 amtW, uint128 amtS, uint16 slip) public {
        slip = uint16(bound(slip, 0, 500));
        amtA = uint128(bound(amtA, 1e6, 1e14));
        amtW = uint128(bound(amtW, 1e15, 1e24));
        amtS = uint128(bound(amtS, 1e6, 1e14));
        address[] memory a = new address[](3);
        uint128[] memory m = new uint128[](3);
        (a[0], a[1], a[2]) = (address(aapl), address(weth), address(six));
        (m[0], m[1], m[2]) = (amtA, amtW, amtS);
        vm.prank(alice);
        uint256 id = lo.placeTakeProfit(a, m, 1000, 0, slip, _in(30 days));
        LimitOrders.Leg[] memory legs = lo.legsOf(id);
        uint256[3] memory vals = [
            Math.mulDiv(amtA, 350e18 * 1e6, 1e8 * 1e18),
            Math.mulDiv(amtW, 3500e18 * 1e6, 1e18 * 1e18),
            Math.mulDiv(amtS, 2e18 * 1e6, 1e6 * 1e18)
        ];
        for (uint256 i; i < 3; ++i) {
            assertEq(legs[i].minUsdcOut, Math.mulDiv(vals[i], 10_000 - slip, 10_000, Math.Rounding.Ceil));
        }
        assertEq(lo.getOrder(id).startValue, vals[0] + vals[1] + vals[2]);
    }
}
