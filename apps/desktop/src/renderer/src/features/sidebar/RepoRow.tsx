import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode
} from "react";
import {
  RECENT_DAYS,
  type AutomaticSyncPause,
  type LocalBranchSummary,
  type TagSummary,
  type Repo,
  type Worktree,
  type WorktreeSort
} from "@pwrgit/shared";
import { announce, movedMessage } from "../../lib/announce";
import { holdFocus } from "../../lib/holdFocus";
import { dispatch } from "../../lib/pwrgit";
import { showErrorToast, showInfoToast } from "../../lib/toast";
import { ContextMenu, type MenuItem } from "../shell/ContextMenu";
import { forkMenuLabel } from "../shell/worktree-menu-items";
import { repoMenuItems } from "./repo-menu-items";
import type { ProjectCardTrigger } from "./ProjectCard";
import { cardFitsBeside } from "./project-card";
import { SyncPauseBadge } from "./SyncPauseBadge";
import {
  currentPlatform,
  hasPrimaryModifier,
  shortcutLabel
} from "../../lib/platform";
import { PlusGlyph } from "../../lib/PlusGlyph";
import { RefreshGlyph } from "../../lib/RefreshGlyph";
import {
  gatedTooltip,
  hoverTooltip,
  isCutShort,
  truncatedTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";
import { useForgeNaming } from "../../state/useForgeNaming";
import {
  type FocusContext,
  type FocusReason,
  groupWorktreesForNavigation,
  isFinishedWorktree,
  linkedWorktreeCount,
  partitionFocusedWorktrees,
  reorder,
  repoPinSource,
  repoPrimaryPull,
  sliceOtherWorktrees,
  SORT_LABEL,
  WORKTREE_SLICE,
  type DropPosition,
  type SelectionModifiers
} from "./repo-view";
import { PullBadge, pullSentence } from "./PullBadge";
import { useReportVisible } from "../../lib/visibleWorktrees";
import { repoForgeChip } from "./forge-chip";
import { ForgeChip } from "./ForgeChip";
import { repoWebUrl } from "./remote-info";
import {
  identityDescription,
  RepoIdentityGlyphs
} from "./RepoIdentityMarks";
import { useListReorder } from "./useListReorder";
import { PinIcon, WorktreeRow } from "./WorktreeRow";
import { PinnedBranchRow, pinnedBranchRowId } from "./PinnedBranchRow";
import { RepoRefsSections, type RefsBrowserRequest } from "./RepoRefsSections";
import { useContentStepLadder } from "../../lib/useFitLadder";
import { WorktreeGlyph } from "../../lib/WorktreeGlyph";
import {
  REPO_ROW_FIT_STEPS,
  RefitSectionsProvider,
  SectionGlyph,
  SectionHeading,
  steppedTooltip,
  useSectionHeadingLadder
} from "./section-fit";
import type { CreateWorktreeFromRef } from "./RepoChangeRequestSection";
import { useChangeRequestSelection } from "../change-request/change-request-selection";
import { selectionBarCount, worktreeRowLook } from "./worktree-batch";

/** Distinguishes worktree drags from repo drags (see useListReorder). */
const WORKTREE_MIME = "application/x-pwrgit-worktree";
const NO_MOVE_ROOM = { up: false, down: false } as const;

const REFRESH_WORKTREES_TOOLTIP =
  "Refresh this list — re-read Git for worktrees added, removed, or switched outside PwrGit (does not fetch)";

const FOCUS_REASON_COPY: Record<
  FocusReason,
  { short: string; description: string }
> = {
  current: {
    short: "Current",
    description: "focused because this repo contains the current worktree"
  },
  pinned: {
    short: "Pinned",
    description: "focused because this repo or one of its worktrees is pinned"
  },
  viewed: {
    short: "Viewed",
    description: `focused because one of its worktrees was viewed in the last ${RECENT_DAYS} days`
  },
  authored: {
    short: "Yours",
    description: `focused because you committed here in the last ${RECENT_DAYS} days`
  },
  changed: {
    short: "Changes",
    description: "focused because a worktree has local or unpushed changes"
  },
  recent: {
    short: "30d",
    description: "focused because a worktree branch has a commit from the last 30 days"
  }
};

export function RepoRow({
  repo,
  expanded,
  containsSelection,
  selectedWorktreeId,
  selectedIds,
  sort,
  customOrder,
  now,
  focused,
  focusContext,
  focusReason,
  onToggleExpand,
  onToggleRepoPin,
  refreshing,
  onRefreshWorktrees,
  onSelectWorktree,
  onContextWorktree,
  onToggleWorktreePin,
  onToggleBranchPin,
  onRemoveWorktree,
  onRefreshPullRequest,
  onRemoveSelected,
  onClearSelected,
  onCycleSort,
  onReorder,
  onNewWorktree,
  onLocateTag,
  onRevealWorktree,
  onCreateWorktreeFromRef,
  onForkRepo,
  onOpenSetup,
  onCleanUpBranches,
  onPruneWorktrees,
  onHideRepo,
  onRemoveRepo,
  otherCheckouts,
  onConsolidate,
  projectCard,
  syncPause,
  onPauseScheduledSync,
  onResumeScheduledSync,
  arrangeable,
  moveRoom = NO_MOVE_ROOM,
  onMoveRepo,
  indexMenu = null,
  onIndexMenuClose,
  showPinVia = false,
  after,
  dragProps,
  dragging,
  dropPosition,
  focusable,
  onRowKeyDown,
  onRowFocus,
  isPostDragClick,
  posinset,
  setsize,
  platform = currentPlatform()
}: {
  repo: Repo;
  expanded: boolean;
  containsSelection: boolean;
  selectedWorktreeId: string | null;
  selectedIds: ReadonlySet<string>;
  sort: WorktreeSort;
  customOrder: string[] | undefined;
  now: number;
  /** Focused lens elevates its matching linked worktrees above the disclosure. */
  focused: boolean;
  /** The ordering inputs the sidebar is currently showing — held while the
   *  pointer rests on the list, so the Working section can't re-partition
   *  under a row the list around it is holding still. */
  focusContext: FocusContext;
  /** The first transparent rule that admitted this repo to Focused. */
  focusReason?: FocusReason;
  onToggleExpand: () => void;
  onToggleRepoPin: () => void;
  refreshing: boolean;
  onRefreshWorktrees: () => void;
  onSelectWorktree: (
    worktree: Worktree,
    e: SelectionModifiers,
    orderedIds: string[]
  ) => void;
  onContextWorktree: (
    worktree: Worktree,
    e: ReactMouseEvent,
    orderedIds: string[]
  ) => void;
  onToggleWorktreePin: (worktreeId: string, pinned: boolean) => void;
  /** Pin or unpin a branch by name — for the pinned branches no worktree holds,
   *  which list beside the pinned worktrees. */
  onToggleBranchPin: (branch: string, pinned: boolean) => void;
  onRemoveWorktree: (worktreeId: string) => void;
  onRefreshPullRequest: (branch: string) => void;
  onRemoveSelected: () => void;
  onClearSelected: () => void;
  onCycleSort: () => void;
  onReorder: (orderedIds: string[]) => void;
  onNewWorktree: () => void;
  onLocateTag?: ((repoId: string, tag: TagSummary) => void) | undefined;
  onRevealWorktree: (worktreeId: string) => void;
  onCreateWorktreeFromRef: CreateWorktreeFromRef;
  /** Open the fork prompt for this repository — raised by the read-only mark,
   *  the `origin` row under REMOTES, and the row's own actions menu. */
  onForkRepo: () => void;
  onOpenSetup?: () => void;
  /** Open Maintenance › Local branches on this repository, already reviewing
   *  — the refs browser's Gone view offers it. */
  onCleanUpBranches?: (() => void) | undefined;
  /** Open Maintenance › Prune worktrees — the refs browser's Finished view
   *  offers it. */
  onPruneWorktrees?: (() => void) | undefined;
  /** Take this repository out of the profile's window, search and bulk
   *  actions; it stays on disk. */
  onHideRepo?: (() => void) | undefined;
  /** Main paused this repository's scheduled fetch and pull. */
  syncPause?: AutomaticSyncPause | undefined;
  onPauseScheduledSync?: (() => void) | undefined;
  onResumeScheduledSync?: (() => void) | undefined;
  /** Open the guided removal review for this repository. */
  onRemoveRepo?: (() => void) | undefined;
  /** Other checkouts of this project in the profile (same root commit). */
  otherCheckouts?: readonly string[] | undefined;
  /** Open the consolidate dialog with those checkouts. */
  onConsolidate?: (() => void) | undefined;
  /** The sidebar's one project card, opened from the name. */
  projectCard?: ProjectCardTrigger | undefined;
  /** The repository is pinned, so it has a place in the hand order: it
   *  draws the grip and moves by ⌘⇧↑/↓, in every lens. */
  arrangeable: boolean;
  /** Whether this pin has a neighbour above and below it in the lens: the
   *  menu's Move up / Move down are disabled at the ends. */
  moveRoom?: { up: boolean; down: boolean };
  /** One step among the pins shown (⌘⇧↑/↓'s move). */
  onMoveRepo?: ((direction: "up" | "down") => boolean) | undefined;
  /** This repository's menu, asked for from its name in the repository
   *  index: the same menu, at that point. `trigger` is the name, for focus to
   *  return to when the Menu key opened it; null for a right-click. */
  indexMenu?: { x: number; y: number; trigger: HTMLElement | null } | null;
  onIndexMenuClose?: () => void;
  /** The Pinned lens: say why a repository whose star is unlit is listed. */
  showPinVia?: boolean;
  /** Drawn at the end of this repository's block, after its sections: the
   *  seam that follows the last pin. In the block, not beside it, so the
   *  tree's children stay rows and groups and no row changes parent. */
  after?: ReactNode;
  /** Repo-level drag handlers from the sidebar's useListReorder. */
  dragProps: {
    draggable: boolean;
    onDragStart?: (e: DragEvent) => void;
    onDragOver?: (e: DragEvent) => void;
    onDragLeave?: (e: DragEvent) => void;
    onDrop?: (e: DragEvent) => void;
    onDragEnd?: (e: DragEvent) => void;
  };
  dragging: boolean;
  dropPosition: DropPosition | null;
  focusable: boolean;
  onRowKeyDown: (e: ReactKeyboardEvent) => void;
  onRowFocus: () => void;
  /** True while the synthetic click that follows a drop is still arriving. */
  isPostDragClick: () => boolean;
  /** 1-based position of this row among the treeitems it is listed with. */
  posinset: number;
  /** How many treeitems that list holds. */
  setsize: number;
  /** Explicit only in deterministic platform component tests. */
  platform?: string;
}) {
  /** One card for every hover surface in the row: the grip, the truncated
   *  name, the two lens markers, the pin, the refresh button and the sort
   *  cycle. They are never open at once. */
  const tip = useViewportTooltip();
  /**
   * The row's actions menu, open at a point: under the kebab, at the pointer
   * for a right-click, or under the row for the keyboard's menu key.
   *
   * A repository had no menu at all, which left "Fork…" with nowhere to live
   * whenever the read-only mark was not drawn — and it is not drawn until the
   * forge has answered, so a checkout added mid-session had no fork verb
   * anywhere on its row. See design/Fork From Here - UX Review.dc.html.
   */
  const changeRequestSelection = useChangeRequestSelection();
  const [menu, setMenu] = useState<{
    x: number;
    y: number;
    align: "start" | "end";
    /** What focus returns to on dismissal: the kebab that opened it, the row
     *  whose menu key did, or nothing for a pointer's right-click. */
    from: "kebab" | "row" | "pointer";
  } | null>(null);
  const kebabRef = useRef<HTMLButtonElement>(null);
  // Stable per request: ContextMenu registers its trigger once per opening.
  const indexTrigger = indexMenu?.trigger ?? null;
  const indexTriggerRef = useMemo(() => ({ current: indexTrigger }), [indexTrigger]);
  const rowRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLSpanElement>(null);
  const sectionsRef = useRef<HTMLDivElement>(null);
  const blockRef = useRef<HTMLDivElement>(null);
  // The row gives up its marks, then its count's word, before the name is
  // cut (Sidebar Section Headings, 3d). The star and the kebab never step.
  // Whole is measured at subpixel precision, as the name's hover card is.
  useContentStepLadder(
    rowRef,
    () => nameRef.current === null || !isCutShort(nameRef.current),
    REPO_ROW_FIT_STEPS
  );
  // One ladder for every heading in this block, measured on the width the
  // tree gives it: a quiet repository keeps its words where a busy one steps
  // down (3a).
  const refitSections = useSectionHeadingLadder(sectionsRef, blockRef, expanded);
  /** "Manage remotes…", Finished and View all ask `RepoRefsSections` to open
   *  its browser, which needs refs only that component loads — so the ask is
   *  held here until it mounts and has them. */
  const [refsBrowserRequest, setRefsBrowserRequest] =
    useState<RefsBrowserRequest | null>(null);
  const clearRefsBrowserRequest = useCallback(
    () => setRefsBrowserRequest(null),
    []
  );
  /** The Branches section's ref listing, by name, for the pinned branch rows'
   *  meta line. Both live under `expanded`, so it is there when they are. */
  const [refBranches, setRefBranches] = useState<
    ReadonlyMap<string, LocalBranchSummary>
  >(new Map());
  // The listing reloads on every snapshot of the repo; keep the old map when
  // nothing the meta line reads has moved, or each reload re-renders the row.
  const keepRefBranches = useCallback(
    (branches: LocalBranchSummary[]) =>
      setRefBranches((current) =>
        branches.length === current.size &&
        branches.every((b) => {
          const was = current.get(b.name);
          return (
            was !== undefined &&
            was.tracking === b.tracking &&
            was.ahead === b.ahead &&
            was.behind === b.behind &&
            was.lastCommitAt === b.lastCommitAt
          );
        })
          ? current
          : new Map(branches.map((b) => [b.name, b]))
      ),
    []
  );
  // Collapsed before the refs landed: the ask goes with it, or it would fire
  // on some later expand the user meant only as an expand.
  useEffect(() => {
    if (!expanded) setRefsBrowserRequest(null);
  }, [expanded]);
  /** Built only while the menu is open: every row renders on every sidebar
   *  update, and a closed menu has no use for its items. */
  const menuItems = (focusHolder: HTMLElement | null): MenuItem[] => {
    // Pin and Move move the name or row they were opened from; a keyboard
    // reader's focus must survive that (lib/holdFocus).
    const keepingFocus = (run: () => void) => (): void => {
      run();
      if (focusHolder !== null) holdFocus(focusHolder);
    };
    return repoMenuItems({
      repo,
      platform,
      arrangeable,
      moveRoom,
      syncPause: syncPause ?? null,
      otherCheckouts: otherCheckouts?.length ?? 0,
      actions: {
        onTogglePin: keepingFocus(onToggleRepoPin),
        onMove: (direction) => keepingFocus(() => void onMoveRepo?.(direction))(),
        onFork: onForkRepo,
        onFetchAllRemotes: () => {
          void dispatch("remote:fetchRepo", { repoId: repo.id }).then((result) => {
            if (!result.ok) {
              showErrorToast({
                title: "Fetch failed",
                message: result.error.message.split("\n")[0],
                detail: result.error.message,
                subject: { repoId: repo.id }
              });
              return;
            }
            showInfoToast({
              title: "Fetched all remotes",
              message: "Remote-tracking branches are up to date.",
              subject: { repoId: repo.id }
            });
          });
        },
        onManageRemotes: () => {
          if (!expanded) onToggleExpand();
          setRefsBrowserRequest({ tab: "remotes" });
        },
        onWatchedBranches: () => {
          if (!expanded) onToggleExpand();
          setRefsBrowserRequest({ tab: "watched" });
        },
        onOpenSetup: () => onOpenSetup?.(),
        onConsolidate: () => onConsolidate?.(),
        // Forced: this is the manual trigger for a row whose identity never
        // landed, which is exactly the row the TTL and backoff would skip.
        onRefreshForgeInfo: () =>
          void dispatch("repo:refreshIdentities", {
            profileId: repo.profileId,
            repoId: repo.id,
            force: true
          }),
        onPauseScheduledSync: () => onPauseScheduledSync?.(),
        onResumeScheduledSync: () => onResumeScheduledSync?.(),
        onHide: () => onHideRepo?.(),
        onRemove: () => onRemoveRepo?.()
      }
    });
  };
  // The row opens the project card after a rest (design 1b, "anchored to
  // the row"): the card sits beside the sidebar, past the row's right edge,
  // so it covers neither the rows below nor the row's own quick tooltips,
  // which it leaves alone.
  const card = projectCard?.(repo.id);
  const navigation = groupWorktreesForNavigation(
    repo.worktrees,
    sort,
    customOrder
  );
  const { primary, pinned } = navigation;
  const focusPartition = focused
    ? partitionFocusedWorktrees(
        navigation.remaining,
        focusContext,
        now
      )
    : { focused: [], remaining: navigation.remaining };
  const focusedWorktrees = focusPartition.focused;
  const remaining = focusPartition.remaining;
  // Reorder against the same partition the user sees. In Focused, the Working
  // block is priority-ranked and intentionally inert; pinned and More rows
  // still persist meaningful order within their own visible sections.
  const orderedIds = [...pinned, ...focusedWorktrees, ...remaining].map(
    (worktree) => worktree.id
  );
  // Pinned branches nothing has checked out, after the pinned worktrees: same
  // shelf, and they take a place in the same arrow-key walk.
  const pinnedBranches = repo.pinnedBranches ?? [];
  const [worktreesOpen, setWorktreesOpen] = useState(() => {
    try {
      const stored = window.localStorage.getItem(
        `pwrgit.unpinnedWorktreesOpen.${repo.id}`
      );
      return stored !== null && stored !== "0";
    } catch {
      return false;
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(
        `pwrgit.unpinnedWorktreesOpen.${repo.id}`,
        worktreesOpen ? "1" : "0"
      );
    } catch {
      // Ignore private-mode and quota failures.
    }
  }, [repo.id, worktreesOpen]);

  // The disclosure holds every linked worktree only when none are pinned. Once
  // some are, they render above it under their own heading, so the disclosure
  // says what it actually contains. In Focused, the Working block is a third
  // partition; all visible headings still add up to the repo row's total.
  const worktreesLabel =
    pinned.length > 0 || focusedWorktrees.length > 0
      ? focused
        ? "More worktrees"
        : "Other worktrees"
      : "Worktrees";

  // The disclosure draws at most six in-flight rows; finished ones are only
  // counted (design/Worktree List Cap - UX Review.dc.html, 2a). The heading
  // still counts all of `remaining`, so the headings add up to the repo row.
  const otherSlice = sliceOtherWorktrees(remaining, now, WORKTREE_SLICE);
  const shownOther = worktreesOpen ? otherSlice.shown : [];
  const shownOtherIds = shownOther.map((worktree) => worktree.id);
  const hiddenOtherCount =
    otherSlice.overflow.length + otherSlice.finished.length;
  // The row you are on, when the list does not draw it: below the six under
  // "visiting" while the disclosure is open, directly above it while closed
  // (3a, 3b). Selecting a row used to force the disclosure open and save it
  // open; with a cap, opening it no longer reveals the row, and closed now
  // stays closed.
  // A change request on screen holds the selection (the rows below drop
  // their selected look meanwhile), so there is no row you are on to visit.
  const selectedOther =
    selectedWorktreeId === null || changeRequestSelection.selectedKey !== null
      ? undefined
      : remaining.find((worktree) => worktree.id === selectedWorktreeId);
  const ghostWorktree =
    selectedOther !== undefined && !shownOtherIds.includes(selectedOther.id)
      ? selectedOther
      : undefined;
  const ghostAbove = ghostWorktree !== undefined && !worktreesOpen;
  const ghostTag =
    ghostWorktree === undefined
      ? undefined
      : ghostAbove
        ? {
            tag: "↓ Other",
            tip: `In ${worktreesLabel}, which is closed. Shown because you're on it; pin it to keep it here.`
          }
        : isFinishedWorktree(ghostWorktree, now)
          ? {
              tag: "Finished",
              tip: `Finished, so it is not in the ${WORKTREE_SLICE}. Shown because you're on it; pin it to keep it here.`
            }
          : {
              tag: "In flight",
              tip: `Below the first ${WORKTREE_SLICE} in this order. Shown because you're on it; pin it to keep it here.`
            };
  // The arrow keys walk the rows in the order they are drawn, ghost included.
  const displayIds = [
    ...(primary === undefined ? [] : [primary.id]),
    ...pinned.map((worktree) => worktree.id),
    ...pinnedBranches.map(pinnedBranchRowId),
    ...focusedWorktrees.map((worktree) => worktree.id),
    ...(ghostAbove ? [ghostWorktree.id] : []),
    ...shownOtherIds,
    ...(ghostWorktree !== undefined && !ghostAbove ? [ghostWorktree.id] : [])
  ];
  const openWorktreeBrowser = (status: "finished" | "all"): void => {
    setRefsBrowserRequest({ tab: "worktrees", worktreeStatus: status });
  };

  // What Pull would bring into the primary checkout: on a fork, from the
  // source (Fork Sync, 3e). The same stored count the header chip reads.
  const primaryPull = repoPrimaryPull(repo);
  // A fork with a known parent already draws a fork mark among its identity
  // glyphs; the source's count rides on that mark rather than on a second
  // `⑂` a few pixels away (Post-ship 2b).
  const pullOnForkMark =
    primaryPull !== null &&
    primaryPull.pull.kind === "source" &&
    repo.identity?.parent !== undefined;
  useReportVisible(
    rowRef,
    (repo.worktrees.find((w) => w.isPrimary) ?? repo.worktrees[0])?.id ?? null
  );
  // Linked worktrees only — the primary is the repo's own checkout, not one of
  // them. A repo with none shows no count at all rather than "0 wts" on what is
  // typically most of the list.
  const wtCount = linkedWorktreeCount(repo);
  const activeCollapsed = containsSelection && !expanded;

  // The primary checkout is fixed at the top, so it is neither a drag source
  // nor a drop target — `orderedIds` excludes it for the same reason.
  //
  // Pinned and focused worktrees render in sections above the disclosure, so a
  // drop across a boundary would reorder the flat list while the row visibly
  // snapped back into its computed section. Keep the gesture within a section.
  const pinnedIds = new Set(pinned.map((worktree) => worktree.id));
  const focusedIds = new Set(
    focusedWorktrees.map((worktree) => worktree.id)
  );
  const sectionFor = (worktreeId: string): "pinned" | "focused" | "other" =>
    pinnedIds.has(worktreeId)
      ? "pinned"
      : focusedIds.has(worktreeId)
        ? "focused"
        : "other";
  const wtDrag = useListReorder({
    mime: WORKTREE_MIME,
    canDrop: (dragged, targetId) =>
      sectionFor(dragged) === sectionFor(targetId),
    onCommit: (dragged, targetId, position) => {
      onReorder(reorder(orderedIds, dragged, targetId, position));
    }
  });

  // Roving tabindex within this repo's worktree list: one tab stop, arrows to
  // move between rows. Defaults to the selected row so tabbing in lands on the
  // row the user is actually looking at.
  const [focusedWtId, setFocusedWtId] = useState<string | null>(null);
  const tabStopId =
    focusedWtId !== null && displayIds.includes(focusedWtId)
      ? focusedWtId
      : selectedWorktreeId !== null && displayIds.includes(selectedWorktreeId)
        ? selectedWorktreeId
        : displayIds[0] ?? null;

  const focusWorktreeAt = (index: number): void => {
    const id = displayIds[index];
    if (id === undefined) return;
    setFocusedWtId(id);
    // Compared, not interpolated into a selector: a branch id carries whatever
    // characters the branch name does.
    const el = Array.from(
      document.querySelectorAll<HTMLElement>("[data-wt-id]")
    ).find((row) => row.dataset["wtId"] === id);
    el?.focus();
  };

  const handleBranchKeyDown = (
    branch: string,
    event: ReactKeyboardEvent
  ): void => {
    // The pin inside the row keeps its own activation (SC 2.1.1).
    if (event.target !== event.currentTarget) return;
    const index = displayIds.indexOf(pinnedBranchRowId(branch));
    if (index === -1) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusWorktreeAt(Math.min(index + 1, displayIds.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusWorktreeAt(Math.max(index - 1, 0));
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onCreateWorktreeFromRef(branch, false);
    }
  };

  const handleWorktreeKeyDown = (
    worktree: Worktree,
    event: ReactKeyboardEvent
  ): void => {
    // The pin and the kebab live inside this row, and their keydowns bubble
    // here. Handling them cancelled the button's own activation — see the note
    // on Sidebar's handleRepoKeyDown (SC 2.1.1).
    if (event.target !== event.currentTarget) return;
    const index = displayIds.indexOf(worktree.id);
    if (index === -1) return;
    // ⌘⇧↑/↓ moves the row; plain ↑/↓ moves the focus. Same modifier pair as
    // PwrAgnt's pinned-directory reorder, so the two apps stay one muscle
    // memory.
    if (hasPrimaryModifier(event, platform) && event.shiftKey) {
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      // Working is a computed priority section. Persisting a manual move here
      // would be immediately undone by its Focus reason/activity ranking.
      if (worktree.isPrimary || sectionFor(worktree.id) === "focused") return;
      // Other worktrees move among the rows that are drawn: past a finished
      // or seventh row the move would land somewhere the user cannot see,
      // and the ghost has no slot of its own to move from.
      const walk =
        sectionFor(worktree.id) === "other" ? shownOtherIds : orderedIds;
      const from = walk.indexOf(worktree.id);
      const to = from + (event.key === "ArrowUp" ? -1 : 1);
      const neighbor = walk[to];
      // Same section boundary the drag honors (see `canDrop` above).
      if (
        from === -1 ||
        neighbor === undefined ||
        sectionFor(neighbor) !== sectionFor(worktree.id)
      ) {
        return;
      }
      event.preventDefault();
      onReorder(
        reorder(
          orderedIds,
          worktree.id,
          neighbor,
          event.key === "ArrowUp" ? "before" : "after"
        )
      );
      // Focus does not move, so without this the reorder is silent (SC 4.1.3).
      //
      // Count in the same terms as this row's aria-posinset, an index into
      // `displayIds`. A move swaps the row with its drawn neighbour, so it
      // lands in the neighbour's slot. Counting in `orderedIds` instead
      // left out the fixed primary checkout and the pinned branches, and told
      // the user "2 of 3" about a row whose own aria-posinset read "3 of 4".
      announce(
        movedMessage(
          worktree.branch,
          displayIds.indexOf(neighbor) + 1,
          displayIds.length
        )
      );
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusWorktreeAt(Math.min(index + 1, displayIds.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusWorktreeAt(Math.max(index - 1, 0));
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onSelectWorktree(worktree, event, displayIds);
    }
  };

  const selectedCount = selectionBarCount(selectedIds);
  const renderWorktree = (worktree: Worktree, ghost?: typeof ghostTag) => {
    const look = worktreeRowLook({
      worktreeId: worktree.id,
      selectedWorktreeId,
      changeRequestKey: changeRequestSelection.selectedKey,
      batchIds: selectedIds
    });
    return (
    <WorktreeRow
      key={worktree.id}
      ghost={ghost}
      // `displayIds` is the group's treeitem order (primary, pinned, then the
      // rest) — the same list the arrow keys walk.
      posinset={displayIds.indexOf(worktree.id) + 1}
      setsize={displayIds.length}
      worktree={worktree}
      selected={look.selected}
      multiSelected={look.multiSelected}
      now={now}
      onSelect={(event) => {
        if (wtDrag.isPostDragClick()) return;
        onSelectWorktree(worktree, event, displayIds);
      }}
      onContextMenu={(event) =>
        onContextWorktree(worktree, event, displayIds)
      }
      onTogglePin={() =>
        onToggleWorktreePin(worktree.id, !worktree.pinned)
      }
      onRemove={() => onRemoveWorktree(worktree.id)}
      forkLabel={forkMenuLabel(repo)}
      onFork={onForkRepo}
      {...(worktree.isDefaultBranch
        ? {}
        : {
            onRefreshPullRequest: () =>
              onRefreshPullRequest(worktree.branch)
          })}
      dragProps={wtDrag.rowProps(
        worktree.id,
        ghost === undefined &&
          !worktree.isPrimary &&
          sectionFor(worktree.id) !== "focused"
      )}
      dragging={wtDrag.dragId === worktree.id}
      dropPosition={
        wtDrag.target?.id === worktree.id ? wtDrag.target.position : null
      }
      focusable={tabStopId === worktree.id}
      onKeyDown={(event) => handleWorktreeKeyDown(worktree, event)}
      onFocus={() => setFocusedWtId(worktree.id)}
      platform={platform}
    />
    );
  };

  const pinSource = repoPinSource(repo);
  // Why the repo is in Pinned when its own star is unlit.
  const pinVia =
    pinSource === "worktree"
      ? {
          badge: "via wt",
          description: "In Pinned because one of its worktrees is pinned"
        }
      : pinSource === "branch"
        ? {
            badge: "via branch",
            description: "In Pinned because one of its branches is pinned"
          }
        : null;
  const pinLabel = repo.pinned
    ? "Unpin repo"
    : pinSource === "worktree"
      ? "Pin repo (currently listed because a worktree is pinned)"
      : pinSource === "branch"
        ? "Pin repo (currently listed because a branch is pinned)"
        : "Pin repo";

  // A treeitem owns its children by DOM nesting, but the worktree section is a
  // SIBLING of the repo row (the row is a sticky flex line; nesting the section
  // inside it would break the layout). `aria-owns` is the escape hatch for
  // exactly that case — without it the section reads as a group floating beside
  // the repo rather than under it.
  const worktreeGroupId = `wt-group-${repo.id}`;

  // One renderer-wide store, so every row reads the same names from one
  // `forge:hosts` call rather than one per row.
  const forgeNaming = useForgeNaming();
  const forgeChip = repoForgeChip(repo.identity, forgeNaming.displays);

  // `aria-label` pins the row's name to the repo name alone — every E2E step
  // helper resolves rows by that exact name, and it is the right name. But a
  // label REPLACES the name computed from contents, so the two things the row
  // also shows (its worktree count, and the behind badge) reached nobody using
  // a screen reader. A description carries them without touching the name.
  //
  // `aria-posinset` / `aria-setsize` for the same reason: the tree's DOM
  // children are not a clean run of treeitems. Folder buckets wrap them in
  // groups, every expanded repo drops a sibling wt-section between two rows,
  // and `aria-owns` re-parents that section under the row above it — so a
  // browser's implicit position is computed from a list that has holes in it.
  // State it instead.
  const describedById = `repo-desc-${repo.id}`;
  const description = [
    // Mirrors the visible count exactly, including its absence: `wtCount` is
    // LINKED worktrees, and a repo with none renders no badge at all rather
    // than "0 wts", so describing it as "0 worktrees" would announce a fact
    // the row deliberately stopped making.
    wtCount === 0
      ? null
      : wtCount === 1
        ? "1 linked worktree"
        : `${wtCount} linked worktrees`,
    primaryPull === null
      ? null
      : pullSentence(primaryPull.pull, primaryPull.branch),
    // Include the identity facts in the row description, independently of
    // the visibility button that refreshes them.
    repo.identity === undefined ? null : identityDescription(repo.identity),
    showPinVia && pinVia !== null ? pinVia.description : null,
    syncPause === undefined ? null : "scheduled sync paused",
    focusReason === undefined
      ? null
      : FOCUS_REASON_COPY[focusReason].description
  ]
    .filter((part): part is string => part !== null)
    .join(", ");

  return (
    <div className="repo-block" role="presentation" ref={blockRef}>
      <div
        ref={rowRef}
        className={`repo-row${activeCollapsed ? " is-active" : ""}${
          containsSelection ? " holds-selection" : ""
        }${arrangeable ? " is-arrangeable" : ""
        }${dragging ? " is-dragging" : ""}${
          dropPosition === null ? "" : ` is-drop-${dropPosition}`
        }`}
        data-repo-id={repo.id}
        role="treeitem"
        aria-expanded={expanded}
        aria-label={repo.name}
        {...(description === "" ? {} : { "aria-describedby": describedById })}
        aria-level={1}
        aria-posinset={posinset}
        aria-setsize={setsize}
        {...(expanded ? { "aria-owns": worktreeGroupId } : {})}
        tabIndex={focusable ? 0 : -1}
        {...dragProps}
        {...(card === undefined
          ? {}
          : {
              onMouseEnter: card.onMouseEnter,
              onMouseLeave: card.onMouseLeave,
              onPointerDownCapture: card.onPointerDown
            })}
        onClick={() => {
          if (isPostDragClick()) return;
          onToggleExpand();
        }}
        onKeyDown={(event) => {
          // The platform's own "open the context menu" keys, so the menu a
          // right-click opens is reachable from the row that holds focus.
          if (
            event.target === event.currentTarget &&
            (event.key === "ContextMenu" ||
              (event.shiftKey && event.key === "F10"))
          ) {
            event.preventDefault();
            const rect = event.currentTarget.getBoundingClientRect();
            setMenu({
              x: rect.left + 24,
              y: rect.bottom + 2,
              align: "start",
              from: "row"
            });
            return;
          }
          onRowKeyDown(event);
        }}
        onFocus={onRowFocus}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          tip.hide();
          setMenu({
            x: event.clientX,
            y: event.clientY,
            align: "start",
            from: "pointer"
          });
        }}
      >
        {/* Only a pin gets a handle: below the seam the order is the lens's,
            so a grip would promise a gesture that has nowhere to persist. */}
        {arrangeable && (
          <span
            className="repo-row__handle"
            aria-hidden="true"
            {...hoverTooltip(
              tip,
              `Drag to reorder — or ${shortcutLabel(
                { key: "ArrowUp", shift: true },
                platform
              )} / ${shortcutLabel(
                { key: "ArrowDown", shift: true },
                platform
              )} from the keyboard`
            )}
          >
            <svg width="9" height="14" viewBox="0 0 9 14" fill="currentColor">
              <circle cx="2" cy="2" r="1.3" />
              <circle cx="7" cy="2" r="1.3" />
              <circle cx="2" cy="7" r="1.3" />
              <circle cx="7" cy="7" r="1.3" />
              <circle cx="2" cy="12" r="1.3" />
              <circle cx="7" cy="12" r="1.3" />
            </svg>
          </span>
        )}
        <span className={`chev${expanded ? " is-open" : ""}`} />
        {/* No folder glyph. PwrAgnt's list mixes directories and threads, so
            its icon tells the two apart; this list is only ever repos, and a
            glyph on every row identifies nothing. The one signal it carried —
            "this repo holds the current selection" — moves to the name. */}
        {/* The name is the only thing in the row that can shrink, so at the
            240px minimum width and the largest text notch it ellipsises —
            and only then does it get a card, since one echoing a name that
            fits is noise. */}
        <span
          ref={nameRef}
          className={`repo-row__name${containsSelection ? " is-active" : ""}`}
          {...(card === undefined
            ? truncatedTooltip(tip, repo.name)
            : gatedTooltip(
                tip,
                repo.name,
                (el) =>
                  isCutShort(el) &&
                  !cardFitsBeside(
                    (el.closest(".pane--sidebar") ?? el).getBoundingClientRect().right,
                    window.innerWidth
                  )
              ))}
        >
          {repo.name}
        </span>
        {primaryPull !== null && !pullOnForkMark && (
          <PullBadge
            pull={primaryPull.pull}
            branch={primaryPull.branch}
            tip={tip}
            placement="repo"
          />
        )}
        {syncPause !== undefined && (
          <SyncPauseBadge
            pause={syncPause}
            repoName={repo.name}
            onResume={() => onResumeScheduledSync?.()}
          />
        )}
        {forgeChip !== null && (
          <ForgeChip chip={forgeChip} url={repoWebUrl(repo.identity)} />
        )}
        {/* Forge marks sit between the name and the counts: they qualify the
            repository (what it is), where the counts describe its contents.
            Absent `identity` means "not looked up yet" and draws nothing —
            distinct from a read that came back `unknown`, which draws the
            dashed glyph. */}
        {repo.identity !== undefined && (
          <RepoIdentityGlyphs
            identity={repo.identity}
            repoId={repo.id}
            profileId={repo.profileId}
            onFork={onForkRepo}
            {...(pullOnForkMark && primaryPull !== null
              ? {
                  sourcePull: {
                    behind: primaryPull.pull.behind,
                    sentence: pullSentence(primaryPull.pull, primaryPull.branch)
                  }
                }
              : {})}
          />
        )}
        {wtCount > 0 && (
          <span className="repo-row__wtcount">
            {wtCount} {wtCount === 1 ? "wt" : "wts"}
          </span>
        )}
        {/* The same count at `rr-short-count`, where the word gives way to
            the worktree mark. The row's name and description carry it in
            words either way, so neither form is read out. */}
        {wtCount > 0 && (
          <span className="repo-row__wtglyph" aria-hidden="true">
            <WorktreeGlyph size={11} />
            {wtCount}
          </span>
        )}
        {/* Rendered only when it says something. A repo with no linked
            worktrees, nothing behind and no borrowed pin has nothing to add
            beyond its name, and pointing aria-describedby at an empty element
            is worse than not describing it at all. */}
        {description !== "" && (
          <span id={describedById} className="a11y-sr-only">
            {description}
          </span>
        )}
        {/* Present only via a pinned worktree: the repo's own star is unlit, so
            without this marker the row looks like it doesn't belong in the
            Pinned lens it's sitting in. */}
        {showPinVia && pinVia !== null && (
          <span
            className="repo-row__pin-via"
            {...hoverTooltip(tip, pinVia.description)}
          >
            {pinVia.badge}
          </span>
        )}
        {focusReason !== undefined && (
          <span
            className="repo-row__focus-reason"
            {...hoverTooltip(tip, FOCUS_REASON_COPY[focusReason].description)}
          >
            {FOCUS_REASON_COPY[focusReason].short}
          </span>
        )}
        <button
          type="button"
          className={`pin${repo.pinned ? " is-pinned" : ""}`}
          {...hoverTooltip(tip, pinLabel)}
          aria-label={pinLabel}
          aria-pressed={repo.pinned}
          onClick={(e) => {
            e.stopPropagation();
            onToggleRepoPin();
          }}
        >
          <PinIcon filled={repo.pinned} size={12} />
        </button>
        {/* After the star and in flow, with its room always held, so nothing
            to its left moves when it fades in on hover. Same kebab as a
            worktree row's, drawn at 18px and targeted at 24. */}
        <span className="kebab repo-row__menu">
          <button
            ref={kebabRef}
            type="button"
            className="kebab__btn"
            aria-label={`${repo.name} actions`}
            aria-haspopup="menu"
            aria-expanded={menu !== null}
            {...hoverTooltip(tip, "More actions")}
            onClick={(event) => {
              event.stopPropagation();
              tip.hide();
              if (menu !== null) {
                setMenu(null);
                return;
              }
              const rect = event.currentTarget.getBoundingClientRect();
              setMenu({
                x: rect.right,
                y: rect.bottom + 4,
                align: "end",
                from: "kebab"
              });
            }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <circle cx="12" cy="5" r="2.3" />
              <circle cx="12" cy="12" r="2.3" />
              <circle cx="12" cy="19" r="2.3" />
            </svg>
          </button>
        </span>
      </div>
      {menu !== null ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label={`${repo.name} actions`}
          align={menu.align}
          items={menuItems(
            menu.from === "kebab"
              ? kebabRef.current
              : menu.from === "row"
                ? rowRef.current
                : null
          )}
          {...(menu.from === "pointer"
            ? {}
            : { triggerRef: menu.from === "kebab" ? kebabRef : rowRef })}
          onClose={() => setMenu(null)}
        />
      ) : (
        indexMenu !== null && (
          // The index's name opens this same menu (PwrAgnt's project index
          // opens the header's), so the two can never list different verbs.
          <ContextMenu
            x={indexMenu.x}
            y={indexMenu.y}
            label={`${repo.name} actions`}
            items={menuItems(indexMenu.trigger)}
            {...(indexMenu.trigger === null
              ? {}
              : { triggerRef: indexTriggerRef })}
            onClose={() => onIndexMenuClose?.()}
          />
        )
      )}

      {expanded && (
        <div
          className="wt-section"
          id={worktreeGroupId}
          role="group"
          aria-label={`${repo.name} worktrees`}
        >
          <div className="wt-section__elevated">
            {primary !== undefined && renderWorktree(primary)}
            {/* Pinned worktrees sat here unlabelled, which is what made the
                disclosure below read "Worktrees 0" directly under two visible
                worktrees. Naming them accounts for the difference between this
                block and the one below, so both counts add up to the repo
                row's. */}
            {/* aria-hidden for the same reason .repo-group__head is: only
                treeitems and nested groups are valid content inside this
                `role="group"`, and a bare text node lands in the middle of the
                level-2 rows. Each pinned row already announces its state
                through its own "Unpin worktree" button. */}
            {pinned.length + pinnedBranches.length > 0 && (
              <div className="wt-subhead" aria-hidden="true">
                <span className="wt-section__label">Pinned</span>
                <span className="ref-section__count">
                  {pinned.length + pinnedBranches.length}
                </span>
              </div>
            )}
            {pinned.map((worktree) => renderWorktree(worktree))}
            {pinnedBranches.map((branch) => (
              <PinnedBranchRow
                key={pinnedBranchRowId(branch)}
                branch={branch}
                summary={refBranches.get(branch)}
                now={now}
                posinset={displayIds.indexOf(pinnedBranchRowId(branch)) + 1}
                setsize={displayIds.length}
                focusable={tabStopId === pinnedBranchRowId(branch)}
                onOpen={() => onCreateWorktreeFromRef(branch, false)}
                onUnpin={() => onToggleBranchPin(branch, false)}
                onKeyDown={(event) => handleBranchKeyDown(branch, event)}
                onFocus={() => setFocusedWtId(pinnedBranchRowId(branch))}
              />
            ))}
            {focusedWorktrees.length > 0 && (
              <div className="wt-subhead" aria-hidden="true">
                <span className="wt-section__label">Working</span>
                <span className="ref-section__count">
                  {focusedWorktrees.length}
                </span>
              </div>
            )}
            {focusedWorktrees.map((worktree) => renderWorktree(worktree))}
            {/* Closed means closed: the row you are on sits directly above
                the disclosure instead of opening it (3b). */}
            {ghostAbove && renderWorktree(ghostWorktree, ghostTag)}
          </div>

          {selectedCount !== null && (
            <div className="wt-selbar">
              <span className="wt-selbar__count">
                {selectedCount} selected
              </span>
              <span style={{ flex: 1 }} />
              <button
                className="wt-selbar__btn wt-selbar__btn--danger"
                onClick={(event) => {
                  event.stopPropagation();
                  onRemoveSelected();
                }}
              >
                Remove
              </button>
              <button
                className="wt-selbar__btn"
                onClick={(event) => {
                  event.stopPropagation();
                  onClearSelected();
                }}
              >
                Clear
              </button>
            </div>
          )}

          {/* Every section heading this repository draws, under one ladder
              (`refitSections`). A plain box, like `.wt-section__body`: the
              treeitems inside still belong to the group above. */}
          <div className="repo-sections" ref={sectionsRef}>
            <RefitSectionsProvider value={refitSections}>
              <SectionHeading className="wt-section__head">
                <button
                  className="wt-section__toggle"
                  aria-expanded={worktreesOpen}
                  {...steppedTooltip(tip, `${worktreesLabel} · ${remaining.length}`)}
                  onClick={(event) => {
                    event.stopPropagation();
                    tip.hide();
                    setWorktreesOpen((open) => !open);
                  }}
                >
                  <span className={`ref-section__chev${worktreesOpen ? " is-open" : ""}`} />
                  <SectionGlyph kind="worktrees" />
                  <span className="wt-section__label">{worktreesLabel}</span>
                  <span className="ref-section__count">{remaining.length}</span>
                </button>
                <span style={{ flex: 1 }} />
                {/* Deliberately the SAME glyph as Fetch in the repo toolbar. The
                    two used to differ by an arc — one arrowhead there, two here —
                    to mark "network" against "re-read local". At 13px, 400px
                    apart, one per panel, nobody decoded that; what actually
                    separates them is this button living under the Worktrees
                    heading, where it can only read as "re-list these", and saying
                    so in its accessible name. Placement was carrying the
                    distinction on its own, so the glyphs converged. */}
                <button
                  type="button"
                  className="wt-refresh"
                  aria-label={`Refresh worktrees for ${repo.name}`}
                  aria-busy={refreshing}
                  /* `disabled` (not `aria-disabled`) used to be set here the
                     instant the button was activated. Chromium blurs an element
                     the moment it becomes disabled, so activating this from the
                     keyboard threw focus back to <body> and the user lost their
                     place in the sidebar mid-refresh (SC 2.4.3). aria-disabled
                     conveys the same state without removing the element from the
                     focus order; the click handler below is what makes it inert. */
                  aria-disabled={refreshing}
                  {...hoverTooltip(tip, REFRESH_WORKTREES_TOOLTIP)}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (refreshing) return;
                    tip.hide();
                    onRefreshWorktrees();
                  }}
                >
                  <RefreshGlyph />
                </button>
                {/* The visible text is the current VALUE ("Recent"), which on its
                    own named this button "Recent" — a name that says nothing about
                    what activating it does (SC 4.1.2). The label states the action
                    and still contains the visible string, so it also satisfies
                    SC 2.5.3 Label in Name for speech input. */}
                <button
                  className="sort-cycle"
                  onClick={(e) => {
                    e.stopPropagation();
                    onCycleSort();
                  }}
                  aria-label={`${
                    SORT_LABEL[customOrder !== undefined ? "custom" : sort]
                  } — cycle worktree sort order`}
                  {...hoverTooltip(tip, "Cycle worktree sort")}
                >
                  {SORT_LABEL[customOrder !== undefined ? "custom" : sort]}
                </button>
              </SectionHeading>

              {worktreesOpen && (
                <div className="wt-section__body">
                  {shownOther.map((worktree) => renderWorktree(worktree))}
                  {ghostWorktree !== undefined && !ghostAbove && (
                    <>
                      {/* aria-hidden like .wt-subhead: only treeitems belong in
                          this group. The ghost's own tag carries the word. */}
                      <div className="wt-ghost-sep" aria-hidden="true">
                        visiting
                      </div>
                      {renderWorktree(ghostWorktree, ghostTag)}
                    </>
                  )}
                  {otherSlice.finished.length > 0 && (
                    <button
                      type="button"
                      className="wt-finished"
                      // Contains the visible "Finished N review…" (SC 2.5.3).
                      aria-label={`Finished ${otherSlice.finished.length}, review…`}
                      {...hoverTooltip(
                        tip,
                        "Clean, and done with: its PR merged or closed, its upstream gone, or already in the default branch"
                      )}
                      onClick={(event) => {
                        event.stopPropagation();
                        tip.hide();
                        openWorktreeBrowser("finished");
                      }}
                    >
                      <span>Finished</span>
                      <span className="wt-finished__count">
                        {otherSlice.finished.length}
                      </span>
                      <span style={{ flex: 1 }} />
                      <span>review…</span>
                    </button>
                  )}
                  {hiddenOtherCount > 0 && (
                    <button
                      type="button"
                      className="ref-view-all wt-view-all"
                      onClick={(event) => {
                        event.stopPropagation();
                        openWorktreeBrowser("all");
                      }}
                    >
                      {/* The repo's linked count, which is the All the tab
                          lands on — pinned rows included. */}
                      View all {wtCount} worktrees…
                    </button>
                  )}

                  <button
                    className="new-wt"
                    onClick={(e) => {
                      e.stopPropagation();
                      onNewWorktree();
                    }}
                  >
                    <PlusGlyph /> New worktree
                  </button>
                </div>
              )}

              <RepoRefsSections
                onLocateTag={onLocateTag}
                onFork={onForkRepo}
                onCleanUpBranches={onCleanUpBranches}
                browserRequest={refsBrowserRequest}
                onBrowserRequestHandled={clearRefsBrowserRequest}
                repo={repo}
                now={now}
                // Only when the working target lives in THIS repo. That is what
                // keeps the current-branch marker unique across the window while
                // "occupied" stays per-repo.
                focusedWorktree={
                  repo.worktrees.find((w) => w.id === selectedWorktreeId) ?? null
                }
                // Revealing selects the row; one outside the six ghosts in
                // rather than opening the disclosure (3c).
                onRevealWorktree={onRevealWorktree}
                onPruneWorktrees={onPruneWorktrees}
                onRemoveWorktree={onRemoveWorktree}
                onCreateWorktree={onCreateWorktreeFromRef}
                onBranches={keepRefBranches}
              />
            </RefitSectionsProvider>
          </div>
        </div>
      )}
      {after}
      {tip.tooltipNode}
    </div>
  );
}
