import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  BRANCH_CLEANUP_KEEP_DAYS,
  DEFAULT_BRANCH_CLEANUP_OPTIONS,
  EMPTY_MAINTENANCE_RUN_VIEW,
  STALE_AGE_DAYS,
  foldMaintenanceProgress,
  maintenanceViewFromSummary,
  isBranchCleanupKeepDays,
  isWorktreeFinishedAfterDays,
  type BranchCleanupKeepDays,
  type BranchCleanupOptions,
  type DeletedBranchResult,
  type GarbageCollectionMode,
  type KeptBranch,
  type KeptBranchReason,
  type MaintenanceAction,
  type MaintenanceRepoResult,
  type MaintenanceSummary,
  type StaleBranch,
  type AppSettingsPatch,
  type WorktreeFinishedAfterDays
} from "@pwrgit/shared";
import { BusyLabel } from "../../lib/BusyLabel";
import { dispatch, subscribe } from "../../lib/pwrgit";
import { displayPath } from "../../lib/platform";
import { useModal } from "../../lib/useModal";
import type { RemoveWorktreesOutcome } from "../../state/useRepoTree";
import { DEFAULT_MAINTENANCE_PLAN, MaintenancePlanForm, MaintenanceSteps, MaintenanceRulesApplied, STEP_ORDER, type ClonesSupport, type MaintenancePlan, type StepKey, type StepResult } from "./MaintenancePlan";
import { PruneWorktreesPanel } from "./PruneWorktreesPanel";
import { ClonesPanel, clonesBytes as bytes, clonesTotals, repoTotals } from "./ClonesPanel";
import { openGitRuntimeSettings, useReflinkSupport } from "./reflink-support";
import { BulkSyncStatus, StatusMark } from "./BulkSyncStatus";
import { countOutcomes } from "./bulk-sync-progress";
import { attachMaintenanceRun, markMaintenanceSeen, useMaintenanceRunView } from "./maintenance-attach";
import {
  branchCardCopy,
  branchStepLine,
  clonesCardCopy,
  clonesStepLine,
  issueReport,
  issuesReport,
  deletedLead,
  gcCardCopy,
  gcStepLine,
  runIssue,
  stepIssues,
  type GcAfter,
  type IssueSource,
  type StepIssue
} from "./maintenance-issues";
import { CopyButton, IssueRow, ProblemCard, StepLine, ViewLogButton } from "./MaintenanceProblem";

const branchKey = (branch: StaleBranch): string =>
  `${branch.repoId}:${branch.branch}`;
/** How many Finished rows a repository shows before "Show all". One
 *  repository with 200 finished branches must not push the others away. */
const FINISHED_SLICE = 20;
/** Garbage collection results below this saving fold into the quiet line:
 *  "11.0 KiB → 11.0 KiB" across 80 cards is the noise the branch review
 *  already stopped showing. */
const GC_QUIET_BYTES = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

/** "today", "3 days ago", "5 weeks ago", "4 months ago". */
function ago(at: number, now: number): string {
  const days = Math.max(0, Math.floor((now - at) / DAY_MS));
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 14) return `${days} days ago`;
  if (days < 60) return `${Math.round(days / 7)} weeks ago`;
  if (days < 730) return `${Math.round(days / 30)} months ago`;
  return `${Math.round(days / 365)} years ago`;
}

/** The evidence line under a Finished row: the proof (drawn in the success
 *  colour, as a worktree row's reason is) and the facts after it. */
export function finishedEvidence(
  branch: StaleBranch,
  now: number
): { proof: string; rest: string } {
  const touched =
    branch.touchedAt === undefined ? "" : ` · touched ${ago(branch.touchedAt, now)}`;
  if (branch.evidence === "ancestry") return { proof: "Already in HEAD", rest: touched };
  const merged =
    branch.pr?.mergedAt === undefined ? "" : ` ${ago(branch.pr.mergedAt, now)}`;
  return {
    proof: `#${branch.pr?.number ?? "?"} merged${merged}`,
    rest: ` · tip is its head${touched}`
  };
}

/** A Kept chip's words, per reason. `keepDays` names the guard that held. */
function keptLabel(
  reason: KeptBranchReason,
  keepDays: BranchCleanupKeepDays | null
): string {
  switch (reason) {
    case "worktree":
      return "checked out in a worktree";
    case "unmerged_commits":
      return "commits not in their PR";
    case "pr_closed":
      return "closed without merging";
    case "pr_open":
      return "PR still open";
    case "no_proof":
      return "no merged PR";
    case "pr_proof_off":
      return "squash merges, PR proof off";
    case "recent":
      return keepDays === null
        ? "touched recently"
        : `touched in the last ${keepDays} ${keepDays === 1 ? "day" : "days"}`;
  }
}

export function MaintenanceDialog({
  profileId,
  platform,
  onClose,
  onRemoveWorktrees,
  initialTab = "combined",
  repoScope: scopeProp,
  autoReview = false,
  initialPlan,
  autoStart = false,
  now = Date.now
}: {
  profileId: string;
  platform: string;
  onClose: () => void;
  onRemoveWorktrees: (
    ids: string[],
    options?: { force?: boolean }
  ) => Promise<RemoveWorktreesOutcome>;
  initialTab?: "combined" | "gc" | "branches" | "worktrees" | "clones" | "repair";
  /** Review one repository only — the refs browser's "Clean up finished
   *  branches…" opens the dialog on the repository it was showing. */
  repoScope?: { id: string; name: string } | undefined;
  /** Start the branch review on open, with the saved options. Set only by
   *  that same hand-off: the reader already asked for exactly this. */
  autoReview?: boolean;
  /** Combined's plan on open, instead of the defaults. */
  initialPlan?: MaintenancePlan;
  /** Start Combined on open, once the saved rules are in. Set only by the
   *  Clones offer's toast, whose Share files already asked. */
  autoStart?: boolean;
  now?: () => number;
}) {
  const [tab, setTab] = useState<"combined" | "gc" | "branches" | "worktrees" | "clones" | "repair">(initialTab);
  const [prunerBusy, setWorktreesBusy] = useState(false);
  const [clonesBusy, setClonesBusy] = useState(false);
  /** A panel that owns its own run (the pruner, Clones) holds the tabs. */
  const worktreesBusy = prunerBusy || clonesBusy;
  const [worktreeCandidateCount, setWorktreeCandidateCount] = useState<number | null>(null);
  const [scopeRepoCount, setScopeRepoCount] = useState<number | null>(null);
  const [plan, setPlan] = useState<MaintenancePlan>(initialPlan ?? DEFAULT_MAINTENANCE_PLAN);
  /** Whether the Git in use can re-share; Clones is planned only once it says. */
  const reflink = useReflinkSupport();
  // Any answer short of "can re-share", an error included, counts as cannot.
  const clonesSupport: ClonesSupport = !reflink.answered ? "checking" : reflink.canReshare ? "available" : "unavailable";
  const gitVersion = reflink.support?.version?.replace(/^git version /, "") ?? null;
  const [updateMain, setUpdateMain] = useState(true);
  /** The plan Combined runs: Clones drops out on a Git that cannot share. */
  const runPlan: MaintenancePlan = { ...plan, clones: plan.clones && clonesSupport === "available" };
  const [branchMode, setBranchMode] = useState<"review" | "auto">("review");
  const [workflowStep, setWorkflowStep] = useState<"setup" | StepKey | "done">("setup");
  const [workflowStopped, setWorkflowStopped] = useState(false);
  const [stepResults, setStepResults] = useState<Partial<Record<StepKey, StepResult>>>({});
  const [receiptExpanded, setReceiptExpanded] = useState<Set<StepKey>>(new Set(["branches"]));
  const [branchReceipt, setBranchReceipt] = useState<MaintenanceSummary | null>(null);
  const [gcReceipt, setGcReceipt] = useState<MaintenanceSummary | null>(null);
  const [clonesReceipt, setClonesReceipt] = useState<MaintenanceSummary | null>(null);
  const [protectRecent, setProtectRecent] = useState(true);
  const [protectionDays, setProtectionDays] = useState(7);
  const [finishedAfterDays, setFinishedAfterDays] =
    useState<WorktreeFinishedAfterDays>(STALE_AGE_DAYS);
  /** Worktree rules the reader changed before the saved ones arrived. */
  const worktreeRulesTouched = useRef(new Set<"keep" | "finished">());
  const workflowStarted = useRef(false);
  const workflowStartedAt = useRef(0);
  const [workflowDurationMs, setWorkflowDurationMs] = useState(0);
  const workflowActive = tab === "combined" && workflowStep !== "setup" && workflowStep !== "done";
  const taskTab = tab === "combined" ? (workflowStep === "repair" ? "repair" : workflowStep === "branches" ? "branches" : "gc") : tab;

  const [mode, setMode] = useState<GarbageCollectionMode>("standard");
  const [allProfiles, setAllProfiles] = useState(false);
  const [action, setAction] = useState<MaintenanceAction | null>(null);
  const [running, setRunning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  /** The run as its progress events drew it: the same fold main keeps for
   *  a window that reattaches. */
  const { view, setView, current, details, results } = useMaintenanceRunView();
  const repos = view.repos;
  /** Reattached to a run another window started: only that window can
   *  cancel it (`maintenance:cancel` checks the owner). */
  const [foreign, setForeign] = useState(false);
  /** A reattached run's one repository: the refs browser's review keeps its
   *  scope after a reload, for its label and for Review again. */
  const [attachedScope, setAttachedScope] = useState<{ id: string; name: string } | undefined>(undefined);
  const repoScope = scopeProp ?? attachedScope;
  /** Main has said whether a run is here to reattach to. Nothing starts,
   *  and no setup is drawn, until it has. */
  const [attachChecked, setAttachChecked] = useState(false);
  const [summary, setSummary] = useState<MaintenanceSummary | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [options, setOptions] = useState<BranchCleanupOptions>(
    DEFAULT_BRANCH_CLEANUP_OPTIONS
  );
  // The saved rules arrive after the first paint; a review started before
  // they land would run on the defaults instead of what the reader chose.
  const [optionsLoaded, setOptionsLoaded] = useState(false);
  /** The age guard's last notch, kept while the guard is switched off so
   *  switching it back on restores it instead of the default. */
  const [lastKeepDays, setLastKeepDays] = useState<BranchCleanupKeepDays>(
    DEFAULT_BRANCH_CLEANUP_OPTIONS.keepDays ?? 7
  );
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [showQuietRepos, setShowQuietRepos] = useState(false);
  /** Receipt steps showing every row rather than the first FINISHED_SLICE. */
  const [receiptAll, setReceiptAll] = useState<Set<StepKey>>(new Set());
  const [restores, setRestores] = useState<
    Map<string, "restoring" | "restored" | string>
  >(new Map());
  const [error, setError] = useState<string | null>(null);
  const [startedAt, setStartedAt] = useState(0);
  const active = useRef<string | null>(null);
  const runError = useRef<string | null>(null);
  /** The Combined review's failed repositories, held until the branch step
   *  finishes (deleted, skipped, or stopped) and records them. */
  const scanIssues = useRef<StepIssue[]>([]);
  const live = useRef(true);
  const offProgress = useRef<(() => void) | null>(null);
  const footerFocus = useRef<HTMLButtonElement>(null);
  const modalRef = useModal<HTMLDivElement>({
    onClose: () => {
      if (!active.current && !worktreesBusy) onClose();
    }
  });

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      offProgress.current?.();
      if (active.current !== null)
        void dispatch("maintenance:cancel", { operationId: active.current });
    };
  }, []);

  useEffect(() => {
    if (action !== null) footerFocus.current?.focus({ preventScroll: true });
  }, [running, action]);

  useEffect(() => {
    let cancelled = false;
    void dispatch("settings:read", undefined)
      .catch(() => null)
      .then((result) => {
        if (cancelled) return;
        // Unreadable settings: review on the defaults rather than never.
        if (result?.ok === true) {
          const general = result.value.general;
          setBranchMode(general.maintenanceBranchMode === "auto" ? "auto" : "review");
          setOptions({
            prProof: general.branchCleanupPrProof,
            keepDays: general.branchCleanupKeepDays
          });
          if (general.branchCleanupKeepDays !== null)
            setLastKeepDays(general.branchCleanupKeepDays);
          const touched = worktreeRulesTouched.current;
          if (!touched.has("keep")) {
            setProtectRecent(general.worktreeCleanupKeepDays !== null);
            if (isBranchCleanupKeepDays(general.worktreeCleanupKeepDays))
              setProtectionDays(general.worktreeCleanupKeepDays);
          }
          if (!touched.has("finished") && isWorktreeFinishedAfterDays(general.worktreeFinishedAfterDays))
            setFinishedAfterDays(general.worktreeFinishedAfterDays);
        }
        setOptionsLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void dispatch("repo:list", { profileId }).then((response) => {
      if (!cancelled && response.ok && Array.isArray(response.value)) setScopeRepoCount(response.value.length);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [profileId]);

  const openGitSettings = (): void => openGitRuntimeSettings(setError);

  /** Change the rules, remember them, and drop a review they no longer
   *  describe — a list reviewed under a 7-day guard is not a 30-day list. */
  const changeOptions = (next: BranchCleanupOptions): void => {
    setOptions(next);
    if (next.keepDays !== null) setLastKeepDays(next.keepDays);
    reset();
    void dispatch("settings:update", {
      patch: {
        general: {
          branchCleanupPrProof: next.prProof,
          branchCleanupKeepDays: next.keepDays
        }
      }
    });
  };

  /** The worktree rules are saved as they change, like the branch rules —
   *  only the rule that changed, so an edit made before the saved rules
   *  arrive cannot overwrite the others with defaults. */
  const saveGeneral = (general: NonNullable<AppSettingsPatch["general"]>): void => {
    void dispatch("settings:update", { patch: { general } }).catch(() => undefined);
  };
  const saveKeep = (enabled: boolean, days: number): void => {
    worktreeRulesTouched.current.add("keep");
    // Off is the one null. A value off the notches is not saved at all,
    // rather than saved as "protection off".
    if (!enabled) saveGeneral({ worktreeCleanupKeepDays: null });
    else if (isBranchCleanupKeepDays(days)) saveGeneral({ worktreeCleanupKeepDays: days });
  };
  const changeProtectRecent = (enabled: boolean): void => {
    setProtectRecent(enabled);
    saveKeep(enabled, protectionDays);
  };
  const changeProtectionDays = (days: number): void => {
    setProtectionDays(days);
    saveKeep(protectRecent, days);
  };
  const changeFinishedAfterDays = (days: WorktreeFinishedAfterDays): void => {
    worktreeRulesTouched.current.add("finished");
    setFinishedAfterDays(days);
    saveGeneral({ worktreeFinishedAfterDays: days });
  };
  const worktreeRules = {
    protectRecent, protectionDays, finishedAfterDays, rulesLoaded: optionsLoaded,
    onProtectRecent: changeProtectRecent,
    onProtectionDays: changeProtectionDays,
    onFinishedAfterDays: changeFinishedAfterDays
  };

  const reset = (): void => {
    setSummary(null);
    setView(EMPTY_MAINTENANCE_RUN_VIEW);
    setSelected(new Set());
    setExpanded(new Set());
    setShowQuietRepos(false);
    setRestores(new Map());
    setError(null);
    runError.current = null;
    setAction(null);
  };

  const run = async (next: MaintenanceAction): Promise<MaintenanceSummary | null> => {
    if (active.current !== null) return null;
    const operationId = crypto.randomUUID();
    active.current = operationId;
    setRunning(true);
    setCancelling(false);
    setForeign(false);
    setAction(next);
    setSummary(null);
    setView(EMPTY_MAINTENANCE_RUN_VIEW);
    setError(null);
    runError.current = null;
    setSelected(new Set());
    // Keyed by branch name, so a later receipt for the same name must not
    // inherit this one's "Restored".
    setRestores(new Map());
    setStartedAt(Date.now());
    offProgress.current = subscribe("maintenance:progress", (event) => {
      if (
        !live.current ||
        event.operationId !== operationId ||
        event.profileId !== profileId
      )
        return;
      setView((old) => foldMaintenanceProgress(old, event));
    });
    try {
      const response = await dispatch("maintenance:run", {
        operationId,
        profileId,
        allProfiles: tab === "combined" ? false : allProfiles,
        ...(repoScope === undefined ? {} : { repoIds: [repoScope.id] }),
        action: next
      });
      if (!live.current) return null;
      if (response.ok) {
        showSummary(next, response.value);
        return response.value;
      } else {
        runError.current = response.error.message;
        setError(response.error.message);
      }
      return null;
    } catch (cause) {
      if (live.current) {
        runError.current = cause instanceof Error ? cause.message : String(cause);
        setError(runError.current);
      }
      return null;
    } finally {
      offProgress.current?.();
      offProgress.current = null;
      active.current = null;
      // This window heard the answer, so the receipt is not shown again on
      // the next open — also when the dialog closed (and cancelled) first.
      markMaintenanceSeen(profileId, operationId);
      if (live.current) {
        setRunning(false);
        setView((old) => (old.running.length === 0 ? old : { ...old, running: [] }));
      }
    }
  };

  /** Draw a finished run's answer: from this dialog's own run, or from a
   *  run it reattached to after a reload. */
  const showSummary = (done: MaintenanceAction, finished: MaintenanceSummary): void => {
    setSummary(finished);
    setView((old) => maintenanceViewFromSummary(finished, old));
    // Finished is checked by default: each row carries its proof, and
    // the reader came here to clear them. Unticking is the exception.
    if (done.kind === "scan-branches")
      setSelected(
        new Set(
          finished.results.flatMap((result) =>
            (result.candidates ?? []).map(branchKey)
          )
        )
      );
  };

  // A window reload loses this dialog but not main's run. Reattach: a live
  // run keeps streaming into its card, and a run that ended while no dialog
  // was open shows its receipt. Clones draws its own (ClonesPanel), so
  // this only switches to its tab. A Combined plan's later steps do not
  // resume: their plan lived in the dialog that was lost.
  useEffect(
    () =>
      attachMaintenanceRun(profileId, {
        claim: (found) => {
          setAttachChecked(true);
          if (found === null) return false;
          const kind = found.run.action.kind;
          if (kind === "reshare") {
            setTab("clones");
            return false;
          }
          setTab(kind === "repair-worktrees" ? "repair" : kind === "gc" ? "gc" : "branches");
          setAllProfiles(found.run.allProfiles);
          const only = found.run.repoIds?.length === 1 ? found.run.repoIds[0] : undefined;
          const rows = found.state === "running" ? found.view.repos : found.summary.results.map((row) => row.repo);
          const scoped = rows.find((row) => row.id === only);
          if (scopeProp === undefined && scoped !== undefined) setAttachedScope({ id: scoped.id, name: scoped.name });
          return true;
        },
        running: (run, seeded, stopping) => {
          active.current = run.operationId;
          if (run.action.kind === "gc") setMode(run.action.mode);
          setAction(run.action);
          setRunning(true);
          setCancelling(stopping);
          setForeign(!run.ownWindow);
          setSummary(null);
          setError(null);
          runError.current = null;
          setSelected(new Set());
          setRestores(new Map());
          setStartedAt(Date.parse(run.startedAt));
          setView(seeded);
        },
        progress: setView,
        finished: (run, finished) => {
          active.current = null;
          if (run.action.kind === "gc") setMode(run.action.mode);
          setAction(run.action);
          setRunning(false);
          setCancelling(false);
          setStartedAt(Date.parse(run.startedAt));
          if (finished === null) {
            setView((old) => ({ ...old, running: [] }));
            setError("Maintenance stopped before it finished. See Help › Logs.");
          } else showSummary(run.action, finished);
        }
      }),
    // `showSummary` only calls setters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [profileId]
  );

  const recordStep = (key: StepKey, result: StepResult): void =>
    setStepResults((old) => ({ ...old, [key]: result }));
  const combinedOptions = (): BranchCleanupOptions => options;
  /** Records a step that cannot go on, with what it had already found
   *  (`prior`: the review's failures, when deletion is what stopped). */
  const stopped = (result: MaintenanceSummary | null, task: StepKey, source: IssueSource, prior: StepIssue[] = []): boolean => {
    if (!live.current) return true;
    // Per-repository failures are completed attempts, not a request to cancel
    // independent later phases. Only cancellation or a failed command stops.
    if (result === null || result.cancelled || result.results.some((row) => row.outcome === "cancelled")) {
      recordStep(task, {
        state: "failed", summary: result === null ? "Could not run" : "Cancelled",
        issues: [...prior, ...(result === null ? [runIssue(runError.current ?? "No result received.")] : stepIssues(result, source))]
      });
      setWorkflowStopped(true);
      setWorkflowDurationMs(Date.now() - workflowStartedAt.current);
      setWorkflowStep("done");
      return true;
    }
    return false;
  };
  const finishWorkflow = async (): Promise<void> => {
    if (!live.current || active.current !== null) return;
    if (runPlan.clones) {
      setWorkflowStep("clones");
      const result = await run({ kind: "reshare", updateMain });
      if (live.current) setClonesReceipt(result);
      if (stopped(result, "clones", "clones")) return;
      const issues = stepIssues(result!, "clones");
      const totals = clonesTotals(result!.results);
      // It ran: "Nothing new to share" is a result, not a skipped step.
      recordStep("clones", { state: issues.length > 0 ? "partial" : "done",
        summary: clonesStepLine(totals.bytes === null ? null : bytes(totals.bytes), totals.files, totals.worktrees, issues), issues });
    }
    if (runPlan.gc) {
      setWorkflowStep("gc");
      const result = await run({ kind: "gc", mode });
      setGcReceipt(result);
      if (stopped(result, "gc", "gc")) return;
      const issues = stepIssues(result!, "gc");
      const measured = result!.results.filter((row) => row.beforeBytes !== undefined && row.afterBytes !== undefined);
      const storage = measured.length > 0 ? ` · ${bytes(measured.reduce((sum, row) => sum + row.beforeBytes!, 0))} → ${bytes(measured.reduce((sum, row) => sum + row.afterBytes!, 0))}` : "";
      const collected = result!.results.filter((row) => row.outcome === "success").length;
      recordStep("gc", { state: issues.length > 0 ? "partial" : "done", summary: gcStepLine(collected, storage, issues), issues });
    }
    setWorkflowDurationMs(Date.now() - workflowStartedAt.current);
    setWorkflowStep("done");
  };
  /** Ends the branch step without deleting: the reader skipped, or the
   *  review offered nothing. The review's failures still count. */
  const skipBranches = (lead: string): void => {
    const issues = scanIssues.current;
    recordStep("branches", { state: "skipped", summary: branchStepLine(lead, issues), issues });
  };
  const removeBranchesAndContinue = async (branches: StaleBranch[]): Promise<void> => {
    if (!live.current || active.current !== null) return;
    const reviewIssues = scanIssues.current;
    if (branches.length > 0) {
      const result = await run({ kind: "delete-branches", branches, options: combinedOptions() });
      if (live.current) setBranchReceipt(result);
      if (stopped(result, "branches", "delete", reviewIssues)) return;
      const issues = [...reviewIssues, ...stepIssues(result!, "delete")];
      const deleted = result!.results.flatMap((row) => row.branches ?? []).filter((branch) => branch.deleted).length;
      const touched = result!.results.filter((row) => (row.branches ?? []).some((branch) => branch.deleted)).length;
      recordStep("branches", { state: issues.length > 0 ? "partial" : "done", summary: branchStepLine(deletedLead(deleted, touched), issues), issues });
    } else skipBranches("No branches deleted");
    await finishWorkflow();
  };
  const continueAfterWorktrees = async (): Promise<void> => {
    if (!live.current || active.current !== null) return;
    if (plan.branches) {
      setWorkflowStep("branches");
      scanIssues.current = [];
      const result = await run({ kind: "scan-branches", options: combinedOptions() });
      if (stopped(result, "branches", "review")) return;
      // Held, not recorded: the step is still running (review or deletion),
      // and the review list already shows each failed repository.
      scanIssues.current = stepIssues(result!, "review");
      const branches = result!.results.flatMap((row) => row.candidates ?? []);
      if (branchMode === "review" && branches.length > 0) return;
      await removeBranchesAndContinue(branches);
    } else await finishWorkflow();
  };
  /** Something to run, and nothing still unknown about it. */
  const canStart = Object.values(runPlan).some(Boolean) && !(plan.clones && clonesSupport === "checking");
  const analyze = (): void => {
    if (workflowStarted.current || !optionsLoaded || !canStart) return;
    workflowStarted.current = true;
    workflowStartedAt.current = Date.now();
    reset();
    setWorktreeCandidateCount(null);
    setStepResults({});
    scanIssues.current = [];
    setWorkflowStopped(false);
    setBranchReceipt(null);
    setClonesReceipt(null);
    // The whole combined run stays in the profile named above, regardless of
    // what scope an individual task tab was last used with.
    void (async () => {
      if (plan.repair) {
        setWorkflowStep("repair");
        const result = await run({ kind: "repair-worktrees" });
        if (stopped(result, "repair", "repair")) return;
        const issues = stepIssues(result!, "repair");
        const checked = result!.results.filter((row) => row.outcome === "success");
        recordStep("repair", {
          state: issues.length > 0 ? "partial" : "done",
          summary: `${checked.length} ${checked.length === 1 ? "repository" : "repositories"} checked${issues.length > 0 ? ` · ${issues.length} failed` : ""}`,
          items: checked.map((row) => ({ label: row.repo.name, detail: row.repo.path })), issues
        });
      }
      if (plan.worktrees) setWorkflowStep("worktrees");
      else await continueAfterWorktrees();
    })();
  };
  const changeBranchMode = (next: "auto" | "review"): void => {
    setBranchMode(next);
    void dispatch("settings:update", { patch: { general: { maintenanceBranchMode: next } } })
      .then((result) => { if (!result.ok) setError(result.error.message); })
      .catch((cause: unknown) => setError(String(cause)));
  };
  const restartWorkflow = (): void => {
    workflowStarted.current = false;
    setWorktreeCandidateCount(null);
    setWorkflowDurationMs(0);
    setWorkflowStep("setup");
    setStepResults({});
    scanIssues.current = [];
    setWorkflowStopped(false);
    setBranchReceipt(null);
    setGcReceipt(null);
    setClonesReceipt(null);
    reset();
  };

  const cancel = async (): Promise<void> => {
    if (active.current === null || cancelling || foreign) return;
    setCancelling(true);
    try {
      const response = await dispatch("maintenance:cancel", {
        operationId: active.current
      });
      if (!response.ok) {
        setError(response.error.message);
        setCancelling(false);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setCancelling(false);
    }
  };

  useEffect(() => {
    // The refs browser's hand-off: review on open, once the saved rules are in.
    if (!autoReview || !optionsLoaded || !attachChecked || action !== null || running) return;
    void run({ kind: "scan-branches", options });
    // Only ever the first review: `action` is set from here on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoReview, optionsLoaded, attachChecked]);

  useEffect(() => {
    // The Clones offer's hand-off: run the plan it opened with, once.
    if (!autoStart || !optionsLoaded || !attachChecked || clonesSupport === "checking" || tab !== "combined" || action !== null || running) return;
    analyze();
    // Only ever the first start: `workflowStarted` holds it from here on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStart, optionsLoaded, attachChecked, clonesSupport]);

  // The stable child invokes the render callback after this controller frame
  // returns. Development JSX captures an owner stack for every element.
  return <MaintenanceRenderFrame render={renderMaintenanceDialog} />;

  function renderMaintenanceDialog(): ReactNode {
    const candidates =
      action?.kind === "scan-branches" && summary !== null
        ? summary.results.flatMap((result) => result.candidates ?? [])
        : [];
    /** Garbage collection's hand-off: branches its per-repository review found. */
    const collectedFinished =
      action?.kind === "gc" && summary !== null
        ? summary.results.reduce(
            (total, result) => total + (result.candidates?.length ?? 0),
            0
          )
        : 0;
    const collectedRepos =
      action?.kind === "gc" && summary !== null
        ? summary.results.filter((result) => (result.candidates?.length ?? 0) > 0)
            .length
        : 0;
    /** Open the Local branches tab on what the collection already reviewed —
     *  no second scan, and nothing deleted until the reader chooses. */
    const reviewCollected = (): void => {
      if (summary === null) return;
      const seeded = summary.results.map(
        (result): MaintenanceRepoResult => ({
          repo: result.repo,
          outcome: result.outcome,
          message: `${result.candidates?.length ?? 0} finished · ${result.kept?.length ?? 0} kept.`,
          ...(result.candidates === undefined
            ? {}
            : { candidates: result.candidates }),
          ...(result.kept === undefined ? {} : { kept: result.kept })
        })
      );
      setTab("branches");
      setAction({ kind: "scan-branches", options });
      setSummary({ ...summary, results: seeded });
      setView((old) => ({ ...old, results: seeded }));
      setSelected(
        new Set(seeded.flatMap((result) => (result.candidates ?? []).map(branchKey)))
      );
    };
    const restore = async (
      repoId: string,
      deleted: DeletedBranchResult
    ): Promise<void> => {
      const key = `${repoId}:${deleted.branch}`;
      if (restores.get(key) === "restoring") return;
      setRestores((old) => new Map(old).set(key, "restoring"));
      let outcome: string;
      try {
        const response = await dispatch("maintenance:restoreBranch", {
          repoId,
          branch: deleted.branch,
          head: deleted.head
        });
        outcome = response.ok ? "restored" : response.error.message;
      } catch (cause) {
        outcome = cause instanceof Error ? cause.message : String(cause);
      }
      if (!live.current) return;
      setRestores((old) => new Map(old).set(key, outcome));
    };
    const counts = countOutcomes(
      [...results.values()].map((result) => result.outcome)
    );
    const currentRepo = repos.find((repo) => current.has(repo.id));
    const complete = summary !== null;
    const scanComplete = complete && action?.kind === "scan-branches";
    /** A single-step tab whose run is over, with nothing left to review
     *  (a branch review that found nothing is over too). */
    const finished = complete && tab !== "combined" && (!scanComplete || candidates.length === 0);
    const branchScan = action?.kind === "scan-branches";
    const collecting = action?.kind === "gc";
    const sharing = action?.kind === "reshare";
    const saved = (id: string): number => {
      const row = results.get(id);
      return row?.beforeBytes === undefined || row.afterBytes === undefined
        ? 0
        : row.beforeBytes - row.afterBytes;
    };
    /** A branch review and a collection show a card only for a repository
     *  that is running, failed, or has something to show; the rest fold into
     *  one quiet line. Deletion shows every repository it touched. */
    const weight = (id: string): number => {
      if (branchScan) return results.get(id)?.candidates?.length ?? 0;
      if (sharing) {
        const row = results.get(id);
        if (row === undefined) return 0;
        const totals = repoTotals(row);
        // Shared but not measurable (another filesystem) still earns a card.
        return totals.bytes ?? (totals.files > 0 ? GC_QUIET_BYTES : 0);
      }
      return saved(id);
    };
    const proposingRepos = branchScan || collecting || sharing ? [...repos].filter((repo) => current.has(repo.id) ||
      ["failed", "partial", "cancelled"].includes(results.get(repo.id)?.outcome ?? "") ||
      // A run that ended (cancelled or failed) without reaching a repository
      // still shows it, as incomplete, rather than dropping it from both lists.
      (!running && !results.has(repo.id)) ||
      (branchScan ? weight(repo.id) > 0 : weight(repo.id) >= GC_QUIET_BYTES)).sort((a, b) =>
        weight(b.id) - weight(a.id)) : repos;
    const quietRepos = branchScan || collecting || sharing ? repos.filter((repo) => !proposingRepos.some((shown) => shown.id === repo.id) && results.has(repo.id)) : [];
    const quietWithKept = quietRepos.filter((repo) => (results.get(repo.id)?.kept?.length ?? 0) > 0).length;
    const deletedCount = branchReceipt?.results.flatMap((row) => row.branches ?? []).filter((branch) => branch.deleted).length ?? 0;
    const collectedBefore = gcReceipt?.results.reduce((sum, row) => sum + (row.beforeBytes ?? 0), 0) ?? 0;
    const collectedAfter = gcReceipt?.results.reduce((sum, row) => sum + (row.afterBytes ?? 0), 0) ?? 0;
    const deleting = action?.kind === "delete-branches";
    const repairing = action?.kind === "repair-worktrees";
    const repairIssues = stepResults.repair?.issues ?? [];
    const branchIssues = stepResults.branches?.issues ?? [];
    const gcIssues = stepResults.gc?.issues ?? [];
    const clonesIssues = stepResults.clones?.issues ?? [];
    const hasIssues = repairIssues.length > 0 || branchIssues.length > 0 || clonesIssues.length > 0 || gcIssues.length > 0;
    const gcAfter: GcAfter = workflowStep === "gc" ? "running"
      : stepResults.gc !== undefined && stepResults.gc.state !== "failed" ? "ran" : "none";
    const branchCard = branchCardCopy(branchIssues, deletedCount, gcAfter, gcIssues.length > 0);
    const gcCard = gcCardCopy(gcIssues, gcReceipt?.results.filter((row) => row.outcome === "success").length ?? 0);
    const clonesSum = clonesTotals(clonesReceipt?.results ?? []);
    const clonesCard = clonesCardCopy(clonesIssues, clonesSum.worktrees);
    /** Each repository the Clones step shared something in, largest first. */
    const clonesRows = (clonesReceipt?.results ?? [])
      .map((row) => ({ row, totals: repoTotals(row) }))
      .filter(({ totals }) => totals.worktrees > 0)
      .sort((a, b) => (b.totals.bytes ?? 0) - (a.totals.bytes ?? 0));
    const clonesShared = clonesSum.bytes ?? 0;
    /** The finished line counts only what the plan ran. */
    const doneCounts = [
      runPlan.worktrees ? `${stepResults.worktrees?.items?.length ?? 0} ${stepResults.worktrees?.items?.length === 1 ? "worktree" : "worktrees"}` : null,
      runPlan.branches ? `${deletedCount} ${deletedCount === 1 ? "branch" : "branches"}` : null,
      clonesShared > 0 ? `${bytes(clonesShared)} of file data now shared` : null,
      collectedBefore > collectedAfter ? `${bytes(collectedBefore - collectedAfter)} of object storage` : null
    ].filter((part): part is string => part !== null);
    /** Each step that left something behind reports with the shared outcome
     *  card, in step order, above the receipt (or under the live status card
     *  while a later step runs). */
    const problems = hasIssues && <div className="maintenance__problems">
      {repairIssues.length > 0 && <ProblemCard headline="Worktree link repair needs attention" sub="See each repository’s result below." listLabel="Worktree repair problems">
        {repairIssues.map((issue, index) => <IssueRow key={`${issue.path ?? issue.repo}:${index}`} issue={issue} />)}
      </ProblemCard>}
      {branchIssues.length > 0 && <ProblemCard headline={branchCard.headline} sub={branchCard.sub} listLabel={branchCard.listLabel}>
        {branchIssues.map((issue, index) => <IssueRow key={`${issue.path ?? issue.repo}:${issue.branch ?? ""}:${index}`} issue={issue} />)}
      </ProblemCard>}
      {clonesIssues.length > 0 && <ProblemCard headline={clonesCard.headline} sub={clonesCard.sub} listLabel={clonesCard.listLabel}
        action={<><CopyButton className="maintenance__problem-log" label="Copy all" text={() => issuesReport(clonesCard.headline, clonesIssues, "Clones")} /><ViewLogButton /></>}>
        {clonesIssues.map((issue, index) => <IssueRow key={`${issue.path ?? issue.repo}:${index}`} issue={issue} report={() => issueReport(issue, "Clones")} />)}
      </ProblemCard>}
      {gcIssues.length > 0 && <ProblemCard headline={gcCard.headline} sub={gcCard.sub} listLabel={gcCard.listLabel}>
        {gcIssues.map((issue, index) => <IssueRow key={`${issue.path ?? issue.repo}:${index}`} issue={issue} />)}
      </ProblemCard>}
    </div>;
    const receiptRows = (key: StepKey): number =>
      key === "repair" ? stepResults.repair?.items?.length ?? 0 : key === "branches" ? deletedCount : key === "gc" ? gcReceipt?.results.length ?? 0 : key === "clones" ? clonesRows.length : 0;
    /** A receipt step lists its first FINISHED_SLICE rows until "Show all":
     *  382 deleted branches must not bury the garbage-collection card. */
    const sliceReceipt = <T,>(key: StepKey, rows: T[]): T[] =>
      receiptAll.has(key) ? rows : rows.slice(0, FINISHED_SLICE);
    const proposingCount =
      summary?.results.filter((row) => (row.candidates?.length ?? 0) > 0).length ?? 0;
    /** The current rail cell's line: the verb is whatever is running now. */
    const railProgress =
      workflowStep === "worktrees"
        ? worktreeCandidateCount === null
          ? "scanning"
          : `review · ${worktreeCandidateCount} finished`
        : running
          ? `${repairing ? "repairing" : deleting ? "deleting" : collecting ? "collecting" : sharing ? "sharing" : "reviewing"} ${results.size} of ${repos.length}`
          : workflowStep === "branches" && scanComplete
            ? `review · ${candidates.length} in ${proposingCount} repos`
            : "running";
    const toggleBranch = (key: string): void =>
      setSelected((old) => {
        const next = new Set(old);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });

    return (
      <div
        className="overlay-backdrop bulk-sync-backdrop"
        onClick={running || worktreesBusy ? undefined : onClose}
      >
        <section
          ref={modalRef}
          tabIndex={-1}
          className="modal bulk-sync maintenance"
          role="dialog"
          aria-modal="true"
          aria-label="Repository maintenance"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="bulk-sync__head">
            <div>
              <h2>Repository maintenance</h2>
              <p>
                Clean up finished worktrees, leftover local branches and Git storage
                across your repositories.
              </p>
            </div>
            {action !== null && (
              <span className="bulk-sync__count">
                {tab === "combined" && workflowStep === "done" ? scopeRepoCount ?? repos.length : results.size} / {tab === "combined" && workflowStep === "done" ? scopeRepoCount ?? repos.length : repos.length}
              </span>
            )}
          </div>
          <div
            className="maintenance__tabs"
            role="group"
            aria-label="Maintenance task"
          >
            {repoScope === undefined && (
              <button aria-pressed={tab === "combined"}
                disabled={running || worktreesBusy || workflowActive}
                onClick={() => { setTab("combined"); restartWorkflow(); }}>
                Combined
              </button>
            )}
            {repoScope === undefined && (
              <button aria-pressed={tab === "repair"}
                disabled={running || worktreesBusy || workflowActive}
                onClick={() => { setTab("repair"); reset(); }}>Repair links</button>
            )}
            {repoScope === undefined && (
              <button aria-pressed={tab === "worktrees"}
                disabled={running || worktreesBusy || workflowActive}
                onClick={() => setTab("worktrees")}>Worktrees</button>
            )}
            {repoScope === undefined && (
              <button aria-pressed={tab === "clones"}
                disabled={running || worktreesBusy || workflowActive}
                onClick={() => setTab("clones")}>Clones</button>
            )}
            <button
              aria-pressed={tab === "branches"}
              disabled={running || worktreesBusy || workflowActive}
              onClick={() => {
                setTab("branches");
                reset();
              }}
            >
              Local branches
            </button>
            <button aria-pressed={tab === "gc"} disabled={running || worktreesBusy || workflowActive}
              onClick={() => { setTab("gc"); reset(); }}>Garbage collection</button>
          </div>
          {tab === "combined" && workflowStep !== "setup" && workflowStep !== "done" &&
            <MaintenanceSteps plan={runPlan} current={workflowStep} results={stepResults} branchMode={branchMode}
              gcMode={mode} progress={railProgress} clonesAvailable={clonesSupport === "available"} />}
          {!attachChecked ? (
            <div className="maintenance__body" aria-busy="true" />
          ) : tab === "combined" && workflowStep === "setup" ? (
            <>
              <MaintenancePlanForm plan={plan} onChange={setPlan}
                branchMode={branchMode} onBranchMode={changeBranchMode}
                options={combinedOptions()} onOptions={changeOptions}
                gcMode={mode} onGcMode={setMode} {...worktreeRules} lastKeepDays={lastKeepDays}
                clonesSupport={clonesSupport} gitVersion={gitVersion} updateMain={updateMain} onUpdateMain={setUpdateMain}
                onOpenGitSettings={openGitSettings} />
              {error !== null && <div className="modal__error">{error}</div>}
              <div className="modal__actions">
                <span className="maintenance__footer-lead">{scopeRepoCount === null ? "This profile" : `${scopeRepoCount} ${scopeRepoCount === 1 ? "repository" : "repositories"}`} · {plan.worktrees && plan.branches && branchMode === "review" ? "stops twice for you" : plan.worktrees || plan.branches && branchMode === "review" ? "stops once for you" : "runs without stopping"}</span>
                <button className="modal__cancel" onClick={onClose}>Close</button>
                <button className="modal__create"
                  disabled={!optionsLoaded || !canStart}
                  onClick={analyze}>Start</button>
              </div>
            </>
          ) : tab === "clones" ? (
            <ClonesPanel profileId={profileId} platform={platform} onClose={onClose} onBusyChange={setClonesBusy} />
          ) : tab === "worktrees" || (tab === "combined" && workflowStep === "worktrees") ? (
            <PruneWorktreesPanel
              profileId={profileId}
              onRemove={onRemoveWorktrees}
              onClose={onClose}
              onBusyChange={setWorktreesBusy}
              onCandidateCount={setWorktreeCandidateCount}
              autoStart={tab === "combined"}
              step={tab === "combined"}
              {...worktreeRules}
              {...(tab === "combined" ? { onContinue: (count: number, size: string, items: { label: string; detail: string }[]) => {
                recordStep("worktrees", { state: count > 0 ? "done" : "skipped", summary: count > 0 ? `${count} removed · ${size}` : "Skipped", items });
                void continueAfterWorktrees();
              }, onChangeRules: restartWorkflow } : {})}
            />
          ) : (
            <>
          {tab === "combined" && workflowStep === "done" ? <>
            <div className={`maintenance__done-status${workflowStopped || hasIssues ? " is-stopped" : ""}`}><StatusMark mark={workflowStopped || hasIssues ? "failed" : "ok"} /><div><strong>{workflowStopped ? "Maintenance stopped" : hasIssues ? "Maintenance finished with errors" : "Maintenance finished"}</strong><small>{Object.values(stepResults).filter((result) => result?.state === "done" || result?.state === "partial").length} of {Object.values(runPlan).filter(Boolean).length} steps{doneCounts.length > 0 ? ` · ${doneCounts.join(", ")}` : ""}</small></div><time>took {workflowDurationMs >= 60_000 ? `${Math.floor(workflowDurationMs / 60_000)}m ` : ""}{Math.round(workflowDurationMs % 60_000 / 1000)}s</time></div>
            <div className="maintenance__body">
              {problems}
              <div className="maintenance__receipt-steps">
                {STEP_ORDER.filter((key) => key === "repair" ? runPlan.repair : key === "clones" ? runPlan.clones || clonesSupport === "available" : true).map((key, index) => {
                  const result = stepResults[key];
                  const state = result?.state ?? (runPlan[key] ? "not-started" : "skipped");
                  const title = key === "repair" ? "Repair links" : key === "gc" ? "Garbage collection" : key === "branches" ? "Local branches" : key === "clones" ? "Clones" : "Worktrees";
                  const expandedNow = receiptExpanded.has(key);
                  const listed = key === "worktrees" || key === "repair" ? result?.items?.length ?? 0 : receiptRows(key);
                  return <article key={key} className={`maintenance__receipt-step is-${state}${(result?.issues?.length ?? 0) > 0 ? " has-issues" : ""}`}>
                    <div className="maintenance__receipt-head"><span className="maintenance__step-num">{index + 1}</span><strong>{title}</strong><span>{result?.summary !== undefined ? <StepLine line={result.summary} /> : state === "not-started" ? "Not started" : "Skipped"}</span>
                      {result !== undefined && (result.state === "done" || result.state === "partial") && listed > 0 && <button onClick={() => setReceiptExpanded((old) => { const next = new Set(old); if (next.has(key)) next.delete(key); else next.add(key); return next; })}>{expandedNow ? "Hide" : "Show"}</button>}
                    </div>
                    {expandedNow && key === "branches" && sliceReceipt(key, branchReceipt?.results.flatMap((row) => (row.branches ?? []).filter((branch) => branch.deleted).map((branch) => ({ row, branch }))) ?? []).map(({ row, branch }) => {
                      const state = restores.get(`${row.repo.id}:${branch.branch}`);
                      return <div className="maintenance__receipt-row" key={`${row.repo.id}:${branch.branch}`}><strong>{row.repo.name} · {branch.branch}</strong><code>{branch.head.slice(0, 8)}</code><button className="maintenance__restore" disabled={state === "restored" || state === "restoring"} onClick={() => void restore(row.repo.id, branch)}>{state === "restored" ? "Restored" : state === "restoring" ? "Restoring…" : state ?? "Restore"}</button></div>;
                    })}
                    {expandedNow && key === "clones" && sliceReceipt(key, clonesRows).map(({ row, totals }) => <div className="maintenance__receipt-row" key={row.repo.id}><strong>{row.repo.name} · {totals.worktrees} {totals.worktrees === 1 ? "worktree" : "worktrees"}</strong><span>{totals.bytes === null ? row.message : bytes(totals.bytes)}</span></div>)}
                    {expandedNow && key === "gc" && sliceReceipt(key, [...(gcReceipt?.results ?? [])].sort((a, b) => ((b.beforeBytes ?? 0) - (b.afterBytes ?? 0)) - ((a.beforeBytes ?? 0) - (a.afterBytes ?? 0)))).map((row) => <div className="maintenance__receipt-row" key={row.repo.id}><strong>{row.repo.name}</strong><span>{row.beforeBytes !== undefined && row.afterBytes !== undefined ? `${bytes(row.beforeBytes)} → ${bytes(row.afterBytes)}` : row.message}</span></div>)}
                    {expandedNow && (key === "worktrees" || key === "repair") && (key === "repair" ? sliceReceipt(key, result?.items ?? []) : result?.items ?? []).map((item) => (
                      <div className="maintenance__receipt-row maintenance__receipt-row--path" key={item.detail}>
                        <strong>{item.label}</strong>
                        <code className="selectable">{displayPath(item.detail, platform)}</code>
                      </div>
                    ))}
                    {expandedNow && receiptRows(key) > FINISHED_SLICE && <div className="maintenance__receipt-more"><button onClick={() => setReceiptAll((old) => { const next = new Set(old); if (next.has(key)) next.delete(key); else next.add(key); return next; })}>{receiptAll.has(key) ? "Show fewer" : `Show all ${receiptRows(key)}`}</button></div>}
                  </article>;
                })}
              </div>
              {(runPlan.branches || runPlan.worktrees) && <p className="maintenance__help">Restore recreates a branch at the tip it had when it was deleted, for as long as Git still holds that commit. Removed worktrees cannot be restored.</p>}
            </div>
            <div className="modal__actions"><button className="modal__cancel" onClick={() => {
              // The offer ran Clones alone; a new plan starts from the usual one.
              if (initialPlan !== undefined) setPlan(DEFAULT_MAINTENANCE_PLAN);
              restartWorkflow();
            }}>New plan</button><button ref={footerFocus} className="modal__create" onClick={onClose}>Close</button></div>
          </> : <>
          {(running || complete) && (
            <BulkSyncStatus
              compactWhenFinished
              phase={
                running
                  ? cancelling
                    ? "cancelling"
                    : "running"
                  : summary?.cancelled
                    ? "cancelled"
                    : "finished"
              }
              hasFailures={counts.failed + counts.partial > 0}
              title={
                running
                  ? cancelling
                    ? "Stopping after active repository operations…"
                    : current.size > 1
                      ? `${repairing ? "Repairing worktree links in" : collecting ? "Collecting" : deleting ? "Deleting branches in" : sharing ? "Refreshing clones in" : "Reviewing"} ${current.size} repositories`
                      : currentRepo
                        ? `${repairing ? "Repairing worktree links in" : collecting ? "Collecting" : branchScan ? "Reviewing" : sharing ? "Refreshing clones in" : "Deleting branches in"} ${currentRepo.name}`
                        : "Waiting for the next repository…"
                  : summary?.cancelled
                    ? "Cancelled"
                    : scanComplete
                      ? `${candidates.length} finished ${candidates.length === 1 ? "branch" : "branches"} in ${proposingCount} of ${repos.length} ${repos.length === 1 ? "repository" : "repositories"}`
                      : "Finished"
              }
              detail={
                running
                  ? currentRepo
                    ? {
                        kind: "path",
                        text:
                          current.size > 1
                            ? repos
                                .filter((repo) => current.has(repo.id))
                                .map((repo) => repo.name)
                                .join(" · ")
                            : displayPath(currentRepo.path, platform)
                      }
                    : null
                  : {
                      kind: "summary",
                      text: scanComplete ? `${repos.length} reviewed · ${counts.failed + counts.partial} need attention · ${summary?.results.reduce((total, row) => total + (row.kept?.length ?? 0), 0) ?? 0} kept` : `${counts.success} succeeded · ${counts.skipped} skipped · ${counts.failed + counts.partial} need attention`
                    }
              }
              counts={counts}
              inFlight={current.size}
              queued={Math.max(0, repos.length - results.size - current.size)}
              startedAt={startedAt}
              durationMs={
                summary === null
                  ? null
                  : Date.parse(summary.finishedAt) - Date.parse(summary.startedAt)
              }
            />
          )}
          <div className="maintenance__body">
            {tab === "combined" && problems}
            {tab !== "combined" && <>
            {repoScope === undefined ? (
              <>
                <label className="maintenance__scope">
                  <input
                    type="checkbox"
                    checked={allProfiles}
                    disabled={running}
                    onChange={(event) => {
                      setAllProfiles(event.target.checked);
                      reset();
                    }}
                  />{" "}
                  Include all profiles
                </label>
                <p className="maintenance__help">
                  {allProfiles
                    ? "Every known repository across all profiles."
                    : "Every known repository in this window’s profile."}{" "}
                  Shared object stores are processed once per scan or collection.
                </p>
              </>
            ) : (
              <p className="maintenance__help">
                Only <strong>{repoScope.name}</strong>, from its branch list.
              </p>
            )}
            {taskTab === "repair" ? <p className="maintenance__help">Reconnect known worktrees after their repository moves. Files and branches stay unchanged. Missing folders remain registered; a worktree that also moved needs its new location supplied to Git.</p> : taskTab === "gc" ? (
              <fieldset
                className="maintenance__options"
                disabled={running}
                hidden={action !== null}
              >
                <legend>Garbage collection options</legend>
                <label>
                  <input
                    type="radio"
                    name="gc-mode"
                    checked={mode === "standard"}
                    onChange={() => setMode("standard")}
                  />
                  <span>
                    <strong>Standard (recommended)</strong>
                    <small>
                      <code>git gc</code> repacks objects and expires unused
                      history according to your Git retention settings. Start here
                      for routine cleanup.
                    </small>
                  </span>
                </label>
                <label>
                  <input
                    type="radio"
                    name="gc-mode"
                    checked={mode === "keep-largest"}
                    onChange={() => setMode("keep-largest")}
                  />
                  <span>
                    <strong>Keep the largest pack</strong>
                    <small>
                      <code>--keep-largest-pack</code> leaves the largest pack
                      intact to reduce repacking work. It may leave more storage
                      in use.
                    </small>
                  </span>
                </label>
                <label>
                  <input
                    type="radio"
                    name="gc-mode"
                    checked={mode === "aggressive"}
                    onChange={() => setMode("aggressive")}
                  />
                  <span>
                    <strong>Aggressive compression</strong>
                    <small>
                      <code>--aggressive</code> recalculates compression more
                      thoroughly. It can take much longer and use more CPU and
                      memory, with no guaranteed size reduction.
                    </small>
                  </span>
                </label>
              </fieldset>
            ) : (
              <>
                <fieldset
                  className="maintenance__options"
                  disabled={running}
                  hidden={action !== null}
                >
                  <legend>Finished branches</legend>
                  <label>
                    <input
                      type="checkbox"
                      checked={options.prProof}
                      onChange={(event) =>
                        changeOptions({ ...options, prProof: event.target.checked })
                      }
                    />
                    <span>
                      <strong>Count a merged pull request as proof</strong>
                      <small>
                        Finds squash and rebase merges. Offered only when the
                        branch’s tip is the pull request’s final head commit, so
                        nothing added after merging is lost.
                      </small>
                    </span>
                  </label>
                  <div className="maintenance__option">
                    <input
                      id="maintenance-keep-guard"
                      type="checkbox"
                      checked={options.keepDays !== null}
                      onChange={(event) =>
                        changeOptions({
                          ...options,
                          keepDays: event.target.checked ? lastKeepDays : null
                        })
                      }
                    />
                    <span>
                      <span className="maintenance__inline">
                        <label htmlFor="maintenance-keep-guard">
                          <strong>Keep branches touched in the last</strong>
                        </label>
                        <select
                          aria-label="Age guard"
                          value={options.keepDays ?? lastKeepDays}
                          disabled={running || options.keepDays === null}
                          onChange={(event) =>
                            changeOptions({
                              ...options,
                              keepDays: Number(
                                event.target.value
                              ) as BranchCleanupKeepDays
                            })
                          }
                        >
                          {BRANCH_CLEANUP_KEEP_DAYS.map((days) => (
                            <option key={days} value={days}>
                              {days} {days === 1 ? "day" : "days"}
                            </option>
                          ))}
                        </select>
                      </span>
                      <small>
                        Touched is the newest of the last commit and the last
                        checkout. Remembered for next time.
                      </small>
                    </span>
                  </div>
                </fieldset>
                {action === null && (
                  <div className="maintenance__never">
                    <em>Never offered</em>
                    <span>
                      Branches that were never pushed, or have commits no merged
                      pull request or HEAD contains
                    </span>
                    <span>Branches checked out in any worktree</span>
                    <span>
                      main, master, trunk, develop, and each remote’s default
                      branch
                    </span>
                  </div>
                )}
                {action === null && (
                  <p className="maintenance__help">
                    Only local branch names are removed; nothing on a remote is
                    deleted. Each branch is checked again at its reviewed tip just
                    before deletion. Fetch all repos first if remote information
                    is stale — PwrGit’s fetches prune deleted remote branches,
                    which is what marks a branch gone.
                  </p>
                )}
              </>
            )}
            {taskTab === "gc" && action === null && (
              <details className="maintenance__help">
                <summary>What gets cleaned up?</summary>
                <p>
                  Pack files compress commits, file contents, and directory
                  information. Repacking reorganizes them; pruning expires
                  unreachable objects. Files in retained history still take space
                  even if you deleted them in a later commit.
                </p>
                <p>
                  Git normally runs some maintenance automatically. PwrGit runs
                  collection in the foreground with up to four repositories at a
                  time, capped at half the available CPU cores (at least one). It
                  preserves missing-worktree registrations. It does not request
                  immediate object pruning or force a competing collection. Your
                  existing Git retention configuration still applies.
                </p>
                <p>
                  Storage figures measure loose objects and pack files, not free
                  disk space. Temporary repacking needs extra space; snapshots and
                  shared blocks can delay space returning to the volume. Garbage
                  collection does not remove local branch names.
                </p>
              </details>
            )}
            </>}
            {action?.kind === "gc" && (
              <p className="maintenance__help">
                {mode === "standard"
                  ? "Standard collection"
                  : mode === "keep-largest"
                    ? "Keeping the largest pack"
                    : "Aggressive compression"}
                . Git retention settings apply; missing-worktree registrations are
                preserved. Sizes measure object storage, not free disk space.
              </p>
            )}
            {tab !== "combined" && collectedFinished > 0 && !running && (
              <div className="maintenance__offer">
                <div>
                  <strong>
                    {collectedFinished} finished local{" "}
                    {collectedFinished === 1 ? "branch" : "branches"} across{" "}
                    {collectedRepos}{" "}
                    {collectedRepos === 1 ? "repository" : "repositories"}
                  </strong>
                  <small>
                    Their pull requests merged or their commits are already in
                    HEAD. Garbage collection never removes branch names.
                  </small>
                </div>
                <button className="modal__create" onClick={reviewCollected}>
                  Review…
                </button>
              </div>
            )}
            {error !== null && (
              <div className="modal__error" role="alert">
                {error}
              </div>
            )}
            {scanComplete && (
              <MaintenanceRulesApplied kind="branches" branchOptions={tab === "combined" ? combinedOptions() : action.options ?? options} onChange={() => {
                if (tab === "combined") restartWorkflow(); else reset();
              }} />
            )}
            {scanComplete && candidates.length > 0 && (
              <label className="maintenance__scope">
                <input
                  type="checkbox"
                  checked={selected.size === candidates.length}
                  onChange={(event) =>
                    setSelected(
                      event.target.checked
                        ? new Set(candidates.map(branchKey))
                        : new Set()
                    )
                  }
                />{" "}
                Select all {candidates.length} finished{" "}
                {candidates.length === 1 ? "branch" : "branches"}
              </label>
            )}
            {complete && repos.length === 0 && (
              <p className="maintenance__help">
                No known repositories in the selected scope.
              </p>
            )}
            {scanComplete && candidates.length === 0 && (
              <p className="maintenance__help">
                {counts.failed > 0 || summary?.cancelled
                  ? "No eligible branches were reported by completed reviews. Resolve failures or cancellation and review again."
                  : "No finished branches found. Fetch first if remote information is stale; each kept branch says why it was kept."}
              </p>
            )}
            <div className="maintenance__results" aria-label="Repository results">
              {(showQuietRepos ? [...proposingRepos, ...quietRepos] : proposingRepos).map((repo) => {
                const result = results.get(repo.id);
                const status =
                  result?.outcome ??
                  (current.has(repo.id)
                    ? "running"
                    : running
                      ? "queued"
                      : "incomplete");
                return (
                  <article
                    className={`bulk-sync__repo is-${status}`}
                    key={repo.id}
                  >
                    <div className="bulk-sync__repo-head">
                      <div>
                        <strong>
                          {repo.name}
                          {allProfiles ? ` · ${repo.profileName}` : ""}
                        </strong>
                        <small className="selectable">
                          {displayPath(repo.path, platform)}
                        </small>
                      </div>
                      {scanComplete && (result?.candidates?.length ?? 0) > 0 ? <span className="maintenance__repo-count">{(result?.candidates ?? []).filter((branch) => selected.has(branchKey(branch))).length} of {result?.candidates?.length ?? 0} selected</span> : <span className={`bulk-sync__repo-status is-${status}`}>{status}</span>}
                    </div>
                    {!(scanComplete && (result?.candidates?.length ?? 0) + (result?.kept?.length ?? 0) > 0) && <p className="selectable">
                      {result?.message ??
                        details.get(repo.id) ??
                        (current.has(repo.id)
                          ? "Git is working…"
                          : running
                            ? "Queued"
                            : "No result received.")}
                    </p>}
                    {result?.beforeBytes !== undefined &&
                      result.afterBytes !== undefined && (
                        <p>
                          Object storage: {bytes(result.beforeBytes)} →{" "}
                          {bytes(result.afterBytes)}
                        </p>
                      )}
                    {scanComplete && result !== undefined && (
                      <BranchReview
                        result={result}
                        now={now()}
                        keepDays={options.keepDays}
                        selected={selected}
                        onToggle={toggleBranch}
                        showAll={expanded.has(`finished:${repo.id}`)}
                        showKept={expanded.has(`kept:${repo.id}`)}
                        onExpand={(what) =>
                          setExpanded((old) => {
                            const next = new Set(old);
                            const key = `${what}:${repo.id}`;
                            if (next.has(key)) next.delete(key);
                            else next.add(key);
                            return next;
                          })
                        }
                      />
                    )}
                    {result?.branches !== undefined && (
                      <ul className="bulk-sync__details maintenance__receipt">
                        {(expanded.has(`deleted:${repo.id}`) ? result.branches : result.branches.slice(0, FINISHED_SLICE)).map((branch) => {
                          const state = restores.get(`${repo.id}:${branch.branch}`);
                          return (
                            <li key={branch.branch}>
                              <strong>{branch.branch}</strong>
                              {branch.deleted ? (
                                <code className="selectable">
                                  {branch.head.slice(0, 8)}
                                </code>
                              ) : (
                                <span className="maintenance__restore-error">
                                  {branch.message}
                                </span>
                              )}
                              {state !== undefined &&
                                state !== "restoring" &&
                                state !== "restored" && (
                                  <span className="maintenance__restore-error">
                                    {state}
                                  </span>
                                )}
                              {branch.deleted && (
                                <button
                                  className="maintenance__restore"
                                  disabled={
                                    state === "restoring" || state === "restored"
                                  }
                                  aria-label={`Restore ${branch.branch} at ${branch.head.slice(0, 8)}`}
                                  onClick={() => void restore(repo.id, branch)}
                                >
                                  {state === "restored"
                                    ? "Restored"
                                    : state === "restoring"
                                      ? "Restoring…"
                                      : "Restore"}
                                </button>
                              )}
                            </li>
                          );
                        })}
                        {result.branches.length > FINISHED_SLICE && (
                          <li className="maintenance__receipt-more">
                            <button onClick={() => setExpanded((old) => {
                              const next = new Set(old);
                              const key = `deleted:${repo.id}`;
                              if (next.has(key)) next.delete(key);
                              else next.add(key);
                              return next;
                            })}>
                              {expanded.has(`deleted:${repo.id}`) ? "Show fewer" : `Show all ${result.branches.length}`}
                            </button>
                          </li>
                        )}
                      </ul>
                    )}
                  </article>
                );
              })}
              {quietRepos.length > 0 && <div className="maintenance__quiet"><strong>{quietRepos.length}</strong> {quietRepos.length === 1 ? "repository" : "repositories"} {collecting ? "with less than 1 MiB to reclaim" : sharing ? "with less than 1 MiB newly shared" : <>with nothing to delete · <strong>{quietWithKept}</strong> of them keep branches</>} <button onClick={() => setShowQuietRepos((old) => !old)}>{showQuietRepos ? "Hide" : "Show"}</button></div>}
            </div>
          </div>
          <div className="modal__actions">
            {running ? (
              <button
                ref={footerFocus}
                className="modal__cancel"
                aria-disabled={cancelling || foreign}
                title={foreign ? "Started in another window, which alone can cancel it." : undefined}
                onClick={() => void cancel()}
              >
                <BusyLabel busy={cancelling} idle="Cancel" working="Cancelling…" />
              </button>
            ) : tab === "combined" ? (
              <>
                {workflowStep === "branches" && scanComplete && <span className="maintenance__footer-lead">{selected.size} selected · {runPlan.clones ? "then clones" : runPlan.gc ? "then garbage collection" : "last step"}</span>}
                {!scanComplete && <button ref={footerFocus} className="modal__cancel" onClick={onClose}>Close</button>}
                {workflowStep === "branches" && scanComplete ? (
                  <>
                    <button className="modal__cancel" onClick={() => {
                      skipBranches("Skipped deletion");
                      void finishWorkflow();
                    }}>Skip branches</button>
                    <button className="modal__create" disabled={selected.size === 0} onClick={() => void removeBranchesAndContinue(
                      candidates.filter((branch) => selected.has(branchKey(branch)))
                    )}>{selected.size === 0 ? "Delete branches and continue" : `Delete ${selected.size} ${selected.size === 1 ? "branch" : "branches"} and continue`}</button>
                  </>
                ) : null}
              </>
            ) : finished ? (
              // The job is done: running it again is secondary, and Close is
              // the primary, last and in the CTA colour.
              <>
                {tab === "gc" && <button className="modal__cancel" onClick={reset}>Change options</button>}
                <button className="modal__cancel" onClick={() => void run(
                  taskTab === "repair" ? { kind: "repair-worktrees" }
                    : taskTab === "gc" ? { kind: "gc", mode, branchOptions: options }
                      : { kind: "scan-branches", options }
                )}>{taskTab === "repair" ? "Repair worktree links" : taskTab === "gc" ? "Run garbage collection" : "Review again"}</button>
                <button ref={footerFocus} className="modal__create" onClick={onClose}>Close</button>
              </>
            ) : (
              <>
                <button
                  ref={footerFocus}
                  className="modal__cancel"
                  onClick={onClose}
                >
                  Close
                </button>
                {action !== null && tab === "gc" && (
                  <button className="modal__cancel" onClick={reset}>
                    Change options
                  </button>
                )}
                {taskTab === "repair" ? <button className="modal__create" onClick={() => void run({ kind: "repair-worktrees" })}>Repair worktree links</button> : taskTab === "gc" ? (
                  <button
                    className="modal__create"
                    onClick={() =>
                      void run({ kind: "gc", mode, branchOptions: options })
                    }
                  >
                    Run garbage collection
                  </button>
                ) : (
                  <>
                    <button
                      className={scanComplete ? "modal__cancel" : "modal__create"}
                      onClick={() => void run({ kind: "scan-branches", options })}
                    >
                      {action === null ? "Review local branches" : "Review again"}
                    </button>
                    {scanComplete && (
                      <button
                        className="modal__create"
                        disabled={selected.size === 0}
                        onClick={() =>
                          void run({
                            kind: "delete-branches",
                            branches: candidates.filter((branch) =>
                              selected.has(branchKey(branch))
                            ),
                            options
                          })
                        }
                      >
                        Delete {selected.size} selected local{" "}
                        {selected.size === 1 ? "branch" : "branches"}
                      </button>
                    )}
                  </>
                )}
              </>
            )}
          </div>
          </>}
            </>
          )}
        </section>
      </div>
    );
  }
}

/** Keep this component at module scope so updates preserve its mounted tree. */
function MaintenanceRenderFrame({ render }: { render: () => ReactNode }): ReactNode {
  return render();
}

/**
 * One repository's review: Finished rows, checked, each with its evidence,
 * oldest-touched first; then Kept, counted by reason and collapsed.
 */
function BranchReview({
  result,
  now,
  keepDays,
  selected,
  onToggle,
  showAll,
  showKept,
  onExpand
}: {
  result: MaintenanceRepoResult;
  now: number;
  keepDays: BranchCleanupKeepDays | null;
  selected: ReadonlySet<string>;
  onToggle: (key: string) => void;
  showAll: boolean;
  showKept: boolean;
  onExpand: (what: "finished" | "kept") => void;
}) {
  const finished = [...(result.candidates ?? [])].sort(
    (a, b) => (a.touchedAt ?? 0) - (b.touchedAt ?? 0)
  );
  const kept: KeptBranch[] = result.kept ?? [];
  if (finished.length === 0 && kept.length === 0) return null;
  const shown = showAll ? finished : finished.slice(0, FINISHED_SLICE);
  const tally = new Map<KeptBranchReason, number>();
  for (const branch of kept)
    tally.set(branch.reason, (tally.get(branch.reason) ?? 0) + 1);
  const reasons = [...tally].sort((a, b) => b[1] - a[1]);
  return (
    <>
      {finished.length > 0 && (
        <div className="maintenance__group">
          <span>
            Finished <b>{finished.length}</b>
          </span>
          {finished.length > FINISHED_SLICE && (
            <button onClick={() => onExpand("finished")}>
              {showAll ? "Show fewer" : `Show all ${finished.length}`}
            </button>
          )}
        </div>
      )}
      {shown.map((branch) => {
        const evidence = finishedEvidence(branch, now);
        return (
          <label className="maintenance__branch" key={branch.branch}>
            <input
              type="checkbox"
              checked={selected.has(branchKey(branch))}
              onChange={() => onToggle(branchKey(branch))}
            />
            <span>
              <strong>{branch.branch}</strong>
              <small><i>{evidence.proof}</i>{evidence.rest}</small>
            </span>
          </label>
        );
      })}
      {kept.length > 0 && (
        <>
          <div className="maintenance__group">
            <span>
              Kept <b>{kept.length}</b>
            </span>
            <button
              aria-expanded={showKept}
              onClick={() => onExpand("kept")}
            >
              {showKept ? "Hide" : "Show"}
            </button>
          </div>
          <div className="maintenance__kept-reasons">
            {reasons.map(([reason, n]) => (
              <span key={reason}>
                <b>{n}</b> {keptLabel(reason, keepDays)}
              </span>
            ))}
          </div>
          {showKept && (
            <ul className="maintenance__kept">
              {kept.map((branch) => (
                <li key={branch.branch}>
                  <strong>{branch.branch}</strong>
                  <small>{branch.detail}</small>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </>
  );
}
