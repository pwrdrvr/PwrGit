import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { permitsRepositoryPath, type McpAgentCapability, type McpAuthorizer } from "./access-policy.js";

type Pair = { keptRepoId: string; outgoingRepoId: string };
type Endpoint = { repoId: string; name: string; fetchUrl: string; pushUrl?: string | undefined };
type Remote = { repoId: string; remote: string };
type RemoteChange =
  | { action: "add"; input: Endpoint }
  | { action: "update"; input: Endpoint & { originalName: string } }
  | { action: "remove"; input: Remote }
  | { action: "setMirror"; input: Remote & { mirror: boolean } }
  | { action: "setForkSyncRemote"; input: Remote & { enabled: boolean } }
  | { action: "setTagVisibility"; input: Remote & { mode: "show" | "hide" | "skip" } };

export type AppProjects = {
  paths(id: string): string[];
  duplicates(profileId: string, permitted: (path: string) => Promise<boolean>): Promise<unknown[]> | unknown[];
  remotes(id: string): Promise<unknown[]>;
  plan(pair: Pair, check: (paths: string[]) => Promise<void>): Promise<{ token: string; blockers: unknown[]; worktrees: { path: string }[] }>;
  consolidate(input: Pair & { token: string; mirror: boolean }, check: (paths: string[]) => Promise<void>): Promise<object>;
  remote(change: RemoteChange): Promise<unknown>;
};

const read = "repository.metadata.read";
const id = z.string().min(1);
const repo = { repoId: id };
const pair = { keptRepoId: id, outgoingRepoId: id };
// Git uses the name as both a command argument and a path under refs/remotes.
const name = z.string().min(1).refine(value =>
  !value.startsWith("-") && !value.endsWith(".") && !value.includes("..") && !value.includes("@{") &&
  !/[\s~^:?*\[\\]/u.test(value) && !/\p{Cc}/u.test(value) &&
  value.split("/").every(part => part !== "" && !part.startsWith(".") && !part.endsWith(".lock")),
  "Invalid Git remote name."
);
const remote = { ...repo, remote: name };

// Accept ordinary forge transports only. Reject userinfo, query tokens,
// fragments, control characters and remote helpers before dispatch.
export function safeProjectUrl(value: string): boolean {
  return /^(?:https?:\/\/[a-z0-9.-]+(?::[0-9]+)?\/|ssh:\/\/(?:git@)?[a-z0-9.-]+(?::[0-9]+)?\/|git@[a-z0-9.-]+:)[a-z0-9._~+/-]+$/i.test(value);
}
const url = z.string().refine(safeProjectUrl, "Supply a credential-free Git URL.");
const endpoint = { ...repo, name, fetchUrl: url, pushUrl: url.optional() };
const readonly = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
function result(value: object) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], structuredContent: { ...value } };
}

export function registerProjectTools(mcp: McpServer, backend: AppProjects, auth: McpAuthorizer) {
  const check = async (ids: string[], scopes: McpAgentCapability[] = [], extra: string[] = []) => {
    const capabilities: McpAgentCapability[] = [read, ...scopes];
    await auth.authorize({ capabilities });
    const repositoryPaths = [...ids.flatMap(id => backend.paths(id)), ...extra];
    return auth.authorize({ capabilities, repositoryPaths });
  };
  mcp.registerTool("pwrgit_app_duplicate_checkouts", {
    description: "List visible duplicate projects in one profile. Relations compare each checkout to comparedToRepoId from background indexing. Null means no comparison is available. Review a live plan before acting.",
    inputSchema: { profileId: id }, annotations: readonly
  }, async ({ profileId }) => {
    const session = await auth.authorize({ capabilities: [read] });
    const paths: string[] = [];
    const projects = await backend.duplicates(profileId, async path => {
      if (!permitsRepositoryPath(session.repositoryRoots, path)) return false;
      paths.push(path);
      return true;
    });
    await auth.authorize({ capabilities: [read], repositoryPaths: paths });
    return result({ profileId, projects });
  });
  mcp.registerTool("pwrgit_app_remotes", {
    description: "Read remote roles, mirror tracking state, sync settings, tags and credential-free destinations. No commit messages or author data.",
    inputSchema: repo, annotations: readonly
  }, async ({ repoId }) => {
    await check([repoId]);
    return result({ repoId, remotes: await backend.remotes(repoId) });
  });

  // Only an explicit, unblocked read on this connection authorizes an attempt.
  const plans = new Map<string, { token?: string }>();
  const key = (session: string, input: Pair) => JSON.stringify([session, input.keptRepoId, input.outgoingRepoId]);
  const ids = (input: Pair) => [input.keptRepoId, input.outgoingRepoId];
  mcp.registerTool("pwrgit_app_consolidation_plan", {
    description: "Review branch, remote and worktree changes, blockers and token before moving outgoingRepoId to Trash.",
    inputSchema: pair, annotations: readonly
  }, async input => {
    const session = await check(ids(input));
    // Reserve the pair before dispatch. A slow reply cannot undo a later
    // review, restore a consumed token or clear a newer pending read.
    const k = key(session.sessionId, input);
    const review: { token?: string } = {};
    plans.delete(k);
    if (plans.size >= 64) plans.delete(plans.keys().next().value!);
    plans.set(k, review);
    try {
      const plan = await backend.plan(input, async paths => { await check(ids(input), [], paths); });
      await check(ids(input), [], plan.worktrees.map(w => w.path));
      if (plans.get(k) !== review) throw new Error("Plan superseded. Use the latest review.");
      if (!plan.blockers.length) review.token = plan.token;
      return result(plan);
    } finally {
      if (!review.token && plans.get(k) === review) plans.delete(k);
    }
  });
  mcp.registerTool("pwrgit_app_consolidate", {
    description: "Apply a reviewed, unblocked plan. Moves the outgoing folder to Trash. Requires repository.consolidate and, for mirror=true, repository.remote.mirror.",
    inputSchema: { ...pair, token: id, mirror: z.boolean().default(false) }, annotations: write
  }, async input => {
    const scopes: McpAgentCapability[] = ["repository.consolidate"];
    if (input.mirror) scopes.push("repository.remote.mirror");
    const session = await check(ids(input), scopes);
    const k = key(session.sessionId, input);
    if (plans.get(k)?.token !== input.token) throw new Error("Read an unblocked consolidation plan for this pair first.");
    plans.delete(k);
    return result(await backend.consolidate(input, async paths => { await check(ids(input), scopes, paths); }));
  });

  const edit = async (scope: McpAgentCapability, change: RemoteChange) => {
    await check([change.input.repoId], [scope]);
    await backend.remote(change);
    return result({ repoId: change.input.repoId, updated: true });
  };
  mcp.registerTool("pwrgit_app_remote_add", {
    description: "Add a credential-free remote. Requires repository.remote.add.",
    inputSchema: endpoint, annotations: write
  }, input => edit("repository.remote.add", { action: "add", input }));
  mcp.registerTool("pwrgit_app_remote_update", {
    description: "Replace a remote name and URLs. Omit pushUrl to use fetchUrl. Requires repository.remote.update.",
    inputSchema: { ...endpoint, originalName: name }, annotations: write
  }, input => edit("repository.remote.update", { action: "update", input }));
  mcp.registerTool("pwrgit_app_remote_remove", {
    description: "Remove a remote and its tracking refs. Requires repository.remote.remove.",
    inputSchema: remote, annotations: write
  }, input => edit("repository.remote.remove", { action: "remove", input }));
  mcp.registerTool("pwrgit_app_remote_set_mirror", {
    description: "Set or clear a mirror. Origin, aliases and different push destinations cannot be mirrors. Requires repository.remote.mirror.",
    inputSchema: { ...remote, mirror: z.boolean() }, annotations: write
  }, input => edit("repository.remote.mirror", { action: "setMirror", input }));
  mcp.registerTool("pwrgit_app_remote_set_fork_sync", {
    description: "Enable or disable fork sync for this remote. Requires repository.remote.fork-sync.",
    inputSchema: { ...remote, enabled: z.boolean() }, annotations: write
  }, input => edit("repository.remote.fork-sync", { action: "setForkSyncRemote", input }));
  mcp.registerTool("pwrgit_app_remote_set_tag_visibility", {
    description: "Show, hide or skip fetching remote tags. Requires repository.remote.tags.",
    inputSchema: { ...remote, mode: z.enum(["show", "hide", "skip"]) }, annotations: write
  }, input => edit("repository.remote.tags", { action: "setTagVisibility", input }));
}
