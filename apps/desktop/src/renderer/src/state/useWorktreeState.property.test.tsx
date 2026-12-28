// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import fc from "fast-check";
import { err, ok, type Result, type WorktreeState } from "@pwrgit/shared";
import { expect, it, vi } from "vitest";

const bridge = vi.hoisted(() => ({ dispatch: vi.fn(), changed: new Set<(payload: { worktreeId: string }) => void>() }));
vi.mock("../lib/pwrgit", () => ({
  dispatch: bridge.dispatch,
  subscribe: (_channel: string, handler: (payload: { worktreeId: string }) => void) => {
    bridge.changed.add(handler);
    return () => bridge.changed.delete(handler);
  }
}));

import { useWorktreeState } from "./useWorktreeState";

type Step =
  | { kind: "select"; worktree: string | null }
  | { kind: "changed"; worktree: string }
  | { kind: "answer"; at: number; ok: boolean };

/** Whatever is drawn beside a worktree's name is about that worktree, and once
 *  every read has answered it is the newest read that succeeded. */
async function replay(steps: readonly Step[]): Promise<void> {
  const pending: { id: string; dirty: number; answer: (result: Result<WorktreeState>) => void }[] = [];
  let reads = 0;
  bridge.dispatch.mockImplementation((name: string, req: { worktreeId: string }) =>
    name === "worktree:getState"
      ? new Promise((answer) => pending.push({ id: req.worktreeId, dirty: ++reads, answer }))
      : Promise.resolve(ok(undefined)));
  let selected: string | null = "wt-a";
  const seen: (WorktreeState | null)[] = [];
  function View({ id }: { id: string | null }) {
    const state = useWorktreeState(id);
    if (state !== null) expect(state.worktreeId).toBe(id);
    seen.push(state);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<View id={selected} />));
    for (const step of steps) {
      await act(async () => {
        if (step.kind === "select") root.render(<View id={(selected = step.worktree)} />);
        else if (step.kind === "changed") for (const handler of [...bridge.changed]) handler({ worktreeId: step.worktree });
        else if (pending.length > 0) {
          const [read] = pending.splice(step.at % pending.length, 1);
          read!.answer(step.ok ? ok({ worktreeId: read!.id, dirty: read!.dirty } as WorktreeState)
            : err({ kind: "git", code: "read_failed", message: "gone" }));
        }
      });
    }
    // A last read for whatever is selected, delivered after all the others.
    if (selected === null) return;
    await act(async () => { for (const handler of [...bridge.changed]) handler({ worktreeId: selected! }); });
    for (const read of pending.splice(0)) {
      await act(async () => read.answer(ok({ worktreeId: read.id, dirty: read.dirty } as WorktreeState)));
    }
    expect(seen.at(-1)?.dirty).toBe(reads);
  } finally {
    await act(async () => root.unmount());
  }
}

it("never answers for a worktree other than the one asked about", async () => {
  const id = fc.constantFrom("wt-a", "wt-b");
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ kind: fc.constant("select" as const), worktree: fc.option(id) }),
    fc.record({ kind: fc.constant("changed" as const), worktree: id }),
    fc.record({ kind: fc.constant("answer" as const), at: fc.nat(3), ok: fc.boolean() })
  );
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 15 }), replay), { numRuns: 100 });
});

it("drops the last worktree's state while the next one's is read, and if that read fails", async () => {
  await replay([
    { kind: "answer", at: 0, ok: true }, { kind: "select", worktree: "wt-b" }, { kind: "answer", at: 0, ok: false }
  ]);
});
