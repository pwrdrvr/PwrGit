import { useEffect, useId, useState } from "react";
import {
  preferredKeeper,
  type ConsolidationPlan,
  type ConsolidationResult,
  type ProjectCardCheckout,
  type Repo
} from "@pwrgit/shared";
import { BusyLabel } from "../../lib/BusyLabel";
import { currentPlatform, displayPath, pathTail } from "../../lib/platform";
import { dispatch } from "../../lib/pwrgit";
import { useModal } from "../../lib/useModal";
import { checkoutStateLabel } from "./project-card";
import { consolidationSteps, receiptLine } from "./consolidate-view";

type Phase =
  | { kind: "pairing" }
  | { kind: "pick_other"; checkouts: ProjectCardCheckout[] }
  | { kind: "choose_keeper"; other: ProjectCardCheckout }
  | { kind: "planning"; keptId: string; outgoingId: string }
  | { kind: "plan"; plan: ConsolidationPlan }
  | { kind: "running"; plan: ConsolidationPlan }
  | { kind: "result"; plan: ConsolidationPlan; result: ConsolidationResult };

const firstLine = (message: string): string => message.split("\n")[0] ?? message;

/**
 * Consolidate two checkouts of one project into one: a plan read before
 * anything moves, in the Maintenance dialog's shape (the two ends, numbered
 * steps with a count each, the primary last). Main makes the plan, names it
 * with a token, and re-plans before it acts, refusing if anything changed
 * since this dialog showed it (`repo:consolidate`), so nothing runs on a plan
 * the reader did not see. Blockers come from main as well, and the primary
 * stays disabled while there is one.
 *
 * Opened from the project card, which already knows the direction, or from
 * the repository menu, which does not: then the dialog reads the pair's
 * relation and asks only when the default branches have diverged.
 * Design: `design/Project Card, Mirrors and Consolidation - UX Review.dc.html`,
 * turn 5.
 */
export function ConsolidateDialog({
  repo,
  others,
  keptId: givenKeeper,
  platform = currentPlatform(),
  onClose,
  onDone
}: {
  /** The checkout the request came from. */
  repo: Repo;
  /** The other checkouts of the project. */
  others: readonly string[];
  /** The checkout that stays, when the caller already knows. */
  keptId: string | null;
  platform?: string;
  onClose: () => void;
  /** Consolidation finished; `keptRepoId` is the checkout that stayed. */
  onDone: (keptRepoId: string) => void;
}) {
  const titleId = useId();
  const [phase, setPhase] = useState<Phase>({ kind: "pairing" });
  const [error, setError] = useState<string | null>(null);
  const [mirror, setMirror] = useState(false);
  const [keeperChoice, setKeeperChoice] = useState<string | null>(null);
  const busy = phase.kind === "running";
  const modalRef = useModal<HTMLDivElement>({
    onClose: () => {
      if (!busy) close();
    }
  });
  const result = phase.kind === "result" ? phase.result : null;
  const close = (): void => {
    if (result !== null) onDone(result.keptRepoId);
    else onClose();
  };
  /** `notice` stays up over the new plan: why the old one was replaced. */
  const plan = (keptId: string, outgoingId: string, notice: string | null = null): void => {
    setError(notice);
    setPhase({ kind: "planning", keptId, outgoingId });
    void dispatch("repo:planConsolidation", {
      keptRepoId: keptId,
      outgoingRepoId: outgoingId
    }).then((answer) => {
      if (!answer.ok) {
        setError(firstLine(answer.error.message));
        return;
      }
      // Mirror origin to the remote the outgoing `origin` becomes, by
      // default only when the kept checkout already has everything: then the
      // mirror is level from the first push.
      setMirror(
        answer.value.mirrorCandidate !== undefined &&
          (answer.value.relation === "contains" || answer.value.relation === "identical")
      );
      setPhase({ kind: "plan", plan: answer.value });
    });
  };

  // Pair the checkouts: which other one, and which way.
  useEffect(() => {
    let live = true;
    const only = others.length === 1 ? others[0] : undefined;
    if (only !== undefined && givenKeeper !== null) {
      plan(givenKeeper, givenKeeper === repo.id ? only : repo.id);
      return undefined;
    }
    void dispatch("repo:projectCard", { repoId: repo.id }).then((answer) => {
      if (!live) return;
      if (!answer.ok) {
        setError(firstLine(answer.error.message));
        return;
      }
      const related = answer.value.checkouts.filter(
        (checkout) => others.includes(checkout.repoId) && checkout.relation !== "unrelated"
      );
      if (related.length === 0) {
        setError("No other checkout of this project shares its history.");
        return;
      }
      if (related.length > 1) {
        setPhase({ kind: "pick_other", checkouts: related });
        return;
      }
      pair(related[0]!);
    });
    return () => {
      live = false;
    };
    // Opened once per request; the dialog does not re-pair under the reader.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const pair = (other: ProjectCardCheckout): void => {
    const keeper = preferredKeeper(
      other.relation,
      { id: repo.id, worktrees: repo.worktrees.length },
      { id: other.repoId, worktrees: other.worktrees }
    );
    if (keeper === null) {
      setKeeperChoice(null);
      setPhase({ kind: "choose_keeper", other });
      return;
    }
    plan(keeper, keeper === repo.id ? other.repoId : repo.id);
  };

  const run = (current: ConsolidationPlan): void => {
    setError(null);
    setPhase({ kind: "running", plan: current });
    void dispatch("repo:consolidate", {
      keptRepoId: current.kept.repoId,
      outgoingRepoId: current.outgoing.repoId,
      token: current.token,
      mirror: mirror && current.mirrorCandidate !== undefined
    }).then((answer) => {
      if (!answer.ok) {
        const message = firstLine(answer.error.message);
        // A stale plan is re-read, so the reader sees what changed.
        if (answer.error.code === "consolidation_stale") {
          plan(current.kept.repoId, current.outgoing.repoId, message);
        } else {
          setError(message);
          setPhase({ kind: "plan", plan: current });
        }
        return;
      }
      setPhase({ kind: "result", plan: current, result: answer.value });
    });
  };

  const shown =
    phase.kind === "plan" || phase.kind === "running" || phase.kind === "result"
      ? phase.plan
      : null;
  const blocked = shown !== null && shown.blockers.length > 0;

  return (
    <div
      className="overlay-backdrop consolidate-backdrop"
      onClick={() => {
        if (!busy) close();
      }}
    >
      <div
        ref={modalRef}
        aria-modal="true"
        tabIndex={-1}
        className="modal modal--consolidate"
        role="dialog"
        aria-labelledby={titleId}
        aria-busy={busy || phase.kind === "pairing" || phase.kind === "planning"}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal__title" id={titleId}>
          {result !== null
            ? `${repo.name} is one checkout now`
            : phase.kind === "choose_keeper"
              ? "Which checkout stays?"
              : `Consolidate ${repo.name} into one checkout`}
        </div>

        {(phase.kind === "pairing" || phase.kind === "planning") && error === null && (
          <p className="consolidate__lede">Reading both checkouts…</p>
        )}

        {phase.kind === "pick_other" && (
          <>
            <p className="consolidate__lede">
              {repo.name} is checked out in {phase.checkouts.length + 1} places. Pick
              the one to consolidate with {pathTail(repo.path, 2, platform)}.
            </p>
            <ul className="consolidate__choices">
              {phase.checkouts.map((checkout) => (
                <li key={checkout.repoId}>
                  <button
                    type="button"
                    className="consolidate__choice"
                    onClick={() => pair(checkout)}
                  >
                    <span className="consolidate__choice-path">
                      {displayPath(checkout.path, platform)}
                    </span>
                    <span className="consolidate__choice-meta">
                      {checkout.worktrees}{" "}
                      {checkout.worktrees === 1 ? "worktree" : "worktrees"} ·{" "}
                      {checkoutStateLabel(checkout)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}

        {phase.kind === "choose_keeper" && (
          <>
            <p className="consolidate__lede">
              Their default branches have diverged
              {phase.other.counts === undefined
                ? ""
                : `: ${pathTail(phase.other.path, 2, platform)} has ${
                    phase.other.counts.there
                  } commits ${pathTail(repo.path, 2, platform)} lacks, and ${pathTail(
                    repo.path,
                    2,
                    platform
                  )} has ${phase.other.counts.here} it lacks`}
              . The default branch of the checkout that goes is kept under a new
              name, so none of its commits are lost.
            </p>
            <div className="consolidate__choices" role="radiogroup" aria-label="Checkout to keep">
              {[
                { id: repo.id, path: repo.path, worktrees: repo.worktrees.length },
                {
                  id: phase.other.repoId,
                  path: phase.other.path,
                  worktrees: phase.other.worktrees
                }
              ].map((side) => (
                <label key={side.id} className="consolidate__choice">
                  <input
                    type="radio"
                    name={`${titleId}-keeper`}
                    checked={keeperChoice === side.id}
                    onChange={() => setKeeperChoice(side.id)}
                  />
                  <span className="consolidate__choice-path">
                    {displayPath(side.path, platform)}
                  </span>
                  <span className="consolidate__choice-meta">
                    {side.worktrees} {side.worktrees === 1 ? "worktree" : "worktrees"}
                  </span>
                </label>
              ))}
            </div>
          </>
        )}

        {shown !== null && (
          <>
            <p className="consolidate__lede">
              {result !== null
                ? receiptLine(shown, result, platform)
                : `Everything in ${displayPath(shown.outgoing.path, platform)} moves into ${displayPath(
                    shown.kept.path,
                    platform
                  )}. Then ${pathTail(shown.outgoing.path, 2, platform)} goes to the Trash.`}
            </p>
            {result === null && (
              <div className="consolidate__ends">
                <div className="consolidate__end consolidate__end--goes">
                  <div className="consolidate__end-title">Goes</div>
                  <div className="consolidate__end-path">
                    {displayPath(shown.outgoing.path, platform)}
                  </div>
                  <div className="consolidate__end-meta">
                    {shown.outgoing.worktrees}{" "}
                    {shown.outgoing.worktrees === 1 ? "checkout" : "checkouts"}
                    {shown.counts !== null && shown.counts.outgoingAhead > 0
                      ? ` · ${shown.counts.outgoingAhead} commits only here`
                      : ""}
                  </div>
                </div>
                <div className="consolidate__end">
                  <div className="consolidate__end-title">Stays</div>
                  <div className="consolidate__end-path">
                    {displayPath(shown.kept.path, platform)}
                  </div>
                  <div className="consolidate__end-meta">
                    {shown.kept.worktrees}{" "}
                    {shown.kept.worktrees === 1 ? "checkout" : "checkouts"}
                    {shown.counts !== null && shown.counts.keptAhead > 0
                      ? ` · ${shown.counts.keptAhead} commits newer`
                      : ""}
                  </div>
                </div>
              </div>
            )}
            {result === null && shown.blockers.length > 0 && (
              <ul className="consolidate__blockers" aria-label="Blockers">
                {shown.blockers.map((blocker, at) => (
                  <li key={`${blocker.code}-${at}`} className="consolidate__blocker">
                    <span className="consolidate__blocker-mark" aria-hidden="true">
                      !
                    </span>
                    <span>{blocker.message}</span>
                  </li>
                ))}
              </ul>
            )}
            {result === null && (
              <ol className="consolidate__steps">
                {consolidationSteps(shown, platform).map((step) => (
                  <li key={step.key} className="consolidate__step">
                    <span className="consolidate__step-text">
                      <span className="consolidate__step-title">{step.title}</span>
                      {step.detail !== null && (
                        <span className="consolidate__step-detail">{step.detail}</span>
                      )}
                      {step.key === "remotes" && shown.mirrorCandidate !== undefined && (
                        <label className="consolidate__mirror">
                          <input
                            type="checkbox"
                            checked={mirror}
                            disabled={busy}
                            onChange={(event) => setMirror(event.target.checked)}
                          />
                          Then mirror origin to {shown.mirrorCandidate}: PwrGit pushes
                          origin's default branch there when it moves, fast-forward only
                        </label>
                      )}
                    </span>
                    <span className="consolidate__step-count">{step.count}</span>
                  </li>
                ))}
              </ol>
            )}
            {result === null && (
              <p className="consolidate__note">Nothing is pushed or deleted on any forge.</p>
            )}
          </>
        )}

        {error !== null && (
          <div className="modal__error" role="alert">
            {error}
          </div>
        )}

        <div className="modal__actions">
          {result !== null ? (
            <button type="button" className="modal__create" onClick={close}>
              Done
            </button>
          ) : (
            <>
              <button type="button" className="modal__cancel" disabled={busy} onClick={close}>
                Cancel
              </button>
              {phase.kind === "choose_keeper" ? (
                <button
                  type="button"
                  className="modal__create"
                  disabled={keeperChoice === null}
                  onClick={() => {
                    if (keeperChoice === null) return;
                    plan(
                      keeperChoice,
                      keeperChoice === repo.id ? phase.other.repoId : repo.id
                    );
                  }}
                >
                  Continue to plan
                </button>
              ) : (
                <button
                  type="button"
                  className="modal__create"
                  disabled={shown === null || blocked || busy}
                  {...(blocked ? { "aria-label": "Consolidate, blocked: resolve the items above first" } : {})}
                  onClick={() => {
                    if (shown !== null && !blocked) run(shown);
                  }}
                >
                  <BusyLabel busy={busy} idle="Consolidate" working="Consolidating…" />
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
