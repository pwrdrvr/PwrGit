import type { CheckoutRelation } from "./duplicate-checkouts";

/**
 * Consolidating two checkouts of one project into one.
 *
 * Everything in the checkout that goes (its remotes, branches, tags, stashes,
 * and linked worktrees) moves into the checkout that stays. Then the folder
 * that goes is moved to the Trash. Worktree folders never move: only their
 * Git records do, so an editor or terminal open in one keeps working.
 */

/** What happens to one of the outgoing checkout's local branches. */
export type ConsolidationBranchAction =
  /** The kept checkout has no branch by that name. */
  | { kind: "create"; name: string; sha: string }
  /** Nothing to bring: the kept branch already is, or contains, this tip. */
  | { kind: "skip"; name: string; sha: string; reason: "identical" | "contained" }
  /** The kept branch is behind this one and nothing has it checked out. */
  | { kind: "fast_forward"; name: string; sha: string; from: string }
  /** Kept as a new branch, because the name is taken by a different line of
   *  work or by a worktree that has it checked out. */
  | { kind: "rename"; name: string; to: string; sha: string };

/** How one outgoing branch's tip relates to the kept branch of the same name. */
export type BranchKinship =
  | "identical"
  /** The kept branch contains the outgoing tip. */
  | "outgoing_in_kept"
  /** The outgoing tip contains the kept branch. */
  | "kept_in_outgoing"
  | "diverged";

/**
 * The branch rules, pure so they can be held by a property test.
 *
 * - A tip a moving worktree has checked out must end up under a name whose tip
 *   is exactly that commit, and that no kept worktree has checked out: Git lets
 *   one branch be checked out in one worktree, and a worktree whose branch
 *   moved under it would show its own work as reverted.
 * - A kept branch moves only forward, and never while a kept worktree has it
 *   checked out.
 * - Nothing is lost: every outgoing tip is a branch tip afterwards, or already
 *   inside the kept branch of the same name.
 */
export function planBranchActions(input: {
  outgoing: ReadonlyArray<{ name: string; sha: string }>;
  kept: ReadonlyMap<string, string>;
  kinship: (name: string) => BranchKinship;
  /** Branches a kept worktree has checked out. */
  checkedOutInKept: ReadonlySet<string>;
  /** Branches a worktree that is moving over has checked out. */
  heldByMoving: ReadonlySet<string>;
  /** Short word for where the branch came from: `gitlab`, or a folder name. */
  label: string;
}): ConsolidationBranchAction[] {
  const taken = new Set<string>(input.kept.keys());
  for (const branch of input.outgoing) taken.add(branch.name);
  const actions: ConsolidationBranchAction[] = [];
  const rename = (name: string, sha: string): ConsolidationBranchAction => {
    const base = `${name}-from-${input.label}`;
    let to = base;
    for (let n = 2; taken.has(to); n += 1) to = `${base}-${n}`;
    taken.add(to);
    return { kind: "rename", name, to, sha };
  };
  for (const { name, sha } of input.outgoing) {
    const keptSha = input.kept.get(name);
    if (keptSha === undefined) {
      actions.push({ kind: "create", name, sha });
      continue;
    }
    const held = input.heldByMoving.has(name);
    const busy = input.checkedOutInKept.has(name);
    const kin = keptSha === sha ? "identical" : input.kinship(name);
    if (kin === "identical") {
      actions.push(held && busy ? rename(name, sha) : { kind: "skip", name, sha, reason: "identical" });
    } else if (kin === "outgoing_in_kept") {
      actions.push(held ? rename(name, sha) : { kind: "skip", name, sha, reason: "contained" });
    } else if (kin === "kept_in_outgoing" && !busy) {
      actions.push({ kind: "fast_forward", name, sha, from: keptSha });
    } else {
      actions.push(rename(name, sha));
    }
  }
  return actions;
}

/** The branch name a moving worktree's checkout ends up on. */
export function finalBranchName(actions: readonly ConsolidationBranchAction[], name: string): string {
  const action = actions.find((entry) => entry.name === name);
  return action?.kind === "rename" ? action.to : name;
}

/** A remote of the outgoing checkout, and the name it has once moved. */
export type ConsolidationRemote = {
  name: string;
  /** Its name in the kept checkout. */
  as: string;
  fetchUrl: string;
  pushUrls?: string[];
  /** `exists`: the kept checkout already has a remote for that URL. */
  kind: "add" | "exists";
};

/** A linked worktree of the outgoing checkout that moves over. */
export type ConsolidationWorktree = {
  path: string;
  /** Its folder name under `.git/worktrees`. */
  id: string;
  branch: string | null;
  head: string;
  /** Set when its branch is renamed on the way. */
  renamedTo?: string;
};

export type ConsolidationBlockerCode =
  | "detached_primary"
  | "dirty_checkout"
  | "operation_in_progress"
  | "unmerged_index"
  | "submodules"
  | "shallow"
  | "nested_worktree"
  | "nested_checkout"
  | "unrelated"
  | "bare";

export type ConsolidationBlocker = {
  code: ConsolidationBlockerCode;
  message: string;
  path?: string;
};

export type ConsolidationPlan = {
  /** Names this exact plan; `repo:consolidate` refuses one that went stale. */
  token: string;
  kept: { repoId: string; name: string; path: string; worktrees: number };
  outgoing: { repoId: string; name: string; path: string; worktrees: number };
  relation: CheckoutRelation;
  /** Commits on the kept default branch that the outgoing one lacks, and the
   *  reverse; null when one side could not be read. */
  counts: { keptAhead: number; outgoingAhead: number } | null;
  remotes: ConsolidationRemote[];
  branches: ConsolidationBranchAction[];
  tags: number;
  stashes: number;
  worktrees: ConsolidationWorktree[];
  lfsObjects: number;
  /** Local `user.email` on each side when they differ. The kept checkout's
   *  applies to the moved worktrees from now on. */
  identity?: { kept: string | null; outgoing: string | null };
  /** The added remote that the outgoing `origin` became: offered as a mirror. */
  mirrorCandidate?: string;
  blockers: ConsolidationBlocker[];
};

export type ConsolidationResult = {
  keptRepoId: string;
  addedRemotes: string[];
  createdBranches: number;
  fastForwarded: number;
  renamed: Array<{ from: string; to: string }>;
  stashes: number;
  worktrees: number;
  trashed: boolean;
  mirror?: string;
};
