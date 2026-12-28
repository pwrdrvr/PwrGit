import type { Worktree, WorktreeState } from "@pwrgit/shared";
import { createRoot, type Root } from "react-dom/client";
import { WorktreeHeader } from "../../../src/renderer/src/features/graph/WorktreeHeader";
import "../../../src/renderer/src/styles/app.css";

// 100% contrived repository, branch and change request.
const BRANCH = "feat/tide-chart-cache";
let pullError: { kind: string; code: string; message: string; detail?: string } =
  { kind: "remote", code: "", message: "" };
const bridge = {
  profileId: "demo",
  platform: "darwin",
  on: () => () => undefined,
  async dispatch(command: string) {
    switch (command) {
      case "remote:pull": return { ok: false, error: pullError };
      case "remote:activities": return { ok: true, value: [] };
      case "remote:checkSelected": return { ok: true, value: { status: "checked" } };
      default: return { ok: true, value: null };
    }
  }
};
(window as unknown as { pwrgit: typeof bridge }).pwrgit = bridge;
document.documentElement.dataset["platform"] = "darwin";

const repo = { id: "harbor", name: "Harbor", path: "/example/Harbor", profileId: "demo" };
const shared = {
  branch: BRANCH, head: "d".repeat(40), ahead: 0, behind: 0, dirty: 0,
  behindDefault: 10, defaultBranch: "main", mergedIntoDefault: false,
  divergedFromDefault: false, isDefaultBranch: false
};
const pr: NonNullable<Worktree["pr"]> = {
  number: 57, url: "https://example.test/57", title: "Cache tide charts",
  state: "merged", isDraft: false, forge: "github", headOid: shared.head
};

type Scene = { kind: "gone" | "aside"; width: number; theme: "dark" | "light"; error: typeof pullError };
let root: Root | null = null;
const harness = {
  ready: Promise.all(
    ['500 11px "Geist Sans"', '600 11px "Geist Sans"', '700 10px "Geist Sans"',
      '500 11px "Geist Mono"', '600 10px "Geist Mono"'].map((font) => document.fonts.load(font))
  ),
  mount({ kind, width, theme, error }: Scene): void {
    root?.unmount();
    window.localStorage.clear();
    pullError = error;
    if (theme === "light") document.documentElement.dataset["theme"] = "light";
    else delete document.documentElement.dataset["theme"];
    const worktree: Worktree = {
      ...shared, id: "primary", repoId: repo.id, path: repo.path, pinned: false,
      isPrimary: true, ...(kind === "gone" ? { pr } : {})
    };
    const state: WorktreeState = {
      ...shared, worktreeId: "primary", hasUpstream: true,
      updatedAt: "2026-11-19T15:00:00.000Z",
      ...(kind === "gone" ? { upstreamGone: true } : {})
    };
    root = createRoot(document.getElementById("root")!);
    root.render(
      <main className="pane pane--main" style={{ width, height: 400 }}>
        <WorktreeHeader repo={repo} worktree={worktree} state={state} onRevealWorktree={() => undefined} />
      </main>
    );
  }
};
export type CheckoutNoticeHarness = typeof harness;
(window as unknown as { __harness: typeof harness }).__harness = harness;
