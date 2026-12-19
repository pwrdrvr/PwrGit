import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi } from "vitest";
import { FixedMcpAuthorizer, fullAccessAuthorization, MCP_AGENT_CAPABILITIES } from "./access-policy.js";
import { createPwrGitMcpServer } from "./server.js";
import type { AppBackend } from "./app-tools.js";

const pair = { keptRepoId: "a", outgoingRepoId: "b" };
const remote = { repoId: "a", remote: "backup" };
const add = { repoId: "a", name: "backup", fetchUrl: "https://github.com/team/project.git" };
const writes = [
  ["consolidate", "repository.consolidate", { ...pair, token: "fresh" }],
  ["remote_add", "repository.remote.add", add],
  ["remote_update", "repository.remote.update", { ...add, originalName: "old" }],
  ["remote_remove", "repository.remote.remove", remote],
  ["remote_set_mirror", "repository.remote.mirror", { ...remote, mirror: true }],
  ["remote_set_fork_sync", "repository.remote.fork-sync", { ...remote, enabled: false }],
  ["remote_set_tag_visibility", "repository.remote.tags", { ...remote, mode: "skip" }]
] as const;

it("every project mutation needs its own grant, even with all other grants", async () => {
  const auth = fullAccessAuthorization();
  const mutate = vi.fn(async () => ({}));
  const backend: AppBackend = {
    catalog: vi.fn(), open: vi.fn(), refresh: vi.fn(),
    projects: {
      paths: id => ["/" + id], duplicates: () => [], remotes: async () => [],
      plan: async () => ({ token: "fresh", blockers: [], worktrees: [] }),
      consolidate: mutate, remote: mutate
    }
  };
  const server = await createPwrGitMcpServer({ appBackend: backend, authorizer: new FixedMcpAuthorizer(auth) });
  const client = new Client({ name: "project-test", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  const call = (tool: string, args: Record<string, unknown>) => client.callTool({ name: "pwrgit_app_" + tool, arguments: args });
  try {
    await server.mcp.connect(right);
    await client.connect(left);
    expect((await call("consolidate", writes[0][2])).isError).toBe(true);
    for (const [tool, scope, args] of writes) {
      for (const grants of [["repository.metadata.read"] as const, MCP_AGENT_CAPABILITIES.filter(c => c !== scope)]) {
        auth.capabilities = grants;
        expect((await call("consolidation_plan", pair)).isError).toBeFalsy();
        expect(JSON.stringify(await call(tool, args))).toContain(scope);
        expect(mutate).not.toHaveBeenCalled();
      }
      auth.capabilities = MCP_AGENT_CAPABILITIES;
      expect((await call(tool, args)).isError).toBeFalsy();
      expect(mutate).toHaveBeenCalledOnce();
      mutate.mockClear();
    }
    // A plan read cannot be reused across sessions, or to enable a
    // mirror with only consolidation access.
    await call("consolidation_plan", pair);
    const sessionId = auth.sessionId;
    auth.sessionId = "other";
    expect((await call("consolidate", writes[0][2])).isError).toBe(true);
    auth.sessionId = sessionId;
    auth.capabilities = ["repository.metadata.read", "repository.consolidate"];
    expect(JSON.stringify(await call("consolidate", { ...writes[0][2], mirror: true }))).toContain("repository.remote.mirror");
    auth.capabilities = MCP_AGENT_CAPABILITIES;
    for (const name of ["-f", "team//fork", "/fork", "team/..", "team/.hidden", "team/name.lock", "team/fork\n"]) {
      expect((await call("remote_add", { ...add, name })).isError).toBe(true);
      expect((await call("remote_remove", { ...remote, remote: name })).isError).toBe(true);
    }
    for (const url of ["https://user:secret@host/repo", "ssh://git:secret@host/repo", "https://host/repo?token=secret", "ext::command"]) {
      for (const key of ["fetchUrl", "pushUrl"]) {
        const response = await call("remote_add", { ...add, [key]: url });
        expect(response.isError).toBe(true);
        expect(JSON.stringify(response)).not.toContain("secret");
      }
    }
    expect(mutate).not.toHaveBeenCalled();
  } finally { await client.close(); await server.mcp.close(); }
});

type Projects = NonNullable<AppBackend["projects"]>;
async function exercise(projects: Projects, authorizer: FixedMcpAuthorizer,
  run: (call: (name: string, args: Record<string, unknown>) => ReturnType<Client["callTool"]>) => Promise<void>) {
  const server = await createPwrGitMcpServer({ authorizer, appBackend: {
    catalog: vi.fn(), open: vi.fn(), refresh: vi.fn(), projects
  } });
  const client = new Client({ name: "project-model", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  try {
    await server.mcp.connect(right);
    await client.connect(left);
    await run((name, args) => client.callTool({ name: "pwrgit_app_" + name, arguments: args }));
  } finally { await client.close(); await server.mcp.close(); }
}

it.each([false, true])("a late plan cannot supersede a newer review (blocked=%s)", async blocked => {
  let started!: () => void;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const consolidate = vi.fn(async () => ({}));
  let reads = 0;
  await exercise({
    paths: id => ["/" + id], duplicates: vi.fn(), remotes: vi.fn(), remote: vi.fn(), consolidate,
    async plan() {
      if (++reads === 1) {
        started();
        await delayed;
        return { token: "old", blockers: [], worktrees: [] };
      }
      return { token: "new", blockers: blocked ? ["dirty"] : [], worktrees: [] };
    }
  }, new FixedMcpAuthorizer(fullAccessAuthorization()), async call => {
    const first = call("consolidation_plan", pair);
    await ready;
    const second = await call("consolidation_plan", pair);
    release();
    expect((await first).isError).toBe(true);
    expect(second.isError).toBeFalsy();
    const attempt = await call("consolidate", { ...pair, token: blocked ? "old" : "new" });
    expect(Boolean(attempt.isError)).toBe(blocked);
    expect(consolidate).toHaveBeenCalledTimes(blocked ? 0 : 1);
  });
});

it.each([8, 16, 32])("bounds policy reloads for %i scoped checkout candidates", async count => {
  const auth = new FixedMcpAuthorizer({ ...fullAccessAuthorization(), repositoryRoots: [process.cwd()] });
  const reads = vi.spyOn(auth, "authorize");
  await exercise({
    paths: vi.fn(), remotes: vi.fn(), remote: vi.fn(), plan: vi.fn(), consolidate: vi.fn(),
    async duplicates(_profile, permitted) {
      const visible = [];
      for (let i = 0; i < count; i++) {
        if (await permitted(i % 2 ? process.cwd() : process.cwd() + "/..")) visible.push(i);
      }
      return visible;
    }
  }, auth, async call => {
    reads.mockClear();
    const result = await call("duplicate_checkouts", { profileId: "p" });
    expect(result.structuredContent).toEqual({ profileId: "p", projects: Array.from({ length: count / 2 }, (_, i) => i * 2 + 1) });
    expect(reads.mock.calls.length).toBeLessThanOrEqual(3);
  });
});
