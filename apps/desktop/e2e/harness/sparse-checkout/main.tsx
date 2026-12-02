import type {
  SparseCheckoutPlan,
  SparseCheckoutStatus,
  SparseDirectoryListing,
  Worktree,
  WorktreeState
} from "@pwrgit/shared";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { WorktreeHeader } from "../../../src/renderer/src/features/graph/WorktreeHeader";
import { SparseCheckoutDialog } from "../../../src/renderer/src/features/graph/SparseCheckoutDialog";
import "../../../src/renderer/src/styles/app.css";

type HeaderMode = "normal" | "large" | "cone" | "legacy";
type DialogScene = "none" | "configure" | "review" | "legacy";

type HarnessState = {
  headerWidth: number;
  headerMode: HeaderMode;
  dialogScene: DialogScene;
};

const sampledAt = "2026-12-01T15:00:00.000Z";
const repo = {
  id: "repo-manifests",
  name: "registry-manifests",
  path: "/example/workspaces/registry-manifests",
  profileId: "demo"
};
const worktree: Worktree = {
  id: "wt-feature",
  repoId: repo.id,
  branch: "feature/narrow-cones",
  path: "/example/workspaces/registry-manifests-wt-narrow",
  head: "a".repeat(40),
  ahead: 2,
  behind: 4,
  dirty: 1,
  behindDefault: 0,
  defaultBranch: "main",
  mergedIntoDefault: false,
  divergedFromDefault: false,
  isDefaultBranch: false,
  pinned: false,
  isPrimary: false
};
const worktreeState: WorktreeState = {
  worktreeId: worktree.id,
  branch: worktree.branch,
  head: "a".repeat(40),
  hasUpstream: true,
  ahead: worktree.ahead,
  behind: worktree.behind,
  dirty: worktree.dirty,
  behindDefault: 0,
  defaultBranch: "main",
  mergedIntoDefault: false,
  divergedFromDefault: false,
  isDefaultBranch: false,
  updatedAt: sampledAt
};

function statusForMode(mode: HeaderMode): SparseCheckoutStatus {
  const base = {
    worktreeId: worktree.id,
    worktreePath: worktree.path,
    isPrimary: false,
    branch: worktree.branch,
    head: "a".repeat(40),
    sparseIndexSupported: true,
    worktreeConfigEnabled: true,
    configScope: "worktree" as const,
    siblingWorktreeCount: 2
  };
  if (mode === "large") {
    return {
      ...base,
      mode: "full",
      cones: [],
      legacyPatterns: [],
      sparseIndexEnabled: false,
      worktreeConfigEnabled: false,
      configScope: "none",
      cost: {
        indexEntries: 805_290,
        indexBytes: 98_775_859,
        lastStatusDurationMs: 13_440,
        level: "large",
        reasons: ["index_entries", "index_bytes", "slow_status"]
      }
    };
  }
  if (mode === "cone") {
    return {
      ...base,
      mode: "cone",
      cones: ["manifests/p/AcmeCorp", "packages/cli"],
      legacyPatterns: [],
      sparseIndexEnabled: true,
      cost: {
        indexEntries: 312,
        indexBytes: 42_100,
        lastStatusDurationMs: 36,
        level: "normal",
        reasons: []
      }
    };
  }
  if (mode === "legacy") {
    return {
      ...base,
      mode: "non_cone",
      cones: [],
      legacyPatterns: ["/*.md", "/packages/cli/*", "!/packages/cli/fixtures/*"],
      sparseIndexEnabled: false,
      cost: {
        indexEntries: 1_240,
        indexBytes: 184_320,
        lastStatusDurationMs: 65,
        level: "normal",
        reasons: []
      }
    };
  }
  return {
    ...base,
    mode: "full",
    cones: [],
    legacyPatterns: [],
    sparseIndexEnabled: false,
    worktreeConfigEnabled: false,
    configScope: "none",
    cost: {
      indexEntries: 120,
      indexBytes: 16_384,
      lastStatusDurationMs: 14,
      level: "normal",
      reasons: []
    }
  };
}

const DIR_TREE: Record<string, SparseDirectoryListing> = {
  "": {
    worktreeId: worktree.id,
    parentDir: "",
    head: "a".repeat(40),
    entries: [
      { path: "docs", name: "docs" },
      { path: "manifests", name: "manifests" },
      { path: "packages", name: "packages" },
      { path: "tools", name: "tools" }
    ],
    total: 4,
    truncated: false
  },
  manifests: {
    worktreeId: worktree.id,
    parentDir: "manifests",
    head: "a".repeat(40),
    entries: [
      { path: "manifests/a", name: "a" },
      { path: "manifests/m", name: "m" },
      { path: "manifests/p", name: "p" }
    ],
    total: 3,
    truncated: false
  },
  "manifests/p": {
    worktreeId: worktree.id,
    parentDir: "manifests/p",
    head: "a".repeat(40),
    entries: [
      { path: "manifests/p/AcmeCorp", name: "AcmeCorp" },
      { path: "manifests/p/Contoso", name: "Contoso" }
    ],
    total: 2,
    truncated: false
  },
  packages: {
    worktreeId: worktree.id,
    parentDir: "packages",
    head: "a".repeat(40),
    entries: [
      { path: "packages/cli", name: "cli" },
      { path: "packages/core", name: "core" },
      { path: "packages/ui", name: "ui" }
    ],
    total: 3,
    truncated: false
  }
};

const REVIEW_PLAN: SparseCheckoutPlan = {
  fingerprint: "f".repeat(64),
  worktreeId: worktree.id,
  worktreePath: worktree.path,
  head: "a".repeat(40),
  currentMode: "full",
  currentCones: [],
  legacyPatterns: [],
  targetMode: "cone",
  targetCones: ["manifests/p/AcmeCorp", "packages/cli"],
  addedCones: ["manifests/p/AcmeCorp", "packages/cli"],
  removedCones: [],
  subsumedCones: [],
  willUseSparseIndex: true,
  willEnableWorktreeConfig: true,
  siblingWorktreeCount: 2,
  isNoOp: false,
  requiresLegacyConversionConfirm: false,
  requiresIgnoredRemovalConfirm: true,
  blockers: [],
  warnings: [
    {
      code: "ignored_files_will_be_deleted",
      message:
        "Local gitignored files inside hidden folders will be removed from disk in this worktree. Tracked files stay safely in Git and come back if you expand or restore a full checkout, but ignored files (such as .env, caches, or build output) aren't stored in Git and cannot be restored by Git once removed.",
      paths: ["packages/core/.env", "packages/ui/build/"]
    }
  ],
  dirtyOutsideTarget: [],
  ignoredRisk: {
    directories: ["packages/core", "packages/ui"],
    samplePaths: ["packages/core/.env", "packages/ui/build/"],
    totalIgnoredEntries: 2,
    truncated: false,
    willDeleteIgnored: true
  },
  tradeoffs: [
    "Scoped to this worktree only (feature/narrow-cones); 2 other worktrees in this repository will not be changed.",
    "Repository root files and 2 selected folder cones (plus direct files in their parent folders) will stay checked out.",
    "Git sparse index will be enabled so status and checkout stay fast on large trees.",
    "Initial conversion from a large full checkout (805,290 indexed entries · 94.2 MB index · 13.4 s status) removes unselected files from disk and can take a while once, after which status becomes much faster.",
    "You can expand folders or restore a full checkout anytime."
  ],
  cost: statusForMode("large").cost
};

let currentState: HarnessState = {
  headerWidth: 820,
  headerMode: "large",
  dialogScene: "none"
};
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
        case "worktree:sparseInspect":
          if (currentState.dialogScene === "legacy") {
            return { ok: true, value: statusForMode("legacy") };
          }
          if (currentState.dialogScene === "configure" || currentState.dialogScene === "review") {
            return { ok: true, value: statusForMode("large") };
          }
          return { ok: true, value: statusForMode(currentState.headerMode) };
        case "worktree:sparseListDirs": {
          const parent = typeof req?.["parentDir"] === "string" ? req["parentDir"] : "";
          return {
            ok: true,
            value: DIR_TREE[parent] ?? {
              worktreeId: worktree.id,
              parentDir: parent,
              head: "a".repeat(40),
              entries: [],
              total: 0,
              truncated: false
            }
          };
        }
        case "worktree:sparsePlan":
          return { ok: true, value: REVIEW_PLAN };
        case "repo:getGitLfsStatus":
          return {
            ok: true,
            value: { status: { required: false, installed: true, configured: true }, becameReady: false }
          };
        case "remote:forkStatus":
          return { ok: true, value: null };
        case "repo:setup":
          return { ok: true, value: null };
        default:
          return { ok: false, error: { kind: "validation", code: "unhandled", message: command } };
      }
    }
  }
});

const root = createRoot(document.getElementById("root")!);
const noop = () => undefined;

function Scene({ headerWidth, headerMode, dialogScene }: HarnessState) {
  return (
    <div className="sparse-harness">
      {dialogScene === "none" ? (
        <div className="sparse-harness__section">
          <div className="sparse-harness__caption">
            Worktree header ({headerMode} · {headerWidth}px)
          </div>
          <div
            className="sparse-harness__header-box"
            data-testid="header-box"
            style={{ width: headerWidth }}
          >
            <div className="pane">
              <WorktreeHeader
                key={`${headerMode}-${headerWidth}`}
                repo={repo}
                worktree={worktree}
                state={worktreeState}
                onShowRail={noop}
              />
            </div>
          </div>
        </div>
      ) : (
        <div className="sparse-harness__section">
          <div className="sparse-harness__caption">
            Sparse checkout dialog ({dialogScene})
          </div>
          <div className="sparse-harness__dialog-stage" data-testid="dialog-stage">
            <SparseCheckoutDialog
              key={dialogScene}
              worktree={worktree}
              repoName={repo.name}
              onClose={noop}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function render(next: Partial<HarnessState>) {
  currentState = { ...currentState, ...next };
  flushSync(() => {
    root.render(<Scene {...currentState} />);
  });
}

function headerGeometry() {
  const row = document.querySelector<HTMLElement>(".wt-header");
  const box = document.querySelector<HTMLElement>(".wt-header__state");
  const end = document.querySelector<HTMLElement>(".wt-header__fit-end");
  const chip = document.querySelector<HTMLElement>(".sparse-chip");
  if (!row || !box || !end) return null;
  const style = getComputedStyle(box);
  const rightEdge =
    box.getBoundingClientRect().right -
    (parseFloat(style.paddingRight) || 0) -
    (parseFloat(style.borderRightWidth) || 0);
  const endRight = end.getBoundingClientRect().right;
  const chipVisible = chip !== null && getComputedStyle(chip).display !== "none";
  return {
    overflowPx: Math.max(0, endRight - rightEdge),
    chipVisible,
    chipText: chip?.textContent ?? null,
    steps: [...row.classList].filter((c) => c.startsWith("fit-"))
  };
}

function dialogGeometry() {
  const stage = document.querySelector<HTMLElement>("[data-testid='dialog-stage']");
  const dialog = document.querySelector<HTMLElement>(".sparse-dialog");
  const body = document.querySelector<HTMLElement>(".sparse-dialog__body");
  const foot = document.querySelector<HTMLElement>(".sparse-dialog__foot");
  if (!stage || !dialog || !body || !foot) return null;
  const sRect = stage.getBoundingClientRect();
  const dRect = dialog.getBoundingClientRect();
  const fRect = foot.getBoundingClientRect();
  const buttons = [...foot.querySelectorAll<HTMLButtonElement>("button")];
  const clippedButtons = buttons
    .filter((btn) => {
      const r = btn.getBoundingClientRect();
      return (
        r.right > dRect.right + 1 ||
        r.bottom > dRect.bottom + 1 ||
        r.bottom > sRect.bottom + 1 ||
        r.width === 0 ||
        r.height < 28
      );
    })
    .map((btn) => btn.textContent);
  return {
    horizontalOverflowPx: Math.max(0, body.scrollWidth - body.clientWidth),
    dialogInsideStage:
      dRect.top >= sRect.top - 1 &&
      dRect.bottom <= sRect.bottom + 1 &&
      dRect.left >= sRect.left - 1 &&
      dRect.right <= sRect.right + 1,
    footerInsideDialog: fRect.bottom <= dRect.bottom + 1,
    clippedButtons
  };
}

export const sparseHarness = {
  ready: document.fonts.ready.then(() => undefined),
  render,
  headerGeometry,
  dialogGeometry
};

Object.assign(window, { sparseHarness });
render(currentState);
