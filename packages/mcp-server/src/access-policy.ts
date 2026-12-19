import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync
} from "node:fs";
import { homedir } from "node:os";
import {
  dirname,
  isAbsolute,
  posix,
  relative,
  sep,
  win32
} from "node:path";

export const MCP_POLICY_PROTOCOL = "pwrgit.mcp-policy/v1" as const;
export const MCP_POLICY_VERSION = 1 as const;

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
  { label: string; detail: string; danger: McpAgentPermissionDanger }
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
  repositoryRoots: string[] | null;
};

type McpAgentSessionRecord = {
  id: string;
  name: string;
  roleId: string;
  tokenHash: string;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
  oauth?: { clientId: string; scopes: McpAgentCapability[] };
  consent?: { permissions: McpAgentCapability[]; repositoryRoots: string[] | null };
};

export type McpAgentSession = Omit<McpAgentSessionRecord, "tokenHash">;

export type McpPolicyFile = {
  protocol: typeof MCP_POLICY_PROTOCOL;
  version: typeof MCP_POLICY_VERSION;
  roles: McpAgentRole[];
  sessions: McpAgentSessionRecord[];
};

export type McpPolicySnapshot = {
  protocol: typeof MCP_POLICY_PROTOCOL;
  version: typeof MCP_POLICY_VERSION;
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

export type McpAgentRoleInput = {
  name: string;
  description: string;
  permissions: McpAgentCapability[];
  repositoryRoots: string[] | null;
};

export type McpAuthorization = {
  sessionId: string;
  sessionName: string;
  roleId: string;
  roleName: string;
  capabilities: readonly McpAgentCapability[];
  repositoryRoots: readonly string[] | null;
};

export type McpAuthorizationRequirement = {
  capabilities?: readonly McpAgentCapability[];
  repositoryPaths?: readonly string[];
};

export interface McpAuthorizer {
  authorize(requirement?: McpAuthorizationRequirement): Promise<McpAuthorization>;
}

export type McpAccessErrorCode =
  | "missing_session_token"
  | "policy_unavailable"
  | "invalid_policy"
  | "invalid_session"
  | "revoked_session"
  | "invalid_role"
  | "missing_capability"
  | "repository_outside_scope"
  | "invalid_input";

export class McpAccessError extends Error {
  constructor(
    readonly code: McpAccessErrorCode,
    message: string
  ) {
    super(message);
    this.name = "McpAccessError";
  }
}

// Built-in roles are persisted grants. A new entry in the capability registry
// must not change what a saved role id grants on the next relay connection.
const LIVE_STATUS_PERMISSIONS = [
  "repository.roots.read",
  "repository.checkout.locate",
  "repository.metadata.read",
  "repository.stack.read",
  "forge.status.read",
  "status.subscribe"
] as const satisfies readonly McpAgentCapability[];

const LIVE_STATUS_ROLE: McpAgentRole = {
  id: "builtin.live-status",
  name: "Live Forge Status",
  description: "Read local metadata plus PR, MR, CI, review, and live status updates.",
  builtIn: true,
  permissions: [...LIVE_STATUS_PERMISSIONS],
  repositoryRoots: null
};

const APP_OPERATOR_ROLE: McpAgentRole = {
  id: "builtin.app-operator",
  name: "PwrGit Workspace Control",
  description: "Read app repositories and status, and open authorized repositories in PwrGit. Does not grant Git mutations.",
  builtIn: true,
  permissions: [...LIVE_STATUS_PERMISSIONS, "app.navigate"],
  repositoryRoots: null
};

export const BUILT_IN_MCP_ROLES = [
  {
    id: "builtin.discovery",
    name: "Repository Discovery",
    description: "Find bounded repository roots and locate matching checkouts.",
    builtIn: true,
    permissions: ["repository.roots.read", "repository.checkout.locate"],
    repositoryRoots: null
  },
  {
    id: "builtin.local-reader",
    name: "Local Repository Reader",
    description: "Discover repositories and read safe local Git metadata and status.",
    builtIn: true,
    permissions: [
      "repository.roots.read",
      "repository.checkout.locate",
      "repository.metadata.read"
    ],
    repositoryRoots: null
  },
  LIVE_STATUS_ROLE,
  APP_OPERATOR_ROLE,
  {
    id: "builtin.workspace-manager",
    name: "PwrGit Workspace Manager",
    description: "Read status, open repositories, clone checkouts, and create forks on the forge.",
    builtIn: true,
    permissions: [...APP_OPERATOR_ROLE.permissions, "repository.clone", "forge.fork"],
    repositoryRoots: null
  }
] as const satisfies readonly McpAgentRole[];

// A relay can reconnect by role id without a prompt. Keep the exact built-ins
// shipped before stack reads so reopening a saved policy preserves that grant.
const PRE_STACK_LIVE_STATUS_PERMISSIONS: readonly McpAgentCapability[] = [
  "repository.roots.read",
  "repository.checkout.locate",
  "repository.metadata.read",
  "forge.status.read",
  "status.subscribe"
];
const PRE_STACK_APP_OPERATOR_ROLE: McpAgentRole = {
  ...APP_OPERATOR_ROLE,
  permissions: [...PRE_STACK_LIVE_STATUS_PERMISSIONS, "app.navigate"]
};
const ACCEPTED_BUILT_IN_ROLES: readonly McpAgentRole[] = [
  ...BUILT_IN_MCP_ROLES,
  { ...LIVE_STATUS_ROLE, permissions: [...PRE_STACK_LIVE_STATUS_PERMISSIONS] },
  PRE_STACK_APP_OPERATOR_ROLE
];

// Preserve room for the same number of custom roles when migrating a full policy.
const MAX_ROLES = 124 + BUILT_IN_MCP_ROLES.length;
const MAX_SESSIONS = 256;
const MAX_ROOTS = 32;
const ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const TOKEN_PREFIX = "pgmcp_";

export function defaultMcpPolicyFile(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir()
): string {
  const platformPath = platform === "win32" ? win32 : posix;
  const configured = env.PWRGIT_MCP_POLICY_FILE?.trim();
  if (configured !== undefined && configured !== "") return platformPath.resolve(configured);
  if (platform === "win32") {
    const appData = env.APPDATA?.trim();
    return platformPath.join(
      appData && appData !== "" ? appData : platformPath.join(home, "AppData", "Roaming"),
      "PwrGit",
      "mcp-policy.json"
    );
  }
  if (platform === "darwin") {
    return platformPath.join(home, "Library", "Application Support", "PwrGit", "mcp-policy.json");
  }
  const configHome = env.XDG_CONFIG_HOME?.trim();
  return platformPath.join(
    configHome && configHome !== "" ? configHome : platformPath.join(home, ".config"),
    "PwrGit",
    "mcp-policy.json"
  );
}

function tokenHash(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

function tokenHashHex(token: string): string {
  return tokenHash(token).toString("hex");
}

function isCapability(value: unknown): value is McpAgentCapability {
  return (
    typeof value === "string" &&
    (MCP_AGENT_CAPABILITIES as readonly string[]).includes(value)
  );
}

function canonicalDirectory(path: string): string {
  if (!isAbsolute(path)) {
    throw new McpAccessError("invalid_input", "repository roots must be absolute paths");
  }
  let canonical: string;
  try {
    canonical = realpathSync.native(path);
    if (!statSync(canonical).isDirectory()) throw new Error("not a directory");
  } catch {
    throw new McpAccessError("invalid_input", `repository root is not an existing directory: ${path}`);
  }
  return canonical;
}

function normalizedRoots(roots: readonly string[] | null): string[] | null {
  if (roots === null) return null;
  if (roots.length === 0 || roots.length > MAX_ROOTS) {
    throw new McpAccessError(
      "invalid_input",
      `a restricted role requires 1 to ${MAX_ROOTS} repository roots`
    );
  }
  const seen = new Set<string>();
  const output: string[] = [];
  for (const root of roots) {
    const canonical = canonicalDirectory(root);
    const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(canonical);
  }
  return output;
}

function normalizedRoleInput(input: McpAgentRoleInput): McpAgentRoleInput {
  const name = input.name.trim();
  const description = input.description.trim();
  if (name.length === 0 || name.length > 200) {
    throw new McpAccessError("invalid_input", "role name must contain 1 to 200 characters");
  }
  if (description.length > 500) {
    throw new McpAccessError("invalid_input", "role description must be 500 characters or fewer");
  }
  if (
    input.permissions.length === 0 ||
    input.permissions.length > MCP_AGENT_CAPABILITIES.length ||
    !input.permissions.every(isCapability) ||
    new Set(input.permissions).size !== input.permissions.length
  ) {
    throw new McpAccessError("invalid_input", "role permissions must be a non-empty unique capability set");
  }
  return {
    name,
    description,
    permissions: [...input.permissions],
    repositoryRoots: normalizedRoots(input.repositoryRoots)
  };
}

function publicSession(session: McpAgentSessionRecord): McpAgentSession {
  return {
    id: session.id,
    name: session.name,
    roleId: session.roleId,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    revokedAt: session.revokedAt,
    ...(session.consent ? { consent: { permissions: [...session.consent.permissions], repositoryRoots: session.consent.repositoryRoots === null ? null : [...session.consent.repositoryRoots] } } : {}),
    ...(session.oauth ? { oauth: { clientId: session.oauth.clientId, scopes: [...session.oauth.scopes] } } : {})
  };
}

function cloneRole(role: McpAgentRole): McpAgentRole {
  return {
    ...role,
    permissions: [...role.permissions],
    repositoryRoots:
      role.repositoryRoots === null ? null : [...role.repositoryRoots]
  };
}

function roleMatchesCanonical(role: McpAgentRole): boolean {
  return ACCEPTED_BUILT_IN_ROLES.some(canonical =>
    role.id === canonical.id &&
    role.name === canonical.name &&
    role.description === canonical.description &&
    role.builtIn === canonical.builtIn &&
    JSON.stringify(role.permissions) === JSON.stringify(canonical.permissions) &&
    role.repositoryRoots === null
  );
}

function parseRole(value: unknown): McpAgentRole {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new McpAccessError("invalid_policy", "policy contains an invalid role");
  }
  const role = value as Partial<McpAgentRole>;
  if (
    typeof role.id !== "string" ||
    !ID_PATTERN.test(role.id) ||
    typeof role.name !== "string" ||
    typeof role.description !== "string" ||
    typeof role.builtIn !== "boolean" ||
    !Array.isArray(role.permissions) ||
    !(role.repositoryRoots === null || Array.isArray(role.repositoryRoots))
  ) {
    throw new McpAccessError("invalid_policy", "policy contains an invalid role");
  }
  let normalized: McpAgentRoleInput;
  try {
    normalized = normalizedRoleInput({
      name: role.name,
      description: role.description,
      permissions: role.permissions as McpAgentCapability[],
      repositoryRoots: role.repositoryRoots as string[] | null
    });
  } catch (cause) {
    throw new McpAccessError(
      "invalid_policy",
      cause instanceof Error ? cause.message : "policy contains an invalid role"
    );
  }
  const parsed = { id: role.id, builtIn: role.builtIn, ...normalized };
  if (parsed.builtIn && !roleMatchesCanonical(parsed)) {
    throw new McpAccessError("invalid_policy", `built-in role ${parsed.id} does not match the canonical policy`);
  }
  if (!parsed.builtIn && parsed.id.startsWith("builtin.")) {
    throw new McpAccessError("invalid_policy", "custom roles cannot use the built-in namespace");
  }
  return parsed;
}

function parseSession(value: unknown): McpAgentSessionRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new McpAccessError("invalid_policy", "policy contains an invalid session");
  }
  const session = value as Partial<McpAgentSessionRecord>;
  if (
    typeof session.id !== "string" ||
    !ID_PATTERN.test(session.id) ||
    typeof session.name !== "string" ||
    session.name.trim().length === 0 ||
    session.name.length > 200 ||
    typeof session.roleId !== "string" ||
    !ID_PATTERN.test(session.roleId) ||
    typeof session.tokenHash !== "string" ||
    !/^[a-f0-9]{64}$/.test(session.tokenHash) ||
    typeof session.createdAt !== "string" ||
    typeof session.updatedAt !== "string" ||
    !(session.revokedAt === null || typeof session.revokedAt === "string")
  ) {
    throw new McpAccessError("invalid_policy", "policy contains an invalid session");
  }
  if (session.oauth !== undefined && (
    session.oauth === null || typeof session.oauth !== "object" ||
    typeof session.oauth.clientId !== "string" || !ID_PATTERN.test(session.oauth.clientId) ||
    !Array.isArray(session.oauth.scopes) || !session.oauth.scopes.every(isCapability)
  )) throw new McpAccessError("invalid_policy", "invalid OAuth session binding");
  if (session.consent !== undefined) {
    try {
      const ceiling = normalizedRoleInput({ name: "Native consent", description: "", ...session.consent });
      if (JSON.stringify(ceiling.permissions) !== JSON.stringify(session.consent.permissions) ||
          JSON.stringify(ceiling.repositoryRoots) !== JSON.stringify(session.consent.repositoryRoots)) throw new Error("noncanonical consent");
    } catch { throw new McpAccessError("invalid_policy", "invalid native consent ceiling"); }
  }
  return session as McpAgentSessionRecord;
}

function parsePolicy(value: unknown): McpPolicyFile {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new McpAccessError("invalid_policy", "MCP policy must be a JSON object");
  }
  const input = value as Partial<McpPolicyFile>;
  if (
    input.protocol !== MCP_POLICY_PROTOCOL ||
    input.version !== MCP_POLICY_VERSION ||
    !Array.isArray(input.roles) ||
    !Array.isArray(input.sessions) ||
    input.roles.length > MAX_ROLES ||
    input.sessions.length > MAX_SESSIONS
  ) {
    throw new McpAccessError("invalid_policy", "MCP policy protocol, version, or collection limits are invalid");
  }
  const roles = input.roles.map(parseRole);
  const sessions = input.sessions.map(parseSession);
  if (new Set(roles.map((role) => role.id)).size !== roles.length) {
    throw new McpAccessError("invalid_policy", "MCP policy contains duplicate role ids");
  }
  if (new Set(sessions.map((session) => session.id)).size !== sessions.length) {
    throw new McpAccessError("invalid_policy", "MCP policy contains duplicate session ids");
  }
  for (const canonical of BUILT_IN_MCP_ROLES) {
    if (!roles.some((role) => role.id === canonical.id)) {
      // Older v1 policies predate app navigation. Add its opt-in role without
      // adding stack access to the default relay grant on those installations.
      if (canonical.id === "builtin.app-operator") {
        roles.push(cloneRole(PRE_STACK_APP_OPERATOR_ROLE));
        continue;
      }
      if (canonical.id === "builtin.workspace-manager") {
        roles.push(cloneRole(canonical));
        continue;
      }
      throw new McpAccessError("invalid_policy", `MCP policy is missing ${canonical.id}`);
    }
  }
  return { protocol: MCP_POLICY_PROTOCOL, version: MCP_POLICY_VERSION, roles, sessions };
}

function emptyPolicy(): McpPolicyFile {
  return {
    protocol: MCP_POLICY_PROTOCOL,
    version: MCP_POLICY_VERSION,
    roles: BUILT_IN_MCP_ROLES.map(cloneRole),
    sessions: []
  };
}

function pathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function pathInside(root: string, candidate: string): boolean {
  const fromRoot = relative(pathKey(root), pathKey(candidate));
  return fromRoot === "" || (!fromRoot.startsWith(`..${sep}`) && fromRoot !== ".." && !isAbsolute(fromRoot));
}

/** Filter a batch against one policy snapshot, then reauthorize the returned paths together. */
export function permitsRepositoryPath(roots: readonly string[] | null, path: string): boolean {
  if (roots === null) return true;
  try {
    const candidate = realpathSync.native(path);
    return roots.some(root => pathInside(root, candidate));
  } catch {
    return false;
  }
}

export class McpPolicyStore {
  constructor(
    readonly filePath: string,
    private readonly now: () => Date = () => new Date()
  ) {}

  initialize(): McpPolicySnapshot {
    if (!existsSync(this.filePath)) this.write(emptyPolicy());
    return this.snapshot();
  }

  snapshot(): McpPolicySnapshot {
    const policy = this.read();
    return {
      protocol: policy.protocol,
      version: policy.version,
      policyFile: this.filePath,
      capabilities: MCP_AGENT_CAPABILITIES.map((capability) => ({
        capability,
        ...MCP_AGENT_CAPABILITY_DETAILS[capability]
      })),
      roles: policy.roles.map(cloneRole),
      sessions: policy.sessions.map(publicSession)
    };
  }

  createNativeSession(name: string, roleId: string) {
    const role = this.read().roles.find(candidate => candidate.id === roleId);
    if (!role) throw new McpAccessError("invalid_role", "approved role is unavailable");
    return this.createSession(name, roleId, undefined, {
      permissions: [...role.permissions], repositoryRoots: role.repositoryRoots === null ? null : [...role.repositoryRoots]
    });
  }

  createSession(nameInput: string, roleId: string, oauth?: McpAgentSessionRecord["oauth"], consent?: McpAgentSessionRecord["consent"]): {
    session: McpAgentSession;
    token: string;
    environment: {
      policyFileVariable: "PWRGIT_MCP_POLICY_FILE";
      policyFile: string;
      sessionTokenVariable: "PWRGIT_MCP_SESSION_TOKEN";
    };
  } {
    const policy = this.read();
    const name = nameInput.trim();
    if (name.length === 0 || name.length > 200) {
      throw new McpAccessError("invalid_input", "session name must contain 1 to 200 characters");
    }
    if (!policy.roles.some((role) => role.id === roleId)) {
      throw new McpAccessError("invalid_input", "selected role does not exist");
    }
    // Every relay connection is a Session that is revoked when it closes, so
    // revoked records pile up. Drop the longest-revoked ones to make room;
    // only active Sessions count toward the limit.
    if (policy.sessions.length >= MAX_SESSIONS) {
      const revoked = policy.sessions
        .filter((session) => session.revokedAt !== null)
        .sort((a, b) => a.revokedAt!.localeCompare(b.revokedAt!));
      const drop = new Set(revoked.slice(0, policy.sessions.length - MAX_SESSIONS + 1));
      policy.sessions = policy.sessions.filter((session) => !drop.has(session));
    }
    if (policy.sessions.length >= MAX_SESSIONS) {
      throw new McpAccessError("invalid_input", `session limit reached (${MAX_SESSIONS})`);
    }
    const timestamp = this.now().toISOString();
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const record: McpAgentSessionRecord = {
      id: `session_${randomUUID()}`,
      name,
      roleId,
      tokenHash: tokenHashHex(token),
      createdAt: timestamp,
      updatedAt: timestamp,
      revokedAt: null,
      ...(consent === undefined ? {} : { consent }),
      ...(oauth === undefined ? {} : { oauth: { clientId: oauth.clientId, scopes: [...oauth.scopes] } })
    };
    policy.sessions.push(record);
    this.write(policy);
    return {
      session: publicSession(record),
      token,
      environment: {
        policyFileVariable: "PWRGIT_MCP_POLICY_FILE",
        policyFile: this.filePath,
        sessionTokenVariable: "PWRGIT_MCP_SESSION_TOKEN"
      }
    };
  }

  revokeSession(id: string): McpAgentSession {
    const policy = this.read();
    const session = policy.sessions.find((candidate) => candidate.id === id);
    if (session === undefined) throw new McpAccessError("invalid_input", "session does not exist");
    const timestamp = this.now().toISOString();
    session.revokedAt ??= timestamp;
    session.updatedAt = timestamp;
    this.write(policy);
    return publicSession(session);
  }

  assignRole(sessionId: string, roleId: string): McpAgentSession {
    const policy = this.read();
    const session = policy.sessions.find((candidate) => candidate.id === sessionId);
    if (session === undefined) throw new McpAccessError("invalid_input", "session does not exist");
    if (!policy.roles.some((role) => role.id === roleId)) {
      throw new McpAccessError("invalid_input", "selected role does not exist");
    }
    session.roleId = roleId;
    session.updatedAt = this.now().toISOString();
    this.write(policy);
    return publicSession(session);
  }

  createRole(input: McpAgentRoleInput): McpAgentRole {
    const policy = this.read();
    if (policy.roles.length >= MAX_ROLES) {
      throw new McpAccessError("invalid_input", `role limit reached (${MAX_ROLES})`);
    }
    const normalized = normalizedRoleInput(input);
    const role: McpAgentRole = {
      id: `role_${randomUUID()}`,
      builtIn: false,
      ...normalized
    };
    policy.roles.push(role);
    this.write(policy);
    return cloneRole(role);
  }

  updateRole(id: string, patch: Partial<McpAgentRoleInput>): McpAgentRole {
    const policy = this.read();
    const role = policy.roles.find((candidate) => candidate.id === id);
    if (role === undefined) throw new McpAccessError("invalid_input", "role does not exist");
    if (role.builtIn) throw new McpAccessError("invalid_input", "built-in roles are immutable; duplicate one first");
    const normalized = normalizedRoleInput({
      name: patch.name ?? role.name,
      description: patch.description ?? role.description,
      permissions: patch.permissions ?? role.permissions,
      repositoryRoots: patch.repositoryRoots === undefined ? role.repositoryRoots : patch.repositoryRoots
    });
    Object.assign(role, normalized);
    this.write(policy);
    return cloneRole(role);
  }

  deleteRole(id: string): void {
    const policy = this.read();
    const role = policy.roles.find((candidate) => candidate.id === id);
    if (role === undefined) throw new McpAccessError("invalid_input", "role does not exist");
    if (role.builtIn) throw new McpAccessError("invalid_input", "built-in roles cannot be deleted");
    if (policy.sessions.some((session) => session.roleId === id && session.revokedAt === null)) {
      throw new McpAccessError("invalid_input", "reassign every active Session before deleting this role");
    }
    policy.roles = policy.roles.filter((candidate) => candidate.id !== id);
    this.write(policy);
  }

  authorize(token: string, requirement: McpAuthorizationRequirement = {}): McpAuthorization {
    const policy = this.read();
    const suppliedHash = tokenHash(token);
    const session = policy.sessions.find((candidate) => {
      const stored = Buffer.from(candidate.tokenHash, "hex");
      return stored.length === suppliedHash.length && timingSafeEqual(stored, suppliedHash);
    });
    if (session === undefined) throw new McpAccessError("invalid_session", "MCP session token is invalid");
    if (session.revokedAt !== null) throw new McpAccessError("revoked_session", "MCP session has been revoked");
    const role = policy.roles.find((candidate) => candidate.id === session.roleId);
    if (role === undefined) throw new McpAccessError("invalid_role", "MCP session has no valid role");
    const permissions = role.permissions.filter((capability) =>
      (session.oauth === undefined || session.oauth.scopes.includes(capability)) &&
      (session.consent === undefined || session.consent.permissions.includes(capability))
    );
    const missing = (requirement.capabilities ?? []).filter(
      (capability) => !permissions.includes(capability)
    );
    if (missing.length > 0) {
      throw new McpAccessError(
        "missing_capability",
        `MCP role does not grant: ${missing.join(", ")}`
      );
    }
    const roots = intersectRepositoryRoots(role.repositoryRoots, session.consent?.repositoryRoots ?? null);
    if (roots !== null) {
      for (const requestedPath of requirement.repositoryPaths ?? []) {
        if (!permitsRepositoryPath(roots, requestedPath)) {
          throw new McpAccessError("repository_outside_scope", "repository path is unavailable or outside the assigned role");
        }
      }
    }
    return {
      sessionId: session.id,
      sessionName: session.name,
      roleId: role.id,
      roleName: role.name,
      capabilities: [...permissions],
      repositoryRoots: roots === null ? null : [...roots]
    };
  }

  private read(): McpPolicyFile {
    let contents: string;
    try {
      contents = readFileSync(this.filePath, "utf8");
    } catch {
      throw new McpAccessError(
        "policy_unavailable",
        `MCP policy is unavailable at ${this.filePath}; create a Session in PwrGit Settings > Local Agents`
      );
    }
    try {
      return parsePolicy(JSON.parse(contents) as unknown);
    } catch (cause) {
      if (cause instanceof McpAccessError) throw cause;
      throw new McpAccessError("invalid_policy", "MCP policy is not valid JSON");
    }
  }

  private write(policy: McpPolicyFile): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(policy, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600
    });
    renameSync(temporary, this.filePath);
    if (process.platform !== "win32") chmodSync(this.filePath, 0o600);
  }
}

export class PolicyFileAuthorizer implements McpAuthorizer {
  private readonly store: McpPolicyStore;

  constructor(
    filePath: string,
    private readonly token: string
  ) {
    this.store = new McpPolicyStore(filePath);
  }

  static fromEnvironment(env: NodeJS.ProcessEnv = process.env): PolicyFileAuthorizer {
    const token = env.PWRGIT_MCP_SESSION_TOKEN?.trim();
    if (token === undefined || token === "") {
      throw new McpAccessError(
        "missing_session_token",
        "PWRGIT_MCP_SESSION_TOKEN is required; create a Session in PwrGit Settings > Local Agents"
      );
    }
    return new PolicyFileAuthorizer(defaultMcpPolicyFile(env), token);
  }

  async authorize(requirement: McpAuthorizationRequirement = {}): Promise<McpAuthorization> {
    return this.store.authorize(this.token, requirement);
  }
}

/** Explicit fixed authorization for unit/integration tests and trusted embedders. */
export class FixedMcpAuthorizer implements McpAuthorizer {
  constructor(private readonly authorization: McpAuthorization) {}

  async authorize(requirement: McpAuthorizationRequirement = {}): Promise<McpAuthorization> {
    const missing = (requirement.capabilities ?? []).filter(
      (capability) => !this.authorization.capabilities.includes(capability)
    );
    if (missing.length > 0) {
      throw new McpAccessError("missing_capability", `MCP role does not grant: ${missing.join(", ")}`);
    }
    if (this.authorization.repositoryRoots !== null) {
      for (const requestedPath of requirement.repositoryPaths ?? []) {
        const candidate = realpathSync.native(requestedPath);
        if (!this.authorization.repositoryRoots.some((root) => pathInside(root, candidate))) {
          throw new McpAccessError("repository_outside_scope", "repository path is outside the assigned role");
        }
      }
    }
    return this.authorization;
  }
}

export function fullAccessAuthorization(): McpAuthorization {
  return {
    sessionId: "session_test",
    sessionName: "Test Session",
    roleId: "builtin.live-status",
    roleName: "Live Forge Status",
    capabilities: [...MCP_AGENT_CAPABILITIES],
    repositoryRoots: null
  };
}

/** The narrower root of each overlapping pair; null is an unrestricted side. */
function intersectRepositoryRoots(current: string[] | null, ceiling: string[] | null): string[] | null {
  if (current === null) return ceiling;
  if (ceiling === null) return current;
  return [...new Set(current.flatMap(a => ceiling.flatMap(b => pathInside(a, b) ? [b] : pathInside(b, a) ? [a] : [])))];
}
