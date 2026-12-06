import type { CloneRepository } from "@pwrgit/shared";

/**
 * Which search row the Fork… dialog picks by itself, or null to leave the
 * choice to the user.
 *
 * A settled search that found something always yields a pick: the row Enter
 * would take, the highlighted one. Leaving a lone result unpicked left the
 * dialog's primary button disabled until the user worked out that the row had
 * to be clicked.
 *
 * Nothing is picked while the box and its rows disagree: a row from the
 * previous query, held while the next search runs, is not an answer to what
 * is typed now. A pasted `owner/name` draws its own row on top when the search
 * did not return it (a private repository the search cannot see, say), and
 * that row is the pick, never another repository the search happened to
 * return: preflight then reads it, or says it cannot be found.
 */
export function autoPickSource(input: {
  /** What the box holds now. */
  query: string;
  /** The rows the box draws, top first. */
  rows: readonly CloneRepository[];
  /** The row the keyboard highlighted since the last edit, else 0. Not a
   *  hovered row: the pointer may simply be resting over the list. */
  highlighted: number;
  /** The query the search rows answered (`CloneSearch.query`). */
  answered: string;
  /** A search is pending for what is typed (`CloneSearch.searching`). */
  searching: boolean;
  /** The source already chosen; the dialog never replaces a pick. */
  picked: CloneRepository | null;
}): CloneRepository | null {
  if (input.picked !== null || input.searching) return null;
  const query = input.query.trim();
  if (query === "" || input.answered.trim() !== query) return null;
  return input.rows[input.highlighted] ?? input.rows[0] ?? null;
}
