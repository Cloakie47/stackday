// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {IMorpho, MarketParams} from "../src/interfaces/IMorpho.sol";
import {MorphoLendingAdapter} from "../src/adapters/MorphoLendingAdapter.sol";
import {SlipstreamSwapAdapter} from "../src/adapters/SlipstreamSwapAdapter.sol";
import {ChainlinkPriceAdapter, IAggregatorV3} from "../src/adapters/ChainlinkPriceAdapter.sol";
import {ERC4626YieldAdapter} from "../src/adapters/ERC4626YieldAdapter.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {Payroll} from "../src/Payroll.sol";
import {GiftBox} from "../src/GiftBox.sol";

interface ISafeLike {
    function getThreshold() external view returns (uint256);
}

interface IMorphoOracleLike {
    function price() external view returns (uint256);
}

/// @notice Base mainnet FULL deploy (issue #137): the same workflows as the testnet, with real assets only.
/// Refuses every network except Base mainnet (8453). No new contract code: the contracts are the audited ones
/// already used on testnet and in the Apple-only pilot, deployed with the full asset list.
///
/// Assets (checked on chain December 11, 2026; every one has a Chainlink feed and a USDC pool with at least
/// about $170,000 of liquidity):
/// - Borrowable (an existing Morpho USDC market, oracle equal to the Chainlink price): AAPLc, NVDAc, GOOGLc,
///   METAc, AMZNc, MSFTc, SPCXc (62.5% or 77%), cbBTC and WETH (86%), PAXG gold (77%).
/// - Invest only (no Morpho market): TSLAc, MSTRc, AMDc, PLTRc, NFLXc, CRCLc, ORCLc, SNDKc, ANTc.
/// Left out: deSPXA (S&P 500, about $3,000 of liquidity on Base) and wtSGOV (Treasuries, about $20,000).
///
/// Deployed: ChainlinkPriceAdapter, one MorphoLendingAdapter per borrowable asset, SlipstreamSwapAdapter (one
/// concentrated-liquidity USDC pool per asset: Aerodrome Slipstream, or Uniswap v3 for cbBTC and WETH, both use
/// the same swap interface), ERC4626YieldAdapter (Gauntlet USDC Prime, the largest Morpho USDC vault on Base),
/// VaultFactory, Payroll, GiftBox.
/// NOT deployed: SipRouter and LimitOrders. On mainnet, one-time buys go through aggregators (LI.FI, KyberSwap,
/// Velora) and recurring buys, limit orders and take profit through CoW Protocol, from the person's own wallet
/// into their vault, with no Stackday contract in between. Mocks are never deployed.
///
/// Fees: recurring 10 bps (Payroll "every payday" plan only), borrow 0, earn 0, to the Stackday Safe.
///
/// Usage (founder's machine only, encrypted keystore, never a pasted key):
///   $env:FEE_WALLET="<Safe multisig on Base, threshold 2 or more>"
///   forge script script/DeployMainnetFull.s.sol --rpc-url base --sender <deployer> --account <keystore>   (dry run)
///   The same command plus --broadcast --slow only after a separate go from the founder.
/// A dry run writes deployments/base-mainnet-full.DRY-RUN.json. A broadcast writes DEPLOYMENTS_FILE
/// (default deployments/base-mainnet-full.json). Never a Sepolia file, never over an earlier record.
contract DeployMainnetFull is Script {
    uint256 public constant CHAIN_ID = 8453;

    IMorpho public constant MORPHO = IMorpho(0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb);
    address public constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    /// Morpho's adaptive curve interest rate model, used by every market below.
    address public constant MORPHO_IRM = 0x46415998764C29aB2a25CbeA6254146D50D22687;
    /// Gauntlet USDC Prime (MetaMorpho vault): idle USDC in a person's own vault earns here.
    address public constant YIELD_VAULT = 0xeE8F4eC5672F09119b96Ab6fB59C27E1b7e44b61;

    uint16 public constant SIP_FEE_BPS = 10;
    uint16 public constant BORROW_FEE_BPS = 0;
    uint16 public constant EARN_FEE_BPS = 0;
    uint32 public constant MIN_SCHEDULE_INTERVAL = 1 days;
    /// Oldest price accepted: 26 hours (stock feeds stop over the weekend, so stock buys pause then).
    uint32 public constant MAX_PRICE_AGE = 26 hours;
    /// Payroll refuses a buy more than 0.5% below the oracle amount (issue #117).
    uint16 public constant PAYROLL_BUY_SLIPPAGE_BPS = 50;
    /// The Morpho oracle of every borrowable market must be within 2% of its Chainlink feed.
    uint256 public constant MAX_ORACLE_GAP_BPS = 200;

    string public constant DEFAULT_FILE = "deployments/base-mainnet-full.json";
    string public constant DRY_RUN_FILE = "deployments/base-mainnet-full.DRY-RUN.json";
    address internal constant FOUNDRY_DEFAULT_SENDER = 0x1804c8AB1F12E6bbf3894d4083f33e07309d1f38;

    struct Spec {
        string symbol;
        address token;
        uint8 decimals;
        address feed;
        address pool;
        /// Zero for an invest-only asset.
        bytes32 marketId;
        uint256 lltv;
    }

    struct Deployed {
        address priceAdapter;
        address swapAdapter;
        address yieldAdapter;
        address factory;
        address payroll;
        address giftBox;
        address[] lendingAdapters;
        address[] oracles;
    }

    error WrongChain(uint256 chainId);
    error NoSender();
    error BadFeeWallet(string why);
    error BadAsset(string symbol, string why);
    error BadYieldVault(string why);
    error BadPath(string path);

    /// @notice The full asset list. Order is the order the site shows them in.
    function specs() public pure returns (Spec[] memory s) {
        s = new Spec[](19);
        // Borrowable: existing Morpho USDC markets.
        s[0] = Spec("AAPLc", 0xb200000000000000000000C2e324d24d7eEcd1fb, 8, 0x787f13dEa48Db0897CbCDD985de77809D837F988, 0xF5FCB9CDAFcE67d50AfEf298F88E709d2B946BA6, 0xae1a30486234bf7e7ac166c7c03d9bc5f2cd8a39be2c48e73c665ac7148c3c28, 0.625e18);
        s[1] = Spec("NVDAc", 0xb20000000000000000000078ee7ce2fE4908108C, 8, 0x04689a41629776563E6822F76f2e57D148d28513, 0xF668e21993f0ACd7ab00BB1cFbAeD0df28A3C8EC, 0xb4b42dd66cef25614b94510a910d54b2c148e7621d22b4271566724beda63d13, 0.625e18);
        s[2] = Spec("GOOGLc", 0xb2000000000000000000002D0BA3164cc74f58B7, 8, 0x5bF49E0ffA937CE2FfF033c739aD7C634c4D34F2, 0x16c70F04C3080a127486Cdf5a4C33c066bBF47C3, 0xa3913d896b7e9c0e0a84f1be27d376cf2065616101cb7c44674af8a154e684cc, 0.77e18);
        s[3] = Spec("METAc", 0xb2000000000000000000008bC8786B856E61707C, 8, 0x6526aE6797A76123638b863AeE4dD27Ba4E4b27D, 0xd072410fa13D242e1d53721Bcf7AF02e3455DC96, 0x44b343b5087c0bd34207cb5c199f12030777bf6b8c0a128438246f1212f37ca5, 0.625e18);
        s[4] = Spec("AMZNc", 0xb200000000000000000000d9192b6B456483C2E8, 8, 0x06A8E4b3aBB3B7543d8396FB2B763d22820cB295, 0x532e0F46d1e528507FC9454d5847C231f23bDDf6, 0xcca091ada0a486dd74743ab5f1b1b972adefaad357e2634fd7362a0d798dcd42, 0.625e18);
        s[5] = Spec("MSFTc", 0xB200000000000000000000Ab99cFa739E253872B, 8, 0xeB10A6c9aa7E537aEd766C08c35Dae35B321b18c, 0x2740C0faAb738F6e346e545fDE02aEF9B1A01ee7, 0x4f9329a87a70e722cdab07b3647ef705671b25079d4f3bae559be5cfe12a7318, 0.625e18);
        s[6] = Spec("SPCXc", 0xb2000000000000000000007b9fcbd005511aCBd5, 8, 0x6A634B235903C4ad6376892180d6fF8612e3Fa68, 0x880dB7Dda4407D99508574E680d067D1164B3cFE, 0xce983b9ee6344e16ebbcc66812f23caafc63ae83fcc14fa29b66c7e69e9cecf6, 0.625e18);
        s[7] = Spec("cbBTC", 0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf, 8, 0x07DA0E54543a844a80ABE69c8A12F22B3aA59f9D, 0xfBB6Eed8e7aa03B138556eeDaF5D271A5E1e43ef, 0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836, 0.86e18);
        s[8] = Spec("WETH", 0x4200000000000000000000000000000000000006, 18, 0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70, 0x6c561B446416E1A00E8E93E221854d6eA4171372, 0x8793cf302b8ffd655ab97bd1c695dbd967807e8367a65cb2f4edaf1380ba1bda, 0.86e18);
        s[9] = Spec("PAXG", 0xe904AEA5E1b110c9174728fA2efFc8aeD19E98Ef, 18, 0xd49c546D32D5472a7F7704EC183128512a1B2fcb, 0x108c5c97155D35847c61683F1a254D9c0470A591, 0x48dca3ed245fb30931013a676d3451f7602b11150f92743ad93159628cbbe392, 0.77e18);
        // Invest only: no Morpho market.
        s[10] = Spec("TSLAc", 0xb2000000000000000000001e800a7f5189430cD0, 8, 0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4, 0x7A33000372f3F028f074182CCb9d16cBEEfBF920, bytes32(0), 0);
        s[11] = Spec("MSTRc", 0xb2000000000000000000004884b426556b92883d, 8, 0xB3cE282CD188b35DA0E38D8Bc7d58e33173D202a, 0x66DCd42E6314B287110922AE36cB2a8bdEECc153, bytes32(0), 0);
        s[12] = Spec("AMDc", 0xB2000000000000000000000d8Ce462E99ee7A47B, 8, 0xCF5fc199F6Fd382c06268Eb68205C134E533baF1, 0x138Cb591C4A7D854D796E1906af8228d84CB7642, bytes32(0), 0);
        s[13] = Spec("PLTRc", 0xb2000000000000000000007d16372840dF4dAbbe, 8, 0xe4A7ae370fbaed5B05F9bA1af56D2B5E10c8A0a5, 0xA0473ceD0cd1bfB857e3E04B5FA4b6aF18C5e44d, bytes32(0), 0);
        s[14] = Spec("NFLXc", 0xb20000000000000000000058B8c947e44011dFE6, 8, 0x47B87f45bD4b579c39384BfDEc9B22aF43946E23, 0x67Ba8dBeDC6D7f93f0F5967Aa2420715f1edC756, bytes32(0), 0);
        s[15] = Spec("CRCLc", 0xB20000000000000000000019f6E7C675b73C2e4D, 8, 0x0231cF2635D1E17bB5c2462cc7504Ba1fBd61f33, 0x294666AD6a415E8C33Af801225c04079BB4f1133, bytes32(0), 0);
        s[16] = Spec("ORCLc", 0xb200000000000000000000347AFbA223D7B6b63C, 8, 0xA38eE6B67F266FdAcAcf7555226C792c75104687, 0x62B5452E80E50B047dcF6dd3Fb6a1D266C678eB5, bytes32(0), 0);
        s[17] = Spec("SNDKc", 0xb200000000000000000000397293Cb8cda9a10c5, 8, 0x388b0dC46C0Fb05A74BeE0994fa5b02c6Fcca2eA, 0x2836e062a3fe75943a7F4A552E2365b98E414E75, bytes32(0), 0);
        s[18] = Spec("ANTc", 0xb20000000000000000000016e38FD364d271Ba28, 8, 0xeEDc7412E991a3F2BD693eb2aC7fB0F27d4660dA, 0x599C4225FE90214795a0be228D20d7680f8CED15, bytes32(0), 0);
    }

    function run() external returns (Deployed memory d) {
        address deployer = msg.sender;
        if (deployer == FOUNDRY_DEFAULT_SENDER) revert NoSender();
        address feeWallet = vm.envAddress("FEE_WALLET");
        bool broadcasting = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast);
        string memory path = outputPath(broadcasting, vm.envOr("DEPLOYMENTS_FILE", DEFAULT_FILE));
        if (broadcasting && vm.exists(path)) revert BadPath(path);

        vm.startBroadcast(deployer);
        d = deploy(feeWallet, deployer);
        vm.stopBroadcast();

        _write(d, deployer, feeWallet, path, !broadcasting);
        console2.log(broadcasting ? "Deployed. Addresses saved to" : "DRY RUN, nothing sent. Simulated addresses in", path);
        console2.log("Payroll       ", d.payroll);
        console2.log("VaultFactory  ", d.factory);
        console2.log("GiftBox       ", d.giftBox);
        console2.log("SwapAdapter   ", d.swapAdapter);
        console2.log("PriceAdapter  ", d.priceAdapter);
        console2.log("YieldAdapter  ", d.yieldAdapter);
    }

    /// @notice Every check, then every contract. Public so the fork rehearsal runs this exact code.
    function deploy(address feeWallet, address deployer) public returns (Deployed memory d) {
        if (block.chainid != CHAIN_ID) revert WrongChain(block.chainid);
        checkFeeWallet(feeWallet, deployer);
        checkYieldVault();
        Spec[] memory s = specs();
        uint256 n = s.length;
        address[] memory tokens = new address[](n);
        address[] memory feeds = new address[](n);
        address[] memory pools = new address[](n);
        MarketParams[] memory params = new MarketParams[](n);
        for (uint256 i; i < n; ++i) {
            checkAsset(s[i]);
            tokens[i] = s[i].token;
            feeds[i] = s[i].feed;
            pools[i] = s[i].pool;
            if (s[i].marketId != bytes32(0)) params[i] = checkMarket(s[i]);
        }

        d.priceAdapter = address(new ChainlinkPriceAdapter(tokens, feeds));
        d.swapAdapter = address(new SlipstreamSwapAdapter(IERC20(USDC), tokens, pools));
        d.yieldAdapter = address(new ERC4626YieldAdapter(IERC4626(YIELD_VAULT)));
        d.lendingAdapters = new address[](n);
        d.oracles = new address[](n);
        for (uint256 i; i < n; ++i) {
            if (s[i].marketId == bytes32(0)) continue;
            MorphoLendingAdapter lending = new MorphoLendingAdapter(MORPHO, params[i]);
            if (lending.marketId() != s[i].marketId) revert BadAsset(s[i].symbol, "adapter market id");
            d.lendingAdapters[i] = address(lending);
            d.oracles[i] = params[i].oracle;
        }
        VaultFactory factory =
            new VaultFactory(tokens, d.lendingAdapters, d.yieldAdapter, feeWallet, BORROW_FEE_BPS, EARN_FEE_BPS);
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
        d.giftBox = address(
            new GiftBox(
                IERC20(USDC),
                factory,
                SlipstreamSwapAdapter(d.swapAdapter),
                ChainlinkPriceAdapter(d.priceAdapter),
                MAX_PRICE_AGE
            )
        );
    }

    /// @notice The fee wallet must be a deployed Safe with threshold 2 or more, never the deployer or a token.
    function checkFeeWallet(address w, address deployer) public view {
        if (w == address(0)) revert BadFeeWallet("zero address");
        if (w == deployer) revert BadFeeWallet("is the deployer");
        if (w == USDC || w == address(MORPHO) || w == YIELD_VAULT) revert BadFeeWallet("is a token or protocol");
        if (uint160(w) >> 152 == 0xb2) revert BadFeeWallet("looks like a native stock token");
        Spec[] memory s = specs();
        for (uint256 i; i < s.length; ++i) {
            if (w == s[i].token || w == s[i].feed || w == s[i].pool) revert BadFeeWallet("is an asset, feed or pool");
        }
        if (w.code.length == 0) revert BadFeeWallet("has no code: must be a deployed multisig");
        (bool isToken,) = w.staticcall(abi.encodeWithSignature("totalSupply()"));
        if (isToken) revert BadFeeWallet("answers totalSupply(): looks like a token");
        (bool ok, bytes memory ret) = w.staticcall(abi.encodeCall(ISafeLike.getThreshold, ()));
        if (!ok || ret.length != 32) revert BadFeeWallet("not a Safe (no getThreshold)");
        if (abi.decode(ret, (uint256)) < 2) revert BadFeeWallet("Safe threshold below 2");
    }

    /// @notice The yield vault must be an ERC-4626 vault of USDC that already holds money.
    function checkYieldVault() public view {
        if (IERC4626(YIELD_VAULT).asset() != USDC) revert BadYieldVault("asset is not USDC");
        if (IERC4626(YIELD_VAULT).totalAssets() < 1_000_000e6) revert BadYieldVault("holds under 1M USDC");
    }

    /// @notice Token decimals as expected, an 8-decimal feed with a positive price under 26 hours old.
    /// A deploy on a weekend or a US market holiday is refused on purpose (stock feeds stop): deploy on a weekday.
    function checkAsset(Spec memory s) public view {
        if (s.token.code.length == 0) revert BadAsset(s.symbol, "token has no code");
        if (IERC20Metadata(s.token).decimals() != s.decimals) revert BadAsset(s.symbol, "token decimals");
        IAggregatorV3 feed = IAggregatorV3(s.feed);
        if (feed.decimals() != 8) revert BadAsset(s.symbol, "feed decimals");
        (, int256 answer,, uint256 updatedAt,) = feed.latestRoundData();
        if (answer <= 0) revert BadAsset(s.symbol, "feed price not positive");
        if (updatedAt > block.timestamp || block.timestamp - updatedAt > MAX_PRICE_AGE) {
            revert BadAsset(s.symbol, "feed price older than 26 hours (market closed?)");
        }
    }

    /// @notice The market id must resolve to USDC / this asset / this LLTV, exist, and price the asset within 2%
    /// of its Chainlink feed.
    function checkMarket(Spec memory s) public view returns (MarketParams memory p) {
        (p.loanToken, p.collateralToken, p.oracle, p.irm, p.lltv) = MORPHO.idToMarketParams(s.marketId);
        if (p.loanToken != USDC) revert BadAsset(s.symbol, "market loan token is not USDC");
        if (p.collateralToken != s.token) revert BadAsset(s.symbol, "market collateral");
        if (p.lltv != s.lltv) revert BadAsset(s.symbol, "market lltv");
        if (p.irm != MORPHO_IRM) revert BadAsset(s.symbol, "market irm");
        if (p.oracle == address(0)) revert BadAsset(s.symbol, "market has no oracle");
        if (keccak256(abi.encode(p)) != s.marketId) revert BadAsset(s.symbol, "params do not hash to the id");
        (,,,, uint128 lastUpdate,) = MORPHO.market(s.marketId);
        if (lastUpdate == 0) revert BadAsset(s.symbol, "market not created");
        // Morpho prices are 1e36 * loan units per collateral unit: to 8-decimal USD, * 10^collDec / 1e34.
        uint256 oracleUsd = IMorphoOracleLike(p.oracle).price() * 10 ** s.decimals / 1e34;
        (, int256 answer,,,) = IAggregatorV3(s.feed).latestRoundData();
        uint256 feedUsd = uint256(answer);
        uint256 gap = oracleUsd > feedUsd ? oracleUsd - feedUsd : feedUsd - oracleUsd;
        if (gap * 10_000 > feedUsd * MAX_ORACLE_GAP_BPS) revert BadAsset(s.symbol, "market oracle far from feed");
    }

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
                if (c >= 0x41 && c <= 0x5a) c = bytes1(uint8(c) + 32);
                if (c != bad[j]) {
                    hit = false;
                    break;
                }
            }
            if (hit) revert BadPath(path);
        }
    }

    function _write(Deployed memory d, address deployer, address feeWallet, string memory path, bool dryRun) internal {
        string memory k = "stackday-mainnet-full";
        Spec[] memory s = specs();
        string[] memory symbols = new string[](s.length);
        for (uint256 i; i < s.length; ++i) {
            symbols[i] = s[i].symbol;
            vm.serializeAddress(k, s[i].symbol, s[i].token);
            vm.serializeAddress(k, string.concat(s[i].symbol, "Feed"), s[i].feed);
            vm.serializeAddress(k, string.concat(s[i].symbol, "Pool"), s[i].pool);
            vm.serializeAddress(k, string.concat(s[i].symbol, "LendingAdapter"), d.lendingAdapters[i]);
            vm.serializeAddress(k, string.concat(s[i].symbol, "Oracle"), d.oracles[i]);
            vm.serializeBytes32(k, string.concat(s[i].symbol, "MarketId"), s[i].marketId);
            vm.serializeUint(k, string.concat(s[i].symbol, "Lltv"), s[i].lltv);
        }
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
        vm.serializeAddress(k, "morphoIrm", MORPHO_IRM);
        vm.serializeAddress(k, "yieldVault", YIELD_VAULT);
        vm.serializeAddress(k, "yieldAdapter", d.yieldAdapter);
        vm.serializeAddress(k, "payroll", d.payroll);
        vm.serializeAddress(k, "vaultFactory", d.factory);
        vm.serializeAddress(k, "vaultImplementation", VaultFactory(d.factory).implementation());
        vm.serializeAddress(k, "giftBox", d.giftBox);
        vm.serializeAddress(k, "priceAdapter", d.priceAdapter);
        vm.serializeAddress(k, "swapAdapter", d.swapAdapter);
        string memory json = vm.serializeString(k, "assetSymbols", symbols);
        vm.writeJson(json, path);
    }
}
