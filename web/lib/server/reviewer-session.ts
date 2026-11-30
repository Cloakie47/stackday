import { sessionWallet } from "./backend.ts";
import { isReviewer, reviewerList } from "../research/engine/reviewers.ts";

/**
 * The signed-in wallet of a request and whether it is a research reviewer (RESEARCH_REVIEWERS).
 * Every research route that serves reviewer-only data or takes a reviewer action reads it here,
 * so the one rule (signed session cookie, then the reviewer list) is tested in one place.
 */
export function reviewerSession(request: Request, list: Set<string> = reviewerList()): { wallet: string | null; reviewer: boolean } {
  const wallet = sessionWallet(request);
  return { wallet, reviewer: isReviewer(wallet, list) };
}
