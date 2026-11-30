// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {LimitOrders} from "../src/LimitOrders.sol";
import {DeployLimitOrders} from "../script/DeployLimitOrders.s.sol";
import {LimitOrdersBase} from "./LimitOrdersBase.sol";

/// The deploy script reads the existing deployment, deploys LimitOrders against it, and writes only its own file.
contract DeployLimitOrdersTest is LimitOrdersBase {
    string internal constant SRC = "deployments/test-limit-orders-source.json";
    string internal constant OUT = "deployments/test-limit-orders-out.json";

    uint256 internal constant KEY = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80; // anvil test key 0

    /// Calls the script's deploy(source, out, key, replace) directly: no process-wide environment variables, so this
    /// test cannot race other tests that run in parallel.
    function test_script_deploysAgainstExistingContracts_andWritesOwnFile() public {
        // A run that stopped half way must not leave this test failing forever.
        string memory fresh = "deployments/test-limit-orders-out2.json";
        if (vm.exists(OUT)) vm.removeFile(OUT);
        if (vm.exists(fresh)) vm.removeFile(fresh);
        string memory o = "src";
        vm.serializeAddress(o, "usdc", address(usdc));
        vm.serializeAddress(o, "vaultFactory", address(factory));
        vm.serializeAddress(o, "mockSwapAdapter", address(swap));
        vm.serializeAddress(o, "mockSellDesk", address(desk));
        vm.serializeAddress(o, "payroll", address(0xBEEF)); // like the official file
        vm.writeJson(vm.serializeAddress(o, "priceAdapter", address(prices)), SRC);
        string memory before = vm.readFile(SRC);
        DeployLimitOrders s = new DeployLimitOrders();

        LimitOrders deployed = s.deploy(SRC, OUT, KEY, false);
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

        // The source under another spelling, and the exact same path: refused, source untouched.
        vm.expectRevert(bytes("DEPLOYMENTS_FILE must be this script's own file"));
        s.deploy(SRC, string.concat("./", SRC), KEY, true);
        vm.expectRevert(bytes("DEPLOYMENTS_FILE must be this script's own file"));
        s.deploy(SRC, SRC, KEY, true);
        assertEq(vm.readFile(SRC), before, "source still untouched");

        // A second run never silently replaces the address the app uses...
        vm.expectRevert(bytes("DEPLOYMENTS_FILE exists: set REPLACE_LIMIT_ORDERS=true to replace it"));
        s.deploy(SRC, OUT, KEY, false);
        assertEq(vm.parseJsonAddress(vm.readFile(OUT), ".limitOrders"), address(deployed));
        // ...only when asked to.
        LimitOrders second = s.deploy(SRC, OUT, KEY, true);
        assertEq(vm.parseJsonAddress(vm.readFile(OUT), ".limitOrders"), address(second));

        // A fresh output path that is not the source still works (the same-string guard is for a new file).
        s.deploy(SRC, fresh, KEY, false);

        vm.removeFile(SRC);
        vm.removeFile(OUT);
        vm.removeFile(fresh);
    }
}
