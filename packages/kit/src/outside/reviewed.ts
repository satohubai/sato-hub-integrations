// The outside actions a person at Sato Hub has reviewed. This list, in this
// package, is the only thing that says so: no field of a descriptor, no option
// and no setting adds to it.
//
// Being on it does not make an entry callable. No version of this kit runs
// outside code; see docs/outside-actions.md for what has to be shown first.

export type ReviewedEntry = {
  id: string;
  version: string;
  /** outsideDigest() of the descriptor that was reviewed: it covers the pinned source and every pinned dependency. */
  digest: string;
};

export const REVIEWED_OUTSIDE: readonly ReviewedEntry[] = Object.freeze([]);

/** True only for the exact id, version and digest of an entry. */
export function isReviewed(e: ReviewedEntry, list: readonly ReviewedEntry[] = REVIEWED_OUTSIDE): boolean {
  return list.some((r) => r.id === e.id && r.version === e.version && r.digest === e.digest);
}
