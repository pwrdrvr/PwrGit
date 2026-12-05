import type {
  ForkStatus,
  RemoteSummary,
  RemoteTagMode,
  Repo,
  RepoRefs,
  TagSourceState,
  TagStatusPage,
  TagStatusRow,
  TagSummary,
  Worktree,
  WorktreeState
} from "@pwrgit/shared";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { WorktreeHeader } from "../../../src/renderer/src/features/graph/WorktreeHeader";
import { RepoRefsModal } from "../../../src/renderer/src/features/sidebar/RepoRefsModal";
import { RepoRefsSections } from "../../../src/renderer/src/features/sidebar/RepoRefsSections";
import "../../../src/renderer/src/styles/app.css";

/*
 * Upstream Tags After Moving On: a fork (northwind/diskhound) that moved on
 * from its original (acme-labs/diskhound), whose own release tags v1.5.0 and
 * v1.0.0 arrived with a fetch of `upstream` and sort above the fork's v0.27.x.
 *
 * `before` is what main's handlers answer (every tag, no settings); `after`
 * is upstream set to Hide. The page runs unchanged on an older checkout, so
 * the before shots come from that checkout's components.
 */

type Scene = "sidebar" | "tags" | "remotes" | "pull";
type Data = "before" | "after";

const sampledAt = "2026-12-04T15:00:00.000Z";
const headSha = "a".repeat(40);
const upstreamSha = "b".repeat(40);

const repo: Repo = {
  id: "diskhound-repo",
  name: "diskhound",
  path: "/example/diskhound",
  profileId: "demo",
  pinned: false,
  worktrees: [],
  identity: {
    host: "github",
    hostname: "github.com",
    owner: "northwind",
    name: "diskhound",
    nameWithOwner: "northwind/diskhound",
    visibility: "public",
    viewerCanPush: true,
    parent: { nameWithOwner: "acme-labs/diskhound", url: "https://github.com/acme-labs/diskhound" }
  }
};

const worktree: Worktree = {
  id: "wt-main",
  repoId: repo.id,
  path: repo.path,
  branch: "main",
  head: headSha,
  ahead: 0,
  behind: 0,
  dirty: 0,
  behindDefault: 0,
  defaultBranch: "main",
  mergedIntoDefault: false,
  divergedFromDefault: false,
  isDefaultBranch: true,
  pinned: false,
  isPrimary: true
};
repo.worktrees = [worktree];

const wtState: WorktreeState = {
  worktreeId: worktree.id,
  branch: "main",
  head: headSha,
  ahead: 0,
  behind: 0,
  dirty: 0,
  behindDefault: 0,
  defaultBranch: "main",
  mergedIntoDefault: false,
  divergedFromDefault: false,
  isDefaultBranch: true,
  hasUpstream: true,
  updatedAt: sampledAt
};

const hex = (n: number): string => n.toString(16).padStart(2, "0").repeat(20);
const tag = (name: string, n: number): TagSummary => ({
  name,
  fullName: `refs/tags/${name}`,
  kind: "annotated",
  objectId: hex(n),
  objectType: "tag",
  targetId: hex(n + 100),
  targetType: "commit"
});
const upstreamTags = [tag("v1.5.0", 1), tag("v1.0.0", 2)];
// 24 of the fork's own releases, newest first: v0.27.1 down to v0.22.0.
const ownTags = [
  ...["v0.27.1", "v0.27.0"],
  ...[26, 25, 24, 23, 22].flatMap((minor) => [3, 2, 1, 0].map((patch) => `v0.${minor}.${patch}`))
].map((name, i) => tag(name, 10 + i));
const OWN_COUNT = ownTags.length;

let data: Data = "after";
let upstreamMode: RemoteTagMode = "hide";

function remote(name: string, owner: string, patch: Partial<RemoteSummary> = {}): RemoteSummary {
  return {
    name,
    fetchUrl: `git@github.com:${owner}/diskhound.git`,
    pushUrl: `git@github.com:${owner}/diskhound.git`,
    defaultBranch: "main",
    skipFetchAll: false,
    previewBranches: [],
    branchCount: 1,
    ...patch
  };
}

function makeRefs(): RepoRefs {
  const branches: RepoRefs["branches"] = [
    {
      name: "main",
      fullName: "refs/heads/main",
      head: headSha,
      upstream: "origin/main",
      ahead: 0,
      behind: 0,
      tracking: "up_to_date",
      checkedOutWorktreeIds: [worktree.id]
    }
  ];
  if (data === "before") {
    return {
      branches,
      previewTags: [...upstreamTags, ...ownTags].slice(0, 5),
      tagCount: OWN_COUNT + upstreamTags.length,
      remotes: [remote("origin", "northwind"), remote("upstream", "acme-labs")]
    };
  }
  return {
    branches,
    previewTags: ownTags.slice(0, 5),
    tagCount: OWN_COUNT,
    tagPublisher: "origin",
    hiddenTags: { count: upstreamTags.length, remotes: ["upstream"] },
    remotes: [
      remote("origin", "northwind"),
      remote("upstream", "acme-labs", {
        tagVisibility: { mode: upstreamMode, auto: upstreamMode === "hide", tagOptSetByPwrGit: upstreamMode === "skip" },
        ...(upstreamMode === "skip" ? { tagOpt: "no-tags" as const } : {})
      })
    ]
  };
}

const published = (t: TagSummary) => ({
  remote: "origin",
  objectId: t.objectId,
  targetId: t.targetId,
  kind: "annotated" as const,
  available: true
});

function tagPage(filter: string | undefined, offset = 0, limit = 50): TagStatusPage {
  const own: TagStatusRow[] = ownTags.map((t) => ({ name: t.name, status: "same", local: t, published: published(t) }));
  const theirs: TagStatusRow[] = upstreamTags.map((t) => ({
    name: t.name,
    status: "local_only",
    local: t,
    published: null,
    ...(data === "after" ? { hiddenBy: "upstream" } : {})
  }));
  const source: TagSourceState = {
    remotes: ["origin", "upstream"],
    primary: "origin",
    chosen: false,
    tagOpt: null,
    checkedAt: new Date(Date.parse(sampledAt) - 3 * 60_000).toISOString(),
    publishedCount: OWN_COUNT,
    error: null,
    stale: false,
    ...(data === "after" ? { hidden: [{ remote: "upstream", mode: upstreamMode === "skip" ? "skip" : "hide", auto: true }] } : {})
  } as TagSourceState;
  let rows: TagStatusRow[];
  if (data === "before") rows = filter === "local_only" ? theirs : [...theirs, ...own];
  else rows = filter === "hidden" ? theirs : filter === "local_only" ? [] : own;
  return {
    rows: rows.slice(offset, offset + limit),
    total: rows.length,
    counts: {
      all: data === "before" ? OWN_COUNT + 2 : OWN_COUNT,
      differs: 0,
      keptLocal: 0,
      remoteOnly: 0,
      localOnly: data === "before" ? 2 : 0,
      ...(data === "after" ? { hidden: 2 } : {})
    },
    source
  };
}

function movedOnFork(): ForkStatus {
  return {
    branch: "main",
    head: headSha,
    source: {
      ref: "refs/remotes/upstream/main",
      label: "upstream/main",
      remote: "upstream",
      head: upstreamSha,
      ahead: 7,
      behind: 0,
      parent: "acme-labs/diskhound",
      pushBack: {
        remote: "origin",
        branch: "main",
        ref: "refs/remotes/origin/main",
        head: headSha,
        overwrites: 7,
        adds: 0
      }
    },
    tracked: {
      ref: "refs/remotes/origin/main",
      label: "origin/main",
      remote: "origin",
      head: headSha,
      ahead: 0,
      behind: 0
    },
    drift: null
  };
}

const listeners = new Map<string, Set<(payload: unknown) => void>>();
Object.assign(window, {
  pwrgit: {
    profileId: "demo",
    platform: "darwin",
    on(channel: string, handler: (payload: unknown) => void) {
      const set = listeners.get(channel) ?? new Set();
      set.add(handler);
      listeners.set(channel, set);
      return () => set.delete(handler);
    },
    async dispatch(command: string, req?: Record<string, unknown>) {
      switch (command) {
        case "repo:refs":
          return { ok: true, value: makeRefs() };
        case "repo:tagStatus":
          return {
            ok: true,
            value: tagPage(req?.["filter"] as string | undefined, Number(req?.["offset"] ?? 0), Number(req?.["limit"] ?? 50))
          };
        case "tag:refreshRemote":
          return { ok: true, value: { checked: false, source: tagPage(undefined).source } };
        case "remote:setTagVisibility": {
          upstreamMode = req?.["mode"] as RemoteTagMode;
          return { ok: true, value: { mode: upstreamMode, auto: false, tagOptSetByPwrGit: upstreamMode === "skip" } };
        }
        case "remote:noteMovedOn":
          return { ok: true, value: { changed: false } };
        case "remote:forkStatus":
          return { ok: true, value: movedOnFork() };
        case "remote:pull":
          return { ok: true, value: { stashed: false, reappliedWithConflicts: false } };
        case "remote:checkSelected":
          return { ok: true, value: { status: "checked" } };
        case "remote:activities":
          return { ok: true, value: [] };
        case "repo:getGitLfsStatus":
          return { ok: true, value: { status: { required: false, installed: true, configured: true }, becameReady: false } };
        case "repo:setup":
          return { ok: true, value: null };
        case "repo:remoteBranches":
          return { ok: true, value: { rows: [], total: 0 } };
        case "forge:hosts":
          return { ok: true, value: { hosts: [], overrides: {} } };
        case "pr:openList":
          return { ok: true, value: { forge: null, fetchedAt: null, truncated: false, entries: [], remotes: [] } };
        default:
          return { ok: false, error: { kind: "unknown", code: "not_stubbed", message: `No fixture for ${command}` } };
      }
    }
  }
});

const root = createRoot(document.getElementById("root")!);
let renderKey = 0;
let scene: Scene = "sidebar";

function renderScene(): void {
  const now = Date.parse(sampledAt);
  const modal = (tab: "tags" | "remotes") => (
    <div className="shot-frame shot-frame--remotes">
      <RepoRefsModal
        key={renderKey}
        repo={repo}
        refs={makeRefs()}
        now={now}
        initialTab={tab}
        focusedWorktree={worktree}
        onRefresh={async () => {
          renderKey += 1;
          renderScene();
        }}
        onRevealWorktree={() => undefined}
        onCreateWorktree={() => undefined}
        onClose={() => undefined}
      />
    </div>
  );
  flushSync(() => {
    root.render(
      scene === "sidebar" ? (
        <div className="shot-frame shot-frame--sidebar">
          <RepoRefsSections
            key={renderKey}
            repo={repo}
            now={now}
            focusedWorktree={worktree}
            onRevealWorktree={() => undefined}
            onCreateWorktree={() => undefined}
            onFork={() => undefined}
          />
        </div>
      ) : scene === "pull" ? (
        <div className="shot-frame shot-frame--pull">
          <WorktreeHeader key={renderKey} repo={repo} worktree={worktree} state={wtState} />
        </div>
      ) : (
        modal(scene)
      )
    );
  });
}

export const hiddenTagsHarness = {
  ready: Promise.all(
    [
      '400 11px "Geist Sans"',
      '500 11px "Geist Sans"',
      '600 12px "Geist Sans"',
      '700 13px "Geist Mono"',
      '500 10.5px "Geist Mono"'
    ].map((font) => document.fonts.load(font))
  ),
  mount(next: Scene, nextData: Data) {
    scene = next;
    data = nextData;
    upstreamMode = "hide";
    try {
      window.localStorage.clear();
    } catch {
      // A harness page; nothing to keep.
    }
    renderKey += 1;
    renderScene();
  }
};

Object.assign(window, { hiddenTagsHarness });
