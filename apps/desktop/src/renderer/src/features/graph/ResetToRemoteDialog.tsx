import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ForkPushBack,
  RemoteActivityKind,
  RemoteResetMode,
  RemoteResetPreview,
  RemoteResetSnapshot,
  ResetTargets,
  ResetTargetSuggestion,
  SshRemoteRecovery,
  Worktree
} from "@pwrgit/shared";
import { dispatch } from "../../lib/pwrgit";
import { relativeAge } from "../../lib/relativeAge";
import { showErrorToast, showInfoToast } from "../../lib/toast";
import {
  BranchRefPicker,
  type BranchPickerOption
} from "../shell/BranchRefPicker";
import { CommitAlignment, commitCountLabel } from "./CommitAlignment";
import { useModal } from "../../lib/useModal";
import { BusyLabel } from "../../lib/BusyLabel";
import { DialogHead } from "../../lib/DialogHead";
import { SshRemoteRecoveryDialog } from "./SshRemoteRecoveryDialog";
import {
  fetchCoverage,
  forkPushPlan,
  pushForces,
  pushNote,
  rankedTarget,
  remoteRefLabel,
  resetImpact,
  targetNote
} from "./reset-impact";

/* The dialog no longer blocks on a repo-wide ref load — the picker pages its
   own results — so the only load it waits on is the ranked-target lookup, and
   even that only gates the cards, not the list. */
type Busy = "targets" | "fetch" | "review" | "reset" | "push" | null;

/**
 * Everything the reset needs to know about the checkout it acts on. Narrower
 * than `Worktree` so the lineage graph — which holds ids and a branch name,
 * not the row — can open this from a branch-tip chip.
 */
export type ResetWorktree = Pick<Worktree, "id" | "repoId" | "branch">;

/** The target the reset will act on, from a ranked card or from the list. */
type ResetChoice = {
  /** Fully qualified fetched ref, e.g. `refs/remotes/origin/main`. */
  ref: string;
  label: string;
  head?: string;
  lastCommitAt?: string;
  /** Commits on the checkout this tip lacks; absent for list picks. */
  ahead?: number;
  behind?: number;
};

function firstLine(message: string): string {
  return message.split("\n")[0] ?? message;
}

function asSentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

function shortHead(head: string): string {
  return head.slice(0, 12);
}

function choiceOf(target: ResetTargetSuggestion): ResetChoice {
  return {
    ref: target.ref,
    label: target.label,
    head: target.head,
    ...(target.lastCommitAt === undefined
      ? {}
      : { lastCommitAt: target.lastCommitAt }),
    ahead: target.ahead,
    behind: target.behind
  };
}

export function resetInspectionRequest(worktreeId: string, remoteRef: string) {
  return { worktreeId, remoteRef };
}

export function resetExecutionRequest(
  worktreeId: string,
  mode: RemoteResetMode,
  snapshot: RemoteResetSnapshot
) {
  return { worktreeId, mode, ...snapshot };
}

/**
 * One ranked target, rendered as a radio card above the full branch list.
 *
 * A target identical to the checkout draws as one quiet line: it is still a
 * valid choice, but resetting to it changes nothing, and a full card with its
 * arrows reading ↑0 ↓0 looked like the answer.
 */
function TargetCard({
  choice,
  tag,
  repo,
  note,
  identicalTo,
  selected,
  disabled,
  onSelect
}: {
  choice: ResetChoice;
  tag: string;
  /** The forge repository the ref belongs to, e.g. a fork's parent. */
  repo?: string | undefined;
  note?: string;
  /** The checked-out branch, when this target is identical to it. */
  identicalTo?: string | undefined;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  if (identicalTo !== undefined) {
    return (
      <label
        className={`reset-target is-identical${selected ? " is-selected" : ""}`}
      >
        <input
          type="radio"
          name="reset-target"
          checked={selected}
          disabled={disabled}
          onChange={onSelect}
        />
        <span className="reset-target__body">
          <span className="reset-target__head">
            <span className="reset-target__name">{choice.label}</span>
            <span className="reset-target__inline">
              {choice.head === undefined ? "" : `${shortHead(choice.head)} · `}
              same as {identicalTo}
            </span>
            <span className="reset-target__tag reset-target__tag--quiet">
              {tag}
            </span>
          </span>
        </span>
      </label>
    );
  }

  const meta = [
    choice.head === undefined ? null : shortHead(choice.head),
    choice.lastCommitAt === undefined
      ? null
      : relativeAge(choice.lastCommitAt)
  ].filter((part): part is string => part !== null);

  return (
    <label className={`reset-target${selected ? " is-selected" : ""}`}>
      <input
        type="radio"
        name="reset-target"
        checked={selected}
        disabled={disabled}
        onChange={onSelect}
      />
      <span className="reset-target__body">
        <span className="reset-target__head">
          <span className="reset-target__name">{choice.label}</span>
          {repo !== undefined && (
            <span className="reset-target__repo">{repo}</span>
          )}
          <span className="reset-target__tag">{tag}</span>
        </span>
        <span className="reset-target__meta">
          {meta.join(" · ")}
          {choice.ahead !== undefined && choice.behind !== undefined && (
            <>
              {meta.length > 0 && " · "}
              <span className="reset-target__ahead">↑{choice.ahead}</span>{" "}
              <span className="reset-target__behind">↓{choice.behind}</span>
            </>
          )}
        </span>
        {note !== undefined && (
          <span className="reset-target__note">{note}</span>
        )}
      </span>
    </label>
  );
}

/** "Review soft reset + push" on the first step, "Hard reset branch" on the last. */
function actionLabel(
  mode: RemoteResetMode,
  push: ForkPushBack | null,
  step: "review" | "confirm"
): string {
  const tail =
    push === null
      ? step === "review"
        ? ""
        : " branch"
      : pushForces(push)
        ? " + force-push"
        : " + push";
  return step === "review"
    ? `Review ${mode} reset${tail}`
    : `${mode === "hard" ? "Hard" : "Soft"} reset${tail}`;
}

/** The push as Git is asked to run it, for the review step to show verbatim. */
function pushCommand(push: ForkPushBack, head: string): string {
  const destination = `refs/heads/${push.branch}`;
  return `git push --force-with-lease=${destination}:${push.head} ${push.remote} ${head}:${destination}`;
}

export function ResetToRemoteDialog({
  worktree,
  preselectRef,
  onClose,
  onComplete
}: {
  worktree: ResetWorktree;
  /**
   * A fully qualified ref the caller already named — the branch chip menu
   * opens on the chip the user right-clicked, so the picker never has to be
   * touched at all.
   */
  preselectRef?: string;
  onClose: () => void;
  onComplete: (mode: RemoteResetMode, branch: string) => void;
}) {
  const [targets, setTargets] = useState<ResetTargets | null>(null);
  const [selected, setSelected] = useState<ResetChoice | null>(
    preselectRef === undefined
      ? null
      : { ref: preselectRef, label: remoteRefLabel(preselectRef) }
  );
  const [browsing, setBrowsing] = useState(false);
  const [mode, setMode] = useState<RemoteResetMode>("soft");
  /**
   * The user's answer to "also update the fork", or null for the default: on
   * for a fast-forward, which loses nothing, and off for a forced push, which
   * removes commits from the remote. Cleared whenever the target or the
   * fetched tips change, so a yes given to a fast-forward never carries over
   * into a force.
   */
  const [pushChoice, setPushChoice] = useState<boolean | null>(null);
  const [preview, setPreview] = useState<RemoteResetPreview | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState<Busy>("targets");
  const [error, setError] = useState<string | null>(null);
  const [sshRecovery, setSshRecovery] = useState<{
    operation: RemoteActivityKind;
    recovery: SshRemoteRecovery;
    closeAfter: boolean;
  } | null>(null);
  const activeRef = useRef(true);

  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);

  const loadTargets = useCallback(async (): Promise<void> => {
    const result = await dispatch("remote:resetTargets", {
      worktreeId: worktree.id
    });
    if (!activeRef.current) return;
    setBusy(null);
    setPushChoice(null);
    if (!result.ok) {
      // A branch with no upstream, or a repo with no remote HEAD, is ordinary
      // — the list below still works, so this never blocks the dialog.
      setTargets(null);
      setBrowsing(true);
      return;
    }
    setTargets(result.value);
    setSelected((current) => {
      if (current !== null) return current;
      const ranked = rankedTarget(result.value);
      if (ranked === null) {
        setBrowsing(true);
        return null;
      }
      return choiceOf(ranked);
    });
  }, [worktree.id]);

  useEffect(() => {
    void loadTargets();
  }, [loadTargets]);

  const changeMode = (next: RemoteResetMode): void => {
    setMode(next);
    setPreview(null);
    setAcknowledged(false);
    setError(null);
  };

  const choose = (next: ResetChoice, fromList: boolean): void => {
    setSelected(next);
    setBrowsing(fromList);
    setPushChoice(null);
    setPreview(null);
    setAcknowledged(false);
    setError(null);
  };

  /**
   * Hand the choice to the list. Clearing the selection is the point: leaving
   * a ranked card selected underneath left two radios in one group rendering
   * `checked`, React re-synced the group back to the card, and the reset ran
   * against the upstream while the picker sat open reading as the target.
   */
  const browse = (): void => {
    setSelected(null);
    setBrowsing(true);
    setPushChoice(null);
    setPreview(null);
    setAcknowledged(false);
    setError(null);
  };

  const coverage = fetchCoverage(targets);

  const inspectSshForRemotes = async (
    operation: RemoteActivityKind,
    remotes: readonly (string | undefined)[]
  ): Promise<SshRemoteRecovery | null> => {
    const named = remotes.filter((r): r is string => r !== undefined);
    const inspected = await dispatch("remote:inspectSshRecovery", {
      worktreeId: worktree.id,
      operation,
      ...(named.length === 1
        ? { remote: named[0]! }
        : named.length > 1
          ? { remotes: named }
          : {})
    });
    if (!activeRef.current) return null;
    return inspected.ok ? inspected.value : null;
  };

  const fetchNow = async (): Promise<void> => {
    setBusy("fetch");
    setError(null);
    const result = await dispatch("remote:fetch", {
      origin: "reset-to-remote",
      worktreeId: worktree.id,
      ...(coverage.remotes === undefined ? {} : { remotes: coverage.remotes })
    });
    if (!activeRef.current) return;
    if (!result.ok) {
      if (
        result.error.kind === "remote" &&
        result.error.code === "authentication_required"
      ) {
        const recovery = await inspectSshForRemotes(
          "fetch",
          coverage.remotes === undefined ? [undefined] : coverage.remotes
        );
        if (!activeRef.current) return;
        if (recovery !== null) {
          setBusy(null);
          setSshRecovery({ operation: "fetch", recovery, closeAfter: false });
          return;
        }
      }
      setBusy(null);
      const message = firstLine(result.error.message);
      setError(message);
      return;
    }
    // The tips the cards quote just moved; re-read them rather than leaving
    // stale counts beside a freshly fetched ref.
    setPreview(null);
    setAcknowledged(false);
    setBusy("targets");
    await loadTargets();
  };

  const fork = targets?.forkSource ?? null;
  const pushPlan = forkPushPlan(fork, selected?.ref);
  const forcePush = pushPlan !== null && pushForces(pushPlan);
  const pushing =
    pushPlan !== null && (pushChoice ?? !pushForces(pushPlan));
  const push = pushing ? pushPlan : null;

  const inspect = async (): Promise<void> => {
    if (selected === null) return;
    setBusy("review");
    setError(null);
    const result = await dispatch(
      "remote:inspectReset",
      resetInspectionRequest(worktree.id, selected.ref)
    );
    if (!activeRef.current) return;
    setBusy(null);
    if (!result.ok) {
      const message = firstLine(result.error.message);
      setError(message);
      showErrorToast({
        title: "Review reset failed",
        message,
        detail: result.error.message,
        subject: { worktreeId: worktree.id }
      });
      return;
    }
    setAcknowledged(false);
    setPreview(result.value);
  };

  const reset = async (): Promise<void> => {
    if (preview === null || selected === null) return;
    setBusy("reset");
    setError(null);
    const result = await dispatch(
      "remote:resetToRemote",
      resetExecutionRequest(worktree.id, mode, preview.snapshot)
    );
    if (!activeRef.current) return;
    const done = `${mode === "hard" ? "Hard" : "Soft"} reset complete`;
    if (!result.ok) {
      setBusy(null);
      const message = firstLine(result.error.message);
      setError(message);
      setPreview(null);
      showErrorToast({
        title: `${mode === "hard" ? "Hard" : "Soft"} reset failed`,
        message,
        detail: result.error.message,
        subject: { worktreeId: worktree.id }
      });
      return;
    }
    const moved = `${preview.snapshot.branch} now points to ${selected.label} at ${shortHead(preview.snapshot.remoteHead)}`;
    if (push === null) {
      showInfoToast({
        title: done,
        message: `${moved}.`,
        subject: { worktreeId: worktree.id }
      });
    } else {
      // Only after the reset has landed, and it pushes the object that was
      // reviewed. A failure here is reported as what it is — the reset stands
      // — never as though the whole operation failed.
      setBusy("push");
      const tracked = `${push.remote}/${push.branch}`;
      const subject = { worktreeId: worktree.id, remote: { name: push.remote } };
      const pushed = await dispatch("remote:pushBranchWithLease", {
        worktreeId: worktree.id,
        remote: push.remote,
        branch: push.branch,
        head: preview.snapshot.remoteHead,
        expectedHead: push.head
      });
      if (pushed.ok) {
        showInfoToast({
          title: done,
          message: `${moved}, and ${tracked} was pushed to match.`,
          subject
        });
      } else {
        if (
          activeRef.current &&
          pushed.error.kind === "remote" &&
          pushed.error.code === "authentication_required"
        ) {
          const recovery = await inspectSshForRemotes("push", [push.remote]);
          if (!activeRef.current) return;
          if (recovery !== null) {
            showInfoToast({
              title: `${done}, push needs SSH`,
              message: `${moved}. ${tracked} was not pushed yet.`,
              subject
            });
            setBusy(null);
            onComplete(mode, selected.label);
            setSshRecovery({ operation: "push", recovery, closeAfter: true });
            return;
          }
        }
        const reason = asSentence(firstLine(pushed.error.message));
        showErrorToast({
          title: `${done}, push ${
            pushed.error.code === "push_lease_stale" ? "refused" : "failed"
          }`,
          message: `${moved}.${reason === "" ? "" : ` ${reason}`} ${tracked} is unchanged.`,
          detail: pushed.error.detail ?? pushed.error.message,
          subject
        });
      }
    }
    if (!activeRef.current) return;
    setBusy(null);
    onComplete(mode, selected.label);
    onClose();
  };

  const canClose = busy === null && sshRecovery === null;
  // The frame stays; the step inside it starts from the top.
  const bodyRef = useRef<HTMLDivElement>(null);
  const reviewing = preview !== null;
  useEffect(() => {
    if (bodyRef.current !== null) bodyRef.current.scrollTop = 0;
  }, [reviewing]);
  const targetLabel = selected?.label ?? "remote branch";
  const impact = preview === null ? null : resetImpact(preview, mode);
  const upstreamRef = targets?.upstream?.ref;
  const defaultRef = targets?.defaultBranch?.ref;
  const forkRef = fork?.ref;
  // With a card to fall back on, the picker must not seed itself — its first
  // row is whatever committed most recently, which is the wrong default for
  // the one action that discards history, and is what this dialog set out to
  // stop doing. With no card at all, that row is the only default there is.
  const hasRankedTarget =
    upstreamRef !== undefined ||
    defaultRef !== undefined ||
    forkRef !== undefined;
  const listSelected =
    selected !== null &&
    selected.ref !== upstreamRef &&
    selected.ref !== defaultRef &&
    selected.ref !== forkRef;
  // A soft reset keeps a leaving commit's changes locally; a forced push still
  // deletes the commits from the remote. So the push asks on its own account.
  const needsAcknowledgement =
    impact !== null && (impact.needsAcknowledgement || (push !== null && forcePush));
  const danger = mode === "hard" || (push !== null && forcePush);

  const identicalTo = (target: ResetTargetSuggestion): string | undefined =>
    target.ahead === 0 && target.behind === 0 ? worktree.branch : undefined;

  // Escape unwinds one step at a time: it leaves the review screen first and
  // only closes the dialog from the top, and is refused entirely while a reset
  // is running. Preserved from the hand-rolled handler this replaced.
  const modalRef = useModal<HTMLDivElement>({
    onClose: () => {
      if (busy !== null || sshRecovery !== null) return;
      if (preview !== null) setPreview(null);
      else onClose();
    }
  });

  if (sshRecovery !== null) {
    const finish = (): void => {
      const shouldClose = sshRecovery.closeAfter;
      setSshRecovery(null);
      if (shouldClose) onClose();
    };
    return (
      <SshRemoteRecoveryDialog
        worktreeId={worktree.id}
        operation={sshRecovery.operation}
        recovery={sshRecovery.recovery}
        onClose={finish}
        onChanged={finish}
      />
    );
  }

  return (
    <div
      className="overlay-backdrop reset-remote-backdrop"
      onClick={() => canClose && onClose()}
    >
      <div
        ref={modalRef}
        tabIndex={-1}
        className="modal modal--framed reset-remote"
        role="dialog"
        aria-modal="true"
        aria-labelledby="reset-remote-title"
        onClick={(event) => event.stopPropagation()}
      >
        <DialogHead
          titleId="reset-remote-title"
          onClose={onClose}
          locked={!canClose}
          escape={preview === null}
        >
          Reset {worktree.branch}
          {preview === null ? "" : ` to ${targetLabel}`}
        </DialogHead>

        <div className="modal__body" ref={bodyRef}>
        {busy === "targets" && targets === null ? (
          <p className="reset-remote__intro" role="status">
            Reading fetched branches…
          </p>
        ) : preview === null || impact === null ? (
          <>
            <fieldset className="reset-remote__targets">
              <legend>Target</legend>
              {fork !== null && (
                <TargetCard
                  choice={choiceOf(fork)}
                  // "Upstream remote" when only the remote's name said so: a
                  // fork relationship is the forge's to confirm, not ours.
                  tag={fork.parent === undefined ? "Upstream remote" : "Fork source"}
                  repo={fork.parent}
                  note={targetNote(fork.ahead, fork.behind)}
                  identicalTo={identicalTo(fork)}
                  selected={selected?.ref === fork.ref}
                  disabled={busy !== null}
                  onSelect={() => choose(choiceOf(fork), false)}
                />
              )}
              {targets?.upstream != null && (
                <TargetCard
                  choice={choiceOf(targets.upstream)}
                  // Git's sense of "upstream". Named for what it does, because
                  // on a fork a remote called `upstream` is a different thing.
                  tag="Tracking"
                  note={targetNote(
                    targets.upstream.ahead,
                    targets.upstream.behind
                  )}
                  identicalTo={identicalTo(targets.upstream)}
                  selected={selected?.ref === targets.upstream.ref}
                  disabled={busy !== null}
                  onSelect={() =>
                    targets.upstream != null &&
                    choose(choiceOf(targets.upstream), false)
                  }
                />
              )}
              {targets?.defaultBranch != null && (
                <TargetCard
                  choice={choiceOf(targets.defaultBranch)}
                  tag="Default branch"
                  note={targetNote(
                    targets.defaultBranch.ahead,
                    targets.defaultBranch.behind
                  )}
                  selected={selected?.ref === targets.defaultBranch.ref}
                  disabled={busy !== null}
                  onSelect={() =>
                    targets.defaultBranch != null &&
                    choose(choiceOf(targets.defaultBranch), false)
                  }
                />
              )}
              <label
                className={`reset-target${listSelected || browsing ? " is-selected" : ""}`}
              >
                <input
                  type="radio"
                  name="reset-target"
                  checked={listSelected || browsing}
                  disabled={busy !== null}
                  onChange={() => browse()}
                />
                <span className="reset-target__body">
                  <span className="reset-target__head">
                    <span className="reset-target__name">
                      {listSelected && selected !== null
                        ? selected.label
                        : "Another fetched branch…"}
                    </span>
                    {targets !== null && (
                      <span className="reset-target__tag reset-target__tag--quiet">
                        {targets.branchCount} fetched
                      </span>
                    )}
                  </span>
                </span>
              </label>
            </fieldset>

            {/* Outside the radio's <label> on purpose: a filter box nested in a
                label re-toggles the radio on every click into the field. */}
            {(browsing || listSelected) && (
              <div className="reset-remote__browse">
                <BranchRefPicker
                  repoId={worktree.repoId}
                  label="Remote branch"
                  stacked
                  autoFocus={browsing}
                  autoSelectFirst={selected === null && !hasRankedTarget}
                  disabled={busy !== null}
                  onChange={(option: BranchPickerOption) =>
                    choose(
                      {
                        ref: option.ref,
                        label: option.label,
                        head: option.head,
                        ...(option.remoteBranch?.lastCommitAt === undefined
                          ? {}
                          : { lastCommitAt: option.remoteBranch.lastCommitAt })
                      },
                      true
                    )
                  }
                />
              </div>
            )}

            <div
              className={`reset-remote__fetched${coverage.stale ? " is-stale" : ""}`}
            >
              <span>{coverage.text}</span>
              <button
                type="button"
                className="reset-remote__fetch"
                disabled={busy !== null}
                onClick={() => void fetchNow()}
              >
                <BusyLabel busy={busy === "fetch"} idle={coverage.fetchLabel} working="Fetching…" />
              </button>
            </div>

            {pushPlan !== null && fork !== null && (
              <fieldset className="reset-remote__follow">
                <legend>
                  {fork.parent === undefined ? "After the reset" : "Your fork"}
                </legend>
                <label
                  className={`reset-remote__push${forcePush ? " is-force" : ""}${
                    pushing ? " is-selected" : ""
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={pushing}
                    disabled={busy !== null}
                    onChange={(event) => {
                      setPushChoice(event.target.checked);
                      setPreview(null);
                      setAcknowledged(false);
                    }}
                  />
                  <span className="reset-target__body">
                    <span className="reset-target__head">
                      <span className="reset-remote__push-title">
                        {forcePush ? "Force-push " : "Update "}
                        <code>
                          {pushPlan.remote}/{pushPlan.branch}
                        </code>{" "}
                        to match
                      </span>
                    </span>
                    <span className="reset-target__note">
                      {pushNote(pushPlan, fork)}
                    </span>
                  </span>
                </label>
              </fieldset>
            )}

            <fieldset className="reset-remote__modes">
              <legend>Reset mode</legend>
              <label className={mode === "soft" ? "is-selected" : ""}>
                <input
                  type="radio"
                  name="reset-mode"
                  value="soft"
                  checked={mode === "soft"}
                  onChange={() => changeMode("soft")}
                />
                <span>
                  <strong>Soft</strong>
                  <small>
                    Moves the branch. Your files and staged changes stay.
                  </small>
                </span>
              </label>
              <label
                className={`reset-remote__mode--hard${
                  mode === "hard" ? " is-selected" : ""
                }`}
              >
                <input
                  type="radio"
                  name="reset-mode"
                  value="hard"
                  checked={mode === "hard"}
                  onChange={() => changeMode("hard")}
                />
                <span>
                  <strong>Hard</strong>
                  <small>
                    Moves the branch and overwrites tracked files, losing uncommitted
                    changes. Untracked files stay unless one is in the way.
                  </small>
                </span>
              </label>
            </fieldset>
          </>
        ) : (
          <>
            <dl className="reset-remote__review">
              <div>
                <dt>From</dt>
                <dd>{preview.snapshot.branch}</dd>
                <dd className="reset-remote__sha">{preview.snapshot.head}</dd>
              </div>
              <div>
                <dt>To</dt>
                <dd>{targetLabel}</dd>
                <dd className="reset-remote__sha">
                  {preview.snapshot.remoteHead}
                </dd>
              </div>
            </dl>

            <div className="reset-ledger">
              <div
                className={`reset-ledger__cell${
                  impact.stranded > 0 ? " is-hot" : ""
                }`}
              >
                <strong>{impact.stranded}</strong>
                <span>
                  {impact.stranded === 1 ? "commit" : "commits"} only on this branch
                </span>
              </div>
              {impact.rewritten > 0 && (
                <div className="reset-ledger__cell">
                  <strong>{impact.rewritten}</strong>
                  <span>on the target under new hashes</span>
                </div>
              )}
              <div className="reset-ledger__cell">
                <strong>{impact.arriving}</strong>
                <span>
                  {impact.arriving === 1 ? "commit arrives" : "commits arrive"}
                </span>
              </div>
              {mode === "hard" && (
                <div
                  className={`reset-ledger__cell${
                    impact.discarding > 0 ? " is-hot" : ""
                  }`}
                >
                  <strong>{impact.discarding}</strong>
                  <span>
                    uncommitted {impact.discarding === 1 ? "change" : "changes"} lost
                  </span>
                </div>
              )}
            </div>

            {impact.leaving > 0 && (
              <CommitAlignment
                rows={preview.alignedCommits}
                localHeading="Leaving this branch"
                otherHeading={`Arriving from ${targetLabel}`}
                localCount={impact.leaving}
                otherCount={impact.arriving}
                ariaLabel="Commits leaving the branch, aligned against the target"
                otherAbsentLabel="Not on the target"
                otherOnlyLabel="Only on the target branch"
              />
            )}

            {push !== null && (
              <div
                className={`reset-remote__then${forcePush ? " is-force" : ""}`}
              >
                <div className="reset-remote__then-head">
                  <span>
                    Then {forcePush ? "force-push" : "push"} to{" "}
                    {fork?.parent === undefined ? push.remote : "your fork"}
                  </span>
                </div>
                <div className="reset-remote__then-refs">
                  <code>{preview.snapshot.branch}</code>
                  <span aria-hidden="true">→</span>
                  <code>
                    {push.remote}/{push.branch}
                  </code>
                </div>
                <p>
                  {forcePush
                    ? `Removes ${commitCountLabel(push.overwrites)} from ${push.remote}/${push.branch}, if it is still at ${shortHead(push.head)}.`
                    : `Runs if ${push.remote}/${push.branch} is still at ${shortHead(push.head)}.`}
                </p>
                <code className="reset-remote__cmd">
                  {pushCommand(push, preview.snapshot.remoteHead)}
                </code>
              </div>
            )}

            {/* A hard reset that strands work says so in the box to tick. */}
            {(mode === "soft" || !impact.needsAcknowledgement) && (
              <div
                className={`reset-remote__final-warning${
                  mode === "hard" ? " is-hard" : ""
                }`}
              >
                {mode === "hard"
                  ? "Hard reset: tracked files will match the target."
                  : impact.leaving === 0
                    ? "Soft reset: your files and staged changes stay."
                    : `Soft reset: changes from the ${commitCountLabel(impact.leaving)} leaving the branch stay in your working tree.`}
              </div>
            )}

            {needsAcknowledgement && (
              <label className="reset-remote__ack">
                <input
                  type="checkbox"
                  checked={acknowledged}
                  disabled={busy !== null}
                  onChange={(event) => setAcknowledged(event.target.checked)}
                />
                <span>
                  I understand{" "}
                  {[
                    ...(impact.needsAcknowledgement
                      ? [
                          `${commitCountLabel(impact.stranded)} will leave ${preview.snapshot.branch} and ${
                            impact.discarding === 0
                              ? "survive only in the reflog"
                              : `${impact.discarding} uncommitted ${impact.discarding === 1 ? "change" : "changes"} will be lost`
                          }`
                        ]
                      : []),
                    ...(push !== null && forcePush
                      ? [
                          `${commitCountLabel(push.overwrites)} will be removed from ${push.remote}/${push.branch}`
                        ]
                      : [])
                  ].join(", and ")}
                  .
                </span>
              </label>
            )}
          </>
        )}

        </div>
        {error !== null && <div className="modal__error" role="alert">{error}</div>}
        <div className="modal__actions">
          {preview !== null && (
            <button
              className="modal__cancel"
              disabled={busy !== null}
              onClick={() => setPreview(null)}
            >
              Back
            </button>
          )}
          <button className="modal__cancel" disabled={!canClose} onClick={onClose}>
            Cancel
          </button>
          {preview === null ? (
            <button
              className={`modal__create${danger ? " modal__create--danger" : ""}`}
              disabled={busy !== null || selected === null}
              onClick={() => void inspect()}
            >
              {busy === "review" ? "Reviewing…" : actionLabel(mode, push, "review")}
            </button>
          ) : (
            <button
              className={`modal__create${danger ? " modal__create--danger" : ""}`}
              disabled={busy !== null || (needsAcknowledgement && !acknowledged)}
              onClick={() => void reset()}
            >
              {busy === "reset"
                ? "Resetting…"
                : busy === "push"
                  ? "Pushing…"
                  : actionLabel(mode, push, "confirm")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
