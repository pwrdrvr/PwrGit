import { useState, type ReactElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  ok,
  type BranchRef,
  type Commit,
  type PartialFileDiff,
  type Repo,
  type RetrackReview,
  type StashEntry,
  type TrackingChoices,
  type TrackingOption,
  type Worktree,
  type WorktreeState
} from "@pwrgit/shared";
import "../../../src/renderer/src/styles/app.css";
import { DiffPane } from "../../../src/renderer/src/features/diff/DiffPane";
import { DiffViewer } from "../../../src/renderer/src/features/diff/DiffViewer";
import { FileInsightsPane } from "../../../src/renderer/src/features/diff/FileInsightsPane";
import { BranchFromCommitDialog } from "../../../src/renderer/src/features/graph/BranchFromCommitDialog";
import { BranchSwitcher } from "../../../src/renderer/src/features/graph/BranchSwitcher";
import { PublishBranchDialog } from "../../../src/renderer/src/features/graph/PublishBranchDialog";
import { WorktreeHeader } from "../../../src/renderer/src/features/graph/WorktreeHeader";
import { IgnoreDialog } from "../../../src/renderer/src/features/rail/IgnoreDialog";
import { Rail } from "../../../src/renderer/src/features/rail/Rail";

/**
 * The workspace's panes and dialogs, each alone against a fake preload bridge
 * whose answers can be held back. `workspace-steady.spec.ts` shows a scene,
 * holds a command, releases it, and checks that nothing a person aims at
 * moved. Every name is contrived.
 */

const NOW = Date.parse("2026-11-24T15:00:00.000Z");
const at = (hoursAgo: number): string => new Date(NOW - hoursAgo * 3_600_000).toISOString();
const oid = (c: string): string => c.repeat(40);

const worktree: Worktree = {
  id: "wt-main",
  repoId: "repo-lumen",
  path: "/example/lumen-api",
  branch: "main",
  head: oid("a"),
  ahead: 1,
  behind: 0,
  dirty: 5,
  behindDefault: 0,
  defaultBranch: "main",
  mergedIntoDefault: false,
  divergedFromDefault: false,
  isDefaultBranch: true,
  pinned: false,
  isPrimary: true
};
const repo: Repo = {
  id: "repo-lumen",
  name: "lumen-api",
  path: "/example/lumen-api",
  profileId: "demo",
  pinned: false,
  worktrees: [worktree]
};
const state: WorktreeState = {
  worktreeId: worktree.id,
  branch: "main",
  head: oid("a"),
  ahead: 1,
  behind: 0,
  dirty: 5,
  behindDefault: 0,
  defaultBranch: "main",
  mergedIntoDefault: false,
  divergedFromDefault: false,
  isDefaultBranch: true,
  hasUpstream: true,
  updatedAt: at(0)
};
const commit: Commit = {
  hash: oid("b"),
  shortHash: "bbbbbbb",
  parents: [oid("c")],
  subject: "fix(rates): round half-cents once",
  authorName: "Avery Chen",
  authorEmail: "avery@example.test",
  committedAt: at(3),
  isMerge: false
};

const change = (path: string, staged: boolean) => ({ path, status: "M" as const, staged });
const stash = (n: number, name: string): StashEntry => ({
  selector: `stash@{${n}}`,
  hash: oid(String(n + 1)),
  occurrenceCount: 1,
  shortHash: String(n + 1).repeat(7),
  baseHash: oid("0"),
  branch: "main",
  subject: `On main: ${name}`,
  name,
  kind: "ordinary",
  createdAt: at(20 + n)
});

const branches: BranchRef[] = [
  { name: "main", isRemote: false, isCurrent: true, upstream: "origin/main" },
  { name: "feature/rate-cards", isRemote: false, isCurrent: false },
  { name: "origin/main", isRemote: true, isCurrent: false, remote: "origin", remoteBranch: "main" },
  { name: "mirror/main", isRemote: true, isCurrent: false, remote: "mirror", remoteBranch: "main" }
];
const option = (remote: string, over: Partial<TrackingOption>): TrackingOption => ({
  remote,
  remoteBranch: "main",
  ref: `${remote}/main`,
  head: oid("a"),
  ahead: 0,
  behind: 0,
  tracked: false,
  ...over
});
const choices: TrackingChoices = {
  branch: "main",
  head: oid("a"),
  upstream: "origin/main",
  options: [
    option("origin", { tracked: true, nameWithOwner: "riverbend/lumen-api", canPush: true }),
    option("mirror", { head: oid("d"), ahead: 1, behind: 2, nameWithOwner: "octo-labs/lumen-api" })
  ]
};
const review: RetrackReview = {
  branch: "main",
  head: oid("a"),
  upstreamRef: "refs/remotes/origin/main",
  from: choices.options[0] ?? null,
  target: choices.options[1] as TrackingOption,
  unpushed: 1,
  leavingOn: null,
  arriving: [
    { hash: oid("d"), subject: "Cache the rate table" },
    { hash: oid("e"), subject: "Drop the old quote shape" }
  ],
  checkout: { kind: "here", dirty: 0 },
  pushOverride: null,
  copyName: "main-before-mirror"
};

const PATH = "src/pricing/quote.ts";
let fingerprint = 1;
const selection = (): PartialFileDiff => ({
  path: PATH,
  staged: false,
  patch: [
    `diff --git a/${PATH} b/${PATH}`,
    `--- a/${PATH}`,
    `+++ b/${PATH}`,
    "@@ -1,3 +1,3 @@",
    " export function quote(rate: number, units: number) {",
    "-  return rate * units;",
    "+  return roundHalfEven(rate * units);",
    " }",
    ""
  ].join("\n"),
  fingerprint: `f${fingerprint}`,
  capability: { available: true },
  counterpartChanges: false,
  hunks: [
    {
      id: "h1",
      header: "@@ -1,3 +1,3 @@",
      lineSelection: true,
      lines: [
        { id: "h1:d", kind: "delete", oldLine: 2, newLine: null, text: "  return rate * units;" },
        { id: "h1:a", kind: "add", oldLine: null, newLine: 2, text: "  return roundHalfEven(rate * units);" }
      ]
    }
  ]
});

/** Before and after at different sizes, so the comparison has to say so. */
const picture = async (width: number, height: number, bar: number): Promise<Uint8Array> => {
  const canvas = Object.assign(document.createElement("canvas"), { width, height });
  const pen = canvas.getContext("2d")!;
  pen.fillStyle = "#17212b";
  pen.fillRect(0, 0, width, height);
  pen.fillStyle = "#6fb7a8";
  pen.fillRect(width * 0.1, height * 0.7, width * bar, height * 0.12);
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  return new Uint8Array(await blob!.arrayBuffer());
};
const image = async (req: unknown): Promise<unknown> => {
  const before = (req as { rev: { kind: string } }).rev.kind === "commitParent";
  return {
    kind: "image",
    mediaType: "image/png",
    bytes: before ? await picture(480, 300, 0.4) : await picture(640, 400, 0.6)
  };
};

const answers: Record<string, (req: unknown) => unknown> = {
  "diff:image": image,
  "changes:list": () => ({
    staged: [change("docs/rates.md", true)],
    unstaged: ["quote.ts", "quote.test.ts", "table.ts", "index.ts"].map((name) =>
      change(`src/pricing/${name}`, false)
    )
  }),
  "changes:ignoredSummary": () => ({ count: 0, worktreeCount: 1, rules: [] }),
  "submodules:list": () => ({ truncated: false, issues: [], submodules: [] }),
  "operation:state": () => null,
  "operation:markerScan": () => ({ paths: [] }),
  "stash:list": () => [stash(0, "rate table spike"), stash(1, "half-cent rounding")],
  "branch:list": () => branches,
  "remote:trackingOptions": () => choices,
  "remote:inspectRetrack": () => review,
  "branch:localNames": () => ["main", "taken"],
  "worktree:getState": () => state,
  "worktree:pathPreview": () => ({ path: "/example/worktrees/lumen-api/round-half-cents-once" }),
  "changes:ignoreOptions": () => ({
    patterns: [
      { choice: "file", pattern: "/dist/report.html", count: 1 },
      { choice: "folder", pattern: "/dist/", count: 12 },
      { choice: "extension", pattern: "*.html", count: 3 }
    ],
    destinations: [
      { destination: "gitignore", path: "/example/lumen-api/.gitignore", displayPath: ".gitignore", scope: "committed" },
      { destination: "exclude", path: "/example/lumen-api/.git/info/exclude", displayPath: ".git/info/exclude", scope: "this clone" },
      { destination: "global", path: "/example/.config/git/ignore", displayPath: "~/.config/git/ignore", scope: "this Mac" }
    ],
    suggested: "gitignore",
    worktreeCount: 2
  }),
  "diff:fileSelection": selection,
  "file:history": () => ({
    entries: [
      { ...commit, path: PATH, status: "M" },
      { ...commit, hash: oid("c"), shortHash: "ccccccc", subject: "feat(rates): quote by unit", committedAt: at(90), path: PATH, status: "A" }
    ],
    nextCursor: null
  }),
  "file:blame": () => ({
    path: PATH,
    effectiveContext: { kind: "workingTree" },
    startLine: 1,
    hunks: [
      {
        hash: oid("b"), shortHash: "bbbbbbb", authorName: "Avery Chen", authorEmail: "avery@example.test",
        committedAt: at(3), subject: commit.subject, sourcePath: PATH, originalStartLine: 1, startLine: 1,
        endLine: 3, lines: ["export function quote(rate: number, units: number) {", "  return roundHalfEven(rate * units);", "}"],
        uncommitted: false
      }
    ],
    previousCursor: null,
    nextCursor: null,
    bytes: 96
  }),
  "file:contents": () => ({
    path: PATH,
    effectiveContext: { kind: "workingTree" },
    lines: ["export function quote(rate: number, units: number) {", "  return roundHalfEven(rate * units);", "}"],
    bytes: 96
  }),
  "commit:lookup": () => ({ ...commit, parents: [] }),
  "forge:hosts": () => ({ overrides: {} }),
  "remote:activities": () => [],
  "remote:checkSelected": () => ({ status: "checked" }),
  "repo:setup": () => null,
  "repo:getGitLfsStatus": () => ({ status: { required: false, installed: true, configured: true }, becameReady: false })
};

const held = new Set<string>();
let waiting: (() => void)[] = [];
const listeners = new Map<string, Set<(payload: unknown) => void>>();
const bridge = {
  profileId: "demo",
  platform: "darwin",
  appearance: { theme: "dark", resolvedTheme: "dark" },
  async dispatch(name: string, req?: unknown): Promise<unknown> {
    if (held.has(name)) await new Promise<void>((resolve) => waiting.push(resolve));
    const answer = answers[name];
    return answer === undefined
      ? { ok: false, error: { kind: "unknown", code: "not_stubbed", message: `No fixture for ${name}` } }
      : ok(await answer(req));
  },
  on(channel: string, handler: (payload: unknown) => void) {
    const set = listeners.get(channel) ?? new Set();
    set.add(handler);
    listeners.set(channel, set);
    return () => set.delete(handler);
  },
  getAppMenuModel: async () => [],
  popupAppMenu: () => undefined,
  runWindowControl: async () => undefined,
  readWindowFrameState: async () => null,
  onWindowFrameState: () => () => undefined
};
(window as unknown as { pwrgit: typeof bridge }).pwrgit = bridge;
document.documentElement.setAttribute("data-theme", "dark");
document.documentElement.dataset["platform"] = "darwin";

const noop = (): void => undefined;
const endpoint = (name: string, slug: string) => ({
  name,
  fetchUrl: `git@github.com:${slug}.git`,
  pushUrl: `git@github.com:${slug}.git`
});

const Pane = ({ width, height, rail, children }: { width: number; height: number; rail?: boolean; children: ReactNode }) => (
  <div className={rail === true ? "" : "pane pane--main"} style={{ width, height, display: "grid", border: "1px solid var(--border-default)" }}>
    {children}
  </div>
);

const scenes: Record<string, () => ReactElement> = {
  rail: () => (
    <Pane width={312} height={640} rail>
      <Rail
        worktree={worktree} state={state} activeEmail="avery@example.test" selectedHashes={[]}
        rebaseAction={null} commitFocus={null} onCloseCommit={noop} onOpenCommitFile={noop}
        onOpenFullCommitDiff={noop} onOpenStashPatch={noop} onClearSelection={noop} onCollapse={noop}
        onOpenDiff={noop} onOpenFileInsight={noop} activeFile={null} commitView={null}
      />
    </Pane>
  ),
  header: () => (
    <Pane width={860} height={120}>
      <WorktreeHeader repo={repo} worktree={worktree} state={state} />
    </Pane>
  ),
  publish: () => (
    <PublishBranchDialog
      branch="feature/rate-cards"
      remotes={[endpoint("origin", "riverbend/lumen-api"), endpoint("upstream", "octo-labs/lumen-api"), endpoint("backup", "avery/lumen-api")]}
      identity={{
        host: "github", hostname: "github.com", owner: "riverbend", name: "lumen-api",
        nameWithOwner: "riverbend/lumen-api", visibility: "public", viewerCanPush: true,
        parent: { nameWithOwner: "octo-labs/lumen-api", url: "https://github.com/octo-labs/lumen-api" }
      }}
      onPublish={noop} onFork={noop} onClose={noop}
    />
  ),
  "branch-from": () => (
    <BranchFromCommitDialog
      repoId={repo.id} repoName={repo.name} worktreeId={worktree.id} viewingBranch="main"
      commit={commit} now={NOW} onClose={noop} onCreated={noop}
    />
  ),
  switcher: () => (
    <BranchSwitcher
      worktreeId={worktree.id} worktreeLabel="lumen-api" currentBranch="main"
      onHeldElsewhere={noop} onClose={noop}
    />
  ),
  ignore: () => (
    <IgnoreDialog worktreeId={worktree.id} path="dist/report.html" directory={false} onClose={noop} platform="darwin" />
  ),
  diff: () => (
    <Pane width={860} height={560}>
      <DiffPane
        worktreeId={worktree.id} target={{ kind: "file", path: PATH, staged: false }}
        onOpenFile={noop} onOpenFileInsight={noop} onClose={noop}
      />
    </Pane>
  ),
  image: () => (
    <Pane width={860} height={560}>
      <DiffViewer
        patch={[
          "diff --git a/art/rates.png b/art/rates.png",
          "index 1111111..2222222 100644",
          "Binary files a/art/rates.png and b/art/rates.png differ",
          ""
        ].join("\n")}
        images={{
          worktreeId: worktree.id,
          before: { kind: "commitParent", hash: commit.hash },
          after: { kind: "commit", hash: commit.hash }
        }}
      />
    </Pane>
  ),
  insights: () => (
    <Pane width={860} height={560}>
      <FileInsightsPane
        worktreeId={worktree.id} path={PATH} context={{ kind: "workingTree" }} initialTab="history"
        onClose={noop} onShowCommit={() => true}
      />
    </Pane>
  )
};

let setScene: (scene: string) => void = noop;
function Stage(): ReactElement | null {
  const [scene, set] = useState<{ name: string; key: number }>({ name: "", key: 0 });
  setScene = (name) => set((previous) => ({ name, key: previous.key + 1 }));
  const draw = scenes[scene.name];
  return draw === undefined ? null : <div className="app" key={scene.key}>{draw()}</div>;
}

const harness = {
  ready: (async () => {
    await Promise.all(
      ["400 13px", "500 12px", "600 13px", "600 15px"].flatMap((font) => [
        document.fonts.load(`${font} "Geist Sans"`),
        document.fonts.load(`${font} "Geist Mono"`)
      ])
    );
    await document.fonts.ready;
    createRoot(document.getElementById("root")!).render(<Stage />);
  })(),
  /** Draw one scene afresh, holding back the answers to `names`. */
  show(scene: string, names: string[] = []): void {
    held.clear();
    for (const name of names) held.add(name);
    waiting = [];
    setScene(scene);
  },
  hold(names: string[]): void {
    for (const name of names) held.add(name);
  },
  release(): void {
    held.clear();
    const now = waiting;
    waiting = [];
    for (const go of now) go();
  },
  /** The open file changed on disk. */
  edit(): void {
    fingerprint += 1;
    for (const handler of listeners.get("changes:changed") ?? []) handler({ worktreeId: worktree.id });
  }
};
(window as unknown as { __harness: typeof harness }).__harness = harness;
export type WorkspaceHarness = typeof harness;
