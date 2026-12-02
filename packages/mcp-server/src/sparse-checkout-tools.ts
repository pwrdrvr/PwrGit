import { realpathSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { McpAgentCapability, McpAuthorizer } from "./access-policy.js";
import type { AppCatalog, AppRepository, AppWorktree } from "./app-tools.js";

export type AppSparseCheckoutAction =
  | { kind: "set_cones"; directories: string[]; sparseIndex?: boolean }
  | { kind: "disable" };

export type AppSparseCheckout = {
  inspect(repo: AppRepository, worktree: AppWorktree): Promise<Record<string, unknown>>;
  listDirs(
    repo: AppRepository,
    worktree: AppWorktree,
    input: { parentDir?: string; query?: string; limit?: number }
  ): Promise<Record<string, unknown>>;
  plan(
    repo: AppRepository,
    worktree: AppWorktree,
    action: AppSparseCheckoutAction
  ): Promise<Record<string, unknown>>;
  apply(
    repo: AppRepository,
    worktree: AppWorktree,
    input: {
      action: AppSparseCheckoutAction;
      expectedFingerprint: string;
      allowLegacyNonConeConversion: boolean;
      allowIgnoredRemoval: boolean;
    },
    authorizeWrite: (liveWorktreePath: string) => Promise<void>
  ): Promise<Record<string, unknown>>;
};

const dirPathSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (value) => !/[\x00-\x1f\x7f\\]/.test(value),
    "Use forward-slash repo-relative directory paths without control characters."
  );

const sparseActionSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("set_cones"),
    directories: z
      .array(dirPathSchema)
      .max(500)
      .describe(
        "Repo-relative directories to include in cone mode. Pass [] for root files only."
      ),
    sparseIndex: z
      .boolean()
      .optional()
      .describe(
        "Enable Git sparse index when supported (defaults to true)."
      )
  }),
  z.strictObject({
    kind: z.literal("disable")
  })
]);

const inspectSchema = z.strictObject({
  repoId: z.string().min(1).max(256),
  worktreeId: z.string().min(1).max(256)
});

const listDirsSchema = z.strictObject({
  repoId: z.string().min(1).max(256),
  worktreeId: z.string().min(1).max(256),
  parentDir: dirPathSchema
    .optional()
    .describe("Repo-relative directory to expand; omit for repository root."),
  query: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(500).default(200)
});

const planSchema = z.strictObject({
  repoId: z.string().min(1).max(256),
  worktreeId: z.string().min(1).max(256),
  action: sparseActionSchema
});

const applySchema = z.strictObject({
  repoId: z.string().min(1).max(256),
  worktreeId: z.string().min(1).max(256),
  action: sparseActionSchema,
  expectedFingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/, "Supply the exact SHA-256 fingerprint returned by pwrgit_app_sparse_checkout_plan.")
    .describe("Plan fingerprint from pwrgit_app_sparse_checkout_plan. Fails with plan_stale if worktree state changed."),
  confirm: z
    .literal(true)
    .describe("Explicit mutating intent confirmation required to modify worktree files and sparse-checkout config."),
  allowLegacyNonConeConversion: z
    .boolean()
    .default(false)
    .describe("Must be true to replace an existing legacy non-cone sparse-checkout definition with cone mode."),
  allowIgnoredRemoval: z
    .boolean()
    .default(false)
    .describe("Must be true when narrowing removes hidden folders from disk that contain or may contain local gitignored files (tracked files stay in Git, but ignored files aren't stored in Git and cannot be restored once removed).")
});

const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false
} as const;

const APPLY_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false
} as const;

const READ_CAPABILITIES: readonly McpAgentCapability[] = [
  "repository.metadata.read"
];
const APPLY_CAPABILITIES: readonly McpAgentCapability[] = [
  "repository.metadata.read",
  "repository.clone"
];

export function registerSparseCheckoutTools(
  mcp: McpServer,
  sparse: AppSparseCheckout,
  getCatalog: () => Promise<AppCatalog>,
  authorizer: McpAuthorizer
) {
  const result = (value: Record<string, unknown>) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value
  });

  const authorizeTarget = async (
    repoId: string,
    worktreeId: string,
    capabilities: readonly McpAgentCapability[]
  ): Promise<{
    repo: AppRepository;
    worktree: AppWorktree;
    canonicalWorktree: string;
  }> => {
    await authorizer.authorize({ capabilities });
    const state = await getCatalog();
    const repo = state.repositories.find((candidate) => candidate.id === repoId);
    if (!repo) {
      throw new Error("Repository unavailable or outside the Session's scope.");
    }
    const worktree = repo.worktrees.find(
      (candidate) => candidate.id === worktreeId
    );
    if (!worktree) {
      throw new Error("Worktree unavailable or outside the Session's scope.");
    }
    if (worktree.missing) {
      throw new Error("worktree_missing: Worktree directory is missing.");
    }
    await authorizer.authorize({
      capabilities,
      repositoryPaths: [repo.path, worktree.path]
    });
    const canonicalRepo = realpathSync.native(repo.path);
    const canonicalWorktree = realpathSync.native(worktree.path);
    await authorizer.authorize({
      capabilities,
      repositoryPaths: [canonicalRepo, canonicalWorktree]
    });
    return { repo, worktree, canonicalWorktree };
  };

  mcp.registerTool(
    "pwrgit_app_sparse_checkout_inspect",
    {
      description:
        "Inspect one indexed worktree's Git sparse-checkout mode (full, cone, or legacy non_cone), active cone folders, sparse-index state, per-worktree config scope, and cheap checkout-cost evidence without scanning the tree. Requires repository.metadata.read.",
      inputSchema: inspectSchema,
      annotations: READ_ANNOTATIONS
    },
    async (input) => {
      const { repo, worktree } = await authorizeTarget(
        input.repoId,
        input.worktreeId,
        READ_CAPABILITIES
      );
      return result(await sparse.inspect(repo, worktree));
    }
  );

  mcp.registerTool(
    "pwrgit_app_sparse_checkout_list_dirs",
    {
      description:
        "List immediate child directories from a worktree's HEAD tree (one level at a time, no working-tree scan) for selecting whole sparse-checkout cones. Requires repository.metadata.read.",
      inputSchema: listDirsSchema,
      annotations: READ_ANNOTATIONS
    },
    async (input) => {
      const { repo, worktree } = await authorizeTarget(
        input.repoId,
        input.worktreeId,
        READ_CAPABILITIES
      );
      return result(
        await sparse.listDirs(repo, worktree, {
          ...(input.parentDir === undefined ? {} : { parentDir: input.parentDir }),
          ...(input.query === undefined ? {} : { query: input.query }),
          limit: input.limit
        })
      );
    }
  );

  mcp.registerTool(
    "pwrgit_app_sparse_checkout_plan",
    {
      description:
        "Review changing a single worktree's sparse-checkout cones (set_cones) or restoring a full checkout (disable) without modifying disk or Git config. Reports blockers, dirty/untracked/staged regions outside target cones, ignored-file deletion risk, legacy non-cone patterns, tradeoffs, and the plan fingerprint required by apply. Requires repository.metadata.read.",
      inputSchema: planSchema,
      annotations: READ_ANNOTATIONS
    },
    async (input) => {
      const { repo, worktree } = await authorizeTarget(
        input.repoId,
        input.worktreeId,
        READ_CAPABILITIES
      );
      const action: AppSparseCheckoutAction =
        input.action.kind === "disable"
          ? { kind: "disable" }
          : {
              kind: "set_cones",
              directories: input.action.directories,
              ...(input.action.sparseIndex === undefined
                ? {}
                : { sparseIndex: input.action.sparseIndex })
            };
      return result(await sparse.plan(repo, worktree, action));
    }
  );

  mcp.registerTool(
    "pwrgit_app_sparse_checkout_apply",
    {
      description:
        "Apply a reviewed sparse-checkout cone change or restore full checkout to one worktree (scoped via per-worktree Git config; sibling worktrees are untouched). Requires repository.metadata.read, repository.clone, confirm: true, and a fresh expectedFingerprint from pwrgit_app_sparse_checkout_plan. Legacy non-cone replacement and ignored-file deletion require explicit opt-in flags.",
      inputSchema: applySchema,
      annotations: APPLY_ANNOTATIONS
    },
    async (input) => {
      const { repo, worktree, canonicalWorktree } = await authorizeTarget(
        input.repoId,
        input.worktreeId,
        APPLY_CAPABILITIES
      );
      const action: AppSparseCheckoutAction =
        input.action.kind === "disable"
          ? { kind: "disable" }
          : {
              kind: "set_cones",
              directories: input.action.directories,
              ...(input.action.sparseIndex === undefined
                ? {}
                : { sparseIndex: input.action.sparseIndex })
            };
      return result(
        await sparse.apply(
          repo,
          worktree,
          {
            action,
            expectedFingerprint: input.expectedFingerprint,
            allowLegacyNonConeConversion: input.allowLegacyNonConeConversion,
            allowIgnoredRemoval: input.allowIgnoredRemoval
          },
          async (liveWorktreePath) => {
            await authorizer.authorize({
              capabilities: APPLY_CAPABILITIES,
              repositoryPaths: [repo.path, liveWorktreePath]
            });
            const liveCanonical = realpathSync.native(liveWorktreePath);
            if (liveCanonical !== canonicalWorktree) {
              throw new Error(
                "destination_changed: Worktree path changed during sparse-checkout authorization."
              );
            }
            await authorizer.authorize({
              capabilities: APPLY_CAPABILITIES,
              repositoryPaths: [realpathSync.native(repo.path), liveCanonical]
            });
          }
        )
      );
    }
  );
}
