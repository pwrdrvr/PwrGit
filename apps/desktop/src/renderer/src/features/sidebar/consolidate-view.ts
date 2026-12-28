import type { ConsolidationPlan, ConsolidationResult } from "@pwrgit/shared";
import { pathTail } from "../../lib/platform";

export type ConsolidationStep = {
  key: "remotes" | "branches" | "stashes" | "worktrees" | "trash";
  title: string;
  detail: string | null;
  count: string;
};

const plural = (n: number, one: string, many = `${one}s`): string =>
  `${n} ${n === 1 ? one : many}`;

/** A short list of names: the first few, then how many more. */
function names(list: readonly string[], shown = 3): string {
  if (list.length <= shown) return list.join(", ");
  return `${list.slice(0, shown).join(", ")} and ${list.length - shown} more`;
}

/**
 * The plan as the numbered steps the dialog lists, in the order main runs
 * them, each with its own count. A step with nothing to do is still listed
 * with a zero, so the plan reads the same every time and a reader can see
 * what was checked.
 */
export function consolidationSteps(
  plan: ConsolidationPlan,
  platform?: string
): ConsolidationStep[] {
  const added = plan.remotes.filter((remote) => remote.kind === "add");
  const create = plan.branches.filter((action) => action.kind === "create");
  const forward = plan.branches.filter((action) => action.kind === "fast_forward");
  const renamed = plan.branches.filter((action) => action.kind === "rename");
  const skipped = plan.branches.filter((action) => action.kind === "skip");
  const moving = create.length + forward.length + renamed.length;
  const branchDetail = [
    create.length === 0 ? null : `${create.length} new`,
    forward.length === 0
      ? null
      : `fast-forwards ${names(forward.map((action) => action.name))}`,
    renamed.length === 0
      ? null
      : `${names(
          renamed.map((action) => (action.kind === "rename" ? `${action.name} → ${action.to}` : ""))
        )} (name taken)`,
    skipped.length === 0
      ? null
      : `${skipped.length} already here`
  ].filter((part): part is string => part !== null);
  return [
    {
      key: "remotes",
      title: "Add its remotes",
      detail:
        added.length === 0
          ? null
          : names(
              added.map((remote) =>
                remote.as === remote.name ? remote.name : `${remote.name} → ${remote.as} (name taken)`
              )
            ),
      count: plural(added.length, "remote")
    },
    {
      key: "branches",
      title: "Move its branches",
      detail:
        branchDetail.length === 0
          ? null
          : [...branchDetail, ...(plan.tags > 0 ? [plural(plan.tags, "tag")] : [])].join(" · "),
      count: plural(moving, "branch", "branches")
    },
    {
      key: "stashes",
      title: "Move its stashes",
      detail: null,
      count: plural(plan.stashes, "stash", "stashes")
    },
    {
      key: "worktrees",
      title: "Attach its worktrees",
      detail:
        plan.worktrees.length === 0
          ? null
          : `${names(plan.worktrees.map((worktree) => pathTail(worktree.path, 1, platform)))} ${
              plan.worktrees.length === 1 ? "stays" : "stay"
            } in place.${
              plan.identity === undefined
                ? ""
                : ` ${plan.worktrees.length === 1 ? "Its" : "Their"} commits will use ${
                    plan.identity.kept ?? "the kept checkout’s identity"
                  }.`
            }`,
      count: plural(plan.worktrees.length, "worktree")
    },
    {
      key: "trash",
      title: `Move ${pathTail(plan.outgoing.path, 2, platform)} to the Trash`,
      detail: null,
      count: "1 folder"
    }
  ];
}

/** The receipt: what moved, in one line. */
export function receiptLine(
  plan: ConsolidationPlan,
  result: ConsolidationResult,
  platform?: string
): string {
  const parts = [
    result.addedRemotes.length === 0 ? null : `Added ${names(result.addedRemotes)}`,
    result.createdBranches + result.fastForwarded + result.renamed.length === 0
      ? null
      : plural(
          result.createdBranches + result.fastForwarded + result.renamed.length,
          "branch",
          "branches"
        ),
    result.stashes === 0 ? null : plural(result.stashes, "stash", "stashes"),
    result.worktrees === 0 ? null : `${plural(result.worktrees, "worktree")} attached`
  ].filter((part): part is string => part !== null);
  const folder = pathTail(plan.outgoing.path, 2, platform);
  const tail = result.trashed
    ? `${folder} is in the Trash.`
    : `${folder} could not go to the Trash. Delete it yourself.`;
  const mirror =
    result.mirror === undefined ? "" : ` origin now mirrors to ${result.mirror}.`;
  return `${parts.length === 0 ? "Nothing needed to move." : `${parts.join(" · ")}.`} ${tail}${mirror}`;
}
