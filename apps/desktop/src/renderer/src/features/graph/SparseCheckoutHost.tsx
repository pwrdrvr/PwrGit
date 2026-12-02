import { useSyncExternalStore } from "react";
import { SparseCheckoutDialog } from "./SparseCheckoutDialog";
import {
  closeSparseCheckout,
  currentSparseCheckout,
  subscribeSparseCheckout
} from "./sparse-checkout";

/**
 * Renders the single sparse-checkout dialog for whichever surface opened it
 * (header chip, worktree kebab, sidebar right-click, or refs browser).
 */
export function SparseCheckoutHost() {
  const request = useSyncExternalStore(
    subscribeSparseCheckout,
    currentSparseCheckout,
    currentSparseCheckout
  );
  if (request === null) return null;
  return (
    <SparseCheckoutDialog
      key={request.worktree.id}
      worktree={request.worktree}
      {...(request.repoName === undefined ? {} : { repoName: request.repoName })}
      onClose={closeSparseCheckout}
      {...(request.onComplete === undefined
        ? {}
        : { onComplete: request.onComplete })}
    />
  );
}
