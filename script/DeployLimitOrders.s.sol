// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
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
/// Writes to DEPLOYMENTS_FILE (default deployments/base-sepolia-limit-orders.json), and only to a file that does not
/// exist yet or is this script's own earlier output (with REPLACE_LIMIT_ORDERS=true). After it runs,
/// `python web/scripts/gen-abis.py` merges that file into web/lib/deployment.json so the app finds it.
/// No fee and no owner: there is nothing to configure after deployment.
contract DeployLimitOrders is Script {
    /// Testnet mock prices do not move on their own, so the age check is off (like SipRouter and GiftBox on
    /// testnet). On mainnet this must be set, for example 26 hours.
    uint32 internal constant MAX_PRICE_AGE = 0;

    function run() external returns (LimitOrders) {
        return deploy(
            vm.envOr("DEPLOYMENT_SOURCE", string("deployments/base-sepolia.json")),
            vm.envOr("DEPLOYMENTS_FILE", string("deployments/base-sepolia-limit-orders.json")),
            vm.envUint("PRIVATE_KEY"),
            vm.envOr("REPLACE_LIMIT_ORDERS", false)
        );
    }

    /// @param replace an existing output file is only replaced when this is true (REPLACE_LIMIT_ORDERS=true), so a
    /// second run cannot silently swap the address the app uses while people have open orders on the first one.
    function deploy(string memory source, string memory out, uint256 key, bool replace)
        public
        returns (LimitOrders orders)
    {
        // The output may only ever be this script's own file, however its path is spelled ("./x", "x", an
        // absolute path): an existing file must already be a LimitOrders file and nothing else (allowlist).
        if (vm.exists(out)) {
            string memory existing = vm.readFile(out);
            require(
                vm.keyExistsJson(existing, ".limitOrders") && !vm.keyExistsJson(existing, ".payroll"),
                "DEPLOYMENTS_FILE must be this script's own file"
            );
            require(replace, "DEPLOYMENTS_FILE exists: set REPLACE_LIMIT_ORDERS=true to replace it");
        }
        require(keccak256(bytes(out)) != keccak256(bytes(source)), "DEPLOYMENTS_FILE must differ from the source");
        string memory json = vm.readFile(source);
        IERC20 usdc = IERC20(vm.parseJsonAddress(json, ".usdc"));
        VaultFactory factory = VaultFactory(vm.parseJsonAddress(json, ".vaultFactory"));
        ISwapAdapter swap = ISwapAdapter(vm.parseJsonAddress(json, ".mockSwapAdapter"));
        ISellAdapter desk = ISellAdapter(vm.parseJsonAddress(json, ".mockSellDesk"));
        IPriceAdapter prices = IPriceAdapter(vm.parseJsonAddress(json, ".priceAdapter"));

        vm.startBroadcast(key);
        orders = new LimitOrders(usdc, factory, swap, desk, prices, MAX_PRICE_AGE);
        vm.stopBroadcast();

        // A dry run (forge script without --broadcast) deploys nothing real, so it must not write an address the
        // app would then try to use.
        if (vm.isContext(VmSafe.ForgeContext.ScriptDryRun)) {
            console2.log("Dry run: nothing deployed, no file written. Add --broadcast to deploy.");
            return orders;
        }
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
