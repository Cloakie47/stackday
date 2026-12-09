// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Vm} from "forge-std/Vm.sol";
import {console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {BaseTest} from "../../Base.t.sol";
import {ISwapAdapter, IPriceAdapter} from "../../../src/interfaces/IAdapters.sol";
import {MockStockToken} from "../../../src/mocks/Mocks.sol";
import {Payroll} from "../../../src/Payroll.sol";
import {VaultFactory} from "../../../src/VaultFactory.sol";
import {EmployeeVault} from "../../../src/EmployeeVault.sol";

/// Exchange that tries to re-enter Payroll during the buy.
contract RTReentrantSwap is ISwapAdapter {
    Payroll public payroll;
    uint256 public runId;

    function arm(Payroll p, uint256 r) external {
        payroll = p;
        runId = r;
    }

    function swapExactUsdcForStock(address, uint256, uint256, address) external returns (uint256) {
        payroll.claim(runId, address(this), 0); // re-entry
        return 0;
    }
}

/// Red team unit suite: access control, reentrancy, fee maths, accounting and anyone-callable paths, on the real
/// Morpho bytecode with mock tokens (test/Base.t.sol).
contract RTUnitTest is BaseTest {
    address internal feeWallet = makeAddr("feeWallet");
    Payroll internal pilot; // pilot settings: 10 bps recurring fee, guard 26h / 50 bps

    function setUp() public override {
        super.setUp();
        pilot = new Payroll(
            IERC20(address(usdc)), factory, swapAdapter, feeWallet, 10, 1 days, IPriceAdapter(address(priceAdapter)), 26 hours, 50
        );
        vm.prank(employer);
        usdc.approve(address(pilot), type(uint256).max);
    }

    function _run(Payroll p, address who, uint256 amount) internal returns (uint256 runId) {
        address[] memory w = new address[](1);
        uint256[] memory a = new uint256[](1);
        w[0] = who;
        a[0] = amount;
        vm.prank(employer);
        runId = p.depositAndCreateRun(amount, w, a);
    }

    function _sel(bytes memory r) internal pure returns (bytes4 s) {
        if (r.length < 4) return bytes4(0);
        assembly {
            s := mload(add(r, 32))
        }
    }

    function _skipReason() internal view returns (bytes memory reason) {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 topic = keccak256("SipSkipped(uint256,address,address,uint256,bytes)");
        for (uint256 i = logs.length; i > 0; --i) {
            if (logs[i - 1].topics.length > 0 && logs[i - 1].topics[0] == topic) {
                (, reason) = abi.decode(logs[i - 1].data, (uint256, bytes));
                return reason;
            }
        }
        revert("no SipSkipped");
    }

    // ------------------------------------------------------------- vault access control (every external function)

    function test_U1_vault_neg_everyOwnerFunctionRefusesAttacker() public {
        EmployeeVault vault = _aliceWithLoan(100 * U);
        vm.startPrank(attacker);
        vm.expectRevert(EmployeeVault.NotOwner.selector);
        vault.addCollateral(address(stock), 1);
        vm.expectRevert(EmployeeVault.NotOwner.selector);
        vault.borrow(address(stock), 0, 1, attacker);
        vm.expectRevert(EmployeeVault.NotOwner.selector);
        vault.removeCollateral(address(stock), 1);
        vm.expectRevert(EmployeeVault.NotOwner.selector);
        vault.withdraw(address(stock), 1, attacker);
        vm.expectRevert(EmployeeVault.NotOwner.selector);
        vault.earn(1);
        vm.expectRevert(EmployeeVault.NotOwner.selector);
        vault.stopEarning(1, attacker);
        vm.expectRevert(EmployeeVault.NotOwner.selector);
        vault.setBorrowCapBps(8500);
        bytes[] memory calls = new bytes[](1);
        calls[0] = abi.encodeCall(EmployeeVault.withdraw, (address(stock), 1, attacker));
        vm.expectRevert(EmployeeVault.NotOwner.selector);
        vault.multicall(calls);
        vm.expectRevert(EmployeeVault.NotFactory.selector);
        vault.initialize(attacker);
        EmployeeVault impl = EmployeeVault(factory.implementation());
        vm.expectRevert(EmployeeVault.NotFactory.selector);
        impl.initialize(attacker);
        vm.stopPrank();
        vm.prank(address(factory));
        vm.expectRevert(EmployeeVault.AlreadyInitialized.selector);
        vault.initialize(attacker);
        assertEq(vault.owner(), alice);
    }

    function test_U1_vault_pos_ownerFunctionsWork_andAnyoneCanOnlyAddValue() public {
        EmployeeVault vault = _aliceWithLoan(100 * U);
        // anyone: repay and deposit only add value
        usdc.mint(attacker, 10 * U);
        vm.startPrank(attacker);
        usdc.approve(address(vault), 10 * U);
        uint256 debt0 = vault.debtOf(address(stock));
        vault.repay(address(stock), 10 * U);
        vm.stopPrank();
        assertLt(vault.debtOf(address(stock)), debt0);
        // owner
        vm.startPrank(alice);
        vault.setBorrowCapBps(6000);
        vault.borrow(address(stock), 0, 10 * U, alice);
        vault.removeCollateral(address(stock), 1);
        vault.addCollateral(address(stock), 1);
        bytes[] memory calls = new bytes[](2);
        calls[0] = abi.encodeCall(EmployeeVault.removeCollateral, (address(stock), 1));
        calls[1] = abi.encodeCall(EmployeeVault.withdraw, (address(stock), 1, alice));
        vault.multicall(calls);
        vm.stopPrank();
        assertEq(stock.balanceOf(alice), 1);
    }

    function test_U2_factory_createVaultForAnyone_alwaysOwnedByEmployee() public {
        vm.prank(attacker);
        address v = factory.createVault(bob);
        assertEq(EmployeeVault(v).owner(), bob);
        assertEq(factory.predictVault(bob), v);
        vm.prank(attacker);
        assertEq(factory.createVault(bob), v, "second call returns the same vault");
    }

    // ------------------------------------------------------------- payroll access control

    function test_U3_payroll_neg_accessRules() public {
        uint256 runId = _run(pilot, alice, 1000 * U);
        vm.startPrank(attacker);
        vm.expectRevert(Payroll.OnlySelf.selector);
        pilot.executeSip(alice, address(stock), 1, 0, false, false);
        vm.expectRevert(Payroll.NothingToClaim.selector);
        pilot.claim(runId, attacker, 0);
        vm.expectRevert(Payroll.NotEmployer.selector);
        pilot.reclaim(runId, alice);
        vm.expectRevert(Payroll.InsufficientBalance.selector);
        pilot.withdrawUnallocated(1);
        vm.stopPrank();
        vm.prank(employer);
        vm.expectRevert(Payroll.TooEarly.selector);
        pilot.reclaim(runId, alice);
        vm.prank(employer);
        vm.expectRevert(Payroll.InsufficientBalance.selector);
        pilot.withdrawUnallocated(1); // the salary is allocated: the employer cannot take it back early
        vm.prank(alice);
        pilot.claim(runId, aliceBank, 0);
        vm.prank(alice);
        vm.expectRevert(Payroll.NothingToClaim.selector);
        pilot.claim(runId, aliceBank, 0); // no double claim
        // schedules
        address[] memory w = new address[](1);
        uint256[] memory a = new uint256[](1);
        w[0] = alice;
        a[0] = 1 * U;
        vm.prank(employer);
        uint256 sid = pilot.createSchedule(w, a, 1 days, 0);
        vm.prank(attacker);
        vm.expectRevert(Payroll.NotEmployer.selector);
        pilot.setScheduleActive(sid, false);
        vm.prank(employer);
        vm.expectRevert(Payroll.BadInterval.selector);
        pilot.createSchedule(w, a, 1 days - 1, 0);
    }

    function test_U3_payroll_pos_reclaimAfter180Days_andWithdrawUnallocated() public {
        uint256 runId = _run(pilot, alice, 1000 * U);
        vm.prank(employer);
        pilot.deposit(50 * U);
        vm.prank(employer);
        pilot.withdrawUnallocated(50 * U);
        vm.warp(block.timestamp + 180 days);
        vm.prank(employer);
        pilot.reclaim(runId, alice);
        assertEq(pilot.employerBalance(employer), 1000 * U);
    }

    // ------------------------------------------------------------- reentrancy

    function test_U4_reentrancy_swapReentersClaim_blocked_salaryPaid() public {
        RTReentrantSwap evil = new RTReentrantSwap();
        Payroll p = new Payroll(IERC20(address(usdc)), factory, evil, address(0), 0, 1 days, IPriceAdapter(address(0)), 0, 0);
        vm.prank(employer);
        usdc.approve(address(p), type(uint256).max);
        uint256 runId = _run(p, alice, 1000 * U);
        evil.arm(p, runId);
        vm.recordLogs();
        vm.prank(alice);
        p.claimWithSip(runId, aliceBank, address(stock), 5000, 0);
        assertEq(_sel(_skipReason()), ReentrancyGuardTransient.ReentrancyGuardReentrantCall.selector);
        assertEq(usdc.balanceOf(aliceBank), 1000 * U);
    }

    function test_U4_reentrancy_pos_normalClaimBuys() public {
        uint256 runId = _run(pilot, alice, 1000 * U);
        vm.prank(alice);
        pilot.claimWithSip(runId, aliceBank, address(stock), 5000, 0);
        assertEq(usdc.balanceOf(aliceBank), 500 * U);
        assertGt(stock.balanceOf(factory.vaultOf(alice)), 0);
    }

    // ------------------------------------------------------------- fee maths and rounding

    /// Recurring plan: fee is exactly floor(share * 10 / 10000), the salary paid out is never charged, nothing is lost.
    function testFuzz_U5_fee_recurring_exactAndConserved(uint96 amountRaw, uint16 bpsRaw) public {
        uint256 amount = bound(uint256(amountRaw), 1, 1_000_000 * U);
        uint16 bps = uint16(bound(uint256(bpsRaw), 1, 10_000));
        usdc.mint(employer, amount);
        uint256 runId = _run(pilot, alice, amount);
        vm.prank(alice);
        pilot.setSipPlan(address(stock), bps);
        uint256 sip = (amount * bps) / 10_000;
        vm.prank(alice);
        pilot.claim(runId, aliceBank, 0);
        uint256 fee = usdc.balanceOf(feeWallet);
        uint256 paid = usdc.balanceOf(aliceBank);
        address v = factory.vaultOf(alice);
        bool bought = v != address(0) && stock.balanceOf(v) > 0;
        if (bought) {
            assertEq(fee, (sip * 10) / 10_000, "fee exact");
            assertEq(paid, amount - sip, "salary part not charged");
            assertEq(usdc.balanceOf(address(swapAdapter)), sip - fee, "rest went to the buy");
        } else {
            assertEq(fee, 0, "no fee on a skipped buy");
            assertEq(paid, amount, "all paid in USDC");
        }
        assertLe(fee * 10_000, sip * 20, "never above 20 bps");
        assertEq(usdc.balanceOf(address(pilot)), 0, "nothing left in Payroll");
    }

    function testFuzz_U5_fee_oneTimeIsFree(uint96 amountRaw, uint16 bpsRaw) public {
        uint256 amount = bound(uint256(amountRaw), 1, 1_000_000 * U);
        uint16 bps = uint16(bound(uint256(bpsRaw), 1, 10_000));
        usdc.mint(employer, amount);
        uint256 runId = _run(pilot, alice, amount);
        vm.prank(alice);
        pilot.claimWithSip(runId, aliceBank, address(stock), bps, 0);
        assertEq(usdc.balanceOf(feeWallet), 0);
        assertEq(usdc.balanceOf(aliceBank) + usdc.balanceOf(address(swapAdapter)), amount);
    }

    /// Dust: a share too small to buy anything is skipped by the guard and paid in USDC.
    function test_U5_dustShare_floorZero_skipped_paidInUsdc() public {
        uint256 runId = _run(pilot, alice, 1); // 0.000001 USDC: less than one AAPL unit at the oracle
        vm.recordLogs();
        vm.prank(alice);
        pilot.claimWithSip(runId, aliceBank, address(stock), 10_000, 0);
        assertEq(_sel(_skipReason()), Payroll.ZeroAmount.selector);
        assertEq(usdc.balanceOf(aliceBank), 1);
    }

    function test_U6_constructorBounds_neg_and_pos() public {
        IERC20 u = IERC20(address(usdc));
        IPriceAdapter pa = IPriceAdapter(address(priceAdapter));
        vm.expectRevert(Payroll.BadFee.selector);
        new Payroll(u, factory, swapAdapter, feeWallet, 21, 1 days, pa, 26 hours, 50);
        vm.expectRevert(Payroll.BadFee.selector);
        new Payroll(u, factory, swapAdapter, address(0), 10, 1 days, pa, 26 hours, 50);
        vm.expectRevert(Payroll.BadPriceGuard.selector);
        new Payroll(u, factory, swapAdapter, feeWallet, 10, 1 days, pa, 0, 50);
        vm.expectRevert(Payroll.BadPriceGuard.selector);
        new Payroll(u, factory, swapAdapter, feeWallet, 10, 1 days, pa, 7 days + 1, 50);
        vm.expectRevert(Payroll.BadPriceGuard.selector);
        new Payroll(u, factory, swapAdapter, feeWallet, 10, 1 days, pa, 26 hours, 0);
        vm.expectRevert(Payroll.BadPriceGuard.selector);
        new Payroll(u, factory, swapAdapter, feeWallet, 10, 1 days, pa, 26 hours, 1001);
        vm.expectRevert(Payroll.BadInterval.selector);
        new Payroll(u, factory, swapAdapter, feeWallet, 10, 0, pa, 26 hours, 50);
        address[] memory none = new address[](0);
        vm.expectRevert(VaultFactory.BadFee.selector);
        new VaultFactory(none, none, address(0), feeWallet, 21, 0);
        vm.expectRevert(VaultFactory.BadFee.selector);
        new VaultFactory(none, none, address(0), address(0), 10, 0);
        // positives at the bounds
        new Payroll(u, factory, swapAdapter, feeWallet, 20, 1 days, pa, 7 days, 1000);
        new VaultFactory(none, none, address(0), feeWallet, 20, 20);
    }

    // ------------------------------------------------------------- accounting invariant

    /// Payroll's USDC always equals employer treasuries plus unclaimed salary, whatever happens to the buys.
    function testFuzz_U7_accounting_usdcEqualsTreasuryPlusUnclaimed(uint64 a, uint64 b, uint16 bpsA, uint16 bpsB, bool staleB)
        public
    {
        uint256 amtA = bound(uint256(a), 1, 100_000 * U);
        uint256 amtB = bound(uint256(b), 1, 100_000 * U);
        usdc.mint(employer, amtA + amtB + 7 * U);
        vm.prank(employer);
        pilot.deposit(7 * U); // unallocated
        address[] memory w = new address[](2);
        uint256[] memory x = new uint256[](2);
        w[0] = alice;
        w[1] = bob;
        x[0] = amtA;
        x[1] = amtB;
        vm.prank(employer);
        uint256 runId = pilot.depositAndCreateRun(amtA + amtB, w, x);
        assertEq(usdc.balanceOf(address(pilot)), 7 * U + amtA + amtB);
        vm.prank(alice);
        pilot.claimWithSip(runId, aliceBank, address(stock), uint16(bound(bpsA, 0, 10_000)), 0);
        assertEq(usdc.balanceOf(address(pilot)), 7 * U + amtB, "after alice");
        if (staleB) vm.warp(block.timestamp + 27 hours);
        vm.prank(bob);
        pilot.claimWithSip(runId, bob, address(stock), uint16(bound(bpsB, 0, 10_000)), 0);
        assertEq(usdc.balanceOf(address(pilot)), 7 * U, "after bob");
        assertEq(pilot.employerBalance(employer), 7 * U);
        (,, uint256 total, uint256 claimed) = pilot.runs(runId);
        assertEq(total, claimed);
    }

    // ------------------------------------------------------------- anyone-callable paths

    /// runSchedule is callable by anyone. An active schedule that was not funded for N paydays keeps N paydays due.
    /// The moment the employer deposits (say for something else), anyone can trigger all of them in one block.
    function test_FINDING_runSchedule_backPay_drainsNewDeposit() public {
        address[] memory w = new address[](1);
        uint256[] memory a = new uint256[](1);
        w[0] = alice;
        a[0] = 1000 * U;
        vm.prank(employer);
        uint256 sid = pilot.createSchedule(w, a, 1 days, 0);
        vm.warp(block.timestamp + 5 days); // 6 paydays due, treasury empty
        vm.prank(employer);
        pilot.deposit(6000 * U); // meant for a one-off bonus run
        vm.startPrank(attacker);
        for (uint256 i; i < 6; ++i) {
            pilot.runSchedule(sid);
        }
        vm.stopPrank();
        assertEq(pilot.employerBalance(employer), 0, "the deposit was turned into 6 back paydays");
        assertEq(pilot.totalClaimable(alice), 6000 * U);
        // the employer's own action now fails
        vm.prank(employer);
        vm.expectRevert(Payroll.InsufficientBalance.selector);
        pilot.createRun(w, a);
    }

    function test_U8_runSchedule_neg_notDue_paused_pos_due() public {
        address[] memory w = new address[](1);
        uint256[] memory a = new uint256[](1);
        w[0] = alice;
        a[0] = 100 * U;
        vm.prank(employer);
        pilot.deposit(1000 * U);
        vm.prank(employer);
        uint256 sid = pilot.createSchedule(w, a, 1 days, 0);
        vm.prank(attacker);
        pilot.runSchedule(sid);
        vm.prank(attacker);
        vm.expectRevert();
        pilot.runSchedule(sid); // NotDueYet
        vm.prank(employer);
        pilot.setScheduleActive(sid, false);
        vm.warp(block.timestamp + 3 days);
        vm.prank(attacker);
        vm.expectRevert(Payroll.ScheduleNotActive.selector);
        pilot.runSchedule(sid);
        vm.prank(employer);
        pilot.setScheduleActive(sid, true); // resuming never pays for the paused time
        vm.prank(attacker);
        pilot.runSchedule(sid);
        vm.prank(attacker);
        vm.expectRevert();
        pilot.runSchedule(sid);
        assertEq(pilot.totalClaimable(alice), 200 * U);
    }

    /// Anyone acting as an employer can add tiny runs naming a victim. Claims are per run and still work; the
    /// totalClaimable / runIdsOf views grow without bound.
    function test_INFO_dustRuns_growViews_claimStillWorks() public {
        uint256 real = _run(pilot, alice, 1000 * U);
        usdc.mint(attacker, 2000);
        vm.startPrank(attacker);
        usdc.approve(address(pilot), 2000);
        address[] memory w = new address[](1);
        uint256[] memory a = new uint256[](1);
        w[0] = alice;
        a[0] = 1;
        for (uint256 i; i < 2000; ++i) {
            pilot.depositAndCreateRun(1, w, a);
        }
        vm.stopPrank();
        uint256 g = gasleft();
        pilot.totalClaimable(alice);
        console2.log("gas for totalClaimable with 2001 runs", g - gasleft());
        assertEq(pilot.runIdsOf(alice).length, 2001);
        vm.prank(alice);
        pilot.claim(real, aliceBank, 0);
        assertEq(usdc.balanceOf(aliceBank), 1000 * U);
    }

    /// Anyone-callable value-in paths: an unsupported token is refused; a third party locking its own stock as
    /// collateral cannot trap the owner, who can still withdraw it. Adapter calls by an outsider touch only the
    /// outsider's own (empty) position.
    function test_U9_anyoneCallable_neg_unsupported_thirdPartyLock_pos_ownerWithdraws() public {
        address v = factory.createVault(alice);
        EmployeeVault vault = EmployeeVault(v);
        MockStockToken junk = new MockStockToken("Junk", "J", 8, address(this));
        junk.setMinter(address(this), true);
        junk.mint(attacker, 1e8);
        vm.startPrank(attacker);
        junk.approve(v, 1e8);
        vm.expectRevert(abi.encodeWithSelector(EmployeeVault.UnsupportedStock.selector, address(junk)));
        vault.depositStock(address(junk), 1e8);
        vm.stopPrank();
        // third party locks real stock as Alice's collateral
        vm.prank(demoAdmin);
        stock.setMinter(address(this), true);
        stock.mint(attacker, 5e8);
        vm.startPrank(attacker);
        stock.approve(v, 5e8);
        vault.depositStockAsCollateral(address(stock), 5e8);
        assertEq(adapter.repayAll(), 0, "outsider has no position");
        adapter.accrue();
        vm.expectRevert();
        adapter.withdrawCollateral(1, attacker);
        vm.stopPrank();
        assertEq(vault.collateralOf(address(stock)), 5e8);
        vm.prank(alice);
        vault.withdraw(address(stock), 5e8, alice); // collateral released automatically, no loan
        assertEq(stock.balanceOf(alice), 5e8);
    }
}
