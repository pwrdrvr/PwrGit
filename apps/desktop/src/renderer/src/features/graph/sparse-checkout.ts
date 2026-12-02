import type { Worktree } from "@pwrgit/shared";

export type SparseCheckoutWorktree = Pick<
  Worktree,
  "id" | "repoId" | "branch" | "path" | "isPrimary"
>;

export type SparseCheckoutRequest = {
  worktree: SparseCheckoutWorktree;
  repoName?: string;
  onComplete?: (summary: string) => void;
};

let pending: SparseCheckoutRequest | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function subscribeSparseCheckout(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function currentSparseCheckout(): SparseCheckoutRequest | null {
  return pending;
}

export function openSparseCheckout(request: SparseCheckoutRequest): void {
  pending = request;
  emit();
}

export function closeSparseCheckout(): void {
  if (pending === null) return;
  pending = null;
  emit();
}
