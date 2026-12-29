import { useId, useRef, useState } from "react";
import type {
  RemoteSummary,
  RemoteTagAction,
  RemoteTagPlan,
  RemoteTagResult,
  Repo,
  TagSummary
} from "@pwrgit/shared";
import { BusyLabel } from "../../lib/BusyLabel";
import { dispatch } from "../../lib/pwrgit";
import {
  showErrorToast,
  showInfoToast,
  type ToastSubject
} from "../../lib/toast";
import { CopyTarget } from "../shell/CopyTarget";
import { useFocusKept } from "../../lib/useFocusKept";
import { useModal } from "../../lib/useModal";
import { DialogHead } from "../../lib/DialogHead";

const shortObject = (value: string | undefined): string =>
  value === undefined ? "absent" : value.slice(0, 12);

/** The plan status as a phrase, not the enum the protocol happens to use. */
const statusLabel = (plan: RemoteTagPlan): string => {
  switch (plan.status) {
    case "create":
      return "new on remote";
    case "equal":
      return "already there";
    case "delete":
      return "removing";
  }
};

export function TagRemoteDialog({
  repo,
  tag,
  remotes,
  onCompleted,
  onClose
}: {
  repo: Repo;
  tag: TagSummary;
  remotes: RemoteSummary[];
  onCompleted: (result: RemoteTagResult) => void;
  onClose: () => void;
}) {
  const [remote, setRemote] = useState(remotes[0]?.name ?? "");
  const [action, setAction] = useState<RemoteTagAction>("push");
  const [plan, setPlan] = useState<RemoteTagPlan | null>(null);
  const [result, setResult] = useState<RemoteTagResult | null>(null);
  const [busy, setBusy] = useState<"review" | "apply" | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** Only the newest review may land; a changed pick retires the one in flight. */
  const reviewRun = useRef(0);

  const edit = (): void => {
    reviewRun.current += 1;
    setBusy(null);
    setPlan(null);
    setResult(null);
    setError(null);
  };

  const review = async (): Promise<void> => {
    if (remote === "" || busy !== null) return;
    const run = ++reviewRun.current;
    setBusy("review");
    setError(null);
    const reviewed = await dispatch("tag:planRemote", {
      repoId: repo.id,
      name: tag.name,
      remote,
      action
    });
    if (run !== reviewRun.current) return;
    setBusy(null);
    if (!reviewed.ok) {
      setError(reviewed.error.message.split("\n")[0]);
      return;
    }
    setPlan(reviewed.value);
  };

  /** The toast's chips: this repo, and the remote the tag went to. */
  const remoteSubject = (name: string): ToastSubject => {
    const url = remotes.find((candidate) => candidate.name === name)?.fetchUrl;
    return {
      repoId: repo.id,
      remote: { name, ...(url === undefined ? {} : { url }) }
    };
  };

  const apply = async (): Promise<void> => {
    if (plan === null || plan.status === "equal" || busy !== null) return;
    setBusy("apply");
    setError(null);
    const applied = await dispatch("tag:applyRemote", {
      repoId: repo.id,
      plan
    });
    setBusy(null);
    if (!applied.ok) {
      const summary = applied.error.message.split("\n")[0];
      setError(summary);
      showErrorToast({
        title: "Remote tag action failed",
        message: summary,
        detail: applied.error.message,
        subject: remoteSubject(plan.remote)
      });
      return;
    }
    setResult(applied.value);
    showInfoToast({
      title: applied.value.outcome === "deleted" ? "Remote tag deleted" : "Tag pushed",
      message: `${applied.value.remote}/${applied.value.tagName}`,
      subject: remoteSubject(applied.value.remote)
    });
    onCompleted(applied.value);
  };

  const actionable = plan !== null && plan.status !== "equal";
  const titleId = useId();
  const modalRef = useModal<HTMLDivElement>({ onClose });
  useFocusKept(modalRef, result !== null ? "done" : plan !== null ? "plan" : "pick");

  return (
    <div className="overlay-backdrop refs-push-backdrop" onClick={onClose}>
      <div
        ref={modalRef}
        aria-modal="true"
        tabIndex={-1}
        className="modal modal--framed refs-tag-dialog refs-tag-remote"
        role="dialog"
        aria-labelledby={titleId}
        onClick={(event) => event.stopPropagation()}
      >
        <DialogHead titleId={titleId} onClose={onClose}>
          Push or delete {tag.name}
        </DialogHead>
        <div className="modal__body">
        {plan === null && result === null && (
          <>
            <label className="refs-field">
              <span>Action</span>
              <select
                aria-label="Remote tag action"
                value={action}
                onChange={(event) => {
                  setAction(event.target.value === "delete" ? "delete" : "push");
                  edit();
                }}
              >
                <option value="push">Push local tag</option>
                <option value="delete">Delete remote tag</option>
              </select>
            </label>
            <label className="refs-field">
              <span>Remote</span>
              <select
                aria-label="Remote"
                value={remote}
                onChange={(event) => {
                  setRemote(event.target.value);
                  edit();
                }}
              >
                {remotes.map((candidate) => (
                  <option value={candidate.name} key={candidate.name}>
                    {candidate.name}
                  </option>
                ))}
              </select>
            </label>
          </>
        )}

        {plan !== null && result === null && (
          <div className="refs-plan" aria-label="Remote tag review">
            <div className="refs-plan__notice">
              <span>{plan.action === "delete" ? "Delete" : "Push"}</span>
              <CopyTarget
                value={`${plan.remote}/${plan.tagName}`}
                label={`Copy remote tag ${plan.remote}/${plan.tagName}`}
                hint={`${plan.fullName}\nCopy remote tag`}
                className="refs-plan__copy copyable"
              >
                {plan.remote}/{plan.tagName}
              </CopyTarget>
              <code>{statusLabel(plan)}</code>
              <small>
                Local object {shortObject(plan.localObjectId)} · remote object{" "}
                {shortObject(plan.remoteObjectId)} · target{" "}
                {shortObject(plan.localTargetId ?? plan.remoteTargetId)}
              </small>
              {/* No hover card: `.refs-plan__notice small` wraps rather than
                  ellipsising, so the endpoint is already on screen in full and
                  a tooltip would only repeat the line under the pointer. */}
              <small>Push endpoint {plan.pushUrl}</small>
            </div>
          </div>
        )}

        {result !== null && (
          <div className="refs-plan" role="status">
            <div className={`refs-plan__row refs-plan__row--${result.outcome}`}>
              <span>
                {result.remote}/{result.tagName}
              </span>
              <span>{result.outcome.replaceAll("_", " ")}</span>
            </div>
          </div>
        )}

        </div>
        {error !== null && <div className="modal__error" role="alert">{error}</div>}
        {result === null && (
        <div className="modal__actions">
          <button className="modal__cancel" onClick={onClose}>
            Cancel
          </button>
          {plan === null && result === null && (
            <button
              className="modal__create"
              disabled={remote === "" || busy !== null}
              onClick={() => void review()}
            >
              <BusyLabel busy={busy === "review"} idle="Review" working="Reading remote…" />
            </button>
          )}
          {plan !== null && result === null && (
            <>
              <button className="modal__cancel" disabled={busy !== null} onClick={edit}>
                Edit
              </button>
              <button
                className={`modal__create${plan.action === "delete" ? " modal__create--danger" : ""}`}
                disabled={!actionable || busy !== null}
                onClick={() => void apply()}
              >
                <BusyLabel
                  busy={busy === "apply"}
                  idle={
                    plan.status === "equal"
                      ? "Already pushed"
                      : plan.action === "delete"
                        ? "Delete remote tag"
                        : "Push tag"
                  }
                  working={plan.action === "delete" ? "Deleting…" : "Pushing…"}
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
