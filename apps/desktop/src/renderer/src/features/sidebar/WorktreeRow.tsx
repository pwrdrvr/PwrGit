import {
  useContext,
  useEffect,
  useRef,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent
} from "react";
import { worktreeLandedChangeRequest, type Worktree } from "@pwrgit/shared";
import {
  currentPlatform,
  elidePathMiddle,
  shortcutLabel
} from "../../lib/platform";
import { relativeAge } from "../../lib/relativeAge";
import {
  hoverTooltip,
  truncatedTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";
import { openResetToRemote } from "../graph/reset-to-remote";
import { openSparseCheckout } from "../graph/sparse-checkout";
import { WorktreeMenu } from "../shell/WorktreeMenu";
import { PrChip } from "./PrChip";
import {
  isPrunableWorktree,
  worktreeFolderLabel,
  worktreePull,
  type DropPosition
} from "./repo-view";
import { PullBadge } from "./PullBadge";
import { FinishedAfterDaysContext } from "./finished-after";
import { useReportVisible } from "../../lib/visibleWorktrees";
import { DotGlyph } from "../../lib/DotGlyph";

const PR_HOVER_PREFETCH_DELAY_MS = 750;

export function WorktreeRow({
  worktree,
  selected,
  multiSelected,
  now,
  onSelect,
  onContextMenu,
  onTogglePin,
  onRemove,
  forkLabel,
  onFork,
  onRefreshPullRequest,
  dragProps,
  dragging,
  dropPosition,
  focusable,
  onKeyDown,
  onFocus,
  posinset,
  setsize,
  ghost,
  platform = currentPlatform()
}: {
  worktree: Worktree;
  selected: boolean;
  multiSelected: boolean;
  now: number;
  onSelect: (e: ReactMouseEvent) => void;
  onContextMenu: (e: ReactMouseEvent) => void;
  onTogglePin: () => void;
  onRemove: () => void;
  /** Fork the repository, offered from this checkout's menu as the graph
   *  header's menu offers it. Absent on rows that never fork. */
  forkLabel?: string;
  onFork?: () => void;
  /** Refresh this branch's PR after deliberate row hover. */
  onRefreshPullRequest?: () => void;
  /** Drag handlers from useListReorder; false for fixed/computed rows. */
  dragProps: {
    draggable: boolean;
    onDragStart?: (e: DragEvent) => void;
    onDragOver?: (e: DragEvent) => void;
    onDragLeave?: (e: DragEvent) => void;
    onDrop?: (e: DragEvent) => void;
    onDragEnd?: (e: DragEvent) => void;
  };
  /** This row is the drag source (dim it so the insertion line reads). */
  dragging: boolean;
  /** Draw the insertion line on this side of the row, or nowhere. */
  dropPosition: DropPosition | null;
  /** The one row in this list that holds the tab stop (roving tabindex). */
  focusable: boolean;
  onKeyDown: (e: ReactKeyboardEvent) => void;
  onFocus: () => void;
  /** 1-based position among this repo's worktree treeitems. The group also
   *  holds a section head, a "New worktree" button and the refs sections, so
   *  the position is not derivable from DOM order. */
  posinset: number;
  setsize: number;
  /**
   * Drawn as a visitor: the selected worktree, shown at the edge of a list it
   * is not in the visible part of (the six, or a closed disclosure). The same
   * row and verbs, a dashed outline, and a tag naming where it lives.
   */
  ghost?: { tag: string; tip: string } | undefined;
  /** Explicit only in deterministic platform component tests. */
  platform?: string;
}) {
  const finishedAfterDays = useContext(FinishedAfterDaysContext);
  const prunable = isPrunableWorktree(worktree, now, finishedAfterDays);
  // The checkout is gone (deleted outside PwrGit, or on a volume that is not
  // mounted). Nothing is dirty, ahead or behind in a directory that does not
  // exist, so the count badges stay off whatever the row carries; the tag
  // says why, and the row keeps Remove.
  const missing = worktree.missing === true;
  // A merged or closed change request already says why the branch it tracked
  // was deleted; "gone" beside it said the same thing twice.
  const showsPr = worktree.pr !== undefined && !worktree.isDefaultBranch;
  const prSettled = showsPr && worktree.pr?.state !== "open";
  // No upstream, and the tip IS a merged change request's head: its commits
  // are on no remote ref only because that branch was deleted after the
  // merge. The "merged" chip says where they went, so an ↑N claiming unpushed
  // work beside it is dropped (the header's "landed in #N" is the same rule).
  const landed = showsPr && worktreeLandedChangeRequest(worktree) !== null;
  // The primary checkout sits in the repo's own directory, which the folder row
  // directly above already names — repeating it on every repo's first row would
  // be noise, so only linked worktrees carry the folder.
  const folder = worktree.isPrimary
    ? null
    : worktreeFolderLabel(worktree.branch, worktree.path);
  const prHoverTimer = useRef<number | undefined>(undefined);
  const clearPrHoverTimer = (): void => {
    if (prHoverTimer.current !== undefined) {
      window.clearTimeout(prHoverTimer.current);
      prHoverTimer.current = undefined;
    }
  };
  const prefetchPullRequest = (): void => {
    if (onRefreshPullRequest === undefined) return;
    clearPrHoverTimer();
    prHoverTimer.current = window.setTimeout(() => {
      prHoverTimer.current = undefined;
      onRefreshPullRequest();
    }, PR_HOVER_PREFETCH_DELAY_MS);
  };
  useEffect(() => clearPrHoverTimer, []);
  /** One card for the grip, the branch name, the four state tags, the age and
   *  the folder line. The PR chip keeps its own gated card — see the sidebar's
   *  `PrChip`, which is a different surface with a different dwell rule. */
  const tip = useViewportTooltip();
  const pull = worktreePull(worktree);
  const rowRef = useRef<HTMLDivElement>(null);
  useReportVisible(rowRef, worktree.id);
  // `role="treeitem"`, not `option`: these rows live inside the sidebar's
  // `role="tree"`, and `option` is only meaningful inside a listbox. Level 2
  // puts them under their repo, which the flat DOM can't otherwise convey.
  return (
    <div
      className={`wt-row${selected ? " is-selected" : ""}${
        multiSelected ? " is-multiselected" : ""
      }${prunable ? " is-stale" : ""}${missing ? " is-missing" : ""}${
        ghost === undefined ? "" : " is-ghost"
      }${
        dragging ? " is-dragging" : ""
      }${
        dropPosition === null ? "" : ` is-drop-${dropPosition}`
      }`}
      ref={rowRef}
      data-wt-id={worktree.id}
      role="treeitem"
      aria-selected={selected}
      aria-level={2}
      aria-posinset={posinset}
      aria-setsize={setsize}
      tabIndex={focusable ? 0 : -1}
      {...dragProps}
      onClick={onSelect}
      onKeyDown={onKeyDown}
      onFocus={onFocus}
      onContextMenu={onContextMenu}
      onMouseEnter={prefetchPullRequest}
      onMouseLeave={clearPrHoverTimer}
    >
      {/* Fixed rows and Focused's computed Working rows have no drag handle. */}
      <span
        className="wt-row__handle"
        aria-hidden="true"
        {...hoverTooltip(
          tip,
          dragProps.draggable
            ? `Drag to reorder — or ${shortcutLabel(
                { key: "ArrowUp", shift: true },
                platform
              )} / ${shortcutLabel(
                { key: "ArrowDown", shift: true },
                platform
              )} from the keyboard`
            : undefined
        )}
      >
        {dragProps.draggable && (
          <svg width="9" height="14" viewBox="0 0 9 14" fill="currentColor">
            <circle cx="2" cy="2" r="1.3" />
            <circle cx="7" cy="2" r="1.3" />
            <circle cx="2" cy="7" r="1.3" />
            <circle cx="7" cy="7" r="1.3" />
            <circle cx="2" cy="12" r="1.3" />
            <circle cx="7" cy="12" r="1.3" />
          </svg>
        )}
      </span>
      {worktree.isPrimary ? (
        <svg
          className="wt-row__branch-icon wt-row__branch-icon--local"
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          /* Was aria-label="Primary checkout" on a bare <svg>, which most AT
             ignores without role="img" — and where it was honoured it doubled
             the visible "primary" tag two elements along. Decorative. */
          aria-hidden="true"
        >
          <path d="M3 10.5 12 3l9 7.5" />
          <path d="M5 9.5V20h14V9.5" />
        </svg>
      ) : (
        <svg
          className="wt-row__branch-icon"
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 3v12" />
          <circle cx="6" cy="18" r="3" />
          <circle cx="18" cy="6" r="3" />
          <path d="M18 9c0 6-6 6-6 12" />
        </svg>
      )}
      <span
        className="wt-row__branch"
        {...truncatedTooltip(tip, worktree.branch)}
      >
        {worktree.branch}
      </span>
      {worktree.isPrimary && (
        <span
          className="wt-tag wt-tag--local"
          {...hoverTooltip(tip, "The repository's primary working tree")}
        >
          primary
        </span>
      )}
      {missing && (
        <span
          className="wt-tag wt-tag--missing"
          {...hoverTooltip(
            tip,
            `${worktree.path} no longer exists, but git still registers the ` +
              "worktree. Remove it to drop this row, or put the folder back " +
              "(remount the volume) and refresh the repo."
          )}
        >
          directory missing
        </span>
      )}
      {worktree.locked === true && (
        <span
          className="wt-tag wt-tag--locked"
          {...hoverTooltip(
            tip,
            "Locked with `git worktree lock` (usually on removable media); removing it needs --force"
          )}
        >
          locked
        </span>
      )}
      {/* The header says "upstream gone"; the row read clean beside it. */}
      {!missing && worktree.tracking === "upstream_missing" && !prSettled && (
        <span
          className="wt-tag wt-tag--gone"
          {...hoverTooltip(
            tip,
            "The branch it tracks was deleted, usually because the work landed"
          )}
        >
          gone
        </span>
      )}
      {/* ●3 / ↑2 / ↓1 are the row's whole status story, and as bare glyphs they
          reached a screen reader as "3", "2", "1" run together with the branch
          name — the meaning lived only in a symbol and a colour (SC 1.1.1,
          1.3.1).

          The words go BESIDE each badge rather than inside it. Nesting them
          made the badge's own textContent "↓2 2 behind upstream", which is
          what the sidebar's visible-text assertions read; a badge is a visual
          element and its text should stay exactly what is painted. The
          sr-only span is `position: absolute`, so it is not a flex item and
          costs the row no width, no gap and no height. */}
      {!missing && worktree.dirty > 0 && (
        <>
          <span className="badge badge--warn" aria-hidden="true">
            <DotGlyph />
            {worktree.dirty}
          </span>
          <span className="a11y-sr-only">
            {worktree.dirty} uncommitted{" "}
            {worktree.dirty === 1 ? "change" : "changes"}
          </span>
        </>
      )}
      {/* On a fork row whose source has commits, the source badge carries the
          branch's own ↑ against the source, as the header's `↓12 upstream ·
          ↑2` does; an ↑ against origin beside it counted something else. */}
      {!missing && worktree.ahead > 0 && !landed && pull?.kind !== "source" && (
        <>
          <span className="badge-text badge-text--ok" aria-hidden="true">
            ↑{worktree.ahead}
          </span>
          <span className="a11y-sr-only">
            {worktree.ahead}{" "}
            {worktree.tracking === "unpublished"
              ? "not on fetched remote branches; no upstream configured"
              : "to push to the branch it tracks"}
          </span>
        </>
      )}
      {!missing && pull !== null && (
        <PullBadge
          pull={pull}
          branch={worktree.branch}
          tip={tip}
          placement="row"
        />
      )}
      {showsPr && worktree.pr !== undefined ? (
        <PrChip pr={worktree.pr} repoId={worktree.repoId} />
      ) : missing ? null : (
        <>
          {!worktree.isDefaultBranch && worktree.mergedIntoDefault && (
            <span
              className="wt-tag wt-tag--merged"
              {...hoverTooltip(
                tip,
                "Its commits are already in the default branch, so this " +
                  "worktree is usually safe to remove.\n\n" +
                  "Detected by ancestry, not by a merged PR — a squash or " +
                  "rebase merge rewrites the commits and won't show here."
              )}
            >
              in default
            </span>
          )}
          {!worktree.isDefaultBranch && worktree.divergedFromDefault && (
            <span
              className="wt-tag wt-tag--diverged"
              {...hoverTooltip(
                tip,
                "No shared history with the default branch (rewritten or orphaned)"
              )}
            >
              diverged
            </span>
          )}
          {/* Default-branch drift ("main +401") used to sit here. The branch
              name is the only shrinkable thing in the row, so a tag naming
              *another* branch — at a width that grows with the drift — ate the
              name this row exists to show. It's also true of nearly every
              in-flight branch, and nothing here acts on it. It now lives in the
              selected worktree's header, beside the sync chip. */}
        </>
      )}
      {ghost !== undefined && (
        <span className="wt-tag wt-tag--ghost" {...hoverTooltip(tip, ghost.tip)}>
          {ghost.tag}
        </span>
      )}
      {worktree.lastActivityAt !== undefined && (
        <span className="wt-age" {...hoverTooltip(tip, worktree.lastActivityAt)}>
          {relativeAge(worktree.lastActivityAt, now)}
        </span>
      )}
      {/* Both names, because either one on its own can be the one you are
          holding: the branch is what git and every PR call this work, the
          folder is what your shell prompt and editor call it.

          On its own line, last in the row: the sidebar is 320px by default and
          a second name beside the first left both truncated to a few characters
          — two half-names identify nothing. This wraps (the row is
          `flex-wrap: wrap` and the line takes 100% of it), so the branch keeps
          the width it had and the folder gets a full line of its own. The
          sr-only word stops the two from reading as one name. */}
      {folder !== null && (
        <>
          <span className="a11y-sr-only">in folder</span>
          {/* The branch again, in full. The name above is the row's only
              shrinkable element, so at 320px it is usually the truncated one —
              and this second line is what the pointer is over when someone
              wants to know which checkout they are looking at. The path stays
              middle-elided even now the card wraps at 440px rather than
              running out in one native line: two wrapped lines of a path the
              row above already showed is still the wrong thing to put under
              the pointer. "Copy path" in the ⋯ menu yields it exactly, and the
              switcher's card keeps it whole, where a path match is why the row
              is on screen. */}
          <span
            className="wt-row__folder"
            {...hoverTooltip(
              tip,
              `${worktree.branch}\nWorktree folder — ${elidePathMiddle(
                worktree.path
              )}`
            )}
          >
            <svg
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9l-.8-1.2A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
            </svg>
            <span className="wt-row__folder-name">{folder}</span>
          </span>
        </>
      )}
      {/* The pin and kebab float over the right edge on hover or keyboard focus
          (they overlay the age); removal lives in the kebab so the PR chip and
          status tags never have to hide to make room. */}
      <div className="wt-row__hoveracts">
        <button
          type="button"
          className={`pin${worktree.pinned ? " is-pinned" : ""}`}
          {...hoverTooltip(
            tip,
            worktree.pinned ? "Unpin worktree" : "Pin worktree"
          )}
          aria-label={worktree.pinned ? "Unpin worktree" : "Pin worktree"}
          onClick={(e) => {
            e.stopPropagation();
            onTogglePin();
          }}
        >
          <PinIcon filled={worktree.pinned} size={11} />
        </button>
      </div>
      <WorktreeMenu
        worktree={worktree}
        className="wt-row__menu"
        platform={platform}
        {...(forkLabel === undefined || onFork === undefined
          ? {}
          : { fork: { label: forkLabel, onSelect: onFork } })}
        onSparseCheckout={() => openSparseCheckout({ worktree })}
        onResetToRemote={() => openResetToRemote({ worktree })}
        onRemove={onRemove}
      />
      {tip.tooltipNode}
    </div>
  );
}

export function PinIcon({ filled, size }: { filled: boolean; size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinejoin="round"
      /* Every button that renders this one has its own aria-label. */
      aria-hidden="true"
    >
      <path d="M12 2 15 9 22 9.3 16.5 14 18.5 21 12 17 5.5 21 7.5 14 2 9.3 9 9Z" />
    </svg>
  );
}
