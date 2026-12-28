import { useEffect, useRef, useState } from "react";
import type { RemoteDivergence } from "@pwrgit/shared";
import { BusyLabel } from "../../lib/BusyLabel";
import { useModal } from "../../lib/useModal";
import {
  CommitAlignment,
  commitCountLabel as countLabel,
  otherOnlyCommitCount,
  rewrittenCommitCount,
  strandedCommitCount
} from "./CommitAlignment";

type RecoveryAction = "rebase" | "reset" | null;

/**
 * A focused recovery decision after a fast-forward-only pull detects two
 * histories. It presents the observable state, not a guess about which choice
 * the user should make.
 */
export function PullDivergenceDialog({
  divergence,
  busy,
  onClose,
  onRebase,
  onReset,
  onResetElsewhere,
  fork
}: {
  divergence: RemoteDivergence;
  busy: RecoveryAction;
  onClose: () => void;
  onRebase: () => void;
  /** In fork mode, opens the full reset review rather than confirming here. */
  onReset: () => void;
  /** Open the full reset dialog — a different tip, or a hard reset over a
   *  dirty tree, neither of which the two options here can do. */
  onResetElsewhere: () => void;
  /**
   * Set when the comparison is against the fork's source rather than the
   * branch the checkout tracks. `pushTo` is the tracked branch the rebase
   * carries its result on to, leased on `head`; null when it will not push.
   * A reset goes to the full review, which can push too — this dialog's
   * one-step reset cannot.
   */
  fork?: { pushTo: { label: string; head: string } | null };
}) {
  const [confirmingReset, setConfirmingReset] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeRef.current?.focus();
  }, [confirmingReset]);

  const canRecover = divergence.workingTreeClean && busy === null;
  const pushTo = fork?.pushTo ?? null;
  const localCount = divergence.localCommits.length;
  const pairedCount = rewrittenCommitCount(divergence.alignedCommits);
  const localUnpairedCount = strandedCommitCount(divergence.alignedCommits);
  const upstreamUnpairedCount = otherOnlyCommitCount(divergence.alignedCommits);

  // Escape steps back out of the reset confirmation before it closes the
  // dialog, and is refused while an operation runs.
  const modalRef = useModal<HTMLDivElement>({
    onClose: () => {
      if (busy !== null) return;
      if (confirmingReset) setConfirmingReset(false);
      else onClose();
    }
  });

  return (
    <div
      className="overlay-backdrop pull-divergence-backdrop"
      onClick={() => busy === null && onClose()}
    >
      <div
        ref={modalRef}
        tabIndex={-1}
        className="modal pull-divergence"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pull-divergence-title"
        onClick={(event) => event.stopPropagation()}
      >
        {confirmingReset ? (
          <>
            <div className="modal__title" id="pull-divergence-title">
              Reset local branch to remote?
            </div>
            <p className="pull-divergence__intro">
              This moves <code>{divergence.branch}</code> to{" "}
              <code>{divergence.upstream}</code> and removes {countLabel(localCount)}
              {" "}from the local branch. Your working tree is clean. The commits may
              still be recoverable through Git&apos;s reflog, but treat this as a
              destructive change.
            </p>
            <div className="modal__actions">
              <button
                ref={closeRef}
                className="modal__cancel"
                disabled={busy !== null}
                onClick={() => setConfirmingReset(false)}
              >
                Back
              </button>
              <button
                className="modal__create modal__create--danger"
                disabled={busy !== null}
                onClick={onReset}
              >
                <BusyLabel busy={busy === "reset"} idle="Reset to remote" working="Resetting…" />
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="modal__title" id="pull-divergence-title">
              Branch histories diverged
            </div>
            <p className="pull-divergence__intro">
              <code>{divergence.branch}</code> and <code>{divergence.upstream}</code>
              {" "}each contain commits the other does not. PwrGit stopped before
              changing either history.
            </p>

            <div className="pull-divergence__facts">
              <div>
                <span>Local only</span>
                <strong>{countLabel(divergence.localCommits.length)}</strong>
              </div>
              <div>
                <span>Remote only</span>
                <strong>{countLabel(divergence.upstreamCommits.length)}</strong>
              </div>
              <div>
                <span>Working tree</span>
                <strong
                  className={
                    divergence.workingTreeClean ? "is-clean" : "is-dirty"
                  }
                >
                  {divergence.workingTreeClean ? "Clean" : "Has changes"}
                </strong>
              </div>
            </div>

            {pairedCount > 0 && (
              <div className="pull-divergence__signal">
                Git lined up {countLabel(pairedCount)} across both histories. Compare
                the titles and +/− totals; matching rows commonly come from a rebase
                or force-push.
                {(localUnpairedCount > 0 || upstreamUnpairedCount > 0) && (
                  <span>
                    {" "}
                    {countLabel(localUnpairedCount)} appear only locally and{" "}
                    {countLabel(upstreamUnpairedCount)} only upstream.
                  </span>
                )}
              </div>
            )}

            <CommitAlignment
              rows={divergence.alignedCommits}
              localHeading="Only on this branch"
              otherHeading={`Only on ${divergence.upstream}`}
              localCount={divergence.localCommits.length}
              otherCount={divergence.upstreamCommits.length}
              ariaLabel="Aligned diverged commit histories"
              otherAbsentLabel="Not present upstream"
              otherOnlyLabel="Only on the upstream branch"
            />

            {!divergence.workingTreeClean && (
              <div className="pull-divergence__warning">
                Commit, stash, or discard the uncommitted changes before choosing a
                recovery action.
              </div>
            )}

            <div className="pull-divergence__options">
              <section>
                <div>
                  <strong>Rebase local commits</strong>
                  <p>
                    Replay the local-only commits on <code>{divergence.upstream}</code>.
                    This keeps their changes when possible, but may stop for conflicts.
                    {pushTo !== null && (
                      <>
                        {" "}Then push the result to <code>{pushTo.label}</code>,
                        replacing what it holds — only if it is still at{" "}
                        <code>{pushTo.head.slice(0, 7)}</code>.
                      </>
                    )}
                  </p>
                </div>
                <button
                  className="pull-divergence__action"
                  disabled={!canRecover}
                  onClick={onRebase}
                >
                  {busy === "rebase"
                    ? "Rebasing…"
                    : pushTo !== null
                      ? "Rebase and push"
                      : "Rebase local commits"}
                </button>
              </section>
              <section className="pull-divergence__option--danger">
                <div>
                  <strong>Reset local branch to remote</strong>
                  <p>
                    Make this checkout match <code>{divergence.upstream}</code> and
                    discard the local-only commits.
                    {fork !== undefined &&
                      " The review shows what leaves, and can bring the fork's branch along."}
                  </p>
                </div>
                <button
                  className="pull-divergence__action pull-divergence__action--danger"
                  disabled={!canRecover}
                  onClick={() =>
                    fork !== undefined ? onReset() : setConfirmingReset(true)
                  }
                >
                  {fork !== undefined ? "Review reset…" : "Reset to remote…"}
                </button>
              </section>
            </div>

            <div className="modal__actions">
              <button
                className="pull-divergence__elsewhere"
                disabled={busy !== null}
                onClick={onResetElsewhere}
              >
                Reset to a different branch…
              </button>
              <button
                ref={closeRef}
                className="modal__cancel"
                disabled={busy !== null}
                onClick={onClose}
              >
                Not now
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
