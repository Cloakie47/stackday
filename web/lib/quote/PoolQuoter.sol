// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface ICLPoolQ {
    function token0() external view returns (address);
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external
        returns (int256 amount0, int256 amount1);
}

/// Read-only quote helper. NEVER deployed: its runtime code is attached to a throwaway address with an
/// eth_call state override, so a quote runs the real pool's swap code with the same arguments
/// SlipstreamSwapAdapter uses, and the pool's own callback is answered by reverting with the amounts.
contract PoolQuoter {
    uint160 internal constant MIN_SQRT_RATIO = 4295128739;
    uint160 internal constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    /// @return paid USDC the pool would take (equals usdcIn unless the swap would only fill partly).
    /// @return received tokens the pool would send.
    function quote(address pool, address usdc, uint256 usdcIn) external returns (int256 paid, int256 received) {
        bool zeroForOne = ICLPoolQ(pool).token0() == usdc;
        try ICLPoolQ(pool).swap(address(this), zeroForOne, int256(usdcIn), zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1, "")
        returns (int256, int256) {
            revert("filled");
        } catch (bytes memory reason) {
            require(reason.length == 64, "unexpected");
            (int256 a0, int256 a1) = abi.decode(reason, (int256, int256));
            (paid, received) = zeroForOne ? (a0, a1) : (a1, a0);
        }
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external pure {
        assembly {
            mstore(0, amount0Delta)
            mstore(32, amount1Delta)
            revert(0, 64)
        }
    }
}
