// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {ISwapAdapter, ISellAdapter, IPriceAdapter} from "./interfaces/IAdapters.sol";
import {VaultFactory} from "./VaultFactory.sol";
import {EmployeeVault} from "./EmployeeVault.sol";

/// @title LimitOrders
/// @notice Limit buys, limit sells and take profit (issue #109, design from #107).
///
/// Custody: nothing is held and nothing is pooled. USDC and assets stay in the owner's own wallet under an
/// exact approval to this contract. A fill pulls exactly the amount the order says, trades it through the
/// route fixed at deployment, and delivers the result straight into the owner's own vault: assets for a
/// limit buy, USDC for a limit sell or a take profit sale. There is no recipient parameter, and the
/// contract ends every call holding exactly what it held before.
///
/// Price protection: every order has a floor fixed when it is created, as an absolute amount (the limit
/// price minus the owner's slippage, at most 5%). It is checked on what this contract actually received
/// from the route (sells: least USDC, buys: least asset). The oracle only decides WHEN a fill may happen
/// (buy: oracle at or below the limit, sell: at or above it, take profit: the stored amounts worth the
/// target). The oracle never sets or lowers a floor, so a stale or wrong price cannot make an order fill
/// below what the owner signed.
///
/// Anyone may trigger a due order, but only exactly that order: the trigger passes an id, never an address,
/// an amount or calldata. Full fills only. Cancelled, filled and expired orders never fill. A failed
/// trigger reverts and leaves the order open. No owner, no admin, no pause, no upgrade, no fee, no rescue.
///
/// Known gap, blocks mainnet (not testnet): the floor is fixed at creation, so it can sit well below the market
/// when a limit order is triggered long after the price moved past the limit (a sell after it rose, a buy after
/// it fell). For take profit the gap is built in: when the target is reached, each part's floor is its value at
/// creation minus slippage, so with today's value as the start, together the floors sit at least the chosen
/// gain below the market. On a real pool whoever triggers could take up to that gap with a sandwich. On testnet
/// the routes are mocks that trade at the feed price, so nothing can be extracted. Proposed for mainnet (founder
/// to decide): floor = the higher of the fixed floor and the oracle value at fill minus the owner's slippage,
/// which can only raise it.
contract LimitOrders is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    enum Kind {
        None,
        LimitBuy,
        LimitSell,
        TakeProfit
    }

    /// Stored status. "Expired" is not stored: an order is expired once block.timestamp >= expiresAt.
    enum Status {
        None,
        Open,
        Reached, // take profit only: the target was reached and latched; each asset can now sell
        Filled,
        Cancelled
    }

    /// What the app shows, including derived states.
    enum State {
        None,
        Open,
        Reached,
        Filled,
        Cancelled,
        Expired
    }

    struct Order {
        address owner;
        Kind kind;
        Status status;
        uint40 expiresAt; // fills allowed while block.timestamp < expiresAt
        uint32 nonce; // owner's nonce at creation; cancelAll() moves it on and voids every older order
        address asset; // limit buy and sell; zero for take profit
        uint128 amountIn; // buy: USDC to spend; sell: asset amount to sell
        uint128 minOut; // buy: least asset received; sell: least USDC received (the owner's floor)
        uint256 limitPrice; // buy and sell: USD per whole token, 18 decimals
        uint256 startValue; // take profit: start value in USDC units
        uint256 targetValue; // take profit: start x (1 + gain), in USDC units
    }

    struct Leg {
        address asset;
        uint128 amount; // exact amount to sell
        uint128 minUsdcOut; // floor fixed at creation: value at creation minus slippage
    }

    uint40 public constant MAX_DURATION = 90 days;
    uint16 public constant MAX_SLIPPAGE_BPS = 500;
    uint256 public constant MAX_LEGS = 16;
    uint32 public constant MIN_GAIN_BPS = 100; // 1%
    uint32 public constant MAX_GAIN_BPS = 100_000; // 1000%
    uint256 public constant MAX_LIMIT_PRICE = 1e36; // keeps the floor math far from overflow
    uint256 internal constant WAD = 1e18;
    uint256 internal constant BPS = 10_000;

    IERC20 public immutable usdc;
    VaultFactory public immutable factory;
    /// @notice Route for limit buys (testnet: MockSwapAdapter). Fixed forever.
    ISwapAdapter public immutable swapAdapter;
    /// @notice Route for limit sells and take profit (testnet: MockSellDesk). Fixed forever.
    ISellAdapter public immutable sellAdapter;
    IPriceAdapter public immutable priceAdapter;
    /// @notice Oldest oracle price (seconds) a trigger may rely on. 0 switches the check off (testnet mocks).
    /// Must be set on mainnet (for example 26 hours), so a frozen weekend price cannot decide a fill.
    uint32 public immutable maxPriceAge;
    uint256 internal immutable usdcUnit;

    uint256 public nextId = 1;
    mapping(uint256 id => Order) internal orders;
    mapping(uint256 id => Leg[]) internal legs;
    /// @notice Take profit: bit i set once leg i has sold.
    mapping(uint256 id => uint256) public soldMask;
    mapping(address owner => uint32) public nonceOf;
    /// Every order id an owner created, oldest first, so the app can list them without an index server.
    mapping(address owner => uint256[]) internal idsOf;

    error ZeroAddress();
    error UnsupportedAsset(address asset);
    error BadExpiry();
    error BadSlippage();
    error BadPrice();
    error BadGain();
    error BadLegs();
    error TooSmall();
    error AlreadyReached(uint256 value, uint256 target);
    error NotOwner();
    error WrongKind();
    error NotOpen();
    error Expired();
    error NotReached(uint256 value, uint256 target);
    error PriceNotReached(uint256 price, uint256 limit);
    error StalePrice(address asset, uint256 updatedAt);
    error ReceivedTooLittle(uint256 got, uint256 floor);
    error LegAlreadySold();
    error RouteLeftover();

    event OrderPlaced(uint256 indexed id, address indexed owner, Kind kind, uint256 expiresAt);
    event LimitFilled(
        uint256 indexed id, address indexed owner, address indexed asset, Kind kind, uint256 amountIn, uint256 amountOut
    );
    event TakeProfitReached(uint256 indexed id, address indexed owner, uint256 value, uint256 target);
    event LegFilled(
        uint256 indexed id, address indexed owner, uint256 leg, address asset, uint256 amount, uint256 usdcOut
    );
    event OrderCancelled(uint256 indexed id, address indexed owner);
    event AllCancelled(address indexed owner, uint32 nonce);

    constructor(
        IERC20 usdc_,
        VaultFactory factory_,
        ISwapAdapter swapAdapter_,
        ISellAdapter sellAdapter_,
        IPriceAdapter priceAdapter_,
        uint32 maxPriceAge_
    ) {
        if (
            address(usdc_) == address(0) || address(factory_) == address(0) || address(swapAdapter_) == address(0)
                || address(sellAdapter_) == address(0) || address(priceAdapter_) == address(0)
        ) revert ZeroAddress();
        usdc = usdc_;
        factory = factory_;
        swapAdapter = swapAdapter_;
        sellAdapter = sellAdapter_;
        priceAdapter = priceAdapter_;
        maxPriceAge = maxPriceAge_;
        usdcUnit = 10 ** IERC20Metadata(address(usdc_)).decimals();
    }

    // ------------------------------------------------------------------ create

    /// @notice Buy `asset` with `usdcIn` from the caller's wallet when its price is at or below `limitPrice`
    /// (USD per whole token, 18 decimals). The asset goes into the caller's own vault. The caller must
    /// approve this contract for the USDC. Floor: at least `usdcIn / limitPrice` minus `slippageBps`.
    function placeLimitBuy(address asset, uint128 usdcIn, uint256 limitPrice, uint16 slippageBps, uint40 expiresAt)
        external
        nonReentrant
        returns (uint256 id)
    {
        _checkCommon(asset, limitPrice, slippageBps, expiresAt);
        if (usdcIn < usdcUnit) revert TooSmall();
        uint256 minOut = Math.mulDiv(
            uint256(usdcIn) * (BPS - slippageBps), _unit(asset) * WAD, limitPrice * usdcUnit * BPS, Math.Rounding.Ceil
        );
        if (minOut == 0 || minOut > type(uint128).max) revert TooSmall();
        id = _store(Kind.LimitBuy, asset, usdcIn, uint128(minOut), limitPrice, expiresAt);
    }

    /// @notice Sell `amount` of `asset` from the caller's wallet when its price is at or above `limitPrice`
    /// (USD per whole token, 18 decimals). The USDC goes into the caller's own vault. The caller must take the
    /// asset out of the vault first and approve this contract for it. Floor: `amount x limitPrice` minus
    /// `slippageBps`, in USDC.
    function placeLimitSell(address asset, uint128 amount, uint256 limitPrice, uint16 slippageBps, uint40 expiresAt)
        external
        nonReentrant
        returns (uint256 id)
    {
        _checkCommon(asset, limitPrice, slippageBps, expiresAt);
        if (amount == 0) revert TooSmall();
        uint256 unit = _unit(asset);
        if (Math.mulDiv(amount, limitPrice * usdcUnit, unit * WAD) < usdcUnit) revert TooSmall();
        uint256 minOut =
            Math.mulDiv(amount, limitPrice * usdcUnit * (BPS - slippageBps), unit * WAD * BPS, Math.Rounding.Ceil);
        if (minOut > type(uint128).max) revert BadPrice();
        id = _store(Kind.LimitSell, asset, amount, uint128(minOut), limitPrice, expiresAt);
    }

    /// @notice Sell these exact holdings once they are worth `start x (1 + gainBps)` at oracle prices.
    /// @param startValue in USDC units; 0 means today's oracle value of these amounts.
    /// @param slippageBps sets each asset's floor: its value today minus this share. A sale never goes below it.
    /// The holdings must be in the caller's wallet (not locked as collateral) and approved when they sell.
    function placeTakeProfit(
        address[] calldata assets,
        uint128[] calldata amounts,
        uint32 gainBps,
        uint256 startValue,
        uint16 slippageBps,
        uint40 expiresAt
    ) external nonReentrant returns (uint256 id) {
        uint256 n = assets.length;
        if (n == 0 || n > MAX_LEGS || n != amounts.length) revert BadLegs();
        if (gainBps < MIN_GAIN_BPS || gainBps > MAX_GAIN_BPS) revert BadGain();
        if (slippageBps > MAX_SLIPPAGE_BPS) revert BadSlippage();
        _checkExpiry(expiresAt);

        id = nextId++;
        uint256 total;
        for (uint256 i; i < n; ++i) {
            address asset = assets[i];
            _checkAsset(asset);
            for (uint256 j; j < i; ++j) {
                if (assets[j] == asset) revert BadLegs();
            }
            if (amounts[i] == 0) revert BadLegs();
            uint256 value = _valueOf(asset, amounts[i]);
            uint256 floor = Math.mulDiv(value, BPS - slippageBps, BPS, Math.Rounding.Ceil);
            if (floor == 0 || floor > type(uint128).max) revert TooSmall();
            total += value;
            legs[id].push(Leg(asset, amounts[i], uint128(floor)));
        }
        if (total < usdcUnit) revert TooSmall();
        uint256 start = startValue == 0 ? total : startValue;
        uint256 target = Math.mulDiv(start, BPS + gainBps, BPS, Math.Rounding.Ceil);
        if (target <= total) revert AlreadyReached(total, target);

        Order storage o = orders[id];
        o.owner = msg.sender;
        o.kind = Kind.TakeProfit;
        o.status = Status.Open;
        o.expiresAt = expiresAt;
        o.nonce = nonceOf[msg.sender];
        o.startValue = start;
        o.targetValue = target;
        idsOf[msg.sender].push(id);
        emit OrderPlaced(id, msg.sender, Kind.TakeProfit, expiresAt);
    }

    // ------------------------------------------------------------------ cancel (moves no tokens)

    function cancel(uint256 id) external nonReentrant {
        Order storage o = orders[id];
        if (o.owner != msg.sender) revert NotOwner();
        if (o.status != Status.Open && o.status != Status.Reached) revert NotOpen();
        o.status = Status.Cancelled;
        emit OrderCancelled(id, msg.sender);
    }

    /// @notice Voids every order the caller has created so far, in one transaction.
    function cancelAll() external nonReentrant {
        uint32 n = ++nonceOf[msg.sender];
        emit AllCancelled(msg.sender, n);
    }

    // ------------------------------------------------------------------ fill (anyone)

    /// @notice Fill a limit buy or limit sell. Anyone may call. Reverts, leaving the order open, if the oracle
    /// price has not reached the limit, the price is too old, the owner's wallet or approval is short, or the
    /// route pays less than the owner's floor.
    function fill(uint256 id) external nonReentrant returns (uint256 amountOut) {
        Order storage o = orders[id];
        Kind kind = o.kind;
        if (kind != Kind.LimitBuy && kind != Kind.LimitSell) revert WrongKind();
        _checkLive(o);
        if (o.status != Status.Open) revert NotOpen();

        address owner = o.owner;
        address asset = o.asset;
        uint256 amountIn = o.amountIn;
        uint256 minOut = o.minOut;
        uint256 price = _priceWad(asset);
        if (kind == Kind.LimitBuy ? price > o.limitPrice : price < o.limitPrice) {
            revert PriceNotReached(price, o.limitPrice);
        }

        o.status = Status.Filled; // before any external token call
        address vault = factory.createVault(owner);
        if (kind == Kind.LimitBuy) {
            amountOut = _trade(owner, usdc, IERC20(asset), amountIn, minOut, true);
            IERC20(asset).forceApprove(vault, amountOut);
            EmployeeVault(vault).depositStock(asset, amountOut);
        } else {
            amountOut = _trade(owner, IERC20(asset), usdc, amountIn, minOut, false);
            usdc.safeTransfer(vault, amountOut);
        }
        emit LimitFilled(id, owner, asset, kind, amountIn, amountOut);
    }

    /// @notice Latch a take profit once the stored amounts are worth the target at oracle prices. Anyone may
    /// call. Moves no tokens. After this each asset can be sold on its own with fillLeg, even if prices fall.
    function latch(uint256 id) external nonReentrant {
        _latch(id);
    }

    /// @notice Sell one asset of a take profit into USDC in the owner's vault. Anyone may call. Latches first
    /// if the target is reached and the order is not latched yet. Reverts (the leg stays open, the others are
    /// unaffected) if the asset or its approval is no longer in the wallet, or the route pays less than the
    /// floor fixed at creation.
    function fillLeg(uint256 id, uint256 legIndex) external nonReentrant returns (uint256 usdcOut) {
        Order storage o = orders[id];
        if (o.kind != Kind.TakeProfit) revert WrongKind();
        if (o.status == Status.Open) _latch(id);
        else _checkLive(o);
        if (o.status != Status.Reached) revert NotOpen();
        Leg[] storage ls = legs[id];
        if (legIndex >= ls.length) revert BadLegs();
        uint256 bit = 1 << legIndex;
        uint256 mask = soldMask[id];
        if (mask & bit != 0) revert LegAlreadySold();

        mask |= bit;
        soldMask[id] = mask; // before any external token call
        if (mask == (1 << ls.length) - 1) o.status = Status.Filled;

        Leg memory leg = ls[legIndex];
        address owner = o.owner;
        address vault = factory.createVault(owner);
        usdcOut = _trade(owner, IERC20(leg.asset), usdc, leg.amount, leg.minUsdcOut, false);
        usdc.safeTransfer(vault, usdcOut);
        emit LegFilled(id, owner, legIndex, leg.asset, leg.amount, usdcOut);
    }

    // ------------------------------------------------------------------ views

    function getOrder(uint256 id) external view returns (Order memory) {
        return orders[id];
    }

    /// @notice Every order id `owner` created, oldest first (including filled, cancelled and expired ones).
    function ordersOf(address owner) external view returns (uint256[] memory) {
        return idsOf[owner];
    }

    function legsOf(uint256 id) external view returns (Leg[] memory) {
        return legs[id];
    }

    function stateOf(uint256 id) public view returns (State) {
        Order storage o = orders[id];
        Status s = o.status;
        if (s == Status.None) return State.None;
        if (s == Status.Filled) return State.Filled;
        if (s == Status.Cancelled || o.nonce != nonceOf[o.owner]) return State.Cancelled;
        if (block.timestamp >= o.expiresAt) return State.Expired;
        return s == Status.Reached ? State.Reached : State.Open;
    }

    /// @notice Take profit: today's oracle value of all the stored amounts, in USDC units.
    function takeProfitValue(uint256 id) public view returns (uint256 total) {
        Leg[] storage ls = legs[id];
        for (uint256 i; i < ls.length; ++i) {
            total += _valueOf(ls[i].asset, ls[i].amount);
        }
    }

    /// @notice USD price of one whole `asset`, 18 decimals, after the price age check.
    function priceOf(address asset) external view returns (uint256) {
        return _priceWad(asset);
    }

    // ------------------------------------------------------------------ internal

    function _latch(uint256 id) internal {
        Order storage o = orders[id];
        if (o.kind != Kind.TakeProfit) revert WrongKind();
        _checkLive(o);
        if (o.status != Status.Open) revert NotOpen();
        uint256 value = takeProfitValue(id);
        if (value < o.targetValue) revert NotReached(value, o.targetValue);
        o.status = Status.Reached;
        emit TakeProfitReached(id, o.owner, value, o.targetValue);
    }

    /// @dev Pulls exactly `amountIn` of `tokenIn` from the owner, trades it through the fixed route, and
    /// returns what this contract actually received of `tokenOut`. Reverts below `minOut` or if the route
    /// left any of `tokenIn` behind, so this contract ends holding exactly what it held before.
    function _trade(address owner, IERC20 tokenIn, IERC20 tokenOut, uint256 amountIn, uint256 minOut, bool isBuy)
        internal
        returns (uint256 got)
    {
        uint256 inBefore = tokenIn.balanceOf(address(this));
        uint256 outBefore = tokenOut.balanceOf(address(this));
        tokenIn.safeTransferFrom(owner, address(this), amountIn);
        if (isBuy) {
            tokenIn.forceApprove(address(swapAdapter), amountIn);
            swapAdapter.swapExactUsdcForStock(address(tokenOut), amountIn, minOut, address(this));
            tokenIn.forceApprove(address(swapAdapter), 0);
        } else {
            tokenIn.forceApprove(address(sellAdapter), amountIn);
            sellAdapter.swapExactStockForUsdc(address(tokenIn), amountIn, minOut, address(this));
            tokenIn.forceApprove(address(sellAdapter), 0);
        }
        if (tokenIn.balanceOf(address(this)) != inBefore) revert RouteLeftover();
        got = tokenOut.balanceOf(address(this)) - outBefore;
        if (got < minOut) revert ReceivedTooLittle(got, minOut);
    }

    function _store(Kind kind, address asset, uint128 amountIn, uint128 minOut, uint256 limitPrice, uint40 expiresAt)
        internal
        returns (uint256 id)
    {
        id = nextId++;
        Order storage o = orders[id];
        o.owner = msg.sender;
        o.kind = kind;
        o.status = Status.Open;
        o.expiresAt = expiresAt;
        o.nonce = nonceOf[msg.sender];
        o.asset = asset;
        o.amountIn = amountIn;
        o.minOut = minOut;
        o.limitPrice = limitPrice;
        idsOf[msg.sender].push(id);
        emit OrderPlaced(id, msg.sender, kind, expiresAt);
    }

    function _checkLive(Order storage o) internal view {
        if (o.status == Status.Cancelled || o.nonce != nonceOf[o.owner]) revert NotOpen();
        if (block.timestamp >= o.expiresAt) revert Expired();
    }

    function _checkCommon(address asset, uint256 limitPrice, uint16 slippageBps, uint40 expiresAt) internal view {
        _checkAsset(asset);
        if (limitPrice == 0 || limitPrice > MAX_LIMIT_PRICE) revert BadPrice();
        if (slippageBps > MAX_SLIPPAGE_BPS) revert BadSlippage();
        _checkExpiry(expiresAt);
    }

    function _checkAsset(address asset) internal view {
        if (asset == address(usdc) || !factory.isSupported(asset)) revert UnsupportedAsset(asset);
    }

    function _checkExpiry(uint40 expiresAt) internal view {
        if (expiresAt <= block.timestamp || expiresAt > block.timestamp + MAX_DURATION) revert BadExpiry();
    }

    function _unit(address asset) internal view returns (uint256) {
        return 10 ** IERC20Metadata(asset).decimals();
    }

    /// @dev USDC value (rounded down) of `amount` of `asset` at the oracle price.
    function _valueOf(address asset, uint256 amount) internal view returns (uint256) {
        return Math.mulDiv(amount, _priceWad(asset) * usdcUnit, _unit(asset) * WAD);
    }

    function _priceWad(address asset) internal view returns (uint256) {
        (uint256 price, uint8 decimals, uint256 updatedAt) = priceAdapter.getPrice(asset);
        if (price == 0) revert BadPrice();
        if (maxPriceAge != 0 && (updatedAt > block.timestamp || block.timestamp - updatedAt > maxPriceAge)) {
            revert StalePrice(asset, updatedAt);
        }
        uint256 wad = decimals <= 18 ? price * 10 ** (18 - decimals) : price / 10 ** (decimals - 18);
        if (wad == 0) revert BadPrice(); // a feed with more than 18 decimals can round to zero
        return wad;
    }
}
