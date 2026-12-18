import { dispatch } from "../../lib/pwrgit";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject
} from "react";
import type {
  CloneRepository,
  TagSummary,
  Lens,
  OpenChangeRequest,
  Profile,
  Repo,
  Worktree,
  WorktreeSort
} from "@pwrgit/shared";
import { duplicateCheckouts } from "@pwrgit/shared";
import { announce, mountLiveRegion, movedMessage } from "../../lib/announce";
import { useProjectCard, type ConsolidateRequest, type ProjectCardTrigger } from "./ProjectCard";
// Opened rarely, so these load on first use: their code stays out of the
// renderer's entry chunk, whose top-level bytecode has a budget
// (docs/renderer-bytecode.md).
const ConsolidateDialog = lazy(() =>
  import("./ConsolidateDialog").then((module) => ({ default: module.ConsolidateDialog }))
);
const RemoveRepositoryDialog = lazy(() =>
  import("./RemoveRepositoryDialog").then((module) => ({
    default: module.RemoveRepositoryDialog
  }))
);
import type { ReadState } from "../../state/readState";
import type {
  RemoveWorktreesOptions,
  RemoveWorktreesOutcome
} from "../../state/useRepoTree";
import { copyText } from "../../lib/copyText";
import {
  currentPlatform,
  hasPrimaryModifier
} from "../../lib/platform";
import {
  hoverTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";
import { useRelativeClock } from "../../lib/useRelativeClock";
import {
  hasPendingFitLadders,
  useScrollportFitLadders
} from "../../lib/useFitLadder";
import { samePayload } from "../../lib/samePayload";
import { ContextMenu, type MenuItem } from "../shell/ContextMenu";
import { forkMenuLabel, worktreeMenuItems } from "../shell/worktree-menu-items";
import { openResetToRemote } from "../graph/reset-to-remote";
import { openSparseCheckout } from "../graph/sparse-checkout";
import { ReadError } from "../shell/ReadError";
import {
  parseFocusVisits,
  recordFocusVisit,
  type FocusVisits
} from "./focus-visits";
import { forkSeedFromOrigin, forkSeedFromRepo } from "./fork-dialog";
import { forkPrepareRequest } from "./fork-prepare";
import { useForgeNaming } from "../../state/useForgeNaming";
import { LensFilter } from "./LensFilter";
import { NewWorktreeModal } from "./NewWorktreeModal";
import { ProfileChip } from "./ProfileChip";
import { RepoRow } from "./RepoRow";
import { PinIcon } from "./WorktreeRow";
import { LiveSidebarToolbar } from "./SidebarToolbar";
import { settleSidebarReveal, useSidebarReveal } from "./sidebar-reveal";
import {
  applySidebarAnchor,
  hasSidebarAnchor,
  keepSidebarAnchorForSelection,
  releaseSidebarAnchor,
  sidebarAnchorHeld,
  trackSidebarAnchors
} from "./sidebar-anchor";
import {
  RepoIndex,
  stickyLineOf,
  type RepoIndexGroup,
  type RepoIndexReorder
} from "./RepoIndex";
import {
  jumpScrollPlan,
  readRepoIndexEnabled,
  repoIndexFit,
  repoIndexMenuHint,
  spacerIsOffscreen,
  writeRepoIndexEnabled,
  type RepoIndexFit
} from "./repo-index";
import { BulkSyncDialog } from "./BulkSyncDialog";
import { FIRST_RUN_MINIMIZE_MS } from "./bulk-sync-prefs";
import { useBulkSyncRun } from "./useBulkSyncRun";
import { useSyncMenuSettings } from "./useTagCheckAfterSync";
import { MaintenanceDialog } from "./MaintenanceDialog";
import { useReopenMaintenanceAfterReload } from "./maintenance-attach";
import { useClonesOffer } from "./clones-offer";
import { CLONES_ONLY_PLAN } from "./MaintenancePlan";
import { HiddenReposButton } from "./HiddenReposButton";
import { hiddenToast } from "./remove-repo-view";
import { showErrorToast, showInfoToast } from "../../lib/toast";
import { unhideRepo } from "../../state/useHiddenRepos";
import {
  DEFAULT_LENS,
  filterReposByLens,
  FOCUS_REPO_LIMIT,
  focusedAndRecentRepos,
  focusedRepoPage,
  focusReasonForRepo,
  groupReposByRoot,
  splitPins,
  type RepoGroup,
  LENS_EMPTY_COPY,
  LENSES,
  lensCounts,
  movePin,
  pinsFirst,
  repoLeads,
  SORT_CYCLE,
  type SelectionModifiers
} from "./repo-view";
import { useHoverStableOrder } from "./useHoverStableOrder";
import { useAutomaticSyncPauses } from "./useAutomaticSyncPauses";
import { useListReorder, type ListReorder } from "./useListReorder";
import { FinishedAfterDaysContext, useFinishedAfterDaysSetting } from "./finished-after";
import { useChangeRequestSelection } from "../change-request/change-request-selection";
import {
  neighbourOf,
  primaryUnlessHeld,
  removableIds,
  selectionHolder,
  useWorktreeBatch
} from "./worktree-batch";

/** The Pinned group's `root`, when the tree is grouped by folder. Not a path. */
const PINNED_GROUP = "\u0000pinned";
/** The seam's id as a drop target. Not a repository id. */
const PIN_SEAM = "\u0000pin-seam";
/** The ghost Pin slot's id as a drop target. Not a repository id. */
const PIN_SLOT = "\u0000pin-slot";
/** A drop target's half of `rowProps`: the seam and the Pin slot take drops
 *  and are never dragged. */
function dropOnly(props: ReturnType<ListReorder["rowProps"]>) {
  const { onDragOver, onDragLeave, onDrop } = props;
  return {
    ...(onDragOver === undefined ? {} : { onDragOver }),
    ...(onDragLeave === undefined ? {} : { onDragLeave }),
    ...(onDrop === undefined ? {} : { onDrop })
  };
}
/** Distinguishes repo drags from worktree drags (see useListReorder). */
const REPO_MIME = "application/x-pwrgit-repo";

/**
 * The lens survives a restart (and an HMR remount) so the app reopens on the
 * view you were actually working in — landing back on Focused every launch means
 * re-picking Pinned by hand each time.
 */
const LENS_KEY = "pwrgit.lens";

function readFocusVisits(key: string): FocusVisits {
  try {
    return parseFocusVisits(window.localStorage.getItem(key));
  } catch {
    return {};
  }
}

/** The remembered lens, or null when the user has never picked one — which is
 *  a different thing from having picked the default, and is what decides where
 *  a first run lands (see the landing effect below). */
function readStoredLens(): Lens | null {
  try {
    const stored = window.localStorage.getItem(LENS_KEY);
    // Recent was the pre-Focus default. It showed every repo, so retaining that
    // name would preserve neither its old semantics nor a useful preference.
    if (stored === "Recent") return "Focused";
    // Names ship in the store, so a renamed or dropped lens can come back from
    // an older install — fall back rather than filter by a lens that is gone.
    if (stored !== null && (LENSES as string[]).includes(stored)) {
      return stored as Lens;
    }
  } catch {
    // ignore private-mode failures
  }
  return null;
}

/** The repo tree, named so the lens switch can point `aria-controls` at it. */
const REPO_TREE_ID = "sidebar-repo-tree";

type ContextState = { x: number; y: number; repo: Repo; targets: Worktree[] };
type OptionsState = { x: number; y: number };
type NewWorktreeState = {
  repo: Repo;
  initialBranch?: string;
  initialNewBranch?: boolean;
  startPoint?: string;
  /** The open PR whose head this is, when it came from the PR section. */
  changeRequest?: OpenChangeRequest;
};

export function Sidebar({
  profiles,
  activeProfile,
  profileLoadState,
  onRetryProfiles,
  onSwitchProfile,
  repos,
  repoLoadState,
  onRetryRepos,
  selectedWorktreeId,
  onLocateTag,
  onSelectWorktree,
  onSetRepoPin,
  onSetWorktreePin,
  onSetBranchPin,
  onRemoveWorktree,
  onRemoveWorktrees,
  onCreateWorktree,
  onPersistOrder,
  onPersistRepoOrder,
  refreshingRepoIds,
  onRefreshRepo,
  onRefreshPullRequest,
  onCloneRepo,
  onForkRepo,
  onForkCheckout,
  onOpenRepoSetup,
  onAddFolder,
  onFindRepositories,
  onRescanFolders,
  onExpandRepo,
  onNewProfile,
  onManageProfile,
  platform = currentPlatform()
}: {
  profiles: Profile[];
  activeProfile: Profile | null;
  profileLoadState: ReadState;
  onRetryProfiles: () => void;
  onSwitchProfile: (profileId: string) => void;
  repos: Repo[];
  repoLoadState: ReadState;
  onRetryRepos: () => void;
  selectedWorktreeId: string | null;
  onLocateTag?: ((repoId: string, tag: TagSummary) => void) | undefined;
  onSelectWorktree: (repo: Repo, worktree: Worktree) => void;
  onSetRepoPin: (repoId: string, pinned: boolean) => void;
  onSetWorktreePin: (worktreeId: string, pinned: boolean) => void;
  onSetBranchPin: (repoId: string, branch: string, pinned: boolean) => void;
  onRemoveWorktree: (worktreeId: string) => void;
  onRemoveWorktrees: (
    worktreeIds: string[],
    options?: RemoveWorktreesOptions
  ) => Promise<RemoveWorktreesOutcome>;
  onCreateWorktree: (
    repoId: string,
    branch: string,
    newBranch: boolean,
    startPoint?: string
  ) => Promise<string | null>;
  onPersistOrder: (repoId: string, orderedIds: string[]) => void;
  onPersistRepoOrder: (orderedRepoIds: string[]) => void;
  refreshingRepoIds: Set<string>;
  onRefreshRepo: (repo: Repo) => void;
  onRefreshPullRequest: (repoId: string, branch: string) => void;
  onCloneRepo: () => void;
  /** Open the fork-and-clone dialog. Carries the repository the sidebar had
   *  selected, so the dialog opens on it rather than on an empty search box —
   *  null when nothing is selected, or when neither its identity nor its
   *  `origin` names a forge. `checkout` is the row the seed was read from, so
   *  the dialog can offer to fork that checkout in place instead of cloning a
   *  second copy; null whenever `seed` is. */
  onForkRepo: (seed: CloneRepository | null, checkout: Repo | null) => void;
  /** Fork the repository a row is about and re-point that checkout at the
   *  fork. Distinct from `onForkRepo`, which starts from a search and ends in
   *  a new clone: this one starts from a repo already on disk. */
  onForkCheckout: (repo: Repo) => void;
  onOpenRepoSetup?: (repo: Repo) => void;
  onAddFolder: () => void;
  /** Add ▾ → Find repositories…. */
  onFindRepositories?: () => void;
  onRescanFolders?: () => void;
  onExpandRepo: (repoId: string) => void;
  onNewProfile: () => void;
  onManageProfile: () => void;
  /** Explicit only in deterministic platform component tests. */
  platform?: string;
}) {
  const now = useRelativeClock();
  const finishedAfterDays = useFinishedAfterDaysSetting();
  // The reorder gestures announce through a shared live region. Put it in the
  // DOM now, while nothing is being said, so the screen reader has registered
  // it long before the first ⌘⇧↑/↓ — see lib/announce.
  useEffect(mountLiveRegion, []);
  /** One card for the sidebar's own chrome — the search hint, the action
   *  buttons, the options kebab and the folder-group heads. The rows below
   *  own theirs, since each is its own component. */
  const tip = useViewportTooltip();
  const [storedLens] = useState(readStoredLens);
  const [lens, setLens] = useState<Lens>(storedLens ?? DEFAULT_LENS);
  const [showAllFocused, setShowAllFocused] = useState(false);
  // Whether this window's landing lens is settled. A remembered pick settles it
  // outright; otherwise the effect below decides once the first repo list is in.
  const landedRef = useRef(storedLens !== null);
  // Only an explicit pick is worth remembering. The reveal effect below also
  // calls setLens, to widen a lens that would hide the row it is scrolling to
  // — persisting that would let one ⌘K jump into an unpinned repo retire the
  // lens the user actually chose.
  const chooseLens = useCallback((next: Lens) => {
    landedRef.current = true;
    setLens(next);
    if (next === "Focused") setShowAllFocused(false);
    try {
      window.localStorage.setItem(LENS_KEY, next);
    } catch {
      // ignore private-mode/quota failures
    }
  }, []);
  const focusVisitsKey = `pwrgit.focusVisits.${activeProfile?.id ?? "none"}`;
  const [focusVisitStore, setFocusVisitStore] = useState<{
    key: string;
    visits: FocusVisits;
  }>(() => ({
    key: focusVisitsKey,
    visits: readFocusVisits(focusVisitsKey)
  }));
  useEffect(() => {
    setFocusVisitStore((current) => {
      if (current.key === focusVisitsKey) return current;
      return {
        key: focusVisitsKey,
        visits: readFocusVisits(focusVisitsKey)
      };
    });
  }, [focusVisitsKey]);
  const focusVisits =
    focusVisitStore.key === focusVisitsKey
      ? focusVisitStore.visits
      : readFocusVisits(focusVisitsKey);

  const recordedSelection = useRef<string | null>(null);

  // Selection is the clearest "I work here" signal. Keep it per profile and
  // bounded; repo pins and Git activity remain durable in SQLite as before.
  useEffect(() => {
    if (selectedWorktreeId === null) { recordedSelection.current = null; return; }
    if (
      !repos.some((repo) =>
        repo.worktrees.some((worktree) => worktree.id === selectedWorktreeId)
      )
    ) {
      return;
    }
    const selectionKey = `${focusVisitsKey}:${selectedWorktreeId}`;
    if (recordedSelection.current === selectionKey) return;
    recordedSelection.current = selectionKey;
    if (activeProfile) void dispatch("navigation:record", {
      profileId: activeProfile.id, selectedWorktreeId, visits: readFocusVisits(focusVisitsKey)
    });
    setFocusVisitStore((current) => {
      const base =
        current.key === focusVisitsKey
          ? current.visits
          : readFocusVisits(focusVisitsKey);
      const visits = recordFocusVisit(base, selectedWorktreeId, Date.now());
      try {
        window.localStorage.setItem(focusVisitsKey, JSON.stringify(visits));
      } catch {
        // Ignore private-mode/quota failures; the in-memory visit still works.
      }
      return { key: focusVisitsKey, visits };
    });
  }, [focusVisitsKey, repos, selectedWorktreeId]);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [sortByRepo, setSortByRepo] = useState<Record<string, WorktreeSort>>({});
  const [orderByRepo, setOrderByRepo] = useState<Record<string, string[]>>({});
  const [newWorktree, setNewWorktree] = useState<NewWorktreeState | null>(null);
  /** The maintenance dialog, and — when the refs browser opened it — the one
   *  repository it reviews, or the Prune worktrees tab it opens on. Prune
   *  has no repository scope; it reviews the whole profile. */
  const [maintenance, setMaintenance] = useState<
    | { repo?: { id: string; name: string }; worktrees?: true; clonesOnly?: true }
    | null
  >(null);
  useReopenMaintenanceAfterReload(activeProfile?.id, () => setMaintenance((old) => old ?? {}));
  // The one-time Clones offer. Accepting runs Combined with only Clones; a
  // dialog already open is left as it is rather than remounted (which would
  // cancel whatever it is running).
  useClonesOffer(activeProfile?.id, () => setMaintenance((old) => old ?? { clonesOnly: true }));
  /** The repository the Remove review is open on. */
  const [removing, setRemoving] = useState<Repo | null>(null);
  /** The consolidate dialog's request: from the project card or the menu. */
  const [consolidating, setConsolidating] = useState<ConsolidateRequest | null>(null);
  // Other checkouts of each project, by root commit: one pass over the list
  // the sidebar already holds, and a row's array only changes when its own
  // pairing does, so the memoized rows stay put (`duplicateCheckouts`).
  const duplicatesRef = useRef<ReadonlyMap<string, readonly string[]>>(new Map());
  const duplicates = useMemo(() => {
    const next = duplicateCheckouts(repos, duplicatesRef.current);
    duplicatesRef.current = next;
    return next;
  }, [repos]);
  const projectCard = useProjectCard({
    repos,
    platform,
    onJump: (repoId) => jumpToCheckout(repoId),
    onConsolidate: setConsolidating
  });
  const changeRequestKey = useChangeRequestSelection().selectedKey;
  // ⌘/Shift-click batch: see worktree-batch.ts.
  const batch = useWorktreeBatch({ repos, selectedWorktreeId, changeRequestKey });
  const holderRepoId = selectionHolder(repos, selectedWorktreeId, changeRequestKey);
  const [ctx, setCtx] = useState<ContextState | null>(null);
  const [options, setOptions] = useState<OptionsState | null>(null);
  const optionsTriggerRef = useRef<HTMLButtonElement>(null);
  const [groupByFolder, setGroupByFolder] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("pwrgit.groupByFolder") !== "0";
    } catch {
      return true;
    }
  });
  useEffect(() => {
    try {
      window.localStorage.setItem(
        "pwrgit.groupByFolder",
        groupByFolder ? "1" : "0"
      );
    } catch {
      // ignore private-mode/quota failures
    }
  }, [groupByFolder]);
  const [repoIndexEnabled, setRepoIndexEnabled] = useState(readRepoIndexEnabled);

  // Seed the drag order from persisted custom_order for repos not yet
  // reordered this session.
  useEffect(() => {
    setOrderByRepo((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const repo of repos) {
        if (repo.id in next) continue;
        if (repo.worktrees.some((w) => w.order !== undefined)) {
          next[repo.id] = repo.worktrees
            .slice()
            .sort(
              (a, b) =>
                (a.order ?? Number.MAX_SAFE_INTEGER) -
                (b.order ?? Number.MAX_SAFE_INTEGER)
            )
            .map((w) => w.id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [repos]);

  // The selected worktree must always be findable in the tree: when selection
  // arrives from outside the sidebar (⌘K/⌘F search pick), expand its repo and
  // scroll the row into view once it has rendered. pendingReveal makes the
  // scroll wait for the expansion render; the ref-guard keeps ordinary repo
  // refreshes from yanking the list back to the selection.
  const pendingRevealRef = useRef<string | null>(null);
  // Seeded with the selection we mount with, not null: a remount (HMR, or a
  // reload that keeps App's selection) is not a fresh pick, and treating it as
  // one would widen the lens below and overwrite the persisted choice.
  const lastRevealedRef = useRef<string | null>(selectedWorktreeId);
  /**
   * Make a repo's row findable: widen a lens that hides it, and expand it.
   * Shared by the selection reveal below and a toast chip's reveal further
   * down, so the two cannot drift on what "show this repo" does.
   *
   * A lens the repo doesn't pass would hide the row about to be scrolled to,
   * leaving it real but invisible — a ⌘K pick or a freshly created worktree
   * lands nowhere. Widen to Focused, whose first rule is the current
   * selection, rather than dropping the user into the exhaustive index.
   */
  const showRepoRow = (repo: Repo): void => {
    if (
      filterReposByLens([repo], lens, now, {
        selectedWorktreeId,
        visits: focusVisits
      }, finishedAfterDays).length === 0
    ) {
      setLens("Focused");
    }
    if (!expanded.has(repo.id)) {
      setExpanded((prev) => new Set(prev).add(repo.id));
      onExpandRepo(repo.id); // lazy badge/state compute, like a manual expand
    }
  };
  useEffect(() => {
    if (selectedWorktreeId === null) return;
    if (lastRevealedRef.current === selectedWorktreeId) return;
    lastRevealedRef.current = selectedWorktreeId;
    const repo = repos.find((r) =>
      r.worktrees.some((w) => w.id === selectedWorktreeId)
    );
    if (repo === undefined) return;
    pendingRevealRef.current = selectedWorktreeId;
    showRepoRow(repo);
  }, [
    selectedWorktreeId,
    repos,
    expanded,
    lens,
    now,
    onExpandRepo,
    focusVisits
  ]);
  useEffect(() => {
    const id = pendingRevealRef.current;
    if (id === null) return;
    // A row held by the anchor (the one the jump was made from, or the one
    // Back is returning to) owns the scroll. Revealing the selection too
    // would move that row out from under the pointer.
    if (sidebarAnchorHeld()) {
      pendingRevealRef.current = null;
      return;
    }
    const el = document.querySelector(`[data-wt-id="${id}"]`);
    if (el === null) return; // not rendered yet — retry after the next render
    pendingRevealRef.current = null;
    el.scrollIntoView({ block: "nearest" });
  });

  // Keep the reader's place across a selection change: see sidebar-anchor.ts.
  // Both run before paint, in this order, after every render — a ghost row
  // or a re-ranked Working block inserted above the held row is compensated
  // in the same frame it appears.
  const listRef = useRef<HTMLDivElement>(null);
  const flushSidebarFits = useScrollportFitLadders(listRef);
  useEffect(() => {
    const list = listRef.current;
    return list === null ? undefined : trackSidebarAnchors(list);
  }, []);
  useLayoutEffect(() => {
    if (selectedWorktreeId !== null) keepSidebarAnchorForSelection();
  }, [selectedWorktreeId]);
  useLayoutEffect(() => {
    // A commit can change the scrollbar before ResizeObserver runs. Only flush
    // synchronously when an anchor needs settled heights or a ladder already
    // queued work; ResizeObserver still catches scrollbar-width changes before
    // paint without forcing a scrollport layout read on unrelated commits.
    const anchored = hasSidebarAnchor();
    if (anchored || hasPendingFitLadders()) {
      flushSidebarFits();
    }
    if (anchored) {
      applySidebarAnchor(listRef.current);
    }
  });

  // ---- Repository index (RepoIndex.tsx, repo-index.ts) ----
  // A jump puts a repository's block at the top of the readable area and
  // opens it. A repository near the end cannot get there on its own, so the
  // list grows a blank tail of exactly the missing height; the tail is dropped
  // once it scrolls out of view, which moves nothing on screen.
  const spacerRef = useRef<HTMLDivElement>(null);
  const pendingJumpRef = useRef<string | null>(null);
  const scrollRepoToTop = (repoId: string): void => {
    const list = listRef.current;
    const spacer = spacerRef.current;
    if (list === null || spacer === null) return;
    const place = (): number | null => {
      flushSidebarFits();
      const row =
        [...list.querySelectorAll<HTMLElement>(".repo-row[data-repo-id]")].find(
          (el) => el.dataset["repoId"] === repoId
        ) ?? null;
      if (row === null) return null;
      // The block, not the sticky header: a stuck header reports where it is
      // stuck, not where its repository starts.
      const block = row.closest<HTMLElement>(".repo-block") ?? row;
      const group = block.closest(".repo-group");
      const plan = jumpScrollPlan({
        scrollTop: list.scrollTop,
        blockTop:
          block.getBoundingClientRect().top - list.getBoundingClientRect().top,
        line: group === null ? 0 : stickyLineOf(group as HTMLElement),
        scrollHeight: list.scrollHeight,
        clientHeight: list.clientHeight,
        spacerHeight: spacer.offsetHeight
      });
      if (plan.spacerHeight !== spacer.offsetHeight) {
        spacer.style.height = `${plan.spacerHeight}px`;
      }
      list.scrollTop = plan.scrollTop;
      return list.scrollTop;
    };
    const landed = place();
    if (landed === null) return;
    // One more look a frame later — a font or a lazily drawn section above can
    // still settle — unless the reader has scrolled since.
    window.requestAnimationFrame(() => {
      if (list.scrollTop === landed) place();
    });
  };
  /** The card's "Also checked out at" row: jump when the lens lists that
   *  checkout, otherwise select its primary worktree, which brings it in. */
  const jumpToCheckout = (repoId: string): void => {
    if (filtered.some((r) => r.id === repoId)) {
      jumpToRepo(repoId);
      return;
    }
    const repo = repos.find((r) => r.id === repoId);
    const primary = repo?.worktrees.find((w) => w.isPrimary) ?? repo?.worktrees[0];
    if (repo !== undefined && primary !== undefined) onSelectWorktree(repo, primary);
  };
  const jumpToRepo = (repoId: string): void => {
    const repo = filtered.find((r) => r.id === repoId);
    if (repo === undefined) return;
    releaseSidebarAnchor();
    // Tab from the index lands on the repository just jumped to.
    setFocusedRepoId(repoId);
    // A name in the index selects the way its tree row does: the selection
    // moves to the repository's primary worktree unless it is already in
    // that repository. A jump that only scrolled left the old repository
    // drawn selected beside the one just picked, which read as two
    // selections at once. The jump owns the scroll, so the selection's own
    // reveal stands down: it would pull a primary row drawn below the fold
    // into view and move the repository off the top.
    const selected = selectPrimaryUnlessHeld(repo);
    if (selected !== null) lastRevealedRef.current = selected;
    if (expanded.has(repoId)) {
      scrollRepoToTop(repoId);
      return;
    }
    // The scroll waits for the opened block to render.
    pendingJumpRef.current = repoId;
    setExpanded((prev) => new Set(prev).add(repoId));
    onExpandRepo(repoId);
  };
  useLayoutEffect(() => {
    const id = pendingJumpRef.current;
    if (id === null) return;
    pendingJumpRef.current = null;
    scrollRepoToTop(id);
  });
  useEffect(() => {
    const list = listRef.current;
    if (list === null) return undefined;
    const onScroll = (): void => {
      const spacer = spacerRef.current;
      if (spacer === null || spacer.offsetHeight === 0) return;
      if (
        spacerIsOffscreen(
          spacer.getBoundingClientRect().top,
          list.getBoundingClientRect().bottom
        )
      ) {
        spacer.style.height = "";
      }
    };
    list.addEventListener("scroll", onScroll, { passive: true });
    return () => list.removeEventListener("scroll", onScroll);
  }, []);

  const clearSel = batch.clear;

  const focusContext = { selectedWorktreeId, visits: focusVisits };
  const { focused, recent } = useMemo(
    () =>
      focusedAndRecentRepos(repos, { selectedWorktreeId, visits: focusVisits }, now),
    [focusVisits, now, repos, selectedWorktreeId]
  );
  const counts = lensCounts(repos, now, focusContext, focused, finishedAfterDays);
  const {
    tagCheckAfterSync,
    setTagCheckAfterSync,
    syncForksOnBulkPull,
    setSyncForksOnBulkPull
  } = useSyncMenuSettings();
  const bulk = useBulkSyncRun({
    profileId: activeProfile?.id ?? null,
    repos,
    recentRepos: recent
  });
  // Scheduled-sync pauses main recorded for this profile: the row's badge and
  // menu, and the one alert when a pause first lands.
  const syncPauses = useAutomaticSyncPauses(activeProfile?.id ?? null);
  // The run a progress report belongs to; the hook drops any other's.
  const bulkRunKey = bulk.run?.key ?? -1;
  // Where a window with no remembered lens lands, decided once — the first
  // time repos actually arrive, because until then every count is 0 and
  // "empty" and "not read yet" look identical.
  //
  // A fresh profile starts in DEFAULT_LENS (All): its worktree state is
  // computed lazily per repo, so Focused/Behind/Stale are empty by
  // construction and a new user who added their folders landed in a blank
  // list with four blank lenses behind it. A returning user whose persisted
  // state already fills Focused still opens there, which is the lens this
  // sidebar is designed around.
  //
  // The trigger is a non-empty list, NOT a settled read state. `repoLoadState`
  // reports "ready" before this window has a profile at all — useRepoTree
  // resolves a null profile id to an empty list — and that ready arrives
  // first, so gating on it settled the landing against an empty tree every
  // time and no one was ever promoted. Waiting on a profile instead does not
  // fix it either: child effects run before the parent's, so this would still
  // read the stale "ready" in the commit that delivers the profile. A repo in
  // hand is unambiguous. A profile that genuinely holds none simply never
  // settles, which costs nothing — All is where it already is.
  useEffect(() => {
    if (landedRef.current) return;
    if (repos.length === 0) return;
    landedRef.current = true;
    if (counts.Focused > 0) setLens("Focused");
  }, [repos.length, counts.Focused]);
  const lensRepos = lens === "Focused"
    ? pinsFirst(focused)
    : filterReposByLens(repos, lens, now, focusContext, finishedAfterDays);
  // Selecting a worktree makes its repo `current` — rank 0 of the Focus ladder
  // — so without this the row the user just clicked would leave from under the
  // cursor. The lens keeps answering the question; the answer is only *shown*
  // once the pointer is off the list. The held focus context travels down to
  // RepoRow so an expanded repo's Working section can't re-partition while the
  // list around it is being held still either.
  const held = useHoverStableOrder({
    scope: `${activeProfile?.id ?? "none"}:${lens}`,
    ids: lensRepos.map((repo) => repo.id),
    context: focusContext
  });
  // Only pay for the remap when the held order actually differs from the one
  // just computed — the pointer is off the sidebar for most of the app's life,
  // and there `held.ids` IS `lensRepos`'s order.
  const allFiltered = held.holding
    ? (() => {
        const byId = new Map(lensRepos.map((repo) => [repo.id, repo]));
        return held.ids.flatMap((id) => {
          const repo = byId.get(id);
          return repo === undefined ? [] : [repo];
        });
      })()
    : lensRepos;
  const focusedPage = focusedRepoPage(allFiltered, showAllFocused);
  // Pins lead, in their one order, then the lens's own (design: Pinned Repos
  // Lead Every Lens, turn 2). `filterReposByLens` already answers that way;
  // split again here because a held order predates a star pressed under the
  // pointer, and a pin must cross the seam at once: the star is how you ask.
  const { pins: shownPins, rest: shownRest } = splitPins(
    lens === "Focused" ? focusedPage.repos : allFiltered
  );
  const filtered = [...shownPins, ...shownRest];
  const shownPinIds = new Set(shownPins.map((repo) => repo.id));
  const hiddenFocused = lens === "Focused" ? focusedPage.hidden : 0;
  const showFocusNote =
    lens === "Focused" &&
    repos.length > 0 &&
    repoLoadState.status !== "loading";
  /** What "Fork…" should open on: the repository holding the current
   *  selection. Computed here rather than in App because the sidebar is what
   *  owns the notion of a selected row. */
  const selectedRepo = useMemo(
    () =>
      repos.find((repo) =>
        repo.worktrees.some((worktree) => worktree.id === selectedWorktreeId)
      ),
    [repos, selectedWorktreeId]
  );
  const forgeNaming = useForgeNaming();
  /** One open at a time: the origin fallback awaits a `git remote -v`, and a
   *  double click inside that window would otherwise open the dialog twice. */
  const openingFork = useRef(false);
  /**
   * Seed from the identity when there is one, and from `origin` when there is
   * not.
   *
   * Identity-only was the bug: a repository added since the window mounted
   * has no identity until something asks the forge, so pressing Fork… with it
   * selected opened on an empty search — while `origin` named the repository
   * the whole time. The identity refresh fired alongside is what makes the
   * sidebar's own marks catch up; the dialog does not wait on it, because its
   * preflight asks the same forge the same question the moment it opens.
   */
  const openFork = async (): Promise<void> => {
    if (openingFork.current) return;
    const repo = selectedRepo;
    if (repo === undefined) {
      onForkRepo(null, null);
      return;
    }
    const known = forkSeedFromRepo(repo);
    if (known !== null) {
      onForkRepo(known, repo);
      return;
    }
    openingFork.current = true;
    try {
      void dispatch("repo:refreshIdentities", {
        profileId: repo.profileId,
        repoIds: [repo.id]
      });
      const remotes = await dispatch("repo:remotes", { repoId: repo.id });
      const seed = remotes.ok
        ? forkSeedFromOrigin(remotes.value, forgeNaming.overrides)
        : null;
      onForkRepo(seed, seed === null ? null : repo);
    } finally {
      openingFork.current = false;
    }
  };
  /** Ask for Fork…'s first frame as the Add menu opens, so the click finds
   *  it answered (main shares one answer between the two). Only for a seed
   *  known without a `git remote -v`; the origin fallback waits for the
   *  click. */
  const prewarmFork = (): void => {
    if (activeProfile === null) return;
    const repo = selectedRepo;
    const seed = repo === undefined ? null : forkSeedFromRepo(repo);
    if (repo !== undefined && seed === null) return;
    void dispatch(
      "repo:forkDialogPrepare",
      forkPrepareRequest(activeProfile.id, seed, seed === null ? null : repo ?? null)
    );
  };
  const filteredIds = filtered.map((repo) => repo.id);

  // Whether the index fits: the sidebar's width past the tree's floor, against
  // the measured width of the index's shortest useful truncation (the probe,
  // which carries the index's own font and min-width). Only the shown/hidden
  // answer is React state; the width cap is written straight to a custom
  // property, so dragging the sidebar's edge re-renders nothing.
  const asideRef = useRef<HTMLElement>(null);
  const indexProbeRef = useRef<HTMLSpanElement>(null);
  const fitInputs = useRef({ enabled: repoIndexEnabled, repoCount: filtered.length });
  fitInputs.current = { enabled: repoIndexEnabled, repoCount: filtered.length };
  /** A repository's menu, asked for from its name in the index. The tree row
   *  draws it (its own menu), so the index never lists verbs of its own. */
  const [indexMenu, setIndexMenu] = useState<{
    repoId: string;
    x: number;
    y: number;
    trigger: HTMLElement | null;
  } | null>(null);
  const closeIndexMenu = useCallback(() => setIndexMenu(null), []);
  // A row that leaves the list takes its menu with it, without onClose: drop
  // the request too, or the menu would reopen when the repository returns.
  if (indexMenu !== null && !filtered.some((repo) => repo.id === indexMenu.repoId)) {
    setIndexMenu(null);
  }
  const [indexFit, setIndexFit] = useState<RepoIndexFit>({
    shown: false,
    reason: "narrow"
  });
  const measureIndexFit = useCallback((): void => {
    const aside = asideRef.current;
    const probe = indexProbeRef.current;
    if (aside === null || probe === null) return;
    const fit = repoIndexFit({
      ...fitInputs.current,
      sidebarWidth: aside.getBoundingClientRect().width,
      minWidth: probe.getBoundingClientRect().width
    });
    if (fit.shown) aside.style.setProperty("--repo-index-max", `${fit.maxWidth}px`);
    // Only shown/hidden and the reason matter here; maxWidth is the CSS var.
    const key = (f: RepoIndexFit): string => (f.shown ? "shown" : f.reason);
    setIndexFit((prev) => (key(prev) === key(fit) ? prev : fit));
  }, []);
  useLayoutEffect(measureIndexFit, [
    measureIndexFit,
    repoIndexEnabled,
    filtered.length
  ]);
  useEffect(() => {
    const aside = asideRef.current;
    const probe = indexProbeRef.current;
    if (aside === null || probe === null || typeof ResizeObserver !== "function") {
      return undefined;
    }
    // The probe resizes with the text-size axis, the aside with its edge.
    const observer = new ResizeObserver(measureIndexFit);
    observer.observe(aside);
    observer.observe(probe);
    return () => observer.disconnect();
  }, [measureIndexFit]);

  const roots = activeProfile?.roots ?? [];
  const canGroup = roots.length > 1;
  const grouped = groupByFolder && canGroup;
  // Grouped, the pins leave their folders for a Pinned group above them, so
  // "pins lead" holds there too and the pins stay one list (turn 4a).
  const groups: RepoGroup[] = !grouped
    ? []
    : [
        ...(shownPins.length === 0
          ? []
          : [{ root: PINNED_GROUP, label: "Pinned", repos: shownPins }]),
        ...groupReposByRoot(shownRest, roots)
      ];
  // Built only while the column is drawn: it scans every worktree.
  const indexSource = grouped
    ? groups.map((g) => ({ key: g.root || "__other", label: g.label, repos: g.repos }))
    : [{ key: "__all", label: null, repos: filtered }];
  const indexGroups: RepoIndexGroup[] = !indexFit.shown
    ? []
    : indexSource.map(({ key, label, repos: groupRepos }) => ({
        key,
        label,
        entries: groupRepos.map((repo) => ({
          id: repo.id,
          name: repo.name,
          containsSelection: repo.id === holderRepoId,
          pinned: shownPinIds.has(repo.id),
          ...(syncPauses.pauses.has(repo.id) ? { syncPaused: true } : {}),
          ...(duplicates.has(repo.id)
            ? { otherCheckouts: duplicates.get(repo.id)?.length ?? 0 }
            : {})
        }))
      }));

  // What a drop does, as PwrAgnt's project index (`directory-pin-drop.ts`):
  // among the pins it moves one; an unpinned repository dropped on a pin, or
  // on the seam, is pinned there; a pin dropped on or below the seam is
  // unpinned. Two unpinned repositories have nothing to say to each other:
  // the rest is in the lens's order.
  const repoDrag = useListReorder({
    mime: REPO_MIME,
    canDrop: (dragId, targetId) =>
      targetId === PIN_SEAM ||
      targetId === PIN_SLOT ||
      shownPinIds.has(targetId) ||
      shownPinIds.has(dragId),
    onCommit: (dragId, targetId, position) => {
      // A drag leaves the ids untouched and only moves them, so the held order
      // would silently undo the drop the user just made.
      held.release();
      if (targetId === PIN_SLOT) {
        onSetRepoPin(dragId, true);
        return;
      }
      const dragPinned = shownPinIds.has(dragId);
      if (shownPinIds.has(targetId)) {
        if (!dragPinned) onSetRepoPin(dragId, true);
        onPersistRepoOrder(movePin(repos, dragId, targetId, position));
        return;
      }
      if (dragPinned) {
        onSetRepoPin(dragId, false);
        return;
      }
      // An unpinned repository on the seam itself joins the pins shown, last.
      const last = shownPins.at(-1);
      if (last === undefined) return;
      onSetRepoPin(dragId, true);
      onPersistRepoOrder(movePin(repos, dragId, last.id, "after"));
    }
  });
  // With nothing pinned there is no seam to drop on, so a held repository
  // opens a ghost Pin slot above the list, in both columns, as PwrAgnt's
  // project index does. Only a drop inside the slot pins.
  //
  // It opens a task after the drag starts, never in `dragstart` itself: the
  // slot pushes every row down, and an HTML drag whose source moves while
  // the drag is being set up can end at once. A timer, not a frame: a window
  // that is not painting runs no frames, and the slot is the only target.
  const offersPinSlot = repoDrag.dragId !== null && shownPins.length === 0;
  const [pinSlotOpen, setPinSlotOpen] = useState(false);
  useEffect(() => {
    if (!offersPinSlot) {
      setPinSlotOpen(false);
      return undefined;
    }
    const timer = window.setTimeout(() => setPinSlotOpen(true), 0);
    return () => window.clearTimeout(timer);
  }, [offersPinSlot]);
  const pinSlotDropProps = dropOnly(repoDrag.rowProps(PIN_SLOT, true));
  const pinSlot = pinSlotOpen && offersPinSlot
    ? { aimed: repoDrag.target?.id === PIN_SLOT, props: pinSlotDropProps }
    : null;
  // The seam lights for both drops that end on it; a line between rows is
  // drawn only among the pins, the one place a position is kept.
  const dragTarget = repoDrag.target;
  const dragIsPin = repoDrag.dragId !== null && shownPinIds.has(repoDrag.dragId);
  const seamAim: "pin" | "unpin" | null =
    dragTarget === null || repoDrag.dragId === null || shownPinIds.has(dragTarget.id)
      ? null
      : dragIsPin
        ? "unpin"
        : dragTarget.id === PIN_SEAM
          ? "pin"
          : null;
  const lineTarget =
    dragTarget !== null && shownPinIds.has(dragTarget.id) ? dragTarget : null;
  const seamDropProps = dropOnly(repoDrag.rowProps(PIN_SEAM, true));

  // Roving tabindex across the repo list — one tab stop, arrows to move.
  const [focusedRepoId, setFocusedRepoId] = useState<string | null>(null);
  const repoTabStopId =
    focusedRepoId !== null && filteredIds.includes(focusedRepoId)
      ? focusedRepoId
      : filteredIds[0] ?? null;

  const focusRepoAt = (index: number): void => {
    const id = filteredIds[index];
    if (id === undefined) return;
    setFocusedRepoId(id);
    document.querySelector<HTMLElement>(`[data-repo-id="${id}"]`)?.focus();
  };

  // A reveal asked from outside the sidebar — a toast's repo or remote chip,
  // or the graph's "You are here" for a worktree row (`sidebar-reveal.ts`). App has already moved the selection if it needed
  // to; this is the half a selection cannot do when it does not change:
  // expand the row, and bring it into view. Once per request, so a repo the
  // user collapses while a remote reveal waits on `repo:refs` stays collapsed.
  const reveal = useSidebarReveal();
  const handledRevealSeq = useRef<number | null>(null);
  const pendingRepoScrollRef = useRef<{
    repoId: string;
    worktreeId: string | null;
    seq: number;
  } | null>(null);
  useEffect(() => {
    if (reveal === null || handledRevealSeq.current === reveal.seq) return;
    handledRevealSeq.current = reveal.seq;
    const repo = repos.find((r) => r.id === reveal.repoId);
    if (repo === undefined) {
      settleSidebarReveal(reveal.seq);
      return;
    }
    showRepoRow(repo);
    // A remote is scrolled to by the refs sections inside the row, which are
    // the only ones that know when its row exists.
    if (reveal.remote === null) {
      pendingRepoScrollRef.current = {
        repoId: repo.id,
        worktreeId: reveal.worktreeId,
        seq: reveal.seq
      };
    }
  }, [
    reveal,
    repos,
    expanded,
    lens,
    now,
    onExpandRepo,
    focusVisits,
    selectedWorktreeId
  ]);
  useEffect(() => {
    const pending = pendingRepoScrollRef.current;
    if (pending === null) return;
    // Expired or replaced: the row that never rendered in time must not take
    // the scroll and focus whenever it finally does.
    if (reveal?.seq !== pending.seq) {
      pendingRepoScrollRef.current = null;
      return;
    }
    const el = document.querySelector<HTMLElement>(
      pending.worktreeId !== null
        ? `[data-wt-id="${pending.worktreeId}"]`
        : `[data-repo-id="${pending.repoId}"]`
    );
    if (el === null) return; // not rendered yet — retry after the next render
    pendingRepoScrollRef.current = null;
    if (pending.worktreeId !== null) {
      // Centered, as the graph centers HEAD: the row should land where the
      // eye goes, not pinned to whichever edge it scrolled in from.
      el.scrollIntoView({ block: "center" });
      settleSidebarReveal(pending.seq);
      return;
    }
    el.scrollIntoView({ block: "nearest" });
    // Focus follows the jump, as it does for a link: the chip that was
    // pressed lives on a card that is about to time out, and focus left on it
    // would fall to <body> when it goes.
    setFocusedRepoId(pending.repoId);
    el.focus({ preventScroll: true });
    settleSidebarReveal(pending.seq);
  });

  const moveKeyDirection = (event: ReactKeyboardEvent): "up" | "down" | null => {
    if (!hasPrimaryModifier(event, platform) || !event.shiftKey) return null;
    if (event.key === "ArrowUp") return "up";
    if (event.key === "ArrowDown") return "down";
    return null;
  };

  /**
   * ⌘⇧↑/↓ on a pinned repository, from its tree row or its index name: one
   * step among the pins shown. False when there is nowhere to go, and for a
   * repository that is not pinned (the rest is in the lens's order).
   */
  const moveRepo = (repoId: string, direction: "up" | "down"): boolean => {
    const index = shownPins.findIndex((repo) => repo.id === repoId);
    if (index === -1) return false;
    const neighbor = shownPins[index + (direction === "up" ? -1 : 1)];
    if (neighbor === undefined) return false;
    // Same reason as the drag's onCommit: the move is the user's, so it is
    // shown even if the pointer happens to be parked on the list.
    held.release();
    onPersistRepoOrder(
      movePin(repos, repoId, neighbor.id, direction === "up" ? "before" : "after")
    );
    // Focus stays on what moved, so nothing is re-announced on its own — see
    // lib/announce (SC 4.1.3).
    const name = shownPins[index]?.name ?? repoId;
    announce(
      movedMessage(name, index + (direction === "up" ? 0 : 2), shownPins.length)
    );
    return true;
  };

  /** Whether a pin has a neighbour above and below it among the pins shown:
   *  the menu's Move up / Move down, which are `moveRepo`. */
  const pinPlace = new Map(shownPins.map((repo, index) => [repo.id, index]));
  const moveRoomOf = (repoId: string): { up: boolean; down: boolean } => {
    const index = pinPlace.get(repoId) ?? -1;
    return index === -1
      ? { up: false, down: false }
      : { up: index > 0, down: index < shownPins.length - 1 };
  };

  // The index moves names with the tree's own drag and key move, so held and
  // aimed state shows in both columns and the two can never disagree.
  const indexReorder: RepoIndexReorder = {
    rowProps: (id) => repoDrag.rowProps(id, true),
    dragId: repoDrag.dragId,
    target: lineTarget,
    seamAim,
    seamProps: seamDropProps,
    pinSlot,
    isPostDragClick: repoDrag.isPostDragClick,
    moveKey: moveKeyDirection,
    onMove: moveRepo
  };

  const handleRepoKeyDown = (repo: Repo, event: ReactKeyboardEvent): void => {
    // Keydown from the pin button (or anything else focusable inside the row)
    // bubbles to here. Acting on it swallowed the button: a `<button>` fires
    // its click from the default action of Enter's keydown and Space's keyup,
    // and cancelling the keydown cancels BOTH — so Enter or Space on a focused
    // pin toggled the repo's disclosure and never reached the pin at all
    // (SC 2.1.1). Only the row itself drives row-level keys.
    if (event.target !== event.currentTarget) return;
    const index = filteredIds.indexOf(repo.id);
    if (index === -1) return;
    if (hasPrimaryModifier(event, platform) && event.shiftKey) {
      const direction = moveKeyDirection(event);
      if (direction === null || !repoLeads(repo)) return;
      if (!moveRepo(repo.id, direction)) return;
      event.preventDefault();
      // Keep focus on the row that moved, not the slot it left.
      window.requestAnimationFrame(() => {
        document
          .querySelector<HTMLElement>(`[data-repo-id="${repo.id}"]`)
          ?.focus();
      });
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusRepoAt(Math.min(index + 1, filteredIds.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusRepoAt(Math.max(index - 1, 0));
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggleExpand(repo);
    }
  };

  const toggleExpand = (repo: Repo): void => {
    const willExpand = !expanded.has(repo.id);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(repo.id)) next.delete(repo.id);
      else next.add(repo.id);
      return next;
    });
    // Compute this repo's worktree badges lazily on first look — state isn't
    // computed for every repo up front.
    if (willExpand) onExpandRepo(repo.id);
    selectPrimaryUnlessHeld(repo);
  };

  /** A repo row click, or a name in the index: select the repository's
   *  primary worktree, unless the selection is already one of its own. */
  function selectPrimaryUnlessHeld(repo: Repo): string | null {
    const primary = primaryUnlessHeld(repo, selectedWorktreeId);
    if (primary === null) return null;
    onSelectWorktree(repo, primary);
    return primary.id;
  }

  // Plain click selects one (and drives the main pane). ⌘/Ctrl-click toggles a
  // row in the batch set; Shift-click extends a range from the anchor. Both
  // modifier gestures build the selection without changing the viewed worktree.
  const handleRowClick = (
    repo: Repo,
    w: Worktree,
    e: SelectionModifiers,
    orderedIds: string[]
  ): void => {
    if (batch.click(repo, w.id, e, orderedIds)) onSelectWorktree(repo, w);
  };

  const handleRowContext = (
    repo: Repo,
    w: Worktree,
    e: ReactMouseEvent,
    orderedIds: string[]
  ): void => {
    e.preventDefault();
    e.stopPropagation();
    const byId = new Map(repo.worktrees.map((x) => [x.id, x]));
    const targets = batch
      .context(repo, w.id, orderedIds)
      .map((id) => byId.get(id))
      .filter((x): x is Worktree => x !== undefined);
    setCtx({ x: e.clientX, y: e.clientY, repo, targets });
  };

  const contextItems = (repo: Repo, targets: Worktree[]): MenuItem[] => {
    if (targets.length > 1) {
      const ids = removableIds(repo, targets.map((t) => t.id));
      return [
        {
          type: "item",
          label: `Remove ${ids.length} worktree${ids.length === 1 ? "" : "s"}…`,
          danger: true,
          onSelect: () => void onRemoveWorktrees(ids)
        },
        { type: "sep" },
        {
          type: "item",
          label: `Copy ${targets.length} paths`,
          onSelect: () => void copyText(targets.map((t) => t.path).join("\n"))
        },
        { type: "item", label: "Clear selection", onSelect: clearSel }
      ];
    }
    const w = targets[0];
    if (w === undefined) return [];
    return worktreeMenuItems({
      worktree: w,
      platform,
      fork: { label: forkMenuLabel(repo), onSelect: () => onForkCheckout(repo) },
      onSparseCheckout: () => openSparseCheckout({ worktree: w, repoName: repo.name }),
      onResetToRemote: () => openResetToRemote({ worktree: w }),
      onRemove: () => onRemoveWorktree(w.id)
    });
  };

  const cycleSort = (repoId: string): void => {
    setSortByRepo((prev) => {
      const current = prev[repoId] ?? "recent";
      const next = current === "custom" ? "recent" : SORT_CYCLE[current];
      return { ...prev, [repoId]: next };
    });
    // Cycling clears a manual drag order.
    setOrderByRepo((prev) => {
      const next = { ...prev };
      delete next[repoId];
      return next;
    });
  };

  // `map` hands us (repo, index, list), which is exactly the posinset/setsize
  // pair each row needs — within its folder group when grouped, within the
  // filtered list when not. See RepoRow for why they are stated explicitly.
  /** Move the selection off a repository that is about to leave the list, to
   *  the one after it as drawn (or before it, at the end). Without this the
   *  window falls back to the first repository, a jump across the list. */
  const selectNeighbourOf = (repo: Repo): void => {
    const next = neighbourOf(repo, filtered, repos, selectedWorktreeId);
    if (next !== null) onSelectWorktree(next.repo, next.worktree);
  };

  /** Hide asks nothing: it loses nothing, and Undo is on the toast. */
  const hideRepo = (repo: Repo): void => {
    // Moved before the round trip, or the refresh lands first and the window
    // falls back to the first repository; a failed hide moves it back.
    const selected = repo.worktrees.find((w) => w.id === selectedWorktreeId);
    selectNeighbourOf(repo);
    const profileId = repo.profileId;
    void dispatch("repo:hide", { profileId, repoId: repo.id }).then((result) => {
      if (!result.ok) {
        if (selected !== undefined) onSelectWorktree(repo, selected);
        showErrorToast({ title: `Could not hide ${repo.name}`, message: result.error.message });
        return;
      }
      showInfoToast({
        ...hiddenToast(repo),
        action: {
          label: "Undo",
          run: () =>
            void unhideRepo({ profileId, path: repo.path }).then((failure) => {
              if (failure !== null) {
                showErrorToast({ title: `Could not unhide ${repo.name}`, message: failure });
              }
            })
        }
      });
    });
  };

  /**
   * The star moves its row across the seam (and, grouped, into another
   * group), and Chromium drops focus from a node that is moved or remounted.
   * Focus that was in the row goes back to its star, so a keyboard toggle
   * does not land on <body> (SC 2.4.3).
   */
  const toggleRepoPin = (repo: Repo): void => {
    const row = document.querySelector<HTMLElement>(`[data-repo-id="${repo.id}"]`);
    const hadFocus = row !== null && row.contains(document.activeElement);
    onSetRepoPin(repo.id, !repo.pinned);
    if (!hadFocus) return;
    window.requestAnimationFrame(() => {
      const moved = document.querySelector<HTMLElement>(`[data-repo-id="${repo.id}"]`);
      if (moved === null || moved.contains(document.activeElement)) return;
      (moved.querySelector<HTMLElement>(".pin") ?? moved).focus({ preventScroll: true });
    });
  };

  const lastShownPinId = shownPins.at(-1)?.id ?? null;
  /**
   * Where the pins end. PwrAgnt's Directories divider: a hairline labelled
   * "Repositories" when rows follow it ungrouped; bare above a folder heading
   * or at the end of a lens that lists only pins, where the label would head
   * nothing. It is the drop target that unpins, and lights for it. Hidden
   * from assistive technology, and drawn inside the last pin's block
   * (`RepoRow`'s `after`), never as a child of the `tree` itself.
   */
  const seamLabelled = !grouped && shownRest.length > 0;
  const seamDropPropsRef = useRef(seamDropProps);
  seamDropPropsRef.current = seamDropProps;
  const pinSeam = useMemo(
    () => (
      <div
        className={`repo-seam${seamLabelled ? "" : " repo-seam--bare"}${
          seamAim === null ? "" : " is-drop-target"
        }`}
        aria-hidden="true"
        onDragOver={(e) => seamDropPropsRef.current.onDragOver?.(e)}
        onDragLeave={(e) => seamDropPropsRef.current.onDragLeave?.(e)}
        onDrop={(e) => seamDropPropsRef.current.onDrop?.(e)}
      >
        {(seamLabelled || seamAim !== null) && (
          <span>
            {seamAim === "unpin" ? "Unpin" : seamAim === "pin" ? "Pin" : "Repositories"}
          </span>
        )}
      </div>
    ),
    [seamAim, seamLabelled]
  );

  const repoRowCallbacksRef = useRef<SidebarRepoRowCallbacks>(null!);
  repoRowCallbacksRef.current = {
    onLocateTag,
    toggleExpand,
    toggleRepoPin,
    onRefreshRepo,
    onRefreshPullRequest,
    handleRowClick,
    handleRowContext,
    onSetWorktreePin,
    onSetBranchPin,
    onRemoveWorktree,
    removeSelectedForRepo: (repo) =>
      void onRemoveWorktrees(removableIds(repo, batch.idsFor(repo.id))),
    clearSel,
    cycleSort,
    reorderRepoWorktrees: (repoId, ids) => {
      setOrderByRepo((prev) => ({ ...prev, [repoId]: ids }));
      onPersistOrder(repoId, ids);
    },
    openNewWorktree: (repo) => setNewWorktree({ repo }),
    onForkCheckout,
    onOpenRepoSetup,
    openCleanUpBranches: (repo) =>
      setMaintenance({ repo: { id: repo.id, name: repo.name } }),
    openPruneWorktrees: () => setMaintenance({ worktrees: true }),
    hideRepo,
    pauseScheduledSync: (repo) => syncPauses.pause(repo.id),
    resumeScheduledSync: (repo) => syncPauses.resume(repo.id),
    openRemoveRepo: (repo) => setRemoving(repo),
    openConsolidate: (repo) =>
      setConsolidating({
        repoId: repo.id,
        others: duplicatesRef.current.get(repo.id) ?? [],
        keptId: null
      }),
    revealWorktree: (repo, worktreeId) => {
      const worktree = repo.worktrees.find(
        (candidate) => candidate.id === worktreeId
      );
      if (worktree === undefined) return;
      clearSel();
      onSelectWorktree(repo, worktree);
    },
    createWorktreeFromRef: (repo, branch, newBranch, startPoint, changeRequest) =>
      setNewWorktree({
        repo,
        initialBranch: branch,
        initialNewBranch: newBranch,
        ...(startPoint === undefined ? {} : { startPoint }),
        ...(changeRequest === undefined ? {} : { changeRequest })
      }),
    moveRepo,
    closeIndexMenu,
    getDragProps: (repoId) => repoDrag.rowProps(repoId, true),
    handleRepoKeyDown,
    setFocusedRepoId,
    isPostDragClick: repoDrag.isPostDragClick
  };

  const renderRepo = (repo: Repo, index: number, list: Repo[]) => {
    // Live, not held — unlike the row's position. The selected tint below
    // (`containsSelection`) follows the selection immediately and cannot
    // sensibly do otherwise, so a held reason would put two disagreeing signals
    // on one row: an accent-tinted row still labelled "Recent". Live on both,
    // the row reads "this is the current one, where it already was", and the
    // stale part stays the invisible one. The badge is a fixed-height pill at
    // the end of a flex row, so a word change reflows nothing but itself.
    const focusReason =
      lens === "Focused"
        ? focusReasonForRepo(repo, focusContext, now)
        : null;
    const containsSelection = repo.id === holderRepoId;
    return (
      <MemoizedRepoRow
        key={repo.id}
        posinset={index + 1}
        setsize={list.length}
        repo={repo}
        expanded={expanded.has(repo.id)}
        containsSelection={containsSelection}
        selectedWorktreeId={containsSelection ? selectedWorktreeId : null}
        selectedIds={batch.idsFor(repo.id)}
        sort={sortByRepo[repo.id] ?? "recent"}
        customOrder={orderByRepo[repo.id]}
        now={now}
        focused={lens === "Focused"}
        focusContext={held.context}
        focusReason={focusReason}
        refreshing={refreshingRepoIds.has(repo.id)}
        arrangeable={repoLeads(repo)}
        moveRoom={moveRoomOf(repo.id)}
        indexMenu={indexMenu?.repoId === repo.id ? indexMenu : null}
        showPinVia={lens === "Pinned"}
        after={repo.id === lastShownPinId ? pinSeam : undefined}
        dragging={repoDrag.dragId === repo.id}
        dropPosition={lineTarget?.id === repo.id ? lineTarget.position : null}
        focusable={repoTabStopId === repo.id}
        syncPause={syncPauses.pauses.get(repo.id)}
        otherCheckouts={duplicates.get(repo.id)}
        projectCard={projectCard.trigger}
        platform={platform}
        callbacksRef={repoRowCallbacksRef}
      />
    );
  };

  return (
    <FinishedAfterDaysContext.Provider value={finishedAfterDays}>
    <aside ref={asideRef} className="pane pane--sidebar" data-testid="sidebar">
      <div className="sidebar__profile">
        {profileLoadState.status === "error" ? (
          <ReadError
            compact
            title="Profiles couldn’t be loaded"
            message={profileLoadState.message}
            onRetry={onRetryProfiles}
          />
        ) : profileLoadState.status === "loading" ? (
          <p className="sidebar__read-status" role="status">
            Loading profiles…
          </p>
        ) : activeProfile === null ? (
          <div className="sidebar__profile-empty">
            <span>No profiles yet.</span>
            <button type="button" onClick={onNewProfile}>
              Create profile
            </button>
          </div>
        ) : (
          <ProfileChip
            profiles={profiles}
            activeProfile={activeProfile}
            onSwitch={onSwitchProfile}
            onNewProfile={onNewProfile}
            onManageProfile={onManageProfile}
            onOpenGitIdentity={() => {
              void dispatch("settings:open", { page: "profiles", sub: "git-folders" }).catch(
                () => undefined
              );
            }}
          />
        )}
      </div>

      {/* One row of profile-wide actions. The jump field that used to lead
          this block lives in the title strip now (TitleBar's .titlebar-jump);
          Find repositories, Add folders, Clone and Fork sit behind Add ▾. A
          profile with no repositories gets its doors in the main pane (the
          start screen), so the empty list here keeps one line. Design:
          design/Sidebar Header Toolbar - UX Review.dc.html, 2b and 3;
          design/New User Journey - UX Review.dc.html, 4a. */}
      <LiveSidebarToolbar
        progressStore={bulk.progressStore}
        hasProfile={activeProfile !== null}
        rootCount={activeProfile?.roots.length ?? 0}
        repoCount={repos.length}
        onAddFolder={onAddFolder}
        onFindRepositories={onFindRepositories}
        onRescanFolders={onRescanFolders}
        onClone={onCloneRepo}
        onFork={() => void openFork()}
        onAddMenuOpen={prewarmFork}
        recentCount={recent.length}
        syncVerb={bulk.verb}
        syncScope={bulk.scope}
        fetchInterval={bulk.interval}
        syncBusy={bulk.busy}
        syncAuto={bulk.run?.auto ?? false}
        lastAutoRun={bulk.lastAutoRun}
        lastRun={bulk.lastRun}
        onShowRun={bulk.showRun}
        onSync={bulk.runFace}
        onPickSync={bulk.pick}
        onPickFetchInterval={bulk.pickInterval}
        tagCheckAfterSync={tagCheckAfterSync}
        onToggleTagCheck={setTagCheckAfterSync}
        syncForksOnBulkPull={syncForksOnBulkPull}
        onToggleSyncForks={setSyncForksOnBulkPull}
        onMaintenance={() => setMaintenance({})}
      />

      <div className="sidebar__lens">
        <LensFilter
          lens={lens}
          counts={counts}
          onChange={chooseLens}
          controlsId={REPO_TREE_ID}
        />
        {/* Always drawn: Repo index lives here even with one folder. */}
        <button
          ref={optionsTriggerRef}
          type="button"
          className="sidebar-options"
          aria-label="Sidebar display options"
          aria-haspopup="menu"
          aria-expanded={options !== null}
          {...hoverTooltip(tip, "Sidebar display options")}
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            setOptions((current) =>
              current === null
                ? {
                    x: Math.max(8, rect.right - 190),
                    y: rect.bottom + 4
                  }
                : null
            );
          }}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="12" cy="5" r="2" />
            <circle cx="12" cy="12" r="2" />
            <circle cx="12" cy="19" r="2" />
          </svg>
        </button>
      </div>

      {showFocusNote && (
        <div className="sidebar__focus-note" aria-live="polite">
          <span className="sidebar__focus-rules">
            Current · pinned · viewed · changed · 30-day commits
          </span>
          <div className="sidebar__focus-actions">
            <span className="sidebar__focus-count">
              {hiddenFocused > 0
                ? `Showing ${filtered.length} of ${allFiltered.length}`
                : `${allFiltered.length} focused`}
            </span>
            {hiddenFocused > 0 && (
              <button type="button" onClick={() => setShowAllFocused(true)}>
                Show all {allFiltered.length} focused
              </button>
            )}
            {showAllFocused && allFiltered.length > FOCUS_REPO_LIMIT && (
              <button type="button" onClick={() => setShowAllFocused(false)}>
                Show fewer
              </button>
            )}
            <button type="button" onClick={() => chooseLens("All")}>
              Browse all {repos.length}
            </button>
          </div>
        </div>
      )}

      {/* The scrollport and the tree are two different things. `role="tree"`
          used to sit on .sidebar__list, which also holds the empty state — and
          a `tree` may only own `treeitem` and `group` children, so anything
          else parked among the rows makes the whole structure invalid
          (SC 1.3.1; axe's aria-required-children). It used to hold the "Add
          folders…" button too, which was the loudest version of the problem;
          that button now lives up in .sidebar__actions, but the empty state
          still needs to sit outside the tree. The wrapper below owns only rows
          and folder groups. It is a plain static block, so it changes no layout
          and the rows still stick to .sidebar__list's scrollport.

          The repository index sits beside the scrollport, not in it, so it
          stays put while the tree scrolls; it is a separate nav, never part of
          the tree. The hover hold spans both, so the index cannot re-sort
          under a pointer crossing from one to the other. .sidebar__tree-pane
          is the tree's own size container: its narrow-width rules follow the
          tree's width, which the index takes from. */}
      <span ref={indexProbeRef} className="repo-index__probe" aria-hidden="true" />
      <div className="sidebar__body" {...held.containerProps}>
        {indexFit.shown && (
          <RepoIndex
            groups={indexGroups}
            listRef={listRef}
            treeId={REPO_TREE_ID}
            onJump={jumpToRepo}
            onOpenMenu={(repoId, point, trigger) =>
              setIndexMenu({ repoId, ...point, trigger })
            }
            reorder={indexReorder}
            projectCard={projectCard.trigger}
          />
        )}
        <div className="sidebar__tree-pane">
          <div className="sidebar__list" ref={listRef}>
            {repoLoadState.status === "error" && (
              <ReadError
                compact
                title="Repositories couldn’t be loaded"
                message={repoLoadState.message}
                onRetry={onRetryRepos}
              />
            )}
            {/* The ghost Pin slot: in the scrollport, not the tree, which
                may own only treeitems and groups. */}
            {pinSlot !== null && (
              <div
                className={`repo-pin-slot${pinSlot.aimed ? " is-drop-target" : ""}`}
                aria-hidden="true"
                {...pinSlot.props}
              >
                <PinIcon filled={false} size={11} />
                Pin
              </div>
            )}
            <div
              className="sidebar__tree"
              id={REPO_TREE_ID}
              role="tree"
              aria-label="Repositories"
            >
              {grouped
                ? groups.map((g) => (
                    // A `tree` may own `group`s of treeitems, so the folder buckets
                    // are groups rather than bare divs — otherwise the repo rows
                    // are treeitems with no owning structure. The visual heading is
                    // then decorative, but its count has to survive into the
                    // group's name or screen-reader users simply lose it.
                    <div
                      className="repo-group"
                      key={g.root || "__other"}
                      role="group"
                      aria-label={`${g.label} (${g.repos.length} ${
                        g.repos.length === 1 ? "repo" : "repos"
                      })`}
                    >
                      <div
                        className="repo-group__head"
                        {...hoverTooltip(
                          tip,
                          g.root === PINNED_GROUP
                            ? "Pinned repositories, in your order"
                            : g.root || "Not under any added folder"
                        )}
                        aria-hidden="true"
                      >
                        <span className="repo-group__label">{g.label}</span>
                        <span className="repo-group__count">{g.repos.length}</span>
                      </div>
                      {g.repos.map(renderRepo)}
                    </div>
                  ))
                : filtered.map(renderRepo)}
            </div>

            {filtered.length === 0 && (
              <div className="sidebar__empty">
                <p className="sidebar__empty-text">
                  {repoLoadState.status === "loading"
                    ? "Scanning…"
                    : repoLoadState.status === "error"
                      ? "The last repository list is still shown above, if one was available."
                      : repos.length === 0
                        ? // The profile has none at all, whatever the lens: the
                          // main pane's start screen carries the ways to get
                          // some, so the list steps back to one line (card 4a).
                          "No repositories yet."
                        : LENS_EMPTY_COPY[lens]}
                </p>
              </div>
            )}
            <div ref={spacerRef} className="sidebar__jump-room" aria-hidden="true" />
          </div>
        </div>
      </div>

      {activeProfile !== null && (
        <HiddenReposButton profile={activeProfile} />
      )}

      {newWorktree !== null && (
        <NewWorktreeModal
          repo={newWorktree.repo}
          {...(newWorktree.initialBranch === undefined
            ? {}
            : { initialBranch: newWorktree.initialBranch })}
          {...(newWorktree.initialNewBranch === undefined
            ? {}
            : { initialNewBranch: newWorktree.initialNewBranch })}
          {...(newWorktree.startPoint === undefined
            ? {}
            : { startPoint: newWorktree.startPoint })}
          {...(newWorktree.changeRequest === undefined
            ? {}
            : { changeRequest: newWorktree.changeRequest })}
          onCreate={(branch, newBranch, startPoint) =>
            onCreateWorktree(newWorktree.repo.id, branch, newBranch, startPoint)
          }
          onClose={() => setNewWorktree(null)}
        />
      )}

      {bulk.run !== null && activeProfile !== null && (
        <BulkSyncDialog
          key={bulk.run.key}
          profileId={activeProfile.id}
          repos={bulk.run.repos}
          {...(bulk.run.repoIds === undefined
            ? {}
            : { repoIds: bulk.run.repoIds })}
          scope={bulk.run.scope}
          mode={bulk.run.mode}
          automatic={bulk.run.auto}
          platform={platform}
          view={bulk.run.view}
          autoMinimizeMs={
            bulk.run.autoMinimize ? FIRST_RUN_MINIMIZE_MS : null
          }
          {...(bulk.run.replay === undefined ? {} : { replay: bulk.run.replay })}
          onViewChange={bulk.setView}
          onFinished={bulk.finish}
          onProgress={(progress) => bulk.reportProgress(bulkRunKey, progress)}
          onClose={bulk.close}
        />
      )}
      {maintenance !== null && activeProfile !== null && (
        <MaintenanceDialog
          profileId={activeProfile.id}
          platform={platform}
          onClose={() => setMaintenance(null)}
          onRemoveWorktrees={(ids, options) =>
            // The dialog renders the outcome inline, so no second notice.
            onRemoveWorktrees(ids, {
              confirmed: true,
              reportFailures: false,
              ...(options?.force === true ? { force: true } : {})
            })
          }
          {...(maintenance.clonesOnly === true
            ? { initialTab: "combined" as const, initialPlan: CLONES_ONLY_PLAN, autoStart: true }
            : maintenance.worktrees === true
            ? { initialTab: "worktrees" as const }
            : maintenance.repo === undefined
            ? {}
            : {
                repoScope: maintenance.repo,
                initialTab: "branches" as const,
                autoReview: true
              })}
        />
      )}

      {consolidating !== null &&
        (() => {
          const from = repos.find((r) => r.id === consolidating.repoId);
          if (from === undefined) return null;
          return (
            <Suspense fallback={null}>
            <ConsolidateDialog
              repo={from}
              others={consolidating.others}
              keptId={consolidating.keptId}
              platform={platform}
              onClose={() => setConsolidating(null)}
              onDone={(keptRepoId) => {
                setConsolidating(null);
                jumpToCheckout(keptRepoId);
              }}
            />
            </Suspense>
          );
        })()}
      {projectCard.tooltipNode}

      {removing !== null && (
        <Suspense fallback={null}>
        <RemoveRepositoryDialog
          repo={removing}
          platform={platform}
          onClose={() => setRemoving(null)}
          onRemoved={() => selectNeighbourOf(removing)}
          onOpenWorktree={(worktreeId) => {
            const worktree = removing.worktrees.find((w) => w.id === worktreeId);
            if (worktree !== undefined) onSelectWorktree(removing, worktree);
          }}
        />
        </Suspense>
      )}

      {ctx !== null && (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          items={contextItems(ctx.repo, ctx.targets)}
          onClose={() => setCtx(null)}
        />
      )}

      {options !== null && (
        <ContextMenu
          x={options.x}
          y={options.y}
          label="Sidebar display options"
          triggerRef={optionsTriggerRef}
          items={[
            ...(canGroup
              ? [
                  {
                    type: "item" as const,
                    label: "Group by folder",
                    checked: groupByFolder,
                    onSelect: () => setGroupByFolder((value) => !value)
                  }
                ]
              : []),
            {
              type: "item",
              label: "Repo index",
              checked: repoIndexEnabled,
              ...(repoIndexEnabled && repoIndexMenuHint(indexFit) !== undefined
                ? { hint: repoIndexMenuHint(indexFit) as string }
                : {}),
              onSelect: () =>
                setRepoIndexEnabled((value) => {
                  writeRepoIndexEnabled(!value);
                  return !value;
                })
            }
          ]}
          onClose={() => setOptions(null)}
        />
      )}
      {tip.tooltipNode}
    </aside>
    </FinishedAfterDaysContext.Provider>
  );
}

type RepoRowProps = ComponentProps<typeof RepoRow>;

type SidebarRepoRowCallbacks = {
  onLocateTag: RepoRowProps["onLocateTag"];
  toggleExpand: (repo: Repo) => void;
  toggleRepoPin: (repo: Repo) => void;
  onRefreshRepo: (repo: Repo) => void;
  onRefreshPullRequest: (repoId: string, branch: string) => void;
  handleRowClick: (
    repo: Repo,
    worktree: Worktree,
    e: SelectionModifiers,
    orderedIds: string[]
  ) => void;
  handleRowContext: (
    repo: Repo,
    worktree: Worktree,
    e: ReactMouseEvent,
    orderedIds: string[]
  ) => void;
  onSetWorktreePin: (worktreeId: string, pinned: boolean) => void;
  onSetBranchPin: (repoId: string, branch: string, pinned: boolean) => void;
  onRemoveWorktree: (worktreeId: string) => void;
  removeSelectedForRepo: (repo: Repo) => void;
  clearSel: () => void;
  cycleSort: (repoId: string) => void;
  reorderRepoWorktrees: (repoId: string, ids: string[]) => void;
  openNewWorktree: (repo: Repo) => void;
  onForkCheckout: (repo: Repo) => void;
  onOpenRepoSetup: ((repo: Repo) => void) | undefined;
  openCleanUpBranches: (repo: Repo) => void;
  openPruneWorktrees: () => void;
  hideRepo: (repo: Repo) => void;
  pauseScheduledSync: (repo: Repo) => void;
  resumeScheduledSync: (repo: Repo) => void;
  openRemoveRepo: (repo: Repo) => void;
  openConsolidate: (repo: Repo) => void;
  revealWorktree: (repo: Repo, worktreeId: string) => void;
  createWorktreeFromRef: (
    repo: Repo,
    branch: string,
    newBranch: boolean,
    startPoint?: string,
    changeRequest?: OpenChangeRequest
  ) => void;
  moveRepo: (repoId: string, direction: "up" | "down") => boolean;
  closeIndexMenu: () => void;
  getDragProps: (repoId: string) => RepoRowProps["dragProps"];
  handleRepoKeyDown: (repo: Repo, event: ReactKeyboardEvent) => void;
  setFocusedRepoId: (repoId: string) => void;
  isPostDragClick: () => boolean;
};

type MemoizedRepoRowProps = {
  posinset: number;
  setsize: number;
  repo: Repo;
  expanded: boolean;
  containsSelection: boolean;
  selectedWorktreeId: string | null;
  selectedIds: ReadonlySet<string>;
  sort: WorktreeSort;
  customOrder: string[] | undefined;
  now: number;
  focused: boolean;
  focusContext: RepoRowProps["focusContext"];
  focusReason: RepoRowProps["focusReason"] | null;
  refreshing: boolean;
  arrangeable: boolean;
  moveRoom: { up: boolean; down: boolean } | undefined;
  indexMenu: RepoRowProps["indexMenu"];
  showPinVia: boolean;
  after: ReactNode;
  dragging: boolean;
  dropPosition: RepoRowProps["dropPosition"];
  focusable: boolean;
  syncPause: RepoRowProps["syncPause"];
  otherCheckouts: readonly string[] | undefined;
  projectCard: ProjectCardTrigger;
  platform: string | undefined;
  callbacksRef: RefObject<SidebarRepoRowCallbacks>;
};

function sameStringSet(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>
): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function areMemoizedRepoRowPropsEqual(
  prev: MemoizedRepoRowProps,
  next: MemoizedRepoRowProps
): boolean {
  return (
    prev.repo === next.repo &&
    prev.posinset === next.posinset &&
    prev.setsize === next.setsize &&
    prev.expanded === next.expanded &&
    prev.containsSelection === next.containsSelection &&
    prev.selectedWorktreeId === next.selectedWorktreeId &&
    sameStringSet(prev.selectedIds, next.selectedIds) &&
    prev.sort === next.sort &&
    samePayload(prev.customOrder, next.customOrder) &&
    prev.now === next.now &&
    prev.focused === next.focused &&
    (!next.focused ||
      !next.expanded ||
      samePayload(prev.focusContext, next.focusContext)) &&
    samePayload(prev.focusReason, next.focusReason) &&
    prev.refreshing === next.refreshing &&
    prev.arrangeable === next.arrangeable &&
    prev.moveRoom?.up === next.moveRoom?.up &&
    prev.moveRoom?.down === next.moveRoom?.down &&
    prev.indexMenu === next.indexMenu &&
    prev.showPinVia === next.showPinVia &&
    prev.after === next.after &&
    prev.dragging === next.dragging &&
    prev.dropPosition === next.dropPosition &&
    prev.focusable === next.focusable &&
    prev.syncPause === next.syncPause &&
    prev.otherCheckouts === next.otherCheckouts &&
    prev.projectCard === next.projectCard &&
    prev.platform === next.platform
  );
}

const MemoizedRepoRow = memo(function MemoizedRepoRow({
  posinset,
  setsize,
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
  refreshing,
  arrangeable,
  moveRoom,
  indexMenu,
  showPinVia,
  after,
  dragging,
  dropPosition,
  focusable,
  syncPause,
  otherCheckouts,
  projectCard,
  platform,
  callbacksRef
}: MemoizedRepoRowProps) {
  const cb = callbacksRef;
  const dragProps: RepoRowProps["dragProps"] = {
    draggable: true,
    onDragStart: (e) => cb.current.getDragProps(repo.id).onDragStart?.(e),
    onDragOver: (e) => cb.current.getDragProps(repo.id).onDragOver?.(e),
    onDragLeave: (e) => cb.current.getDragProps(repo.id).onDragLeave?.(e),
    onDrop: (e) => cb.current.getDragProps(repo.id).onDrop?.(e),
    onDragEnd: (e) => cb.current.getDragProps(repo.id).onDragEnd?.(e)
  };
  return (
    <RepoRow
      onLocateTag={(repoId, tag) => cb.current.onLocateTag?.(repoId, tag)}
      posinset={posinset}
      setsize={setsize}
      repo={repo}
      expanded={expanded}
      containsSelection={containsSelection}
      selectedWorktreeId={selectedWorktreeId}
      selectedIds={selectedIds}
      sort={sort}
      customOrder={customOrder}
      now={now}
      focused={focused}
      focusContext={focusContext}
      {...(focusReason === null || focusReason === undefined ? {} : { focusReason })}
      onToggleExpand={() => cb.current.toggleExpand(repo)}
      onToggleRepoPin={() => cb.current.toggleRepoPin(repo)}
      refreshing={refreshing}
      onRefreshWorktrees={() => cb.current.onRefreshRepo(repo)}
      onRefreshPullRequest={(branch) =>
        cb.current.onRefreshPullRequest(repo.id, branch)
      }
      onSelectWorktree={(w, e, orderedIds) =>
        cb.current.handleRowClick(repo, w, e, orderedIds)
      }
      onContextWorktree={(w, e, orderedIds) =>
        cb.current.handleRowContext(repo, w, e, orderedIds)
      }
      onToggleWorktreePin={(worktreeId, pinned) =>
        cb.current.onSetWorktreePin(worktreeId, pinned)
      }
      onToggleBranchPin={(branch, pinned) =>
        cb.current.onSetBranchPin(repo.id, branch, pinned)
      }
      onRemoveWorktree={(worktreeId) => cb.current.onRemoveWorktree(worktreeId)}
      onRemoveSelected={() => cb.current.removeSelectedForRepo(repo)}
      onClearSelected={() => cb.current.clearSel()}
      onCycleSort={() => cb.current.cycleSort(repo.id)}
      onReorder={(ids) => cb.current.reorderRepoWorktrees(repo.id, ids)}
      onNewWorktree={() => cb.current.openNewWorktree(repo)}
      onForkRepo={() => cb.current.onForkCheckout(repo)}
      onOpenSetup={() => cb.current.onOpenRepoSetup?.(repo)}
      onCleanUpBranches={() => cb.current.openCleanUpBranches(repo)}
      onPruneWorktrees={() => cb.current.openPruneWorktrees()}
      onHideRepo={() => cb.current.hideRepo(repo)}
      onRemoveRepo={() => cb.current.openRemoveRepo(repo)}
      otherCheckouts={otherCheckouts}
      onConsolidate={() => cb.current.openConsolidate(repo)}
      projectCard={projectCard}
      syncPause={syncPause}
      onPauseScheduledSync={() => cb.current.pauseScheduledSync(repo)}
      onResumeScheduledSync={() => cb.current.resumeScheduledSync(repo)}
      onRevealWorktree={(worktreeId) => cb.current.revealWorktree(repo, worktreeId)}
      onCreateWorktreeFromRef={(branch, newBranch, startPoint, changeRequest) =>
        cb.current.createWorktreeFromRef(
          repo,
          branch,
          newBranch,
          startPoint,
          changeRequest
        )
      }
      arrangeable={arrangeable}
      {...(moveRoom === undefined ? {} : { moveRoom })}
      onMoveRepo={(direction) => cb.current.moveRepo(repo.id, direction)}
      {...(indexMenu === undefined ? {} : { indexMenu })}
      onIndexMenuClose={() => cb.current.closeIndexMenu()}
      showPinVia={showPinVia}
      after={after}
      dragProps={dragProps}
      dragging={dragging}
      dropPosition={dropPosition}
      focusable={focusable}
      onRowKeyDown={(event) => cb.current.handleRepoKeyDown(repo, event)}
      onRowFocus={() => cb.current.setFocusedRepoId(repo.id)}
      isPostDragClick={() => cb.current.isPostDragClick()}
      {...(platform === undefined ? {} : { platform })}
    />
  );
}, areMemoizedRepoRowPropsEqual);
