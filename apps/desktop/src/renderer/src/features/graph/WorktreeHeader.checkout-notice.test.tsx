// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { err, ok, type Worktree, type WorktreeState } from "@pwrgit/shared";

const bridge = vi.hoisted(() => ({ dispatch: vi.fn(), subscribe: vi.fn(() => () => undefined) }));
const switcher = vi.hoisted(() => ({ switchWorktreeToBranch: vi.fn() }));
vi.mock("../../lib/pwrgit", () => ({ ...bridge, windowProfileId: () => "profile-1" }));
vi.mock("../../lib/toast", () => ({
  showErrorToast: vi.fn(), showInfoToast: vi.fn(), dismissToastKey: vi.fn()
}));
vi.mock("../shell/WorktreeMenu", () => ({ WorktreeMenu: () => null }));
vi.mock("../shell/branchSwitch", () => switcher);

import { WorktreeHeader } from "./WorktreeHeader";

const repo = { id: "repo-1", profileId: "profile-1", name: "widgets", path: "/example/widgets" };
const worktree: Worktree = {
  id: "w1", repoId: "repo-1", branch: "feature", path: "/example/widgets",
  dirty: 0, ahead: 0, behind: 0, behindDefault: 3, defaultBranch: "main",
  mergedIntoDefault: false, divergedFromDefault: false, isDefaultBranch: false,
  pinned: false, isPrimary: true, tracking: "up_to_date"
};
const live: WorktreeState = {
  worktreeId: "w1", branch: "feature", head: "a".repeat(40), hasUpstream: true,
  ahead: 0, behind: 0, dirty: 0, behindDefault: 3, defaultBranch: "main",
  mergedIntoDefault: false, divergedFromDefault: false, isDefaultBranch: false,
  updatedAt: "2026-01-01T00:00:00.000Z"
};
const goneError = err({
  kind: "remote" as const, code: "upstream_branch_gone",
  message: "feature no longer exists on origin, so there is nothing to pull."
});

let container: HTMLDivElement;
let root: Root;
let pullResult: unknown;
const reveal = vi.fn();

const render = (row: Partial<Worktree> = {}, state: Partial<WorktreeState> = {}) =>
  act(async () => {
    root.render(
      <WorktreeHeader
        repo={repo} worktree={{ ...worktree, ...row }} state={{ ...live, ...state }}
        onRevealWorktree={reveal}
      />
    );
  });
const strip = () => container.querySelector(".checkout-notice");
const button = (scope: ParentNode | null, text: string) =>
  [...(scope?.querySelectorAll("button") ?? [])].find((b) => b.textContent === text);
const click = (target: HTMLElement | null | undefined) =>
  act(async () => {
    if (target == null) throw new Error("Nothing to click");
    target.click();
  });

beforeEach(() => {
  window.localStorage.clear();
  pullResult = new Promise(() => undefined);
  bridge.dispatch.mockImplementation((name: string) =>
    name === "remote:activities" ? Promise.resolve(ok([]))
      : name === "remote:pull" ? Promise.resolve(pullResult)
        : new Promise(() => undefined));
  switcher.switchWorktreeToBranch.mockResolvedValue("switched");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

it("offers the default branch, through the guarded switch, when the upstream is gone", async () => {
  await render({}, { upstreamGone: true });
  expect(strip()?.textContent).toContain("feature was deleted from the remote");
  await click(button(strip(), "Switch to main"));
  expect(switcher.switchWorktreeToBranch).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      repoId: "repo-1", worktreeId: "w1", worktreeLabel: "widgets",
      fromBranch: "feature", branch: "main"
    })
  );
  // Something else holds main: the header passes that on to the app.
  switcher.switchWorktreeToBranch.mock.calls[0]![0].onRevealWorktree("w2");
  expect(reveal).toHaveBeenCalledWith("w2");
});

it("switches once however often it is clicked, and not while a pull runs", async () => {
  let finish = (_: string): void => undefined;
  switcher.switchWorktreeToBranch.mockReturnValue(new Promise((done) => { finish = done; }));
  await render({}, { upstreamGone: true });
  await click(button(strip(), "Switch to main"));
  await click(button(strip(), "Switching to main…"));
  expect(switcher.switchWorktreeToBranch).toHaveBeenCalledTimes(1);
  await act(async () => finish("cancelled"));

  await click(container.querySelector<HTMLElement>('button[aria-label^="Pull"]'));
  await click(button(strip(), "Switch to main"));
  expect(switcher.switchWorktreeToBranch).toHaveBeenCalledTimes(1);
});

it("lets the quiet notice be turned off per repository, but never the finished one", async () => {
  await render();
  expect(strip()?.textContent).toContain("This primary checkout is on feature, not main.");
  await click(strip()?.querySelector<HTMLElement>(".checkout-notice__hide"));
  expect(strip()).toBeNull();
  await render({ branch: "other" }, { branch: "other" });
  expect(strip()).toBeNull();
  await render({}, { upstreamGone: true });
  expect(strip()).not.toBeNull();
  expect(strip()?.querySelector(".checkout-notice__hide")).toBeNull();
});

it("says nothing on a linked worktree or on the default branch", async () => {
  await render({ isPrimary: false }, { upstreamGone: true });
  expect(strip()).toBeNull();
  await render({ branch: "main", isDefaultBranch: true }, { branch: "main", isDefaultBranch: true });
  expect(strip()).toBeNull();
});

it("puts the switch on the failed Pull's card, even with a stale tracking ref and the notice off", async () => {
  pullResult = goneError;
  await render();
  await click(strip()?.querySelector<HTMLElement>(".checkout-notice__hide"));
  await click(container.querySelector<HTMLElement>('button[aria-label^="Pull"]'));
  const card = document.querySelector(".remote-activity__pinned");
  expect(card?.textContent).toContain("feature no longer exists on origin");
  await click(button(card, "Switch to main"));
  expect(switcher.switchWorktreeToBranch).toHaveBeenCalledTimes(1);
  expect(document.querySelector(".remote-activity__pinned")).toBeNull();
});

it.each([
  ["a linked worktree", { isPrimary: false }, goneError],
  ["another failure", {}, err({ kind: "remote" as const, code: "fetch_failed", message: "Offline" })]
])("offers no switch on the card for %s", async (_name, row, result) => {
  pullResult = result;
  await render(row);
  await click(container.querySelector<HTMLElement>('button[aria-label^="Pull"]'));
  const card = document.querySelector(".remote-activity__pinned");
  expect(card?.textContent).toContain("Pull failed");
  expect(button(card, "Switch to main")).toBeUndefined();
});
