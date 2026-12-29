import { useState } from "react";
import type { GitOperation, OperationState } from "@pwrgit/shared";
import { BusyLabel } from "../../lib/BusyLabel";
import { useMounted } from "../../lib/useMounted";
import { dispatch } from "../../lib/pwrgit";
import { showErrorToast, showInfoToast } from "../../lib/toast";
import { chooseDialog, confirmDialog } from "../shell/dialogs";
import {
  hoverTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";

/**
 * Tells the user what Git is in the middle of, and offers the two ways out
 * Git itself defines. Resolution happens in their editor or agent, so this
 * never hides the Changes, Commit, or Rebase tabs behind itself — being stuck
 * mid-merge is exactly when the file list matters most.
 */

function noun(operation: GitOperation): string {
  return operation.kind === "cherry-pick" ? "cherry-pick" : operation.kind;
}

function conflictsLabel(count: number): string {
  return `${count} conflicted path${count === 1 ? "" : "s"}`;
}

function PullConflictCheck({ worktreeId, onRefresh }: {
  worktreeId: string;
  onRefresh: () => void;
}) {
  const [busy, setBusy] = useState<"check" | "restore" | null>(null);
  const active = useMounted();

  const check = async () => {
    setBusy("check");
    try {
      const result = await dispatch("operation:checkPullStash", { worktreeId });
      if (!active.current) return;
      if (!result.ok) {
        showErrorToast({ title: "Couldn’t verify pull conflicts", message: result.error.message, subject: { worktreeId } });
        return;
      }
      const review = result.value;
      const count = review.paths.length;
      const choice = await chooseDialog({
        title: "Saved changes already in history",
        message: `Pull hit conflicts restoring saved changes already in commit ${review.includedCommit.slice(0, 8)}. These files still match Git’s conflict output.`,
        facts: review.paths,
        choices: [{
          id: "restore",
          label: `Restore ${count} ${count === 1 ? "file" : "files"} from HEAD`,
          detail: `Use the versions at ${review.head.slice(0, 8)} and keep stash ${review.stash.slice(0, 8)}.`
        }]
      });
      if (!active.current || choice !== "restore") return;
      setBusy("restore");
      const restored = await dispatch("operation:restorePullStashConflicts", { worktreeId, review });
      if (active.current) onRefresh();
      if (!restored.ok) {
        showErrorToast({ title: "Couldn’t restore files", message: restored.error.message, subject: { worktreeId } });
      } else {
        showInfoToast({ title: "Pull conflicts resolved", message: "Recovery copy kept in Stashes.", subject: { worktreeId } });
      }
    } finally {
      if (active.current) setBusy(null);
    }
  };

  return (
    <div className="op-banner__actions">
      <button className="op-banner__continue" disabled={busy !== null} onClick={() => void check()}>
        <BusyLabel busy={busy !== null} idle="Check pull stash…" working={busy === "restore" ? "Restoring…" : "Checking…"} />
      </button>
    </div>
  );
}

export function OperationBanner({
  worktreeId,
  state,
  onRefresh
}: {
  worktreeId: string;
  state: OperationState;
  onRefresh: () => void;
}) {
  const tip = useViewportTooltip();
  const [busy, setBusy] = useState<"continue" | "abort" | null>(null);
  const { operation, conflictCount } = state;
  if (operation === null && conflictCount === 0) return null;

  const blocked = conflictCount > 0;

  const runContinue = async (): Promise<void> => {
    if (operation === null) return;
    const verb = noun(operation);
    const yes = await confirmDialog({
      title: `Continue ${verb}?`,
      message: `It may stop again on the next conflict.`,
      confirmLabel: `Continue ${verb}`
    });
    if (!yes) return;
    setBusy("continue");
    const result = await dispatch("operation:continue", {
      worktreeId,
      operation: operation.kind
    });
    setBusy(null);
    onRefresh();
    if (!result.ok) {
      showErrorToast({
        title: `Could not continue ${verb}`,
        message: result.error.message,
        subject: { worktreeId }
      });
      return;
    }
    // A sequencer that applies a step and stops on the next conflict has made
    // progress, even though Git exits non-zero. Say so, rather than crying
    // failure at the most common point of a multi-commit rebase.
    showInfoToast({
      ...(result.value.kind === "completed"
        ? {
            title: `${operation.label} completed`,
            message: `The ${verb} is finished.`
          }
        : {
            title: `${operation.label} advanced`,
            message: result.value.detail
          }),
      subject: { worktreeId }
    });
  };

  const runAbort = async (): Promise<void> => {
    if (operation === null) return;
    const verb = noun(operation);
    const yes = await confirmDialog({
      title: `Abort ${verb}?`,
      message: `Restores the state from before the ${verb}.`,
      confirmLabel: `Abort ${verb}`,
      danger: true
    });
    if (!yes) return;
    setBusy("abort");
    const result = await dispatch("operation:abort", {
      worktreeId,
      operation: operation.kind
    });
    setBusy(null);
    onRefresh();
    if (!result.ok) {
      showErrorToast({
        title: `Could not abort ${verb}`,
        message: result.error.message,
        subject: { worktreeId }
      });
      return;
    }
    showInfoToast({
      title: `${operation.label} aborted`,
      message: `Restored the state from before the ${verb}.`,
      subject: { worktreeId }
    });
  };

  return (
    <section
      className="op-banner"
      data-testid="operation-banner"
      aria-label={
        operation === null
          ? "Unmerged index"
          : `${operation.label} in progress`
      }
    >
      <div className="op-banner__head">
        <span className="op-banner__eyebrow">
          {operation === null ? "Unmerged index" : operation.label}
          {operation?.progress !== undefined &&
            ` · step ${operation.progress.current} of ${operation.progress.total}`}
        </span>
        <span
          className={`op-banner__count${blocked ? " is-blocked" : " is-clear"}`}
        >
          {blocked ? conflictsLabel(conflictCount) : "No conflicts"}
        </span>
      </div>

      <p className="op-banner__hint">
        {operation === null
          ? "Resolve and stage each file, or check whether Pull reapplied changes already in history."
          : blocked
            ? "Resolve each file, then stage it."
            : "Everything is staged."}
      </p>

      {operation === null ? (
        <PullConflictCheck key={worktreeId} worktreeId={worktreeId} onRefresh={onRefresh} />
      ) : (
        <div className="op-banner__actions">
          <button
            className="op-banner__abort"
            onClick={() => void runAbort()}
            disabled={busy !== null}
          >
            <BusyLabel busy={busy === "abort"} idle={`Abort ${noun(operation)}…`} working="Aborting…" />
          </button>
          <button
            className="op-banner__continue"
            onClick={() => void runContinue()}
            disabled={busy !== null || blocked}
            /* The block is the NAME as well as the card: a disabled button
               still announces its name, and AT reads that over a card. */
            aria-label={
              blocked
                ? `Continue ${noun(operation)}, unavailable: ${conflictsLabel(conflictCount)}`
                : undefined
            }
            {...hoverTooltip(
              tip,
              blocked
                ? `Stage ${conflictsLabel(conflictCount)} first`
                : undefined
            )}
          >
            <BusyLabel
              busy={busy === "continue"}
              idle={`Continue ${noun(operation)}…`}
              working="Continuing…"
            />
          </button>
        </div>
      )}
      {tip.tooltipNode}
    </section>
  );
}
