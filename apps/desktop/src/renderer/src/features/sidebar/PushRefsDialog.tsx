import { useId, useMemo, useRef, useState } from "react";
import type {
  PushRefPlan,
  PushRefResult,
  Repo,
  RepoRefs,
  Result
} from "@pwrgit/shared";
import { BusyLabel } from "../../lib/BusyLabel";
import { dispatch } from "../../lib/pwrgit";
import {
  BranchRefPicker,
  type BranchPickerOption
} from "../shell/BranchRefPicker";
import { CopyTarget } from "../shell/CopyTarget";
import { showErrorToast } from "../../lib/toast";
import { useFocusKept } from "../../lib/useFocusKept";
import { useModal } from "../../lib/useModal";
import { useMounted } from "../../lib/useMounted";
import { DialogHead } from "../../lib/DialogHead";
import { RemoteActivityCard } from "../remote/RemoteActivityCard";
import { liveActivityView } from "../remote/remote-activity";
import {
  useRepoRemoteActivity,
  useSecondsClock
} from "../../state/useRemoteActivity";

/**
 * The branch name a push should default to for `option` — the name relative to
 * its remote for a remote-tracking ref, the plain name for a local one. The
 * picker already carries both, so this no longer has to search a repo-wide
 * ref list that is now only a preview.
 */
function sourceBranchName(option: BranchPickerOption): string {
  return option.remoteBranch?.name ?? option.label;
}

function relationLabel(plan: PushRefPlan): string {
  switch (plan.relation) {
    case "create":
      return "Will create";
    case "equal":
      return "Up to date";
    case "fast_forward":
      return "Fast-forward";
    case "destination_ahead":
      return "Destination ahead";
    case "diverged":
      return "Diverged";
  }
}

function isSafe(plan: PushRefPlan): boolean {
  return (
    plan.relation === "create" ||
    plan.relation === "equal" ||
    plan.relation === "fast_forward"
  );
}

function shortHead(head: string | undefined): string {
  return head === undefined ? "new" : head.slice(0, 7);
}

export function PushRefsDialog({
  repo,
  refs,
  onCompleted,
  onClose
}: {
  repo: Repo;
  refs: RepoRefs;
  onCompleted: () => void;
  onClose: () => void;
}) {
  // Locals are already loaded and bounded, so the picker filters them in place;
  // only the remote side, which can run to thousands of refs, is paged.
  const locals = useMemo<BranchPickerOption[]>(
    () =>
      refs.branches.map((branch) => ({
        ref: branch.fullName,
        label: branch.name,
        kind: "local" as const,
        head: branch.head
      })),
    [refs.branches]
  );
  const [source, setSource] = useState<BranchPickerOption | null>(null);
  const sourceRef = source?.ref ?? "";
  const [destinationBranch, setDestinationBranch] = useState("");
  const [selectedRemotes, setSelectedRemotes] = useState<Set<string>>(new Set());
  const [plans, setPlans] = useState<PushRefPlan[] | null>(null);
  const [results, setResults] = useState<PushRefResult[] | null>(null);
  const [busy, setBusy] = useState<"plan" | "push" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The running half of this dialog, from the same registry the toolbar reads.
  //
  // Both commands behind these buttons are network commands — the review
  // fetches every destination remote before it can compare anything — and
  // until they were registered the only thing that said so was the button
  // caption below. An SSH agent that accepts the connection and then never
  // answers wedges them exactly as it wedges a fetch, and a caption cannot
  // carry elapsed, Git's own words, Logs, or a way to stop it.
  //
  // It is drawn here rather than left to the elsewhere-toast because this is a
  // modal: `.toast-host` sits under `.overlay-backdrop`, so that card would be
  // dimmed and unclickable behind the dialog that started the work.
  const activity = useRepoRemoteActivity(
    busy === null ? null : repo.id,
    busy === "push" ? "push" : "fetch"
  );
  const now = useSecondsClock(activity !== null);

  const mounted = useMounted();
  /** Only the newest review may land; a changed pick retires the one in flight. */
  const reviewRun = useRef(0);

  const resetReview = (): void => {
    reviewRun.current += 1;
    setBusy(null);
    setPlans(null);
    setResults(null);
    setError(null);
  };

  const review = async (): Promise<void> => {
    const run = ++reviewRun.current;
    setBusy("plan");
    setError(null);
    setResults(null);
    const result = await dispatch("remote:planPushRefs", {
      repoId: repo.id,
      sourceRef,
      destinations: Array.from(selectedRemotes).map((remote) => ({
        remote,
        branch: destinationBranch.trim()
      }))
    });
    if (run !== reviewRun.current) return;
    setBusy(null);
    if (result.ok) setPlans(result.value);
    else setError(result.error.message.split("\n")[0]);
  };

  /** Closing the dialog doesn't stop the push, so its failure goes to a toast. */
  const reportFailure = (result: Result<PushRefResult[]>): void => {
    const failed = result.ok ? result.value.filter((entry) => entry.outcome === "failed") : [];
    if (result.ok && failed.length === 0) return;
    const detail = result.ok
      ? failed.map((entry) => `${entry.destinationRemote}/${entry.destinationBranch}: ${entry.message ?? "failed"}`).join("\n")
      : result.error.message;
    showErrorToast({
      title: "Push failed",
      message: detail.split("\n")[0],
      detail,
      subject: { repoId: repo.id }
    });
  };

  const push = async (): Promise<void> => {
    if (plans === null || plans.some((plan) => !isSafe(plan))) return;
    const actionablePlans = plans.filter((plan) => plan.relation !== "equal");
    if (actionablePlans.length === 0) return;
    setBusy("push");
    setError(null);
    const result = await dispatch("remote:pushRefs", {
      repoId: repo.id,
      plans: actionablePlans
    });
    setBusy(null);
    if (!mounted.current) reportFailure(result);
    if (!result.ok) {
      setError(result.error.message.split("\n")[0]);
      return;
    }
    setResults(result.value);
    onCompleted();
  };

  const safe = plans !== null && plans.every(isSafe);
  const actionableCount =
    plans?.filter((plan) => plan.relation !== "equal").length ?? 0;
  const equalCount = plans?.filter((plan) => plan.relation === "equal").length ?? 0;

  const titleId = useId();
  const modalRef = useModal<HTMLDivElement>({ onClose });
  useFocusKept(modalRef, results !== null ? "done" : plans !== null ? "plan" : "pick");

  return (
    <div className="overlay-backdrop refs-push-backdrop" onClick={onClose}>
      <div
        ref={modalRef}
        aria-modal="true"
        tabIndex={-1}
        className="modal modal--framed refs-push"
        role="dialog"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
      >
        <DialogHead titleId={titleId} onClose={onClose}>
          Push {repo.name} branch to remotes
        </DialogHead>
        <div className="modal__body">
        {/* Hidden, not unmounted: Edit returns to the same picks. */}
        <div hidden={plans !== null}>
        <BranchRefPicker
          repoId={repo.id}
          label="Source"
          locals={locals}
          onChange={(option) => {
            setSource(option);
            setDestinationBranch(sourceBranchName(option));
            resetReview();
          }}
        />
        <label className="refs-field">
          <span>Destination branch</span>
          <input
            value={destinationBranch}
            onChange={(event) => {
              setDestinationBranch(event.target.value);
              resetReview();
            }}
            placeholder="branch name"
          />
        </label>

        <div className="refs-destinations">
          <div className="refs-field__label">Destination remotes</div>
          {refs.remotes.map((remote) => (
            <label className="refs-destination" key={remote.name}>
              <input
                type="checkbox"
                checked={selectedRemotes.has(remote.name)}
                onChange={(event) => {
                  setSelectedRemotes((previous) => {
                    const next = new Set(previous);
                    if (event.target.checked) next.add(remote.name);
                    else next.delete(remote.name);
                    return next;
                  });
                  resetReview();
                }}
              />
              <span className="refs-destination__name">{remote.name}</span>
              <span className="refs-destination__url">{remote.pushUrl}</span>
            </label>
          ))}
        </div>

        </div>

        {plans !== null && results === null && (
          <div className="refs-plan" aria-label="Push review">
            {plans[0] !== undefined && (
              <div className="refs-plan__notice">
                <span>Source</span>
                <CopyTarget
                  value={plans[0].sourceLabel}
                  label={`Copy source branch ${plans[0].sourceLabel}`}
                  hint={`${plans[0].sourceLabel}\nCopy source branch`}
                  className="refs-plan__copy copyable"
                >
                  {plans[0].sourceLabel}
                </CopyTarget>
                <code>{shortHead(plans[0].sourceHead)}</code>
              </div>
            )}
            {plans.map((plan) => (
              <div
                className={`refs-plan__row refs-plan__row--${plan.relation}`}
                key={`${plan.destinationRemote}/${plan.destinationBranch}`}
              >
                <div className="refs-plan__target">
                  <CopyTarget
                    value={plan.destinationBranch}
                    label={`Copy destination branch ${plan.destinationBranch}`}
                    hint={`${plan.destinationRemote}/${plan.destinationBranch}\nCopy branch name`}
                    className="refs-plan__copy copyable"
                  >
                    {plan.destinationRemote}/{plan.destinationBranch}
                  </CopyTarget>
                  <small>
                    {shortHead(plan.destinationHead)} → {shortHead(plan.sourceHead)}
                  </small>
                </div>
                <span>{relationLabel(plan)}</span>
              </div>
            ))}
            {safe && equalCount > 0 && (
              <div className="refs-plan__hint">
                {actionableCount === 0
                  ? "Every destination is up to date."
                  : `${equalCount} up-to-date destination${equalCount === 1 ? "" : "s"} will be skipped.`}
              </div>
            )}
            {!safe && (
              <div className="modal__error">
                Edit, then uncheck the destinations that can’t fast-forward.
              </div>
            )}
          </div>
        )}

        {results !== null && (
          <div className="refs-plan" role="status">
            {results.map((result) => (
              <div
                className={`refs-plan__row refs-plan__row--${result.outcome}`}
                key={`${result.destinationRemote}/${result.destinationBranch}`}
              >
                <span>
                  {result.destinationRemote}/{result.destinationBranch}
                </span>
                <span>{result.outcome.replaceAll("_", " ")}</span>
                {result.message !== undefined && <small>{result.message}</small>}
              </div>
            ))}
          </div>
        )}

        {activity !== null && (
          <div className="refs-push__activity">
            {/* Keyed to the operation: review-then-push is two operations
                through one dialog, and the card holds per-operation state. */}
            <RemoteActivityCard
              key={activity.id}
              view={liveActivityView(activity, now)}
            />
          </div>
        )}

        </div>
        {error !== null && <div className="modal__error" role="alert">{error}</div>}
        {results === null && (
        <div className="modal__actions">
          {/* Off while Git runs: the card above has the Cancel that stops it,
              and closing from the head leaves it running. */}
          <button className="modal__cancel" disabled={busy !== null} onClick={onClose}>
            Cancel
          </button>
          {results === null && plans === null && (
            <button
              className="modal__create"
              disabled={
                busy !== null ||
                sourceRef === "" ||
                destinationBranch.trim() === "" ||
                selectedRemotes.size === 0
              }
              onClick={() => void review()}
            >
              <BusyLabel busy={busy === "plan"} idle="Review push" working="Fetching and comparing…" />
            </button>
          )}
          {results === null && plans !== null && (
            <>
              <button className="modal__cancel" disabled={busy !== null} onClick={resetReview}>
                Edit
              </button>
              <button
                className="modal__create"
                disabled={busy !== null || !safe || actionableCount === 0}
                onClick={() => void push()}
              >
                <BusyLabel
                  busy={busy === "push"}
                  idle={
                    actionableCount === 0
                      ? "Nothing to push"
                      : `Push to ${actionableCount} remote${actionableCount === 1 ? "" : "s"}`
                  }
                  working="Pushing…"
                />
              </button>
            </>
          )}
        </div>
        )}
      </div>
    </div>
  );
}
