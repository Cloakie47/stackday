// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IMorpho, MarketParams} from "../../../src/interfaces/IMorpho.sol";
import {DeployMainnet} from "../../../script/DeployMainnet.s.sol";
import {ChainlinkPriceAdapter} from "../../../src/adapters/ChainlinkPriceAdapter.sol";
import {MorphoLendingAdapter} from "../../../src/adapters/MorphoLendingAdapter.sol";
import {SlipstreamSwapAdapter} from "../../../src/adapters/SlipstreamSwapAdapter.sol";
import {VaultFactory} from "../../../src/VaultFactory.sol";
import {EmployeeVault} from "../../../src/EmployeeVault.sol";
import {Payroll} from "../../../src/Payroll.sol";

interface IPoolRT {
    function token0() external view returns (address);
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1);
}

/// Red team helper: sells AAPLc into the real Aerodrome pool (the Stackday adapter only buys), for back-runs.
contract RTSeller {
    uint160 internal constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;
    address public immutable pool;
    IERC20 public immutable aaplc;
    IERC20 public immutable usdc;

    constructor(address pool_, IERC20 aaplc_, IERC20 usdc_) {
        pool = pool_;
        aaplc = aaplc_;
        usdc = usdc_;
    }

    function sellAll(address to) external returns (uint256 usdcOut) {
        uint256 amt = aaplc.balanceOf(address(this));
        // token0 is USDC, so selling AAPLc (token1) is oneForZero.
        (int256 a0,) = IPoolRT(pool).swap(address(this), false, int256(amt), MAX_SQRT_RATIO - 1, "");
        usdcOut = uint256(-a0);
        usdc.transfer(to, usdcOut);
    }

    function uniswapV3SwapCallback(int256, int256 amount1Delta, bytes calldata) external {
        require(msg.sender == pool, "pool");
        aaplc.transfer(pool, uint256(amount1Delta));
    }
}

/// Shared setup for the red team fork suites: Base mainnet pinned at block 62,180,000 (Wednesday, market open),
/// the exact pilot deploy from script/DeployMainnet.s.sol, real USDC, AAPLc, feed, Aerodrome pool and Morpho market.
abstract contract RTForkBase is Test {
    uint256 internal constant FORK_BLOCK = 62_180_000;
    address internal constant A_REAL_SAFE = 0xcBa28b38103307Ec8dA98377ffF9816C164f9AFa;
    uint256 internal constant U = 1e6;

    DeployMainnet internal script;
    DeployMainnet.Deployed internal d;
    IERC20 internal usdc;
    IERC20 internal aaplc;
    Payroll internal payroll;
    VaultFactory internal factory;
    MorphoLendingAdapter internal lending;
    SlipstreamSwapAdapter internal swapper;
    ChainlinkPriceAdapter internal prices;
    IMorpho internal morpho;
    address internal feed;
    address internal pool;

    address internal deployer = makeAddr("deployer");
    address internal employer = makeAddr("employer");
    address internal alice = makeAddr("alice");
    address internal aliceBank = makeAddr("aliceBank");
    address internal attacker = makeAddr("attacker");
    address internal liquidator = makeAddr("liquidator");

    function setUp() public virtual {
        // Fork tests only run when asked (REDTEAM_FORK=true), so a plain `forge test` is not affected.
        if (!vm.envOr("REDTEAM_FORK", false)) vm.skip(true);
        vm.createSelectFork(vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org")), FORK_BLOCK);
        script = new DeployMainnet();
        usdc = IERC20(script.USDC());
        aaplc = IERC20(script.AAPLC());
        morpho = script.MORPHO();
        feed = script.AAPL_FEED();
        pool = script.AAPLC_POOL();
        d = script.deploy(A_REAL_SAFE, deployer);
        payroll = Payroll(d.payroll);
        factory = VaultFactory(d.factory);
        lending = MorphoLendingAdapter(d.lendingAdapter);
        swapper = SlipstreamSwapAdapter(d.swapAdapter);
        prices = ChainlinkPriceAdapter(d.priceAdapter);
    }

    // ------------------------------------------------------------------ helpers

    function _pay(address who, uint256 amount) internal returns (uint256 runId) {
        deal(address(usdc), employer, usdc.balanceOf(employer) + amount);
        address[] memory w = new address[](1);
        uint256[] memory a = new uint256[](1);
        w[0] = who;
        a[0] = amount;
        vm.startPrank(employer);
        usdc.approve(address(payroll), amount);
        runId = payroll.depositAndCreateRun(amount, w, a);
        vm.stopPrank();
    }

    /// AAPLc the oracle says `usdcIn` buys (8 dp AAPLc, 8 dp feed, 6 dp USDC).
    function _oracleAmount(uint256 usdcIn) internal view returns (uint256) {
        (uint256 price,,) = prices.getPrice(address(aaplc));
        return (usdcIn * 1e8 * 1e8) / (price * 1e6);
    }

    function _floor(uint256 usdcIn) internal view returns (uint256) {
        return (_oracleAmount(usdcIn) * 9950) / 10_000;
    }

    /// Buys AAPLc on the real pool for `who` (no floor), returns the amount.
    function _buy(address who, uint256 usdcIn) internal returns (uint256 got) {
        deal(address(usdc), who, usdc.balanceOf(who) + usdcIn);
        vm.startPrank(who);
        usdc.approve(address(swapper), usdcIn);
        got = swapper.swapExactUsdcForStock(address(aaplc), usdcIn, 0, who);
        vm.stopPrank();
    }

    /// Alice claims `salary` with `bps` into AAPLc (one-time, minOut 0) and gets her vault.
    function _aliceBuys(uint256 salary, uint16 bps) internal returns (EmployeeVault vault, uint256 bought) {
        uint256 runId = _pay(alice, salary);
        vm.prank(alice);
        payroll.claimWithSip(runId, aliceBank, address(aaplc), bps, 0);
        vault = EmployeeVault(factory.vaultOf(alice));
        bought = aaplc.balanceOf(address(vault));
        require(bought > 0, "buy did not happen");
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

    function _sel(bytes memory r) internal pure returns (bytes4 s) {
        if (r.length < 4) return bytes4(0);
        assembly {
            s := mload(add(r, 32))
        }
    }

    function _round() internal view returns (uint80 id, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 inRound) {
        (bool ok, bytes memory ret) = feed.staticcall(abi.encodeWithSignature("latestRoundData()"));
        require(ok, "feed");
        return abi.decode(ret, (uint80, int256, uint256, uint256, uint80));
    }

    /// Makes the feed (and so Morpho's oracle, which reads the same feed) answer `answer` updated at `at`.
    function _mockFeed(int256 answer, uint256 at) internal {
        (uint80 id,, uint256 startedAt,, uint80 inRound) = _round();
        vm.mockCall(feed, abi.encodeWithSignature("latestRoundData()"), abi.encode(id, answer, startedAt, at, inRound));
    }

    function _assertNoLeftoverAllowances(address vault) internal view {
        assertEq(usdc.allowance(address(payroll), address(swapper)), 0, "payroll->swap usdc");
        assertEq(aaplc.allowance(address(payroll), vault), 0, "payroll->vault aaplc");
        assertEq(aaplc.allowance(vault, address(lending)), 0, "vault->lending aaplc");
        assertEq(usdc.allowance(vault, address(lending)), 0, "vault->lending usdc");
        assertEq(aaplc.allowance(address(lending), address(morpho)), 0, "lending->morpho aaplc");
        assertEq(usdc.allowance(address(lending), address(morpho)), 0, "lending->morpho usdc");
    }

    function _noFunds() internal view {
        assertEq(usdc.balanceOf(address(swapper)), 0, "swap adapter holds usdc");
        assertEq(aaplc.balanceOf(address(swapper)), 0, "swap adapter holds aaplc");
        assertEq(usdc.balanceOf(address(lending)), 0, "lending adapter holds usdc");
        assertEq(aaplc.balanceOf(address(lending)), 0, "lending adapter holds aaplc");
        assertEq(aaplc.balanceOf(address(payroll)), 0, "payroll holds aaplc");
    }

    function _console(string memory k, uint256 v) internal pure {
        console2.log(k, v);
    }
}
