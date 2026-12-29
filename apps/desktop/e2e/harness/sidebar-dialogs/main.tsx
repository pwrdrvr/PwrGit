import type {
  CloneRepository,
  DivergenceCommit,
  ForkCheckoutPreflight,
  ForkTrackingOffer,
  PushRefPlan,
  RemoteDivergence,
  RemoteResetPreview,
  RemoteSummary,
  Repo,
  RepoRefs,
  RepositorySetup,
  ResetTargets,
  TagDetails,
  TagSummary,
  Worktree
} from "@pwrgit/shared";
import { useState, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { PullDivergenceDialog } from "../../../src/renderer/src/features/graph/PullDivergenceDialog";
import { ResetToRemoteDialog } from "../../../src/renderer/src/features/graph/ResetToRemoteDialog";
import { SshRemoteRecoveryDialog } from "../../../src/renderer/src/features/graph/SshRemoteRecoveryDialog";
import { CreateTagDialog } from "../../../src/renderer/src/features/sidebar/CreateTagDialog";
import { ForkCheckoutDialog } from "../../../src/renderer/src/features/sidebar/ForkCheckoutDialog";
import { ForkTrackingRecoveryDialog } from "../../../src/renderer/src/features/sidebar/ForkTrackingRecoveryDialog";
import { PushRefsDialog } from "../../../src/renderer/src/features/sidebar/PushRefsDialog";
import { RepositorySetupSheet } from "../../../src/renderer/src/features/sidebar/RepositorySetupSheet";
import { TagDetailsDialog } from "../../../src/renderer/src/features/sidebar/TagDetailsDialog";
import { TagRemoteDialog } from "../../../src/renderer/src/features/sidebar/TagRemoteDialog";
import "../../../src/renderer/src/styles/app.css";

// Every name, path and id here is contrived. The bridge answers with canned
// Git facts, so each dialog can be walked through its steps.

export type Scene =
  | "push-refs"
  | "tag-remote"
  | "tag-details"
  | "create-tag"
  | "repository-setup"
  | "pull-divergence"
  | "reset-to-remote"
  | "ssh-recovery"
  | "fork-checkout"
  | "fork-tracking";

const NOW = Date.parse("2026-12-10T15:00:00.000Z");
const ago = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();
const sha = (c: string): string => c.repeat(40);
const noop = (): void => undefined;
const ORIGIN = "git@github.com:riverbend/lumen.git";
const UPSTREAM = "git@github.com:octo-labs/lumen.git";

const worktree: Worktree = {
  id: "lumen-main",
  repoId: "lumen",
  path: "/Users/demo/github/lumen",
  branch: "main",
  head: sha("a"),
  ahead: 2,
  behind: 3,
  dirty: 0,
  behindDefault: 0,
  defaultBranch: "main",
  mergedIntoDefault: false,
  divergedFromDefault: false,
  isDefaultBranch: true,
  pinned: false,
  isPrimary: true
};

const repo: Repo = {
  id: "lumen",
  name: "lumen",
  path: worktree.path,
  profileId: "demo",
  pinned: false,
  worktrees: [worktree]
};

const remote = (name: string, url: string): RemoteSummary => ({
  name,
  fetchUrl: url,
  pushUrl: url,
  skipFetchAll: false,
  previewBranches: [],
  branchCount: 4
});
const remotes = [remote("origin", ORIGIN), remote("upstream", UPSTREAM)];

const refs: RepoRefs = {
  branches: ["main", "feat/wick-trimmer", "fix/lamp-oil"].map((name, at) => ({
    name,
    fullName: `refs/heads/${name}`,
    head: sha("abc"[at]!),
    lastCommitAt: ago(60 * (at + 1)),
    ahead: 0,
    behind: 0,
    isDefaultBranch: name === "main"
  })) as unknown as RepoRefs["branches"],
  tags: [],
  tagCount: 0,
  remotes,
  sampledAt: ago(1)
} as unknown as RepoRefs;

const tag: TagSummary = {
  name: "v2.4.0",
  fullName: "refs/tags/v2.4.0",
  kind: "annotated",
  objectId: sha("d"),
  targetId: sha("a"),
  targetType: "commit",
  annotation: { subject: "Lumen 2.4" }
} as unknown as TagSummary;

const details: TagDetails = {
  name: tag.name,
  local: tag,
  remotes: [
    { remote: "origin", published: true, checkedAt: ago(4), value: { kind: "annotated", objectId: sha("d"), targetId: sha("a"), targetType: "commit" } },
    { remote: "upstream", published: false, checkedAt: ago(4), value: null }
  ],
  replaced: []
} as unknown as TagDetails;

const hook = (name: string, displayPath: string, calls: string) => ({
  name, path: `/Users/demo/github/lumen/${displayPath}`, displayPath, calls
});
const setup: RepositorySetup = {
  hooks: {
    directory: "/Users/demo/github/lumen/.husky/_",
    displayDirectory: ".husky/_",
    configuredPath: ".husky/_",
    origin: "file:.git/config",
    manager: "Husky",
    active: [hook("commit-msg", ".husky/commit-msg", "npx commitlint --edit"), hook("pre-commit", ".husky/pre-commit", "npx lint-staged")],
    shadowed: [hook("pre-push", ".git/hooks/pre-push", "git lfs pre-push")],
    sampleCount: 14,
    lfsShadowed: true,
    worktreeCount: 3
  },
  ignore: [
    { destination: "gitignore", path: "/Users/demo/github/lumen/.gitignore", displayPath: ".gitignore", scope: "committed · team", lines: [{ number: 1, text: "node_modules/" }, { number: 2, text: "dist/" }], content: "node_modules/\ndist/\n" },
    { destination: "exclude", path: "/Users/demo/github/lumen/.git/info/exclude", displayPath: ".git/info/exclude", scope: "this clone · 3 worktrees", lines: [{ number: 1, text: "scratch/" }], content: "scratch/\n" },
    { destination: "global", path: "/Users/demo/.config/git/ignore", displayPath: "~/.config/git/ignore", scope: "this computer", lines: [{ number: 1, text: ".DS_Store" }], content: ".DS_Store\n" }
  ],
  ghDefault: {
    status: "ambiguous",
    host: "github.com",
    repository: "octo-labs/lumen",
    remote: "upstream",
    candidates: [
      { host: "github.com", repository: "octo-labs/lumen", remotes: ["upstream"] },
      { host: "github.com", repository: "riverbend/lumen", remotes: ["origin"] }
    ],
    fix: "gh repo set-default riverbend/lumen",
    warning: "No gh default repository is set."
  }
};

const commit = (c: string, subject: string, additions: number, deletions: number): DivergenceCommit => ({
  hash: sha(c), shortHash: c.repeat(7), subject, additions, deletions
});
const mine = [commit("1", "Trim the wick before relighting", 48, 6), commit("2", "Log lamp oil level", 12, 0)];
const theirs = [
  commit("3", "Trim the wick before relighting", 48, 6),
  commit("4", "Raise the default flame height", 9, 9),
  commit("5", "Drop the soot workaround", 0, 61)
];
const aligned: RemoteDivergence["alignedCommits"] = [
  { local: mine[1]!, upstream: null, relation: "local-only" },
  { local: null, upstream: theirs[2]!, relation: "upstream-only" },
  { local: null, upstream: theirs[1]!, relation: "upstream-only" },
  { local: mine[0]!, upstream: theirs[0]!, relation: "equivalent" }
];
const divergence: RemoteDivergence = {
  branch: "main",
  head: sha("2"),
  upstream: "origin/main",
  upstreamHead: sha("5"),
  workingTreeClean: true,
  localCommits: mine,
  upstreamCommits: theirs,
  alignedCommits: aligned,
  matchingCommitSubjects: true
};

const targets: ResetTargets = {
  branch: "main",
  head: sha("2"),
  upstream: { ref: "refs/remotes/origin/main", label: "origin/main", remote: "origin", head: sha("5"), lastCommitAt: ago(90), subject: theirs[2]!.subject, ahead: 2, behind: 3 },
  defaultBranch: null,
  forkSource: null,
  branchCount: 4,
  lastFetchedAt: ago(4),
  lastFetchedRemotes: ["origin"]
};
const preview: RemoteResetPreview = {
  snapshot: { branch: "main", head: sha("2"), remoteRef: "refs/remotes/origin/main", remoteHead: sha("5") },
  leaving: mine,
  arriving: theirs,
  alignedCommits: aligned,
  dirty: 2
};

const recovery = { remote: "origin", httpsUrl: "https://github.com/riverbend/lumen.git", sshUrl: ORIGIN, pushUrlWillAlsoChange: true };

const original: CloneRepository = {
  name: "lumen",
  owner: "octo-labs",
  nameWithOwner: "octo-labs/lumen",
  visibility: "public",
  host: "github",
  hostname: "github.com",
  sshUrl: UPSTREAM,
  httpsUrl: "https://github.com/octo-labs/lumen.git",
  viewerCanPush: false,
  localPaths: []
};
const forkPreflight: ForkCheckoutPreflight = {
  fork: {
    source: original,
    target: { owner: "riverbend", name: "lumen", nameWithOwner: "riverbend/lumen" },
    upstreamChoices: [{ nameWithOwner: "octo-labs/lumen", url: "https://github.com/octo-labs/lumen" }]
  },
  origin: { url: UPSTREAM, nameWithOwner: "octo-labs/lumen" },
  protocol: "ssh",
  upstreamRemote: { name: "upstream", existing: false },
  upstreamFor: "octo-labs/lumen"
};
const forkOffer: ForkTrackingOffer = {
  branch: "main",
  upstream: "upstream/main",
  upstreamRemote: "upstream",
  target: "origin/main",
  parent: "octo-labs/lumen",
  targets: [{ remote: "origin", nameWithOwner: "riverbend/lumen", ref: "origin/main" }]
};

type Answer = (req: Record<string, unknown>) => unknown;
const answers: Record<string, Answer> = {
  "repo:setup": () => setup,
  "repo:testIgnorePath": (req) => ({ path: req["path"], ignored: true, source: ".git/info/exclude", line: 1, pattern: "scratch/" }),
  "tag:details": () => details,
  "tag:resolveCommit": () => ({ id: sha("a"), shortId: "aaaaaaa", authorName: "Mara Lindqvist", authoredAt: ago(300), subject: "Raise the default flame height", resolvedFrom: "main" }),
  "tag:planRemote": (req) => ({
    action: req["action"], remote: req["remote"], pushUrl: ORIGIN, tagName: tag.name, fullName: tag.fullName,
    localObjectId: tag.objectId, localTargetId: tag.targetId, status: req["action"] === "delete" ? "delete" : "create"
  }),
  "tag:applyRemote": () => ({ action: "push", remote: "origin", tagName: tag.name, outcome: "pushed" }),
  "remote:planPushRefs": (req) => (req["destinations"] as { remote: string; branch: string }[]).map((to, at): PushRefPlan => ({
    sourceRef: "refs/heads/main", sourceLabel: "main", sourceHead: sha("a"),
    destinationRemote: to.remote, destinationBranch: to.branch,
    ...(at === 0 ? { destinationHead: sha("b") } : {}), relation: at === 0 ? "fast_forward" : "create"
  })),
  "remote:pushRefs": (req) => (req["plans"] as PushRefPlan[]).map((plan) => ({
    destinationRemote: plan.destinationRemote, destinationBranch: plan.destinationBranch, outcome: "pushed"
  })),
  "repo:forkCheckoutPreflight": () => forkPreflight,
  "repo:forkTargets": () => [{ login: "riverbend", kind: "user", host: "github" }],
  "repo:refreshIdentities": () => ({ changed: 0, outcomes: [] }),
  "remote:inspectForkTracking": () => forkOffer,
  "remote:resetTargets": () => targets,
  "remote:inspectReset": () => preview,
  "remote:testSshRecovery": () => null
};

let held: (() => void) | null = null;
let holdChannel: string | null = null;

const dispatch = async (name: string, req: Record<string, unknown> = {}): Promise<unknown> => {
  if (name === holdChannel) {
    await new Promise<void>((resolve) => { held = resolve; });
  }
  const answer = answers[name];
  return { ok: true, value: answer === undefined ? null : answer(req) };
};
Object.assign(window, {
  pwrgit: {
    profileId: "demo",
    platform: "darwin",
    appearance: { theme: "dark", resolvedTheme: "dark" },
    dispatch,
    on: () => noop,
    getAppMenuModel: async () => [],
    popupAppMenu: noop
  }
});

function Divergence(): ReactElement {
  const [busy, setBusy] = useState<"rebase" | "reset" | null>(null);
  return (
    <PullDivergenceDialog
      divergence={divergence}
      busy={busy}
      onClose={noop}
      onRebase={() => setBusy("rebase")}
      onReset={() => setBusy("reset")}
      onResetElsewhere={noop}
    />
  );
}

function SceneView({ scene }: { scene: Scene }): ReactElement {
  switch (scene) {
    case "push-refs":
      return <PushRefsDialog repo={repo} refs={refs} onCompleted={noop} onClose={noop} />;
    case "tag-remote":
      return <TagRemoteDialog repo={repo} tag={tag} remotes={remotes} onCompleted={noop} onClose={noop} />;
    case "tag-details":
      return <TagDetailsDialog repo={repo} name={tag.name} now={NOW} onClose={noop} />;
    case "create-tag":
      return <CreateTagDialog repoId={repo.id} repoName={repo.name} initialTarget="main" onCreated={noop} onClose={noop} />;
    case "repository-setup":
      return <RepositorySetupSheet repo={repo} onClose={noop} platform="darwin" />;
    case "pull-divergence":
      return <Divergence />;
    case "reset-to-remote":
      return <ResetToRemoteDialog worktree={worktree} onClose={noop} onComplete={noop} />;
    case "fork-checkout":
      return <ForkCheckoutDialog profileId="demo" repoId={repo.id} repoName={repo.name} branch="main" onForked={noop} onClose={noop} />;
    case "fork-tracking":
      return <ForkTrackingRecoveryDialog repo={repo} worktreeId={worktree.id} entry={{ from: "pull" }} onRepaired={noop} onClose={noop} />;
    case "ssh-recovery":
      return <SshRemoteRecoveryDialog worktreeId={worktree.id} operation="pull" recovery={recovery} onClose={noop} onChanged={noop} />;
  }
}

const root = createRoot(document.getElementById("root")!);
let mounts = 0;
export const sidebarDialogs = {
  ready: document.fonts.ready.then(() => undefined),
  /** `hold` leaves that channel unanswered until `release`. */
  mount(scene: Scene, theme: "dark" | "light" = "dark", hold: string | null = null): void {
    holdChannel = hold;
    held = null;
    if (theme === "light") document.documentElement.dataset["theme"] = "light";
    else delete document.documentElement.dataset["theme"];
    mounts += 1;
    flushSync(() => root.render(<SceneView key={mounts} scene={scene} />));
  },
  release(): void {
    holdChannel = null;
    held?.();
    held = null;
  }
};
Object.assign(window, { sidebarDialogs });
