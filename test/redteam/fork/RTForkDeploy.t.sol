// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {RTForkBase} from "./RTForkBase.sol";
import {DeployMainnet} from "../../../script/DeployMainnet.s.sol";
import {IMorpho} from "../../../src/interfaces/IMorpho.sol";

contract RTFakeSafe {
    function getThreshold() external pure returns (uint256) {
        return 2;
    }
}

contract RTSafeNoFallbackHandler {
    // A Safe with no fallback handler answers any unknown call with success and no data.
    fallback() external {}

    function getThreshold() external pure returns (uint256) {
        return 2;
    }
}

/// Red team: deploy script guards, against the real chain state.
contract RTForkDeployTest is RTForkBase {
    function test_D1_chain_neg_others_pos_base() public {
        uint256[4] memory ids = [uint256(84532), 1, 8452, 31337];
        for (uint256 i; i < ids.length; ++i) {
            vm.chainId(ids[i]);
            vm.expectRevert(abi.encodeWithSelector(DeployMainnet.WrongChain.selector, ids[i]));
            script.deploy(A_REAL_SAFE, deployer);
        }
        vm.chainId(8453);
        DeployMainnet.Deployed memory x = script.deploy(A_REAL_SAFE, deployer);
        assertGt(x.payroll.code.length, 0);
        // wiring of the pilot deploy set up in RTForkBase
        assertEq(address(payroll.priceAdapter()), d.priceAdapter);
        assertEq(payroll.maxPriceAge(), 26 hours);
        assertEq(payroll.maxBuySlippageBps(), 50);
        assertEq(payroll.sipFeeBps(), 10);
        assertEq(factory.borrowFeeBps(), 0);
        assertEq(factory.yieldAdapter(), address(0));
        assertEq(swapper.poolOf(address(aaplc)), pool);
        assertEq(prices.feedOf(address(aaplc)), feed);
    }

    function test_D2_feeWallet_neg_rules_pos_realSafe() public {
        _bad(address(0), "zero address");
        _bad(deployer, "is the deployer");
        _bad(address(usdc), "is a token");
        _bad(address(aaplc), "is a token");
        _bad(address(morpho), "is a protocol contract");
        _bad(feed, "is a protocol contract");
        _bad(pool, "is a protocol contract");
        _bad(0xB2000000000000000000000000000000000000aB, "looks like a native stock token");
        _bad(makeAddr("an EOA"), "has no code: must be a deployed multisig");
        _bad(0x4200000000000000000000000000000000000006, "answers totalSupply(): looks like a token");
        vm.mockCall(A_REAL_SAFE, abi.encodeWithSignature("getThreshold()"), abi.encode(uint256(1)));
        _bad(A_REAL_SAFE, "Safe threshold below 2");
        vm.clearMockedCalls();
        script.checkFeeWallet(A_REAL_SAFE, deployer);
    }

    /// Observation: the Safe check is a heuristic. Any contract answering getThreshold() = 2 passes.
    function test_INFO_feeWallet_anyContractWithGetThresholdPasses() public {
        script.checkFeeWallet(address(new RTFakeSafe()), deployer);
    }

    /// Observation: a single-key account with an EIP-7702 delegation has code. If its delegate answers
    /// getThreshold() = 2, the "must be a multisig" check passes for a one-key wallet.
    function test_INFO_feeWallet_7702DelegatedEoaPasses() public {
        (address eoa,) = makeAddrAndKey("single key wallet");
        vm.etch(eoa, abi.encodePacked(hex"ef0100", address(new RTFakeSafe())));
        script.checkFeeWallet(eoa, deployer);
    }

    /// Observation: a real Safe with no fallback handler set answers totalSupply() with success, so it is refused.
    /// Fail-safe (refuses, never accepts a bad wallet), but a confusing message.
    function test_INFO_feeWallet_safeWithoutFallbackHandlerRefused() public {
        _bad(address(new RTSafeNoFallbackHandler()), "answers totalSupply(): looks like a token");
    }

    function test_D3_paths_neg_sepoliaVariants_pos_mainnet() public {
        string[5] memory bad = [
            "deployments/base-sepolia.json",
            "deployments/../deployments/Base-SePoLiA.json",
            "./deployments/base-SEPOLIA.json",
            "sepolia",
            ""
        ];
        for (uint256 i; i < bad.length; ++i) {
            vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadPath.selector, bad[i]));
            script.checkPath(bad[i]);
        }
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadPath.selector, "deployments/base-sepolia.json"));
        script.outputPath(true, "deployments/base-sepolia.json");
        assertEq(script.outputPath(false, "deployments/base-mainnet.json"), script.DRY_RUN_FILE(), "dry run never writes the real file");
        assertEq(script.outputPath(true, "deployments/base-mainnet.json"), "deployments/base-mainnet.json");
    }

    function test_D5_feed_neg_staleOrBad_pos_fresh() public {
        script.checkFeed();
        (, int256 answer,, uint256 updatedAt,) = _round();
        vm.warp(updatedAt + 26 hours + 1);
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadFeed.selector, "price older than 26 hours (market closed?)"));
        script.checkFeed();
        vm.warp(updatedAt + 1);
        _mockFeed(0, block.timestamp);
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadFeed.selector, "price not positive"));
        script.checkFeed();
        _mockFeed(answer, block.timestamp);
        vm.mockCall(feed, abi.encodeWithSignature("decimals()"), abi.encode(uint8(18)));
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadFeed.selector, "decimals"));
        script.checkFeed();
    }

    function test_D6_market_neg_wrongParams_pos_real() public {
        script.checkMarket();
        IMorpho m = morpho;
        bytes32 id = script.AAPLC_MARKET_ID();
        (address loan, address coll, address oracle, address irm,) = m.idToMarketParams(id);
        bytes memory call_ = abi.encodeWithSelector(IMorpho.idToMarketParams.selector, id);
        vm.mockCall(address(m), call_, abi.encode(loan, loan, oracle, irm, uint256(0.625e18)));
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadMarket.selector, "collateral is not AAPLc"));
        script.checkMarket();
        vm.mockCall(address(m), call_, abi.encode(loan, coll, address(0), irm, uint256(0.625e18)));
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadMarket.selector, "no oracle or irm"));
        script.checkMarket();
        vm.mockCall(address(m), call_, abi.encode(loan, coll, makeAddr("evilOracle"), irm, uint256(0.625e18)));
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadMarket.selector, "params do not hash to the id"));
        script.checkMarket();
    }

    function test_D7_placeholderSender_refused() public {
        vm.setEnv("FEE_WALLET", vm.toString(A_REAL_SAFE));
        vm.prank(0x1804c8AB1F12E6bbf3894d4083f33e07309d1f38);
        vm.expectRevert(DeployMainnet.NoSender.selector);
        script.run();
    }

    function _bad(address w, string memory why) internal {
        vm.expectRevert(abi.encodeWithSelector(DeployMainnet.BadFeeWallet.selector, why));
        script.checkFeeWallet(w, deployer);
    }
}
