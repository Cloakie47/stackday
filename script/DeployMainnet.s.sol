// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IMorpho, MarketParams} from "../src/interfaces/IMorpho.sol";
import {MorphoLendingAdapter} from "../src/adapters/MorphoLendingAdapter.sol";
import {SlipstreamSwapAdapter} from "../src/adapters/SlipstreamSwapAdapter.sol";
import {ChainlinkPriceAdapter, IAggregatorV3} from "../src/adapters/ChainlinkPriceAdapter.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {Payroll} from "../src/Payroll.sol";

interface ISafeLike {
    function getThreshold() external view returns (uint256);
}

/// @notice Base mainnet PILOT deploy (issue #105). Refuses every network except Base mainnet (8453).
/// Scope: USDC and Apple (AAPLc) only. Payroll, claim (with a one-time buy of AAPLc), borrow, repay, withdraw.
///
/// Everything it connects to is REAL and already exists on Base: Circle USDC, Coinbase AAPLc, its Chainlink
/// feed, the Aerodrome Slipstream AAPLc/USDC pool and the Morpho AAPLc/USDC market (62.5%). This script
/// creates no market, supplies no liquidity and deploys no mock.
///
/// Deployed: ChainlinkPriceAdapter, MorphoLendingAdapter (the existing AAPLc market), SlipstreamSwapAdapter,
/// VaultFactory (with the EmployeeVault implementation), Payroll.
/// NOT deployed: SipRouter (recurring buys are out of the pilot, and its anyone-can-trigger recurring buy has an
/// open High sandwich finding; without it there is no buy from a wallet, only the buy at claim), GiftBox,
/// any yield adapter (earn is off: VaultFactory.yieldAdapter is zero), mocks.
///
/// Fees (issue #108 revenue model): recurring 10 bps (Payroll.sipFeeBps, charged only on the employee's own
/// "every payday" plan; a one-time buy at claim is free), borrow 0, earn 0.
///
/// Usage (Justin's machine only, from a hardware wallet or encrypted keystore, never a pasted key):
///   $env:FEE_WALLET="<Safe multisig on Base, threshold 2 or more>"
///   forge script script/DeployMainnet.s.sol --rpc-url base --sender <deployer> --account <keystore>   (dry run)
///   The same command plus --broadcast --slow only after a separate go from Justin.
/// A dry run writes deployments/base-mainnet.DRY-RUN.json (simulated addresses, NOT a deployment).
/// A broadcast writes DEPLOYMENTS_FILE (default deployments/base-mainnet.json). Never a Sepolia file.
contract DeployMainnet is Script {
    uint256 public constant CHAIN_ID = 8453;

    IMorpho public constant MORPHO = IMorpho(0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb);
    address public constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address public constant AAPLC = 0xb200000000000000000000C2e324d24d7eEcd1fb;
    /// Chainlink "Coinbase AAPL" USD feed, 8 decimals.
    address public constant AAPL_FEED = 0x787f13dEa48Db0897CbCDD985de77809D837F988;
    /// Aerodrome Slipstream AAPLc/USDC pool.
    address public constant AAPLC_POOL = 0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6;
    /// Morpho AAPLc/USDC market, 62.5% liquidation limit.
    bytes32 public constant AAPLC_MARKET_ID = 0xae1a30486234bf7e7ac166c7c03d9bc5f2cd8a39be2c48e73c665ac7148c3c28;
    uint256 public constant AAPLC_LLTV = 0.625e18;

    uint16 public constant SIP_FEE_BPS = 10; // 0.1% on recurring ("every payday") buys only
    uint16 public constant BORROW_FEE_BPS = 0;
    uint16 public constant EARN_FEE_BPS = 0;
    /// Shortest payroll rhythm: one day.
    uint32 public constant MIN_SCHEDULE_INTERVAL = 1 days;
    /// Oldest stock price the pilot accepts: 26 hours. The feed updates at least once a day while the market is
    /// open, but stops when it closes: from Friday evening to Monday (and on US holidays) the price gets older
    /// than this, so buys are refused over the weekend. Payroll checks it on every buy (issue #117), the deploy
    /// refuses a stale feed, and the app sends an impossible floor so a stale buy is skipped and paid in USDC.
    uint32 public constant MAX_PRICE_AGE = 26 hours;
    /// Issue #117: Payroll refuses a buy more than 0.5% below the oracle amount, whatever minOut the caller sent.
    /// The re-audit measured typical AAPLc fills at 99.72% to 100.02% of the oracle (31 to 44 bps short just before
    /// an oracle move) and showed 1% left room to sandwich a large claim; 50 bps narrows it. Big buys during a
    /// rally will be skipped and paid in USDC instead.
    uint16 public constant PAYROLL_BUY_SLIPPAGE_BPS = 50;

    string public constant DEFAULT_FILE = "deployments/base-mainnet.json";
    string public constant DRY_RUN_FILE = "deployments/base-mainnet.DRY-RUN.json";
    /// Foundry's placeholder sender when no --sender / --account is given.
    address internal constant FOUNDRY_DEFAULT_SENDER = 0x1804c8AB1F12E6bbf3894d4083f33e07309d1f38;

    struct Deployed {
        address priceAdapter;
        address lendingAdapter;
        address swapAdapter;
        address factory;
        address payroll;
        address oracle;
        address irm;
    }

    error WrongChain(uint256 chainId);
    error NoSender();
    error BadFeeWallet(string why);
    error BadMarket(string why);
    error BadFeed(string why);
    error BadPath(string path);

    function run() external returns (Deployed memory d) {
        address deployer = msg.sender;
        if (deployer == FOUNDRY_DEFAULT_SENDER) revert NoSender();
        address feeWallet = vm.envAddress("FEE_WALLET");
        bool broadcasting = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast);
        string memory path = outputPath(broadcasting, vm.envOr("DEPLOYMENTS_FILE", DEFAULT_FILE));
        // Never overwrite an earlier deployment record. Forge runs this before it sends anything, so after a
        // broadcast check on Basescan that every address in the file has code before using it.
        if (broadcasting && vm.exists(path)) revert BadPath(path);

        vm.startBroadcast(deployer);
        d = deploy(feeWallet, deployer);
        vm.stopBroadcast();

        _write(d, deployer, feeWallet, path, !broadcasting);
        console2.log(broadcasting ? "Deployed. Addresses saved to" : "DRY RUN, nothing sent. Simulated addresses in", path);
        console2.log("Payroll       ", d.payroll);
        console2.log("VaultFactory  ", d.factory);
        console2.log("LendingAdapter", d.lendingAdapter);
        console2.log("SwapAdapter   ", d.swapAdapter);
        console2.log("PriceAdapter  ", d.priceAdapter);
    }

    /// @notice Every check, then every contract. Public so the fork rehearsal runs this exact code.
    function deploy(address feeWallet, address deployer) public returns (Deployed memory d) {
        if (block.chainid != CHAIN_ID) revert WrongChain(block.chainid);
        checkFeeWallet(feeWallet, deployer);
        MarketParams memory params = checkMarket();
        checkFeed();

        address[] memory stocks = new address[](1);
        address[] memory one = new address[](1);
        stocks[0] = AAPLC;

        one[0] = AAPL_FEED;
        d.priceAdapter = address(new ChainlinkPriceAdapter(stocks, one));
        MorphoLendingAdapter lending = new MorphoLendingAdapter(MORPHO, params);
        if (lending.marketId() != AAPLC_MARKET_ID) revert BadMarket("adapter market id");
        d.lendingAdapter = address(lending);
        one[0] = AAPLC_POOL;
        d.swapAdapter = address(new SlipstreamSwapAdapter(IERC20(USDC), stocks, one));
        one[0] = d.lendingAdapter;
        VaultFactory factory = new VaultFactory(stocks, one, address(0), feeWallet, BORROW_FEE_BPS, EARN_FEE_BPS);
        d.factory = address(factory);
        d.payroll = address(
            new Payroll(
                IERC20(USDC),
                factory,
                SlipstreamSwapAdapter(d.swapAdapter),
                feeWallet,
                SIP_FEE_BPS,
                MIN_SCHEDULE_INTERVAL,
                ChainlinkPriceAdapter(d.priceAdapter),
                MAX_PRICE_AGE,
                PAYROLL_BUY_SLIPPAGE_BPS
            )
        );
        d.oracle = params.oracle;
        d.irm = params.irm;
    }

    /// @notice The fee wallet must be a deployed multisig (a Safe with threshold 2 or more), never zero, the
    /// deployer, a token or a protocol contract this pilot talks to.
    function checkFeeWallet(address w, address deployer) public view {
        if (w == address(0)) revert BadFeeWallet("zero address");
        if (w == deployer) revert BadFeeWallet("is the deployer");
        if (w == USDC || w == AAPLC) revert BadFeeWallet("is a token");
        if (w == address(MORPHO) || w == AAPL_FEED || w == AAPLC_POOL) revert BadFeeWallet("is a protocol contract");
        // Base native stock tokens share the 0xb2 prefix (AAPLc is 0xb2000000...) and have one byte of code.
        if (uint160(w) >> 152 == 0xb2) revert BadFeeWallet("looks like a native stock token");
        if (w.code.length == 0) revert BadFeeWallet("has no code: must be a deployed multisig");
        (bool isToken,) = w.staticcall(abi.encodeWithSignature("totalSupply()"));
        if (isToken) revert BadFeeWallet("answers totalSupply(): looks like a token");
        (bool ok, bytes memory ret) = w.staticcall(abi.encodeCall(ISafeLike.getThreshold, ()));
        if (!ok || ret.length != 32) revert BadFeeWallet("not a Safe (no getThreshold)");
        if (abi.decode(ret, (uint256)) < 2) revert BadFeeWallet("Safe threshold below 2");
    }

    /// @notice The market id must resolve to exactly USDC / AAPLc / 62.5%, and the market must exist.
    function checkMarket() public view returns (MarketParams memory p) {
        (p.loanToken, p.collateralToken, p.oracle, p.irm, p.lltv) = MORPHO.idToMarketParams(AAPLC_MARKET_ID);
        if (p.loanToken != USDC) revert BadMarket("loan token is not USDC");
        if (p.collateralToken != AAPLC) revert BadMarket("collateral is not AAPLc");
        if (p.lltv != AAPLC_LLTV) revert BadMarket("lltv is not 62.5%");
        if (p.oracle == address(0) || p.irm == address(0)) revert BadMarket("no oracle or irm");
        if (keccak256(abi.encode(p)) != AAPLC_MARKET_ID) revert BadMarket("params do not hash to the id");
        (,,,, uint128 lastUpdate,) = MORPHO.market(AAPLC_MARKET_ID);
        if (lastUpdate == 0) revert BadMarket("market not created");
    }

    /// @notice The feed must have 8 decimals, a positive price and be fresh. A deploy on a weekend or a US
    /// market holiday is refused on purpose: deploy on a weekday while the stock market is open.
    function checkFeed() public view {
        IAggregatorV3 feed = IAggregatorV3(AAPL_FEED);
        if (feed.decimals() != 8) revert BadFeed("decimals");
        (, int256 answer,, uint256 updatedAt,) = feed.latestRoundData();
        if (answer <= 0) revert BadFeed("price not positive");
        if (updatedAt > block.timestamp || block.timestamp - updatedAt > MAX_PRICE_AGE) {
            revert BadFeed("price older than 26 hours (market closed?)");
        }
    }

    /// @notice Where run() writes: the dry-run file unless broadcasting, else the requested file. Never a Sepolia file.
    function outputPath(bool broadcasting, string memory requested) public pure returns (string memory path) {
        path = broadcasting ? requested : DRY_RUN_FILE;
        checkPath(path);
    }

    /// @notice Never write over the official testnet file or any other Sepolia file.
    function checkPath(string memory path) public pure {
        bytes memory b = bytes(path);
        bytes memory bad = bytes("sepolia");
        if (b.length == 0) revert BadPath(path);
        for (uint256 i; i + bad.length <= b.length; ++i) {
            bool hit = true;
            for (uint256 j; j < bad.length; ++j) {
                bytes1 c = b[i + j];
                if (c >= 0x41 && c <= 0x5a) c = bytes1(uint8(c) + 32); // lower case
                if (c != bad[j]) {
                    hit = false;
                    break;
                }
            }
            if (hit) revert BadPath(path);
        }
    }

    function _write(Deployed memory d, address deployer, address feeWallet, string memory path, bool dryRun) internal {
        string memory k = "stackday-mainnet";
        string[] memory symbols = new string[](1);
        symbols[0] = "AAPLc";
        vm.serializeBool(k, "dryRun", dryRun);
        vm.serializeString(k, "network", "base");
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "deployBlock", block.number);
        vm.serializeAddress(k, "deployer", deployer);
        vm.serializeAddress(k, "feeRecipient", feeWallet);
        vm.serializeUint(k, "sipFeeBps", SIP_FEE_BPS);
        vm.serializeUint(k, "borrowFeeBps", BORROW_FEE_BPS);
        vm.serializeUint(k, "earnFeeBps", EARN_FEE_BPS);
        vm.serializeUint(k, "minScheduleInterval", MIN_SCHEDULE_INTERVAL);
        vm.serializeUint(k, "maxPriceAge", MAX_PRICE_AGE);
        vm.serializeAddress(k, "usdc", USDC);
        vm.serializeAddress(k, "morpho", address(MORPHO));
        vm.serializeAddress(k, "morphoIrm", d.irm);
        vm.serializeAddress(k, "payroll", d.payroll);
        vm.serializeAddress(k, "vaultFactory", d.factory);
        vm.serializeAddress(k, "vaultImplementation", VaultFactory(d.factory).implementation());
        vm.serializeAddress(k, "priceAdapter", d.priceAdapter);
        vm.serializeAddress(k, "swapAdapter", d.swapAdapter);
        vm.serializeString(k, "assetSymbols", symbols);
        vm.serializeAddress(k, "AAPLc", AAPLC);
        vm.serializeAddress(k, "AAPLcFeed", AAPL_FEED);
        vm.serializeAddress(k, "AAPLcOracle", d.oracle);
        vm.serializeAddress(k, "AAPLcPool", AAPLC_POOL);
        vm.serializeAddress(k, "AAPLcLendingAdapter", d.lendingAdapter);
        vm.serializeBytes32(k, "AAPLcMarketId", AAPLC_MARKET_ID);
        string memory json = vm.serializeUint(k, "AAPLcLltv", AAPLC_LLTV);
        vm.writeJson(json, path);
    }
}
