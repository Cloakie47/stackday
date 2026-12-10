import { createConfig, fallback, http } from "wagmi";
import { injected, mock } from "wagmi/connectors";
import { CHAIN, rpcUrlsFor } from "./network";

/** RPC addresses for the network chosen in lib/network.ts, tried in order (or NEXT_PUBLIC_RPC_URL alone). */
const rpcUrls = rpcUrlsFor();

/**
 * LOCAL TESTING ONLY. When NEXT_PUBLIC_DEV_ACCOUNT is set, a pretend wallet for that address is
 * offered. It only works against a local simulated chain (anvil with auto-impersonate), never
 * against the real network, because it has no key and cannot sign anything.
 */
const devAccount = process.env.NEXT_PUBLIC_DEV_ACCOUNT as `0x${string}` | undefined;

// The pretend wallet sends through the chain's default address, so point that at the local chain too.
const chain = devAccount ? { ...CHAIN, rpcUrls: { default: { http: [rpcUrls[0]] } } } : CHAIN;

export const config = createConfig({
  chains: [chain],
  connectors: devAccount ? [mock({ accounts: [devAccount] }), injected()] : [injected()],
  transports: { [CHAIN.id]: fallback(rpcUrls.map((u) => http(u))) },
  ssr: true,
});

declare module "wagmi" {
  interface Register {
    config: typeof config;
  }
}
