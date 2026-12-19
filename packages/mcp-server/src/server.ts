import { checkoutSkillUri } from "./checkout-skill.js";
import { registerAppTools, type AppBackend } from "./app-tools.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  ErrorCode,
  McpError,
  type CallToolResult
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { CommandRunner } from "./command.js";
import {
  discoverRepositoryRoots,
  findRepositoryCheckouts
} from "./discovery.js";
import {
  createLiveStatusLoader,
  type LiveStatusLoader
} from "./forge-status.js";
import { readRepositoryInfo } from "./git-metadata.js";
import { liveStatusCapabilities } from "./live-events.js";
import { StatusResourceRegistry } from "./status-resources.js";
import { StackResources } from "./stack-tools.js";
import {
  McpAccessError,
  PolicyFileAuthorizer,
  type McpAuthorization,
  type McpAuthorizationRequirement,
  type McpAuthorizer
} from "./access-policy.js";

import { MCP_PACKAGE_VERSION } from "./version.js";
import { limitMcpRequests } from "./request-queue.js";

export const CAPABILITY_RESOURCE_URI = "pwrgit://live-status/capabilities/v2";

export type PwrGitMcpServerOptions = {
  serverVersion?: string;
  appBackend?: AppBackend;
  supportsSubscriptions?: boolean;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  runner?: CommandRunner;
  liveStatusLoader?: LiveStatusLoader;
  authorizer?: McpAuthorizer;
};

export type PwrGitMcpServer = {
  mcp: McpServer;
  statusResources: StatusResourceRegistry;
  close: () => Promise<void>;
};

/** MCP says a tool returning `structuredContent` SHOULD also serialize it into
 * a text block, because a host that only renders `content` otherwise shows the
 * agent a sentence with no data in it. Returning the summary alone made every
 * tool here look like it answered while telling the caller nothing.
 * https://modelcontextprotocol.io/specification/2025-11-25/server/tools */
function success(value: unknown, message: string): CallToolResult {
  const structuredContent =
    value !== null && typeof value === "object"
      ? (value as Record<string, unknown>)
      : { value };
  return {
    content: [
      { type: "text", text: message },
      { type: "text", text: JSON.stringify(structuredContent) }
    ],
    structuredContent
  };
}

const readOnlyAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
} as const;

const liveWatchAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true
} as const;

export async function createPwrGitMcpServer(
  options: PwrGitMcpServerOptions = {}
): Promise<PwrGitMcpServer> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const appRoots = async (): Promise<string[] | undefined> => {
    if (!options.appBackend) return undefined;
    const catalog = await options.appBackend.catalog();
    return [...new Set([...catalog.profiles.flatMap(profile => profile.roots), ...catalog.repositories.map(repo => repo.path)])].slice(0, 32);
  };
  const authorizer = options.authorizer ?? PolicyFileAuthorizer.fromEnvironment(env);
  await requireAccess(authorizer);
  const liveStatusLoader =
    options.liveStatusLoader ?? createLiveStatusLoader(options.runner);

  const mcp = new McpServer(
    { name: "PwrGit", version: options.serverVersion ?? MCP_PACKAGE_VERSION },
    {
      instructions:
        "Use pwrgit_app_recent_repositories for recently used repositories and timestamps. Use pwrgit_app_repositories for the full app catalog, selection and cached status. Use pwrgit_app_profiles for profile roots. The running desktop owns these app tools over stdio or IPC HTTP. Filesystem discovery is a fallback, not app history. " +
        (options.appBackend?.checkouts ? `Use pwrgit_app_clone for missing local checkouts and pwrgit_app_fork to create a fork and checkout. The checkout skill is at ${checkoutSkillUri}. ` : "") +
        (options.appBackend?.projects ? "Use pwrgit_app_duplicate_checkouts and pwrgit_app_remotes to inspect projects. Read pwrgit_app_consolidation_plan before pwrgit_app_consolidate. " : "") +
        (options.appBackend?.sparseCheckout ? "Use pwrgit_app_sparse_checkout_inspect, pwrgit_app_sparse_checkout_list_dirs, and pwrgit_app_sparse_checkout_plan to inspect and review per-worktree sparse-checkout cone changes; apply only with pwrgit_app_sparse_checkout_apply using the plan fingerprint and explicit confirmation. " : "") +
        "PwrGit also provides bounded, read-only discovery of local GitHub and GitLab checkouts. " +
        "Remote credentials and changed-file paths are never returned. For live status, call pwrgit_watch_repository and read its versioned resource. " +
        "Subscribe with resources/subscribe, then re-read after notifications/resources/updated. Hosts without subscriptions must explicitly read resources on demand."
    }
  );
  limitMcpRequests(mcp.server);
  const stackResources = options.appBackend?.stackList
    ? new StackResources(mcp, options.appBackend, authorizer, options.supportsSubscriptions ?? true)
    : undefined;
  const statusResources = new StatusResourceRegistry(
    mcp,
    liveStatusLoader,
    authorizer,
    options.supportsSubscriptions ?? true,
    stackResources
  );

  mcp.registerResource(
    "pwrgit-live-status-capabilities-v2",
    CAPABILITY_RESOURCE_URI,
    {
      title: "PwrGit live status capabilities v2",
      description:
        "Capability discovery for standard MCP subscribable status resources over the approved connection.",
      mimeType: "application/json"
    },
    async (uri) => {
      const authorization = await requireAccess(authorizer, {
        capabilities: ["forge.status.read", "status.subscribe"]
      });
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: "application/json",
            text: JSON.stringify(liveStatusCapabilities(authorization, options.supportsSubscriptions ?? true))
          }
        ]
      };
    }
  );

  mcp.registerTool(
    "pwrgit_repository_roots",
    {
      title: "Discover repository roots",
      description:
        "Directory discovery only: this tool does not rank recent usage. Use pwrgit_app_recent_repositories for recently used repositories in the desktop app. Find bounded folders where this user keeps Git repositories. Uses PwrGit profile roots and indexed repos within the approved Session boundary; never selects a home directory or filesystem root automatically.",
      inputSchema: {
        roots: z
          .array(z.string().trim().min(1).max(4_096))
          .max(32)
          .optional()
          .describe("Additional absolute roots to inspect."),
        includeConventional: z
          .boolean()
          .optional()
          .describe("Include existing conventional folders such as ~/src and ~/projects (default true)."),
        maxDepth: z
          .number()
          .int()
          .min(0)
          .max(5)
          .optional()
          .describe("Maximum directory depth per root (default 4, hard maximum 5).")
      },
      annotations: readOnlyAnnotations
    },
    async (input) => {
      let authorization = await requireAccess(authorizer, {
        capabilities: ["repository.roots.read"]
      });
      if (input.roots !== undefined) {
        authorization = await requireAccess(authorizer, {
          capabilities: ["repository.roots.read"],
          repositoryPaths: input.roots
        });
      }
      const restricted = authorization.repositoryRoots !== null;
      const requestedRoots =
        input.roots ??
        (authorization.repositoryRoots === null
          ? await appRoots()
          : [...authorization.repositoryRoots]);
      const result = await discoverRepositoryRoots({
        ...(requestedRoots === undefined ? {} : { requested: requestedRoots }),
        includeConventional: restricted || options.appBackend
          ? false
          : (input.includeConventional ?? true),
        includeConfigured: !restricted && !options.appBackend,
        includeCurrentWorkspace: !restricted && !options.appBackend,
        ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
        cwd,
        env,
        ...(options.runner === undefined ? {} : { runner: options.runner })
      });
      return success(
        options.appBackend ? { ...result, appTools: {
          recentRepositories: "pwrgit_app_recent_repositories",
          allRepositories: "pwrgit_app_repositories",
          note: "These are discovery roots, not recently used repositories. Call the recent-repositories tool for lastViewedAt timestamps and usage ordering."
        } } : result,
        `PwrGit inspected ${result.roots.length} bounded repository root${result.roots.length === 1 ? "" : "s"}.`
      );
    }
  );

  mcp.registerTool(
    "pwrgit_find_checkout",
    {
      title: "Find a local checkout",
      description:
        "Locate bounded local checkouts whose credential-free remote identity matches a GitHub or GitLab repository.",
      inputSchema: {
        repository: z
          .string()
          .trim()
          .min(3)
          .max(1_000)
          .describe("owner/name, host/owner/name, or a GitHub/GitLab/GitCafe remote URL."),
        provider: z.enum(["github", "gitlab", "gitcafe"]).optional(),
        roots: z
          .array(z.string().trim().min(1).max(4_096))
          .max(32)
          .optional()
          .describe(
            "When supplied, search only these roots; otherwise use configured, workspace, and conventional candidates."
          ),
        maxDepth: z.number().int().min(0).max(5).optional(),
        maxResults: z.number().int().min(1).max(20).optional()
      },
      annotations: readOnlyAnnotations
    },
    async (input) => {
      let authorization = await requireAccess(authorizer, {
        capabilities: ["repository.checkout.locate"]
      });
      if (input.roots !== undefined) {
        authorization = await requireAccess(authorizer, {
          capabilities: ["repository.checkout.locate"],
          repositoryPaths: input.roots
        });
      }
      const roots =
        input.roots ??
        (authorization.repositoryRoots === null
          ? await appRoots()
          : [...authorization.repositoryRoots]);
      const result = await findRepositoryCheckouts({
        repository: input.repository,
        ...(input.provider === undefined ? {} : { provider: input.provider }),
        ...(roots === undefined ? {} : { roots }),
        ...(input.maxDepth === undefined ? {} : { maxDepth: input.maxDepth }),
        ...(input.maxResults === undefined ? {} : { maxResults: input.maxResults }),
        cwd,
        env,
        ...(options.runner === undefined ? {} : { runner: options.runner })
      });
      return success(
        result,
        `PwrGit found ${result.matches.length} matching checkout${result.matches.length === 1 ? "" : "s"}.`
      );
    }
  );

  mcp.registerTool(
    "pwrgit_repository_info",
    {
      title: "Inspect repository metadata",
      description:
        "Read canonical provider identity, credential-free remotes, fork/upstream evidence, the gh CLI default repository (ghDefaultRepository: what `gh pr create` targets without --repo; check it before running gh, since `ambiguous` means gh will pick the `upstream` remote), worktrees, branches, and safe aggregate status. Does not return filenames, commit messages, author data, or remote credentials.",
      inputSchema: {
        path: z
          .string()
          .trim()
          .min(1)
          .max(4_096)
          .describe("Absolute path to a repository or one of its worktrees."),
        maxWorktrees: z
          .number()
          .int()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "Worktree rows to return (default 10, hard maximum 64). Rows are ordered by attention — primary, conflicted, mid-operation, prunable or missing, dirty — and worktreeSummary always aggregates every inspected worktree."
          )
      },
      annotations: readOnlyAnnotations
    },
    async (input) => {
      await requireAccess(authorizer, {
        capabilities: ["repository.metadata.read"],
        repositoryPaths: [input.path]
      });
      const result = await readRepositoryInfo(
        input.path,
        options.runner,
        input.maxWorktrees === undefined ? {} : { maxWorktrees: input.maxWorktrees }
      );
      const truncated = result.worktreesTruncated
        ? ` Returned the ${result.worktreesReturned} most relevant; raise maxWorktrees for more.`
        : "";
      return success(
        result,
        `PwrGit inspected ${result.worktreeCount} worktree${result.worktreeCount === 1 ? "" : "s"} for ${result.canonicalRemote?.path ?? result.repositoryPath}.${truncated}`
      );
    }
  );

  mcp.registerTool(
    "pwrgit_watch_repository",
    {
      title: "Create a live status resource",
      description:
        "Create and initially read a versioned MCP resource for normalized local, PR/MR, CI, merge-conflict, review, and PR/MR state. " +
        (options.supportsSubscriptions === false ? "Read resourceUri on demand." : "Subscribe to resourceUri with resources/subscribe and re-read after notifications/resources/updated."),
      inputSchema: {
        path: z.string().trim().min(1).max(4_096),
        intervalMs: z
          .number()
          .int()
          .min(5_000)
          .max(300_000)
          .optional()
          .describe("Polling cadence for a subscribed resource (default 15000ms).")
      },
      annotations: liveWatchAnnotations
    },
    async (input) => {
      await requireAccess(authorizer, {
        capabilities: ["forge.status.read", "status.subscribe"],
        repositoryPaths: [input.path]
      });
      const document = await statusResources.create(input.path, input.intervalMs);
      return {
        content: [
          {
            type: "text",
            text: options.supportsSubscriptions === false
              ? "PwrGit live status resource is ready. Read the attached resource on demand."
              : "PwrGit live status resource is ready. Read the attached resource, subscribe to its URI, and re-read it after notifications/resources/updated."
          },
          {
            type: "resource_link",
            uri: document.resourceUri,
            name: "PwrGit live repository status v1",
            description:
              options.supportsSubscriptions === false
                ? "Read this resource on demand for current status."
                : "Subscribe with resources/subscribe, then re-read after notifications/resources/updated.",
            mimeType: "application/json"
          },
          { type: "text", text: JSON.stringify(document) }
        ],
        structuredContent: document as unknown as Record<string, unknown>
      };
    }
  );

  mcp.registerTool(
    "pwrgit_live_status_capabilities",
    {
      title: "Discover live status capabilities",
      description:
        "Describe the primary standard MCP resource-subscription path, normalized status and resource-subscription support.",
      inputSchema: {},
      annotations: readOnlyAnnotations
    },
    async () => {
      const authorization = await requireAccess(authorizer, {
        capabilities: ["forge.status.read", "status.subscribe"]
      });
      return success(
        liveStatusCapabilities(authorization, options.supportsSubscriptions ?? true),
        `PwrGit live status capabilities are readable at ${CAPABILITY_RESOURCE_URI}.`
      );
    }
  );

  if (options.appBackend) registerAppTools(mcp, options.appBackend, authorizer);

  let closed = false;
  return {
    mcp,
    statusResources,
    close: async () => {
      if (closed) return;
      closed = true;
      statusResources.close();
      stackResources?.close();
      await mcp.close().catch(() => undefined);
    }
  };
}

async function requireAccess(
  authorizer: McpAuthorizer,
  requirement: McpAuthorizationRequirement = {}
): Promise<McpAuthorization> {
  try {
    return await authorizer.authorize(requirement);
  } catch (cause) {
    if (cause instanceof McpAccessError) {
      throw new McpError(
        ErrorCode.InvalidRequest,
        `PwrGit MCP access denied (${cause.code}): ${cause.message}`
      );
    }
    throw cause;
  }
}
