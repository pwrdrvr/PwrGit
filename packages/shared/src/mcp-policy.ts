export const MCP_AGENT_CAPABILITIES = [
  "repository.roots.read",
  "repository.checkout.locate",
  "repository.metadata.read",
  "repository.stack.read",
  "forge.status.read",
  "status.subscribe",
  "app.navigate",
  "repository.clone",
  "forge.fork",
  "repository.tracking.write",
  "repository.consolidate",
  "repository.remote.add",
  "repository.remote.update",
  "repository.remote.remove",
  "repository.remote.mirror",
  "repository.remote.fork-sync",
  "repository.remote.tags"
] as const;

export type McpAgentCapability = (typeof MCP_AGENT_CAPABILITIES)[number];
export type McpAgentPermissionDanger = "standard" | "sensitive";

export const MCP_AGENT_CAPABILITY_DETAILS: Record<
  McpAgentCapability,
  {
    label: string;
    detail: string;
    danger: McpAgentPermissionDanger;
  }
> = {
  "repository.clone": {
    label: "Clone repositories",
    detail: "Create and index checkouts inside authorized repository folders.",
    danger: "sensitive"
  },
  "repository.consolidate": {
    label: "Consolidate checkouts",
    detail: "Move worktrees and refs into another checkout and send the outgoing folder to Trash.",
    danger: "sensitive"
  },
  "repository.remote.add": {
    label: "Add remotes",
    detail: "Configure a new fetch and push destination.",
    danger: "sensitive"
  },
  "repository.remote.update": {
    label: "Edit remotes",
    detail: "Rename remotes and change fetch and push destinations.",
    danger: "sensitive"
  },
  "repository.remote.remove": {
    label: "Remove remotes",
    detail: "Remove remote configuration and tracking refs.",
    danger: "sensitive"
  },
  "repository.remote.mirror": {
    label: "Configure mirrors",
    detail: "Enable or disable default branch mirroring during fork sync.",
    danger: "sensitive"
  },
  "repository.remote.fork-sync": {
    label: "Configure fork sync",
    detail: "Choose which remotes receive fork sync pushes.",
    danger: "sensitive"
  },
  "repository.remote.tags": {
    label: "Configure remote tags",
    detail: "Show, hide or stop fetching a remote’s tags.",
    danger: "sensitive"
  },
  "repository.tracking.write": {
    label: "Manage watched branches",
    detail: "Choose remote branches for future fetches and safe worktree updates during Pull.",
    danger: "sensitive"
  },
  "forge.fork": {
    label: "Create forks",
    detail: "Create a remote fork using a signed-in forge account.",
    danger: "sensitive"
  },
  "repository.roots.read": {
    label: "Discover repository roots",
    detail: "Inspect bounded folders where repositories may be stored.",
    danger: "standard"
  },
  "repository.checkout.locate": {
    label: "Locate checkouts",
    detail: "Match a GitHub or GitLab identity to local checkout paths.",
    danger: "sensitive"
  },
  "repository.metadata.read": {
    label: "Read repository metadata",
    detail: "Read app repositories, recent selections, branches, worktrees, and aggregate status.",
    danger: "sensitive"
  },
  "repository.stack.read": {
    label: "Read stacked pull requests",
    detail: "Read tracked and inferred stacks and their local branch health in authorized repositories.",
    danger: "standard"
  },
  "forge.status.read": {
    label: "Read forge status",
    detail: "Use the signed-in GitHub or GitLab CLI to read PR, MR, CI, and review status.",
    danger: "sensitive"
  },
  "app.navigate": {
    label: "Navigate PwrGit",
    detail: "Open or focus authorized repositories and worktrees in PwrGit windows.",
    danger: "sensitive"
  },
  "status.subscribe": {
    label: "Subscribe to live status",
    detail: "Keep MCP status resources and subscriptions active for repository updates.",
    danger: "sensitive"
  }
};

export type McpAgentRole = {
  id: string;
  name: string;
  description: string;
  builtIn: boolean;
  permissions: McpAgentCapability[];
  /** Null permits any repository reachable through PwrGit's bounded tools. */
  repositoryRoots: string[] | null;
};

export type McpAgentSession = {
  id: string;
  name: string;
  roleId: string;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
  oauth?: { clientId: string; scopes: McpAgentCapability[] };
  consent?: { permissions: McpAgentCapability[]; repositoryRoots: string[] | null };
};

export type McpAgentPolicySnapshot = {
  protocol: "pwrgit.mcp-policy/v1";
  version: 1;
  policyFile: string;
  capabilities: Array<{
    capability: McpAgentCapability;
    label: string;
    detail: string;
    danger: McpAgentPermissionDanger;
  }>;
  roles: McpAgentRole[];
  sessions: McpAgentSession[];
};

export type McpAgentSessionCredential = {
  session: McpAgentSession;
  token: string;
  environment: {
    policyFileVariable: "PWRGIT_MCP_POLICY_FILE";
    policyFile: string;
    sessionTokenVariable: "PWRGIT_MCP_SESSION_TOKEN";
  };
};

export type McpAgentRoleInput = {
  name: string;
  description: string;
  permissions: McpAgentCapability[];
  repositoryRoots: string[] | null;
};

export type McpAgentRolePatch = Partial<McpAgentRoleInput>;

export type AgentAccessSnapshot = {
  enabled: boolean;
  listening: boolean;
  mcpUrl: string;
  executable: string;
  platform: string;
  error?: string;
};

export type AgentConsentPrompt = {
  requestId: string;
  clientName: string;
  sessionName: string;
  roles: McpAgentRole[];
};

export type AgentConsentDecision = {
  requestId: string;
  decision: "allow" | "deny";
  sessionName: string;
  roleId: string;
};
