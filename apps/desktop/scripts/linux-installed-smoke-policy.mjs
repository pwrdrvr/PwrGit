import assert from "node:assert/strict";

// The v0.61.3 roles keep their saved grants. Only this new role is appended.
const workspaceManager = {
  id: "builtin.workspace-manager",
  name: "PwrGit Workspace Manager",
  description: "Read status, open repositories, clone checkouts, and create forks on the forge.",
  builtIn: true,
  permissions: [
    "repository.roots.read",
    "repository.checkout.locate",
    "repository.metadata.read",
    "repository.stack.read",
    "forge.status.read",
    "status.subscribe",
    "app.navigate",
    "repository.clone",
    "forge.fork"
  ],
  repositoryRoots: null
};

export function assertRetainedAgentRoles(roles, retainedPolicy) {
  assert.deepEqual(roles, [...JSON.parse(retainedPolicy).roles, workspaceManager]);
}
