// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISwapAdapter, ISellAdapter, IPriceAdapter} from "../src/interfaces/IAdapters.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {LimitOrders} from "../src/LimitOrders.sol";

/// @notice Adds LimitOrders (issue #109) to the EXISTING testnet deployment. Nothing else is redeployed: it
/// reads USDC, the vault factory, the mock exchange, the mock sell desk and the price adapter from the
/// deployment file, and writes its own address to a SEPARATE file, so the official deployment file is
/// never changed by this script.
///
/// Founder only:
///   forge script script/DeployLimitOrders.s.sol --rpc-url base_sepolia --broadcast --slow
/// Reads from DEPLOYMENT_SOURCE (default deployments/base-sepolia.json, read only).
/// Writes to DEPLOYMENTS_FILE (default deployments/base-sepolia-limit-orders.json). After it runs,
/// `python web/scripts/gen-abis.py` merges that file into web/lib/deployment.json so the app finds it.
/// No fee and no owner: there is nothing to configure after deployment.
contract DeployLimitOrders is Script {
    /// Testnet mock prices do not move on their own, so the age check is off (like SipRouter and GiftBox on
    /// testnet). On mainnet this must be set, for example 26 hours.
    uint32 internal constant MAX_PRICE_AGE = 0;

    function run() external returns (LimitOrders orders) {
        string memory source = vm.envOr("DEPLOYMENT_SOURCE", string("deployments/base-sepolia.json"));
        string memory out = vm.envOr("DEPLOYMENTS_FILE", string("deployments/base-sepolia-limit-orders.json"));
        // Never overwrite a full deployment file, however its path is spelled ("./x", "x", an absolute path):
        // the official file is the only one with a Payroll address in it.
        if (vm.exists(out)) {
            require(
                !vm.keyExistsJson(vm.readFile(out), ".payroll"), "DEPLOYMENTS_FILE must not be a full deployment file"
            );
        }
        require(keccak256(bytes(out)) != keccak256(bytes(source)), "DEPLOYMENTS_FILE must differ from the source");
        string memory json = vm.readFile(source);
        IERC20 usdc = IERC20(vm.parseJsonAddress(json, ".usdc"));
        VaultFactory factory = VaultFactory(vm.parseJsonAddress(json, ".vaultFactory"));
        ISwapAdapter swap = ISwapAdapter(vm.parseJsonAddress(json, ".mockSwapAdapter"));
        ISellAdapter desk = ISellAdapter(vm.parseJsonAddress(json, ".mockSellDesk"));
        IPriceAdapter prices = IPriceAdapter(vm.parseJsonAddress(json, ".priceAdapter"));

        vm.startBroadcast(vm.envUint("PRIVATE_KEY"));
        orders = new LimitOrders(usdc, factory, swap, desk, prices, MAX_PRICE_AGE);
        vm.stopBroadcast();

        string memory obj = "limitOrders";
        vm.serializeUint(obj, "chainId", block.chainid);
        vm.serializeUint(obj, "limitOrdersMaxPriceAge", MAX_PRICE_AGE);
        // What it was built against: gen-abis.py merges this file only while these still match the official
        // deployment, so after a redeploy the app never drives a LimitOrders wired to retired contracts.
        vm.serializeAddress(obj, "usdc", address(usdc));
        vm.serializeAddress(obj, "vaultFactory", address(factory));
        vm.serializeAddress(obj, "mockSwapAdapter", address(swap));
        vm.serializeAddress(obj, "mockSellDesk", address(desk));
        vm.serializeAddress(obj, "priceAdapter", address(prices));
        string memory written = vm.serializeAddress(obj, "limitOrders", address(orders));
        vm.writeJson(written, out);
        console2.log("LimitOrders", address(orders));
        console2.log("written to", out);
    }
}
