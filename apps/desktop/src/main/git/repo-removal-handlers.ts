import { mkdir, rename } from "node:fs/promises";
import { basename, join } from "node:path";
import { err, ok } from "@pwrgit/shared";
import type { CommandBus } from "../command-bus";
import { emitEvent } from "../ipc";
import type { DB } from "../persistence/db";
import { delay } from "../util/timing";
import type { GitExec } from "./dugite";
import { HiddenRepoStore } from "./hidden-repos";
import type { RepoIndexer } from "./repo-indexer";
import { executeRepoRemoval, reviewRepoRemoval } from "./repo-removal";
import type { WorktreeOperationQueue } from "./worktree-operation-queue";
import type { WorktreeStateService } from "./worktree-state";

export type RepoRemovalHandlers = {
  /** Cancel in-flight removal reviews owned by a renderer window that closed. */
  releaseWebContents: (webContentsId: number) => void;
};

export type RepoRemovalHandlerDeps = {
  db: DB;
  git: GitExec;
  indexer: RepoIndexer;
  state: Pick<WorktreeStateService, "lockForRemoval">;
  /** Drain background repository checks (e.g., remote tip checks) before removal. */
  lockRepoForRemoval?: (repoId: string) => Promise<() => void>;
  operations: WorktreeOperationQueue;
  /** `shell.trashItem` in the app; see `trashIntoDirectory` for E2E. */
  trash: (path: string) => Promise<void>;
  hidden?: HiddenRepoStore;
  /** Sizing worker module for off-main serialized directory walks. */
  sizeWorkerModule?: string | URL;
};

/**
 * A stand-in Trash for E2E (`PWRGIT_E2E_TRASH_DIR`): a real move, so the
 * folder demonstrably leaves its place and nothing is deleted, without filling
 * the test machine's own Trash. Names are made unique the way a Trash does.
 */
const TRASH_RENAME_RETRYABLE = new Set(["EBUSY", "EPERM"]);
const TRASH_RENAME_MAX_ATTEMPTS = 8;

export function trashIntoDirectory(dir: string): (path: string) => Promise<void> {
  let seq = 0;
  return async (path) => {
    await mkdir(dir, { recursive: true });
    seq += 1;
    const dest = join(dir, `${seq}-${basename(path)}`);
    for (let attempt = 1; ; attempt++) {
      try {
        await rename(path, dest);
        return;
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException).code;
        if (
          code === undefined ||
          !TRASH_RENAME_RETRYABLE.has(code) ||
          attempt >= TRASH_RENAME_MAX_ATTEMPTS
        ) {
          throw cause;
        }
        await delay(50 * attempt);
      }
    }
  };
}

export function registerRepoRemovalHandlers(
  bus: CommandBus,
  deps: RepoRemovalHandlerDeps
): RepoRemovalHandlers {
  const hidden = deps.hidden ?? new HiddenRepoStore(deps.db);
  type ActiveReview = {
    key: string;
    owner: number | "local";
    controller: AbortController;
    webContentsId?: number;
  };
  const activeReviews = new Map<string, ActiveReview>();
  const activeReviewsByOwner = new Map<number | "local", ActiveReview>();
  let anonymousSeq = 0;

  const beginReview = (
    operationId: string,
    ctx: { signal?: AbortSignal; webContentsId?: number }
  ): { controller: AbortController; release: () => void } => {
    const owner: number | "local" = ctx.webContentsId ?? "local";
    const previous = activeReviewsByOwner.get(owner);
    if (previous !== undefined) {
      previous.controller.abort({
        kind: "git",
        code: "aborted",
        message: "A newer repository removal review superseded this one."
      });
    }
    const controller = new AbortController();
    const abortFromContext = (): void => controller.abort(ctx.signal?.reason);
    if (ctx.signal?.aborted === true) abortFromContext();
    else ctx.signal?.addEventListener("abort", abortFromContext, { once: true });
    const entry: ActiveReview = {
      key: operationId,
      owner,
      controller,
      ...(ctx.webContentsId === undefined
        ? {}
        : { webContentsId: ctx.webContentsId })
    };
    activeReviews.set(operationId, entry);
    activeReviewsByOwner.set(owner, entry);
    return {
      controller,
      release: () => {
        if (activeReviews.get(operationId) === entry) {
          activeReviews.delete(operationId);
        }
        if (activeReviewsByOwner.get(owner) === entry) {
          activeReviewsByOwner.delete(owner);
        }
        ctx.signal?.removeEventListener("abort", abortFromContext);
      }
    };
  };

  bus.register("repo:hide", (req) => {
    const entry = hidden.hide(req.profileId, req.repoId);
    if (entry === null) {
      return err({ kind: "repo", code: "not_found", message: "Repository not found." });
    }
    emitEvent("repo:changed", { profileId: req.profileId, visibilityChanged: true });
    return ok(entry);
  });

  bus.register("repo:unhide", (req) => {
    const visibilityChanged = hidden.unhide(req.profileId, req.path);
    emitEvent("repo:changed", {
      profileId: req.profileId,
      ...(visibilityChanged ? { visibilityChanged: true } : {})
    });
    return ok(null);
  });

  bus.register("repo:hiddenList", (req) => ok(hidden.list(req.profileId ?? null)));

  bus.register("repo:cancelRemovalReview", (req, ctx) => {
    const operationId = req.operationId.trim();
    if (operationId === "") return ok({ cancelled: false });
    const operation = activeReviews.get(operationId);
    if (operation === undefined) return ok({ cancelled: false });
    if (
      operation.webContentsId !== undefined &&
      ctx.webContentsId !== undefined &&
      operation.webContentsId !== ctx.webContentsId
    ) {
      return ok({ cancelled: false });
    }
    operation.controller.abort({
      kind: "git",
      code: "aborted",
      message: "The repository removal review was cancelled."
    });
    return ok({ cancelled: true });
  });

  bus.register("repo:removalReview", async (req, ctx) => {
    const requestedId = req.operationId?.trim() ?? "";
    if (requestedId !== "" && activeReviews.has(requestedId)) {
      return err({
        kind: "git",
        code: "operation_in_progress",
        message: "This repository removal review is already running."
      });
    }
    const key =
      requestedId !== "" ? requestedId : `__anonymous_review_${++anonymousSeq}`;
    const { controller, release } = beginReview(key, ctx);
    try {
      return await reviewRepoRemoval(
        {
          db: deps.db,
          git: deps.git,
          signal: controller.signal,
          ...(deps.sizeWorkerModule === undefined
            ? {}
            : { sizeWorkerModule: deps.sizeWorkerModule })
        },
        req.repoId
      );
    } finally {
      release();
    }
  });

  bus.register("repo:remove", async (req) => {
    const profileId = (
      deps.db.prepare("SELECT profile_id FROM repos WHERE id = ?").get(req.repoId) as
        | { profile_id: string }
        | undefined
    )?.profile_id;
    if (profileId === undefined) {
      return err({ kind: "repo", code: "not_found", message: "Repository not found." });
    }
    const result = await executeRepoRemoval(
      {
        db: deps.db,
        git: deps.git,
        trash: deps.trash,
        lockForRemoval: (id) => deps.state.lockForRemoval(id),
        ...(deps.lockRepoForRemoval === undefined
          ? {}
          : { lockRepoForRemoval: deps.lockRepoForRemoval }),
        runWorktree: (id, op) => deps.operations.run(id, op),
        runRepository: (id, op) => deps.operations.runRepository(id, op),
        refreshRepo: async (repoId) => {
          await deps.indexer.refreshRepoWorktrees(repoId);
        },
        deleteRepo: (repoId) => deps.indexer.deleteRepo(repoId),
        onWorktreeRemoved: (worktreeId) =>
          emitEvent("worktree:removed", { worktreeId }),
        onProgress: (steps) =>
          emitEvent("repo:removalProgress", {
            operationId: req.operationId,
            profileId,
            repoId: req.repoId,
            steps
          })
      },
      {
        repoId: req.repoId,
        decisions: req.decisions,
        ...(req.confirmName === undefined ? {} : { confirmName: req.confirmName }),
        ...(req.deletePermanently === undefined
          ? {}
          : { deletePermanently: req.deletePermanently })
      }
    );
    emitEvent("repo:changed", { profileId });
    return result;
  });

  return {
    releaseWebContents: (webContentsId) => {
      for (const operation of activeReviews.values()) {
        if (operation.webContentsId !== webContentsId) continue;
        operation.controller.abort({
          kind: "git",
          code: "aborted",
          message: "The window that started this operation was closed."
        });
      }
    }
  };
}
