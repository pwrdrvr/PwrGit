import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { McpAgentCapability, McpAuthorizer } from "./access-policy.js";
import { canonicalHostname } from "./remote.js";
import { registerCheckoutSkill } from "./checkout-skill.js";

const segment = "[a-zA-Z0-9_][a-zA-Z0-9_.-]*";
const projectPath = z.string().max(1000).regex(new RegExp(`^${segment}(?:/${segment}){1,7}$`));
const common = {
  profileId: z.string().min(1).max(128),
  parentPath: z.string().max(4096).refine(isAbsolute, "Choose an absolute profile root.").describe("One of the selected profile's registered roots from pwrgit_app_profiles. The repository is created directly in this folder."),
  repository: projectPath.describe("Source owner/name, including subgroups for GitLab."),
  host: z.enum(["github", "gitlab", "gitcafe"]).optional().describe("PwrGit resolves configured hostnames. Supply the product for a plain Git clone from an unconfigured instance."),
  hostname: z.string().trim().max(253).refine(value => canonicalHostname(value) !== null).transform(value => canonicalHostname(value)!).describe("Exact source hostname, such as github.com or your Enterprise host."),
  protocol: z.enum(["ssh", "https", "cli"]).default("https")
};
const cloneSchema = z.strictObject({
  ...common,
  upstream: projectPath.optional().describe("Verified parent or root repository to keep as a remote when cloning an existing fork."),
  history: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("commits"), commits: z.number().int().min(1).max(100000) }),
    z.strictObject({ kind: z.literal("days"), days: z.number().int().min(1).max(10000) })
  ]).optional().describe("Limit history on every branch. Omit for full history.")
});
const forkSchema = z.strictObject({
  ...common,
  targetOwner: z.string().max(255).regex(new RegExp(`^${segment}(?:/${segment}){0,6}$`)).optional().describe("Defaults to the signed-in user."),
  targetName: z.string().max(255).regex(new RegExp(`^${segment}$`)).optional().describe("Defaults to the source repository name."),
  defaultBranchOnly: z.boolean().optional().describe("Defaults to copying only the default branch where supported. Set false to copy all branches.")
});

type Checkout = { id: string; profileId: string; path: string; hostname: string; repository: string; warning?: string };
export type AppCheckouts = {
  skill: string;
  clone(input: z.infer<typeof cloneSchema>, signal: AbortSignal): Promise<Checkout>;
  fork(input: z.infer<typeof forkSchema>, signal: AbortSignal, authorizeWrite: () => Promise<void>): Promise<Checkout>;
};

export function registerCheckoutTools(mcp: McpServer, backend: AppCheckouts, auth: McpAuthorizer) {
  registerCheckoutSkill(mcp, backend.skill, auth);
  const authorizedParent = async (requested: string, capabilities: McpAgentCapability[]) => {
    await auth.authorize({ capabilities, repositoryPaths: [requested] });
    const parent = realpathSync.native(requested);
    await auth.authorize({ capabilities, repositoryPaths: [parent] });
    return parent;
  };
  const annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
  const result = (checkout: Checkout) => ({ structuredContent: checkout, content: [{ type: "text" as const, text: JSON.stringify(checkout) }] });
  mcp.registerTool("pwrgit_app_clone", {
    description: "Clone and index a forge repository in a profile folder. Supports shallow history and Enterprise hostnames. Requires repository.clone.",
    inputSchema: cloneSchema, annotations
  }, async (input, { signal }) => {
    const parentPath = await authorizedParent(input.parentPath, ["repository.clone"]);
    return result(await backend.clone({ ...input, parentPath }, signal));
  });
  mcp.registerTool("pwrgit_app_fork", {
    description: "Fork on the specified forge, clone into a profile folder, and keep the original as upstream. Requires forge.fork and repository.clone. A checkout failure may leave the remote fork in place.",
    inputSchema: forkSchema, annotations
  }, async (input, { signal }) => {
    const capabilities: McpAgentCapability[] = ["forge.fork", "repository.clone"];
    const parentPath = await authorizedParent(input.parentPath, capabilities);
    return result(await backend.fork({ ...input, parentPath }, signal, async () => {
      if (await authorizedParent(input.parentPath, capabilities) !== parentPath)
        throw new Error("Checkout parent changed during fork preflight.");
    }));
  });
}
