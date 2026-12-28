// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { err, ok, type Worktree } from "@pwrgit/shared";

const bridge = vi.hoisted(() => ({ dispatch: vi.fn(), subscribe: vi.fn(() => () => undefined) }));
const switcher = vi.hoisted(() => ({ switchWorktreeToBranch: vi.fn() }));
vi.mock("../../lib/pwrgit", () => ({ ...bridge, windowProfileId: () => "profile-1" }));
vi.mock("../../lib/toast", () => ({
  showErrorToast: vi.fn(), showInfoToast: vi.fn(), dismissToastKey: vi.fn()
}));
vi.mock("../shell/WorktreeMenu", () => ({ WorktreeMenu: () => null }));
vi.mock("../shell/branchSwitch", () => switcher);

import { WorktreeHeader } from "./WorktreeHeader";

/** What a user, a terminal and main can do, in any order. A `finish` names one
 *  of the operations still running, so the schedule is part of the input. */
type Step =
  | { do: "select"; id: Id }
  | { do: "strip" | "pull" | "card" }
  | { do: "terminal"; id: Id; branch: string }
  | { do: "finishPull"; which: number; gone: boolean }
  | { do: "finishSwitch"; which: number; moved: boolean };
type Id = "a" | "b";
type Running = { id: Id; finish: (value: unknown) => void };

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 2, arbitrary: fc.record({ do: fc.constant("select" as const), id: fc.constantFrom<Id>("a", "b") }) },
  { weight: 5, arbitrary: fc.record({ do: fc.constantFrom("strip" as const, "pull" as const, "card" as const) }) },
  { weight: 1, arbitrary: fc.record({
    do: fc.constant("terminal" as const), id: fc.constantFrom<Id>("a", "b"), branch: fc.constantFrom("feature", "topic", "main")
  }) },
  { weight: 3, arbitrary: fc.record({ do: fc.constant("finishPull" as const), which: fc.nat(3), gone: fc.boolean() }) },
  { weight: 3, arbitrary: fc.record({ do: fc.constant("finishSwitch" as const), which: fc.nat(3), moved: fc.boolean() }) }
);

async function replay(steps: readonly Step[]): Promise<void> {
  window.localStorage.clear();
  const branch: Record<Id, string> = { a: "feature", b: "feature" };
  let selected: Id = "a";
  let pulls: Running[] = [];
  let switches: Running[] = [];
  bridge.dispatch.mockImplementation((name: string, req: { worktreeId: Id }) => {
    if (name === "remote:activities") return Promise.resolve(ok([]));
    if (name !== "remote:pull") return new Promise(() => undefined);
    return new Promise((finish) => pulls.push({ id: req.worktreeId, finish }));
  });
  switcher.switchWorktreeToBranch.mockReset().mockImplementation((req: { worktreeId: Id }) =>
    new Promise((finish) => switches.push({ id: req.worktreeId, finish })));

  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const draw = () => act(async () => {
    const worktree: Worktree = {
      id: selected, repoId: `repo-${selected}`, branch: branch[selected], path: `/example/${selected}`,
      dirty: 0, ahead: 0, behind: 0, behindDefault: 0, defaultBranch: "main",
      mergedIntoDefault: false, divergedFromDefault: false, isDefaultBranch: branch[selected] === "main",
      pinned: false, isPrimary: true, tracking: "up_to_date"
    };
    root.render(
      <WorktreeHeader
        repo={{ id: `repo-${selected}`, profileId: "profile-1", name: selected, path: worktree.path }}
        worktree={worktree} state={null}
      />
    );
  });
  const strip = () => container.querySelector(".checkout-notice");
  const card = () => document.querySelector(".remote-activity__pinned");
  const offer = (scope: Element | null) =>
    [...(scope?.querySelectorAll("button") ?? [])].find((b) => /^Switch(ing)? to main/.test(b.textContent ?? ""));
  const take = (from: Running[], which: number) => from.splice(which % Math.max(from.length, 1), 1)[0];

  try {
    await draw();
    for (const s of steps) {
      if (s.do === "select") selected = s.id;
      if (s.do === "terminal") branch[s.id] = s.branch;
      if (s.do === "pull") {
        await act(async () => container.querySelector<HTMLElement>('button[aria-label^="Pull"]')?.click());
      }
      if (s.do === "strip" || s.do === "card") {
        const button = offer(s.do === "strip" ? strip() : card());
        const enabled = button !== undefined && button.getAttribute("aria-disabled") !== "true" &&
          button.getAttribute("aria-busy") !== "true";
        const before = switcher.switchWorktreeToBranch.mock.calls.length;
        await act(async () => button?.click());
        const made = switcher.switchWorktreeToBranch.mock.calls.slice(before).map(([call]) => call);
        // An offer that looks live acts, on the checkout and branch on screen.
        expect(made).toEqual(enabled
          ? [expect.objectContaining({ worktreeId: selected, fromBranch: branch[selected], branch: "main" })]
          : []);
      }
      if (s.do === "finishPull") {
        const done = take(pulls, s.which);
        await act(async () => done?.finish(s.gone
          ? err({ kind: "remote", code: "upstream_branch_gone", message: "It no longer exists on origin." })
          : ok({ stashed: false, reappliedWithConflicts: false })));
      }
      if (s.do === "finishSwitch") {
        const done = take(switches, s.which);
        if (done !== undefined && s.moved) branch[done.id] = "main";
        await act(async () => done?.finish(s.moved ? "switched" : "failed"));
      }
      await draw();

      const off = branch[selected] !== "main";
      const busy = switches.some(({ id }) => id === selected);
      expect(new Set(switches.map(({ id }) => id)).size, "one switch per checkout").toBe(switches.length);
      expect(strip() !== null, "the strip shows exactly while off the default branch").toBe(off);
      if (off) expect(offer(strip())?.textContent).toBe(busy ? "Switching to main…" : "Switch to main");
      if (offer(card()) !== undefined) {
        expect(off, "a card never offers a branch already checked out").toBe(true);
        expect(card()?.textContent, "the card is about the branch on screen").toContain(branch[selected]);
      }
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

it("offers a switch that is live, once, and about the checkout on screen, whatever finishes when", async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 8, maxLength: 24, size: "max" }), replay), { numRuns: 60 });
});

// Shrunk from the property above.
it.each<[string, Step[]]>([
  ["the strip already took the offer", [
    { do: "pull" }, { do: "finishPull", which: 0, gone: true }, { do: "strip" }, { do: "card" }
  ]],
  ["a terminal moved the checkout", [
    { do: "pull" }, { do: "finishPull", which: 0, gone: true }, { do: "terminal", id: "a", branch: "topic" }, { do: "card" }
  ]],
  ["the checkout moved while Pull ran", [
    { do: "pull" }, { do: "terminal", id: "a", branch: "topic" }, { do: "finishPull", which: 0, gone: true }, { do: "card" }
  ]],
  ["Pull answered while the checkout was switching", [
    { do: "strip" }, { do: "pull" }, { do: "finishPull", which: 0, gone: true }, { do: "card" }
  ]]
])("leaves no stale switch on the failed Pull's card when %s", (_name, steps) => replay(steps));
