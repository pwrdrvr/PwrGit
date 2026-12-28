import { useEffect, useRef, useState } from "react";
import {
  DEEPEN_STEP,
  type DeepenHistoryMode,
  type ShallowHistory,
  type SshRemoteRecovery
} from "@pwrgit/shared";
import { BusyLabel } from "../../lib/BusyLabel";
import { ModalPortal } from "../../lib/ModalPortal";
import { dispatch } from "../../lib/pwrgit";
import { hoverTooltip, useViewportTooltip } from "../../lib/useViewportTooltip";
import { showErrorToast, showInfoToast } from "../../lib/toast";
import { SshRemoteRecoveryDialog } from "./SshRemoteRecoveryDialog";

const FULL_HISTORY_TIP = "May be a large download";

/** What the note says about where history ends and what is missing. */
export function shallowHistorySentence(shallow: ShallowHistory): string {
  const ends = "Older commits weren’t downloaded.";
  const scope =
    shallow.remote === null || shallow.fetchesOnly === null
      ? ""
      : shallow.fetchesOnly.length === 0
        ? ` ${shallow.remote} is set to fetch no branches.`
        : ` Only ${shallow.fetchesOnly.join(", ")} is fetched from ${shallow.remote}.`;
  const remote =
    shallow.remote === null ? " There is no remote to fetch them from." : "";
  return `${ends}${scope}${remote}`;
}

/**
 * The end of a shallow repository's History, and the one way to get more.
 *
 * Both buttons run `remote:deepenHistory`, a tracked fetch: the activity
 * popover shows its progress and can stop it. Nothing here runs on its own —
 * browsing History never fetches. Design: Shallow Clones - UX Review, 2–3.
 */
export function ShallowHistoryNote({
  repoId,
  repoName,
  worktreeId,
  shallow
}: {
  repoId: string;
  repoName: string;
  worktreeId: string;
  shallow: ShallowHistory;
}) {
  const tip = useViewportTooltip();
  const [running, setRunning] = useState<DeepenHistoryMode["kind"] | null>(null);
  const [sshRecovery, setSshRecovery] = useState<SshRemoteRecovery | null>(null);
  const currentWorktreeRef = useRef<string | null>(worktreeId);
  const remote = shallow.remote;

  useEffect(() => {
    currentWorktreeRef.current = worktreeId;
    setSshRecovery(null);
    return () => {
      currentWorktreeRef.current = null;
    };
  }, [worktreeId]);

  const run = async (mode: DeepenHistoryMode): Promise<void> => {
    if (remote === null || running !== null) return;
    const targetWorktreeId = worktreeId;
    setRunning(mode.kind);
    const key = `shallow-history:${repoId}`;
    try {
      const result = await dispatch("remote:deepenHistory", { repoId, worktreeId: targetWorktreeId, remote, mode });
      if (!result.ok) {
        if (result.error.code === "aborted") {
          showInfoToast({ key, title: "Stopped", message: `${result.error.message} ${repoName}’s history is unchanged.` });
        } else if (
          currentWorktreeRef.current === targetWorktreeId &&
          result.error.kind === "remote" &&
          result.error.code === "authentication_required"
        ) {
          const inspected = await dispatch("remote:inspectSshRecovery", {
            worktreeId: targetWorktreeId,
            operation: "fetch",
            remote
          });
          if (currentWorktreeRef.current !== targetWorktreeId) return;
          if (inspected.ok && inspected.value !== null) {
            setSshRecovery(inspected.value);
            return;
          }
          showErrorToast({ key, title: "Couldn’t fetch older history", message: result.error.message, subject: { repoId } });
        } else {
          showErrorToast({ key, title: "Couldn’t fetch older history", message: result.error.message, subject: { repoId } });
        }
        return;
      }
      showInfoToast({
        key,
        title: result.value.fetched ? "Fetched older history" : "Already complete",
        message: !result.value.shallow
          ? `${repoName} now has its full history.`
          : `${repoName} still has limited history.`,
        subject: { repoId }
      });
    } finally {
      setRunning(null);
    }
  };

  return (
    <div className="graph-shallow-note" role="note" aria-label="Limited history">
      <div>
        <strong>Limited history.</strong> {shallowHistorySentence(shallow)}
      </div>
      {remote !== null && (
        <div className="graph-shallow-note__actions">
          <button
            type="button"
            disabled={running !== null}
            onClick={() => void run({ kind: "deepen", commits: DEEPEN_STEP })}
          >
            <BusyLabel
              busy={running === "deepen"}
              idle={`Fetch ${DEEPEN_STEP} older commits`}
              working="Fetching older commits…"
            />
          </button>
          <button
            type="button"
            disabled={running !== null}
            {...hoverTooltip(tip, FULL_HISTORY_TIP)}
            onClick={() => void run({ kind: "unshallow" })}
          >
            <BusyLabel busy={running === "unshallow"} idle="Fetch full history" working="Fetching full history…" />
          </button>
          <span>from {remote}</span>
        </div>
      )}
      {sshRecovery !== null && (
        <ModalPortal>
          <SshRemoteRecoveryDialog
            worktreeId={worktreeId}
            operation="fetch"
            recovery={sshRecovery}
            onClose={() => setSshRecovery(null)}
            onChanged={() => setSshRecovery(null)}
          />
        </ModalPortal>
      )}
      {tip.tooltipNode}
    </div>
  );
}
