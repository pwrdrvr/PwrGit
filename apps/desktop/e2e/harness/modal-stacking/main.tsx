import { createRoot } from "react-dom/client";
import { ok, type Profile, type Repo } from "@pwrgit/shared";
import "../../../src/renderer/src/styles/app.css";
import { App } from "../../../src/renderer/src/App";
import { confirmDialog } from "../../../src/renderer/src/features/shell/dialogs";

/**
 * The whole real App over a fake bridge, for what only Chromium can answer:
 * which dialog is painted on top. A command nobody fakes stays in flight, so
 * every surface holds its first state. All names are contrived.
 */

const profile = {
  id: "northwind", name: "Northwind", email: "o-dev@northwind.example", mono: "N",
  roots: ["/Users/o-dev/Code"], onboardingCompleted: true, showInMenu: true
} as Profile;

const repos = ["harbor-api", "harbor-web", "tide-tables"].map((name, index) => ({
  id: name, profileId: profile.id, name, path: `/Users/o-dev/Code/${name}`, pinned: index === 0,
  worktrees: [
    {
      id: `${name}-main`, repoId: name, branch: "main", path: `/Users/o-dev/Code/${name}`,
      dirty: 0, ahead: 0, behind: 0, behindDefault: 0, defaultBranch: "main",
      mergedIntoDefault: false, divergedFromDefault: false, isDefaultBranch: true,
      pinned: false, isPrimary: true
    }
  ]
})) as Repo[];

const listeners = new Map<string, Set<(event: unknown) => void>>();
const answers: Record<string, unknown> = {
  "profile:list": { profiles: [profile], activeProfileId: profile.id },
  "repo:list": repos,
  "window:consumeReveal": { repoId: null, worktreeId: null, branch: null },
  "repo:cloneDestinations": [
    { path: "/Users/o-dev/Code", root: "/Users/o-dev/Code", relativePath: "", repoCount: 3 }
  ]
};

const bridge = {
  profileId: profile.id,
  platform: "darwin",
  appearance: { theme: "dark", resolvedTheme: "dark" },
  getAppMenuModel: async () => [],
  popupAppMenu: () => undefined,
  runWindowControl: async () => undefined,
  readWindowFrameState: async () => null,
  onWindowFrameState: () => () => undefined,
  dispatch: (name: string): Promise<unknown> =>
    name in answers ? Promise.resolve(ok(answers[name])) : new Promise(() => undefined),
  on: (name: string, listener: (event: unknown) => void) => {
    const set = listeners.get(name) ?? new Set();
    set.add(listener);
    listeners.set(name, set);
    return () => set.delete(listener);
  }
};
(window as unknown as { pwrgit: typeof bridge }).pwrgit = bridge;
document.documentElement.dataset["platform"] = "darwin";
localStorage.setItem(
  `pwrgit.worktreeSelection.${profile.id}`,
  JSON.stringify({ repoId: "harbor-api", worktreeId: "harbor-api-main" })
);
// A hidden window never has the OS focus App asks about before a menu action.
document.hasFocus = () => true;

const harness = {
  ready: (async () => {
    await Promise.all(
      ['400 13px "Geist Sans"', '500 13px "Geist Sans"', '600 13px "Geist Sans"', '700 17px "Geist Sans"', '500 11px "Geist Mono"']
        .map((font) => document.fonts.load(font))
    );
    createRoot(document.getElementById("root")!).render(<App />);
  })(),
  emit: (name: string, payload?: unknown): void => {
    for (const listener of listeners.get(name) ?? []) listener(payload);
  },
  confirm: (): void => {
    void confirmDialog({ title: "Discard 2 files?", message: "harbor-api · main", confirmLabel: "Discard" });
  }
};
(window as unknown as { __harness: typeof harness }).__harness = harness;
