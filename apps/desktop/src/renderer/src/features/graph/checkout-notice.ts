import {
  landedChangeRequest,
  type BranchRef,
  type PrSummary,
  type Worktree,
  type WorktreeState
} from "@pwrgit/shared";

/**
 * Why the primary checkout should probably go back to the default branch.
 *
 * - `gone`: its branch's upstream was deleted. Pull cannot work.
 * - `landed`: its tip is a merged change request's head, with no upstream.
 * - `aside`: it is simply on another branch. Ordinary for anyone who works in
 *   the primary checkout, so it is quiet and can be turned off.
 */
export type CheckoutNotice = {
  kind: "gone" | "landed" | "aside";
  branch: string;
  defaultBranch: string;
  /** The merged change request, when that is known to be why. */
  pr?: PrSummary;
};

/**
 * What the header says about a primary checkout that is not on the default
 * branch, or `null`.
 *
 * Primary only: a linked worktree exists to be on another branch, and the
 * default branch is usually checked out in the primary already. A detached
 * checkout is skipped because a rebase or bisect in progress looks the same.
 *
 * Every field is read from one source, as `defaultBranchDrift` does: the live
 * snapshot only when it is this worktree's, else the indexed row.
 */
export function checkoutNotice(
  state: WorktreeState | null,
  worktree: Worktree
): CheckoutNotice | null {
  if (!worktree.isPrimary) return null;
  const live = state?.worktreeId === worktree.id ? state : null;
  const { branch, defaultBranch, isDefaultBranch, missing } = live ?? worktree;
  if (missing === true || isDefaultBranch) return null;
  if (branch === "" || branch.startsWith("detached@")) return null;
  if (defaultBranch === "" || branch === defaultBranch) return null;

  const base = { branch, defaultBranch };
  // The row's change request belongs to the row's branch, not to one the
  // live snapshot has already moved to.
  const pr = worktree.branch === branch ? worktree.pr : undefined;
  const gone =
    live === null
      ? worktree.tracking === "upstream_missing"
      : live.upstreamGone === true;
  if (gone) {
    return { kind: "gone", ...base, ...(pr?.state === "merged" ? { pr } : {}) };
  }
  const landed = landedChangeRequest(
    pr,
    live?.head ?? worktree.head,
    live?.hasUpstream ?? worktree.tracking !== "unpublished"
  );
  if (landed !== null) return { kind: "landed", ...base, pr: landed };
  return { kind: "aside", ...base };
}

/**
 * The remote ref to create the default branch from, when no local one exists.
 *
 * `git switch main` creates it by itself from the only remote that has one, but
 * refuses when several do: a fork cloned with `-b feature` beside its upstream.
 * `origin` wins, as it does wherever main picks a default remote.
 */
export function defaultTrackingRef(
  branches: readonly BranchRef[],
  defaultBranch: string
): string | undefined {
  if (branches.some((b) => !b.isRemote && b.name === defaultBranch)) return undefined;
  const copies = branches.filter((b) => b.isRemote && b.remoteBranch === defaultBranch);
  const pick = copies.find((b) => b.remote === "origin") ?? copies[0];
  return pick === undefined ? undefined : `refs/remotes/${pick.name}`;
}

const asideKey = (repoId: string): string =>
  `pwrgit.hideOffDefaultNotice.${repoId}`;

/** Whether the quiet `aside` notice was turned off for this repository. The
 *  other two are never hidden: they end when the checkout moves. */
export function readAsideHidden(repoId: string): boolean {
  try {
    return window.localStorage.getItem(asideKey(repoId)) === "1";
  } catch {
    return false;
  }
}

export function hideAside(repoId: string): void {
  try {
    window.localStorage.setItem(asideKey(repoId), "1");
  } catch {
    // A blocked storage partition only costs the memory of the choice.
  }
}
