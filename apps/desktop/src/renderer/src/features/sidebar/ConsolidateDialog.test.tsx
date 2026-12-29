// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  err,
  ok,
  type ConsolidationPlan,
  type ConsolidationResult,
  type Repo
} from "@pwrgit/shared";

const { dispatch } = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("../../lib/pwrgit", () => ({ dispatch, subscribe: vi.fn() }));

import { ConsolidateDialog } from "./ConsolidateDialog";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const github: Repo = {
  id: "repo-gh",
  name: "PwrGit",
  path: "/Users/me/github/PwrGit",
  profileId: "profile-1",
  pinned: false,
  worktrees: []
};

const planOf = (over: Partial<ConsolidationPlan> = {}): ConsolidationPlan => ({
  token: "t1",
  kept: { repoId: "repo-gh", name: "PwrGit", path: "/Users/me/github/PwrGit", worktrees: 4 },
  outgoing: { repoId: "repo-gl", name: "PwrGit", path: "/Users/me/gitlab/PwrGit", worktrees: 2 },
  relation: "contains",
  counts: { keptAhead: 214, outgoingAhead: 0 },
  remotes: [{ name: "origin", as: "gitlab", fetchUrl: "git@gitlab.com:me/PwrGit.git", kind: "add" }],
  branches: [
    { kind: "create", name: "spike/ci", sha: "a".repeat(40) },
    { kind: "rename", name: "fix/ci-cache", to: "fix/ci-cache-from-gitlab", sha: "b".repeat(40) },
    { kind: "skip", name: "main", sha: "c".repeat(40), reason: "contained" }
  ],
  tags: 0,
  stashes: 1,
  worktrees: [
    { path: "/Users/me/gitlab/PwrGit-wt/mr-review", id: "mr-review", branch: "mr-review", head: "d".repeat(40) }
  ],
  lfsObjects: 0,
  mirrorCandidate: "gitlab",
  blockers: [],
  ...over
});

const result: ConsolidationResult = {
  keptRepoId: "repo-gh",
  addedRemotes: ["gitlab"],
  createdBranches: 1,
  fastForwarded: 0,
  renamed: [{ from: "fix/ci-cache", to: "fix/ci-cache-from-gitlab" }],
  stashes: 1,
  worktrees: 1,
  trashed: true,
  mirror: "gitlab"
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  dispatch.mockReset();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

const render = async (onDone = vi.fn(), onClose = vi.fn()) => {
  await act(async () => {
    root.render(
      <ConsolidateDialog
        repo={github}
        others={["repo-gl"]}
        keptId="repo-gh"
        platform="darwin"
        onClose={onClose}
        onDone={onDone}
      />
    );
    await settle();
  });
  return { onDone, onClose };
};

const button = (label: string): HTMLButtonElement =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent === label
  )!;

describe("ConsolidateDialog", () => {
  it("plans the direction the card chose, lists every step, and mirrors by default when kept contains", async () => {
    dispatch.mockImplementation((name: string) =>
      name === "repo:planConsolidation" ? Promise.resolve(ok(planOf())) : Promise.reject(new Error(name))
    );
    await render();
    expect(dispatch).toHaveBeenCalledWith("repo:planConsolidation", {
      keptRepoId: "repo-gh",
      outgoingRepoId: "repo-gl"
    });
    const steps = [...container.querySelectorAll(".consolidate__step-title")].map((s) => s.textContent);
    expect(steps).toEqual([
      "Add its remotes",
      "Move its branches",
      "Move its stashes",
      "Attach its worktrees",
      "Move gitlab/PwrGit to the Trash"
    ]);
    expect(container.textContent).toContain("fix/ci-cache → fix/ci-cache-from-gitlab");
    const mirror = container.querySelector<HTMLInputElement>(".consolidate__mirror input");
    expect(mirror?.checked).toBe(true);
    expect(button("Consolidate").disabled).toBe(false);
  });

  it("keeps Consolidate disabled while main reports a blocker", async () => {
    dispatch.mockImplementation((name: string) =>
      name === "repo:planConsolidation"
        ? Promise.resolve(
            ok(planOf({ blockers: [{ code: "dirty_checkout", message: "/Users/me/gitlab/PwrGit has uncommitted changes." }] }))
          )
        : Promise.reject(new Error(name))
    );
    await render();
    expect(container.querySelector(".consolidate__blocker")?.textContent).toContain("uncommitted");
    const go = [...container.querySelectorAll<HTMLButtonElement>(".modal__create")][0]!;
    expect(go.disabled).toBe(true);
    expect(go.getAttribute("aria-label")).toContain("blocked");
  });

  it("re-plans a stale token rather than running the old plan, then shows the receipt", async () => {
    let plans = 0;
    let runs = 0;
    dispatch.mockImplementation((name: string, req: { token?: string }) => {
      if (name === "repo:planConsolidation") {
        plans += 1;
        return Promise.resolve(ok(planOf({ token: `t${plans}` })));
      }
      if (name === "repo:consolidate") {
        runs += 1;
        return Promise.resolve(
          req.token === "t1"
            ? err({ kind: "validation", code: "consolidation_stale", message: "One of the checkouts changed." })
            : ok(result)
        );
      }
      return Promise.reject(new Error(name));
    });
    const { onDone } = await render();
    await act(async () => {
      button("Consolidate").click();
      await settle();
    });
    expect(plans).toBe(2);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("changed");
    await act(async () => {
      button("Consolidate").click();
      await settle();
    });
    expect(runs).toBe(2);
    expect(dispatch).toHaveBeenLastCalledWith("repo:consolidate", {
      keptRepoId: "repo-gh",
      outgoingRepoId: "repo-gl",
      token: "t2",
      mirror: true
    });
    expect(container.querySelector(".modal__title")?.textContent).toBe("Consolidated PwrGit");
    expect(container.textContent).toContain("gitlab/PwrGit is in the Trash.");
    await act(async () => container.querySelector<HTMLButtonElement>(".modal__head button")!.click());
    expect(onDone).toHaveBeenCalledWith("repo-gh");
  });

  it("asks which checkout stays when the default branches diverged", async () => {
    dispatch.mockImplementation((name: string) => {
      if (name === "repo:projectCard") {
        return Promise.resolve(
          ok({
            remotes: [],
            checkouts: [
              {
                repoId: "repo-gl",
                name: "PwrGit",
                path: "/Users/me/gitlab/PwrGit",
                worktrees: 2,
                relation: "diverged",
                counts: { here: 214, there: 2 }
              }
            ]
          })
        );
      }
      if (name === "repo:planConsolidation") return Promise.resolve(ok(planOf({ relation: "diverged" })));
      return Promise.reject(new Error(name));
    });
    await act(async () => {
      root.render(
        <ConsolidateDialog
          repo={github}
          others={["repo-gl"]}
          keptId={null}
          platform="darwin"
          onClose={vi.fn()}
          onDone={vi.fn()}
        />
      );
      await settle();
    });
    expect(container.querySelector(".modal__title")?.textContent).toBe("Consolidate PwrGit");
    expect(dispatch).not.toHaveBeenCalledWith("repo:planConsolidation", expect.anything());
    const next = button("Continue to plan");
    expect(next.disabled).toBe(true);
    const radios = [...container.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    await act(async () => {
      radios[1]!.click();
      await settle();
    });
    await act(async () => {
      button("Continue to plan").click();
      await settle();
    });
    expect(dispatch).toHaveBeenCalledWith("repo:planConsolidation", {
      keptRepoId: "repo-gl",
      outgoingRepoId: "repo-gh"
    });
  });
});
