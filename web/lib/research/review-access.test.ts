import { test } from "node:test";
import assert from "node:assert/strict";
import { canReview, reviewAccess } from "./review-access.ts";

const A = "0x" + "a".repeat(40);
const B = "0x" + "b".repeat(40);
const mixedA = "0x" + "A".repeat(40);

test("review access: the connected wallet must be the signed-in one", () => {
  assert.deepEqual(reviewAccess({ address: A, configured: true, loading: true, sessionAddress: A }), { kind: "loading" });
  assert.deepEqual(reviewAccess({ address: A, configured: false, loading: false, sessionAddress: null }), { kind: "no-database" });
  assert.deepEqual(reviewAccess({ address: undefined, configured: true, loading: false, sessionAddress: A }), { kind: "connect" });
  assert.deepEqual(reviewAccess({ address: A, configured: true, loading: false, sessionAddress: null }), { kind: "sign-in", connected: A, signedInAs: null });
  // After switching wallets the old session cookie still names A: B is NOT signed in.
  assert.deepEqual(reviewAccess({ address: B, configured: true, loading: false, sessionAddress: A }), { kind: "sign-in", connected: B, signedInAs: A });
  // Checksummed addresses from the wallet compare lowercase.
  assert.deepEqual(reviewAccess({ address: mixedA, configured: true, loading: false, sessionAddress: A }), { kind: "signed-in", wallet: A });
});

test("review access: before hydration it is always loading, so the first render matches the server", () => {
  // The header can fetch /api/session before this page hydrates. The server rendered "loading", so the
  // first browser render must too, whatever the session already says (React hydration mismatch otherwise).
  assert.deepEqual(reviewAccess({ address: A, configured: false, loading: false, sessionAddress: null, hydrated: false }), { kind: "loading" });
  assert.deepEqual(reviewAccess({ address: A, configured: true, loading: false, sessionAddress: A, hydrated: false }), { kind: "loading" });
  assert.deepEqual(reviewAccess({ address: undefined, configured: true, loading: false, sessionAddress: null, hydrated: false }), { kind: "loading" });
  // Once hydrated, the answer is the real one.
  assert.deepEqual(reviewAccess({ address: A, configured: false, loading: false, sessionAddress: null, hydrated: true }), { kind: "no-database" });
  assert.deepEqual(reviewAccess({ address: A, configured: true, loading: false, sessionAddress: A, hydrated: true }), { kind: "signed-in", wallet: A });
});

test("grading and approving need the signed-in wallet AND the reviewer endpoint answering for it", () => {
  const signedIn = reviewAccess({ address: A, configured: true, loading: false, sessionAddress: A });
  assert.equal(canReview(signedIn, A), true);
  assert.equal(canReview(signedIn, mixedA), true);
  // The endpoint answered for another wallet (the cookie changed in between): off.
  assert.equal(canReview(signedIn, B), false);
  // Not loaded, refused (403) or failed: off.
  assert.equal(canReview(signedIn, null), false);
  assert.equal(canReview(signedIn, undefined), false);
  // Switched wallet: off even when the endpoint answered for the old reviewer wallet.
  const switched = reviewAccess({ address: B, configured: true, loading: false, sessionAddress: A });
  assert.equal(canReview(switched, A), false);
  assert.equal(canReview({ kind: "connect" }, A), false);
  assert.equal(canReview({ kind: "loading" }, A), false);
  assert.equal(canReview({ kind: "no-database" }, A), false);
});
