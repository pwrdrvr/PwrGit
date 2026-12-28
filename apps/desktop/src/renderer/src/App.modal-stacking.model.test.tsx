// @vitest-environment jsdom
/**
 * Model test for dialogs, commands and late replies competing for one window.
 *
 * The real App and its real dialogs run over a held bridge. The generator plays
 * what a user, the native menu bar, another profile's window and a slow Git can
 * do, in any order. The rules come from what a modal promises, not from how the
 * registry works:
 *
 * - the dialog that opened last is the one drawn on top, and it has the keyboard;
 * - Escape closes that one and nothing else;
 * - while one is up, no command opens another or moves the window behind it;
 * - nothing that was open before it is drawn over it.
 *
 * Paint order is worked out from the stylesheet's own z-index and document
 * order. jsdom has no layout; `e2e/modal-stacking.spec.ts` asks Chromium.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { Repo, ShallowHistory } from "@pwrgit/shared";
import type { ComponentProps } from "react";
import type { Sidebar as SidebarType } from "./features/sidebar/Sidebar";
import type { Rail as RailType } from "./features/rail/Rail";

const mocks = vi.hoisted(() => ({
  profiles: {} as Record<string, unknown>,
  tree: {} as Record<string, unknown>,
  dispatch: vi.fn(),
  subscribers: new Map<string, (payload: unknown) => void>()
}));
vi.mock("./state/useProfiles", () => ({ useProfiles: () => mocks.profiles }));
vi.mock("./state/useRepoTree", () => ({ useRepoTree: () => mocks.tree }));
vi.mock("./state/useWorktreeState", () => ({ useWorktreeState: () => null }));
vi.mock("./lib/pwrgit", () => ({
  windowProfileId: () => "demo-profile",
  dispatch: mocks.dispatch,
  subscribe: (name: string, handler: (payload: unknown) => void) => {
    // App's own subscriptions; a dialog's must not displace them.
    if (name.startsWith("ui:")) mocks.subscribers.set(name, handler);
    return () => undefined;
  }
}));
vi.mock("./features/chrome/TitleBar", () => ({
  TitleBar: ({ worktree }: { worktree: { id: string } | null }) => (
    <div data-testid="place" data-worktree={worktree?.id} />
  )
}));
vi.mock("./features/sidebar/Sidebar", async () => {
  const { ContextMenu } = await import("./features/shell/ContextMenu");
  return {
    Sidebar: (props: ComponentProps<typeof SidebarType>) => {
      const [menu, setMenu] = useState(false);
      const repo = props.repos[0]!;
      return (
        <div className="pane--sidebar">
          <button data-testid="clone" onClick={() => props.onCloneRepo?.()} />
          <button data-testid="fork" onClick={() => props.onForkRepo?.(null, null)} />
          <button data-testid="editProfile" onClick={() => props.onManageProfile?.()} />
          <button data-testid="setup" onClick={() => props.onOpenRepoSetup?.(repo)} />
          <button data-testid="menu" onClick={() => setMenu(true)} />
          {menu && (
            <ContextMenu
              x={1}
              y={1}
              items={[{ type: "item", label: "Copy path", onSelect: () => undefined }]}
              onClose={() => setMenu(false)}
            />
          )}
        </div>
      );
    }
  };
});
const SHALLOW: ShallowHistory = { boundaries: ["c1"], remote: "origin", fetchesOnly: null };
vi.mock("./features/graph/LineageGraph", async () => {
  const { ShallowHistoryNote } = await import("./features/graph/ShallowHistoryNote");
  return {
    LineageGraph: ({ repoId, worktreeId }: { repoId: string; worktreeId: string }) => (
      <ShallowHistoryNote repoId={repoId} repoName="demo" worktreeId={worktreeId} shallow={SHALLOW} />
    )
  };
});
vi.mock("./features/graph/WorktreeHeader", () => ({ WorktreeHeader: () => null }));
vi.mock("./features/rail/Rail", () => ({
  Rail: ({ onOpenDiff }: ComponentProps<typeof RailType>) => (
    <button data-testid="diff" onClick={() => onOpenDiff("demo.ts", false)} />
  )
}));
vi.mock("./features/diff/DiffPane", () => ({ DiffPane: () => <div /> }));
vi.mock("./features/shell/ToastHost", () => ({ ToastHost: () => null }));

import { App } from "./App";
import { closeDialog, confirmDialog, currentDialog } from "./features/shell/dialogs";

const repos = ["demo-one", "demo-two"].map((id) => ({
  id,
  profileId: "demo-profile",
  name: id,
  path: `/demo/${id}`,
  pinned: false,
  worktrees: [
    {
      id: `${id}-wt`, repoId: id, branch: "main", path: `/demo/${id}`, dirty: 0, ahead: 0,
      behind: 0, behindDefault: 0, defaultBranch: "main", mergedIntoDefault: false,
      divergedFromDefault: false, isDefaultBranch: true, pinned: false, isPrimary: true
    }
  ]
})) satisfies Repo[] as Repo[];

/** What a user or the outside world can do. */
const OPS = [
  // Aimed at the page, so only possible while no dialog covers it.
  "clone", "fork", "editProfile", "setup", "menu", "diff", "fetchOlder",
  // Aimed at the window. The keyboard, the menu bar, another window.
  "keyK", "keyF", "menuNewProfile", "menuReplay", "revealRepo", "revealBranch",
  // Replies to something asked earlier.
  "forkReady", "sshNeeded", "confirm",
  "escape"
] as const;
type Op = (typeof OPS)[number];
const PAGE: ReadonlySet<Op> = new Set(["clone", "fork", "editProfile", "setup", "menu", "diff", "fetchOlder"]);
const COMMANDS: ReadonlySet<Op> = new Set([
  "keyK", "keyF", "menuNewProfile", "menuReplay", "revealRepo", "revealBranch"
]);

const LAYER = ".overlay-backdrop, .onboarding-wizard-overlay";
const layers = (): HTMLElement[] =>
  [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')].map(
    (el) => el.closest<HTMLElement>(LAYER) ?? el
  );
/** Later in the list is painted later: z-index, then document order. */
const byPaint = (a: HTMLElement, b: HTMLElement): number => {
  const z = (el: HTMLElement): number => Number(getComputedStyle(el).zIndex);
  if (z(a) !== z(b)) return z(a) - z(b);
  return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 ? -1 : 1;
};
const hidden = (el: HTMLElement): boolean => {
  for (let node: HTMLElement | null = el; node !== null; node = node.parentElement) {
    if (getComputedStyle(node).display === "none") return true;
  }
  return false;
};
/** What the reader would call it: its title, else its accessible name. */
const name = (el: HTMLElement | undefined): string => {
  const surface = el?.closest('[aria-modal="true"]') ?? el?.querySelector('[aria-modal="true"]');
  return (
    surface?.querySelector(".modal__title")?.textContent ??
    surface?.getAttribute("aria-label") ??
    surface?.textContent?.slice(0, 40) ??
    "none"
  );
};

/** Each layer's z-index as the app's own stylesheet declares it. */
function layerStyles(): string {
  const css = readFileSync(join(__dirname, "styles/app.css"), "utf8");
  return [".overlay-backdrop", ".onboarding-wizard-overlay", ".pop-menu"]
    .map((selector) => {
      const body = css.split(`\n${selector} {`)[1]?.split("}")[0] ?? "";
      const z = /z-index:\s*(\d+)/.exec(body)?.[1];
      if (z === undefined) throw new Error(`${selector} declares no z-index`);
      return `${selector} { position: fixed; z-index: ${z}; }`;
    })
    .join("\n");
}

beforeAll(async () => {
  // App loads this one on first use; warm, it opens within the op that asked.
  await import("./features/sidebar/RepositorySetupSheet");
  const style = document.createElement("style");
  style.textContent = layerStyles();
  document.head.appendChild(style);
  const observer = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  vi.stubGlobal("IntersectionObserver", observer);
  vi.stubGlobal("ResizeObserver", observer);
});

let root: Root | null = null;
let container: HTMLElement | null = null;
const settle = (): Promise<void> => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
async function teardown(): Promise<void> {
  for (let open = currentDialog(); open !== null; open = currentDialog()) {
    const { id } = open;
    await act(async () => closeDialog(id, false));
  }
  if (root !== null) await act(async () => root!.unmount());
  container?.remove();
  root = null;
}
afterEach(teardown);

async function play(ops: readonly Op[]): Promise<void> {
  await teardown();
  window.localStorage.clear();
  window.localStorage.setItem(
    "pwrgit.worktreeSelection.demo-profile",
    JSON.stringify({ repoId: "demo-one", worktreeId: "demo-one-wt" })
  );
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const profile = {
    id: "demo-profile", name: "Demo", email: "demo@example.test", mono: "D",
    roots: ["/demo"], onboardingCompleted: true, showInMenu: true
  };
  mocks.profiles = {
    profiles: [profile], activeProfile: profile, loadState: { status: "ready" },
    pickDirectories: async () => []
  };
  mocks.tree = {
    repos, loadState: { status: "ready" }, refreshingRepoIds: new Set(), removalProgress: null
  };
  const held = new Map<string, (value: unknown) => void>();
  mocks.dispatch.mockReset().mockImplementation((command: string) => {
    if (command === "remote:inspectSshRecovery") {
      return Promise.resolve({
        ok: true,
        value: { remote: "origin", httpsUrl: "https://git.example/a", sshUrl: "git@git.example:a", pushUrlWillAlsoChange: false }
      });
    }
    // Everything else stays in flight until an op settles it.
    return new Promise((resolve) => held.set(command, resolve));
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root!.render(<App />));

  const click = (id: string) => act(async () => {
    const button = document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
    button.focus();
    button.click();
  });
  const key = (init: KeyboardEventInit) => act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })
    );
  });
  const emit = (event: string, payload?: unknown) =>
    act(async () => mocks.subscribers.get(event)!(payload));
  const reply = (command: string, value: unknown) => act(async () => {
    held.get(command)?.(value);
    held.delete(command);
  });
  const run: Record<Op, () => Promise<void>> = {
    clone: () => click("clone"),
    fork: () => click("fork"),
    editProfile: () => click("editProfile"),
    setup: () => click("setup"),
    menu: () => click("menu"),
    diff: () => click("diff"),
    fetchOlder: () => act(async () => {
      const button = container!.querySelector<HTMLElement>(".graph-shallow-note button");
      if (button !== null && !hidden(button)) button.click();
    }),
    keyK: () => key({ key: "k", metaKey: true }),
    keyF: () => key({ key: "f", metaKey: true }),
    menuNewProfile: () => emit("ui:newProfile"),
    menuReplay: () => emit("ui:replayOnboarding"),
    revealRepo: () =>
      emit("ui:revealRepo", { profileId: "demo-profile", repoId: "demo-two", worktreeId: null, branch: null }),
    revealBranch: () =>
      emit("ui:revealRepo", {
        profileId: "demo-profile", repoId: "demo-two", worktreeId: null, branch: { kind: "local", name: "topic" }
      }),
    forkReady: () => reply("repo:forkDialogPrepare", { ok: false, error: { kind: "remote", code: "x", message: "x" } }),
    sshNeeded: () =>
      reply("remote:deepenHistory", { ok: false, error: { kind: "remote", code: "authentication_required", message: "x" } }),
    confirm: () => act(async () => { void confirmDialog({ title: "Discard changes?", message: "Demo" }); }),
    escape: () => key({ key: "Escape" })
  };
  const place = (): string | undefined =>
    document.querySelector<HTMLElement>('[data-testid="place"]')!.dataset["worktree"];

  /** Open dialogs, oldest first: the model. */
  let open: HTMLElement[] = [];
  const trail: string[] = [];
  for (const op of ops) {
    // A scrim covers the page, and a second confirm waits its turn.
    if (PAGE.has(op) && open.length > 0) continue;
    if (op === "confirm" && currentDialog() !== null) continue;
    // Escape with a menu up is the menu's.
    const menuUp = document.querySelector('[role="menu"]') !== null;
    const before = open;
    const named = before.map(name);
    const placeBefore = place();
    trail.push(op);
    await run[op]();
    await settle();

    const now = layers();
    open = [...before.filter((el) => now.includes(el)), ...now.filter((el) => !before.includes(el))];
    const at = `after ${trail.join(", ")}`;
    const top = open.at(-1);

    if (before.length > 0 && COMMANDS.has(op)) {
      expect(open.map(name), `${at}: a command opened, closed or replaced a dialog`).toEqual(named);
    }
    if (before.length > 0 && open.length > 0) {
      expect(place(), `${at}: the window moved behind a dialog`).toBe(placeBefore);
    }
    if (op === "escape" && !menuUp && before.length > 0) {
      const left = before.slice(0, -1);
      // A reveal that was waiting for the last dialog may open its own.
      if (left.length > 0) expect(open.map(name), `${at}: Escape closes the top one`).toEqual(named.slice(0, -1));
      else expect(open.includes(before[0]!), `${at}: Escape closes the top one`).toBe(false);
    }
    if (top === undefined) continue;
    expect(open.filter(hidden).map(name), `${at}: an open dialog is not drawn`).toEqual([]);
    expect(name([...open].sort(byPaint).at(-1)), `${at}: the newest is on top`).toBe(name(top));
    expect(top.contains(document.activeElement), `${at}: ${name(top)} has the keyboard`).toBe(true);
    if (before.length < open.length) {
      expect(document.querySelectorAll('[role="menu"]'), `${at}: a menu covers it`).toHaveLength(0);
    }
  }
}

describe("dialogs, commands and late replies", () => {
  it("keeps the newest dialog on top, alone with the keyboard", async () => {
    await fc.assert(
      fc
        .asyncProperty(fc.array(fc.constantFrom(...OPS), { minLength: 2, maxLength: 10, size: "max" }), play)
        .afterEach(teardown),
      { numRuns: Number(process.env["PWRGIT_MODAL_RUNS"] ?? 40) }
    );
  });

  // Each sequence below broke one rule, shrunk by the property above.
  it.each<[string, Op[]]>([
    ["⌘K does nothing under Clone", ["clone", "keyK"]],
    ["⌘F does nothing under a profile form", ["editProfile", "keyF"]],
    ["New Profile does not replace a form being edited", ["editProfile", "menuNewProfile"]],
    ["Replay Setup does not open over a dialog", ["clone", "menuReplay"]],
    ["⌘K does not open the palette behind the setup wizard", ["menuReplay", "keyK"]],
    ["a confirm is drawn above the setup wizard", ["menuReplay", "confirm"]],
    ["Escape answers the confirm, not the wizard under it", ["menuReplay", "confirm", "escape"]],
    ["another window's reveal waits for the dialog", ["clone", "revealRepo", "escape"]],
    ["another window's branch waits for the dialog", ["clone", "revealBranch", "escape"]],
    ["SSH recovery opens above a dialog opened meanwhile", ["fetchOlder", "clone", "sshNeeded"]],
    ["SSH recovery is drawn when a diff hides the lineage", ["fetchOlder", "diff", "sshNeeded"]],
    ["Fork… does not open over a dialog opened meanwhile", ["fork", "editProfile", "forkReady"]],
    ["the palette takes down an open menu", ["menu", "keyK"]]
  ])("%s", async (_promise, ops) => {
    await play(ops);
  });

  it("leaves Ctrl+K to a dialog's text field, where macOS edits with it", async () => {
    await play(["clone"]);
    const event = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => { document.activeElement!.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(false);
  });
});
