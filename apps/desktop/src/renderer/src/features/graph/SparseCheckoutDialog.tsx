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
import { DialogHead } from "../../lib/DialogHead";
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
        "Enter a folder path inside the repository, with forward slashes."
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

  // A changed pick retires the review in flight: it answers the old picks.
  const planRun = useRef(0);
  useEffect(() => {
    planRun.current += 1;
    setBusy((current) => (current === "plan" ? null : current));
  }, [currentAction]);

  const runPlan = useCallback(async () => {
    if (busy !== null) return;
    const session = sessionRef.current;
    const run = ++planRun.current;
    setBusy("plan");
    setError(null);
    setErrorCode(null);
    const res = await dispatch("worktree:sparsePlan", {
      worktreeId: worktree.id,
      action: currentAction()
    });
    if (!mounted.current || sessionRef.current !== session || planRun.current !== run) return;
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
            ? "No matching top-level folders."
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
            Showing {node.entries.length} of {node.total} folders. Add others by path.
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
        className="modal modal--framed sparse-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sparse-dialog-title"
        tabIndex={-1}
      >
        <DialogHead
          titleId="sparse-dialog-title"
          onClose={safeClose}
          locked={busy === "apply"}
        >
          Sparse checkout
        </DialogHead>

        <div className="modal__body sparse-dialog__body">
          <div className="sparse-dialog__subject">
            <span className="sparse-dialog__where">
              {repoName ? `${repoName} · ` : ""}
              <strong>{worktree.branch}</strong> · this worktree only
              <span className="sparse-dialog__path selectable">{worktree.path}</span>
            </span>
            {badge !== null && (
              <span className={`sparse-badge sparse-badge--${badge.tone}`}>
                {badge.label}
              </span>
            )}
          </div>
          {busy === "inspect" && status === null && (
            <div className="sparse-dialog__loading" role="status">
              Reading sparse checkout…
            </div>
          )}

          {status !== null && step === "configure" && (
            <>
              {status.cost.level === "large" && (
                <div className="sparse-callout sparse-callout--warn" role="note">
                  <strong>Large checkout</strong>
                  {costSummary ? ` (${costSummary})` : ""}. Fewer folders make
                  status and switching faster.
                </div>
              )}

              {status.mode === "non_cone" && (
                <div className="sparse-callout sparse-callout--warn" role="note">
                  <strong>Legacy non-cone rules.</strong> Selecting folders replaces them.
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

              {status.mode !== "full" && (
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
                      Selected folders
                    </div>
                    <div className="sparse-goal-card__detail">
                      Root files and the folders you pick
                    </div>
                  </div>
                </label>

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
                        Full checkout
                      </div>
                      <div className="sparse-goal-card__detail">
                        Every tracked folder
                      </div>
                    </div>
                  </label>
              </div>
              )}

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
                      placeholder="packages/core"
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
                      Selected folders ({canonical.cones.length})
                    </div>
                    {canonical.cones.length === 0 ? (
                      <div className="sparse-selected__empty">
                        Root files only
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
                      <span>Folders</span>
                      <input
                        type="search"
                        className="sparse-tree-box__filter"
                        value={filterText}
                        onChange={(e) => setFilterText(e.target.value)}
                        placeholder="Filter"
                        aria-label="Filter top-level folders"
                      />
                    </div>
                    <div className="sparse-tree" role="tree" aria-label="Repository folders">
                      {status.head === null ? (
                        <div className="sparse-tree__note">
                          No commits yet. Add folders by path.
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
                      Use Git’s sparse index
                      {!status.sparseIndexSupported ? " (needs a newer Git)" : ""}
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
                      ? `${plan.currentMode === "non_cone" ? "Legacy rules" : "Selected folders"} → Full checkout`
                      : plan.currentMode === "full"
                        ? "Full checkout → Selected folders"
                        : plan.currentMode === "non_cone"
                          ? "Legacy rules → Selected folders"
                          : "Update folders"}
                  </span>
                </div>
                {plan.targetMode === "cone" && (
                  <div className="sparse-review__row">
                    <span className="sparse-review__label">Folders</span>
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
                      ? "Off"
                      : plan.willUseSparseIndex
                        ? "On"
                        : "Off"}
                  </span>
                </div>
              </div>

              {plan.isNoOp && (
                <div className="sparse-callout sparse-callout--info">
                  Nothing to change.
                </div>
              )}

              {plan.blockers.map((blocker) => (
                <div
                  key={blocker.code}
                  className="sparse-callout sparse-callout--danger"
                  role="alert"
                >
                  {blocker.message}
                  {blocker.paths !== undefined && blocker.paths.length > 0 && (
                    <ul className="sparse-path-list selectable">
                      {blocker.paths.slice(0, 12).map((path) => (
                        <li key={path}>{path}</li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}

              {plan.warnings.filter((warning) => warning.code !== "legacy_non_cone_conversion").map((warning) => (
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
                    Replace this worktree’s legacy patterns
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
                    Delete ignored files in the removed folders
                  </span>
                </label>
              )}
            </div>
          )}

        </div>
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

        <div className="modal__actions">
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
                <BusyLabel
                  busy={busy === "apply"}
                  idle={
                    plan?.targetMode === "full" ? "Restore full checkout" : "Apply sparse checkout"
                  }
                  working="Applying…"
                />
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
