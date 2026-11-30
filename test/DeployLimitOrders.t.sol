// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {LimitOrders} from "../src/LimitOrders.sol";
import {DeployLimitOrders} from "../script/DeployLimitOrders.s.sol";
import {LimitOrdersBase} from "./LimitOrdersBase.sol";

/// The deploy script reads the existing deployment, deploys LimitOrders against it, and writes only its own file.
contract DeployLimitOrdersTest is LimitOrdersBase {
    string internal constant SRC = "deployments/test-limit-orders-source.json";
    string internal constant OUT = "deployments/test-limit-orders-out.json";

    function test_script_deploysAgainstExistingContracts_andWritesOwnFile() public {
        string memory o = "src";
        vm.serializeAddress(o, "usdc", address(usdc));
        vm.serializeAddress(o, "vaultFactory", address(factory));
        vm.serializeAddress(o, "mockSwapAdapter", address(swap));
        vm.serializeAddress(o, "mockSellDesk", address(desk));
        vm.serializeAddress(o, "payroll", address(0xBEEF)); // like the official file
        vm.writeJson(vm.serializeAddress(o, "priceAdapter", address(prices)), SRC);
        string memory before = vm.readFile(SRC);

        vm.setEnv("DEPLOYMENT_SOURCE", SRC);
        vm.setEnv("DEPLOYMENTS_FILE", OUT);
        vm.setEnv("PRIVATE_KEY", "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"); // anvil test key 0
        LimitOrders deployed = new DeployLimitOrders().run();

        assertEq(address(deployed.usdc()), address(usdc));
        assertEq(address(deployed.factory()), address(factory));
        assertEq(address(deployed.swapAdapter()), address(swap));
        assertEq(address(deployed.sellAdapter()), address(desk));
        assertEq(address(deployed.priceAdapter()), address(prices));
        assertEq(deployed.maxPriceAge(), 0);
        string memory out = vm.readFile(OUT);
        assertEq(vm.parseJsonAddress(out, ".limitOrders"), address(deployed));
        assertEq(vm.parseJsonAddress(out, ".vaultFactory"), address(factory), "records what it was built against");
        assertEq(vm.parseJsonAddress(out, ".mockSellDesk"), address(desk));
        assertEq(vm.readFile(SRC), before, "source file untouched");

        // The same file under another spelling (audit finding): refused because it is a full deployment file.
        vm.setEnv("DEPLOYMENTS_FILE", string.concat("./", SRC));
        DeployLimitOrders s = new DeployLimitOrders();
        vm.expectRevert(bytes("DEPLOYMENTS_FILE must not be a full deployment file"));
        s.run();
        assertEq(vm.readFile(SRC), before, "source still untouched");

        vm.removeFile(SRC);
        vm.removeFile(OUT);
    }
}
