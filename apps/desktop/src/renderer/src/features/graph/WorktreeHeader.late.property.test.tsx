// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { err, ok, type RemoteActivity, type Repo, type Result, type Worktree } from "@pwrgit/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  dispatch: vi.fn(), showErrorToast: vi.fn(), handlers: new Map<string, (payload: unknown) => void>()
}));
vi.mock("../../lib/pwrgit", () => ({
  dispatch: bridge.dispatch,
  subscribe: (channel: string, handler: (payload: unknown) => void) => {
    bridge.handlers.set(channel, handler);
    return () => undefined;
  },
  windowProfileId: () => "profile-1"
}));
vi.mock("../../lib/toast", () => ({ showErrorToast: bridge.showErrorToast, showInfoToast: vi.fn(), dismissToastKey: vi.fn() }));
vi.mock("../shell/WorktreeMenu", () => ({ WorktreeMenu: () => null }));

import { REMOTE_ACTIVITY_SETTLED_MS } from "../remote/remote-activity";
import { WHERE_THE_USER_IS } from "../remote/useRemoteActivityPopover";
import { WorktreeHeader } from "./WorktreeHeader";

const VERBS = ["fetch", "pull", "push"] as const;
type Verb = (typeof VERBS)[number];
type Step =
  | { kind: "select"; worktree: "wt-a" | "wt-b" }
  | { kind: "press"; verb: Verb }
  | { kind: "answer"; at: number; how: "ok" | "failed" | "canceled" | "conflicts" }
  | { kind: "wait"; ms: number };

const repo: Repo = { id: "repo-1", profileId: "profile-1", name: "orchard", path: "/demo/orchard", pinned: false, worktrees: [] };
const worktree = (id: string): Worktree => ({
  id, repoId: "repo-1", branch: id, path: `/demo/${id}`, dirty: 0, ahead: 1, behind: 1, behindDefault: 0,
  defaultBranch: "main", mergedIntoDefault: false, divergedFromDefault: false, isDefaultBranch: false,
  pinned: false, isPrimary: false
});
const FLASH = /fetched|pulled|pushed|canceled|refused/;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  // jsdom leaves the pointer resting on whatever was clicked last, and a
  // resting pointer opens a card of its own. Here it is always elsewhere.
  const matches = Element.prototype.matches;
  vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, query: string) {
    return query !== WHERE_THE_USER_IS && matches.call(this, query);
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** The toolbar speaks for the checkout on screen and no other, and a failure
 *  is always told: on its card, or in a toast once the card has gone. */
async function replay(steps: readonly Step[]): Promise<void> {
  const pending: { visit: number; id: string; verb: Verb; startedAt: number; answer: (result: Result<unknown>) => void }[] = [];
  let visit = 0;
  let selected = "wt-a";
  let toasts = 0;
  bridge.showErrorToast.mockClear();
  // Main registers a record for each operation, and drops it with its answer.
  const publish = () => bridge.handlers.get("remote:activity")?.({
    activities: pending.map(({ id, verb, startedAt }): RemoteActivity => ({
      id: `${id}:${verb}`, kind: verb, phase: "fetch", profileId: "profile-1", repoId: "repo-1", repoName: "orchard",
      worktreeId: id, branch: id, startedAt, phaseSince: startedAt, lastOutputAt: startedAt,
      silent: false, progress: null, command: null, tail: [], canceling: false
    }))
  });
  bridge.dispatch.mockImplementation((name: string, req?: { worktreeId?: string }) => {
    if (name === "remote:activities") return Promise.resolve(ok([]));
    const verb = VERBS.find((item) => name === `remote:${item}`);
    return new Promise((answer) => {
      if (verb === undefined) return;
      pending.push({ visit, id: req!.worktreeId!, verb, startedAt: Date.now(), answer });
    });
  });
  const select = (id: string) => act(async () => root.render(<WorktreeHeader repo={repo} worktree={worktree(id)} state={null} />));
  // A busy button is named for what it is doing: "Fetching…".
  const button = (verb: Verb) => [...container.querySelectorAll<HTMLButtonElement>("button[aria-label]")]
    .find((item) => new RegExp(`^${verb}(ing…)?$`, "i").test(item.getAttribute("aria-label")!))!;
  const chip = () => container.querySelector(".sync-chip")?.textContent ?? "";
  // The visit whose outcome the chip may still be flashing.
  let flashed = -1;
  // The status card: up from the press until its receipt runs out, or, when
  // it has something left to say, until the reader moves on.
  let card: "none" | "up" | number = "none";
  await act(async () => root.render(null));
  await select(selected);
  await act(async () => publish());
  for (const step of steps) {
    if (step.kind === "select") {
      if (step.worktree !== selected) { visit += 1; card = "none"; }
      selected = step.worktree;
      await select(selected);
    } else if (step.kind === "press") {
      if (!pending.some((op) => op.id === selected)) card = "up";
      await act(async () => { button(step.verb).click(); publish(); });
    } else if (step.kind === "wait") {
      await act(async () => { await vi.advanceTimersByTimeAsync(step.ms); });
      if (typeof card === "number") card = card > step.ms ? card - step.ms : "none";
    } else if (pending.length > 0) {
      const [op] = pending.splice(step.at % pending.length, 1);
      if (op!.visit === visit) {
        flashed = visit;
        if (step.how === "ok" || step.how === "canceled" || op!.verb !== "pull" && step.how === "conflicts") card = REMOTE_ACTIVITY_SETTLED_MS;
      }
      else if (step.how === "failed" || (step.how === "conflicts" && op!.verb === "pull")) toasts += 1;
      await act(async () => {
        publish();
        op!.answer(step.how === "ok" || step.how === "conflicts"
          ? ok({ remotes: [], stashed: true, reappliedWithConflicts: step.how === "conflicts" })
          : err({ kind: "remote", code: step.how === "failed" ? "failed" : "canceled", message: "refused by origin" }));
      });
    }
    const running = pending.find((op) => op.id === selected);
    for (const verb of VERBS) {
      expect(button(verb).getAttribute("aria-busy") === "true").toBe(running?.verb === verb);
      expect(button(verb).getAttribute("aria-disabled") === "true").toBe(running !== undefined);
    }
    expect(document.querySelector(".remote-activity") !== null).toBe(card !== "none");
    if (flashed !== visit) expect(chip()).not.toMatch(FLASH);
    expect(bridge.showErrorToast).toHaveBeenCalledTimes(toasts);
  }
}

it("speaks only for the checkout on screen, and never loses a failure", async () => {
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ kind: fc.constant("select" as const), worktree: fc.constantFrom("wt-a" as const, "wt-b" as const) }),
    fc.record({ kind: fc.constant("press" as const), verb: fc.constantFrom(...VERBS) }),
    fc.record({ kind: fc.constant("answer" as const), at: fc.nat(2), how: fc.constantFrom("ok" as const, "failed" as const, "canceled" as const, "conflicts" as const) }),
    fc.record({ kind: fc.constant("wait" as const), ms: fc.integer({ min: 100, max: 5_000 }) })
  );
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 12 }), replay), { numRuns: 25 });
});

it("does not carry one checkout's result into the next one's chip", async () => {
  await replay([{ kind: "press", verb: "fetch" }, { kind: "answer", at: 0, how: "ok" }, { kind: "select", worktree: "wt-b" }]);
});

it("reports a push that failed after the reader moved on", async () => {
  await replay([{ kind: "press", verb: "push" }, { kind: "select", worktree: "wt-b" }, { kind: "answer", at: 0, how: "failed" }]);
});

it("says a pull left conflicts after the reader moved on", async () => {
  await replay([{ kind: "press", verb: "pull" }, { kind: "select", worktree: "wt-b" }, { kind: "answer", at: 0, how: "conflicts" }]);
});

it("reports a push that failed after the header closed", async () => {
  let refuse!: () => void;
  bridge.showErrorToast.mockClear();
  bridge.dispatch.mockImplementation((name: string) => new Promise((answer) => {
    if (name === "remote:push") refuse = () => answer(err({ kind: "remote", code: "failed", message: "refused by origin" }));
  }));
  await act(async () => root.render(<WorktreeHeader repo={repo} worktree={worktree("wt-a")} state={null} />));
  await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Push"]')!.click());
  await act(async () => root.render(null));
  await act(async () => refuse());
  expect(bridge.showErrorToast).toHaveBeenCalledTimes(1);
});
