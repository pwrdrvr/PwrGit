import { createProjectBackend } from "./project-backend";
import { createCheckoutBackend } from "./checkout-backend";
import { err, ok, type Err, type PwrGitError } from "@pwrgit/shared";
import { McpAccessError, type AppBackend, type AppCatalog } from "@pwrgit/mcp-server";
import type { CommandBus } from "../command-bus";
import type { DB } from "../persistence/db";
import type { RepoIndexer } from "../git/repo-indexer";
import type { ProfileService } from "../profiles/profile-service";

function sparseCheckoutError(error: Pick<PwrGitError, "kind" | "code" | "message">): Error {
  // Only expose typed application codes and application-authored validation
  // guidance across MCP; never relay raw Git stderr.
  const code = /^[a-z][a-z0-9_]{0,63}$/.test(error.code)
    ? error.code
    : "sparse_checkout_failed";
  if (error.kind === "validation" || error.kind === "repo") {
    return new Error(`${code}: ${error.message}`);
  }
  return new Error(
    `${code}: Sparse checkout operation failed. See the PwrGit desktop log for details.`
  );
}

function sparseAuthRejection(cause: unknown): Err<PwrGitError> {
  if (cause instanceof McpAccessError) {
    return err({
      kind: "validation",
      code: cause.code,
      message: cause.message
    });
  }
  const rawMessage = cause instanceof Error ? cause.message : String(cause);
  const prefixed = /^([a-z][a-z0-9_]{0,63}):\s*(.+)$/.exec(rawMessage);
  if (prefixed !== null) {
    return err({
      kind: "validation",
      code: prefixed[1]!,
      message: prefixed[2]!
    });
  }
  return err({
    kind: "validation",
    code: "authorization_failed",
    message: rawMessage
  });
}

type Navigation = { selectedWorktreeId: string | null; visits: Record<string, number> };
export function createAppBackend(
  db: DB, profiles: ProfileService, indexer: RepoIndexer, bus: CommandBus,
  forgeForHostname: Parameters<typeof createCheckoutBackend>[2]
): AppBackend {
  const key = (profileId: string) => `profile:${profileId}:navigation`;
  const read = (profileId: string): Navigation => {
    const row = db.prepare("SELECT value FROM app_meta WHERE key = ?").get(key(profileId)) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as Navigation : { selectedWorktreeId: null, visits: {} };
  };
  bus.register("navigation:record", request => {
    if (!profiles.get(request.profileId)) return err({ kind: "validation", code: "unknown_profile", message: "Unknown profile" });
    const known = new Set(indexer.listRepos(request.profileId).flatMap(repo => repo.worktrees.map(w => w.id)));
    if (request.selectedWorktreeId !== null && !known.has(request.selectedWorktreeId)) return err({ kind: "validation", code: "unknown_worktree", message: "Unknown worktree" });
    const state = read(request.profileId);
    // Import existing localStorage history once a profile window is opened.
    // Accept only known worktrees, finite past dates and a bounded input.
    const now = Date.now();
    for (const [id, at] of Object.entries(request.visits ?? {}).slice(0, 400)) {
      if (known.has(id) && Number.isFinite(at) && at >= 0 && at <= now) state.visits[id] = Math.max(state.visits[id] ?? 0, at);
    }
    if (request.selectedWorktreeId !== null) state.visits[request.selectedWorktreeId] = now;
    state.selectedWorktreeId = request.selectedWorktreeId;
    state.visits = Object.fromEntries(Object.entries(state.visits).filter(([id]) => known.has(id)).sort((a, b) => b[1] - a[1]).slice(0, 400));
    db.prepare("INSERT INTO app_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key(request.profileId), JSON.stringify(state));
    return ok(null);
  });
  return {
    projects: createProjectBackend(db, bus),
    checkouts: createCheckoutBackend(bus, profiles, forgeForHostname),
    catalog(): AppCatalog {
      const snapshot = profiles.snapshot();
      return {
        activeProfileId: profiles.getActiveId(),
        profiles: snapshot.profiles.map(profile => ({ id: profile.id, name: profile.name, roots: profile.roots })),
        repositories: snapshot.profiles.flatMap(profile => {
          const navigation = read(profile.id);
          return indexer.listRepos(profile.id).map(repo => ({
            id: repo.id, profileId: profile.id, name: repo.name, path: repo.path, pinned: repo.pinned,
            worktrees: repo.worktrees.map(worktree => ({
              id: worktree.id, path: worktree.path, branch: worktree.branch,
              pinned: worktree.pinned, isPrimary: worktree.isPrimary, missing: worktree.missing ?? false,
              selected: navigation.selectedWorktreeId === worktree.id,
              lastViewedAt: navigation.visits[worktree.id] === undefined ? null : new Date(navigation.visits[worktree.id]!).toISOString(),
              lastCommitAt: worktree.lastActivityAt ?? null,
              dirty: worktree.dirty, ahead: worktree.ahead, behind: worktree.behind
            }))
          }));
        })
      };
    },
    async trackedBranches(repo, query) {
      const result = await bus.dispatch("repo:trackedBranches", { repoId: repo.id, ...(query ? { query } : {}) });
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    },
    async setBranchTracking(repo, remote, branch, tracked) {
      const result = await bus.dispatch("repo:setBranchTracking", { repoId: repo.id, remote, branch, tracked });
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    },
    async stackList(repo) {
      const result = await bus.dispatch("stack:list", { repoId: repo.id, profileId: repo.profileId });
      if (!result.ok) throw new Error(result.error.message);
      return { ...result.value, stacks: result.value.stacks.filter(stack => !stack.closed) };
    },
    async open(repo, worktreeId) {
      const result = await bus.dispatch("profile:openWindow", { profileId: repo.profileId, revealRepoId: repo.id,
        ...(worktreeId ? { revealWorktreeId: worktreeId } : {}) });
      if (!result.ok) throw new Error(result.error.message);
    },
    async refresh(repo) {
      const result = await bus.dispatch("repo:refreshWorktrees", { repoId: repo.id });
      if (!result.ok) throw new Error(result.error.message);
    },
    sparseCheckout: {
      async inspect(_repo, worktree) {
        const result = await bus.dispatch("worktree:sparseInspect", {
          worktreeId: worktree.id
        });
        if (!result.ok) throw sparseCheckoutError(result.error);
        return result.value as unknown as Record<string, unknown>;
      },
      async listDirs(_repo, worktree, input) {
        const result = await bus.dispatch("worktree:sparseListDirs", {
          worktreeId: worktree.id,
          ...(input.parentDir === undefined ? {} : { parentDir: input.parentDir }),
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.limit === undefined ? {} : { limit: input.limit })
        });
        if (!result.ok) throw sparseCheckoutError(result.error);
        return result.value as unknown as Record<string, unknown>;
      },
      async plan(_repo, worktree, action) {
        const result = await bus.dispatch("worktree:sparsePlan", {
          worktreeId: worktree.id,
          action
        });
        if (!result.ok) throw sparseCheckoutError(result.error);
        return result.value as unknown as Record<string, unknown>;
      },
      async apply(_repo, worktree, input, authorizeWrite) {
        const result = await bus.dispatch(
          "worktree:sparseApply",
          {
            worktreeId: worktree.id,
            action: input.action,
            expectedFingerprint: input.expectedFingerprint,
            allowLegacyNonConeConversion: input.allowLegacyNonConeConversion,
            allowIgnoredRemoval: input.allowIgnoredRemoval
          },
          {
            authorizeSparseApply: async (liveWorktreePath) => {
              try {
                await authorizeWrite(liveWorktreePath);
                return undefined;
              } catch (cause) {
                return sparseAuthRejection(cause);
              }
            }
          }
        );
        if (!result.ok) throw sparseCheckoutError(result.error);
        return result.value as unknown as Record<string, unknown>;
      }
    }
  };
}
