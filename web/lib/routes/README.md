# Aggregator routes (one-time buys and sells on Base mainnet)

A buy works like Jumper: the person enters a USDC amount, sees routes from several aggregators, picks one and signs
in their own wallet. The aggregator sends the stock straight into the person's own Stackday vault. Stackday holds
no funds and takes no fee on this path. No contract is involved.

- `core.ts`: pure rules (parsers, router allowlist, `validateBuiltTx`, `checkSimulation`, ranking). Tests: `core.test.ts`.
- `service.ts`: list and build with injected deps (caches, rate limits, LI.FI budget, deadlines). Tests: `service.test.ts`.
- `live.ts`: real fetch and RPC. `simulate.ts`: the eth_simulateV1 check in the browser.
- API: `GET /api/routes?asset=AAPLc&amount=100000000`, `POST /api/routes/build`. UI: `components/route-picker.tsx`.

## Sells

The same path reversed (`side=sell`): the amount is in the asset's own units, the route spends the asset and pays USDC
to the person's own wallet. In one signing flow the browser moves the asset out of the vault (only what the wallet does
not already hold, and only unlocked holdings), approves exactly that amount to the router and swaps. The oracle rule
prices what is sold (`checkSellOracleFloor`), and `checkSellSimulation` requires the wallet's USDC to rise by at least
the minimum, nothing but the asset to leave the wallet, and the vault to pay only the wallet. No Stackday fee. Checked
live on December 11, 2026 with all three providers (tests: `sell.test.ts`).

## Sources

Keyless: LI.FI (its tools, for example 1inch, OKX, KyberSwap, Velora, Bitget), KyberSwap direct, Velora (ParaSwap)
direct. Odos was left out: its public API answered 530 without a key in December 2026.

## Optional server env

- `LIFI_API_KEY`: raises LI.FI's limits (sent as `x-lifi-api-key`). Without it LI.FI is used within a budget of
  30 list calls and 36 build calls per 2 hours per server instance. Never required.

Keyed 1inch, OKX and 0x adapters are not built: they could not be tested without keys, and LI.FI already carries
1inch and OKX routes. Adding one means adding its router to `ROUTERS` after checking it on-chain and in its docs.

## Router allowlist

See `ROUTERS` in `core.ts`: every address was checked with `cast codesize` on Base and found in the provider's own
published list. Any other `to` or spender, any ETH value or another chain is refused, on the server and again in
the browser.
