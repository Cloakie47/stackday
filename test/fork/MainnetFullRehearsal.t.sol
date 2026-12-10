// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {DeployMainnetFull} from "../../script/DeployMainnetFull.s.sol";
import {ChainlinkPriceAdapter} from "../../src/adapters/ChainlinkPriceAdapter.sol";
import {MorphoLendingAdapter} from "../../src/adapters/MorphoLendingAdapter.sol";
import {VaultFactory} from "../../src/VaultFactory.sol";
import {EmployeeVault} from "../../src/EmployeeVault.sol";
import {Payroll} from "../../src/Payroll.sol";
import {GiftBox} from "../../src/GiftBox.sol";

/// @notice Full mainnet rehearsal (issue #137) on a local copy of Base mainnet PINNED at a weekday block in market
/// hours. Runs the exact deploy code of script/DeployMainnetFull.s.sol, then: payroll, a claim that buys all 19
/// assets at once through their real pools, a gift box of a mix, borrowing against every borrowable asset that
/// has room in its Morpho market, interest on idle USDC in Gauntlet USDC Prime, and withdraw.
/// Nothing is sent to any network.
///
/// Run:  $env:FOUNDRY_PROFILE="fork"; forge test --match-contract MainnetFullRehearsal -vv
contract MainnetFullRehearsalTest is Test {
    /// Friday December 11, 2026, about 19:00 UTC (14:00 New York time, market open).
    uint256 internal constant FORK_BLOCK = 68_706_915;
    address internal constant A_REAL_SAFE = 0xcBa28b38103307Ec8dA98377ffF9816C164f9AFa;
    uint256 internal constant U = 1e6;

    DeployMainnetFull internal script;
    DeployMainnetFull.Deployed internal d;
    IERC20 internal usdc;

    address internal deployer = makeAddr("deployer");
    address internal employer = makeAddr("employer");
    address internal alice = makeAddr("alice");
    address internal aliceBank = makeAddr("aliceBank");
    address internal bob = makeAddr("bob");

    function setUp() public {
        vm.createSelectFork(vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org")), vm.envOr("FORK_BLOCK", FORK_BLOCK));
        script = new DeployMainnetFull();
        usdc = IERC20(script.USDC());
        d = script.deploy(A_REAL_SAFE, deployer);
    }

    function _pay(address who_, uint256 amount) internal returns (uint256 runId) {
        Payroll payroll = Payroll(d.payroll);
        deal(address(usdc), employer, amount);
        vm.prank(employer);
        usdc.approve(d.payroll, amount);
        address[] memory who = new address[](1);
        uint256[] memory amt = new uint256[](1);
        who[0] = who_;
        amt[0] = amount;
        vm.prank(employer);
        runId = payroll.depositAndCreateRun(amount, who, amt);
    }

    function test_full_settingsDeployed() public view {
        VaultFactory factory = VaultFactory(d.factory);
        DeployMainnetFull.Spec[] memory s = script.specs();
        assertEq(factory.stockCount(), s.length);
        assertEq(factory.yieldAdapter(), d.yieldAdapter);
        assertEq(factory.borrowFeeBps(), 0);
        assertEq(factory.earnFeeBps(), 0);
        assertEq(Payroll(d.payroll).sipFeeBps(), 10);
        uint256 borrowable;
        for (uint256 i; i < s.length; ++i) {
            assertTrue(factory.isSupported(s[i].token), s[i].symbol);
            if (s[i].marketId == bytes32(0)) {
                assertEq(factory.lendingAdapterOf(s[i].token), address(0), s[i].symbol);
            } else {
                ++borrowable;
                assertEq(MorphoLendingAdapter(factory.lendingAdapterOf(s[i].token)).marketId(), s[i].marketId, s[i].symbol);
            }
        }
        assertEq(borrowable, 10);
    }

    /// Claims buy every asset (Payroll allows 6 per claim, so four paydays) through its real pool, each within
    /// 0.5% of the oracle.
    function test_full_claimBuysEveryAsset() public {
        DeployMainnetFull.Spec[] memory s = script.specs();
        uint256 n = s.length;
        address vault;
        for (uint256 start; start < n; start += 6) {
            uint256 k = n - start < 6 ? n - start : 6;
            uint256 runId = _pay(alice, 600 * U);
            address[] memory assets = new address[](k);
            uint16[] memory bps = new uint16[](k);
            for (uint256 j; j < k; ++j) {
                assets[j] = s[start + j].token;
                bps[j] = 1000; // 60 USDC each
            }
            uint256[] memory minOuts = new uint256[](k);
            vm.prank(alice);
            vm.startSnapshotGas("claim");
            Payroll(d.payroll).claimWithSipMany(runId, aliceBank, assets, bps, minOuts);
            console2.log("gas claim buying", k, vm.stopSnapshotGas());
        }
        vault = VaultFactory(d.factory).vaultOf(alice);
        for (uint256 i; i < n; ++i) {
            uint256 got = IERC20(s[i].token).balanceOf(vault);
            (uint256 price,,) = ChainlinkPriceAdapter(d.priceAdapter).getPrice(s[i].token);
            uint256 fair = (60 * U * (10 ** s[i].decimals) * 1e8) / (price * U);
            console2.log(s[i].symbol, got, "bps of oracle", got * 10_000 / fair);
            assertGe(got * 10_000, fair * 9950, s[i].symbol);
        }
        assertEq(usdc.balanceOf(aliceBank), 4 * 600 * U - n * 60 * U, "the rest paid in USDC");
        assertEq(usdc.balanceOf(d.payroll), 0);
        assertEq(usdc.balanceOf(d.swapAdapter), 0);
    }

    /// Borrow 1 USDC against each borrowable asset where its Morpho market has at least 1 USDC free, then repay.
    function test_full_borrowEveryMarketWithRoom() public {
        DeployMainnetFull.Spec[] memory s = script.specs();
        for (uint256 start; start < 10; start += 5) {
            uint256 runId = _pay(alice, 1000 * U);
            address[] memory assets = new address[](5);
            uint16[] memory bps = new uint16[](5);
            for (uint256 j; j < 5; ++j) {
                assets[j] = s[start + j].token;
                bps[j] = 1000;
            }
            uint256[] memory minOuts = new uint256[](5);
            vm.prank(alice);
            Payroll(d.payroll).claimWithSipMany(runId, aliceBank, assets, bps, minOuts);
        }
        EmployeeVault vault = EmployeeVault(VaultFactory(d.factory).vaultOf(alice));
        uint256 tried;
        for (uint256 i; i < 10; ++i) {
            MorphoLendingAdapter lending = MorphoLendingAdapter(d.lendingAdapters[i]);
            uint256 room = lending.availableLiquidity();
            console2.log(s[i].symbol, "USDC free to borrow in its market", room);
            if (room < 2 * U) continue;
            uint256 held = IERC20(s[i].token).balanceOf(address(vault));
            vm.prank(alice);
            vault.borrow(s[i].token, held, 1 * U, aliceBank);
            assertEq(vault.debtOf(s[i].token) >= 1 * U, true, s[i].symbol);
            ++tried;
            vm.prank(aliceBank);
            usdc.approve(address(vault), 2 * U);
            vm.prank(aliceBank);
            vault.repay(s[i].token, type(uint256).max);
            assertEq(vault.debtOf(s[i].token), 0, s[i].symbol);
            uint256 locked = vault.collateralOf(s[i].token);
            vm.prank(alice);
            vault.withdraw(s[i].token, locked, alice);
        }
        console2.log("markets borrowed from", tried);
        assertGt(tried, 0);
    }

    /// A gift box of a three-asset mix: the sender locks USDC, the recipient opens it into their own vault.
    function test_full_giftBoxMix() public {
        DeployMainnetFull.Spec[] memory s = script.specs();
        GiftBox box = GiftBox(d.giftBox);
        deal(address(usdc), alice, 30 * U);
        vm.prank(alice);
        usdc.approve(d.giftBox, 30 * U);
        address[] memory mix = new address[](3);
        uint16[] memory w = new uint16[](3);
        mix[0] = s[0].token; // AAPLc
        mix[1] = s[7].token; // cbBTC
        mix[2] = s[9].token; // PAXG
        w[0] = 4000;
        w[1] = 3000;
        w[2] = 3000;
        vm.prank(alice);
        uint256 id = box.create(bob, uint96(30 * U), uint40(block.timestamp + 7 days), GiftBox.Kind.Fixed, mix, w);
        vm.prank(bob);
        address vault = box.open(id, 100, new address[](0), new uint16[](0));
        for (uint256 i; i < 3; ++i) {
            assertGt(IERC20(mix[i]).balanceOf(vault), 0);
        }
        assertEq(usdc.balanceOf(d.giftBox), 0);
    }

    /// Idle USDC in a person's own vault earns in Gauntlet USDC Prime, and comes back out.
    function test_full_earnOnIdleUsdc() public {
        uint256 runId = _pay(alice, 100 * U);
        address aapl = script.specs()[0].token;
        vm.prank(alice);
        Payroll(d.payroll).claimWithSip(runId, aliceBank, aapl, 1000, 0); // creates the vault
        EmployeeVault vault = EmployeeVault(VaultFactory(d.factory).vaultOf(alice));
        deal(address(usdc), address(vault), 50 * U);
        vm.prank(alice);
        vault.earn(50 * U);
        assertApproxEqAbs(vault.earningBalance(), 50 * U, 2);
        vm.warp(block.timestamp + 30 days);
        assertGt(vault.earningBalance(), 50 * U, "interest accrued");
        vm.prank(alice);
        vault.stopEarning(type(uint256).max, alice);
        assertGt(usdc.balanceOf(alice), 50 * U);
    }
}
