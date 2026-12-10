import type { NextConfig } from "next";
import { DEFAULT_RPC_URL, securityHeaders } from "./lib/security-headers.ts";
import { NETWORK, rpcUrlsFor } from "./lib/network.ts";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  // Security headers on every page and API route (see lib/security-headers.ts).
  async headers() {
    const headers = securityHeaders({
      isDev: process.env.NODE_ENV === "development",
      rpcUrl: process.env.NEXT_PUBLIC_RPC_URL || (NETWORK.isMainnet ? NETWORK.rpcUrls[0] : DEFAULT_RPC_URL),
      // Mainnet: no Sepolia RPC, Sepolia Blockscout or Fairblock host in connect-src (docs/audits/2026-12-09-mainnet/redteam-app.md, I-3).
      testnetHosts: !NETWORK.isMainnet,
      // The selected network's RPC fallbacks and explorer API (Base Sepolia by default, lib/network.ts).
      extraConnect: [...rpcUrlsFor(NETWORK), NETWORK.explorerApi],
    });
    return [{ source: "/:path*", headers }];
  },
  // Addresses from the first version of the site keep working.
  async redirects() {
    return [
      { source: "/employee", destination: "/pay", permanent: false },
      // The full guide is a static site in public/guide (built by docs-site/build.mjs).
      { source: "/guide", destination: "/guide/index.html", permanent: false },
      // The old docs page was replaced by the guide; old links and bookmarks land there.
      { source: "/docs", destination: "/guide/index.html", permanent: false },
    ];
  },
};

export default nextConfig;
