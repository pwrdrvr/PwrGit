import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError, PaginatedRequestSchema, RequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { McpAuthorizer } from "./access-policy.js";

export const checkoutSkillUri = "skill://pwrgit-checkouts/SKILL.md";
const list = PaginatedRequestSchema.extend({ method: z.literal("skills/list") });
const get = RequestSchema.extend({
  method: z.literal("skills/get"),
  params: z.object({ uri: z.string() })
});

export function registerCheckoutSkill(mcp: McpServer, text: string, auth: McpAuthorizer) {
  // This bundled skill has two plain, single-line frontmatter fields.
  const fields = /^---\r?\nname: (pwrgit-checkouts)\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n/.exec(text);
  if (!fields) throw new Error("Invalid bundled checkout skill frontmatter");
  const frontmatter = { name: fields[1]!, description: fields[2]! };
  const uri = checkoutSkillUri;
  const digest = "sha256:" + createHash("sha256").update(text).digest("hex");
  const skill = { uri, frontmatter, resources: [{ uri, digest, size: Buffer.byteLength(text) }] };
  const cache = { resultType: "complete", ttlMs: 0, cacheScope: "private" };
  mcp.server.registerCapabilities({ extensions: { "io.modelcontextprotocol/skills": {} } });
  mcp.server.setRequestHandler(list, async request => {
    await auth.authorize();
    if (request.params?.cursor !== undefined) throw new McpError(ErrorCode.InvalidParams, "Unknown skill cursor");
    return { ...cache, skills: [skill] };
  });
  mcp.server.setRequestHandler(get, async request => {
    await auth.authorize();
    if (request.params.uri !== uri) throw new McpError(ErrorCode.InvalidParams, "Unknown skill URI");
    return { ...cache, skill };
  });
  mcp.registerResource(frontmatter.name, uri, { description: frontmatter.description, mimeType: "text/markdown" }, async () => {
    await auth.authorize();
    return { ...cache, contents: [{ uri, mimeType: "text/markdown", text }] };
  });
}
