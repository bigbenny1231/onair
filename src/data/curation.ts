/**
 * Discovery curation: test accounts made while building Onair on devnet stay on chain (their pages still open by link), but are
 * left out of the lists a visitor browses (Home, Live, search, Show Coins). Add a creator handle here to hide it; remove it to list it again.
 */
export const HIDDEN_HANDLES: ReadonlySet<string> = new Set(["rt1313x"]);

/** "me-<handle>" stream and creator ids, or a bare handle. */
export function isHiddenId(id: string | undefined): boolean {
  if (!id) return false;
  return HIDDEN_HANDLES.has(id.startsWith("me-") ? id.slice(3) : id);
}
