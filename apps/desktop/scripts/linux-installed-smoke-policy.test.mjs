import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpPolicyStore } from "@pwrgit/mcp-server/access-policy";
import { expect, it } from "vitest";
import { assertRetainedAgentRoles } from "./linux-installed-smoke-policy.mjs";

it("accepts the exact roles exposed after startup with a v0.61.3 policy", () => {
  const retainedPolicy = readFileSync(new URL("../e2e/fixtures/mcp-policy-v0.61.3.json", import.meta.url), "utf8");
  const directory = mkdtempSync(join(tmpdir(), "pwrgit-smoke-policy-"));
  try {
    const path = join(directory, "mcp-policy.json");
    writeFileSync(path, retainedPolicy);

    const policy = new McpPolicyStore(path).initialize();

    assertRetainedAgentRoles(policy.roles, retainedPolicy);
    expect(readFileSync(path, "utf8")).toBe(retainedPolicy);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
