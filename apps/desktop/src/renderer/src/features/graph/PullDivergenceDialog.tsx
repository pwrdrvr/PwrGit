import { useEffect, useRef, useState } from "react";
import type { RemoteDivergence } from "@pwrgit/shared";
import { BusyLabel } from "../../lib/BusyLabel";
import { useModal } from "../../lib/useModal";
import { DialogHead } from "../../lib/DialogHead";
import {
  CommitAlignment,
  commitCountLabel as countLabel,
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
  const backRef = useRef<HTMLButtonElement>(null);

  const canRecover = divergence.workingTreeClean && busy === null;
  const pushTo = fork?.pushTo ?? null;
  const localCount = divergence.localCommits.length;
  const pairedCount = rewrittenCommitCount(divergence.alignedCommits);
  const localUnpairedCount = strandedCommitCount(divergence.alignedCommits);

  // Escape steps back out of the reset confirmation before it closes the
  // dialog, and is refused while an operation runs.
  const modalRef = useModal<HTMLDivElement>({
    onClose: () => {
      if (busy !== null) return;
      if (confirmingReset) setConfirmingReset(false);
      else onClose();
    }
  });

  // Each step's buttons go when it does, so focus moves with the step: into
  // the confirmation, and back to the button that opened it.
  const resetRef = useRef<HTMLButtonElement>(null);
  const stepRef = useRef(confirmingReset);
  useEffect(() => {
    if (stepRef.current === confirmingReset) return;
    stepRef.current = confirmingReset;
    (confirmingReset ? backRef : resetRef).current?.focus();
  }, [confirmingReset]);

  // Both steps show it: the reset asks about these commits.
  const histories = (
    <CommitAlignment
      rows={divergence.alignedCommits}
      localHeading="Only on this branch"
      otherHeading={`Only on ${divergence.upstream}`}
      localCount={divergence.localCommits.length}
      otherCount={divergence.upstreamCommits.length}
      ariaLabel="Aligned diverged commit histories"
      otherAbsentLabel="Not upstream"
      otherOnlyLabel="Only on the upstream branch"
    />
  );

  return (
    <div
      className="overlay-backdrop pull-divergence-backdrop"
      onClick={() => busy === null && onClose()}
    >
      <div
        ref={modalRef}
        tabIndex={-1}
        className="modal modal--framed pull-divergence"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pull-divergence-title"
        onClick={(event) => event.stopPropagation()}
      >
        <DialogHead
          titleId="pull-divergence-title"
          onClose={onClose}
          locked={busy !== null}
          escape={!confirmingReset}
        >
          {confirmingReset
            ? `Reset ${divergence.branch} to ${divergence.upstream}?`
            : `${divergence.branch} and ${divergence.upstream} have diverged`}
        </DialogHead>
        {confirmingReset ? (
          <>
            <div className="modal__body">
              <p className="pull-divergence__intro">
                This drops {countLabel(localCount)} from <code>{divergence.branch}</code>.
                Only Git’s reflog will still have {localCount === 1 ? "it" : "them"}.
              </p>
              {histories}
            </div>
            <div className="modal__actions">
              <button
                ref={backRef}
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
            <div className="modal__body">

            {pairedCount > 0 && (
              <div className="pull-divergence__signal">
                {countLabel(pairedCount)} {pairedCount === 1 ? "is" : "are"} on both sides,
                as after a rebase or force-push.
                {localUnpairedCount > 0 && (
                  <span> {countLabel(localUnpairedCount)} exist{localUnpairedCount === 1 ? "s" : ""} only locally.</span>
                )}
              </div>
            )}

            {histories}

            {!divergence.workingTreeClean && (
              <div className="pull-divergence__warning">
                Commit, stash or discard your changes first.
              </div>
            )}

            <div className="pull-divergence__options">
              <section>
                <div>
                  <strong>Rebase onto {divergence.upstream}</strong>
                  <p>
                    Keeps your commits. May stop for conflicts.
                    {pushTo !== null && (
                      <>
                        {" "}Then force-pushes <code>{pushTo.label}</code> if it is still
                        at <code>{pushTo.head.slice(0, 7)}</code>.
                      </>
                    )}
                  </p>
                </div>
                <button
                  className="pull-divergence__action"
                  disabled={!canRecover}
                  onClick={onRebase}
                >
                  <BusyLabel
                    busy={busy === "rebase"}
                    idle={pushTo !== null ? "Rebase and push" : "Rebase local commits"}
                    working="Rebasing…"
                  />
                </button>
              </section>
              <section className="pull-divergence__option--danger">
                <div>
                  <strong>Reset to {divergence.upstream}</strong>
                  <p>
                    Drops your {countLabel(localCount)}.
                  </p>
                </div>
                <button
                  ref={resetRef}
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
            </div>

            <div className="modal__actions">
              <button
                className="pull-divergence__elsewhere"
                disabled={busy !== null}
                onClick={onResetElsewhere}
              >
                Reset to a different branch…
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
