import { Notice } from "@/components/ui";

/**
 * Disclosure shown on Base mainnet before a buy of the real Apple token (issue #114). Evidence for each sentence
 * is in docs/MAINNET-PILOT.md ("Does AAPLc restrict who can hold or move it?"), read from Base mainnet on
 * November 30, 2026. Code cannot remove these powers: they belong to the token's issuer.
 */
export function IssuerNotice() {
  return (
    <Notice tone="warn">
      <strong className="font-semibold">The Apple token (AAPLc) has issuer controls.</strong> Its issuer can, at any time and with no
      waiting period, block an address (including your vault or the lending market), pause all transfers, or take back (seize) a
      balance. If that happens, the token in your vault or locked as collateral cannot be moved until the issuer lifts it, and a pause
      during a price fall can lead to liquidation. Repaying in USDC keeps working.
    </Notice>
  );
}
