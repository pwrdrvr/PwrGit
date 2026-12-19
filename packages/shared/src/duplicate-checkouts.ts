/**
 * Two checkouts of one project.
 *
 * Checkouts are paired by the root commit their first-parent history reaches
 * (`git rev-list --max-parents=0 --first-parent HEAD`). Remote URLs cannot do
 * it: a copy pushed to another forge has a different URL and the same history.
 * Main computes each repository's root once and stores it, so the pairing here
 * is a single pass over a list the sidebar already holds: no Git, no disk.
 */

export type RootedRepo = { id: string; rootCommit?: string | undefined };

/**
 * For each repository that shares its root with another, the ids of the others,
 * in list order. Repositories with no root yet, or a root of their own, are
 * absent.
 *
 * O(n) in the list. `previous` is the last answer: an entry whose others are
 * unchanged keeps its array, so a row reading it does not re-render because an
 * unrelated repository changed.
 */
export function duplicateCheckouts(
  repos: readonly RootedRepo[],
  previous?: ReadonlyMap<string, readonly string[]>
): Map<string, readonly string[]> {
  const byRoot = new Map<string, string[]>();
  for (const repo of repos) {
    const root = repo.rootCommit;
    if (root === undefined || root === "") continue;
    const ids = byRoot.get(root);
    if (ids === undefined) byRoot.set(root, [repo.id]);
    else ids.push(repo.id);
  }
  const out = new Map<string, readonly string[]>();
  for (const ids of byRoot.values()) {
    if (ids.length < 2) continue;
    for (const id of ids) {
      const others = ids.filter((other) => other !== id);
      const before = previous?.get(id);
      out.set(id, before !== undefined && sameIds(before, others) ? before : others);
    }
  }
  return out;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/** How two checkouts' default branches relate, read in the one that would stay. */
export type CheckoutRelation =
  /** The kept checkout's default branch already contains the other's. */
  | "contains"
  /** The other checkout's default branch contains the kept one's. */
  | "contained"
  | "identical"
  | "diverged"
  /** No shared root: not the same project. */
  | "unrelated";

/**
 * Which of two related checkouts consolidation keeps by default. The one whose
 * default branch contains the other's; for identical ones, the one with more
 * worktrees, then the smaller id. Null when they have diverged and the user
 * has to choose.
 *
 * The answer must not depend on which checkout asks: each one's project card
 * offers consolidation in one direction, and two cards that each kept
 * themselves would both say "Bring it into this checkout".
 */
export function preferredKeeper(
  relation: CheckoutRelation,
  a: { id: string; worktrees: number },
  b: { id: string; worktrees: number }
): string | null {
  switch (relation) {
    case "contains":
      return a.id;
    case "contained":
      return b.id;
    case "identical":
      if (a.worktrees !== b.worktrees) return a.worktrees > b.worktrees ? a.id : b.id;
      return a.id < b.id ? a.id : b.id;
    default:
      return null;
  }
}
