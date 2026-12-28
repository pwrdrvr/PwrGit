import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  canonicalizeConeDirectories,
  createConeMatcher,
  formatCheckoutCostSummary,
  normalizeConeDirectory,
  type SparseCheckoutAction,
  type SparseCheckoutPlan,
  type SparseCheckoutStatus,
  type SparseDirectoryEntry
} from "@pwrgit/shared";
import { BusyLabel } from "../../lib/BusyLabel";
import { dispatch } from "../../lib/pwrgit";
import { showInfoToast } from "../../lib/toast";
import { useModal } from "../../lib/useModal";
import type { SparseCheckoutWorktree } from "./sparse-checkout";

type Step = "configure" | "review";
type Goal = "cone" | "full";
type Busy = "inspect" | "plan" | "apply" | null;

type DirNodeState = {
  loading: boolean;
  loaded: boolean;
  entries: SparseDirectoryEntry[];
  truncated: boolean;
  total: number;
  error?: string;
};

function ChevronGlyph({ open }: { open: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`sparse-tree__chevron${open ? " is-open" : ""}`}
    >
      <path d="m9 18 6-6-6-6" />
    </svg>
  );
}

function FolderGlyph() {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    </svg>
  );
}

function modeBadge(status: SparseCheckoutStatus): { label: string; tone: "ok" | "warn" | "muted" } {
  if (status.mode === "cone") {
    return {
      label:
        status.cones.length === 0
          ? "Cone mode · root files only"
          : `Cone mode · ${status.cones.length} ${status.cones.length === 1 ? "folder" : "folders"}`,
      tone: "ok"
    };
  }
  if (status.mode === "non_cone") {
    return { label: "Legacy non-cone rules", tone: "warn" };
  }
  return { label: "Full checkout", tone: "muted" };
}

export function SparseCheckoutDialog({
  worktree,
  repoName,
  onClose,
  onComplete
}: {
  worktree: SparseCheckoutWorktree;
  repoName?: string;
  onClose: () => void;
  onComplete?: (summary: string) => void;
}) {
  const [busy, setBusy] = useState<Busy>("inspect");
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [status, setStatus] = useState<SparseCheckoutStatus | null>(null);

  const [step, setStep] = useState<Step>("configure");
  const [goal, setGoal] = useState<Goal>("cone");
  const [selectedCones, setSelectedCones] = useState<string[]>([]);
  const [useSparseIndex, setUseSparseIndex] = useState(true);
  const [manualPath, setManualPath] = useState("");
  const [manualError, setManualError] = useState<string | null>(null);
  const [filterText, setFilterText] = useState("");

  // Lazy directory tree state keyed by parentDir ("" for repository root).
  const [dirNodes, setDirNodes] = useState<Record<string, DirNodeState>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  // Review step state.
  const [plan, setPlan] = useState<SparseCheckoutPlan | null>(null);
  const [confirmLegacy, setConfirmLegacy] = useState(false);
  const [confirmIgnored, setConfirmIgnored] = useState(false);

  const mounted = useRef(true);
  const sessionRef = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const safeClose = useCallback(() => {
    if (busy === "apply") return;
    onClose();
  }, [busy, onClose]);

  const modalRef = useModal<HTMLDivElement>({ onClose: safeClose });

  const loadDir = useCallback(
    async (parentDir: string, session = sessionRef.current) => {
      setDirNodes((prev) => ({
        ...prev,
        [parentDir]: {
          loading: true,
          loaded: prev[parentDir]?.loaded ?? false,
          entries: prev[parentDir]?.entries ?? [],
          truncated: prev[parentDir]?.truncated ?? false,
          total: prev[parentDir]?.total ?? 0
        }
      }));
      const res = await dispatch("worktree:sparseListDirs", {
        worktreeId: worktree.id,
        ...(parentDir.length > 0 ? { parentDir } : {})
      });
      if (!mounted.current || sessionRef.current !== session) return;
      if (!res.ok) {
        setDirNodes((prev) => ({
          ...prev,
          [parentDir]: {
            loading: false,
            loaded: true,
            entries: [],
            truncated: false,
            total: 0,
            error: res.error.message
          }
        }));
        return;
      }
      setDirNodes((prev) => ({
        ...prev,
        [parentDir]: {
          loading: false,
          loaded: true,
          entries: res.value.entries,
          truncated: res.value.truncated,
          total: res.value.total
        }
      }));
    },
    [worktree.id]
  );

  useEffect(() => {
    const session = ++sessionRef.current;
    setBusy("inspect");
    setError(null);
    setErrorCode(null);
    setStatus(null);
    setStep("configure");
    setGoal("cone");
    setSelectedCones([]);
    setManualPath("");
    setManualError(null);
    setFilterText("");
    setDirNodes({});
    setExpanded({});
    setPlan(null);
    setConfirmLegacy(false);
    setConfirmIgnored(false);
    void dispatch("worktree:sparseInspect", { worktreeId: worktree.id }).then(
      (res) => {
        if (!mounted.current || sessionRef.current !== session) return;
        setBusy(null);
        if (!res.ok) {
          setError(res.error.message);
          setErrorCode(res.error.code);
          return;
        }
        const next = res.value;
        setStatus(next);
        setSelectedCones(next.mode === "cone" ? next.cones : []);
        setUseSparseIndex(
          next.sparseIndexSupported &&
            (next.mode === "cone" ? next.sparseIndexEnabled : true)
        );
        setGoal("cone");
        void loadDir("", session);
      }
    );
    return () => {
      sessionRef.current += 1;
    };
  }, [loadDir, worktree.id]);

  const canonical = useMemo(() => {
    const res = canonicalizeConeDirectories(selectedCones);
    return res.ok ? res : { ok: true as const, cones: [], subsumed: [] };
  }, [selectedCones]);

  const coneMatcher = useMemo(
    () => createConeMatcher(canonical.cones),
    [canonical.cones]
  );

  const toggleExpand = (dirPath: string) => {
    const nextOpen = !expanded[dirPath];
    setExpanded((prev) => ({ ...prev, [dirPath]: nextOpen }));
    if (nextOpen && !dirNodes[dirPath]?.loaded && !dirNodes[dirPath]?.loading) {
      void loadDir(dirPath);
    }
  };

  const toggleCone = (dirPath: string) => {
    setManualError(null);
    setSelectedCones((prev) => {
      if (prev.includes(dirPath)) {
        return prev.filter((item) => item !== dirPath);
      }
      const merged = canonicalizeConeDirectories([...prev, dirPath]);
      return merged.ok ? merged.cones : prev;
    });
  };

  const addManualPath = () => {
    const trimmed = manualPath.trim();
    if (trimmed.length === 0) return;
    const normalized = normalizeConeDirectory(trimmed);
    if (normalized === null) {
      setManualError(
        "Enter a repo-relative folder path using forward slashes (no .., backslashes, or .git)."
      );
      return;
    }
    setManualError(null);
    setSelectedCones((prev) => {
      const merged = canonicalizeConeDirectories([...prev, normalized]);
      return merged.ok ? merged.cones : prev;
    });
    setManualPath("");
  };

  const currentAction = useCallback((): SparseCheckoutAction => {
    if (goal === "full") return { kind: "disable" };
    return {
      kind: "set_cones",
      directories: canonical.cones,
      sparseIndex: status?.sparseIndexSupported ? useSparseIndex : false
    };
  }, [canonical.cones, goal, status?.sparseIndexSupported, useSparseIndex]);

  const runPlan = useCallback(async () => {
    if (busy !== null) return;
    const session = sessionRef.current;
    setBusy("plan");
    setError(null);
    setErrorCode(null);
    const res = await dispatch("worktree:sparsePlan", {
      worktreeId: worktree.id,
      action: currentAction()
    });
    if (!mounted.current || sessionRef.current !== session) return;
    setBusy(null);
    if (!res.ok) {
      setError(res.error.message);
      setErrorCode(res.error.code);
      return;
    }
    setPlan(res.value);
    setConfirmLegacy(false);
    setConfirmIgnored(false);
    setStep("review");
  }, [busy, currentAction, worktree.id]);

  const runApply = async () => {
    if (busy !== null || plan === null) return;
    if (plan.blockers.length > 0) return;
    if (plan.requiresLegacyConversionConfirm && !confirmLegacy) return;
    if (plan.requiresIgnoredRemovalConfirm && !confirmIgnored) return;

    const session = sessionRef.current;
    setBusy("apply");
    setError(null);
    setErrorCode(null);
    const res = await dispatch("worktree:sparseApply", {
      worktreeId: worktree.id,
      action: currentAction(),
      expectedFingerprint: plan.fingerprint,
      allowLegacyNonConeConversion: confirmLegacy,
      allowIgnoredRemoval: confirmIgnored
    });
    if (!mounted.current || sessionRef.current !== session) return;
    setBusy(null);
    if (!res.ok) {
      setError(res.error.message);
      setErrorCode(res.error.code);
      return;
    }
    const applied = res.value;
    const summary =
      applied.status.mode === "full"
        ? "Restored full checkout"
        : applied.status.cones.length === 0
          ? "Sparse checkout set to root files only"
          : `Sparse checkout set to ${applied.status.cones.length} ${applied.status.cones.length === 1 ? "folder" : "folders"}`;
    showInfoToast({
      key: `sparse-checkout:${worktree.id}`,
      title: "Sparse checkout updated",
      message: `${summary} in ${worktree.branch}.`,
      subject: { repoId: worktree.repoId }
    });
    onComplete?.(summary);
    onClose();
  };

  const renderDirList = (parentDir: string, depth: number) => {
    const node = dirNodes[parentDir];
    if (node === undefined || node.loading) {
      return (
        <div
          className="sparse-tree__note"
          style={{ paddingLeft: `${depth * 16 + 10}px` }}
        >
          Loading folders…
        </div>
      );
    }
    if (node.error !== undefined) {
      return (
        <div
          className="sparse-tree__note sparse-tree__note--error"
          style={{ paddingLeft: `${depth * 16 + 10}px` }}
        >
          {node.error}
        </div>
      );
    }
    const query = filterText.trim().toLowerCase();
    const visible =
      depth === 0 && query.length > 0
        ? node.entries.filter(
            (entry) =>
              entry.name.toLowerCase().includes(query) ||
              entry.path.toLowerCase().includes(query)
          )
        : node.entries;

    if (visible.length === 0) {
      return (
        <div
          className="sparse-tree__note"
          style={{ paddingLeft: `${depth * 16 + 10}px` }}
        >
          {depth === 0 && query.length > 0
            ? "No matching top-level folders. You can also type a nested path above."
            : "No subfolders."}
        </div>
      );
    }

    return (
      <>
        {visible.map((entry) => {
          const isOpen = expanded[entry.path] === true;
          const coverage = coneMatcher.coverageForDirectory(entry.path);
          const directlySelected = coneMatcher.hasDirectCone(entry.path);
          const coveredByParent = coverage === "included" && !directlySelected;
          return (
            <div key={entry.path}>
              <div
                className={`sparse-tree__row${coverage === "included" ? " is-selected" : ""}${coverage === "ancestor" ? " is-ancestor" : ""}`}
                style={{ paddingLeft: `${depth * 16 + 6}px` }}
              >
                <button
                  type="button"
                  className="sparse-tree__toggle"
                  aria-label={`${isOpen ? "Collapse" : "Expand"} ${entry.path}`}
                  aria-expanded={isOpen}
                  onClick={() => toggleExpand(entry.path)}
                >
                  <ChevronGlyph open={isOpen} />
                </button>
                <label className="sparse-tree__pick">
                  <input
                    type="checkbox"
                    checked={coverage === "included"}
                    disabled={coveredByParent}
                    onChange={() => toggleCone(entry.path)}
                  />
                  <FolderGlyph />
                  <span className="sparse-tree__name selectable">{entry.name}</span>
                  {coveredByParent && (
                    <span className="sparse-tree__tag">included by parent</span>
                  )}
                  {coverage === "ancestor" && (
                    <span className="sparse-tree__tag">partial</span>
                  )}
                </label>
              </div>
              {isOpen && renderDirList(entry.path, depth + 1)}
            </div>
          );
        })}
        {node.truncated && (
          <div
            className="sparse-tree__note"
            style={{ paddingLeft: `${depth * 16 + 10}px` }}
          >
            Showing {node.entries.length} of {node.total} folders. Add a nested path directly above to select one not listed.
          </div>
        )}
      </>
    );
  };

  const canApply =
    plan !== null &&
    busy === null &&
    plan.blockers.length === 0 &&
    (!plan.requiresLegacyConversionConfirm || confirmLegacy) &&
    (!plan.requiresIgnoredRemovalConfirm || confirmIgnored);

  const costSummary = status !== null ? formatCheckoutCostSummary(status.cost) : "";
  const badge = status !== null ? modeBadge(status) : null;

  return (
    <div
      className="overlay-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) safeClose();
      }}
    >
      <div
        ref={modalRef}
        className="modal sparse-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sparse-dialog-title"
        tabIndex={-1}
      >
        <div className="sparse-dialog__head">
          <div className="sparse-dialog__title-row">
            <h2 id="sparse-dialog-title" className="modal__title">
              Sparse checkout
            </h2>
            {badge !== null && (
              <span className={`sparse-badge sparse-badge--${badge.tone}`}>
                {badge.label}
              </span>
            )}
          </div>
          <div className="sparse-dialog__subject">
            <span>
              {repoName ? `${repoName} · ` : ""}
              <strong>{worktree.branch}</strong>
              {worktree.isPrimary ? " (primary)" : " (linked worktree)"}
            </span>
            <span className="sparse-dialog__path selectable">{worktree.path}</span>
          </div>
        </div>

        <div className="sparse-dialog__body">
          {busy === "inspect" && status === null && (
            <div className="sparse-dialog__loading" role="status">
              Inspecting worktree sparse-checkout settings…
            </div>
          )}

          {status !== null && step === "configure" && (
            <>
              <div className="sparse-callout sparse-callout--info">
                <strong>Scoped to this worktree.</strong>{" "}
                {status.siblingWorktreeCount > 0
                  ? `${status.siblingWorktreeCount} other worktree${status.siblingWorktreeCount === 1 ? "" : "s"} in this repository will not be modified.`
                  : "Changes are stored in per-worktree Git config and affect only this checkout."}
              </div>

              {status.cost.level === "large" && (
                <div className="sparse-callout sparse-callout--warn" role="note">
                  <strong>Large checkout detected</strong>
                  {costSummary ? ` (${costSummary})` : ""}. Narrowing this
                  worktree to the folders you actively edit removes unselected
                  tracked folders from disk and enables Git&apos;s sparse index,
                  making status and switches dramatically faster. You can expand
                  folders or restore a full checkout anytime.
                </div>
              )}

              {status.mode === "non_cone" && (
                <div className="sparse-callout sparse-callout--warn" role="note">
                  <strong>Legacy non-cone rules active.</strong> PwrGit will not
                  convert these automatically. Choose folders below to replace
                  them with cone mode, or restore a full checkout.
                  {status.legacyPatterns.length > 0 && (
                    <pre className="sparse-patterns selectable">
                      {status.legacyPatterns.slice(0, 20).join("\n")}
                      {status.legacyPatterns.length > 20
                        ? `\n… (+${status.legacyPatterns.length - 20} more)`
                        : ""}
                    </pre>
                  )}
                </div>
              )}

              <div className="sparse-goal-row" role="radiogroup" aria-label="Checkout scope">
                <label
                  className={`sparse-goal-card${goal === "cone" ? " is-selected" : ""}`}
                >
                  <input
                    type="radio"
                    name="sparse-goal"
                    checked={goal === "cone"}
                    onChange={() => setGoal("cone")}
                  />
                  <div>
                    <div className="sparse-goal-card__title">
                      Narrow to selected folders (cone mode)
                    </div>
                    <div className="sparse-goal-card__detail">
                      Keep repository root files and chosen whole directory cones.
                    </div>
                  </div>
                </label>

                {status.mode !== "full" && (
                  <label
                    className={`sparse-goal-card${goal === "full" ? " is-selected" : ""}`}
                  >
                    <input
                      type="radio"
                      name="sparse-goal"
                      checked={goal === "full"}
                      onChange={() => setGoal("full")}
                    />
                    <div>
                      <div className="sparse-goal-card__title">
                        Restore full checkout
                      </div>
                      <div className="sparse-goal-card__detail">
                        Materialize all tracked folders in this worktree and disable sparse checkout here.
                      </div>
                    </div>
                  </label>
                )}
              </div>

              {goal === "cone" && (
                <div className="sparse-picker">
                  <div className="sparse-picker__manual">
                    <input
                      type="text"
                      className="modal__input sparse-picker__input"
                      value={manualPath}
                      onChange={(e) => {
                        setManualPath(e.target.value);
                        setManualError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addManualPath();
                        }
                      }}
                      placeholder="Add folder path (e.g. manifests/p/PwrDrvr)"
                      aria-label="Add folder path"
                    />
                    <button
                      type="button"
                      className="modal__cancel"
                      onClick={addManualPath}
                    >
                      Add folder
                    </button>
                  </div>
                  {manualError !== null && (
                    <div className="modal__error">{manualError}</div>
                  )}

                  <div className="sparse-selected">
                    <div className="sparse-selected__head">
                      Selected cones ({canonical.cones.length === 0 ? "root files only" : canonical.cones.length})
                    </div>
                    {canonical.cones.length === 0 ? (
                      <div className="sparse-selected__empty">
                        No subdirectories selected — only repository root files will be checked out.
                      </div>
                    ) : (
                      <div className="sparse-pills">
                        {canonical.cones.map((cone) => (
                          <span key={cone} className="sparse-pill">
                            <span className="selectable">{cone}</span>
                            <button
                              type="button"
                              className="sparse-pill__remove"
                              aria-label={`Remove ${cone}`}
                              onClick={() => toggleCone(cone)}
                            >
                              ×
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="sparse-tree-box">
                    <div className="sparse-tree-box__head">
                      <span>Browse folders from HEAD</span>
                      <input
                        type="search"
                        className="sparse-tree-box__filter"
                        value={filterText}
                        onChange={(e) => setFilterText(e.target.value)}
                        placeholder="Filter top-level…"
                        aria-label="Filter top-level folders"
                      />
                    </div>
                    <div className="sparse-tree" role="tree" aria-label="Repository folders">
                      {status.head === null ? (
                        <div className="sparse-tree__note">
                          This repository has no commits yet. Add folder paths manually above.
                        </div>
                      ) : (
                        renderDirList("", 0)
                      )}
                    </div>
                  </div>

                  <label className="modal__check sparse-index-toggle">
                    <input
                      type="checkbox"
                      checked={status.sparseIndexSupported && useSparseIndex}
                      disabled={!status.sparseIndexSupported}
                      onChange={(e) => setUseSparseIndex(e.target.checked)}
                    />
                    <span>
                      Use Git sparse index
                      {!status.sparseIndexSupported
                        ? " (not supported by active Git runtime)"
                        : " (recommended for large repositories)"}
                    </span>
                  </label>
                </div>
              )}
            </>
          )}

          {plan !== null && step === "review" && (
            <div className="sparse-review">
              <div className="sparse-review__summary">
                <div className="sparse-review__row">
                  <span className="sparse-review__label">Change</span>
                  <span>
                    {plan.targetMode === "full"
                      ? `${plan.currentMode === "non_cone" ? "Legacy sparse" : "Sparse cone"} → Full checkout`
                      : plan.currentMode === "full"
                        ? "Full checkout → Cone mode"
                        : plan.currentMode === "non_cone"
                          ? "Legacy non-cone → Cone mode"
                          : "Update cone folders"}
                  </span>
                </div>
                {plan.targetMode === "cone" && (
                  <div className="sparse-review__row">
                    <span className="sparse-review__label">Target cones</span>
                    <span className="selectable">
                      {plan.targetCones.length === 0
                        ? "Root files only"
                        : plan.targetCones.join(", ")}
                    </span>
                  </div>
                )}
                {plan.addedCones.length > 0 && (
                  <div className="sparse-review__row">
                    <span className="sparse-review__label">Added</span>
                    <span className="selectable">{plan.addedCones.join(", ")}</span>
                  </div>
                )}
                {plan.removedCones.length > 0 && (
                  <div className="sparse-review__row">
                    <span className="sparse-review__label">Removed</span>
                    <span className="selectable">{plan.removedCones.join(", ")}</span>
                  </div>
                )}
                <div className="sparse-review__row">
                  <span className="sparse-review__label">Sparse index</span>
                  <span>
                    {plan.targetMode === "full"
                      ? "Disabled on full checkout"
                      : plan.willUseSparseIndex
                        ? "Enabled"
                        : "Off"}
                  </span>
                </div>
              </div>

              {plan.isNoOp && (
                <div className="sparse-callout sparse-callout--info">
                  This worktree already matches the selected configuration.
                </div>
              )}

              {plan.blockers.map((blocker) => (
                <div
                  key={blocker.code}
                  className="sparse-callout sparse-callout--danger"
                  role="alert"
                >
                  <strong>Blocked:</strong> {blocker.message}
                  {blocker.paths !== undefined && blocker.paths.length > 0 && (
                    <ul className="sparse-path-list selectable">
                      {blocker.paths.slice(0, 12).map((path) => (
                        <li key={path}>{path}</li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}

              {plan.warnings.map((warning) => (
                <div
                  key={warning.code}
                  className="sparse-callout sparse-callout--warn"
                  role="note"
                >
                  {warning.message}
                  {warning.paths !== undefined && warning.paths.length > 0 && (
                    <ul className="sparse-path-list selectable">
                      {warning.paths.slice(0, 10).map((path) => (
                        <li key={path}>{path}</li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}

              {plan.requiresLegacyConversionConfirm && (
                <label className="sparse-confirm-box">
                  <input
                    type="checkbox"
                    checked={confirmLegacy}
                    onChange={(e) => setConfirmLegacy(e.target.checked)}
                  />
                  <span>
                    I want to replace this worktree&apos;s legacy non-cone patterns with cone mode.
                  </span>
                </label>
              )}

              {plan.requiresIgnoredRemovalConfirm && (
                <label className="sparse-confirm-box">
                  <input
                    type="checkbox"
                    checked={confirmIgnored}
                    onChange={(e) => setConfirmIgnored(e.target.checked)}
                  />
                  <span>
                    I understand narrowing removes local gitignored files (such as .env, caches, or build output) from disk in hidden folders, and Git cannot restore them later (tracked branch files stay safe in Git).
                  </span>
                </label>
              )}

              <div className="sparse-tradeoffs">
                <div className="sparse-tradeoffs__head">What to expect</div>
                <ul>
                  {plan.tradeoffs.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}

          {error !== null && (
            <div className="modal__error" role="alert">
              {error}
              {errorCode === "plan_stale" && (
                <button
                  type="button"
                  className="modal__cancel sparse-refresh-btn"
                  onClick={() => void runPlan()}
                >
                  Refresh review
                </button>
              )}
            </div>
          )}
        </div>

        <div className="sparse-dialog__foot">
          {step === "review" ? (
            <>
              <button
                type="button"
                className="modal__cancel"
                aria-disabled={busy === "apply"}
                onClick={() => {
                  if (busy === "apply") return;
                  setStep("configure");
                  setError(null);
                  setErrorCode(null);
                }}
              >
                Back
              </button>
              <button
                type="button"
                className="modal__cancel"
                aria-disabled={busy === "apply"}
                onClick={safeClose}
              >
                Cancel
              </button>
              <button
                type="button"
                className="modal__create"
                aria-busy={busy === "apply"}
                aria-disabled={!canApply}
                disabled={!canApply}
                onClick={() => void runApply()}
              >
                {busy === "apply"
                  ? "Applying…"
                  : plan?.targetMode === "full"
                    ? "Restore full checkout"
                    : "Apply sparse checkout"}
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="modal__cancel"
                onClick={safeClose}
              >
                Cancel
              </button>
              <button
                type="button"
                className="modal__create"
                aria-busy={busy === "plan"}
                aria-disabled={status === null || busy !== null}
                disabled={status === null || busy !== null}
                onClick={() => void runPlan()}
              >
                <BusyLabel busy={busy === "plan"} idle="Review change" working="Reviewing…" />
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
