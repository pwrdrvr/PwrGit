import type { CloneRepository } from "@pwrgit/shared";

/**
 * Which source row the Clone dialog picks by itself, or null to leave the
 * choice to the user.
 *
 * A settled search or exact-name / local-path check that produced a row always
 * yields a pick — the keyboard-arrowed row if still listed, otherwise the top
 * row — so pasting a URL or landing on a result never leaves "Clone repository"
 * disabled until the user clicks the row.
 *
 * Nothing is picked while any lookup for the current input or scope is still in
 * flight: rows held from an earlier query or scope are not an answer to what is
 * in the box now. Hover never steers the automatic pick; only arrow keys do.
 * An existing pick is never replaced here.
 */
export function autoPickCloneSource(input: {
  /** What the box holds now. */
  query: string;
  /** The rows the box draws, top first. */
  rows: readonly CloneRepository[];
  /** Row key steered by ArrowUp / ArrowDown since the last edit, or null.
   *  Hover never sets this: a resting pointer must not pick the repository. */
  arrowedKey: string | null;
  /** Row identity used by `arrowedKey`. */
  keyOf: (row: CloneRepository) => string;
  /** Whether a forge search is expected for the current input and scope. */
  searchEnabled: boolean;
  /** Whether that search has answered the current input and scope. */
  searchSettled: boolean;
  /** Whether an exact-name or local-path check is expected for the current input. */
  checkEnabled: boolean;
  /** Whether that check has answered the current input. */
  checkSettled: boolean;
  /** The repository already chosen by the user; never replaces a manual pick.
   *  Pass null while the pick is automatic so arrow stepping keeps the pick
   *  aligned with `arrowedKey` without racing React effects. */
  picked: CloneRepository | null;
}): CloneRepository | null {
  if (input.picked !== null) return null;
  if (input.query.trim() === "") return null;
  if (!input.searchEnabled && !input.checkEnabled) return null;
  if (input.searchEnabled && !input.searchSettled) return null;
  if (input.checkEnabled && !input.checkSettled) return null;
  if (input.arrowedKey !== null) {
    const steered = input.rows.find((row) => input.keyOf(row) === input.arrowedKey);
    if (steered !== undefined) return steered;
  }
  return input.rows[0] ?? null;
}
