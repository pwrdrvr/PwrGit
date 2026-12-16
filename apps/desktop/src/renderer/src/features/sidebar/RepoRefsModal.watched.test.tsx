// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  err,
  ok,
  type LocalBranchSummary,
  type RepoRefs,
  type Repo,
  type Worktree
} from "@pwrgit/shared";

type Handler = (event: { repoId: string; profileId: string }) => void;
const dispatchMock = vi.hoisted(() => vi.fn());
const handlers = vi.hoisted(() => new Map<string, Set<(event: never) => void>>());
vi.mock("../../lib/pwrgit", () => ({
  dispatch: dispatchMock,
  subscribe: (channel: string, handler: (event: never) => void) => {
    const set = handlers.get(channel) ?? new Set();
    set.add(handler);
    handlers.set(channel, set);
    return () => set.delete(handler);
  }
}));
const showErrorToast = vi.hoisted(() => vi.fn());
vi.mock("../../lib/toast", () => ({ showErrorToast, showInfoToast: vi.fn() }));
vi.mock("../../lib/copyText", () => ({ copyText: vi.fn(async () => undefined) }));

import { RepoRefsModal } from "./RepoRefsModal";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const worktree = (id: string, branch: string, path: string, isPrimary = false): Worktree => ({
  id,
  repoId: "repo-1",
  path,
  branch,
  head: "a".repeat(40),
  isMain: isPrimary,
  isPrimary,
  isBare: false,
  isDetached: false,
  isLocked: false,
  isPrunable: false,
  dirty: false,
  conflicted: 0,
  modified: 0,
  staged: 0,
  untracked: 0,
  ahead: 0,
  behind: 0,
  behindDefault: 0,
  defaultBranch: "main",
  mergedIntoDefault: false,
  divergedFromDefault: false,
  isDefaultBranch: isPrimary,
  pinned: false
} as unknown as Worktree);
const primary = worktree("wt-1", "main", "/repos/widget", true);
const review = worktree("wt-2", "release", "/repos/widget-release");
const repo: Repo = {
  id: "repo-1",
  name: "widget",
  path: "/repos/widget",
  profileId: "profile-1",
  pinned: false,
  worktrees: [primary, review]
};
const local = (name: string, extra: Partial<LocalBranchSummary> = {}): LocalBranchSummary => ({
  name,
  fullName: `refs/heads/${name}`,
  head: "a".repeat(40),
  ahead: 0,
  behind: 0,
  tracking: "up_to_date",
  checkedOutWorktreeIds: [],
  ...extra
});
const remote = (name: string) => ({
  name,
  fetchUrl: `git@example.test:acme/${name}.git`,
  pushUrl: `git@example.test:acme/${name}.git`,
  skipFetchAll: false,
  previewBranches: [],
  branchCount: 2
});
const refs: RepoRefs = {
  branches: [
    local("main", { upstream: "origin/main", checkedOutWorktreeIds: ["wt-1"] }),
    // Watched through its upstream, held by a linked worktree.
    local("release", { upstream: "origin/release/2.0", checkedOutWorktreeIds: ["wt-2"] }),
    // Same name as a watched branch, no upstream: the folded local.
    local("spike", { tracking: "unpublished" }),
    // Same name as a watched branch, but it tracks another remote.
    local("hotfix", { upstream: "upstream/hotfix" }),
    // No upstream at all: nothing to watch from its menu.
    local("mapped", { upstream: "origin/stable", watchSource: { remote: "origin", branch: "release/tip" } }),
    local("scratch", { tracking: "unpublished" })
  ],
  previewTags: [],
  tagCount: 0,
  remotes: [remote("origin"), remote("upstream")] as unknown as RepoRefs["remotes"]
};
const remoteRow = (name: string, on = "origin") => ({
  name,
  qualifiedName: `${on}/${name}`,
  fullName: `refs/remotes/${on}/${name}`,
  head: "b".repeat(40)
});

let watched: Array<{ remote: string; branch: string; trackingRef?: string | null }>;
let setTracking: (request: { tracked: boolean }) => Promise<unknown>;
let container: HTMLDivElement;
let root: Root;
const onCreateWorktree = vi.fn();
const onClose = vi.fn();

beforeEach(() => {
  watched = [
    { remote: "origin", branch: "release/2.0" },
    { remote: "origin", branch: "spike" },
    { remote: "origin", branch: "hotfix" },
    { remote: "upstream", branch: "docs" }
  ];
  setTracking = async () => ok({ changed: true });
  dispatchMock.mockImplementation(
    (channel: string, request: { remote?: string; remoteName?: string; tracked?: boolean; branch?: string }) => {
      if (channel === "forge:hosts") return Promise.resolve(ok({ hosts: [], overrides: {} }));
      if (channel === "pr:openList") {
        return Promise.resolve(ok({ forge: null, fetchedAt: null, truncated: false, entries: [], remotes: [] }));
      }
      if (channel === "repo:trackedBranches") return Promise.resolve(ok(watched.map((w) => ({ ...w }))));
      if (channel === "repo:setBranchTracking") return setTracking(request as { tracked: boolean });
      if (channel === "repo:remoteBranches") {
        return Promise.resolve(ok({ rows: [remoteRow("feature/x"), remoteRow("spike"),
          { ...remoteRow("stable"), watchSource: { remote: "origin", branch: "release/tip" } }], total: 3 }));
      }
      return Promise.resolve(ok({ rows: [], total: 0 }));
    }
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  handlers.clear();
  vi.resetAllMocks();
});

const settle = (ms = 0): Promise<void> =>
  act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

async function show(initialTab: "branches" | "remotes" | "watched"): Promise<void> {
  await act(async () => {
    root.render(
      <RepoRefsModal
        repo={repo}
        refs={refs}
        focusedWorktree={primary}
        now={0}
        initialTab={initialTab}
        onRefresh={() => undefined}
        onRevealWorktree={() => undefined}
        onCreateWorktree={onCreateWorktree}
        onClose={onClose}
      />
    );
  });
  // The remote pages are debounced (SEARCH_DEBOUNCE_MS).
  await settle(260);
}

const dialog = (): HTMLElement => container.querySelector<HTMLElement>('[role="dialog"]')!;
const labelled = (label: string): HTMLElement | null =>
  dialog().querySelector<HTMLElement>(`[aria-label="${label}"]`);
const rows = (): HTMLElement[] => [...dialog().querySelectorAll<HTMLElement>("[data-refs-row]")];
const rowFor = (text: string): HTMLElement => rows().find((row) => row.textContent?.includes(text))!;
const buttonsIn = (row: HTMLElement): string[] =>
  [...row.querySelectorAll<HTMLElement>(".refs-row-actions button")].map(
    (button) => button.getAttribute("aria-label") ?? button.textContent ?? ""
  );
const trackingCalls = (): unknown[] =>
  dispatchMock.mock.calls.filter(([channel]) => channel === "repo:setBranchTracking").map(([, request]) => request);
const listReads = (): number =>
  dispatchMock.mock.calls.filter(([channel]) => channel === "repo:trackedBranches").length;
const openMenu = async (label: string): Promise<string[]> => {
  await act(async () => labelled(label)!.click());
  return [...document.querySelectorAll<HTMLElement>('.pop-menu [role="menuitem"]')].map(
    (item) => item.textContent ?? ""
  );
};
const choose = async (label: string): Promise<void> => {
  const item = [...document.querySelectorAll<HTMLElement>('.pop-menu [role="menuitem"]')].find((node) =>
    node.textContent?.startsWith(label)
  );
  await act(async () => item!.click());
};
const tab = (name: string): HTMLButtonElement =>
  [...dialog().querySelectorAll<HTMLButtonElement>(".refs-tabs button, [role='tab']")].find((button) =>
    button.textContent?.startsWith(name)
  )!;

describe("Watch on remote rows", () => {
  it("shows the eye pressed exactly for listed branches, with a constant name", async () => {
    await show("remotes");
    const spike = labelled("Watch origin/spike")!;
    const feature = labelled("Watch origin/feature/x")!;
    expect(spike.getAttribute("aria-pressed")).toBe("true");
    expect(feature.getAttribute("aria-pressed")).toBe("false");
    // Not the pin: Space on the row must not toggle the watch.
    expect(spike.hasAttribute("data-refs-pin")).toBe(false);
  });

  it("asks main to watch, shows it at once, and keeps it once main agrees", async () => {
    let resolve!: (value: unknown) => void;
    setTracking = () => new Promise((done) => (resolve = done));
    await show("branches");
    const eye = labelled("Watch origin/feature/x")!;
    await act(async () => eye.click());
    expect(trackingCalls()).toEqual([
      { repoId: "repo-1", remote: "origin", branch: "feature/x", tracked: true }
    ]);
    expect(labelled("Watch origin/feature/x")!.getAttribute("aria-pressed")).toBe("true");
    watched.push({ remote: "origin", branch: "feature/x" });
    await act(async () => resolve(ok({ changed: true })));
    await settle();
    expect(labelled("Watch origin/feature/x")!.getAttribute("aria-pressed")).toBe("true");
    expect(showErrorToast).not.toHaveBeenCalled();
  });

  it("keeps the newest intent through a watch, unwatch, watch sequence", async () => {
    const replies: Array<(value: unknown) => void> = [];
    setTracking = () => new Promise(done => replies.push(done));
    await show("branches");
    const eye = () => labelled("Watch origin/feature/x")!;
    for (let i = 0; i < 3; i++) await act(async () => eye().click());
    expect(replies).toHaveLength(3);
    // Main has committed both the add and removal by the time the first
    // reply triggers a read. The last add is still validating its remote.
    await act(async () => replies[0]!(ok({ changed: true })));
    expect(eye().getAttribute("aria-pressed")).toBe("true");
    await act(async () => replies[1]!(ok({ changed: true })));
    expect(eye().getAttribute("aria-pressed")).toBe("true");
    watched.push({ remote: "origin", branch: "feature/x" });
    await act(async () => replies[2]!(ok({ changed: true })));
    expect(eye().getAttribute("aria-pressed")).toBe("true");
  });

  it("puts the eye back and names the repository when main refuses", async () => {
    setTracking = async () => err({ code: "git_failed", message: "config is locked" });
    await show("remotes");
    await act(async () => labelled("Watch origin/spike")!.click());
    await settle();
    expect(trackingCalls()).toEqual([
      { repoId: "repo-1", remote: "origin", branch: "spike", tracked: false }
    ]);
    expect(labelled("Watch origin/spike")!.getAttribute("aria-pressed")).toBe("true");
    expect(showErrorToast).toHaveBeenCalledWith({
      title: "Couldn't stop watching origin/spike",
      message: "config is locked",
      subject: { repoId: "repo-1" }
    });
  });

  it("offers Watch branch first on a remote row's menu", async () => {
    await show("remotes");
    expect(await openMenu("Actions for origin/feature/x")).toEqual([
      "Watch branch",
      "Copy branch name",
      "Copy origin/feature/x"
    ]);
    await choose("Watch branch");
    expect(trackingCalls()).toEqual([
      { repoId: "repo-1", remote: "origin", branch: "feature/x", tracked: true }
    ]);
  });
});

describe("Watch on local rows", () => {
  it("uses the source head on both sides of a renamed fetch mapping", async () => {
    await show("branches");
    const items = await openMenu("Actions for mapped");
    expect(items).toContain("Watch origin/release/tipIts upstream stays as it is");
    await choose("Watch origin/release/tip");
    expect(trackingCalls()).toEqual([
      { repoId: "repo-1", remote: "origin", branch: "release/tip", tracked: true }
    ]);
    expect(labelled("Watch origin/release/tip")).not.toBeNull();
  });

  it("watches a local branch's upstream from its menu and leaves the upstream alone", async () => {
    await show("branches");
    const items = await openMenu("Actions for main");
    expect(items).toContain("Watch origin/mainIts upstream stays as it is");
    await choose("Watch origin/main");
    expect(trackingCalls()).toEqual([
      { repoId: "repo-1", remote: "origin", branch: "main", tracked: true }
    ]);
    // Nothing else was asked of main: no upstream change rides along.
    expect(
      dispatchMock.mock.calls.some(([channel]) => /upstream|setUpstream|branch:track/i.test(String(channel)))
    ).toBe(false);
  });

  it("marks a watched upstream and offers nothing on a branch without one", async () => {
    await show("branches");
    expect(rowFor("release").querySelector(".refs-upstream-watch")).not.toBeNull();
    expect(rowFor("scratch").querySelector(".refs-upstream-watch")).toBeNull();
    const items = await openMenu("Actions for scratch");
    expect(items.some((item) => item.startsWith("Watch ") || item.startsWith("Stop watching"))).toBe(false);
  });
});

describe("Watched tab", () => {
  it("lists every watched branch with where it is checked out", async () => {
    await show("watched");
    expect(tab("Watched").textContent).toContain("4");
    expect(rows()).toHaveLength(4);

    // Held through its upstream by another worktree: show it, nothing else.
    expect(rowFor("origin/release/2.0").textContent).toContain("widget-release");
    expect(buttonsIn(rowFor("origin/release/2.0"))).toEqual([
      "Show worktree widget-release",
      "Actions for origin/release/2.0"
    ]);
    // A same-named local branch with no upstream: switch to it.
    expect(rowFor("origin/spike").textContent).toContain("Local branch, no worktree");
    expect(buttonsIn(rowFor("origin/spike"))).toContain("New worktree");
    // A same-named local that tracks elsewhere: no switch onto the wrong one.
    expect(buttonsIn(rowFor("origin/hotfix"))).toEqual(["Actions for origin/hotfix"]);
    // No local branch: a new worktree starts from the remote ref.
    expect(rowFor("upstream/docs").textContent).toContain("Not checked out");
    const create = [...rowFor("upstream/docs").querySelectorAll("button")].find(
      (button) => button.textContent === "New worktree"
    )!;
    await act(async () => create.click());
    expect(onCreateWorktree).toHaveBeenCalledWith("docs", true, "refs/remotes/upstream/docs");
    expect(onClose).toHaveBeenCalled();
  });

  it("creates from the actual destination and omits actions on an unmapped watch", async () => {
    watched = [
      { remote: "origin", branch: "topic", trackingRef: "refs/remotes/origin/cache/topic" },
      { remote: "origin", branch: "gone", trackingRef: null }
    ];
    await show("watched");
    const create = [...rowFor("origin/topic").querySelectorAll("button")].find(
      button => button.textContent === "New worktree"
    )!;
    expect(buttonsIn(rowFor("origin/gone"))).toEqual(["Actions for origin/gone"]);
    await act(async () => create.click());
    expect(onCreateWorktree).toHaveBeenCalledWith("topic", true, "refs/remotes/origin/cache/topic");
  });

  it("filters by remote/branch and says how many it shows", async () => {
    await show("watched");
    const input = dialog().querySelector<HTMLInputElement>(".refs-search input")!;
    expect(input.placeholder).toBe("Filter watched…");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "ORIGIN/S");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(rows().map((row) => row.querySelector("small")?.textContent)).toEqual(["origin/spike"]);
    expect(dialog().textContent).toContain("Showing 1 of 4 watched");
    expect(tab("Watched").textContent).toContain("1");
  });

  it("drops a row at once on Stop watching, before main answers", async () => {
    let resolve!: (value: unknown) => void;
    setTracking = () => new Promise((done) => (resolve = done));
    await show("watched");
    const hasDocs = () => rows().some((row) => row.textContent?.includes("upstream/docs"));
    await openMenu("Actions for upstream/docs");
    await choose("Stop watching");
    expect(trackingCalls()).toEqual([
      { repoId: "repo-1", remote: "upstream", branch: "docs", tracked: false }
    ]);
    expect(hasDocs()).toBe(false);
    watched = watched.filter((w) => w.branch !== "docs");
    await act(async () => resolve(ok({ changed: true })));
    await settle();
    expect(hasDocs()).toBe(false);
    expect(dialog().textContent).toContain("3 watched · fetched with every sync");
  });

  it("says how to watch one when the list is empty, and Browse goes to Branches", async () => {
    watched = [];
    await show("watched");
    expect(dialog().textContent).toContain("No watched branches");
    const browse = [...dialog().querySelectorAll("button")].find(
      (button) => button.textContent === "Browse remote branches"
    )!;
    await act(async () => browse.click());
    await settle(260);
    expect(tab("Branches").classList.contains("is-active")).toBe(true);
    expect(labelled("Watch origin/feature/x")).not.toBeNull();
  });

  it("coalesces overlapping watch notifications and renders the last answer", async () => {
    await show("watched");
    const before = listReads();
    const count = 10;
    const notify = () => {
      for (const handler of handlers.get("repo:trackedBranchesChanged") ?? []) {
        (handler as Handler)({ repoId: "repo-1", profileId: "profile-1" });
      }
    };
    await act(async () => {
      for (let i = 0; i < count; i++) {
        watched.push({ remote: "origin", branch: "topic-" + i });
        notify();
      }
    });
    expect(rows()).toHaveLength(count + 4);
    expect(listReads() - before).toBeLessThanOrEqual(2);
  });

  it("re-reads only for this repository's own change event", async () => {
    await show("watched");
    const before = listReads();
    const emit = (event: Parameters<Handler>[0]) =>
      act(async () => {
        for (const handler of handlers.get("repo:trackedBranchesChanged") ?? []) {
          (handler as Handler)(event);
        }
      });
    await emit({ repoId: "repo-2", profileId: "profile-1" });
    await emit({ repoId: "repo-1", profileId: "profile-2" });
    expect(listReads()).toBe(before);
    watched.push({ remote: "origin", branch: "feature/x" });
    await emit({ repoId: "repo-1", profileId: "profile-1" });
    await settle();
    expect(listReads()).toBe(before + 1);
    expect(rows()).toHaveLength(5);
  });
});
