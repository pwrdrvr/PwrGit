import { lazy, Suspense, useSyncExternalStore } from "react";
import {
  closeSparseCheckout,
  currentSparseCheckout,
  subscribeSparseCheckout
} from "./sparse-checkout";

// Opened rarely, so it loads on first use: the entry chunk's top-level bytecode
// has a budget (docs/renderer-bytecode.md).
const SparseCheckoutDialog = lazy(() =>
  import("./SparseCheckoutDialog").then((module) => ({
    default: module.SparseCheckoutDialog
  }))
);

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
    <Suspense fallback={null}>
      <SparseCheckoutDialog
        key={request.worktree.id}
        worktree={request.worktree}
        {...(request.repoName === undefined ? {} : { repoName: request.repoName })}
        onClose={closeSparseCheckout}
        {...(request.onComplete === undefined
          ? {}
          : { onComplete: request.onComplete })}
      />
    </Suspense>
  );
}
