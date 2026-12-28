import { lazy, Suspense, useSyncExternalStore } from "react";
import {
  closeResetToRemote,
  currentResetToRemote,
  subscribeResetToRemote
} from "./reset-to-remote";

// Opened rarely, so it loads on first use: its code stays out of the entry
// chunk, whose top-level bytecode has a budget (docs/renderer-bytecode.md).
const ResetToRemoteDialog = lazy(() =>
  import("./ResetToRemoteDialog").then((module) => ({
    default: module.ResetToRemoteDialog
  }))
);

/**
 * Renders the one reset-to-remote dialog for whichever surface asked for it.
 * Mount once, near the app root — see `reset-to-remote.ts` for why the dialog
 * is not owned by the graph header any more.
 */
export function ResetToRemoteHost() {
  const request = useSyncExternalStore(
    subscribeResetToRemote,
    currentResetToRemote,
    currentResetToRemote
  );
  if (request === null) return null;
  return (
    <Suspense fallback={null}>
      <ResetToRemoteDialog
        // Remount on a different worktree or target so no state carries across.
        key={`${request.worktree.id}:${request.preselectRef ?? ""}`}
        worktree={request.worktree}
        {...(request.preselectRef === undefined
          ? {}
          : { preselectRef: request.preselectRef })}
        onClose={closeResetToRemote}
        onComplete={(mode, branch) => request.onComplete?.(mode, branch)}
      />
    </Suspense>
  );
}
