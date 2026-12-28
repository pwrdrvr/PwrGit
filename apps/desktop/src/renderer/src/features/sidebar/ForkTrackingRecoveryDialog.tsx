import { useEffect, useRef, useState } from "react";
import {
  forgeProductOrAssumed,
  type ForkTrackingOffer,
  type ForkTrackingTarget,
  type Repo
} from "@pwrgit/shared";
import { dispatch } from "../../lib/pwrgit";
import { useModal } from "../../lib/useModal";
import { ForkCheckoutDialog } from "./ForkCheckoutDialog";
import { ForkRoute, splitSlug, type RouteRepo } from "./ForkRoute";
import { GitForkIcon } from "./RepoIdentityMarks";
import { BusyLabel } from "../../lib/BusyLabel";
import { CloseButton } from "../../lib/CloseButton";

/** Where the dialog was opened. Only a refused push proves the original is
 *  closed to you, so only that entry says so. */
export type ForkTrackingEntry =
  | { from: "push"; error: string }
  | { from: "pull" }
  | { from: "remotes" };

/** What changed, for the receipt the caller shows. */
export type ForkTrackingDone = {
  branch: string;
  parent: string;
  target: ForkTrackingTarget;
};

/** A branch can be left pulling from and pushing to the original even though
 *  origin is already the user's fork — a remote rename carries tracking with
 *  it. Draw where it goes now and where it would go, and move it. */
export function ForkTrackingRecoveryDialog({
  repo, worktreeId, entry, forkBranch = null, onForked, onRepaired, onClose
}: {
  repo: Pick<Repo, "id" | "profileId" | "name" | "identity">;
  worktreeId: string;
  entry: ForkTrackingEntry;
  /** The branch the fork offer draws its route for (`routeBranch`). */
  forkBranch?: string | null;
  /** After a refused push with nothing to repair, the dialog becomes the
   *  offer to fork instead. */
  onForked?: (repo: Repo) => void;
  onRepaired: (done: ForkTrackingDone) => void;
  onClose: () => void;
}) {
  const [checking, setChecking] = useState(true);
  const [offer, setOffer] = useState<ForkTrackingOffer | null>(null);
  const [pick, setPick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [epoch, setEpoch] = useState(0);

  useEffect(() => {
    let active = true;
    setChecking(true);
    setError(null);
    void (async () => {
      // This also recognizes forks that predate PwrGit and remote changes
      // made outside the app. A failed forge read may retain known metadata;
      // main still checks the current Git URLs before proposing a repair.
      await dispatch("repo:refreshIdentities", {
        profileId: repo.profileId, repoId: repo.id, force: true
      });
      if (!active) return;
      const result = await dispatch("remote:inspectForkTracking", { worktreeId });
      if (!active) return;
      if (result.ok) {
        setOffer(result.value);
        setPick(0);
      } else setError(result.error.message);
      setChecking(false);
    })().catch(() => {
      if (!active) return;
      setChecking(false);
      setError("Couldn’t check fork tracking.");
    });
    return () => { active = false; };
  }, [repo.id, repo.profileId, worktreeId, epoch]);

  const apply = async (): Promise<void> => {
    const target = offer?.targets[pick];
    if (offer === null || target === undefined || pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await dispatch("remote:repairForkTracking", {
        worktreeId, branch: offer.branch, upstream: offer.upstream,
        target: { remote: target.remote, nameWithOwner: target.nameWithOwner }
      });
      if (result.ok) onRepaired({ branch: offer.branch, parent: offer.parent, target });
      else setError(result.error.message);
    } catch {
      setError("Couldn’t change the upstream.");
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  if (entry.from === "push" && onForked !== undefined && !checking && offer === null && error === null) {
    return <ForkCheckoutDialog
      profileId={repo.profileId} repoId={repo.id}
      repoName={repo.identity?.nameWithOwner ?? repo.name}
      branch={forkBranch}
      reason={entry.error} onForked={onForked} onClose={onClose}
    />;
  }

  return <ForkTrackingRecoveryPanel repoName={repo.name}
    forge={repo.identity === undefined ? "The forge" : forgeProductOrAssumed(repo.identity.host).label}
    entry={entry} checking={checking} offer={offer} pick={pick} onPick={setPick}
    error={error} busy={busy} onClose={onClose} onApply={() => void apply()}
    onRecheck={() => setEpoch((value) => value + 1)} />;
}

/** "Your fork" for origin; anyone else's fork by its owner. */
function roleOf(target: ForkTrackingTarget): string {
  if (target.remote === "origin") return "Your fork";
  return `${splitSlug(target.nameWithOwner).owner}'s fork`;
}

function ForkTrackingRecoveryPanel({
  repoName, forge, entry, checking, offer, pick, onPick, error, busy, onClose, onApply, onRecheck
}: {
  repoName: string;
  /** The product's name, for "GitHub refused the push". */
  forge: string;
  entry: ForkTrackingEntry;
  checking: boolean;
  offer: ForkTrackingOffer | null;
  pick: number;
  onPick: (index: number) => void;
  error: string | null;
  busy: boolean;
  onClose: () => void;
  onApply: () => void;
  onRecheck: () => void;
}) {
  const modalRef = useModal<HTMLDivElement>({ onClose: () => { if (!busy) onClose(); } });
  const refused = entry.from === "push";
  const several = offer !== null && offer.targets.length > 1;
  const chosen = offer?.targets[pick] ?? offer?.targets[0];
  const title = offer === null || chosen === undefined
    ? "Check fork tracking"
    : refused
      ? (several ? "Push to a fork instead" : "Push to your fork instead")
      : (several ? `Use a fork for ${offer.branch}` : `Use your fork for ${offer.branch}`);
  const lead = offer === null
    ? null
    : refused
      ? <><b>{offer.branch}</b> sends its pushes to <b>the original</b>, which you can't push to.</>
      : <><b>{offer.branch}</b> pulls from and pushes to <b>the original</b>.</>;
  const original: RouteRepo | null = offer === null
    ? null
    : { slug: offer.parent, remote: offer.upstreamRemote, role: "The original" };
  const forkNode = (target: ForkTrackingTarget): RouteRepo => ({
    slug: target.nameWithOwner, remote: target.remote, role: roleOf(target)
  });

  // No backdrop dismissal, like ForkCheckoutDialog, which this flow can hand
  // off to: a stray click past the edge would drop the fork you picked.
  return <div className="overlay-backdrop">
    <div ref={modalRef} className="overlay-panel clone-dialog clone-dialog--framed fork-tracking-dialog"
      role="dialog" aria-modal="true" aria-label={title}>
      <div className="clone-dialog__title">
        <span className="clone-dialog__icon"><GitForkIcon size={17} /></span>
        <span><strong>{title}</strong>
          <small>{checking ? "Checking…" : repoName}</small></span>
        <CloseButton disabled={busy} onClose={onClose} />
      </div>
      <div className="clone-dialog__body fork-tracking-dialog__body">
        {refused && <div className="fork-tracking-refused" role="note">
          <span className="fork-tracking-refused__mark" aria-hidden="true">!</span>
          <b>{forge} refused the push</b>
          <span className="fork-tracking-refused__quote">{entry.error.replace(/^(ERROR|remote|fatal):\s*/i, "")}</span>
        </div>}
        {lead !== null && <p className="fork-tracking-dialog__lead">{lead}</p>}
        {offer !== null && original !== null && chosen !== undefined && <>
          {several && <fieldset className="fork-tracking-pick">
            <legend className="clone-label">Push to</legend>
            {/* Scrolls past a handful: an organisation can hold many forks
                of one parent, and the footer must stay on screen. */}
            <div className="fork-tracking-pick__list">
              {offer.targets.map((target, index) => <label key={target.remote}
                className={index === pick ? "fork-tracking-pick__row is-picked" : "fork-tracking-pick__row"}>
                <input type="radio" name="fork-tracking-target" checked={index === pick}
                  disabled={busy} onChange={() => onPick(index)} />
                <span className="fork-tracking-pick__copy">
                  <b>{target.nameWithOwner}</b>
                  <small>{roleOf(target)} · <code>{target.remote}</code></small>
                </span>
                <span className="fork-route__perm fork-route__perm--yes">you can push</span>
              </label>)}
            </div>
          </fieldset>}
          {!several && <ForkRoute phase="now" branch={offer.branch} original={original}
            fork={forkNode(chosen)} refused={refused} />}
          <ForkRoute phase="after" branch={offer.branch} original={original}
            fork={forkNode(chosen)} refused={refused} />
          <p className="fork-tracking-dialog__quiet"><code>git branch --set-upstream-to={chosen.ref} {offer.branch}</code></p>
        </>}
        {!checking && offer === null && error === null && <p className="fork-tracking-dialog__lead">
          Nothing to change. This branch no longer tracks the original.
        </p>}
        {error !== null && <div className="clone-submit-error" role="alert">{error}</div>}
      </div>
      <div className="clone-dialog__foot">
        <span className="clone-dialog__spacer" />
        {(checking || offer !== null) && <button className="modal__cancel" disabled={busy} onClick={onClose}>Cancel</button>}
        {(error !== null || (!checking && offer === null)) && <button className="modal__cancel" disabled={busy} onClick={onRecheck}>Re-check</button>}
        {offer !== null && chosen !== undefined && <button className="modal__create clone-dialog__submit" disabled={busy || checking} onClick={onApply}>
          <BusyLabel busy={busy} idle={several ? `Use ${chosen.nameWithOwner}` : "Use my fork"} working="Updating…" />
        </button>}
      </div>
    </div>
  </div>;
}
