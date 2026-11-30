// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LimitOrders} from "../src/LimitOrders.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {MockStockToken, MockPriceFeed, MockUSDC} from "../src/mocks/Mocks.sol";
import {LimitOrdersBase} from "./LimitOrdersBase.sol";

/// @dev Drives random sequences of place, fill, latch, fillLeg, cancel, cancelAll, approve, price moves and time.
/// Every successful fill is checked against what the order said, and every forbidden outcome bumps a counter
/// that the invariants require to stay zero.
contract LimitOrdersHandler is Test {
    LimitOrders internal lo;
    VaultFactory internal factory;
    MockUSDC internal usdc;
    address[3] internal assets;
    MockPriceFeed[3] internal feeds;
    address internal admin;
    address[3] internal actors;
    address public keeper = makeAddr("inv-keeper");

    uint256[] public ids;
    // forbidden outcomes
    uint256 public filledWhenDead;
    uint256 public belowFloor;
    uint256 public wrongAmountTaken;
    uint256 public proceedsElsewhere;
    uint256 public pastLimit;
    uint256 public fills;

    constructor(
        LimitOrders lo_,
        VaultFactory factory_,
        MockUSDC usdc_,
        address[3] memory assets_,
        MockPriceFeed[3] memory feeds_,
        address admin_
    ) {
        lo = lo_;
        factory = factory_;
        usdc = usdc_;
        assets = assets_;
        feeds = feeds_;
        admin = admin_;
        actors = [makeAddr("inv-a"), makeAddr("inv-b"), makeAddr("inv-c")];
    }

    function idCount() external view returns (uint256) {
        return ids.length;
    }

    function _give(address who, address token, uint256 amount) internal {
        if (token == address(usdc)) {
            usdc.mint(who, amount);
        } else {
            vm.prank(admin);
            MockStockToken(token).mint(who, amount);
        }
    }

    function _unit(address a) internal view returns (uint256) {
        return 10 ** MockStockToken(a).decimals();
    }

    // ------------------------------------------------------------------ actions

    function placeBuy(uint256 who, uint256 a, uint256 usdcIn, uint256 limitPct, uint16 slip, uint256 days_) external {
        address owner = actors[who % 3];
        address asset = assets[a % 3];
        usdcIn = bound(usdcIn, 1e6, 10_000e6);
        uint256 limit = (lo.priceOf(asset) * bound(limitPct, 80, 120)) / 100;
        _give(owner, address(usdc), usdcIn);
        vm.startPrank(owner);
        usdc.approve(address(lo), usdc.allowance(owner, address(lo)) + usdcIn);
        ids.push(
            lo.placeLimitBuy(
                asset,
                uint128(usdcIn),
                limit,
                uint16(bound(slip, 0, 500)),
                uint40(block.timestamp + bound(days_, 1, 90) * 1 days)
            )
        );
        vm.stopPrank();
    }

    function placeSell(uint256 who, uint256 a, uint256 units, uint256 limitPct, uint16 slip, uint256 days_) external {
        address owner = actors[who % 3];
        address asset = assets[a % 3];
        uint256 amount = bound(units, 1, 20) * _unit(asset);
        uint256 limit = (lo.priceOf(asset) * bound(limitPct, 80, 120)) / 100;
        _give(owner, asset, amount);
        vm.startPrank(owner);
        IERC20(asset).approve(address(lo), IERC20(asset).allowance(owner, address(lo)) + amount);
        ids.push(
            lo.placeLimitSell(
                asset,
                uint128(amount),
                limit,
                uint16(bound(slip, 0, 500)),
                uint40(block.timestamp + bound(days_, 1, 90) * 1 days)
            )
        );
        vm.stopPrank();
    }

    function placeTakeProfit(uint256 who, uint256 units, uint32 gain, uint256 days_) external {
        address owner = actors[who % 3];
        address[] memory a = new address[](3);
        uint128[] memory m = new uint128[](3);
        for (uint256 i; i < 3; ++i) {
            a[i] = assets[i];
            m[i] = uint128(bound(units, 1, 5) * _unit(assets[i]));
            _give(owner, a[i], m[i]);
            vm.prank(owner);
            IERC20(a[i]).approve(address(lo), IERC20(a[i]).allowance(owner, address(lo)) + m[i]);
        }
        vm.prank(owner);
        ids.push(
            lo.placeTakeProfit(
                a, m, uint32(bound(gain, 100, 3000)), 0, 100, uint40(block.timestamp + bound(days_, 1, 90) * 1 days)
            )
        );
    }

    function fill(uint256 seed) external {
        if (ids.length == 0) return;
        uint256 id = ids[seed % ids.length];
        LimitOrders.State before = lo.stateOf(id);
        LimitOrders.Order memory o = lo.getOrder(id);
        if (o.kind == LimitOrders.Kind.TakeProfit) return;
        bool buy = o.kind == LimitOrders.Kind.LimitBuy;
        address vault = factory.predictVault(o.owner);
        IERC20 inTok = buy ? IERC20(address(usdc)) : IERC20(o.asset);
        IERC20 outTok = buy ? IERC20(o.asset) : IERC20(address(usdc));
        uint256 walletBefore = inTok.balanceOf(o.owner);
        uint256 vaultBefore = outTok.balanceOf(vault);
        uint256 keeperBefore = usdc.balanceOf(keeper) + IERC20(o.asset).balanceOf(keeper);
        uint256 price = lo.priceOf(o.asset);
        vm.prank(keeper);
        try lo.fill(id) returns (uint256 out) {
            fills++;
            if (before != LimitOrders.State.Open) filledWhenDead++;
            if (out < o.minOut || outTok.balanceOf(vault) - vaultBefore != out) belowFloor++;
            if (walletBefore - inTok.balanceOf(o.owner) != o.amountIn) wrongAmountTaken++;
            if (usdc.balanceOf(keeper) + IERC20(o.asset).balanceOf(keeper) != keeperBefore) proceedsElsewhere++;
            if (buy ? price > o.limitPrice : price < o.limitPrice) pastLimit++;
        } catch {}
    }

    function latch(uint256 seed) external {
        if (ids.length == 0) return;
        uint256 id = ids[seed % ids.length];
        LimitOrders.State before = lo.stateOf(id);
        try lo.latch(id) {
            if (before != LimitOrders.State.Open) filledWhenDead++;
            if (lo.takeProfitValue(id) < lo.getOrder(id).targetValue) pastLimit++;
        } catch {}
    }

    function fillLeg(uint256 seed, uint256 leg) external {
        if (ids.length == 0) return;
        uint256 id = ids[seed % ids.length];
        LimitOrders.Order memory o = lo.getOrder(id);
        if (o.kind != LimitOrders.Kind.TakeProfit) return;
        LimitOrders.State before = lo.stateOf(id);
        leg = leg % 3;
        LimitOrders.Leg memory l = lo.legsOf(id)[leg];
        address vault = factory.predictVault(o.owner);
        uint256 walletBefore = IERC20(l.asset).balanceOf(o.owner);
        uint256 vaultBefore = usdc.balanceOf(vault);
        uint256 maskBefore = lo.soldMask(id);
        vm.prank(keeper);
        try lo.fillLeg(id, leg) returns (uint256 out) {
            fills++;
            if (before != LimitOrders.State.Open && before != LimitOrders.State.Reached) filledWhenDead++;
            if (maskBefore & (1 << leg) != 0) filledWhenDead++;
            if (out < l.minUsdcOut || usdc.balanceOf(vault) - vaultBefore != out) belowFloor++;
            if (walletBefore - IERC20(l.asset).balanceOf(o.owner) != l.amount) wrongAmountTaken++;
            if (usdc.balanceOf(keeper) != 0) proceedsElsewhere++;
        } catch {}
    }

    function cancel(uint256 seed) external {
        if (ids.length == 0) return;
        uint256 id = ids[seed % ids.length];
        vm.prank(lo.getOrder(id).owner);
        try lo.cancel(id) {} catch {}
    }

    function cancelAll(uint256 who) external {
        vm.prank(actors[who % 3]);
        lo.cancelAll();
    }

    function revoke(uint256 who, uint256 a) external {
        address owner = actors[who % 3];
        vm.prank(owner);
        IERC20(a % 4 == 3 ? address(usdc) : assets[a % 3]).approve(address(lo), 0);
    }

    function spendWallet(uint256 who, uint256 a) external {
        // the owner moves tokens away: fills must fail, not take more or from elsewhere
        address owner = actors[who % 3];
        IERC20 t = IERC20(a % 4 == 3 ? address(usdc) : assets[a % 3]);
        uint256 bal = t.balanceOf(owner);
        vm.prank(owner);
        t.transfer(address(0xdead), bal / 2);
    }

    function movePrice(uint256 a, uint256 pct) external {
        MockPriceFeed f = feeds[a % 3];
        int256 p = (f.answer() * int256(bound(pct, 70, 140))) / 100;
        if (p <= 0) p = 1;
        vm.prank(admin);
        f.setPrice(p);
    }

    function warp(uint256 secs) external {
        vm.warp(block.timestamp + bound(secs, 1, 20 days));
    }
}

contract LimitOrdersInvariantTest is LimitOrdersBase {
    LimitOrdersHandler internal handler;

    function setUp() public override {
        super.setUp();
        handler = new LimitOrdersHandler(
            lo, factory, usdc, [address(aapl), address(weth), address(six)], [aaplFeed, wethFeed, sixFeed], admin
        );
        vm.startPrank(admin);
        aapl.setMinter(address(handler), true);
        weth.setMinter(address(handler), true);
        six.setMinter(address(handler), true);
        vm.stopPrank();
        // let the handler use the admin prank for minting and price moves
        targetContract(address(handler));
    }

    /// One campaign checks every property after every call (each invariant_ function is its own campaign,
    /// so they are folded into one to keep CI fast).
    /// forge-config: default.invariant.runs = 64
    /// forge-config: default.invariant.depth = 80
    function invariant_limitOrders() public view {
        // holds nothing, ever
        _assertHoldsNothing();
        // cancelled, filled and expired never fill; a take profit leg never sells twice
        assertEq(handler.filledWhenDead(), 0, "filled a dead order");
        // never below the owner's floor, never past the limit (or before a take profit target)
        assertEq(handler.belowFloor(), 0, "below floor");
        assertEq(handler.pastLimit(), 0, "past limit");
        // never takes more (or less) than the order says
        assertEq(handler.wrongAmountTaken(), 0, "wrong amount");
        // money only to the owner's vault: the trigger never ends up with anything
        assertEq(handler.proceedsElsewhere(), 0, "proceeds elsewhere");
        address k = handler.keeper();
        assertEq(usdc.balanceOf(k) + aapl.balanceOf(k) + weth.balanceOf(k) + six.balanceOf(k), 0);
    }

    function afterInvariant() public view {
        // Each run must at least place orders. Not every 80-call run reaches a fill (prices move at random), so
        // fills are not asserted per run; the unit and fuzz tests cover each fill path directly.
        assertGt(handler.idCount(), 0, "no orders placed");
    }
}
