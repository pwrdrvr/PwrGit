import { randomUUID } from "node:crypto";
import checkoutSkill from "../../../../../packages/mcp-server/skills/pwrgit-checkouts/SKILL.md?raw";
import { ok, err, forgeCapabilities, type ForgeKind, type Repo, type Result } from "@pwrgit/shared";
import type { AppBackend, AppCatalog } from "@pwrgit/mcp-server";
import type { CommandBus } from "../command-bus";
import type { DB } from "../persistence/db";
import type { RepoIndexer } from "../git/repo-indexer";
import type { ProfileService } from "../profiles/profile-service";

function checkoutResult(result: Result<Repo>, hostname: string, repository: string) {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  const { id, profileId, path } = result.value;
  return { id, profileId, path, hostname, repository };
}

type Navigation = { selectedWorktreeId: string | null; visits: Record<string, number> };
export function createAppBackend(
  db: DB, profiles: ProfileService, indexer: RepoIndexer, bus: CommandBus,
  kindForHostname: (hostname: string) => ForgeKind | null
): AppBackend {
  const resolveKind = (hostname: string, hint?: ForgeKind): ForgeKind => {
    const known = kindForHostname(hostname);
    if (known && hint && known !== hint) throw new Error(`PwrGit has ${hostname} configured as ${known}.`);
    const kind = known ?? hint;
    if (!kind) throw new Error(`Specify the forge product for ${hostname}, or configure it in Settings → Forges.`);
    return kind;
  };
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
    checkouts: {
      skill: checkoutSkill,
      async clone({ repository, history, host, ...destination }, signal) {
        signal.throwIfAborted();
        return checkoutResult(await bus.dispatch("repo:clone", {
          ...destination, host: resolveKind(destination.hostname, host), operationId: randomUUID(), nameWithOwner: repository,
          ...(history ? { history } : {})
        }, { signal }), destination.hostname, repository.replace(/\.git$/i, ""));
      },
      async fork({ repository, targetOwner, targetName, host: hint, ...destination }, signal) {
        signal.throwIfAborted();
        const { hostname, profileId } = destination;
        const host = resolveKind(hostname, hint);
        if (destination.defaultBranchOnly && !forgeCapabilities(host).forkDefaultBranchOnly) {
          throw new Error(`Forking only the default branch is unsupported on ${hostname}.`);
        }
        const owners = await bus.dispatch("repo:forkTargets", { host, hostname });
        if (!owners.ok) throw new Error(owners.error.message);
        const owner = owners.value.find(candidate => targetOwner === undefined
          ? candidate.kind === "user" : candidate.login.toLowerCase() === targetOwner.toLowerCase());
        if (!owner) throw new Error(`Fork target ${targetOwner ?? "(signed-in user)"} unavailable on ${hostname}. Check the account in Settings → Forges.`);
        signal.throwIfAborted();
        const preflight = await bus.dispatch("repo:forkPreflight", {
          profileId, source: repository, host, hostname, targetOwner: owner.login,
          ...(targetName ? { targetName } : {})
        });
        if (!preflight.ok) throw new Error(preflight.error.message);
        if (preflight.value.blocked) throw new Error(preflight.value.blocked.message);
        const source = preflight.value.source.nameWithOwner;
        signal.throwIfAborted();
        return checkoutResult(await bus.dispatch("repo:fork", {
          ...destination, host, operationId: randomUUID(), source, upstream: source,
          targetName: preflight.value.target.name,
          targetOwner: owner.login, targetOwnerKind: owner.kind
        }, { signal }), hostname, preflight.value.target.nameWithOwner);
      }
    },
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
    }
  };
}
