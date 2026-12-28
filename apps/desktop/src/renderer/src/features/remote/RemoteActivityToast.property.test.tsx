// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import fc from "fast-check";
import { ok, type RemoteActivity } from "@pwrgit/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({
  emit: undefined as undefined | ((payload: { activities: RemoteActivity[] }) => void),
  late: undefined as undefined | ((result: unknown) => void)
}));
vi.mock("../../lib/pwrgit", () => ({
  dispatch: (name: string) => name === "remote:activities"
    ? new Promise((answer) => { bridge.late = answer; }) : Promise.resolve(ok(undefined)),
  subscribe: (_channel: string, handler: (payload: { activities: RemoteActivity[] }) => void) => {
    bridge.emit = handler;
    return () => undefined;
  },
  windowProfileId: () => "profile-1"
}));

import { REMOTE_ACTIVITY_TOAST_AFTER_MS, RemoteActivityToast } from "./RemoteActivityToast";

type Step =
  | { kind: "start"; id: number; worktree: string | null; profile: string }
  | { kind: "phase"; id: number }
  | { kind: "finish"; id: number }
  | { kind: "select"; worktree: string | null }
  | { kind: "wait"; ms: number }
  | { kind: "snapshot" };

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("cards exactly the operations elsewhere that have run long enough, and clears each as it ends", async () => {
  const id = fc.nat(3);
  const worktree = fc.constantFrom("wt-a", "wt-b", null);
  const step: fc.Arbitrary<Step> = fc.oneof(
    { weight: 3, arbitrary: fc.record({ kind: fc.constant("start" as const), id, worktree, profile: fc.constantFrom("profile-1", "profile-1", "profile-2", "") }) },
    fc.record({ kind: fc.constant("phase" as const), id }),
    fc.record({ kind: fc.constant("finish" as const), id }),
    fc.record({ kind: fc.constant("select" as const), worktree }),
    { weight: 3, arbitrary: fc.record({ kind: fc.constant("wait" as const), ms: fc.integer({ min: 200, max: 6_000 }) }) },
    fc.record({ kind: fc.constant("snapshot" as const) })
  );
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 3, maxLength: 20 }), async (steps) => {
    const live = new Map<number, RemoteActivity>();
    let selected: string | null = "wt-a";
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = () => act(async () => root.render(<RemoteActivityToast selectedWorktreeId={selected} />));
    const emit = () => act(async () => bridge.emit!({ activities: structuredClone([...live.values()]) }));
    try {
      await render();
      await emit();
      for (const next of steps) {
        if (next.kind === "start" && !live.has(next.id)) {
          const now = Date.now();
          live.set(next.id, {
            id: `op-${next.id}`, kind: "fetch", phase: "fetch", profileId: next.profile, repoId: "repo-1",
            repoName: `orchard-${next.id}`, worktreeId: next.worktree, branch: "main", startedAt: now, phaseSince: now,
            lastOutputAt: now, silent: false, progress: null, command: null, tail: [], canceling: false
          });
          await emit();
        } else if (next.kind === "phase" && live.has(next.id)) {
          live.set(next.id, { ...live.get(next.id)!, phase: "integrate", phaseSince: Date.now() });
          await emit();
        } else if (next.kind === "finish") {
          live.delete(next.id);
          await emit();
        } else if (next.kind === "select") {
          selected = next.worktree;
          await render();
        } else if (next.kind === "wait") {
          await act(async () => { await vi.advanceTimersByTimeAsync(next.ms); });
        } else if (next.kind === "snapshot") {
          // The read a window makes as it opens, answered after live events.
          await act(async () => bridge.late?.(ok([{ ...([...live.values()][0] ?? {}), id: "stale" }])));
        }
        // The cards' clock ticks once a second, so age is known to a second.
        const ages = [...live.values()].filter((item) => item.profileId !== "profile-2" &&
          (item.worktreeId === null || item.worktreeId !== selected)).map((item) => [item.repoName, Date.now() - item.startedAt] as const);
        const shown = [...container.querySelectorAll(".app-toast")].map((card) => /orchard-\d/.exec(card.textContent ?? "")?.[0]);
        for (const [name, age] of ages) {
          if (age >= REMOTE_ACTIVITY_TOAST_AFTER_MS + 1_000) expect(shown).toContain(name);
          if (age < REMOTE_ACTIVITY_TOAST_AFTER_MS) expect(shown).not.toContain(name);
        }
        for (const name of shown) expect(ages.map(([item]) => item)).toContain(name);
        expect(new Set(shown).size).toBe(shown.length);
      }
    } finally {
      await act(async () => root.unmount());
    }
  }), { numRuns: 60 });
});
