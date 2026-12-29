import { StackPlanRail } from "./features/stacks/StackPlanRail";
import { StackToolbar } from "./features/stacks/StackToolbar";
import { useStackOperation } from "./features/stacks/useStackOperation";
import { StackNavigationContext, type StackLaneColors, type StackPick, useStackSnapshot } from "./features/stacks/stack-navigation";
import { StackRail, StackView } from "./features/stacks/StackViews";
import { stackPositionForPr } from "@pwrgit/shared";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
  ChangeRequestEntry,
  CloneRepository,
  ForkDialogPrepared,
  BranchReveal,
  Commit,
  OpenChangeRequest,
  FileInsightContext,
  Profile,
  RebaseOperation,
  Repo,
  RepoSearchHit,
  StackSnapshot,
  TagSummary,
  Worktree
} from "@pwrgit/shared";
import { showErrorToast, showInfoToast } from "./lib/toast";
import {
  RESCAN_FOLDERS_TOAST_KEY,
  rescanFoldersToast
} from "./features/sidebar/rescan-folders";
import { diagnosticsCopiedToast, diagnosticsRepository } from "./lib/diagnosticsCopy";
import { ChangeRequestRail } from "./features/change-request/ChangeRequestRail";
import { ChangeRequestView } from "./features/change-request/ChangeRequestView";
import {
  ChangeRequestSelectionContext,
  changeRequestPickKey,
  type ChangeRequestPick,
  type ChangeRequestSelection
} from "./features/change-request/change-request-selection";
import { useChangeRequestView } from "./features/change-request/useChangeRequestView";
import { DiffPane, type DiffTarget } from "./features/diff/DiffPane";
import {
  FileInsightsPane,
  insightContextKey,
  type FileInsightTab
} from "./features/diff/FileInsightsPane";
import { LineageGraph } from "./features/graph/LineageGraph";
import { setVisibleLineageRepo } from "./features/graph/lineage-refresh-trace";
import { SelectionBar } from "./features/graph/SelectionBar";
import { TitleBar } from "./features/chrome/TitleBar";
import { buildHistoryMenu } from "./features/chrome/historyMenu";
import { useHistoryNavHotkeys } from "./features/chrome/useHistoryNavHotkeys";
import { WorktreeHeader } from "./features/graph/WorktreeHeader";
import { DialogHost } from "./features/shell/DialogHost";
import { PaneErrorFallback } from "./features/shell/ErrorFallbacks";
import { ResetToRemoteHost } from "./features/graph/ResetToRemoteHost";
import { SparseCheckoutHost } from "./features/graph/SparseCheckoutHost";
import { PaneResizer } from "./features/shell/PaneResizer";
import { ToastHost } from "./features/shell/ToastHost";
import { Rail } from "./features/rail/Rail";
import { ProfileModal } from "./features/sidebar/ProfileModal";
import { OnboardingWizard } from "./features/onboarding/OnboardingWizard";
import { FindRepositoriesDialog, StartScreen } from "./features/onboarding/StartScreen";
import { unansweredSteps, type WizardStep } from "./features/onboarding/steps";
import { forgeProductState } from "./features/settings/ForgeProductSection";
import { useForgeStatuses } from "./features/settings/useForgeStatuses";
import { CloneRepoDialog } from "./features/sidebar/CloneRepoDialog";
import { forkPrepareRequest, prepareForkDialog } from "./features/sidebar/fork-prepare";
import { ForkCheckoutDialog } from "./features/sidebar/ForkCheckoutDialog";
import { routeBranch } from "./features/sidebar/fork-checkout-dialog";
import { NewWorktreeModal } from "./features/sidebar/NewWorktreeModal";
import { RepoSwitcherOverlay } from "./features/sidebar/RepoSwitcherOverlay";
import type { RepositorySetupPage } from "./features/sidebar/RepositorySetupSheet";
import {
  reachableLocation,
  worktreeArgsFor
} from "./features/sidebar/RepoChangeRequests";
import {
  branchRevealForSearchHit,
  pendingRevealForCreatedWorktree,
  pendingRevealForSearchHit,
  resolveWorktreeReveal,
  type PendingRepoReveal
} from "./features/sidebar/search-reveal";
import { Sidebar } from "./features/sidebar/Sidebar";
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH
} from "./features/sidebar/repo-index";
import { requestSidebarReveal } from "./features/sidebar/sidebar-reveal";
import {
  restoreSidebarAnchor,
  snapshotSidebarAnchor
} from "./features/sidebar/sidebar-anchor";
import {
  readStoredWorktreeSelection,
  resolveWorktreeSelection,
  storeWorktreeSelection,
  type WorktreeSelection
} from "./features/sidebar/worktree-selection";
import { profileWindowTitle } from "./lib/profileTitle";
import { dispatch, subscribe, windowProfileId } from "./lib/pwrgit";
import { ErrorBoundary } from "./lib/ErrorBoundary";
import { isModalOpen, subscribeModals, whenNoModal } from "./lib/openModals";
import { useColumnResize } from "./lib/useColumnResize";
import { dismissPopups } from "./lib/useDismissable";
import {
  useNavigationHistory,
  type NavigationLocation,
  type NavigationRiders
} from "./lib/useNavigationHistory";
import { useProfiles } from "./state/useProfiles";
import { useRepoTree } from "./state/useRepoTree";
import { useWorktreeState } from "./state/useWorktreeState";

// Opened rarely, so it loads on first use: the entry chunk's top-level bytecode
// has a budget (docs/renderer-bytecode.md).
const RepositorySetupSheet = lazy(() =>
  import("./features/sidebar/RepositorySetupSheet").then((module) => ({
    default: module.RepositorySetupSheet
  }))
);

export function App() {
  const sidebar = useColumnResize(
    "pwrgit.sidebarWidth",
    SIDEBAR_DEFAULT_WIDTH,
    SIDEBAR_MIN_WIDTH,
    SIDEBAR_MAX_WIDTH,
    "left"
  );
  const rail = useColumnResize("pwrgit.railWidth", 344, 280, 560, "right");
  const [railCollapsed, setRailCollapsed] = useState(false);
  const revealWorktree = (worktreeId: string): void => {
    const repo = repos.find((r) => r.worktrees.some((w) => w.id === worktreeId));
    if (repo !== undefined) {
      setPendingReveal({ repoId: repo.id, worktreeId, branch: null });
    }
  };
  const showRail = useCallback(() => setRailCollapsed(false), []);
  const [overlayOpen, setOverlayOpen] = useState(false);
  /** What had focus when the palette opened, while leaving it returns there. */
  const paletteOpener = useRef<HTMLElement | null>(null);
  const openPalette = useCallback(() => {
    // First, so an open menu hands focus back to the control that opened it.
    dismissPopups();
    paletteOpener.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setOverlayOpen(true);
  }, []);
  /** Leave without picking. A pick goes somewhere, and focus goes with it. */
  const leavePalette = useCallback(() => {
    setOverlayOpen(false);
    window.requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      if (paletteOpener.current?.isConnected === true) {
        paletteOpener.current.focus({ preventScroll: true });
      }
    });
  }, []);
  const [setupRepo, setSetupRepo] = useState<Repo | null>(null);
  const [setupPage, setSetupPage] = useState<RepositorySetupPage>("hooks");
  const [cloneOpen, setCloneOpen] = useState(false);
  /** null = closed. Open carries a `seed`: a CloneRepository opens the dialog
   *  on the repository the sidebar had selected, and `seed: null` opens it
   *  empty — nothing selected, or nothing about it names a forge. `checkout`
   *  is the row the seed came from, which is what lets the dialog offer to
   *  fork that checkout in place rather than clone a second copy. */
  const [forkOpen, setForkOpen] = useState<
    {
      seed: CloneRepository | null;
      checkout: Repo | null;
      prepared: ForkDialogPrepared | undefined;
      Dialog: typeof import("./features/sidebar/ForkRepoDialog").ForkRepoDialog;
    } | null
  >(null);
  /** Fork… was pressed and its first frame is on its way: the repository it
   *  is about, for the status pill. Shown only past a short grace period, so a
   *  prewarmed answer opens the dialog with nothing in between. */
  const [forkPreparing, setForkPreparing] = useState<string | null>(null);
  /** The latest Fork… press; an older answer landing late opens nothing. */
  const forkPressRef = useRef(0);
  /** Forget a Fork… press still waiting for its first frame. */
  const cancelForkOpen = (): void => {
    forkPressRef.current += 1;
    setForkPreparing(null);
  };
  /**
   * Fork… opens its dialog once, fully drawn. Every forge answer it shows —
   * accounts, the fork's name, the in-place plan — is asked for first, in one
   * call, and the dialog opens when it lands. Opening first and filling in
   * moved every row three times over two seconds.
   */
  const openForkDialog = async (
    seed: CloneRepository | null,
    checkout: Repo | null
  ): Promise<void> => {
    // The sidebar may have asked Git first, and a dialog opened since.
    if (activeProfile === null || isModalOpen()) return;
    const press = ++forkPressRef.current;
    const grace = window.setTimeout(() => {
      if (forkPressRef.current === press) {
        setForkPreparing(seed?.nameWithOwner ?? "");
      }
    }, 250);
    // Escape takes the press back while it waits, as it would close the
    // dialog it is waiting to open.
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (forkPressRef.current !== press) return;
      event.preventDefault();
      cancelForkOpen();
    };
    window.addEventListener("keydown", onKey);
    // Another dialog opened meanwhile: this one must not mount over it
    // seconds later.
    const stopWatching = subscribeModals(() => {
      if (isModalOpen() && forkPressRef.current === press) cancelForkOpen();
    });
    try {
      // Keep the cancellation guards active during both the forge request and
      // the first load of the dialog's chunk.
      const [prepared, { ForkRepoDialog: Dialog }] = await Promise.all([
        prepareForkDialog(forkPrepareRequest(activeProfile.id, seed, checkout)),
        import("./features/sidebar/ForkRepoDialog")
      ]);
      if (forkPressRef.current !== press) return;
      setForkOpen({ seed, checkout, prepared, Dialog });
    } catch (error) {
      if (forkPressRef.current !== press) return;
      showErrorToast({
        title: "Couldn’t open Fork",
        message: error instanceof Error ? error.message : String(error)
      });
    } finally {
      window.clearTimeout(grace);
      window.removeEventListener("keydown", onKey);
      stopWatching();
      if (forkPressRef.current === press) setForkPreparing(null);
    }
  };
  /** The repository whose checkout is being re-pointed at a fork, raised from
   *  the sidebar's read-only mark. Held here rather than in the row so the
   *  dialog outlives a re-render of the tree beneath it. */
  const [forkCheckout, setForkCheckout] = useState<
    { profileId: string; repoId: string; repoName: string; branch: string | null } | null
  >(null);
  const openForkCheckout = (repo: Repo): void =>
    setForkCheckout({
      profileId: repo.profileId,
      repoId: repo.id,
      repoName: repo.identity?.nameWithOwner ?? repo.name,
      branch: routeBranch(repo.worktrees.find((row) => row.isPrimary))
    });
  /** The checkout the fork dialog was opened from, when there is one: the
   *  dialog forks it in place rather than cloning it a second time. */
  const inPlaceFor = (checkout: Repo | null) =>
    checkout === null
      ? {}
      : {
          inPlace: {
            repoId: checkout.id,
            repoName: checkout.name,
            branch: routeBranch(checkout.worktrees.find((row) => row.isPrimary))
          }
        };
  // A ⌘F pick on a branch with no worktree — the New worktree modal, primed to
  // branch from a fetched ref (remote-only) or to check the branch out (local).
  const [searchNewWorktree, setSearchNewWorktree] = useState<{
    repo: Repo;
    branch: string;
    newBranch: boolean;
    startPoint?: string;
    /** + Worktree from the PR view: the dialog names the change request. */
    changeRequest?: OpenChangeRequest;
  } | null>(null);
  // Seed from the window-bound profile synchronously. Besides avoiding an
  // empty first frame, this lets Sidebar mount with the restored id and treat
  // it as continuity rather than as a new search jump that should widen the
  // user's persisted lens.
  const [selection, setSelection] = useState<WorktreeSelection | null>(() => {
    const profileId = windowProfileId();
    return profileId === null ? null : readStoredWorktreeSelection(profileId);
  });
  /**
   * A change request picked in the sidebar. While set, the main pane and the
   * rail show it instead of the worktree; `selection` is kept, so leaving
   * the change request (Esc, or picking any worktree) goes back to it.
   */
  const [changeRequest, setChangeRequest] = useState<ChangeRequestPick | null>(null);
  const [stackPick, setStackPick] = useState<StackPick | null>(null);
  const [stackSelectedBranch, setStackSelectedBranch] = useState<string>();
  const closeStack = useCallback(() => setStackPick(null), []);
  const selectStack = useCallback((pick: StackPick) => {
    if (pick.stack.closed) return;
    setChangeRequest(null);
    setStackPick(pick);
    setStackSelectedBranch(pick.branch);
  }, []);
  const [stackLaneColors, setStackLaneColors] = useState<StackLaneColors>();
  const updateStackLaneColors = useCallback((next: StackLaneColors) => {
    setStackLaneColors(previous => previous?.repoId === next.repoId && previous.worktreeId === next.worktreeId &&
      previous.byBranch.size === next.byBranch.size &&
      [...next.byBranch].every(([branch, color]) => previous.byBranch.get(branch) === color) ? previous : next);
  }, []);
  const restoredSelectionForProfileRef = useRef<string | null>(null);
  const worktreePrMonitorIdRef = useRef(crypto.randomUUID());
  // A queued "jump to this repo (and optionally this worktree)" — from ⌘F
  // picks and cross-window reveals — resolved once the repo list has it.
  const [pendingReveal, setPendingReveal] =
    useState<PendingRepoReveal | null>(null);

  const {
    profiles,
    activeProfile,
    loadState: profileLoadState,
    retry: retryProfiles,
    openProfile,
    createProfile,
    updateProfile,
    setRoots,
    pickDirectories
  } = useProfiles();
  const [profileModal, setProfileModal] = useState<
    { mode: "create" } | { mode: "edit"; profile: Profile } | null
  >(null);
  const {
    repos,
    loadState: repoLoadState,
    retry: retryRepos,
    removalProgress,
    refreshingRepoIds,
    setRepoPin,
    setWorktreePin,
    setBranchPin,
    createWorktree,
    removeWorktrees,
    persistWorktreeOrder,
    persistRepoOrder,
    computeRepoState,
    refreshPullRequest,
    refreshRepoWorktrees
  } = useRepoTree(activeProfile?.id ?? null);

  // Main refuses a folder another profile has. Where nothing on screen is left
  // to say so, a toast does.
  const setRootsOrSay = useCallback(
    async (profileId: string, roots: string[]): Promise<string | null> => {
      const refusal = await setRoots(profileId, roots);
      if (refusal !== null) showErrorToast({ title: "Couldn’t add folders", message: refusal });
      return refusal;
    },
    [setRoots]
  );
  // Add one or more folders to the active profile in a single native dialog.
  const addFolders = useCallback(async () => {
    if (activeProfile === null) return;
    const picked = await pickDirectories();
    if (picked.length === 0) return;
    await setRootsOrSay(activeProfile.id, [...activeProfile.roots, ...picked]);
  }, [activeProfile, pickDirectories, setRootsOrSay]);
  // Add ▾ → Rescan folders: look through the profile's folders now rather
  // than waiting for main's next walk, and say what turned up.
  const rescanFolders = useCallback(async () => {
    if (activeProfile === null) return;
    const rootCount = activeProfile.roots.length;
    showInfoToast({
      key: RESCAN_FOLDERS_TOAST_KEY,
      title: "Rescanning folders…",
      message: `Looking through ${rootCount} ${rootCount === 1 ? "folder" : "folders"} for repositories.`,
      showCopyAction: false,
      sticky: true
    });
    const r = await dispatch("profile:rescan", { profileId: activeProfile.id });
    if (r.ok) {
      showInfoToast(rescanFoldersToast(r.value.added, rootCount));
    } else {
      showErrorToast({
        key: RESCAN_FOLDERS_TOAST_KEY,
        title: "Couldn't rescan folders",
        message: r.error.message
      });
    }
  }, [activeProfile]);
  // First-run setup. Per profile, because PwrGit is one window per profile — a
  // second profile is a second first run. `replay` is the Help-menu re-entry,
  // which shows the wizard without ever clearing the completion flag.
  const [onboardingReplay, setOnboardingReplay] = useState(false);
  const [onboardingDone, setOnboardingDone] = useState(false);
  /** Where a replay opens: Welcome from Help, or the first step "Finish
   *  setup" named. */
  const [onboardingStep, setOnboardingStep] = useState<WizardStep | undefined>();
  /** Find my repositories: inline on the start screen, else a dialog. */
  const [findOpen, setFindOpen] = useState(false);
  const forgeStatuses = useForgeStatuses();
  // What Git itself would write: a profile with no name or e-mail of its own
  // commits with these, so Finish setup does not call them missing.
  const [gitIdentity, setGitIdentity] = useState<{
    name: string | null;
    email: string | null;
  } | null>(null);
  useEffect(() => {
    let live = true;
    void dispatch("git:readIdentity", undefined).then((result) => {
      if (live && result.ok) setGitIdentity({ name: result.value.name, email: result.value.email });
    });
    return () => {
      live = false;
    };
  }, []);
  const unanswered = useMemo(
    () =>
      activeProfile === null
        ? []
        : unansweredSteps({
            authorName: activeProfile.authorName ?? null,
            email: activeProfile.email,
            forgeConnected:
              forgeStatuses === undefined
                ? null
                : forgeStatuses.some((f) => forgeProductState(f) === "connected"),
            gitIdentity
          }),
    [activeProfile, forgeStatuses, gitIdentity]
  );
  // "Finish setup" reopens the wizard at the first unanswered step. Like
  // Help's replay it never touches the completion flag.
  const finishSetup = useCallback((step: WizardStep) => {
    setOnboardingStep(step);
    setOnboardingDone(false);
    setOnboardingReplay(true);
  }, []);
  const showOnboarding =
    activeProfile !== null &&
    (onboardingReplay ||
      (!activeProfile.onboardingCompleted && !onboardingDone));

  const dismissOnboarding = useCallback(
    (persistCompleted: boolean) => {
      setOnboardingReplay(false);
      setOnboardingDone(true);
      if (!persistCompleted || activeProfile === null) return;
      void dispatch("profile:completeOnboarding", {
        profileId: activeProfile.id
      });
    },
    [activeProfile]
  );

  const setOnboardingIdentity = useCallback(
    async (
      profileId: string,
      identity: { authorName: string; email: string }
    ): Promise<string | null> =>
      updateProfile({
        profileId,
        authorName: identity.authorName,
        email: identity.email
      }),
    [updateProfile]
  );

  const worktreeState = useWorktreeState(selection?.worktreeId ?? null);
  const [selectedCommits, setSelectedCommits] = useState<Set<string>>(
    new Set()
  );
  const [rebaseAction, setRebaseAction] = useState<RebaseOperation | null>(
    null
  );
  const [diffTarget, setDiffTarget] = useState<DiffTarget | null>(null);
  const [fileInsightTarget, setFileInsightTarget] = useState<{
    path: string;
    context: FileInsightContext;
    tab: FileInsightTab;
    /** Blame opens with this line in view. */
    line?: number;
    /** Which side of the index the opener was looking at, when it had one. */
    staged?: boolean;
  } | null>(null);
  const closeDiff = useCallback(() => {
    setFileInsightTarget(null);
    setDiffTarget(null);
  }, []);
  const closeEmptyDiff = useCallback((target: DiffTarget) => {
    setDiffTarget((current) => current === target ? null : current);
  }, []);
  // A commit clicked in the lineage — the rail shows its file list, scoped
  // like the WIP Changes tab; files open one-file diffs in the main pane.
  const [commitFocus, setCommitFocus] = useState<{
    hash: string;
    subject: string;
  } | null>(null);
  const [searchableCommits, setSearchableCommits] = useState<Commit[]>([]);
  const [commitReveal, setCommitReveal] = useState<{
    hash: string;
    requestId: number;
    tagName?: string;
    tagKind?: "annotated" | "lightweight";
  } | null>(null);

  const [pendingTag, setPendingTag] = useState<{
    worktreeId: string;
    tag: TagSummary;
  } | null>(null);

  // Clear commit selection + any open diff when the worktree changes.
  useEffect(() => {
    setSelectedCommits(new Set());
    setRebaseAction(null);
    setDiffTarget(null);
    setFileInsightTarget(null);
    setCommitFocus(null);
    setSearchableCommits([]);
    setCommitReveal(null);
  }, [selection?.worktreeId]);

  useEffect(() => {
    if (pendingTag === null) return;
    // The request is for one worktree and one moment. If the selection lands
    // somewhere else — the user kept navigating while this was in flight —
    // abandon it rather than leaving it armed to fire the next time they
    // happen back, which would hijack a navigation they did not ask for.
    if (selection?.worktreeId !== pendingTag.worktreeId) {
      setPendingTag(null);
      return;
    }
    setFileInsightTarget(null);
    setDiffTarget(null);
    setCommitFocus({ hash: pendingTag.tag.targetId, subject: pendingTag.tag.name });
    setRailCollapsed(false);
    setCommitReveal((current) => ({
      hash: pendingTag.tag.targetId,
      tagName: pendingTag.tag.name,
      tagKind: pendingTag.tag.kind,
      requestId: (current?.requestId ?? 0) + 1
    }));
    setPendingTag(null);
  }, [pendingTag, selection?.worktreeId]);

  // A commit Back or Forward re-opens once its worktree is selected again —
  // after the worktree-change effect above has cleared the last one, the
  // same sequencing `pendingTag` uses.
  const [pendingCommit, setPendingCommit] = useState<{
    worktreeId: string;
    commit: { hash: string; subject: string };
  } | null>(null);
  useEffect(() => {
    if (pendingCommit === null) return;
    if (selection?.worktreeId !== pendingCommit.worktreeId) {
      setPendingCommit(null);
      return;
    }
    setCommitFocus(pendingCommit.commit);
    setCommitReveal((current) => ({
      hash: pendingCommit.commit.hash,
      requestId: (current?.requestId ?? 0) + 1
    }));
    setPendingCommit(null);
  }, [pendingCommit, selection?.worktreeId]);

  const clearSelection = useCallback(() => {
    setSelectedCommits(new Set());
    setRebaseAction(null);
  }, []);

  const startRebase = useCallback((op: RebaseOperation) => {
    setRebaseAction(op);
    setRailCollapsed(false);
  }, []);
  // "Edit history from here" on a commit: the run from HEAD down to it
  // replaces any selection, and the rail opens on the chosen operation.
  const editHistory = useCallback(
    (hashes: string[], op: RebaseOperation) => {
      setSelectedCommits(new Set(hashes));
      startRebase(op);
    },
    [startRebase]
  );

  // ⌘K / ⌘F (and Ctrl variants) open the repo switcher; Escape closes it. Under
  // a dialog the chord is the dialog's: macOS fields edit with Ctrl+K and Ctrl+F.
  // ⌘F is the muscle-memory "find" — nothing else claims find yet; if an
  // in-diff text search lands later, scope ⌘F by focus then.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented) return;
      const key = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && (key === "k" || key === "f")) {
        if (isModalOpen()) return;
        e.preventDefault();
        openPalette();
      } else if (e.key === "Escape" && overlayOpen) {
        e.preventDefault();
        leavePalette();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [leavePalette, openPalette, overlayOpen]);

  // A branch with no worktree can't be selected — offer to give it one. A
  // remote-only branch is created from the fetched ref; a local branch already
  // exists, so the modal checks it out rather than creating it again.
  const openBranchWorktreeModal = useCallback(
    (repo: Repo, branch: BranchReveal) => {
      setSearchNewWorktree(
        branch.kind === "remote"
          ? {
              repo,
              branch: branch.name,
              newBranch: true,
              startPoint: branch.fullName
            }
          : { repo, branch: branch.name, newBranch: false }
      );
    },
    []
  );

  // Creating a worktree is a "take me there" action, not a filing action: the
  // user named a branch because they want to work on it. Select the worktree
  // the create just indexed, so it doesn't land unfound among a repo's other
  // hundred. Reports the failure message the modals render, as before.
  const createAndRevealWorktree = useCallback(
    async (
      repoId: string,
      branch: string,
      newBranch: boolean,
      startPoint?: string
    ): Promise<string | null> => {
      const result = await createWorktree(repoId, branch, newBranch, startPoint);
      if (!result.ok) return result.message;
      if (result.worktreeId !== null) {
        setPendingReveal(
          pendingRevealForCreatedWorktree(repoId, result.worktreeId)
        );
      }
      return null;
    },
    [createWorktree]
  );

  // Resolve a reveal once this window's repos have loaded: the named worktree
  // if given (⌘F branch hit), else the repo's primary. Another window can ask at
  // any moment, so it waits for an open dialog: moving the window under one
  // changed the worktree it was about, and a branch opened a second one.
  const [revealTurn, setRevealTurn] = useState(0);
  useEffect(() => {
    if (pendingReveal === null) return;
    if (isModalOpen()) return whenNoModal(() => setRevealTurn((turn) => turn + 1));
    const repo = repos.find((r) => r.id === pendingReveal.repoId);
    if (repo === undefined) return;
    if (pendingReveal.branch !== null) {
      openBranchWorktreeModal(repo, pendingReveal.branch);
      setPendingReveal(null);
      return;
    }
    const resolved = resolveWorktreeReveal(pendingReveal, repo.worktrees);
    // A freshly created worktree may not be in this copy of the tree yet; keep
    // the reveal queued rather than falling back to the primary.
    if (resolved.kind === "wait") return;
    if (resolved.kind === "select") {
      setChangeRequest(null);
      setStackPick(null);
      setSelection({ repoId: repo.id, worktreeId: resolved.worktreeId });
      // A repo-name pick must reveal the row even when its primary checkout
      // was already selected and the user has since scrolled it away.
      if (pendingReveal.revealRepoRow === true) requestSidebarReveal(repo.id);
    }
    setPendingReveal(null);
  }, [openBranchWorktreeModal, pendingReveal, repos, revealTurn]);

  // One window per profile: on boot, pick up any reveal queued for this
  // window (a cross-profile ⌘F pick that opened it); afterwards, reveals for
  // an already-open window arrive as ui:revealRepo events.
  useEffect(() => {
    const profileId = windowProfileId();
    if (profileId === null) return;
    void dispatch("window:consumeReveal", { profileId }).then((r) => {
      if (r.ok && r.value.repoId !== null) {
        setPendingReveal({
          repoId: r.value.repoId,
          worktreeId: r.value.worktreeId,
          branch: r.value.branch
        });
      }
    });
    return subscribe("ui:revealRepo", (p) => {
      if (p.profileId === profileId) {
        setPendingReveal({
          repoId: p.repoId,
          worktreeId: p.worktreeId,
          branch: p.branch
        });
      }
    });
  }, []);

  // Native menu actions land in the focused window. (Manage Profiles… opens
  // Settings → Profiles from main; it needs no window to handle it.) The
  // menu bar stays live over a dialog, so both stand down for one: New Profile
  // replaced a half-edited profile form, and Replay turned an unfinished first
  // run into a replay, which never records that setup was done.
  useEffect(() => {
    const offNew = subscribe("ui:newProfile", () => {
      if (document.hasFocus() && !isModalOpen()) setProfileModal({ mode: "create" });
    });
    // Replay is a look, not a reset: it re-opens the wizard without ever
    // clearing `onboardingCompleted`, so the next launch stays quiet.
    const offReplay = subscribe("ui:replayOnboarding", () => {
      if (document.hasFocus() && !isModalOpen()) {
        setOnboardingStep(undefined);
        setOnboardingDone(false);
        setOnboardingReplay(true);
      }
    });
    return () => {
      offNew();
      offReplay();
    };
  }, []);

  // Window title carries the profile so the Window menu / Mission Control can
  // tell the profile windows apart (email-disambiguated on name collisions).
  const windowTitle = profileWindowTitle(profiles, activeProfile);
  useEffect(() => {
    document.title = windowTitle;
  }, [windowTitle]);

  const selectWorktree = useCallback((repo: Repo, worktree: Worktree) => {
    setChangeRequest(null);
    setStackPick(null);
    setSelection({ repoId: repo.id, worktreeId: worktree.id });
  }, []);

  const changeRequestSelection = useMemo<ChangeRequestSelection>(
    () => ({
      selectedKey:
        changeRequest === null
          ? null
          : changeRequestPickKey(changeRequest.repoId, changeRequest.entry),
      select: pick => { setStackPick(null); setChangeRequest(pick); },
      clear: () => setChangeRequest(null)
    }),
    [changeRequest]
  );

  // A toast's repo / remote chip. The repository becomes the working target
  // unless the selection is already in it — sending someone who is working in
  // a linked worktree back to the primary would be a move they did not ask
  // for. The sidebar request is posted either way: it is what expands and
  // scrolls the row when the selection does not change.
  const selectedRepoId = selection?.repoId ?? null;
  const revealInSidebar = useCallback(
    (repoId: string, remote: string | null) => {
      if (selectedRepoId !== repoId) {
        setPendingReveal({ repoId, worktreeId: null, branch: null });
      }
      requestSidebarReveal(repoId, remote);
    },
    [selectedRepoId]
  );

  const onPickSearch = useCallback(
    (hit: RepoSearchHit) => {
      setOverlayOpen(false);
      const branch = branchRevealForSearchHit(hit);
      if (activeProfile !== null && hit.profileId !== activeProfile.id) {
        // Another profile's hit → open/focus THAT profile's window and
        // reveal it there; this window stays put.
        void openProfile(
          hit.profileId,
          hit.repoId,
          hit.worktreeId,
          branch ?? undefined
        );
        return;
      }
      if (branch !== null) {
        const repo = repos.find((candidate) => candidate.id === hit.repoId);
        if (repo !== undefined) {
          openBranchWorktreeModal(repo, branch);
          return;
        }
      }
      setPendingReveal(pendingRevealForSearchHit(hit));
    },
    [activeProfile, openBranchWorktreeModal, openProfile, repos]
  );

  const onPickCommitSearch = useCallback((commit: Commit) => {
    setOverlayOpen(false);
    setFileInsightTarget(null);
    setDiffTarget(null);
    setCommitFocus({ hash: commit.hash, subject: commit.subject });
    setRailCollapsed(false);
    setCommitReveal((current) => ({
      hash: commit.hash,
      requestId: (current?.requestId ?? 0) + 1
    }));
  }, []);

  // A file picked in the command palette opens its details directly. The diff
  // behind the pane is dropped: it belongs to whatever the user was looking at
  // before, and offering to "go back" to an unrelated file's patch is worse
  // than returning to the lineage.
  const onPickFileSearch = useCallback((path: string) => {
    setOverlayOpen(false);
    setDiffTarget(null);
    setCommitFocus(null);
    setFileInsightTarget({
      path,
      context: { kind: "workingTree" },
      tab: "history"
    });
  }, []);

  const showLineageCommit = useCallback((hash: string, subject: string) => {
    if (!searchableCommits.some((commit) => commit.hash === hash)) return false;
    setFileInsightTarget(null);
    setDiffTarget(null);
    setCommitFocus({ hash, subject });
    setRailCollapsed(false);
    setCommitReveal((current) => ({
      hash,
      requestId: (current?.requestId ?? 0) + 1
    }));
    return true;
  }, [searchableCommits]);

  // What the main pane is showing, so the rail can mark it. Split in two
  // because the two lists answer different questions, and a single loose
  // "active path" got the commit list wrong: focusing another commit in the
  // lineage does NOT close an open diff, so a file open at commit A would
  // light up in commit B's list wherever B touched the same path.
  const changesActiveFile = useMemo<{
    path: string;
    staged: boolean | null;
  } | null>(() => {
    if (fileInsightTarget?.context.kind === "workingTree") {
      return {
        path: fileInsightTarget.path,
        staged: fileInsightTarget.staged ?? null
      };
    }
    if (diffTarget?.kind === "file") {
      return { path: diffTarget.path, staged: diffTarget.staged };
    }
    return null;
  }, [fileInsightTarget, diffTarget]);

  const commitView = useMemo<
    { kind: "full" } | { kind: "file"; path: string } | null
  >(() => {
    if (commitFocus === null) return null;
    // File details FIRST, matching changesActiveFile above: they render over
    // the diff, which stays mounted-but-hidden — checking the diff first kept
    // "Full diff" marked while the visible pane showed one file's blame.
    if (
      fileInsightTarget?.context.kind === "commit" &&
      fileInsightTarget.context.hash === commitFocus.hash
    ) {
      return { kind: "file", path: fileInsightTarget.path };
    }
    if (fileInsightTarget !== null) return null;
    if (diffTarget?.kind === "commit" && diffTarget.hash === commitFocus.hash) {
      return { kind: "full" };
    }
    if (
      diffTarget?.kind === "commitFile" &&
      diffTarget.hash === commitFocus.hash
    ) {
      return { kind: "file", path: diffTarget.path };
    }
    return null;
  }, [commitFocus, diffTarget, fileInsightTarget]);

  const selectedRepo = useMemo(
    () => repos.find((r) => r.id === selection?.repoId) ?? null,
    [repos, selection]
  );
  const selectedWorktree =
    selectedRepo?.worktrees.find((w) => w.id === selection?.worktreeId) ?? null;

  // Help → Copy Diagnostics Info: main has already copied the app report and
  // names one window to add the repository it shows and confirm. Main picks,
  // so the toast shows even when Settings or Logs has focus, and only once.
  useEffect(
    () =>
      subscribe("ui:copyDiagnostics", ({ profileId, copied }) => {
        if (profileId === null || profileId !== windowProfileId()) return;
        void dispatch("app:copyDiagnostics", {
          repository: diagnosticsRepository(selectedRepo, selectedWorktree)
        }).then((result) => {
          const toast = diagnosticsCopiedToast(copied, result);
          if (toast === null) return;
          if (toast.tone === "error") {
            showErrorToast({
              title: "Could not copy diagnostics info",
              message: toast.message
            });
          } else {
            showInfoToast({
              key: "diagnostics-copied",
              title: "Diagnostics info copied",
              message: toast.message
            });
          }
        });
      }),
    [selectedRepo, selectedWorktree]
  );

  const changeRequestRepo = useMemo(
    () =>
      changeRequest === null
        ? null
        : (repos.find((r) => r.id === changeRequest.repoId) ?? null),
    [changeRequest, repos]
  );
  // Any worktree of the change request's repository: the object store is
  // shared, so a commit's diff and an image preview read through it.
  const changeRequestWorktreeId =
    changeRequestRepo?.worktrees.find((w) => w.isPrimary && !w.missing)?.id ??
    changeRequestRepo?.worktrees.find((w) => !w.missing)?.id ??
    null;
  const shownChangeRequest = changeRequestRepo === null ? null : changeRequest;
  const stackRepo = stackPick ? repos.find(repo => repo.id === stackPick.repoId) : undefined;
  const { snapshot: shownStacks, refresh: refreshShownStacks } = useStackSnapshot(stackRepo?.id, stackRepo?.profileId);
  const latestShownStacks = useRef(shownStacks);
  const appliedStackPick = useRef<{ pick: StackPick; previousSnapshot: StackSnapshot | undefined } | null>(null);
  useLayoutEffect(() => { latestShownStacks.current = shownStacks; }, [shownStacks]);
  const stackOperation = useStackOperation(stackRepo, stackPick?.stack.id, (repoId, updated) => {
    const pick = { repoId, stack: updated };
    // Apply may change the stack ID before the next catalog snapshot arrives.
    appliedStackPick.current = { pick, previousSnapshot: latestShownStacks.current };
    setStackPick(pick);
    refreshShownStacks();
  }, showRail);
  const awaitingSnapshot = appliedStackPick.current?.pick === stackPick &&
    appliedStackPick.current?.previousSnapshot === shownStacks;
  const stack = stackPick && stackRepo
    ? shownStacks && !awaitingSnapshot
      ? shownStacks.stacks.find(model => !model.closed && model.id === stackPick.stack.id) ??
        (stackOperation.pending === "run" ? stackPick.stack : null)
      : stackPick.stack
    : null;
  useEffect(() => {
    if (stackPick && stack === null) setStackPick(current => current === stackPick ? null : current);
  }, [stack, stackPick]);
  const shownStackBranch = stack?.layers.find(layer => layer.branch === stackSelectedBranch)?.branch ?? stack?.layers.at(-1)?.branch;
  const requestedStackAction = useRef<StackPick | null>(null);
  useEffect(() => {
    if (stackPick?.action && stack && stackOperation.pending === null && stackPick !== requestedStackAction.current) {
      requestedStackAction.current = stackPick;
      void stackOperation.requested(stackPick.action);
    }
  }, [stack, stackOperation, stackPick]);
  const stackWritable = !!shownStacks && !shownStacks.readOnly && !shownStacks.busy && stackOperation.pending === null;
  const stackStage = stackOperation.stage;
  const stackWorktreeId = selectedWorktree?.repoId === stackRepo?.id ? selectedWorktree?.id : undefined;
  const stackRunningBranch = stackOperation.pending === "run" && stackStage.phase === "plan" ? stackStage.plan.moves[0]?.branch : undefined;
  const stackFresh = stackStage.phase === "done" ? new Set(stackStage.applied.plan.moves.map(move => move.branch)) : undefined;
  const visibleStackLanes = stackLaneColors?.worktreeId === selectedWorktree?.id &&
    stackLaneColors?.repoId === selectedRepo?.id ? stackLaneColors : undefined;
  const stackNavigation = useMemo(() => ({ pick: stackPick, select: selectStack, lanes: visibleStackLanes }),
    [stackPick, selectStack, visibleStackLanes]);
  const { snapshot: lineageStacks } = useStackSnapshot(selectedRepo?.id, selectedRepo?.profileId);
  const { snapshot: changeRequestStacks } = useStackSnapshot(changeRequestRepo?.id, changeRequestRepo?.profileId);
  const changeRequestStackPosition = shownChangeRequest && stackPositionForPr(changeRequestStacks?.stacks ?? [], shownChangeRequest.entry.pr, shownChangeRequest.entry.forgeRepo);
  const lineageVisible = stack === null && shownChangeRequest === null && diffTarget === null && fileInsightTarget === null;
  const visibleLineageRepoId = lineageVisible && selectedWorktree !== null ? selectedWorktree.repoId : null;
  useLayoutEffect(() => {
    setVisibleLineageRepo(visibleLineageRepoId);
    return () => setVisibleLineageRepo(null);
  }, [visibleLineageRepoId]);
  const changeRequestState = useChangeRequestView(shownChangeRequest, changeRequestWorktreeId);
  const changeRequestBodyRef = useRef<HTMLDivElement>(null);
  const focusChangeRequestFile = useCallback((path: string) => {
    const target = changeRequestBodyRef.current?.querySelector<HTMLElement>(
      `.diff-file[data-path="${CSS.escape(path)}"]`
    );
    target?.scrollIntoView({ block: "start" });
  }, []);
  const leaveChangeRequest = useCallback(() => setChangeRequest(null), []);
  const goToChangeRequestWorktree = useCallback(
    (worktreeId: string) => {
      if (changeRequestRepo === null) return;
      setPendingReveal({ repoId: changeRequestRepo.id, worktreeId, branch: null });
    },
    [changeRequestRepo]
  );
  // + Worktree from the view: the sidebar row's own path — re-locate the head
  // with git (fetching it when it is not here), then New worktree, naming
  // the change request.
  const createChangeRequestWorktree = useCallback(
    async (entry: ChangeRequestEntry) => {
      if (changeRequestRepo === null) return;
      const location = await reachableLocation(changeRequestRepo.id, entry);
      if (location === null) return;
      if (location.kind === "worktree") {
        goToChangeRequestWorktree(location.worktreeId);
        return;
      }
      const args = worktreeArgsFor(location);
      if (args === null) return;
      // The fetch may land in another dialog, even another New worktree.
      whenNoModal(() =>
        setSearchNewWorktree({
          repo: changeRequestRepo,
          branch: args.branch,
          newBranch: args.newBranch,
          ...(args.startPoint === undefined ? {} : { startPoint: args.startPoint }),
          changeRequest: entry.pr
        })
      );
    },
    [changeRequestRepo, goToChangeRequestWorktree]
  );
  // A repository removed from under the view leaves nothing to show.
  useEffect(() => {
    if (changeRequest !== null && changeRequestRepo === null && repoLoadState.status !== "loading") {
      setChangeRequest(null);
    }
  }, [changeRequest, changeRequestRepo, repoLoadState.status]);

  // A returning profile opens exactly where it left off. Reconcile once, when
  // that profile's repository tree first arrives, so an id that went stale
  // between launches falls back safely. Live removals remain different: they
  // deliberately clear the current timeline instead of silently switching the
  // user to another checkout mid-session.
  useEffect(() => {
    // A queued reveal is an explicit navigation request. Let it select (or
    // keep waiting for) its target before stale boot state chooses a fallback.
    if (
      activeProfile === null ||
      repoLoadState.status === "loading" ||
      pendingReveal !== null ||
      restoredSelectionForProfileRef.current === activeProfile.id
    ) {
      return;
    }
    const preferred =
      selection ?? readStoredWorktreeSelection(activeProfile.id);
    if (preferred === null) {
      restoredSelectionForProfileRef.current = activeProfile.id;
      return;
    }
    // A stored selection can outlive every indexed repo. Wait for a real
    // candidate before choosing a safe fallback instead of clearing it during
    // a transient empty load.
    if (repos.length === 0) return;
    const resolved = resolveWorktreeSelection(repos, preferred);
    restoredSelectionForProfileRef.current = activeProfile.id;
    if (
      resolved !== null &&
      (resolved.repoId !== selection?.repoId ||
        resolved.worktreeId !== selection?.worktreeId)
    ) {
      setSelection(resolved);
    }
  }, [
    activeProfile,
    pendingReveal,
    repoLoadState.status,
    repos,
    selection
  ]);

  useEffect(() => {
    if (activeProfile !== null && selection !== null) {
      storeWorktreeSelection(activeProfile.id, selection);
    }
  }, [activeProfile, selection]);

  // Reconciliation can remove the selected worktree without changing its
  // persisted selection id. Do not leave that vanished timeline searchable.
  useEffect(() => {
    if (selectedWorktree !== null) return;
    setSearchableCommits([]);
    setCommitReveal(null);
    setCommitFocus(null);
  }, [selectedWorktree]);

  // A selected linked worktree contributes a durable reason to the same
  // main-process PR monitor used by visible commits. Replacing or unmounting
  // this reason cannot stop a PR that another surface still needs.
  useEffect(() => {
    const target =
      selectedRepo === null ||
      selectedWorktree === null ||
      selectedWorktree.isDefaultBranch
        ? undefined
        : {
            repoId: selectedRepo.id,
            worktreeId: selectedWorktree.id,
            branch: selectedWorktree.branch
          };
    void dispatch("pr:replaceWorktreeMonitor", {
      monitorId: worktreePrMonitorIdRef.current,
      ...(target === undefined ? {} : { target })
    });
    return () => {
      void dispatch("pr:replaceWorktreeMonitor", {
        monitorId: worktreePrMonitorIdRef.current
      });
    };
  }, [
    selectedRepo?.id,
    selectedWorktree?.branch,
    selectedWorktree?.id,
    selectedWorktree?.isDefaultBranch
  ]);

  // No PR and terminal PRs need an independent branch-name lookup: a branch
  // can be reused for a later PR that exact-number status polling cannot find.
  // Open PRs use only the shared status monitor until they become terminal.
  useEffect(() => {
    if (
      selectedRepo === null ||
      selectedWorktree === null ||
      selectedWorktree.isDefaultBranch ||
      selectedWorktree.pr?.state === "open"
    ) {
      return;
    }
    const intervalId = window.setInterval(() => {
      refreshPullRequest(selectedRepo.id, selectedWorktree.branch, "scheduled");
    }, 60_000);
    return () => window.clearInterval(intervalId);
  }, [
    refreshPullRequest,
    selectedRepo?.id,
    selectedWorktree?.branch,
    selectedWorktree?.isDefaultBranch,
    selectedWorktree?.pr
  ]);

  // Back / Forward over the selection (design: Back Forward Navigation, 2a,
  // 3a). Recorded by watching `selection`, so every way of moving — sidebar,
  // PR row, ⌘K, lineage chip, title-bar switcher, tag Locate, clone — is
  // covered without touching one of them.
  const captureRiders = useCallback((): NavigationRiders => {
    const anchor = snapshotSidebarAnchor();
    return {
      ...(commitFocus === null ? {} : { commit: commitFocus }),
      ...(anchor === undefined ? {} : { anchor })
    };
  }, [commitFocus]);
  const restoreLocation = useCallback((location: NavigationLocation) => {
    // Posted before the selection moves, so the sidebar's first render on the
    // restored worktree already knows which row to put back.
    if (location.anchor !== undefined) restoreSidebarAnchor(location.anchor);
    setPendingReveal(null);
    // Every other way of selecting a worktree leaves a change request open in
    // place; so does this one.
    setChangeRequest(null);
    setStackPick(null);
    setSelection({ repoId: location.repoId, worktreeId: location.worktreeId });
    setPendingCommit(
      location.commit === undefined
        ? null
        : { worktreeId: location.worktreeId, commit: location.commit }
    );
  }, []);
  const liveWorktreeIds = useMemo(
    () =>
      repoLoadState.status === "ready" && repos.length > 0
        ? new Set(repos.flatMap((repo) => repo.worktrees.map((w) => w.id)))
        : undefined,
    [repoLoadState.status, repos]
  );
  const history = useNavigationHistory({
    profileId: windowProfileId(),
    current: selection,
    restore: restoreLocation,
    capture: captureRiders,
    liveWorktreeIds
  });
  const placeLabel = useCallback(
    (location: NavigationLocation): string => {
      const repo = repos.find((candidate) => candidate.id === location.repoId);
      const worktree = repo?.worktrees.find(
        (candidate) => candidate.id === location.worktreeId
      );
      return repo === undefined || worktree === undefined
        ? "Removed worktree"
        : `${repo.name} › ${worktree.branch}`;
    },
    [repos]
  );
  // A change request read in place, the diff and file details are overlays on
  // a place, not places: the first Back closes the top one without spending an
  // entry, as Esc does.
  const goBack = useCallback(() => {
    if (stack !== null) {
      closeStack();
      return;
    }
    if (shownChangeRequest !== null) {
      setChangeRequest(null);
      return;
    }
    if (fileInsightTarget !== null) {
      setFileInsightTarget(null);
      return;
    }
    if (diffTarget !== null) {
      setDiffTarget(null);
      return;
    }
    history.goBack();
  }, [closeStack, diffTarget, fileInsightTarget, history, shownChangeRequest, stack]);
  const goForward = useCallback(() => history.goForward(), [history]);
  useHistoryNavHotkeys({ onBack: goBack, onForward: goForward });
  const backTarget = history.stacks.back[history.stacks.back.length - 1];
  const forwardTarget = history.stacks.forward[0];
  const backLabel =
    stack !== null ? "Lineage" : shownChangeRequest !== null
      ? selectedWorktree === null
        ? undefined
        : selectedWorktree.branch
      : fileInsightTarget !== null
      ? diffTarget === null
        ? "Lineage"
        : "the diff"
      : diffTarget !== null
        ? "Lineage"
        : backTarget === undefined
          ? undefined
          : placeLabel(backTarget);
  const historyControls = {
    canGoBack:
      history.canGoBack ||
      stack !== null ||
      shownChangeRequest !== null ||
      diffTarget !== null ||
      fileInsightTarget !== null,
    canGoForward: history.canGoForward,
    ...(backLabel === undefined ? {} : { backLabel }),
    ...(forwardTarget === undefined
      ? {}
      : { forwardLabel: placeLabel(forwardTarget) }),
    onBack: goBack,
    onForward: goForward,
    menuItems: () =>
      buildHistoryMenu({
        stacks: history.stacks,
        label: placeLabel,
        goBack: history.goBack,
        goForward: history.goForward,
        now: Date.now()
      })
  };

  // The start screen is drawn from the profile having no repositories, never
  // from the current lens being empty (card 4c). `repos` is the whole
  // profile; the lens filters only inside the sidebar.
  const showStartScreen =
    activeProfile !== null &&
    repos.length === 0 &&
    repoLoadState.status !== "error";

  const gridTemplateColumns = `${sidebar.width}px minmax(0, 1fr) ${
    railCollapsed ? "0px" : `${rail.width}px`
  }`;

  return (
    <div className="app">
      <TitleBar
        onOpenSearch={openPalette}
        {...(activeProfile ? {
          onOpenContributions: () => {
            void dispatch("contribution:openWindow", { profileId: activeProfile.id });
          }
        } : {})}
        repo={stack && stackRepo ? stackRepo : shownChangeRequest === null ? selectedRepo : changeRequestRepo}
        worktree={stack !== null ? null : selectedWorktree}
        history={historyControls}
        {...(shownChangeRequest === null
          ? {}
          : { changeRequest: changeRequestState.view?.entry ?? shownChangeRequest.entry })}
        /* The branch picker refused because another worktree holds the branch.
           Every other branch surface answers that by going to that worktree —
           git will not check a branch out twice, and its refusal teaches the
           reader nothing they wanted to know. Only the title bar had to be
           told how, because it is the one switch surface with no list of
           worktrees of its own. */
        onRevealBranchWorktree={(branch) => {
          const holder = selectedRepo?.worktrees.find(
            (candidate) => candidate.branch === branch
          );
          if (selectedRepo === null || holder === undefined) {
            showErrorToast({
              title: "Switch failed",
              message: `${branch} is checked out in another worktree.`,
              ...(selectedRepo === null
                ? {}
                : { subject: { repoId: selectedRepo.id } })
            });
            return;
          }
          setPendingReveal({
            repoId: selectedRepo.id,
            worktreeId: holder.id,
            branch: null
          });
        }}
      />

      <StackNavigationContext.Provider value={stackNavigation}>
      <ChangeRequestSelectionContext.Provider value={changeRequestSelection}>
      <div className="app-body" style={{ gridTemplateColumns }}>
        <Sidebar
          onLocateTag={(repoId, tag) => {
            const repo = repos.find((r) => r.id === repoId);
            const worktree =
              repo?.worktrees.find((w) => w.id === selection?.worktreeId && !w.missing) ??
              repo?.worktrees.find((w) => w.isPrimary && !w.missing) ??
              repo?.worktrees.find((w) => !w.missing);
            if (worktree === undefined) {
              showErrorToast({
                title: "Cannot locate tag",
                message: "No available worktree for this repository.",
                subject: { repoId }
              });
              return;
            }
            setChangeRequest(null);
            setStackPick(null);
            setSelection({ repoId, worktreeId: worktree.id });
            setPendingTag({ worktreeId: worktree.id, tag });
          }}
          profiles={profiles}
          activeProfile={activeProfile}
          profileLoadState={profileLoadState}
          onRetryProfiles={() => void retryProfiles()}
          onSwitchProfile={(id) => void openProfile(id)}
          repos={repos}
          repoLoadState={repoLoadState}
          onRetryRepos={() => void retryRepos()}
          selectedWorktreeId={selection?.worktreeId ?? null}
          onSelectWorktree={selectWorktree}
          onSetRepoPin={setRepoPin}
          onSetWorktreePin={setWorktreePin}
          onSetBranchPin={setBranchPin}
          onRemoveWorktree={(id) => void removeWorktrees([id])}
          onRemoveWorktrees={removeWorktrees}
          onCreateWorktree={createAndRevealWorktree}
          onPersistOrder={persistWorktreeOrder}
          onPersistRepoOrder={persistRepoOrder}
          onExpandRepo={computeRepoState}
          refreshingRepoIds={refreshingRepoIds}
          onRefreshRepo={(repo) => void refreshRepoWorktrees(repo)}
          onRefreshPullRequest={(repoId, branch) =>
            refreshPullRequest(repoId, branch, "user")
          }
          onCloneRepo={() => setCloneOpen(true)}
          onForkRepo={(seed, checkout) => void openForkDialog(seed, checkout)}
          onForkCheckout={openForkCheckout}
          onOpenRepoSetup={(repo) => { setSetupPage("hooks"); setSetupRepo(repo); }}
          onAddFolder={() => void addFolders()}
          onFindRepositories={() => setFindOpen(true)}
          onRescanFolders={() => void rescanFolders()}
          onNewProfile={() => setProfileModal({ mode: "create" })}
          onManageProfile={() =>
            activeProfile !== null &&
            setProfileModal({ mode: "edit", profile: activeProfile })
          }
        />

        <PaneResizer
          side="left"
          offset={sidebar.width}
          width={sidebar.width}
          min={sidebar.min}
          max={sidebar.max}
          onPointerDown={sidebar.onPointerDown}
          onNudge={sidebar.nudge}
          onReset={sidebar.reset}
          ariaLabel="Resize sidebar"
        />

        <main className="pane pane--main" data-testid="main">
          {shownChangeRequest !== null && (
            <ChangeRequestView
              key={changeRequestPickKey(shownChangeRequest.repoId, shownChangeRequest.entry)}
              entry={shownChangeRequest.entry}
              repoId={shownChangeRequest.repoId}
              {...(changeRequestStackPosition ? { stackPosition: changeRequestStackPosition } : {})}
              stackWritable={!!changeRequestStacks && !changeRequestStacks.readOnly && !changeRequestStacks.busy}
              state={changeRequestState}
              manyRemotes={shownChangeRequest.manyRemotes}
              worktreeId={changeRequestWorktreeId}
              now={Date.now()}
              bodyRef={changeRequestBodyRef}
              onGoToWorktree={goToChangeRequestWorktree}
              onCreateWorktree={(entry) => void createChangeRequestWorktree(entry)}
              onClose={leaveChangeRequest}
              {...(railCollapsed ? { onShowRail: showRail } : {})}
            />
          )}
          {stack && stackRepo && <StackView stack={stack} repoId={stackRepo.id} onClose={closeStack}
            writable={stackWritable} selectedBranch={shownStackBranch} onSelectBranch={setStackSelectedBranch}
            toolbar={shownStacks?.busy ? <>
              <span role="status">{shownStacks.busy}</span>
              {shownStacks.recoveryAvailable && <button type="button" className="stack-button"
                disabled={stackOperation.pending !== null} onClick={() => void stackOperation.recover()}>Recover stack</button>}
            </> : <StackToolbar key={stack.id} stack={stack} disabled={!stackWritable}
              onPlan={action => void stackOperation.requested(action)} />}
            {...(stackWritable ? { onPlan: action => void stackOperation.requested(action) } : {})}
            {...(stackRunningBranch ? { runningBranch: stackRunningBranch } : {})}
            {...(stackFresh ? { fresh: stackFresh } : {})}
            {...(railCollapsed ? { onShowRail: showRail } : {})} />}
          {selectedRepo !== null && selectedWorktree !== null ? (
            // Hidden, not unmounted, while a change request is shown: going
            // back is instant, the way the graph stays under an open diff.
            <div
              className="worktree-view"
              style={{ display: shownChangeRequest === null && stack === null ? "contents" : "none" }}
            >
              <WorktreeHeader
                repo={selectedRepo}
                worktree={selectedWorktree}
                state={worktreeState}
                onOpenSetup={(page = "hooks") => { setSetupPage(page); setSetupRepo(selectedRepo); }}
                onRevealWorktree={revealWorktree}
                {...(railCollapsed ? { onShowRail: showRail } : {})}
              />
              {/* Keep the lineage graph mounted while a diff is shown — hidden,
                  not unmounted — so returning to it is instant (its multi-branch
                  query is expensive to re-run). */}
              <div
                className="graph-wrap"
                style={{
                  display:
                    diffTarget !== null || fileInsightTarget !== null
                      ? "none"
                      : "flex"
                }}
              >
                <LineageGraph
                  repoId={selectedRepo.id}
                  {...(lineageStacks ? { stacks: lineageStacks.stacks } : {})}
                  onStackLaneColors={updateStackLaneColors}
                  stackWritable={!!lineageStacks && !lineageStacks.readOnly && !lineageStacks.busy}
                  repoName={selectedRepo.name}
                  worktreeId={selectedWorktree.id}
                  worktreePath={selectedWorktree.path}
                  viewingBranch={selectedWorktree.branch}
                  activeEmail={activeProfile?.email ?? ""}
                  selectedCommits={selectedCommits}
                  focusedCommit={commitFocus?.hash ?? null}
                  revealCommit={commitReveal}
                  onEditHistory={editHistory}
                  onCommitsChange={setSearchableCommits}
                  onOpenCommit={(hash, subject) => {
                    setCommitFocus({ hash, subject });
                    setRailCollapsed(false);
                  }}
                  onRevealCreatedWorktree={(worktreeId) =>
                    setPendingReveal(
                      pendingRevealForCreatedWorktree(
                        selectedRepo.id,
                        worktreeId
                      )
                    )
                  }
                  onRevealWorktree={revealWorktree}
                />
                {selectedCommits.size > 0 && (
                  <SelectionBar
                    count={selectedCommits.size}
                    onSquash={() => startRebase("squash")}
                    onReorder={() => startRebase("reorder")}
                    onOpenRebaseTool={() =>
                      startRebase(rebaseAction ?? "squash")
                    }
                    onClear={clearSelection}
                  />
                )}
              </div>
              {diffTarget !== null && (
                <ErrorBoundary
                  resetKey={diffTarget}
                  fallback={({ error, reset }) => (
                    <PaneErrorFallback
                      title="Diff"
                      error={error}
                      hidden={fileInsightTarget !== null}
                      onRetry={reset}
                      onClose={closeDiff}
                    />
                  )}
                >
                  <DiffPane
                    worktreeId={selectedWorktree.id}
                    target={diffTarget}
                    onOpenFile={(path, staged) =>
                      setDiffTarget({ kind: "file", path, staged })
                    }
                    hidden={fileInsightTarget !== null}
                    onOpenFileInsight={(path, context, tab, line) =>
                      setFileInsightTarget({
                        path,
                        context,
                        tab,
                        ...(line === undefined ? {} : { line })
                      })
                    }
                    onClose={closeDiff}
                    onCloseEmpty={closeEmptyDiff}
                  />
                </ErrorBoundary>
              )}
              {fileInsightTarget !== null && (
                <ErrorBoundary
                  resetKey={fileInsightTarget}
                  fallback={({ error, reset }) => (
                    <PaneErrorFallback
                      title="File details"
                      error={error}
                      onRetry={reset}
                      onClose={() => setFileInsightTarget(null)}
                    />
                  )}
                >
                  <FileInsightsPane
                    key={`${fileInsightTarget.path}:${insightContextKey(
                      fileInsightTarget.context
                    )}:${fileInsightTarget.tab}:${fileInsightTarget.line ?? ""}`}
                    worktreeId={selectedWorktree.id}
                    path={fileInsightTarget.path}
                    context={fileInsightTarget.context}
                    initialTab={fileInsightTarget.tab}
                    {...(fileInsightTarget.line === undefined
                      ? {}
                      : { initialLine: fileInsightTarget.line })}
                    returnLabel={diffTarget === null ? "Lineage" : "Diff"}
                    onClose={() => setFileInsightTarget(null)}
                    onShowCommit={showLineageCommit}
                  />
                </ErrorBoundary>
              )}
            </div>
          ) : shownChangeRequest !== null || stack !== null ? null : showStartScreen &&
            activeProfile !== null ? (
            // design/New User Journey - UX Review, card 4c: a profile with no
            // repositories gets the ways to get one, not a selection prompt.
            <StartScreen
              profile={activeProfile}
              scanning={repoLoadState.status === "loading"}
              searching={findOpen}
              onSearchingChange={setFindOpen}
              onAddFolders={() => void addFolders()}
              onClone={() => setCloneOpen(true)}
              onSetRoots={setRootsOrSay}
              unanswered={unanswered}
              onFinishSetup={finishSetup}
            />
          ) : profileLoadState.status !== "loading" &&
            profileLoadState.status !== "error" &&
            activeProfile === null ? (
            <div className="main-empty main-empty--action">
              Create a profile to begin.
              <button
                type="button"
                className="onboarding-wizard__btn"
                onClick={() => setProfileModal({ mode: "create" })}
              >
                New profile…
              </button>
            </div>
          ) : (
            <div className="main-empty">
              {profileLoadState.status === "loading"
                ? "Loading profiles…"
                : profileLoadState.status === "error"
                  ? "Profiles couldn’t be loaded. Try again from the sidebar."
                  : repoLoadState.status === "loading"
                    ? "Scanning repos…"
                    : repoLoadState.status === "error"
                      ? "Repositories couldn’t be loaded. Try again from the sidebar."
                      : "Select a worktree from the sidebar"}
            </div>
          )}
        </main>

        {!railCollapsed && (
          <PaneResizer
            side="right"
            offset={rail.width}
            width={rail.width}
            min={rail.min}
            max={rail.max}
            onPointerDown={rail.onPointerDown}
            onNudge={rail.nudge}
            onReset={rail.reset}
            ariaLabel="Resize panel"
          />
        )}

        {!railCollapsed && shownChangeRequest !== null && (
          <ChangeRequestRail
            key={changeRequestPickKey(shownChangeRequest.repoId, shownChangeRequest.entry)}
            state={changeRequestState}
            now={Date.now()}
            onFocusFile={focusChangeRequestFile}
            onCollapse={() => setRailCollapsed(true)}
          />
        )}

        {!railCollapsed && stack && stackRepo && (stackStage.phase !== "idle" || stackOperation.pending || stackOperation.error
          ? <StackPlanRail controls={stackOperation} {...(stackWorktreeId ? { worktreeId: stackWorktreeId } : {})}
              onCollapse={() => setRailCollapsed(true)} onOpenWorktree={worktreeId => {
                if (stackRepo) setPendingReveal({ repoId: stackRepo.id, worktreeId, branch: null });
              }} />
          : <StackRail stack={stack} worktrees={stackRepo.worktrees} branch={shownStackBranch} writable={stackWritable} onCollapse={() => setRailCollapsed(true)} />)}
        {!railCollapsed && shownChangeRequest === null && stack === null && (
          <Rail
            worktree={selectedWorktree}
            state={worktreeState}
            activeEmail={activeProfile?.email ?? ""}
            selectedHashes={Array.from(selectedCommits)}
            rebaseAction={rebaseAction}
            commitFocus={commitFocus}
            onCloseCommit={() => setCommitFocus(null)}
            onOpenCommitFile={(path) => {
              if (commitFocus !== null) {
                setFileInsightTarget(null);
                setDiffTarget({
                  kind: "commitFile",
                  hash: commitFocus.hash,
                  path,
                  subject: commitFocus.subject
                });
              }
            }}
            onOpenFullCommitDiff={() => {
              if (commitFocus !== null) {
                setFileInsightTarget(null);
                setDiffTarget({
                  kind: "commit",
                  hash: commitFocus.hash,
                  subject: commitFocus.subject
                });
              }
            }}
            onOpenStashPatch={(hash, subject) => {
              // File details would otherwise keep the diff pane hidden, and
              // View patch would do nothing visible.
              setFileInsightTarget(null);
              setDiffTarget({ kind: "stash", hash, subject });
            }}
            onClearSelection={clearSelection}
            onCollapse={() => setRailCollapsed(true)}
            onOpenDiff={(path, staged) => {
              setFileInsightTarget(null);
              setDiffTarget({ kind: "file", path, staged });
            }}
            activeFile={changesActiveFile}
            commitView={commitView}
            onOpenFileInsight={(path, tab, staged) => {
              setDiffTarget(null);
              setFileInsightTarget({
                path,
                context: { kind: "workingTree" },
                tab,
                ...(staged === undefined ? {} : { staged })
              });
            }}
          />
        )}

        {/* With a worktree open the header carries the reopen control in its
            own row (Fork Sync 3c); floating it here covered Pull and Push.
            The PR view's header carries one too. */}
        {railCollapsed &&
          shownChangeRequest === null &&
          stack === null && (selectedRepo === null || selectedWorktree === null) && (
          <button className="rail-reopen" onClick={showRail}>
            ‹ Panel
          </button>
        )}
      </div>
      </ChangeRequestSelectionContext.Provider>
      </StackNavigationContext.Provider>
      {overlayOpen && (
        <RepoSwitcherOverlay
          commits={searchableCommits}
          commitContext={
            selectedRepo === null || selectedWorktree === null
              ? null
              : {
                  repoId: selectedRepo.id,
                  repoName: selectedRepo.name,
                  branch: selectedWorktree.branch,
                  worktreeId: selectedWorktree.id,
                  profileId: selectedRepo.profileId
                }
          }
          onClose={leavePalette}
          onPick={onPickSearch}
          onPickCommit={onPickCommitSearch}
          onPickFile={onPickFileSearch}
          {...(selectedRepo === null ? {} : { onOpenSetup: () => { setOverlayOpen(false); setSetupPage("hooks"); setSetupRepo(selectedRepo); } })}
          profileCount={profiles.length}
        />
      )}

      {setupRepo !== null && (
        <Suspense fallback={null}>
          <RepositorySetupSheet repo={setupRepo} initialPage={setupPage} onClose={() => setSetupRepo(null)} />
        </Suspense>
      )}

      {searchNewWorktree !== null && (
        <NewWorktreeModal
          repo={searchNewWorktree.repo}
          initialBranch={searchNewWorktree.branch}
          initialNewBranch={searchNewWorktree.newBranch}
          {...(searchNewWorktree.startPoint !== undefined
            ? { startPoint: searchNewWorktree.startPoint }
            : {})}
          {...(searchNewWorktree.changeRequest !== undefined
            ? { changeRequest: searchNewWorktree.changeRequest }
            : {})}
          onCreate={(branch, newBranch, startPoint) =>
            createAndRevealWorktree(
              searchNewWorktree.repo.id,
              branch,
              newBranch,
              startPoint
            )
          }
          onClose={() => setSearchNewWorktree(null)}
        />
      )}

      {cloneOpen && activeProfile !== null && (
        <CloneRepoDialog
          profile={activeProfile}
          onCloned={(repo) => {
            setCloneOpen(false);
            setPendingReveal({
              repoId: repo.id,
              worktreeId: null,
              branch: null
            });
          }}
          onReveal={(path) => {
            setCloneOpen(false);
            void dispatch("shell:revealPath", { path });
          }}
          onClose={() => setCloneOpen(false)}
        />
      )}

      {forkOpen !== null && activeProfile !== null && (
        <forkOpen.Dialog
          profile={activeProfile}
          {...(forkOpen.seed === null ? {} : { initialSource: forkOpen.seed })}
          {...inPlaceFor(forkOpen.checkout)}
          {...(forkOpen.prepared === undefined ? {} : { prepared: forkOpen.prepared })}
          onForked={(repo) => {
            setForkOpen(null);
            setPendingReveal({
              repoId: repo.id,
              worktreeId: null,
              branch: null
            });
          }}
          onReveal={(path) => {
            setForkOpen(null);
            void dispatch("shell:revealPath", { path });
          }}
          onClose={() => setForkOpen(null)}
        />
      )}

      {forkCheckout !== null && (
        <ForkCheckoutDialog
          profileId={forkCheckout.profileId}
          repoId={forkCheckout.repoId}
          repoName={forkCheckout.repoName}
          branch={forkCheckout.branch}
          onClose={() => setForkCheckout(null)}
          onForked={() => setForkCheckout(null)}
        />
      )}

      {forkPreparing !== null && forkOpen === null && (
        <div className="removal-toast" role="status" aria-live="polite">
          <span className="removal-toast__spinner" />
          <span>
            {forkPreparing === ""
              ? "Getting ready to fork…"
              : `Getting ready to fork ${forkPreparing}…`}
          </span>
        </div>
      )}

      {removalProgress !== null && (
        <div className="removal-toast" role="status" aria-live="polite">
          <span className="removal-toast__spinner" />
          <span>
            {removalProgress.done < removalProgress.total
              ? `Removing worktrees… ${removalProgress.done} / ${removalProgress.total}`
              : "Finishing up…"}
          </span>
        </div>
      )}

      {showOnboarding && activeProfile !== null && (
        <OnboardingWizard
          profile={activeProfile}
          repos={repos}
          isReplay={onboardingReplay}
          {...(onboardingStep === undefined ? {} : { initialStep: onboardingStep })}
          onOpenClone={() => setCloneOpen(true)}
          pickDirectories={pickDirectories}
          onSetRoots={setRoots}
          onSetIdentity={setOnboardingIdentity}
          onDismiss={dismissOnboarding}
        />
      )}
      {findOpen && !showStartScreen && activeProfile !== null && (
        <FindRepositoriesDialog
          profile={activeProfile}
          onSetRoots={setRootsOrSay}
          onChooseMyself={() => void addFolders()}
          onClose={() => setFindOpen(false)}
        />
      )}
      {profileModal !== null && (
        <ProfileModal
          mode={profileModal.mode}
          profile={
            profileModal.mode === "edit" ? profileModal.profile : undefined
          }
          profiles={profiles}
          onCreate={createProfile}
          onUpdate={updateProfile}
          onSetRoots={setRoots}
          pickDirectories={pickDirectories}
          onClose={() => setProfileModal(null)}
        />
      )}

      <ToastHost
        profileId={activeProfile?.id ?? null}
        profile={activeProfile}
        selectedWorktreeId={selection?.worktreeId ?? null}
        repos={repos}
        onReveal={revealInSidebar}
      />
      <DialogHost />
      <ResetToRemoteHost />
      <SparseCheckoutHost />
    </div>
  );
}
