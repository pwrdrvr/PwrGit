// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BranchRef, RetrackReview, TrackingChoices, TrackingOption } from "@pwrgit/shared";

const bridge = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("../../lib/pwrgit", () => ({ dispatch: bridge.dispatch }));
vi.mock("../../lib/toast", () => ({ showInfoToast: vi.fn() }));
vi.mock("../shell/branchSwitch", () => ({
  guardedSwitchBranch: vi.fn(() => Promise.resolve({ kind: "switched" }))
}));

import { showInfoToast } from "../../lib/toast";
import { guardedSwitchBranch } from "../shell/branchSwitch";
import { BranchSwitcher } from "./BranchSwitcher";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ok = <T,>(value: T) => ({ ok: true as const, value });
const head = (c: string) => c.repeat(40);

// The disktree report: main tracks origin; pwrdisk's main is two ahead.
const branches: BranchRef[] = [
  { name: "main", isRemote: false, isCurrent: true, upstream: "origin/main" },
  { name: "fix/mark", isRemote: false, isCurrent: false },
  { name: "origin/main", isRemote: true, isCurrent: false, remote: "origin", remoteBranch: "main" },
  { name: "pwrdisk/main", isRemote: true, isCurrent: false, remote: "pwrdisk", remoteBranch: "main" },
  { name: "upstream/main", isRemote: true, isCurrent: false, remote: "upstream", remoteBranch: "main" }
];
const option = (remote: string, over: Partial<TrackingOption> = {}): TrackingOption => ({
  remote,
  remoteBranch: "main",
  ref: `${remote}/main`,
  head: head("1"),
  ahead: 0,
  behind: 0,
  tracked: false,
  ...over
});
const choices: TrackingChoices = {
  branch: "main",
  head: head("1"),
  upstream: "origin/main",
  options: [
    option("origin", { tracked: true, nameWithOwner: "huntharo/disktree", canPush: true }),
    option("pwrdisk", { head: head("2"), behind: 2, nameWithOwner: "pwrdrvr/PwrDisk" }),
    option("upstream", { nameWithOwner: "tobi/disktree" })
  ]
};
const review: RetrackReview = {
  branch: "main",
  head: head("1"),
  upstreamRef: "refs/remotes/origin/main",
  from: choices.options[0] ?? null,
  target: choices.options[1] as TrackingOption,
  unpushed: 0,
  leavingOn: null,
  arriving: [
    { hash: head("2"), subject: "pwrdisk two" },
    { hash: head("3"), subject: "pwrdisk one" }
  ],
  checkout: { kind: "here", dirty: 0 },
  pushOverride: null,
  copyName: "main-before-pwrdisk"
};

let container: HTMLDivElement;
let root: Root;
const onClose = vi.fn();

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  bridge.dispatch.mockImplementation((name: string) => {
    if (name === "branch:list") return Promise.resolve(ok(branches));
    if (name === "remote:trackingOptions") return Promise.resolve(ok(choices));
    if (name === "remote:inspectRetrack") return Promise.resolve(ok(review));
    if (name === "remote:retrack") return Promise.resolve(ok({ moved: true, copied: null }));
    return new Promise(() => undefined);
  });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

const flush = async () => {
  for (let i = 0; i < 6; i += 1) await act(async () => Promise.resolve());
};
const mount = async () => {
  await act(async () => {
    root.render(
      <BranchSwitcher
        worktreeId="wt-1"
        worktreeLabel="disktree"
        currentBranch="main"
        onHeldElsewhere={vi.fn()}
        onClose={onClose}
      />
    );
  });
  await flush();
};
const input = () => container.querySelector<HTMLInputElement>(".overlay-search input");
const rowNames = () =>
  [...container.querySelectorAll(".overlay-results [role='option'] .branch-item__name")].map(
    (el) => el.firstChild?.textContent
  );
const key = async (k: string) => {
  await act(async () => {
    input()?.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
  });
  await flush();
};
const type = async (text: string) => {
  const el = input();
  if (el === null) throw new Error("no input");
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(el, text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
};

describe("BranchSwitcher", () => {
  it("finds another remote's main through the local row's chip", async () => {
    await mount();
    expect(rowNames()).toEqual(["main", "fix/mark"]);
    await type("pwrdisk/main");
    expect(rowNames()).toEqual(["main"]);
    const chip = container.querySelector(".branch-track");
    expect(chip?.classList.contains("is-changed")).toBe(true);
    expect(chip?.textContent).toBe("track pwrdisk/main");
    expect(container.querySelector(".branch-track__hint")?.textContent).toBe("↓2");
    expect(container.querySelector(".overlay-foot")?.textContent).toContain("Changes what this branch tracks");
  });

  it("opens the remote menu from the keyboard, with each remote's relation", async () => {
    await mount();
    await key("ArrowRight");
    const items = [...document.querySelectorAll(".branch-track-menu__item")];
    expect(items.map((el) => el.querySelector(".branch-track-menu__rel")?.textContent)).toEqual([
      "same commit",
      "↓2 fast-forward",
      "same commit"
    ]);
    expect(items[0]?.querySelector(".branch-track-menu__check svg")).not.toBeNull();
    await key("ArrowDown");
    await key("Enter");
    // Picking a remote opens the review; nothing has changed yet.
    expect(bridge.dispatch).toHaveBeenCalledWith("remote:inspectRetrack", {
      worktreeId: "wt-1",
      branch: "main",
      remote: "pwrdisk",
      remoteBranch: "main"
    });
    expect(bridge.dispatch).not.toHaveBeenCalledWith("remote:retrack", expect.anything());
    expect(container.querySelector(".retrack__title")?.textContent).toBe("Track pwrdisk/main for main");
  });

  it("confirms a fast-forward in the review, then closes with a receipt", async () => {
    await mount();
    await type("pwrdisk/main");
    await key("Enter");
    const cta = container.querySelector<HTMLButtonElement>(".retrack__foot .modal__create");
    expect(cta?.textContent).toBe("Track and fast-forward");
    expect(container.querySelector(".retrack__cmd")?.textContent).toBe(
      "git merge --ff-only 2222222 · git branch --set-upstream-to=pwrdisk/main main"
    );
    await act(async () => cta?.click());
    await flush();
    expect(bridge.dispatch).toHaveBeenCalledWith("remote:retrack", {
      worktreeId: "wt-1",
      branch: "main",
      remote: "pwrdisk",
      remoteBranch: "main",
      head: head("1"),
      targetHead: head("2"),
      upstreamRef: "refs/remotes/origin/main",
      move: "forward"
    });
    expect(showInfoToast).toHaveBeenCalledWith({
      title: "main tracks pwrdisk/main",
      message: "Fast-forwarded 2 commits."
    });
    expect(onClose).toHaveBeenCalled();
    // Already checked out here: no switch.
    expect(guardedSwitchBranch).not.toHaveBeenCalled();
  });

  it("goes back to the list from the review without changing anything", async () => {
    await mount();
    await type("pwrdisk/main");
    await key("Enter");
    await act(async () => container.querySelector<HTMLButtonElement>(".retrack__back")?.click());
    await flush();
    expect(rowNames()).toEqual(["main"]);
    expect(bridge.dispatch).not.toHaveBeenCalledWith("remote:retrack", expect.anything());
  });

  it("takes focus into the review, so Esc goes back to the list", async () => {
    await mount();
    await type("pwrdisk/main");
    await key("Enter");
    const panel = container.querySelector<HTMLElement>(".overlay-panel.retrack");
    expect(document.activeElement).toBe(panel);
    await act(async () => {
      panel?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await flush();
    expect(container.querySelector(".retrack")).toBeNull();
    expect(rowNames()).toEqual(["main"]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps the menu's highlight on the same remote when the options land in another order", async () => {
    let release: (() => void) | undefined;
    bridge.dispatch.mockImplementation((name: string) => {
      // Recency puts upstream before pwrdisk; the options sort by name.
      if (name === "branch:list") {
        return Promise.resolve(ok([branches[0], branches[1], branches[2], branches[4], branches[3]]));
      }
      if (name === "remote:trackingOptions") {
        return new Promise((resolve) => {
          release = () => resolve(ok(choices));
        });
      }
      if (name === "remote:inspectRetrack") return Promise.resolve(ok(review));
      return new Promise(() => undefined);
    });
    await mount();
    await key("ArrowRight");
    await key("ArrowDown");
    const highlighted = () =>
      document.querySelector(".branch-track-menu__item.is-selected .branch-track-menu__name")?.firstChild?.textContent;
    expect(highlighted()).toBe("upstream");
    await act(async () => release?.());
    await flush();
    expect(highlighted()).toBe("upstream");
    await key("Enter");
    expect(bridge.dispatch).toHaveBeenCalledWith("remote:inspectRetrack", expect.objectContaining({ remote: "upstream" }));
  });

  it("reports a reset as a reset, not a fast-forward", async () => {
    const diverged: RetrackReview = {
      ...review,
      target: { ...(choices.options[1] as TrackingOption), ahead: 1, behind: 2 },
      leavingOn: "origin/main",
      arriving: []
    };
    bridge.dispatch.mockImplementation((name: string) => {
      if (name === "branch:list") return Promise.resolve(ok(branches));
      if (name === "remote:trackingOptions") return Promise.resolve(ok(choices));
      if (name === "remote:inspectRetrack") return Promise.resolve(ok(diverged));
      if (name === "remote:retrack") return Promise.resolve(ok({ moved: true, copied: null }));
      return new Promise(() => undefined);
    });
    await mount();
    await type("pwrdisk/main");
    await key("Enter");
    const move = [...container.querySelectorAll<HTMLButtonElement>(".retrack__choice")][1];
    await act(async () => move?.click());
    await act(async () => container.querySelector<HTMLButtonElement>(".retrack__foot .modal__create")?.click());
    await flush();
    expect(bridge.dispatch).toHaveBeenCalledWith("remote:retrack", expect.objectContaining({ move: "reset" }));
    expect(showInfoToast).toHaveBeenCalledWith({
      title: "main tracks pwrdisk/main",
      message: "main now matches pwrdisk/main."
    });
  });

  it("still switches a plain row", async () => {
    await mount();
    await key("ArrowDown");
    await key("Enter");
    expect(guardedSwitchBranch).toHaveBeenCalledWith(expect.objectContaining({ branch: "fix/mark" }));
  });

  it("discovers an unfetched remote branch via Check remotes and fetches only that branch before switching", async () => {
    bridge.dispatch.mockImplementation((name: string) => {
      if (name === "branch:list") return Promise.resolve(ok(branches));
      if (name === "remote:discoverBranches") {
        return Promise.resolve(
          ok({
            rows: [
              {
                remote: "origin",
                name: "codex/m5-navigation-traffic",
                qualifiedName: "origin/codex/m5-navigation-traffic",
                sourceRef: "refs/heads/codex/m5-navigation-traffic",
                head: head("9"),
                trackingRef: "refs/remotes/origin/codex/m5-navigation-traffic"
              }
            ],
            total: 1,
            unfetchedTotal: 1,
            remotesChecked: ["origin"],
            failures: []
          })
        );
      }
      if (name === "remote:fetchBranch") {
        return Promise.resolve(
          ok({
            remote: "origin",
            branch: "codex/m5-navigation-traffic",
            trackingRef: "refs/remotes/origin/codex/m5-navigation-traffic",
            watched: false
          })
        );
      }
      return new Promise(() => undefined);
    });

    await act(async () => {
      root.render(
        <BranchSwitcher
          repoId="repo-pwragent"
          worktreeId="wt-1"
          worktreeLabel="PwrAgent"
          currentBranch="main"
          onHeldElsewhere={vi.fn()}
          onClose={onClose}
        />
      );
    });
    await flush();

    await type("codex/m5-navigation-traffic");
    const checkBtn = [...container.querySelectorAll<HTMLButtonElement>(".overlay-empty button")].find(
      (btn) => btn.textContent?.trim() === "Check remotes"
    );
    expect(checkBtn).toBeDefined();
    await act(async () => checkBtn!.click());
    await flush();

    expect(bridge.dispatch).toHaveBeenCalledWith("remote:discoverBranches", {
      repoId: "repo-pwragent",
      query: "codex/m5-navigation-traffic",
      force: true
    });
    const option = container.querySelector<HTMLElement>('[role="option"]');
    expect(option?.textContent).toContain("origin/codex/m5-navigation-traffic");
    expect(option?.textContent).toContain("not fetched");

    await act(async () => option!.click());
    await flush();
    expect(bridge.dispatch).toHaveBeenCalledWith("remote:fetchBranch", {
      repoId: "repo-pwragent",
      remote: "origin",
      branch: "codex/m5-navigation-traffic"
    });
    expect(guardedSwitchBranch).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: "codex/m5-navigation-traffic",
        trackingRef: "refs/remotes/origin/codex/m5-navigation-traffic"
      })
    );
  });

  it("ignores stale Check remotes responses if the query changed while discovery was in flight", async () => {
    let resolveDiscover!: (value: ReturnType<typeof ok>) => void;
    bridge.dispatch.mockImplementation((name: string) => {
      if (name === "branch:list") {
        return Promise.resolve(ok(branches));
      }
      if (name === "remote:discoverBranches") {
        return new Promise((resolve) => {
          resolveDiscover = resolve;
        });
      }
      return Promise.resolve(ok(null));
    });

    await act(async () => {
      root.render(
        <BranchSwitcher
          repoId="repo-pwragent"
          worktreeId="wt-1"
          worktreeLabel="PwrAgent"
          currentBranch="main"
          onHeldElsewhere={vi.fn()}
          onClose={onClose}
        />
      );
    });
    await flush();

    await type("foo");
    const checkBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Check remotes"
    )!;
    await act(async () => checkBtn.click());

    // Change query while discovery for "foo" is still in flight.
    await type("bar");

    // Resolve stale "foo" response.
    await act(async () => {
      resolveDiscover(
        ok({
          rows: [
            {
              remote: "origin",
              name: "foo-branch",
              qualifiedName: "origin/foo-branch",
              sourceRef: "refs/heads/foo-branch",
              trackingRef: "refs/remotes/origin/foo-branch",
              head: "1".repeat(40)
            }
          ],
          total: 1,
          unfetchedTotal: 1,
          remotesChecked: ["origin"],
          failures: []
        })
      );
    });
    await flush();

    // Stale "foo-branch" must NOT appear while the input says "bar".
    expect(container.textContent).not.toContain("origin/foo-branch");
  });

  it("does not switch branch after unmount if closed while fetching a discovered branch", async () => {
    let resolveFetch!: (value: ReturnType<typeof ok>) => void;
    bridge.dispatch.mockImplementation((name: string) => {
      if (name === "branch:list") return Promise.resolve(ok(branches));
      if (name === "remote:discoverBranches") {
        return Promise.resolve(
          ok({
            rows: [
              {
                remote: "origin",
                name: "codex/m5-navigation-traffic",
                qualifiedName: "origin/codex/m5-navigation-traffic",
                sourceRef: "refs/heads/codex/m5-navigation-traffic",
                head: head("9"),
                trackingRef: "refs/remotes/origin/codex/m5-navigation-traffic"
              }
            ],
            total: 1,
            unfetchedTotal: 1,
            remotesChecked: ["origin"],
            failures: []
          })
        );
      }
      if (name === "remote:fetchBranch") {
        return new Promise((resolve) => {
          resolveFetch = resolve;
        });
      }
      return Promise.resolve(ok(null));
    });

    await act(async () => {
      root.render(
        <BranchSwitcher
          repoId="repo-pwragent"
          worktreeId="wt-1"
          worktreeLabel="PwrAgent"
          currentBranch="main"
          onHeldElsewhere={vi.fn()}
          onClose={onClose}
        />
      );
    });
    await flush();

    await type("codex/m5-navigation-traffic");
    const checkBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Check remotes"
    )!;
    await act(async () => checkBtn.click());
    await flush();

    const option = container.querySelector<HTMLElement>('[role="option"]')!;
    await act(async () => option.click());

    // User closes the picker while remote:fetchBranch is still in flight.
    await act(async () => root.unmount());

    await act(async () => {
      resolveFetch(
        ok({
          remote: "origin",
          branch: "codex/m5-navigation-traffic",
          trackingRef: "refs/remotes/origin/codex/m5-navigation-traffic",
          watched: false
        })
      );
    });
    await flush();

    expect(guardedSwitchBranch).not.toHaveBeenCalled();
  });

  it("opens RetrackReview instead of bare-switching when a discovered remote branch shares a local branch name", async () => {
    bridge.dispatch.mockImplementation((name: string) => {
      if (name === "branch:list") return Promise.resolve(ok(branches));
      if (name === "remote:discoverBranches") {
        return Promise.resolve(
          ok({
            rows: [
              {
                remote: "pwrdisk",
                name: "fix/mark",
                qualifiedName: "pwrdisk/fix/mark",
                sourceRef: "refs/heads/fix/mark",
                head: head("7"),
                trackingRef: "refs/remotes/pwrdisk/fix/mark"
              }
            ],
            total: 1,
            unfetchedTotal: 1,
            remotesChecked: ["pwrdisk"],
            failures: []
          })
        );
      }
      if (name === "remote:fetchBranch") {
        return Promise.resolve(
          ok({
            remote: "pwrdisk",
            branch: "fix/mark",
            trackingRef: "refs/remotes/pwrdisk/fix/mark",
            watched: false
          })
        );
      }
      if (name === "remote:inspectRetrack") {
        return new Promise(() => undefined);
      }
      return Promise.resolve(ok(null));
    });

    await act(async () => {
      root.render(
        <BranchSwitcher
          repoId="repo-pwragent"
          worktreeId="wt-1"
          worktreeLabel="PwrAgent"
          currentBranch="main"
          onHeldElsewhere={vi.fn()}
          onClose={onClose}
        />
      );
    });
    await flush();

    await type("fix/mark");
    const checkBtn = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (btn) => btn.textContent?.trim() === "Check remotes"
    )!;
    await act(async () => checkBtn.click());
    await flush();

    const discoveredOpt = [...container.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (el) => el.textContent?.includes("pwrdisk/fix/mark")
    )!;
    await act(async () => discoveredOpt.click());
    await flush();

    // Must NOT silently bare-switch to existing local `fix/mark`.
    expect(guardedSwitchBranch).not.toHaveBeenCalled();
    expect(container.querySelector(".retrack")).not.toBeNull();
  });
});
