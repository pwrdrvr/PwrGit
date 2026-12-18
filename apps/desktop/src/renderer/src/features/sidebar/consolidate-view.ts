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
  const renamedRemotes = added.filter((remote) => remote.as !== remote.name);
  const create = plan.branches.filter((action) => action.kind === "create");
  const forward = plan.branches.filter((action) => action.kind === "fast_forward");
  const renamed = plan.branches.filter((action) => action.kind === "rename");
  const skipped = plan.branches.filter((action) => action.kind === "skip");
  const moving = create.length + forward.length + renamed.length;
  const branchDetail = [
    create.length === 0
      ? null
      : `${plural(create.length, "branch", "branches")} only there ${
          create.length === 1 ? "comes" : "come"
        } over as ${create.length === 1 ? "it is" : "they are"}`,
    forward.length === 0
      ? null
      : `${names(forward.map((action) => action.name))} ${
          forward.length === 1 ? "moves" : "move"
        } forward to the newer tip`,
    renamed.length === 0
      ? null
      : `${names(
          renamed.map((action) => (action.kind === "rename" ? `${action.name} → ${action.to}` : ""))
        )}: ${renamed.length === 1 ? "it differs here, so it comes" : "they differ here, so they come"} over under a new name`,
    skipped.length === 0
      ? null
      : `${plural(skipped.length, "branch", "branches")} already here`
  ].filter((part): part is string => part !== null);
  return [
    {
      key: "remotes",
      title: added.length === 0 ? "Remotes are already here" : "Add its remotes",
      detail:
        added.length === 0
          ? null
          : `${names(added.map((remote) => remote.as))}${
              renamedRemotes.length === 0
                ? ""
                : `. ${names(renamedRemotes.map((remote) => remote.name))} ${
                    renamedRemotes.length === 1 ? "is" : "are"
                  } taken here, so ${
                    renamedRemotes.length === 1 ? "it is" : "they are"
                  } named after the host`
            }. URLs are kept as written.`,
      count: plural(added.length, "remote")
    },
    {
      key: "branches",
      title: "Bring its branches",
      detail:
        branchDetail.length === 0
          ? null
          : `${branchDetail.join("; ")}.${plan.tags > 0 ? ` ${plural(plan.tags, "tag")} too.` : ""}`,
      count: plural(moving, "branch", "branches")
    },
    {
      key: "stashes",
      title: "Bring its stashes",
      detail:
        plan.stashes === 0 ? null : "In the same order. Staged changes in its worktrees are kept.",
      count: plural(plan.stashes, "stash", "stashes")
    },
    {
      key: "worktrees",
      title: "Re-home its worktrees",
      detail:
        plan.worktrees.length === 0
          ? null
          : `${names(plan.worktrees.map((worktree) => pathTail(worktree.path, 1, platform)))} ${
              plan.worktrees.length === 1 ? "stays" : "stay"
            } where ${plan.worktrees.length === 1 ? "it is" : "they are"} and now ${
              plan.worktrees.length === 1 ? "belongs" : "belong"
            } to this checkout. Open editors and terminals keep working.${
              plan.identity === undefined
                ? ""
                : ` ${plan.worktrees.length === 1 ? "It commits" : "They commit"} as ${
                    plan.identity.kept ?? "this checkout's identity"
                  } from now on.`
            }`,
      count: plural(plan.worktrees.length, "worktree")
    },
    {
      key: "trash",
      title: `Move ${pathTail(plan.outgoing.path, 2, platform)} to the Trash`,
      detail: "Put it back from the Trash to undo.",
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
    result.worktrees === 0 ? null : `${plural(result.worktrees, "worktree")} re-homed`
  ].filter((part): part is string => part !== null);
  const folder = pathTail(plan.outgoing.path, 2, platform);
  const tail = result.trashed
    ? `${folder} is in the Trash.`
    : `${folder} could not go to the Trash; remove it yourself when you are ready.`;
  const mirror =
    result.mirror === undefined ? "" : ` origin now mirrors to ${result.mirror}.`;
  return `${parts.length === 0 ? "Nothing needed to move." : `${parts.join(" · ")}.`} ${tail}${mirror}`;
}
