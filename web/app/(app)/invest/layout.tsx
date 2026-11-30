import type { ReactNode } from "react";
import { NetworkGate } from "@/components/network-gate";

/** Not part of the Base mainnet pilot: 404 there (lib/network.ts). Unchanged on Base Sepolia. */
export default function Layout({ children }: { children: ReactNode }) {
  return <NetworkGate route="/invest">{children}</NetworkGate>;
}
