/**
 * Base Builder Code attribution (ERC-8021).
 *
 * A Builder Code (for example `bc_b7k3p9da`) is the app's ID from Base Dashboard (base.dev,
 * Settings > Project Settings > Builder Code). When NEXT_PUBLIC_BASE_BUILDER_CODE is set, every
 * transaction sent through lib/useTx.ts (and the trigger bot, app/api/keeper) carries a short
 * suffix at the end of its calldata that credits the transaction to Stackday. Contracts ignore the
 * extra bytes, so nothing about the call changes.
 *
 * When the variable is unset or not a valid code, BUILDER_SUFFIX is undefined and the app sends
 * exactly what it sent before.
 *
 * Layout (ERC-8021, schema 0), read from the end of the calldata backwards:
 *   codes (ASCII, joined by ",") | codesLength (1 byte) | schemaId 0x00 (1 byte) | 16-byte marker
 * Same output as `Attribution.toDataSuffix({ codes: [code] })` from `ox/erc8021` (checked in
 * builderCode.test.ts against the ERC and Base examples), written out here so no new package is needed.
 */

/** The ERC-8021 marker, the last 16 bytes of every attributed calldata. */
export const ERC8021_MARKER = "80218021802180218021802180218021";

/**
 * The calldata suffix for a Builder Code, or undefined when there is no usable code (unset, empty,
 * a comma, a character outside printable ASCII, or longer than 255 bytes in total).
 */
export function builderSuffix(raw: string | undefined | null): `0x${string}` | undefined {
  const code = (raw ?? "").trim();
  if (!code || code.length > 255) return undefined;
  // Printable ASCII only (one byte per character), and no comma: the comma separates codes.
  if (!/^[\x21-\x7e]+$/.test(code) || code.includes(",")) return undefined;
  let hex = "";
  for (let i = 0; i < code.length; i++) hex += code.charCodeAt(i).toString(16).padStart(2, "0");
  const length = code.length.toString(16).padStart(2, "0");
  return `0x${hex}${length}00${ERC8021_MARKER}`;
}

/**
 * The code read from NEXT_PUBLIC_BASE_BUILDER_CODE. Written as a literal `process.env.NAME` so
 * Next.js puts the value into the browser bundle at build time.
 */
export const BUILDER_CODE: string | undefined = process.env.NEXT_PUBLIC_BASE_BUILDER_CODE?.trim() || undefined;

/** The suffix every app transaction carries, or undefined (then nothing is added). */
export const BUILDER_SUFFIX = builderSuffix(BUILDER_CODE);

/**
 * `{ dataSuffix }` for a viem/wagmi write, simulate or gas estimate, or `{}` when there is no code,
 * so the unset case passes no new key at all.
 */
export function withSuffix(suffix: `0x${string}` | undefined = BUILDER_SUFFIX): { dataSuffix?: `0x${string}` } {
  return suffix ? { dataSuffix: suffix } : {};
}

/**
 * EIP-5792 capability for one-signature batches (`wallet_sendCalls`), or `{}` when there is no code.
 * Smart wallets add the suffix to the user operation's calldata, where ERC-8021 says it belongs.
 * `optional: true` lets a wallet that does not know the capability send the batch anyway, unattributed,
 * instead of refusing it.
 */
export function suffixCapability(
  suffix: `0x${string}` | undefined = BUILDER_SUFFIX,
): { capabilities?: { dataSuffix: { value: `0x${string}`; optional: true } } } {
  return suffix ? { capabilities: { dataSuffix: { value: suffix, optional: true } } } : {};
}

/** True when calldata ends with the given suffix (case-insensitive). */
export function endsWithSuffix(data: string, suffix: `0x${string}`): boolean {
  return data.toLowerCase().endsWith(suffix.slice(2).toLowerCase());
}
