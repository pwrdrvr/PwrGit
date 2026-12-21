import { useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ok, type AutomaticSyncPause, type Repo } from "@pwrgit/shared";
import "../../../src/renderer/src/styles/app.css";
import { RepoIndex, type RepoIndexGroup } from "../../../src/renderer/src/features/sidebar/RepoIndex";
import { repoMenuItems } from "../../../src/renderer/src/features/sidebar/repo-menu-items";
import { useAutomaticSyncPauses } from "../../../src/renderer/src/features/sidebar/useAutomaticSyncPauses";
import { ContextMenu } from "../../../src/renderer/src/features/shell/ContextMenu";
import { ToastHost } from "../../../src/renderer/src/features/shell/ToastHost";

// All contrived: invented repository names, paths, ids and CPU figures.
const makeRepo = (id: string, name: string, pinned = false): Repo => ({
  id,
  name,
  path: `/Users/demo/src/${name}`,
  profileId: "demo",
  pinned,
  worktrees: [
    {
      id: `${id}:main`,
      repoId: id,
      branch: "main",
      path: `/Users/demo/src/${name}`,
      dirty: 0,
      ahead: 0,
      behind: 0,
      behindDefault: 0,
      defaultBranch: "main",
      mergedIntoDefault: false,
      divergedFromDefault: false,
      isDefaultBranch: true,
      pinned: false,
      isPrimary: true
    }
  ]
});

const REPOS: readonly Repo[] = [
  makeRepo("atlas", "atlas-api", true),
  makeRepo("beacon", "beacon-web", true),
  makeRepo("cinder", "cinder-mono"),
  makeRepo("drift", "drift-cli"),
  makeRepo("ember", "ember-docs"),
  makeRepo("forge", "forge-platform-sdk"),
  makeRepo("harbor", "harbor-pkg")
];

const GROUPS: RepoIndexGroup[] = [
  {
    key: "pinned",
    label: null,
    entries: [
      { id: "atlas", name: "atlas-api", containsSelection: true, pinned: true },
      { id: "beacon", name: "beacon-web", containsSelection: false, pinned: true }
    ]
  },
  {
    key: "repos",
    label: null,
    entries: [
      { id: "cinder", name: "cinder-mono", containsSelection: false, pinned: false, syncPaused: true },
      { id: "drift", name: "drift-cli", containsSelection: false, pinned: false },
      { id: "ember", name: "ember-docs", containsSelection: false, pinned: false },
      { id: "forge", name: "forge-platform-sdk", containsSelection: false, pinned: false, syncPaused: true },
      { id: "harbor", name: "harbor-pkg", containsSelection: false, pinned: false }
    ]
  }
];

const PAUSE_EVENT: { profileId: string; repoId: string; pause: AutomaticSyncPause } = {
  profileId: "demo",
  repoId: "cinder",
  pause: {
    repoId: "cinder",
    repoName: "cinder-mono",
    pausedAtMs: 1_700_000_000_000,
    mode: "soft-pull",
    cpuMs: 24_600,
    command: "fetch"
  }
};

type PauseHandler = (event: typeof PAUSE_EVENT) => void;
const pauseHandlers = new Set<PauseHandler>();

const bridge = {
  profileId: "demo",
  platform: "darwin",
  dispatch: async (name: string) => {
    if (name === "remote:listAutomaticSyncPauses") return ok({ pauses: [] });
    if (name === "remote:activities") return ok([]);
    if (name === "app:readUpdateStatus") return ok({ status: "idle" });
    return ok(null);
  },
  on: (channel: string, handler: (payload: unknown) => void) => {
    if (channel === "remote:automaticSyncPauseChanged") {
      pauseHandlers.add(handler as PauseHandler);
      return () => {
        pauseHandlers.delete(handler as PauseHandler);
      };
    }
    return () => undefined;
  }
};
(window as unknown as { pwrgit: typeof bridge }).pwrgit = bridge;
document.documentElement.dataset["platform"] = "darwin";

function RailStage() {
  const listRef = useRef<HTMLDivElement | null>(null);
  return (
    <div
      className="rail-stage"
      style={{
        width: 300,
        height: 290,
        background: "var(--bg-sidebar)",
        border: "1px solid var(--border-subtle)",
        borderRadius: 10,
        overflow: "hidden",
        display: "flex"
      }}
    >
      <div
        className="sidebar__body"
        style={{
          flex: 1,
          minHeight: 0,
          ["--repo-index-max" as string]: "164px"
        }}
      >
        <RepoIndex
          groups={GROUPS}
          listRef={listRef}
          treeId="harness-tree"
          onJump={() => undefined}
        />
        <div ref={listRef} className="sidebar__list" style={{ flex: 1, padding: "10px 12px" }}>
          {REPOS.map((repo) => (
            <div
              key={repo.id}
              className="repo-block"
              data-repo-id={repo.id}
              style={{
                padding: "5px 0",
                fontSize: 12.5,
                color: "var(--text-muted)"
              }}
            >
              {repo.name}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function ToastStage() {
  useAutomaticSyncPauses("demo");
  useEffect(() => {
    const timer = window.setTimeout(() => {
      for (const handler of pauseHandlers) handler(PAUSE_EVENT);
    }, 0);
    return () => window.clearTimeout(timer);
  }, []);
  return <ToastHost profileId="demo" repos={REPOS} onReveal={() => undefined} />;
}

function MenuStage({ paused }: { paused: boolean }) {
  const noop = (): void => undefined;
  const items = repoMenuItems({
    // A fork, so the menu shows both copy entries.
    repo: {
      name: "cinder-mono",
      path: "/Users/demo/src/cinder-mono",
      pinned: false,
      identity: {
        host: "github",
        hostname: "github.com",
        owner: "demo",
        name: "cinder-mono",
        nameWithOwner: "demo/cinder-mono",
        visibility: "public",
        parent: { nameWithOwner: "cinder-org/cinder-mono", url: "https://github.com/cinder-org/cinder-mono" }
      }
    },
    platform: "darwin",
    arrangeable: false,
    moveRoom: { up: false, down: false },
    syncPause: paused
      ? {
          repoId: "cinder",
          repoName: "cinder-mono",
          pausedAtMs: 1_700_000_000_000,
          source: "manual",
          mode: "fetch",
          cpuMs: 0,
          command: ""
        }
      : null,
    actions: {
      onTogglePin: noop,
      onMove: noop,
      onFork: noop,
      onFetchAllRemotes: noop,
      onManageRemotes: noop,
      onWatchedBranches: noop,
      onOpenSetup: noop,
      onConsolidate: noop,
      onRefreshForgeInfo: noop,
      onPauseScheduledSync: noop,
      onResumeScheduledSync: noop,
      onHide: noop,
      onRemove: noop
    }
  });
  return (
    <ContextMenu
      x={16}
      y={16}
      label="cinder-mono actions"
      items={items}
      onClose={noop}
    />
  );
}

let root: Root | null = null;
const harness = {
  ready: (async () => {
    await Promise.all([
      '400 13px "Geist Sans"',
      '500 12px "Geist Sans"',
      '600 13px "Geist Sans"',
      '700 11px "Geist Sans"',
      '400 11px "Geist Mono"',
      '600 11px "Geist Mono"'
    ].map((font) => document.fonts.load(font)));
    await document.fonts.ready;
  })(),
  mount(view: "rail" | "toast" | "menu-active" | "menu-paused", theme: "light" | "dark" = "light"): void {
    document.documentElement.dataset["theme"] = theme;
    root?.unmount();
    root = createRoot(document.getElementById("root")!);
    if (view === "rail") {
      root.render(
        <div style={{ padding: 16, background: "var(--bg-canvas)" }}>
          <RailStage />
        </div>
      );
      return;
    }
    if (view === "menu-active" || view === "menu-paused") {
      root.render(<MenuStage paused={view === "menu-paused"} />);
      return;
    }
    root.render(<ToastStage />);
  }
};
(window as unknown as { __harness: typeof harness }).__harness = harness;
