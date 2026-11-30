// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {BaseTest} from "./Base.t.sol";
import {ISwapAdapter, IPriceAdapter} from "../src/interfaces/IAdapters.sol";
import {MockStockToken} from "../src/mocks/Mocks.sol";
import {Payroll} from "../src/Payroll.sol";
import {EmployeeVault} from "../src/EmployeeVault.sol";

/// @dev Test-only exchange that fills `outBps` of the oracle amount (a sandwiched or thin pool).
contract ShortSwap is ISwapAdapter {
    IERC20 internal immutable usdc;
    IPriceAdapter internal immutable prices;
    uint256 public outBps;

    constructor(IERC20 usdc_, IPriceAdapter prices_, uint256 outBps_) {
        usdc = usdc_;
        prices = prices_;
        outBps = outBps_;
    }

    function swapExactUsdcForStock(address stock, uint256 usdcIn, uint256 minStockOut, address to) external returns (uint256 out) {
        usdc.transferFrom(msg.sender, address(this), usdcIn);
        (uint256 price, uint8 dec,) = prices.getPrice(stock);
        out = Math.mulDiv(usdcIn, 1e8 * 10 ** dec, price * 1e6) * outBps / 10_000;
        require(out >= minStockOut, "slippage");
        MockStockToken(stock).mint(to, out);
    }
}

/// @notice Issue #117: Payroll checks price age and a price floor on-chain for every buy at claim.
contract PayrollPriceGuardTest is BaseTest {
    Payroll internal guarded;
    Payroll internal unguardedShort;
    Payroll internal guardedShort;
    ShortSwap internal shortSwap;

    function setUp() public override {
        super.setUp();
        shortSwap = new ShortSwap(IERC20(address(usdc)), IPriceAdapter(address(priceAdapter)), 9500); // fills 5% short
        vm.prank(demoAdmin);
        stock.setMinter(address(shortSwap), true);
        IPriceAdapter pa = IPriceAdapter(address(priceAdapter));
        guarded = new Payroll(IERC20(address(usdc)), factory, swapAdapter, address(0), 0, 1 days, pa, 26 hours, 100);
        guardedShort = new Payroll(IERC20(address(usdc)), factory, shortSwap, address(0), 0, 1 days, pa, 26 hours, 100);
        unguardedShort = new Payroll(IERC20(address(usdc)), factory, shortSwap, address(0), 0, 1 days, IPriceAdapter(address(0)), 0, 0);
    }

    function _pay(Payroll p, uint256 amount) internal returns (uint256 runId) {
        usdc.mint(employer, amount);
        address[] memory who = new address[](1);
        uint256[] memory amt = new uint256[](1);
        who[0] = alice;
        amt[0] = amount;
        vm.startPrank(employer);
        usdc.approve(address(p), amount);
        runId = p.depositAndCreateRun(amount, who, amt);
        vm.stopPrank();
    }

    function _vaultStock() internal view returns (uint256) {
        address v = factory.vaultOf(alice);
        return v == address(0) ? 0 : stock.balanceOf(v);
    }

    /// Today's contract (guard off): a 5% short fill goes through when the caller sends minOut 0.
    function test_guardOff_shortFillWithMinOutZero_goesThrough() public {
        uint256 runId = _pay(unguardedShort, 1000 * U);
        vm.prank(alice);
        unguardedShort.claimWithSip(runId, aliceBank, address(stock), 2000, 0);
        assertEq(usdc.balanceOf(aliceBank), 800 * U);
        assertEq(_vaultStock(), (200 * U * S / (350 * U)) * 9500 / 10_000, "bought 5% short of the oracle amount");
    }

    function test_guard_fairFillWithMinOutZero_buysAtLeastTheFloor() public {
        uint256 runId = _pay(guarded, 1000 * U);
        vm.prank(alice);
        guarded.claimWithSip(runId, aliceBank, address(stock), 2000, 0);
        assertEq(usdc.balanceOf(aliceBank), 800 * U);
        assertGe(_vaultStock(), (200 * U * S / (350 * U)) * 9900 / 10_000);
    }

    function test_guard_shortFillWithMinOutZero_isSkipped_paidInUsdc() public {
        uint256 runId = _pay(guardedShort, 1000 * U);
        vm.prank(alice);
        guardedShort.claimWithSip(runId, aliceBank, address(stock), 2000, 0);
        assertEq(usdc.balanceOf(aliceBank), 1000 * U, "the buy was refused and paid in USDC");
        assertEq(_vaultStock(), 0);
        assertEq(usdc.balanceOf(address(guardedShort)), 0);
    }

    function test_guard_standingPlanAndClaimMany_areGuardedToo() public {
        uint256 runId = _pay(guardedShort, 1000 * U);
        vm.startPrank(alice);
        guardedShort.setSipPlan(address(stock), 1000);
        guardedShort.claim(runId, aliceBank, 0);
        vm.stopPrank();
        assertEq(usdc.balanceOf(aliceBank), 1000 * U);
        uint256 run2 = _pay(guardedShort, 500 * U);
        vm.prank(alice);
        guardedShort.claimMany(run2, aliceBank, new uint256[](0));
        assertEq(usdc.balanceOf(aliceBank), 1500 * U);
    }

    function test_guard_stalePrice_isSkipped_paidInUsdc() public {
        uint256 runId = _pay(guarded, 1000 * U);
        vm.warp(block.timestamp + 26 hours + 1);
        vm.prank(alice);
        guarded.claimWithSip(runId, aliceBank, address(stock), 2000, 0);
        assertEq(usdc.balanceOf(aliceBank), 1000 * U);
        assertEq(_vaultStock(), 0);
    }

    function test_guard_exactly26h_stillBuys() public {
        uint256 runId = _pay(guarded, 1000 * U);
        (,, uint256 updatedAt) = priceAdapter.getPrice(address(stock));
        vm.warp(updatedAt + 26 hours);
        vm.prank(alice);
        guarded.claimWithSip(runId, aliceBank, address(stock), 2000, 0);
        assertEq(usdc.balanceOf(aliceBank), 800 * U);
    }

    function test_guard_futurePrice_isSkipped() public {
        uint256 runId = _pay(guarded, 1000 * U);
        vm.mockCall(
            address(feed),
            abi.encodeWithSignature("latestRoundData()"),
            abi.encode(uint80(1), PRICE, block.timestamp, block.timestamp + 1, uint80(1))
        );
        vm.prank(alice);
        guarded.claimWithSip(runId, aliceBank, address(stock), 2000, 0);
        assertEq(usdc.balanceOf(aliceBank), 1000 * U);
    }

    function test_guard_higherCallerMinOutStillApplies() public {
        uint256 runId = _pay(guarded, 1000 * U);
        uint256 tooHigh = (200 * U * S / (350 * U)) + 1;
        vm.prank(alice);
        guarded.claimWithSip(runId, aliceBank, address(stock), 2000, tooHigh);
        assertEq(usdc.balanceOf(aliceBank), 1000 * U, "the caller's own higher floor is kept");
    }

    /// The emergency rule replaces the buy and reuses minOuts; with none sent it used to buy with minOut 0.
    function test_guard_emergencyRuleWithNoMinOut_isGuarded() public {
        // Alice holds stock in a vault, borrows close to her emergency threshold.
        uint256 run1 = _pay(guarded, 2000 * U);
        vm.prank(alice);
        guarded.claimWithSip(run1, aliceBank, address(stock), 10_000, 0);
        EmployeeVault vault = EmployeeVault(factory.vaultOf(alice));
        uint256 held = stock.balanceOf(address(vault));
        vm.startPrank(alice);
        vault.borrow(address(stock), held, 600 * U, aliceBank); // limit at the default 50% cap is 625
        guarded.setEmergencyRule(address(stock), 2000, 2.5e18);
        vm.stopPrank();
        assertTrue(guarded.emergencyActive(alice));

        // A Payroll wired to the short exchange: same rule, same vault factory.
        vm.startPrank(alice);
        guardedShort.setEmergencyRule(address(stock), 2000, 2.5e18);
        vm.stopPrank();
        uint256 run2 = _pay(guardedShort, 1000 * U);
        uint256 lockedBefore = vault.collateralOf(address(stock));
        uint256 bankBefore = usdc.balanceOf(aliceBank);
        vm.prank(alice);
        guardedShort.claimWithSipMany(run2, aliceBank, new address[](0), new uint16[](0), new uint256[](0));
        assertEq(usdc.balanceOf(aliceBank) - bankBefore, 1000 * U, "short emergency buy refused, all paid in USDC");
        assertEq(vault.collateralOf(address(stock)), lockedBefore);
    }

    function test_constructor_refusesBadGuardSettings() public {
        IPriceAdapter pa = IPriceAdapter(address(priceAdapter));
        vm.expectRevert(Payroll.BadPriceGuard.selector);
        new Payroll(IERC20(address(usdc)), factory, swapAdapter, address(0), 0, 1 days, pa, 0, 100);
        vm.expectRevert(Payroll.BadPriceGuard.selector);
        new Payroll(IERC20(address(usdc)), factory, swapAdapter, address(0), 0, 1 days, pa, 26 hours, 1001);
        // Guard off ignores the other two settings.
        new Payroll(IERC20(address(usdc)), factory, swapAdapter, address(0), 0, 1 days, IPriceAdapter(address(0)), 0, 5000);
    }
}
