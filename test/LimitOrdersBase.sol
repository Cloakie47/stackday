// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {LimitOrders} from "../src/LimitOrders.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {EmployeeVault} from "../src/EmployeeVault.sol";
import {ISwapAdapter, ISellAdapter, IPriceAdapter} from "../src/interfaces/IAdapters.sol";
import {ChainlinkPriceAdapter} from "../src/adapters/ChainlinkPriceAdapter.sol";
import {MockStockToken, MockPriceFeed, MockSwapAdapter, MockSellDesk, MockUSDC} from "../src/mocks/Mocks.sol";

/// @dev A route whose payout the test (or an attacker) controls: pays `ratioBps` of the fair feed value,
/// ignoring the caller's floor, from its own reserve. Stands in for a pool that was pushed around by a
/// sandwich, or a broken route, so the tests prove LimitOrders checks what it actually received.
contract RiggedRoute is ISwapAdapter, ISellAdapter {
    IERC20 internal immutable usdc;
    IPriceAdapter internal immutable prices;
    uint256 public ratioBps = 10_000;
    /// share of the input the route leaves behind (to test the leftover check)
    uint256 public pullBps = 10_000;

    constructor(IERC20 usdc_, IPriceAdapter prices_) {
        usdc = usdc_;
        prices = prices_;
    }

    function set(uint256 ratioBps_, uint256 pullBps_) external {
        ratioBps = ratioBps_;
        pullBps = pullBps_;
    }

    function _fair(address asset, uint256 amount, bool toUsdc) internal view returns (uint256) {
        (uint256 p, uint8 d,) = prices.getPrice(asset);
        uint256 au = 10 ** IERC20Metadata(asset).decimals();
        return toUsdc ? Math.mulDiv(amount, p * 1e6, au * 10 ** d) : Math.mulDiv(amount, au * 10 ** d, p * 1e6);
    }

    function swapExactUsdcForStock(address stock, uint256 usdcIn, uint256, address to) external returns (uint256 out) {
        usdc.transferFrom(msg.sender, address(this), (usdcIn * pullBps) / 10_000);
        out = (_fair(stock, usdcIn, false) * ratioBps) / 10_000;
        MockStockToken(stock).mint(to, out);
    }

    function swapExactStockForUsdc(address stock, uint256 stockIn, uint256, address to) external returns (uint256 out) {
        IERC20(stock).transferFrom(msg.sender, address(this), (stockIn * pullBps) / 10_000);
        out = (_fair(stock, stockIn, true) * ratioBps) / 10_000;
        usdc.transfer(to, out);
    }
}

/// @dev Shared setup for the LimitOrders tests. Three assets with 8, 18 and 6 decimals, all supported
/// (invest only, which is enough: LimitOrders never touches lending). Routes are the real testnet mocks:
/// MockSwapAdapter buys at the feed price, MockSellDesk pays the feed price minus 0.5%.
abstract contract LimitOrdersBase is Test {
    uint128 internal constant U = 1e6;
    uint40 internal T0 = 1_794_000_000;

    MockUSDC internal usdc;
    MockStockToken internal aapl; // 8 decimals, 350 USD
    MockStockToken internal weth; // 18 decimals, 3500 USD
    MockStockToken internal six; // 6 decimals, 2 USD
    MockPriceFeed internal aaplFeed;
    MockPriceFeed internal wethFeed;
    MockPriceFeed internal sixFeed;
    ChainlinkPriceAdapter internal prices;
    VaultFactory internal factory;
    MockSwapAdapter internal swap;
    MockSellDesk internal desk;
    LimitOrders internal lo;

    address internal admin = makeAddr("admin");
    address internal alice = makeAddr("alice");
    address internal bob = makeAddr("bob");
    address internal keeper = makeAddr("keeper");

    function setUp() public virtual {
        vm.warp(T0);
        usdc = new MockUSDC();
        aapl = new MockStockToken("Mock Apple", "mAAPL", 8, admin);
        weth = new MockStockToken("Mock WETH", "mWETH", 18, admin);
        six = new MockStockToken("Mock Six", "mSIX", 6, admin);
        aaplFeed = new MockPriceFeed(350e8, admin);
        wethFeed = new MockPriceFeed(3500e8, admin);
        sixFeed = new MockPriceFeed(2e8, admin);
        address[] memory tokens = new address[](3);
        address[] memory feeds = new address[](3);
        (tokens[0], tokens[1], tokens[2]) = (address(aapl), address(weth), address(six));
        (feeds[0], feeds[1], feeds[2]) = (address(aaplFeed), address(wethFeed), address(sixFeed));
        prices = new ChainlinkPriceAdapter(tokens, feeds);
        factory = new VaultFactory(tokens, new address[](3), address(0), address(0), 0, 0);
        swap = new MockSwapAdapter(IERC20(address(usdc)), IPriceAdapter(address(prices)), admin);
        desk = new MockSellDesk(IERC20(address(usdc)), IPriceAdapter(address(prices)), 50, admin);
        vm.startPrank(admin);
        aapl.setMinter(address(swap), true);
        weth.setMinter(address(swap), true);
        six.setMinter(address(swap), true);
        vm.stopPrank();
        usdc.mint(address(desk), 1_000_000 * U);
        lo = _deploy(ISwapAdapter(address(swap)), ISellAdapter(address(desk)), 0);
    }

    function _deploy(ISwapAdapter s, ISellAdapter d, uint32 maxAge) internal returns (LimitOrders) {
        return new LimitOrders(IERC20(address(usdc)), factory, s, d, IPriceAdapter(address(prices)), maxAge);
    }

    // ------------------------------------------------------------------ helpers

    function _price(MockPriceFeed f, int256 p) internal {
        vm.prank(admin);
        f.setPrice(p);
    }

    function _feedOf(address a) internal view returns (MockPriceFeed) {
        if (a == address(aapl)) return aaplFeed;
        if (a == address(weth)) return wethFeed;
        return sixFeed;
    }

    function _give(address who, address token, uint256 amount) internal {
        if (token == address(usdc)) {
            usdc.mint(who, amount);
        } else {
            vm.prank(admin);
            MockStockToken(token).mint(who, amount);
        }
    }

    function _approve(address who, address token, uint256 amount) internal {
        vm.prank(who);
        IERC20(token).approve(address(lo), amount);
    }

    function _in(uint256 secs) internal view returns (uint40) {
        return uint40(block.timestamp + secs);
    }

    function _vault(address who) internal view returns (address) {
        return factory.predictVault(who);
    }

    function _unit(address a) internal view returns (uint256) {
        return 10 ** IERC20Metadata(a).decimals();
    }

    function _buy(address who, address asset, uint256 usdcIn, uint256 limitWad, uint16 slip)
        internal
        returns (uint256 id)
    {
        vm.prank(who);
        id = lo.placeLimitBuy(asset, uint128(usdcIn), limitWad, slip, _in(30 days));
    }

    function _sell(address who, address asset, uint256 amount, uint256 limitWad, uint16 slip)
        internal
        returns (uint256 id)
    {
        vm.prank(who);
        id = lo.placeLimitSell(asset, uint128(amount), limitWad, slip, _in(30 days));
    }

    function _assertHoldsNothing() internal view {
        assertEq(usdc.balanceOf(address(lo)), 0, "holds USDC");
        assertEq(aapl.balanceOf(address(lo)), 0, "holds aapl");
        assertEq(weth.balanceOf(address(lo)), 0, "holds weth");
        assertEq(six.balanceOf(address(lo)), 0, "holds six");
    }
}
