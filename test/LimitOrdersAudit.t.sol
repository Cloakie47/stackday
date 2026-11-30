// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LimitOrders} from "../src/LimitOrders.sol";
import {DeployLimitOrders} from "../script/DeployLimitOrders.s.sol";
import {ISwapAdapter, ISellAdapter, IPriceAdapter} from "../src/interfaces/IAdapters.sol";
import {LimitOrdersBase, RiggedRoute} from "./LimitOrdersBase.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {ChainlinkPriceAdapter} from "../src/adapters/ChainlinkPriceAdapter.sol";
import {MockStockToken, MockPriceFeed, MockSellDesk} from "../src/mocks/Mocks.sol";

/// price adapter with a configurable decimals value (Chainlink-style feeds can be 8 or 18; this models > 18)
contract HighDecimalsPrice is IPriceAdapter {
    uint256 public p;
    uint8 public d;

    function set(uint256 p_, uint8 d_) external {
        (p, d) = (p_, d_);
    }

    function getPrice(address) external view returns (uint256, uint8, uint256) {
        return (p, d, block.timestamp);
    }
}

/// Tests written by the independent contract auditor (proofs of findings and mutation gaps), kept in the suite.
/// F1 and F3 were fixed after the audit, so those tests now assert the fix.
contract LimitOrdersAuditTest is LimitOrdersBase {
    /// F1 (fixed): the deploy guard compared path strings only, so "./x" could overwrite x. Now refused.
    function test_audit_deployGuard_equivalentPathRefused() public {
        string memory src = "deployments/audit-src.json";
        string memory o = "src";
        vm.serializeAddress(o, "usdc", address(usdc));
        vm.serializeAddress(o, "vaultFactory", address(factory));
        vm.serializeAddress(o, "mockSwapAdapter", address(swap));
        vm.serializeAddress(o, "mockSellDesk", address(desk));
        vm.serializeAddress(o, "payroll", address(0xBEEF));
        vm.writeJson(vm.serializeAddress(o, "priceAdapter", address(prices)), src);
        string memory before = vm.readFile(src);

        // same file, different spelling; called directly so no environment variables are shared with other tests
        DeployLimitOrders s = new DeployLimitOrders();
        vm.expectRevert(bytes("DEPLOYMENTS_FILE must be this script's own file"));
        s.deploy(
            src,
            "./deployments/audit-src.json",
            0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80,
            true
        );
        assertEq(vm.readFile(src), before, "source untouched");
        vm.removeFile(src);
    }

    /// F2 (documented in the contract notes): the known sandwich gap also applies to a LIMIT BUY triggered after the price fell
    /// well below the limit. Route pays half the fair amount; the fill succeeds because the floor is fixed
    /// at the limit price, so the owner gets ~half of what the market would give.
    function test_audit_limitBuy_alsoHasTheFixedFloorGap() public {
        RiggedRoute route = new RiggedRoute(IERC20(address(usdc)), prices);
        vm.prank(admin);
        aapl.setMinter(address(route), true);
        lo = _deploy(ISwapAdapter(address(route)), ISellAdapter(address(desk)), 0);
        _give(alice, address(usdc), 700 * U);
        _approve(alice, address(usdc), 700 * U);
        uint256 id = _buy(alice, address(aapl), 700 * U, 350e18, 100); // floor 1.98 aapl
        _price(aaplFeed, 175e8); // fair: 4 aapl
        route.set(5_000, 10_000); // sandwiched pool pays 2 aapl
        uint256 out = lo.fill(id);
        assertEq(out, 2e8, "owner got half the fair amount");
        assertGe(out, lo.getOrder(id).minOut);
    }

    /// F3 (fixed): a price with more than 18 decimals could scale to 0 after the zero check, so the buy gate
    /// would pass for any limit. Now it reverts.
    function test_audit_priceDecimalsAbove18_truncatingToZero_reverts() public {
        HighDecimalsPrice hp = new HighDecimalsPrice();
        LimitOrders l2 = new LimitOrders(IERC20(address(usdc)), factory, swap, desk, IPriceAdapter(address(hp)), 0);
        hp.set(999_999_999_999, 30); // 0.999999999999e-18 USD: non-zero raw price
        vm.expectRevert(LimitOrders.BadPrice.selector);
        l2.priceOf(address(aapl));
    }

    /// F4 (documented, the app offers 1% at least): with 0 slippage a limit buy cannot fill at exactly the limit price unless the division is exact:
    /// the floor rounds up and MockSwapAdapter rounds down.
    function test_audit_zeroSlippageBuy_neverFillsAtExactLimit() public {
        _give(alice, address(usdc), 100 * U);
        _approve(alice, address(usdc), 100 * U);
        uint256 id = _buy(alice, address(aapl), 100 * U, 340e18, 0);
        _price(aaplFeed, 340e8);
        assertEq(lo.getOrder(id).minOut, 29_411_765); // ceil(100/340 * 1e8)
        vm.expectRevert(
            abi.encodeWithSelector(bytes4(keccak256("SlippageExceeded(uint256,uint256)")), 29_411_764, 29_411_765)
        );
        lo.fill(id);
    }

    /// Coverage the author's suite lacks: a 16-leg take profit, legs 8..15 sold, soldMask full -> Filled.
    function test_audit_sixteenLegs_allSell() public {
        address[] memory toks = new address[](16);
        address[] memory feeds = new address[](16);
        uint128[] memory m = new uint128[](16);
        for (uint256 i; i < 16; ++i) {
            MockStockToken t = new MockStockToken("T", "T", 8, admin);
            toks[i] = address(t);
            feeds[i] = address(new MockPriceFeed(100e8, admin));
            m[i] = 1e8; // 100 USD each
            vm.prank(admin);
            t.mint(alice, 1e8);
        }
        ChainlinkPriceAdapter p16 = new ChainlinkPriceAdapter(toks, feeds);
        VaultFactory f16 = new VaultFactory(toks, new address[](16), address(0), address(0), 0, 0);
        MockSellDesk d16 = new MockSellDesk(IERC20(address(usdc)), IPriceAdapter(address(p16)), 0, admin);
        usdc.mint(address(d16), 1_000_000 * U);
        LimitOrders l16 = new LimitOrders(IERC20(address(usdc)), f16, swap, d16, IPriceAdapter(address(p16)), 0);
        for (uint256 i; i < 16; ++i) {
            vm.prank(alice);
            IERC20(toks[i]).approve(address(l16), 1e8);
        }
        vm.prank(alice);
        uint256 id = l16.placeTakeProfit(toks, m, 100, 0, 0, _in(1 days)); // target 1616
        for (uint256 i; i < 16; ++i) {
            vm.prank(admin);
            MockPriceFeed(feeds[i]).setPrice(102e8);
        }
        for (uint256 i = 15; i >= 8; --i) {
            l16.fillLeg(id, i);
        }
        assertEq(l16.soldMask(id), 0xFF00);
        vm.expectRevert(LimitOrders.LegAlreadySold.selector);
        l16.fillLeg(id, 8);
        for (uint256 i; i < 8; ++i) {
            l16.fillLeg(id, i);
        }
        assertEq(uint256(l16.stateOf(id)), uint256(LimitOrders.State.Filled));
        assertEq(usdc.balanceOf(f16.predictVault(alice)), 16 * 102 * U);
    }

    // ------------------------------------------------------------------ tests that close mutation gaps

    function test_audit_latchesAtExactTarget() public {
        address[] memory a = new address[](2);
        uint128[] memory m = new uint128[](2);
        (a[0], a[1]) = (address(aapl), address(weth));
        (m[0], m[1]) = (2e8, 1e17); // 700 + 350
        vm.prank(alice);
        uint256 id = lo.placeTakeProfit(a, m, 1000, 0, 100, _in(30 days)); // target 1155
        _price(aaplFeed, 4025e7); // 805 + 350 = 1155 exactly
        assertEq(lo.takeProfitValue(id), 1155 * U);
        lo.latch(id);
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Reached));
    }

    function test_audit_alreadyReached_atEquality() public {
        address[] memory a = new address[](1);
        uint128[] memory m = new uint128[](1);
        (a[0], m[0]) = (address(six), 550e6); // 1100 USD
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(LimitOrders.AlreadyReached.selector, 1100 * U, 1100 * U));
        lo.placeTakeProfit(a, m, 1000, 1000 * U, 100, _in(1 days)); // target exactly 1100
    }

    function test_audit_takeProfitPlacedAfterCancelAll_isLive() public {
        vm.prank(alice);
        lo.cancelAll();
        address[] memory a = new address[](1);
        uint128[] memory m = new uint128[](1);
        (a[0], m[0]) = (address(aapl), 2e8);
        vm.prank(alice);
        uint256 id = lo.placeTakeProfit(a, m, 1000, 0, 100, _in(1 days));
        assertEq(uint256(lo.stateOf(id)), uint256(LimitOrders.State.Open));
        _price(aaplFeed, 400e8);
        lo.latch(id);
    }

    function test_audit_futurePriceTimestamp_isRejected() public {
        lo = _deploy(ISwapAdapter(address(swap)), ISellAdapter(address(desk)), 1 hours);
        _give(alice, address(usdc), 100 * U);
        _approve(alice, address(usdc), 100 * U);
        uint256 id = _buy(alice, address(aapl), 100 * U, 400e18, 100);
        vm.warp(block.timestamp + 10);
        _price(aaplFeed, 350e8); // updatedAt = now
        vm.warp(block.timestamp - 5); // the feed is now 5 s in the future
        vm.expectRevert(abi.encodeWithSelector(LimitOrders.StalePrice.selector, address(aapl), uint256(T0 + 10)));
        lo.fill(id);
    }

    function test_audit_floorAboveUint128_reverts_notTruncated() public {
        vm.startPrank(alice);
        vm.expectRevert(LimitOrders.TooSmall.selector);
        lo.placeLimitBuy(address(weth), uint128(1e30), 1, 0, _in(1 days));
        vm.expectRevert(LimitOrders.BadPrice.selector);
        lo.placeLimitSell(address(six), type(uint128).max, 1e36, 0, _in(1 days));
        vm.stopPrank();
    }

    function test_audit_dustLeg_zeroFloor_rejected() public {
        address[] memory a = new address[](2);
        uint128[] memory m = new uint128[](2);
        (a[0], a[1]) = (address(aapl), address(weth));
        (m[0], m[1]) = (2e8, 1); // 1 wei of weth is worth 0 USDC
        vm.prank(alice);
        vm.expectRevert(LimitOrders.TooSmall.selector);
        lo.placeTakeProfit(a, m, 1000, 0, 100, _in(1 days));
    }

    function test_audit_priceDecimalsAbove18_scaled() public {
        HighDecimalsPrice hp = new HighDecimalsPrice();
        LimitOrders l2 = new LimitOrders(IERC20(address(usdc)), factory, swap, desk, IPriceAdapter(address(hp)), 0);
        hp.set(350e20, 20);
        assertEq(l2.priceOf(address(aapl)), 350e18);
    }

    function test_audit_constructor_allZeroChecks() public {
        vm.expectRevert(LimitOrders.ZeroAddress.selector);
        new LimitOrders(IERC20(address(usdc)), VaultFactory(address(0)), swap, desk, prices, 0);
        vm.expectRevert(LimitOrders.ZeroAddress.selector);
        new LimitOrders(IERC20(address(usdc)), factory, swap, ISellAdapter(address(0)), prices, 0);
        vm.expectRevert(LimitOrders.ZeroAddress.selector);
        new LimitOrders(IERC20(address(usdc)), factory, swap, desk, IPriceAdapter(address(0)), 0);
    }

    function test_audit_buy_leavesNoVaultAllowance() public {
        _give(alice, address(usdc), 100 * U);
        _approve(alice, address(usdc), 100 * U);
        uint256 id = _buy(alice, address(aapl), 100 * U, 400e18, 100);
        lo.fill(id);
        assertEq(aapl.allowance(address(lo), _vault(alice)), 0);
    }

    function test_audit_targetRoundsUp() public {
        address[] memory a = new address[](1);
        uint128[] memory m = new uint128[](1);
        (a[0], m[0]) = (address(aapl), 2e8); // 700
        vm.prank(alice);
        uint256 id = lo.placeTakeProfit(a, m, 1000, 999_999_999, 100, _in(1 days));
        assertEq(lo.getOrder(id).targetValue, 1_099_999_999); // ceil(1_099_999_998.9)
    }
}
