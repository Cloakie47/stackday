// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IMorpho} from "../../src/interfaces/IMorpho.sol";
import {DeployMainnet} from "../../script/DeployMainnet.s.sol";
import {ChainlinkPriceAdapter} from "../../src/adapters/ChainlinkPriceAdapter.sol";
import {MorphoLendingAdapter} from "../../src/adapters/MorphoLendingAdapter.sol";
import {SlipstreamSwapAdapter} from "../../src/adapters/SlipstreamSwapAdapter.sol";
import {VaultFactory} from "../../src/VaultFactory.sol";
import {EmployeeVault} from "../../src/EmployeeVault.sol";
import {Payroll} from "../../src/Payroll.sol";

/// @notice Mainnet pilot rehearsal (issue #105) on a local copy of Base mainnet PINNED at a weekday block in
/// market hours, so the stock price is fresh and the result is the same for everyone who runs it.
/// It runs the exact deploy code of script/DeployMainnet.s.sol, then payroll, claim with a buy of AAPLc,
/// borrow, repay and withdraw against the real USDC, AAPLc, Chainlink feed, Aerodrome pool and Morpho market.
/// Nothing is sent to any network. Gas per step is printed (execution gas, see the PR for what it leaves out).
///
/// Run:  $env:FOUNDRY_PROFILE="fork"; forge test --match-contract MainnetRehearsal -vv
/// Pin another block with $env:FORK_BLOCK (default 62180000: Wednesday Nov 25, 2026, 17:06 UTC).
contract MainnetRehearsalTest is Test {
    /// Wednesday November 25, 2026, 17:06:15 UTC (12:06 New York time, market open). Feed updated 6 minutes before.
    uint256 internal constant FORK_BLOCK = 62_180_000;
    /// Sunday November 29, 2026, 21:12 UTC. The AAPL feed was last updated Friday: about 54 hours old.
    uint256 internal constant WEEKEND_BLOCK = 63_981_722;
    /// A real Safe 1.3.0 on Base with threshold 5 (the Morpho owner). Only a stand-in fee wallet for this test.
    address internal constant A_REAL_SAFE = 0xcBa28b38103307Ec8dA98377ffF9816C164f9AFa;
    uint256 internal constant U = 1e6;

    DeployMainnet internal script;
    DeployMainnet.Deployed internal d;
    IERC20 internal usdc;
    IERC20 internal aaplc;

    address internal deployer = makeAddr("deployer");
    address internal employer = makeAddr("employer");
    address internal alice = makeAddr("alice");
    address internal aliceBank = makeAddr("aliceBank");

    function _fork(uint256 blockNumber) internal {
        vm.createSelectFork(vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org")), blockNumber);
        script = new DeployMainnet();
        usdc = IERC20(script.USDC());
        aaplc = IERC20(script.AAPLC());
    }

    function setUp() public {
        _fork(vm.envOr("FORK_BLOCK", FORK_BLOCK));
    }

    // ----------------------------------------------------------------------------------- full flow

    function test_rehearsal_deployThenPayClaimBuyBorrowRepayWithdraw() public {
        console2.log("fork block", block.number, "timestamp", block.timestamp);

        vm.startSnapshotGas("deploy");
        d = script.deploy(A_REAL_SAFE, deployer);
        console2.log("gas deploy (all 5 contracts + vault implementation)", vm.stopSnapshotGas());

        Payroll payroll = Payroll(d.payroll);
        VaultFactory factory = VaultFactory(d.factory);
        assertEq(payroll.sipFeeBps(), 10);
        assertEq(payroll.minScheduleInterval(), 1 days);
        assertEq(payroll.feeRecipient(), A_REAL_SAFE);
        assertEq(factory.borrowFeeBps(), 0);
        assertEq(factory.earnFeeBps(), 0);
        assertEq(factory.yieldAdapter(), address(0), "earn is off in the pilot");
        assertEq(factory.stockCount(), 1);
        assertEq(factory.lendingAdapterOf(address(aaplc)), d.lendingAdapter);
        assertEq(MorphoLendingAdapter(d.lendingAdapter).marketId(), script.AAPLC_MARKET_ID());

        (uint256 price,, uint256 updatedAt) = ChainlinkPriceAdapter(d.priceAdapter).getPrice(address(aaplc));
        console2.log("AAPL feed price (8 dp)", price, "age (s)", block.timestamp - updatedAt);
        assertLe(block.timestamp - updatedAt, script.MAX_PRICE_AGE());
        uint256 liquidity = MorphoLendingAdapter(d.lendingAdapter).availableLiquidity();
        console2.log("Morpho AAPLc market USDC available to borrow", liquidity);

        // 1. Payroll: employer funds and pays Alice 1,000 USDC in one transaction.
        deal(address(usdc), employer, 1000 * U);
        vm.prank(employer);
        usdc.approve(d.payroll, 1000 * U);
        address[] memory who = new address[](1);
        uint256[] memory amt = new uint256[](1);
        who[0] = alice;
        amt[0] = 1000 * U;
        vm.prank(employer);
        vm.startSnapshotGas("payroll");
        uint256 runId = payroll.depositAndCreateRun(1000 * U, who, amt);
        console2.log("gas payroll depositAndCreateRun", vm.stopSnapshotGas());

        // 2. Claim with a one-time buy: 20% (200 USDC) into AAPLc, at least 99% of the oracle amount (the app's rule).
        uint256 dec = IERC20Metadata(address(aaplc)).decimals();
        uint256 fair = (200 * U * (10 ** dec) * 1e8) / (price * U);
        uint256 minOut = (fair * 99) / 100;
        uint256 feeBefore = usdc.balanceOf(A_REAL_SAFE);
        vm.prank(alice);
        vm.startSnapshotGas("claim");
        payroll.claimWithSip(runId, aliceBank, address(aaplc), 2000, minOut);
        console2.log("gas claimWithSip (creates vault, swaps on Aerodrome)", vm.stopSnapshotGas());
        assertEq(usdc.balanceOf(aliceBank), 800 * U, "the buy ran: 800 paid out in USDC");
        assertEq(usdc.balanceOf(A_REAL_SAFE), feeBefore, "a one-time buy at claim is free");
        EmployeeVault vault = EmployeeVault(factory.vaultOf(alice));
        uint256 bought = aaplc.balanceOf(address(vault));
        assertGe(bought, minOut);
        console2.log("AAPLc bought for 200 USDC", bought, "oracle amount", fair);

        // 3. Borrow 50 USDC against all of it (cap at the default 50% of the liquidation line is about 62).
        vm.prank(alice);
        vm.startSnapshotGas("borrow");
        vault.borrow(address(aaplc), bought, 50 * U, aliceBank);
        console2.log("gas borrow (lock + borrow, first Morpho authorisation)", vm.stopSnapshotGas());
        assertEq(usdc.balanceOf(aliceBank), 850 * U);
        console2.log("health after borrow (1e18 = liquidation)", vault.healthFactor(address(aaplc)));

        // 4. Repay everything a day later.
        vm.warp(block.timestamp + 1 days);
        uint256 owed = vault.totalOwed(address(aaplc));
        assertGt(owed, 50 * U);
        vm.prank(aliceBank);
        usdc.approve(address(vault), owed + 1 * U);
        vm.prank(aliceBank);
        vm.startSnapshotGas("repay");
        vault.repay(address(aaplc), type(uint256).max);
        console2.log("gas repay (all)", vm.stopSnapshotGas());
        assertEq(vault.debtOf(address(aaplc)), 0);
        console2.log("interest paid for one day on 50 USDC (6 dp)", owed - 50 * U);

        // 5. Withdraw the real stock to Alice's own wallet.
        uint256 all = vault.collateralOf(address(aaplc));
        vm.prank(alice);
        vm.startSnapshotGas("withdraw");
        vault.withdraw(address(aaplc), all, alice);
        console2.log("gas withdraw (unlock + send)", vm.stopSnapshotGas());
        assertEq(aaplc.balanceOf(alice), bought);
        assertEq(usdc.balanceOf(d.payroll), 0, "payroll keeps nothing");
        assertEq(usdc.balanceOf(d.swapAdapter), 0);
        assertEq(aaplc.balanceOf(d.lendingAdapter), 0);
    }

    /// The only fee in the pilot: 0.1% on the employee's own "every payday" plan. The one-time buy above was free.
    function test_rehearsal_recurringPlanPays10Bps_toFeeWallet() public {
        d = script.deploy(A_REAL_SAFE, deployer);
        Payroll payroll = Payroll(d.payroll);
        deal(address(usdc), employer, 1000 * U);
        vm.prank(employer);
        usdc.approve(d.payroll, 1000 * U);
        address[] memory who = new address[](1);
        uint256[] memory amt = new uint256[](1);
        who[0] = alice;
        amt[0] = 1000 * U;
        vm.prank(employer);
        uint256 runId = payroll.depositAndCreateRun(1000 * U, who, amt);
        vm.prank(alice);
        payroll.setSipPlan(address(aaplc), 1000); // 10% every payday
        uint256 before = usdc.balanceOf(A_REAL_SAFE);
        vm.prank(alice);
        payroll.claim(runId, aliceBank, 0);
        assertEq(usdc.balanceOf(A_REAL_SAFE) - before, 0.1 * 1e6, "0.1% of the 100 USDC plan share");
        assertEq(usdc.balanceOf(aliceBank), 900 * U);
    }

    /// What the app sends when the price is stale (weekend): an impossible floor. Payroll skips the buy and pays
    /// that share in USDC, so the salary is never stuck and nothing is bought at a bad price.
    function test_rehearsal_impossibleFloorSkipsBuy_paysAllInUsdc() public {
        d = script.deploy(A_REAL_SAFE, deployer);
        Payroll payroll = Payroll(d.payroll);
        deal(address(usdc), employer, 1000 * U);
        vm.prank(employer);
        usdc.approve(d.payroll, 1000 * U);
        address[] memory who = new address[](1);
        uint256[] memory amt = new uint256[](1);
        who[0] = alice;
        amt[0] = 1000 * U;
        vm.prank(employer);
        uint256 runId = payroll.depositAndCreateRun(1000 * U, who, amt);
        vm.prank(alice);
        payroll.claimWithSip(runId, aliceBank, address(aaplc), 2000, type(uint256).max);
        assertEq(usdc.balanceOf(aliceBank), 1000 * U, "the 20% buy was skipped and paid in USDC");
        assertEq(aaplc.balanceOf(VaultFactory(d.factory).predictVault(alice)), 0);
        assertEq(usdc.balanceOf(d.payroll), 0);
    }

    // ------------------------------------------------------------- issue #117: on-chain price guard

    function _payAlice(Payroll payroll, uint256 amount) internal returns (uint256 runId) {
        deal(address(usdc), employer, amount);
        vm.prank(employer);
        usdc.approve(address(payroll), amount);
        address[] memory who = new address[](1);
        uint256[] memory amt = new uint256[](1);
        who[0] = alice;
        amt[0] = amount;
        vm.prank(employer);
        runId = payroll.depositAndCreateRun(amount, who, amt);
    }

    function test_guard117_settingsDeployed() public {
        d = script.deploy(A_REAL_SAFE, deployer);
        Payroll payroll = Payroll(d.payroll);
        assertEq(address(payroll.priceAdapter()), d.priceAdapter);
        assertEq(payroll.maxPriceAge(), 26 hours);
        assertEq(payroll.maxBuySlippageBps(), 50);
    }

    /// minOut 0 on the real pool: the buy still happens, at or above the oracle floor.
    function test_guard117_minOutZero_realPool_buysAboveFloor() public {
        d = script.deploy(A_REAL_SAFE, deployer);
        Payroll payroll = Payroll(d.payroll);
        uint256 runId = _payAlice(payroll, 1000 * U);
        (uint256 price,,) = ChainlinkPriceAdapter(d.priceAdapter).getPrice(address(aaplc));
        uint256 floor = ((200 * U * (10 ** IERC20Metadata(address(aaplc)).decimals()) * 1e8) / (price * U)) * 9950 / 10_000;
        vm.prank(alice);
        payroll.claimWithSip(runId, aliceBank, address(aaplc), 2000, 0);
        assertEq(usdc.balanceOf(aliceBank), 800 * U);
        assertGe(aaplc.balanceOf(VaultFactory(d.factory).vaultOf(alice)), floor);
    }

    /// A large buy just before the claim moves the pool more than 1%: the claim's buy is refused, paid in USDC.
    function test_guard117_frontRun_minOutZero_isSkipped() public {
        d = script.deploy(A_REAL_SAFE, deployer);
        Payroll payroll = Payroll(d.payroll);
        uint256 runId = _payAlice(payroll, 1000 * U);
        address attacker = makeAddr("attacker");
        deal(address(usdc), attacker, 60_000 * U);
        vm.startPrank(attacker);
        usdc.approve(d.swapAdapter, 60_000 * U);
        uint256 got = SlipstreamSwapAdapter(d.swapAdapter).swapExactUsdcForStock(address(aaplc), 60_000 * U, 0, attacker);
        vm.stopPrank();
        console2.log("attacker bought AAPLc for 60,000 USDC", got);
        vm.prank(alice);
        payroll.claimWithSip(runId, aliceBank, address(aaplc), 2000, 0);
        assertEq(usdc.balanceOf(aliceBank), 1000 * U, "buy refused after the price moved, salary paid in USDC");
        assertEq(aaplc.balanceOf(VaultFactory(d.factory).predictVault(alice)), 0);
    }

    function test_guard117_stalePrice_isSkipped() public {
        d = script.deploy(A_REAL_SAFE, deployer);
        Payroll payroll = Payroll(d.payroll);
        uint256 runId = _payAlice(payroll, 1000 * U);
        vm.warp(block.timestamp + 27 hours);
        vm.prank(alice);
        payroll.claimWithSip(runId, aliceBank, address(aaplc), 2000, 0);
        assertEq(usdc.balanceOf(aliceBank), 1000 * U);
    }

    // ------------------------------------------------------------------------------- deploy guards

    function test_guard_refusesEveryOtherChain() public {
        vm.chainId(84532);
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.WrongChain.selector, 84532));
        script.deploy(A_REAL_SAFE, deployer);
        vm.chainId(1);
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.WrongChain.selector, 1));
        script.deploy(A_REAL_SAFE, deployer);
    }

    function test_guard_feeWallet() public {
        _badFee(address(0), "zero address");
        _badFee(deployer, "is the deployer");
        _badFee(script.USDC(), "is a token");
        _badFee(script.AAPLC(), "is a token");
        _badFee(address(script.MORPHO()), "is a protocol contract");
        _badFee(script.AAPL_FEED(), "is a protocol contract");
        _badFee(script.AAPLC_POOL(), "is a protocol contract");
        _badFee(0xb2000000000000000000000000000000000000Aa, "looks like a native stock token");
        _badFee(makeAddr("an EOA"), "has no code: must be a deployed multisig");
        _badFee(0x4200000000000000000000000000000000000006, "answers totalSupply(): looks like a token"); // WETH
        _badFee(address(script), "not a Safe (no getThreshold)");
        vm.mockCall(A_REAL_SAFE, abi.encodeWithSignature("getThreshold()"), abi.encode(uint256(1)));
        _badFee(A_REAL_SAFE, "Safe threshold below 2");
        vm.clearMockedCalls();
        script.checkFeeWallet(A_REAL_SAFE, deployer); // the real Safe passes
    }

    function test_guard_marketMustBeExactlyUsdcAaplc625() public {
        IMorpho m = script.MORPHO();
        (address loan, address coll, address oracle, address irm,) = m.idToMarketParams(script.AAPLC_MARKET_ID());
        vm.mockCall(
            address(m),
            abi.encodeWithSelector(IMorpho.idToMarketParams.selector, script.AAPLC_MARKET_ID()),
            abi.encode(loan, coll, oracle, irm, uint256(0.77e18))
        );
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadMarket.selector, "lltv is not 62.5%"));
        script.deploy(A_REAL_SAFE, deployer);
        vm.mockCall(
            address(m),
            abi.encodeWithSelector(IMorpho.idToMarketParams.selector, script.AAPLC_MARKET_ID()),
            abi.encode(coll, loan, oracle, irm, uint256(0.625e18))
        );
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadMarket.selector, "loan token is not USDC"));
        script.deploy(A_REAL_SAFE, deployer);
    }

    function test_guard_staleFeedRefused_26h() public {
        (,,, uint256 updatedAt,) = _round();
        vm.warp(updatedAt + 26 hours);
        script.checkFeed(); // exactly 26 hours is still accepted
        vm.warp(updatedAt + 26 hours + 1);
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadFeed.selector, "price older than 26 hours (market closed?)"));
        script.deploy(A_REAL_SAFE, deployer);
    }

    /// The weekend effect on the real feed: on Sunday the AAPL price is from Friday, so the deploy refuses.
    function test_weekend_realFeedIsStale_deployRefused() public {
        _fork(WEEKEND_BLOCK);
        (,,, uint256 updatedAt,) = _round();
        console2.log("Sunday block", block.number, "AAPL price age (hours)", (block.timestamp - updatedAt) / 3600);
        assertGt(block.timestamp - updatedAt, 26 hours);
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadFeed.selector, "price older than 26 hours (market closed?)"));
        script.deploy(A_REAL_SAFE, deployer);
    }

    function test_guard_neverWritesASepoliaFile() public {
        _badPath("deployments/base-sepolia.json");
        _badPath("deployments/BASE-SEPOLIA-copy.json");
        _badPath("sepolia");
        _badPath("");
        script.checkPath("deployments/base-mainnet.json");
        script.checkPath("deployments/base-mainnet.DRY-RUN.json");
        // The path run() really writes: a broadcast asking for a Sepolia file is refused, a dry run always
        // goes to the DRY-RUN file whatever was asked. (No env variable is set here: DEPLOYMENTS_FILE is also
        // read by script/Deploy.s.sol in the parallel Sepolia rehearsal.)
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadPath.selector, "deployments/base-sepolia.json"));
        script.outputPath(true, "deployments/base-sepolia.json");
        assertEq(script.outputPath(true, "deployments/base-mainnet.json"), "deployments/base-mainnet.json");
        assertEq(script.outputPath(false, "deployments/base-sepolia.json"), script.DRY_RUN_FILE());
    }

    function test_guard_safeThresholdBoundary_andFuturePrice() public {
        vm.mockCall(A_REAL_SAFE, abi.encodeWithSignature("getThreshold()"), abi.encode(uint256(2)));
        script.checkFeeWallet(A_REAL_SAFE, deployer); // 2 of n is accepted
        vm.clearMockedCalls();
        (uint80 id, int256 answer, uint256 startedAt,, uint80 answeredIn) = _round();
        vm.mockCall(
            script.AAPL_FEED(),
            abi.encodeWithSignature("latestRoundData()"),
            abi.encode(id, answer, startedAt, block.timestamp + 1, answeredIn)
        );
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadFeed.selector, "price older than 26 hours (market closed?)"));
        script.checkFeed();
    }

    /// run() outside a broadcast writes only the clearly named dry-run file, and refuses Foundry's placeholder sender.
    function test_run_dryRunWritesDryRunFileOnly() public {
        vm.setEnv("FEE_WALLET", vm.toString(A_REAL_SAFE));
        vm.prank(0x1804c8AB1F12E6bbf3894d4083f33e07309d1f38);
        vm.expectRevert(DeployMainnet.NoSender.selector);
        script.run();

        // Called from this test contract (a broadcast cannot run under a prank), so it is the "deployer" here.
        DeployMainnet.Deployed memory out = script.run();
        string memory json = vm.readFile(script.DRY_RUN_FILE());
        assertTrue(vm.parseJsonBool(json, ".dryRun"));
        assertEq(vm.parseJsonUint(json, ".chainId"), 8453);
        assertEq(vm.parseJsonAddress(json, ".payroll"), out.payroll);
        assertEq(vm.parseJsonAddress(json, ".feeRecipient"), A_REAL_SAFE);
        assertEq(vm.parseJsonUint(json, ".sipFeeBps"), 10);
        assertEq(vm.parseJsonUint(json, ".borrowFeeBps"), 0);
        assertEq(vm.parseJsonUint(json, ".maxPriceAge"), 26 hours);
        assertEq(vm.parseJsonAddress(json, ".AAPLcLendingAdapter"), out.lendingAdapter);
        vm.removeFile(script.DRY_RUN_FILE());
    }

    // ------------------------------------------------------------------------------------- helpers

    function _badFee(address w, string memory why) internal {
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadFeeWallet.selector, why));
        script.checkFeeWallet(w, deployer);
    }

    function _badPath(string memory p) internal {
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadPath.selector, p));
        script.checkPath(p);
    }

    function _round() internal view returns (uint80, int256, uint256, uint256, uint80) {
        (bool ok, bytes memory ret) = script.AAPL_FEED().staticcall(abi.encodeWithSignature("latestRoundData()"));
        require(ok, "feed");
        return abi.decode(ret, (uint80, int256, uint256, uint256, uint80));
    }
}
