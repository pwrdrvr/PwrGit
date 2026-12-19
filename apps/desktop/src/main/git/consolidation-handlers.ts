import {
  err,
  forgeWebUrl,
  repoForkSyncEligibility,
  isForkSyncRemoteEnabled,
  mirrorSyncRemotes,
  type RepoIdentity,
  isForgeKind,
  ok,
  parseForgeRemote,
  type ForgeHostMap,
  type ProjectCardCheckout,
  type ProjectCardRemote,
  type Repo,
  type Result
} from "@pwrgit/shared";
import type { CommandBus } from "../command-bus";
import { emitEvent } from "../ipc";
import { logMain } from "../logs";
import type { DB } from "../persistence/db";
import { checkoutRelation, consolidate, planConsolidation, type ConsolidationSide } from "./consolidate";
import { NO_OPTIONAL_LOCKS, type GitExec } from "./dugite";
import { readTagVisibility } from "./tag-visibility";
import { readForkSyncPrefs, readRemoteIdentities, readMirrorRemotes, setMirrorRemote } from "./fork-sync-remotes";
import { listRemoteEndpoints } from "./git-service";
import { visibleRepoSql } from "./hidden-repos";
import type { RepoIndexer } from "./repo-indexer";
import type { WorktreeOperationQueue } from "./worktree-operation-queue";

export type ConsolidationHandlerDeps = {
  db: DB;
  git: GitExec;
  indexer: RepoIndexer;
  operations: WorktreeOperationQueue;
  trash: (path: string) => Promise<void>;
  readIdentity?: (id: string) => RepoIdentity | undefined;
  hostsForRemotes?: () => ForgeHostMap;
  /** Drain background repository checks before the outgoing one goes. */
  lockRepoForRemoval?: (repoId: string) => Promise<() => void>;
};

const notFound = { kind: "repo" as const, code: "not_found", message: "repo not found" };

function side(repo: Repo): ConsolidationSide {
  return { repoId: repo.id, name: repo.name, path: repo.path, worktrees: repo.worktrees.length };
}

export function registerConsolidationHandlers(bus: CommandBus, deps: ConsolidationHandlerDeps): void {
  const { db, git, indexer } = deps;
  const hosts = (): ForgeHostMap => deps.hostsForRemotes?.() ?? {};

  /** Two repositories of one profile, or why not. */
  const pair = (keptId: string, outgoingId: string): Result<{ kept: Repo; outgoing: Repo }> => {
    const kept = indexer.getRepo(keptId);
    const outgoing = indexer.getRepo(outgoingId);
    if (kept === null || outgoing === null) return err(notFound);
    if (kept.profileId !== outgoing.profileId || kept.id === outgoing.id) {
      return err({ kind: "validation", code: "invalid_pair", message: "Pick two checkouts in the same profile." });
    }
    return ok({ kept, outgoing });
  };

  bus.register("repo:projectCard", async (req) => {
    const repo = indexer.getRepo(req.repoId);
    if (repo === null) return err(notFound);
    const endpoints = await listRemoteEndpoints(git, repo.path);
    if (!endpoints.ok) return endpoints;
    const mirrors = readMirrorRemotes(db, repo.id);
    const prefs = readForkSyncPrefs(db, repo.id);
    const tags = readTagVisibility(db, repo.id);
    const forgeHosts = hosts();
    const eligibility = repoForkSyncEligibility(endpoints.value, {
      identity: deps.readIdentity?.(repo.id),
      remoteIdentities: readRemoteIdentities(db, repo.id),
      prefs,
      hosts: forgeHosts
    });
    const mirrorTargets = new Set(mirrorSyncRemotes(endpoints.value, mirrors, {
      sourceRemote: "origin", trackedRemote: null, hosts: forgeHosts
    }).map(target => target.remote));
    const sourceHead = await symref(git, repo.path, "origin");
    const remotes: ProjectCardRemote[] = [];
    for (const endpoint of endpoints.value) {
      const parsed = parseForgeRemote(endpoint.fetchUrl, forgeHosts);
      const role: ProjectCardRemote["role"] = endpoint.name === "origin"
        ? "origin"
        : mirrors.has(endpoint.name)
          ? "mirror"
          : endpoint.name === "upstream"
            ? "upstream"
            : "other";
      const sync = eligibility.get(endpoint.name);
      const eligible = sync?.eligible === true || mirrorTargets.has(endpoint.name);
      const entry: ProjectCardRemote = {
        configuration: {
          pushUrls: endpoint.pushUrls ?? [endpoint.pushUrl],
          fork: sync?.parent !== undefined || sync?.root !== undefined,
          forkSyncEligible: eligible,
          forkSyncEnabled: sync?.eligible ? sync.enabled
            : eligible && isForkSyncRemoteEnabled(endpoint.name, prefs, endpoints.value, forgeHosts),
          tagMode: tags.get(endpoint.name)?.mode ?? "show"
        },
        name: endpoint.name,
        fetchUrl: endpoint.fetchUrl,
        role,
        ...(parsed !== null && isForgeKind(parsed.host)
          ? {
              forge: {
                host: parsed.host,
                hostname: parsed.hostname,
                nameWithOwner: parsed.nameWithOwner,
                url: forgeWebUrl(parsed.hostname, parsed.nameWithOwner)
              }
            }
          : {})
      };
      if (role === "mirror" && sourceHead !== null) {
        entry.mirrorState = await mirrorState(git, repo.path, sourceHead, endpoint.name);
      }
      remotes.push(entry);
    }

    const checkouts: ProjectCardCheckout[] = [];
    if (!req.remotesOnly && repo.rootCommit) {
      const rows = db
        .prepare(
          `SELECT r.id FROM repos r WHERE r.profile_id = ? AND r.root_commit = ? AND r.id <> ?
             AND ${visibleRepoSql("r")}`
        )
        .all(repo.profileId, repo.rootCommit, repo.id) as { id: string }[];
      for (const row of rows) {
        const other = indexer.getRepo(row.id);
        if (other === null) continue;
        const read = await checkoutRelation(git, repo.path, other.path, true);
        checkouts.push({
          repoId: other.id,
          name: other.name,
          path: other.path,
          worktrees: other.worktrees.length,
          relation: read.relation,
          ...(read.counts === null ? {} : { counts: { here: read.counts.keptAhead, there: read.counts.outgoingAhead } })
        });
      }
    }
    return ok({ remotes, checkouts });
  });

  bus.register("repo:planConsolidation", async (req, ctx) => {
    const both = pair(req.keptRepoId, req.outgoingRepoId);
    if (!both.ok) return both;
    const planned = await planConsolidation(
      git, side(both.value.kept), side(both.value.outgoing), hosts(), ctx.authorizeConsolidation
    );
    return planned.ok ? ok(planned.value.plan) : planned;
  });

  bus.register("repo:consolidate", async (req, ctx) => {
    const both = pair(req.keptRepoId, req.outgoingRepoId);
    if (!both.ok) return both;
    const { kept, outgoing } = both.value;
    // Two repository locks, always taken in id order, so two consolidations
    // running opposite ways cannot each hold one and wait on the other.
    const [first, second] = [kept.id, outgoing.id].sort();
    let listChanged = false;
    const release = await deps.lockRepoForRemoval?.(outgoing.id);
    try {
      const result = await deps.operations.runRepository(first!, () =>
        deps.operations.runRepository(second!, () =>
          consolidate(git, side(kept), side(outgoing), req.token, { mirror: req.mirror }, {
            trash: deps.trash,
            authorize: ctx.authorizeConsolidation,
            hosts: hosts(),
            setMirror: (remote) => setMirrorRemote(db, kept.id, remote, true)
          })
        )
      );
      if (!result.ok) return result;
      if (result.value.trashed) {
        listChanged = true;
        if (outgoing.pinned && !kept.pinned) indexer.setRepoPinned(kept.id, true);
        indexer.deleteRepo(outgoing.id);
      } else {
        await indexer.refreshRepoWorktrees(outgoing.id);
      }
      await indexer.refreshRepoWorktrees(kept.id, { refreshBranches: true });
      logMain(
        "info",
        "repo",
        `consolidated ${outgoing.path} into ${kept.path}: ${result.value.worktrees} worktree(s), ` +
          `${result.value.createdBranches} new branch(es), ${result.value.renamed.length} renamed, ` +
          `${result.value.stashes} stash(es)${result.value.trashed ? ", folder to Trash" : ", folder left in place"}`
      );
      return result;
    } finally {
      release?.();
      // Removal can also transfer a pin and reorder the surviving rows.
      emitEvent("repo:changed", {
        profileId: kept.profileId,
        ...(listChanged ? {} : { repoIds: [kept.id, outgoing.id] })
      });
      emitEvent("graph:changed", { repoId: kept.id });
    }
  });
}

/** `refs/remotes/<remote>/HEAD`'s branch ref, or null. */
async function symref(git: GitExec, cwd: string, remote: string): Promise<string | null> {
  const raw = await git(["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`], cwd, NO_OPTIONAL_LOCKS);
  if (!raw.ok || raw.value.exitCode !== 0) return null;
  const ref = raw.value.stdout.trim();
  return ref.startsWith(`refs/remotes/${remote}/`) ? ref : null;
}

/** A mirror's default branch against the source's, from tracking refs alone. */
async function mirrorState(
  git: GitExec,
  cwd: string,
  sourceRef: string,
  mirror: string
): Promise<NonNullable<ProjectCardRemote["mirrorState"]>> {
  const branch = sourceRef.slice(sourceRef.indexOf("/", "refs/remotes/".length) + 1);
  const mirrorRef = (await symref(git, cwd, mirror)) ?? `refs/remotes/${mirror}/${branch}`;
  const raw = await git(
    ["rev-list", "--left-right", "--count", `${sourceRef}...${mirrorRef}`],
    cwd,
    NO_OPTIONAL_LOCKS
  );
  if (!raw.ok || raw.value.exitCode !== 0) return { kind: "unfetched" };
  const [behind, ahead] = raw.value.stdout.trim().split(/\s+/).map((n) => Number.parseInt(n, 10) || 0);
  if (ahead! > 0) return { kind: "diverged", ahead: ahead!, behind: behind! };
  if (behind! > 0) return { kind: "behind", behind: behind! };
  return { kind: "in_sync" };
}
