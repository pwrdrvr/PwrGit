import { useEffect, useState } from "react";
import {
  changeRequestMatch,
  worktreeLandedChangeRequest,
  type Repo,
  type Worktree
} from "@pwrgit/shared";
import { shortWhen } from "../graph/graph-view";
import { dispatch } from "../../lib/pwrgit";
import { showErrorToast } from "../../lib/toast";
import {
  hoverTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";
import { WorktreeGlyph } from "../../lib/WorktreeGlyph";
import { CopyTarget } from "../shell/CopyTarget";
import { worktreeMenuItems } from "../shell/worktree-menu-items";
import { openResetToRemote } from "../graph/reset-to-remote";
import { openSparseCheckout } from "../graph/sparse-checkout";
import { PrChip } from "./PrChip";
import { RefRowActions, RefRowMenu } from "./RefRowMenu";
import { isFinishedWorktree, lastSegment, orderWorktrees } from "./repo-view";
import { ShowWorktreeButton } from "./WorktreeHolderChip";
import { PinIcon } from "./WorktreeRow";

/** The Worktrees tab's filter. The sidebar's Finished row opens it on
 *  `finished`, its View all on `all`. */
export type WorktreeStatusFilter = "inFlight" | "finished" | "all";

export const WORKTREE_STATUS_FILTERS: {
  value: WorktreeStatusFilter;
  label: string;
}[] = [
  { value: "inFlight", label: "In flight" },
  { value: "finished", label: "Finished" },
  { value: "all", label: "All" }
];

/** Every linked worktree, in the sidebar's Recent order — the primary
 *  checkout is the repository itself, not one of them. */
export function browserWorktrees(repo: Repo): Worktree[] {
  return orderWorktrees(
    repo.worktrees.filter((worktree) => !worktree.isPrimary),
    "recent"
  );
}

export function worktreeStatusCounts(
  worktrees: readonly Worktree[],
  now: number
): Record<WorktreeStatusFilter, number> {
  const finished = worktrees.filter((worktree) =>
    isFinishedWorktree(worktree, now)
  ).length;
  return {
    inFlight: worktrees.length - finished,
    finished,
    all: worktrees.length
  };
}

/** What a row's filter matches: branch and folder — not the whole path,
 *  whose shared parent directories would match every row — and its change
 *  request through the same `changeRequestMatch` every refs tab uses. */
export function filterWorktrees(
  worktrees: readonly Worktree[],
  status: WorktreeStatusFilter,
  query: string,
  now: number
): Worktree[] {
  const q = query.trim().toLowerCase();
  return worktrees.filter((worktree) => {
    if (status !== "all") {
      const finished = isFinishedWorktree(worktree, now);
      if (finished !== (status === "finished")) return false;
    }
    if (q === "") return true;
    if (
      `${worktree.branch} ${lastSegment(worktree.path)}`
        .toLowerCase()
        .includes(q)
    ) {
      return true;
    }
    return worktree.pr !== undefined && changeRequestMatch(worktree.pr, q) !== null;
  });
}

/** The Status cell: the one word that decides which bucket a row is in, or
 *  the counts that keep it in flight. */
export function worktreeStatusText(
  worktree: Worktree,
  now: number
): { label: string; tone: string } {
  if (worktree.missing === true) return { label: "Missing", tone: "missing" };
  if (isFinishedWorktree(worktree, now)) {
    return { label: "Finished", tone: "finished" };
  }
  // A landed branch's ↑N counts commits a merged change request carried, not
  // unpushed work: the sidebar row and the header drop it the same way.
  const landed = worktreeLandedChangeRequest(worktree) !== null;
  const counts = [
    worktree.dirty > 0 ? `●${worktree.dirty}` : "",
    worktree.ahead > 0 && !landed ? `↑${worktree.ahead}` : "",
    worktree.behind > 0 ? `↓${worktree.behind}` : ""
  ].filter(Boolean);
  if (counts.length > 0) {
    return {
      label: counts.join(" "),
      tone: worktree.dirty > 0 ? "dirty" : "ahead"
    };
  }
  if (worktree.tracking === "unpublished") {
    return { label: "No upstream", tone: "unpublished" };
  }
  return { label: "In flight", tone: "in-flight" };
}

/** What an empty filtered tab says. */
const EMPTY_STATUS: Record<WorktreeStatusFilter, string> = {
  inFlight: "No worktrees are in flight.",
  finished: "No worktrees are finished.",
  all: "This repository has no linked worktrees."
};

/**
 * The refs browser's Worktrees tab: every linked worktree, the cap's two
 * buckets as filters, and the Finished view's one verb (design/Worktree List
 * Cap - UX Review.dc.html, 2d).
 *
 * Rows use the browser's own grid rather than the sidebar row, so the
 * browser's row keys (↑/↓, Space pins, Enter runs Show worktree) work here as
 * on every other tab.
 */
export function RepoWorktreeTable({
  worktrees,
  status,
  query,
  now,
  onRevealWorktree,
  onPruneWorktrees,
  onRemoveWorktree,
  forkLabel,
  onFork,
  onClose
}: {
  /** Already filtered — the tab's count and its rows read one list. */
  worktrees: Worktree[];
  status: WorktreeStatusFilter;
  query: string;
  now: number;
  onRevealWorktree: (worktreeId: string) => void;
  /** Absent, the Finished view still explains itself but offers no verb. */
  onPruneWorktrees?: (() => void) | undefined;
  /** The sidebar row's Remove worktree, confirm and all. */
  onRemoveWorktree?: ((worktreeId: string) => void) | undefined;
  /** Fork the repository, as the sidebar row's menu offers it. */
  forkLabel?: string | undefined;
  onFork?: (() => void) | undefined;
  onClose: () => void;
}) {
  const tip = useViewportTooltip();
  // Optimistic, like the Branches tab's star: the row repaints at once and
  // settles when the tree's own update arrives.
  const [pinOverride, setPinOverride] = useState<Record<string, boolean>>({});
  const isPinned = (worktree: Worktree): boolean =>
    pinOverride[worktree.id] ?? worktree.pinned;
  // An override is done once the tree agrees with it. Kept past that, it
  // would hide a pin changed elsewhere while the browser is open.
  useEffect(() => {
    setPinOverride((current) => {
      const settled = worktrees.filter(
        (worktree) => current[worktree.id] === worktree.pinned
      );
      if (settled.length === 0) return current;
      const next = { ...current };
      for (const worktree of settled) delete next[worktree.id];
      return next;
    });
  }, [worktrees]);
  const togglePin = async (worktree: Worktree): Promise<void> => {
    const pinned = !isPinned(worktree);
    setPinOverride((current) => ({ ...current, [worktree.id]: pinned }));
    const result = await dispatch("worktree:setPin", {
      worktreeId: worktree.id,
      pinned
    });
    if (!result.ok) {
      showErrorToast({
        title: `Couldn't ${pinned ? "pin" : "unpin"} ${worktree.branch}`,
        message: result.error.message,
        subject: { repoId: worktree.repoId }
      });
      setPinOverride((current) => {
        const { [worktree.id]: _failed, ...rest } = current;
        return rest;
      });
    }
  };
  const reveal = (worktree: Worktree): void => {
    onRevealWorktree(worktree.id);
    onClose();
  };

  return (
    <div className="refs-table refs-worktree-table">
      <div className="refs-table__header">
        <span>Worktree</span>
        <span>Folder</span>
        <span>Status</span>
        <span>Last commit</span>
        <span />
      </div>
      {worktrees.map((worktree) => {
        const folder = lastSegment(worktree.path);
        const state = worktreeStatusText(worktree, now);
        const pinned = isPinned(worktree);
        return (
          <div
            className={`refs-table__row${pinned ? " is-pinned" : ""}`}
            key={worktree.id}
            data-refs-row=""
            tabIndex={-1}
          >
            <div className="refs-table__identity">
              <span className="refs-pin-slot">
                <button
                  type="button"
                  data-refs-pin=""
                  className={`pin refs-pin${pinned ? " is-pinned" : ""}`}
                  aria-label={`${pinned ? "Unpin" : "Pin"} worktree ${worktree.branch}`}
                  aria-pressed={pinned}
                  {...hoverTooltip(tip, pinned ? "Unpin worktree" : "Pin worktree")}
                  onClick={() => void togglePin(worktree)}
                >
                  <PinIcon filled={pinned} size={11} />
                </button>
              </span>
              <span className="refs-branch-icon">
                <WorktreeGlyph />
              </span>
              <div>
                <span className="refs-branch-name-line">
                  <CopyTarget
                    value={worktree.branch}
                    label={`Copy branch name ${worktree.branch}`}
                    hint={`${worktree.branch}\nClick to copy branch name`}
                    className="refs-copyable-name copyable"
                    deferForDoubleClick
                  >
                    <strong>{worktree.branch}</strong>
                  </CopyTarget>
                  {worktree.pr !== undefined && !worktree.isDefaultBranch && (
                    <PrChip pr={worktree.pr} repoId={worktree.repoId} />
                  )}
                </span>
                {worktree.pr !== undefined && <small>{worktree.pr.title}</small>}
              </div>
            </div>
            <CopyTarget
              value={worktree.path}
              label={`Copy path ${worktree.path}`}
              hint={`${worktree.path}\nClick to copy path`}
              className="refs-table__muted refs-copyable-upstream copyable"
              deferForDoubleClick
            >
              <span className="refs-copyable-upstream__text">{folder}</span>
            </CopyTarget>
            <span className={`refs-status refs-status--wt-${state.tone}`}>
              {state.label}
            </span>
            <span className="refs-table__muted">
              {worktree.lastActivityAt === undefined
                ? "—"
                : shortWhen(worktree.lastActivityAt, now)}
            </span>
            <RefRowActions
              primary={
                <ShowWorktreeButton
                  holder={worktree}
                  tip={tip}
                  onClick={() => reveal(worktree)}
                />
              }
              menu={
                <RefRowMenu
                  label={`Actions for ${worktree.branch}`}
                  items={[
                    {
                      type: "item",
                      label: pinned ? "Unpin worktree" : "Pin worktree",
                      onSelect: () => void togglePin(worktree)
                    },
                    // The sidebar row's own menu, so a row past the six
                    // can do here what it could do there.
                    // Fork and Reset open dialogs of their own, and the
                    // browser is a modal too: the dialog replaces it.
                    ...worktreeMenuItems({
                      worktree,
                      ...(forkLabel === undefined || onFork === undefined
                        ? {}
                        : {
                            fork: {
                              label: forkLabel,
                              onSelect: () => {
                                onClose();
                                onFork();
                              }
                            }
                          }),
                      onSparseCheckout: () => {
                        onClose();
                        openSparseCheckout({ worktree });
                      },
                      onResetToRemote: () => {
                        onClose();
                        openResetToRemote({ worktree });
                      },
                      ...(onRemoveWorktree === undefined
                        ? {}
                        : { onRemove: () => onRemoveWorktree(worktree.id) })
                    })
                  ]}
                />
              }
            />
          </div>
        );
      })}
      {worktrees.length === 0 && (
        <div className="refs-browser__empty">
          {query.trim() === "" ? EMPTY_STATUS[status] : "No matching worktrees."}
        </div>
      )}
      {status === "finished" && worktrees.length > 0 && (
        <div className="refs-worktree-foot">
          <span>
            Clean, and done with: its PR merged or closed, its upstream gone,
            or already in the default branch.
          </span>
          {onPruneWorktrees !== undefined && (
            <button
              type="button"
              className="refs-action"
              {...hoverTooltip(
                tip,
                "Opens Maintenance › Prune worktrees for this profile. Nothing is ticked until you tick it."
              )}
              onClick={() => {
                tip.hide();
                onPruneWorktrees();
              }}
            >
              Prune worktrees…
            </button>
          )}
        </div>
      )}
      {tip.tooltipNode}
    </div>
  );
}
