import { createHash } from "node:crypto";
import { z } from "zod";
import { readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it, vi } from "vitest";
import { FixedMcpAuthorizer, fullAccessAuthorization, type McpAgentCapability } from "./access-policy.js";
import { createPwrGitMcpServer } from "./server.js";

it("dispatches a checkout exactly when its destination and required grants are in scope", async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pg-acquire-")));
  const allowed = join(root, "allowed");
  const outside = join(root, "outside");
  mkdirSync(allowed);
  mkdirSync(outside);
  const checkout = { id: "repo", profileId: "profile", path: join(allowed, "widget"), hostname: "anvil.orchid-basin.example", repository: "team/widget" };
  const clone = vi.fn().mockResolvedValue(checkout);
  const fork = vi.fn().mockResolvedValue(checkout);
  const skill = readFileSync(new URL("../skills/pwrgit-checkouts/SKILL.md", import.meta.url), "utf8");
  const backend = {
    catalog: vi.fn(), open: vi.fn(), refresh: vi.fn(),
    checkouts: { clone, fork, skill }
  };
  const capabilities: McpAgentCapability[] = [];
  const authorizer = new FixedMcpAuthorizer({ ...fullAccessAuthorization(), capabilities, repositoryRoots: [allowed] });
  const server = await createPwrGitMcpServer({ appBackend: backend, authorizer });
  const client = new Client({ name: "checkout-test", version: "1" });
  const [c, s] = InMemoryTransport.createLinkedPair();
  try {
    await server.mcp.connect(s);
    await client.connect(c);
    const uri = "skill://pwrgit-checkouts/SKILL.md";
    expect(client.getServerCapabilities()?.extensions).toEqual({ "io.modelcontextprotocol/skills": {} });
    const entry = z.object({ uri: z.string(), resources: z.array(z.object({ digest: z.string(), size: z.number(), uri: z.string() })) });
    const listed = await client.request({ method: "skills/list" }, z.object({ skills: z.array(entry) }));
    const fetched = await client.request({ method: "skills/get", params: { uri } }, z.object({ skill: entry }));
    expect(listed.skills).toEqual([fetched.skill]);
    const resource = await client.readResource({ uri });
    expect(resource.contents).toEqual([{ uri, mimeType: "text/markdown", text: skill }]);
    expect(fetched.skill.resources).toEqual([{ uri, digest: "sha256:" + createHash("sha256").update(skill).digest("hex"), size: Buffer.byteLength(skill) }]);
    const tools = (await client.listTools()).tools;
    for (const name of ["pwrgit_app_clone", "pwrgit_app_fork"]) {
      expect(tools.find(tool => tool.name === name)?.annotations).toMatchObject({ readOnlyHint: false, openWorldHint: true });
    }
    const source = { profileId: "profile", repository: "team/widget", host: "github", hostname: "anvil.orchid-basin.example", protocol: "https" };
    capabilities.push("repository.clone", "forge.fork");
    for (const extras of [
      { host: "unknown" }, { hostname: "https://bad.example/path" }, { repository: "groups/../widget" },
      { history: { kind: "commits", commits: 0 } }, { depth: 1 }, { newRoot: { path: outside } }
    ]) {
      const reply = await client.callTool({ name: "pwrgit_app_clone", arguments: { ...source, parentPath: allowed, ...extras } });
      expect(reply.isError).toBe(true);
    }
    const invalidFork = await client.callTool({ name: "pwrgit_app_fork", arguments: { ...source, parentPath: allowed, targetName: "nested/name" } });
    expect(invalidFork.isError).toBe(true);
    expect(clone).not.toHaveBeenCalled();
    expect(fork).not.toHaveBeenCalled();
    for (const canClone of [true, false]) {
      for (const canFork of [true, false]) {
        capabilities.length = 0;
        if (canClone) capabilities.push("repository.clone");
        if (canFork) capabilities.push("forge.fork");
        for (const parentPath of [allowed, outside]) {
          for (const action of ["clone", "fork"] as const) {
            clone.mockClear();
            fork.mockClear();
            const args = { ...source, parentPath, ...(action === "clone" ? { history: { kind: "commits", commits: 1 } } : { targetOwner: "research" }) };
            const result = await client.callTool({ name: "pwrgit_app_" + action, arguments: args });
            const permitted = parentPath === allowed && canClone && (action === "clone" || canFork);
            expect(result.isError === true).toBe(!permitted);
            expect(clone).toHaveBeenCalledTimes(Number(permitted && action === "clone"));
            expect(fork).toHaveBeenCalledTimes(Number(permitted && action === "fork"));
            if (permitted) {
              expect(result.structuredContent).toEqual(checkout);
              expect((action === "clone" ? clone : fork).mock.calls[0]![0]).toMatchObject(args);
            }
          }
        }
      }
    }
  } finally {
    await client.close();
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
