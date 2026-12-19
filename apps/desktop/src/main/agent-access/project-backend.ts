import { safeProjectUrl, type AppBackend } from "@pwrgit/mcp-server";
import type { Result } from "@pwrgit/shared";
import type { CommandBus } from "../command-bus";
import { duplicateProjects } from "../git/duplicate-index";
import { visibleRepoSql } from "../git/hidden-repos";
import type { DB } from "../persistence/db";

// Never surface command stderr (which can contain URLs or Git log output).
function unwrap<T>(result: Result<T>): T {
  if (result.ok) return result.value;
  const code = /^[a-z_]+$/.test(result.error.code) ? result.error.code : "project_command_failed";
  throw new Error(code);
}
const redact = (url: string) => safeProjectUrl(url) ? url : null;

export function createProjectBackend(db: DB, bus: CommandBus): NonNullable<AppBackend["projects"]> {
  return {
    paths(id) {
      const rows = db.prepare(`SELECT r.path, w.path AS linked FROM repos r
        LEFT JOIN worktrees w ON w.repo_id = r.id AND w.is_primary = 0
        WHERE r.id = ? AND ${visibleRepoSql("r")}`).all(id) as { path: string; linked: string | null }[];
      if (!rows.length) throw new Error("Repository unavailable.");
      return [rows[0]!.path, ...rows.flatMap(row => row.linked ? [row.linked] : [])];
    },
    duplicates: (profile, permitted) => duplicateProjects(db, profile, permitted),
    async remotes(repoId) {
      const card = unwrap(await bus.dispatch("repo:projectCard", { repoId, remotesOnly: true }));
      return card.remotes.map(remote => {
        const config = remote.configuration!;
        return {
          name: remote.name,
          role: remote.role === "other" && config.fork ? "fork" : remote.role,
          mirrorState: remote.role === "mirror" ? remote.mirrorState ?? { kind: "unfetched" } : null,
          forkSyncEligible: config.forkSyncEligible,
          forkSyncEnabled: config.forkSyncEnabled,
          tagMode: config.tagMode,
          fetchUrl: redact(remote.fetchUrl),
          pushUrls: config.pushUrls.map(redact),
          pushDiffers: config.pushUrls.some(url => url !== remote.fetchUrl)
        };
      });
    },
    async plan(input, check) {
      const { token, kept, outgoing, relation, counts, remotes, branches, tags, stashes,
        worktrees, lfsObjects, mirrorCandidate, blockers } = unwrap(await bus.dispatch("repo:planConsolidation", input, { authorizeConsolidation: check }));
      const unsafe = remotes.some(r => r.kind === "add" &&
        ![r.fetchUrl, ...(r.pushUrls ?? [])].every(safeProjectUrl));
      return {
        token, kept, outgoing, relation, counts, branches, tags, stashes, worktrees, lfsObjects, mirrorCandidate,
        blockers: unsafe ? [...blockers, {
          code: "unsupported_remote_url",
          message: "Use credential-free HTTPS or Git SSH URLs for all fetch and push destinations before consolidating."
        }] : blockers,
        remotes: remotes.map(r => ({
          name: r.name, as: r.as, kind: r.kind, fetchUrl: redact(r.fetchUrl), pushUrls: r.pushUrls?.map(redact)
        }))
      };
    },
    async consolidate(input, check) {
      return unwrap(await bus.dispatch("repo:consolidate", input, {
        async authorizeConsolidation(paths, urls) {
          if (!urls.every(safeProjectUrl)) throw new Error("Unsafe remote URL.");
          await check(paths);
        }
      }));
    },
    async remote(change) {
      switch (change.action) {
        case "add":
        case "update": {
          const { repoId, name, fetchUrl, pushUrl } = change.input;
          const endpoint = { repoId, name, fetchUrl, ...(pushUrl ? { pushUrl } : {}) };
          return unwrap(change.action === "add"
            ? await bus.dispatch("remote:add", endpoint)
            : await bus.dispatch("remote:update", { ...endpoint, originalName: change.input.originalName }));
        }
        case "remove": return unwrap(await bus.dispatch("remote:remove", change.input));
        case "setMirror": return unwrap(await bus.dispatch("remote:setMirror", change.input));
        case "setForkSyncRemote": return unwrap(await bus.dispatch("remote:setForkSyncRemote", change.input));
        case "setTagVisibility": return unwrap(await bus.dispatch("remote:setTagVisibility", change.input));
      }
    }
  };
}
