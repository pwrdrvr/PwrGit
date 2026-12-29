import type {
  ConsolidationPlan,
  ConsolidationResult,
  ForkStatus,
  ProjectCardInfo,
  Repo,
  RepoRefs,
  Worktree,
  WorktreeState
} from "@pwrgit/shared";
import { useRef, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { WorktreeHeader } from "../../../src/renderer/src/features/graph/WorktreeHeader";
import { ConsolidateDialog } from "../../../src/renderer/src/features/sidebar/ConsolidateDialog";
import { ProjectCardBody } from "../../../src/renderer/src/features/sidebar/ProjectCard";
import { RepoIndex } from "../../../src/renderer/src/features/sidebar/RepoIndex";
import { RepoRefsModal } from "../../../src/renderer/src/features/sidebar/RepoRefsModal";
import "../../../src/renderer/src/styles/app.css";

// Every name, path, account and count here is contrived. The project is
// "lumen", checked out twice: once from GitHub and once from a GitLab copy.

export type Mode =
  | "cards"
  | "index"
  | "dialog-plan"
  | "dialog-blocked"
  | "dialog-diverged"
  | "dialog-receipt"
  | "pull-mirror"
  | "remotes-mirror";

const sampledAt = "2026-12-10T15:00:00.000Z";
const sha = (c: string): string => c.repeat(40);

const worktreeOf = (repoId: string, path: string, branch: string, primary: boolean): Worktree => ({
  id: `${repoId}-${branch}`,
  repoId,
  path,
  branch,
  head: sha("a"),
  ahead: 0,
  behind: 0,
  dirty: 0,
  behindDefault: 0,
  defaultBranch: "main",
  mergedIntoDefault: false,
  divergedFromDefault: false,
  isDefaultBranch: branch === "main",
  pinned: false,
  isPrimary: primary
});

const kept: Repo = {
  id: "lumen-gh",
  name: "lumen",
  path: "/Users/demo/github/lumen",
  profileId: "demo",
  pinned: false,
  rootCommit: sha("0"),
  worktrees: [],
  identity: {
    host: "github",
    hostname: "github.com",
    owner: "northwind",
    name: "lumen",
    nameWithOwner: "northwind/lumen",
    visibility: "public",
    viewerCanPush: true
  }
};
kept.worktrees = [
  worktreeOf(kept.id, kept.path, "main", true),
  worktreeOf(kept.id, "/Users/demo/github/lumen-wt/render-cache", "feat/render-cache", false),
  worktreeOf(kept.id, "/Users/demo/github/lumen-wt/docs", "docs/install", false),
  worktreeOf(kept.id, "/Users/demo/github/lumen-wt/ci", "ci/matrix", false)
];

const going: Repo = {
  id: "lumen-gl",
  name: "lumen",
  path: "/Users/demo/gitlab/lumen",
  profileId: "demo",
  pinned: false,
  rootCommit: sha("0"),
  worktrees: []
};
going.worktrees = [
  worktreeOf(going.id, going.path, "main", true),
  worktreeOf(going.id, "/Users/demo/gitlab/lumen-wt/mr-review", "mr-review", false)
];

const keptCard: ProjectCardInfo = {
  remotes: [
    {
      name: "origin",
      fetchUrl: "git@github.com:northwind/lumen.git",
      role: "origin",
      forge: { host: "github", hostname: "github.com", nameWithOwner: "northwind/lumen", url: "https://github.com/northwind/lumen" }
    },
    {
      name: "gitlab",
      fetchUrl: "git@gitlab.com:northwind/lumen.git",
      role: "mirror",
      mirrorState: { kind: "in_sync" },
      forge: { host: "gitlab", hostname: "gitlab.com", nameWithOwner: "northwind/lumen", url: "https://gitlab.com/northwind/lumen" }
    }
  ],
  checkouts: [
    {
      repoId: going.id,
      name: "lumen",
      path: going.path,
      worktrees: 2,
      relation: "contains",
      counts: { here: 214, there: 0 }
    }
  ]
};

const goingCard: ProjectCardInfo = {
  remotes: [
    {
      name: "origin",
      fetchUrl: "git@gitlab.com:northwind/lumen.git",
      role: "origin",
      forge: { host: "gitlab", hostname: "gitlab.com", nameWithOwner: "northwind/lumen", url: "https://gitlab.com/northwind/lumen" }
    }
  ],
  checkouts: [
    {
      repoId: kept.id,
      name: "lumen",
      path: kept.path,
      worktrees: 4,
      relation: "contained",
      counts: { here: 0, there: 214 }
    }
  ]
};

const divergedCard: ProjectCardInfo = {
  remotes: goingCard.remotes,
  checkouts: [{ ...goingCard.checkouts[0]!, relation: "diverged", counts: { here: 2, there: 214 } }]
};

const plan = (over: Partial<ConsolidationPlan> = {}): ConsolidationPlan => ({
  token: "t1",
  kept: { repoId: kept.id, name: "lumen", path: kept.path, worktrees: 4 },
  outgoing: { repoId: going.id, name: "lumen", path: going.path, worktrees: 2 },
  relation: "contains",
  counts: { keptAhead: 214, outgoingAhead: 0 },
  remotes: [{ name: "origin", as: "gitlab", fetchUrl: "git@gitlab.com:northwind/lumen.git", kind: "add" }],
  branches: [
    { kind: "create", name: "spike/wasm", sha: sha("b") },
    { kind: "create", name: "mr-review", sha: sha("c") },
    { kind: "create", name: "fix/tiles", sha: sha("d") },
    { kind: "rename", name: "fix/ci-cache", to: "fix/ci-cache-from-gitlab", sha: sha("e") },
    { kind: "skip", name: "main", sha: sha("f"), reason: "contained" }
  ],
  tags: 0,
  stashes: 1,
  worktrees: [
    { path: "/Users/demo/gitlab/lumen-wt/mr-review", id: "mr-review", branch: "mr-review", head: sha("c") }
  ],
  lfsObjects: 0,
  mirrorCandidate: "gitlab",
  blockers: [],
  ...over
});

const receipt: ConsolidationResult = {
  keptRepoId: kept.id,
  addedRemotes: ["gitlab"],
  createdBranches: 3,
  fastForwarded: 0,
  renamed: [{ from: "fix/ci-cache", to: "fix/ci-cache-from-gitlab" }],
  stashes: 1,
  worktrees: 1,
  trashed: true,
  mirror: "gitlab"
};

const mirrorStatus: ForkStatus = {
  branch: "main",
  head: sha("a"),
  source: {
    ref: "refs/remotes/origin/main",
    label: "origin/main",
    remote: "origin",
    head: sha("b"),
    mirror: true,
    ahead: 0,
    behind: 3,
    pushBack: null,
    syncTargets: [
      {
        remote: "gitlab",
        branch: "main",
        nameWithOwner: "northwind/lumen",
        tracked: false,
        enabled: true,
        mirror: true,
        pushBack: { remote: "gitlab", branch: "main", ref: "refs/remotes/gitlab/main", head: sha("a"), overwrites: 0, adds: 3 }
      }
    ]
  },
  tracked: {
    ref: "refs/remotes/origin/main",
    label: "origin/main",
    remote: "origin",
    head: sha("b"),
    ahead: 0,
    behind: 3
  },
  drift: null
};

const wtState: WorktreeState = {
  worktreeId: kept.worktrees[0]!.id,
  branch: "main",
  head: sha("a"),
  ahead: 0,
  behind: 3,
  dirty: 0,
  behindDefault: 0,
  defaultBranch: "main",
  mergedIntoDefault: false,
  divergedFromDefault: false,
  isDefaultBranch: true,
  hasUpstream: true,
  updatedAt: sampledAt
};

const refs: RepoRefs = {
  branches: [
    {
      name: "main",
      fullName: "refs/heads/main",
      head: sha("a"),
      upstream: "origin/main",
      ahead: 0,
      behind: 3,
      tracking: "behind",
      checkedOutWorktreeIds: [kept.worktrees[0]!.id]
    }
  ],
  previewTags: [],
  tagCount: 0,
  remotes: [
    {
      name: "origin",
      fetchUrl: "git@github.com:northwind/lumen.git",
      pushUrl: "git@github.com:northwind/lumen.git",
      defaultBranch: "main",
      skipFetchAll: false,
      previewBranches: [],
      branchCount: 12
    },
    {
      name: "gitlab",
      fetchUrl: "git@gitlab.com:northwind/lumen.git",
      pushUrl: "git@gitlab.com:northwind/lumen.git",
      defaultBranch: "main",
      skipFetchAll: false,
      previewBranches: [],
      branchCount: 4,
      mirror: true
    },
    {
      name: "backup",
      fetchUrl: "git@bitbucket.org:northwind/lumen.git",
      pushUrl: "git@bitbucket.org:northwind/lumen.git",
      defaultBranch: "main",
      skipFetchAll: false,
      previewBranches: [],
      branchCount: 1
    }
  ]
};

let mode: Mode = "cards";

Object.assign(window, {
  pwrgit: {
    profileId: "demo",
    platform: "darwin",
    on: () => () => undefined,
    async dispatch(command: string, req?: Record<string, unknown>) {
      switch (command) {
        case "repo:projectCard":
          return {
            ok: true,
            value: mode === "dialog-diverged" ? { remotes: [], checkouts: [{ ...keptCard.checkouts[0]!, relation: "diverged", counts: { here: 2, there: 214 } }] } : keptCard
          };
        case "repo:planConsolidation":
          return {
            ok: true,
            value:
              mode === "dialog-blocked"
                ? plan({
                    blockers: [
                      {
                        code: "dirty_checkout",
                        message:
                          "/Users/demo/gitlab/lumen has uncommitted or untracked changes. Commit or stash them there first: stashes come along."
                      },
                      {
                        code: "operation_in_progress",
                        message:
                          "A rebase, merge or other operation is in progress in /Users/demo/gitlab/lumen-wt/mr-review. Finish or abort it first."
                      }
                    ]
                  })
                : plan()
          };
        case "repo:consolidate":
          return { ok: true, value: receipt };
        case "remote:forkStatus":
          return { ok: true, value: mirrorStatus };
        case "remote:checkSelected":
          return { ok: true, value: { status: "checked" } };
        case "remote:activities":
          return { ok: true, value: [] };
        case "repo:getGitLfsStatus":
          return { ok: true, value: { status: { required: false }, becameReady: false } };
        case "repo:setup":
          return { ok: true, value: null };
        case "repo:remoteBranches":
          return { ok: true, value: { rows: [], total: 0 } };
        case "forge:hosts":
          return { ok: true, value: { overrides: {} } };
        case "tag:status":
          return { ok: true, value: { rows: [], total: 0, counts: { all: 0, differs: 0, localOnly: 0, remoteOnly: 0 } } };
        default:
          void req;
          return { ok: false, error: { kind: "unknown", code: "not_stubbed", message: `No fixture for ${command}` } };
      }
    }
  }
});

const root = createRoot(document.getElementById("root")!);

function Card({ label, repo, info }: { label: string; repo: Repo; info: ProjectCardInfo }) {
  return (
    <div>
      <p className="shot-label">{label}</p>
      <div className="pr-status-card project-card shot-card">
        <ProjectCardBody
          repo={repo}
          info={info}
          platform="darwin"
          onDone={() => undefined}
          onJump={() => undefined}
          onConsolidate={() => undefined}
        />
      </div>
    </div>
  );
}

function Index() {
  const listRef = useRef<HTMLDivElement>(null);
  return (
    <div className="shot-index sidebar__body">
      <RepoIndex
        groups={[
          {
            key: "__all",
            label: null,
            entries: [
              { id: "atlas", name: "atlas", containsSelection: false, pinned: false },
              { id: kept.id, name: "lumen", containsSelection: true, pinned: false, otherCheckouts: 1 },
              { id: going.id, name: "lumen", containsSelection: false, pinned: false, otherCheckouts: 1 },
              { id: "orbit", name: "orbit-docs", containsSelection: false, pinned: false },
              { id: "quill", name: "quill", containsSelection: false, pinned: false }
            ]
          }
        ]}
        listRef={listRef}
        treeId="shot-tree"
        onJump={() => undefined}
      />
      <div ref={listRef} id="shot-tree" />
    </div>
  );
}

function scene(): ReactElement {
  switch (mode) {
    case "cards":
      return (
        <div className="shot-frame">
          <Card label="On the checkout that stays" repo={kept} info={keptCard} />
          <Card label="On the checkout that goes" repo={going} info={goingCard} />
          <Card label="Diverged" repo={going} info={divergedCard} />
        </div>
      );
    case "index":
      return (
        <div className="shot-frame">
          <Index />
        </div>
      );
    case "pull-mirror":
      return (
        <div className="shot-frame shot-frame--header">
          <WorktreeHeader repo={kept} worktree={kept.worktrees[0]!} state={wtState} />
        </div>
      );
    case "remotes-mirror":
      return (
        <div className="shot-frame shot-frame--remotes">
          <RepoRefsModal
            repo={kept}
            refs={refs}
            now={Date.parse(sampledAt)}
            initialTab="remotes"
            focusedWorktree={kept.worktrees[0]!}
            onRefresh={() => undefined}
            onRevealWorktree={() => undefined}
            onCreateWorktree={() => undefined}
            onClose={() => undefined}
          />
        </div>
      );
    default:
      return (
        <div className="shot-frame shot-frame--dialog">
          <ConsolidateDialog
            key={mode}
            repo={kept}
            others={[going.id]}
            keptId={mode === "dialog-diverged" ? null : kept.id}
            platform="darwin"
            onClose={() => undefined}
            onDone={() => undefined}
          />
        </div>
      );
  }
}

export const projectMirrorsHarness = {
  ready: Promise.all(
    [
      '400 11px "Geist Sans"',
      '500 12px "Geist Sans"',
      '600 12px "Geist Sans"',
      '700 13px "Geist Sans"',
      '500 11px "Geist Mono"',
      '700 13px "Geist Mono"'
    ].map((font) => document.fonts.load(font))
  ),
  mount(next: Mode, theme: "dark" | "light" = "dark") {
    mode = next;
    if (theme === "light") document.documentElement.dataset["theme"] = "light";
    else delete document.documentElement.dataset["theme"];
    flushSync(() => root.render(scene()));
  }
};

Object.assign(window, { projectMirrorsHarness });
