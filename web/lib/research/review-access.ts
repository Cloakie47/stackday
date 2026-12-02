/**
 * Who may grade and approve on the review page. The browser's session cookie can belong to a wallet
 * other than the one connected now (after a switch in the wallet), so the page trusts neither alone:
 * it acts only when the connected wallet is the signed-in one AND the reviewer endpoint answered for
 * that same wallet. The server still checks RESEARCH_REVIEWERS on every grade and approval.
 */

export type ReviewAccess =
  | { kind: "loading" }
  /** The account database is not connected, so nobody can sign in. */
  | { kind: "no-database" }
  | { kind: "connect" }
  /** A wallet is connected but not signed in. `signedInAs` is another wallet this browser is signed in with. */
  | { kind: "sign-in"; connected: string; signedInAs: string | null }
  | { kind: "signed-in"; wallet: string };

/**
 * `hydrated` is false for the browser's first render. The server always renders "loading", and the
 * header can already have the session answer by the time this page hydrates, so until then the
 * answer stays "loading" or React reports a hydration mismatch.
 */
export function reviewAccess(s: {
  address?: string | null;
  configured: boolean;
  loading: boolean;
  sessionAddress: string | null;
  hydrated?: boolean;
}): ReviewAccess {
  if (s.hydrated === false || s.loading) return { kind: "loading" };
  if (!s.configured) return { kind: "no-database" };
  if (!s.address) return { kind: "connect" };
  const connected = s.address.toLowerCase();
  const session = s.sessionAddress ? s.sessionAddress.toLowerCase() : null;
  if (session !== connected) return { kind: "sign-in", connected, signedInAs: session };
  return { kind: "signed-in", wallet: connected };
}

/**
 * Grading and approving are on only when the connected wallet is signed in and the reviewer
 * endpoint answered (200) for exactly that wallet.
 */
export function canReview(access: ReviewAccess, reviewWallet: string | null | undefined): boolean {
  return access.kind === "signed-in" && typeof reviewWallet === "string" && reviewWallet.toLowerCase() === access.wallet;
}
