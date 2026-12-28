// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import fc from "fast-check";
import { err, ok, type Repo, type Result, type StackAction, type StackApplied, type StackPlanPreview } from "@pwrgit/shared";
import { expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ dispatch: vi.fn(), showErrorToast: vi.fn(), showInfoToast: vi.fn() }));
vi.mock("../../lib/pwrgit", () => ({ dispatch: mocks.dispatch, subscribe: () => () => undefined }));
vi.mock("../../lib/toast", () => ({ showErrorToast: mocks.showErrorToast, showInfoToast: mocks.showInfoToast }));

import { useStackOperation, type StackOperationControls } from "./useStackOperation";

type Step =
  | { kind: "select"; stack: "stack-a" | "stack-b" }
  | { kind: "plan" }
  | { kind: "apply" }
  | { kind: "answer"; at: number; ok: boolean };

const repo = { id: "repo-1", profileId: "profile-1" } as Repo;
const action = { kind: "restack" } as StackAction;

/** The rail shows the plan, progress and error of the stack on screen, as it
 *  was last asked. An apply that failed elsewhere is still reported. */
async function replay(steps: readonly Step[]): Promise<void> {
  type Pending = { visit: number; kind: "plan" | "apply"; id: string; answer: (result: Result<unknown>) => void };
  const pending: Pending[] = [];
  let visit = 0;
  let selected = "stack-a";
  let plans = 0;
  mocks.showErrorToast.mockClear();
  mocks.showInfoToast.mockClear();
  mocks.dispatch.mockImplementation((name: string) => {
    if (name === "stack:conflict") return Promise.resolve(ok(null));
    const kind = name === "stack:plan" ? "plan" as const : "apply" as const;
    return new Promise((answer) => pending.push({ visit, kind, id: `plan-${++plans}`, answer }));
  });
  let controls!: StackOperationControls;
  const changed = () => undefined;
  function View() {
    controls = useStackOperation(repo, selected, changed, changed);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const render = () => act(async () => root.render(<View />));
  let shown = "";
  let error = false;
  let stray = 0;
  let applied = 0;
  try {
    await render();
    for (const step of steps) {
      const busy = pending.some((op) => op.visit === visit);
      if (step.kind === "select") {
        if (step.stack !== selected) { visit += 1; shown = ""; error = false; }
        selected = step.stack;
        await render();
      } else if (step.kind === "plan") {
        if (!busy) { shown = ""; error = false; }
        await act(async () => void controls.requested(action));
      } else if (step.kind === "apply") {
        if (!busy && shown.startsWith("plan-")) error = false;
        await act(async () => void controls.run(false, undefined));
      } else if (pending.length > 0) {
        const [op] = pending.splice(step.at % pending.length, 1);
        const here = op!.visit === visit;
        if (!step.ok) {
          if (here) error = true;
          else if (op!.kind === "apply") stray += 1;
        } else if (op!.kind === "plan") {
          if (here) shown = op!.id;
        } else {
          applied += 1;
          if (here) shown = "done";
        }
        await act(async () => op!.answer(!step.ok ? err({ kind: "git", code: "stale_plan", message: "The stack moved." })
          : op!.kind === "plan" ? ok({ id: op!.id } as StackPlanPreview)
          : ok({ operationId: "op", plan: { action, moves: [] } } as unknown as StackApplied)));
        // A stack come back to may show its own apply as done: it is.
        if (step.ok && op!.kind === "apply" && !here) shown = controls.stage.phase === "done" ? "done" : shown;
      }
      const { stage } = controls;
      expect(stage.phase === "plan" ? stage.plan.id : stage.phase === "done" ? "done" : "").toBe(shown);
      expect(controls.pending !== null).toBe(pending.some((op) => op.visit === visit));
      expect(controls.error !== null).toBe(error);
      expect(mocks.showErrorToast).toHaveBeenCalledTimes(stray);
      expect(mocks.showInfoToast).toHaveBeenCalledTimes(applied);
    }
  } finally {
    await act(async () => root.unmount());
  }
}

it("shows only what the stack on screen was last asked", async () => {
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ kind: fc.constant("select" as const), stack: fc.constantFrom("stack-a" as const, "stack-b" as const) }),
    fc.record({ kind: fc.constant("plan" as const) }),
    fc.record({ kind: fc.constant("apply" as const) }),
    fc.record({ kind: fc.constant("answer" as const), at: fc.nat(3), ok: fc.boolean() })
  );
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 16 }), replay), { numRuns: 100 });
});

it("does not open a plan asked for on an earlier visit", async () => {
  await replay([
    { kind: "plan" }, { kind: "select", stack: "stack-b" }, { kind: "select", stack: "stack-a" }, { kind: "answer", at: 0, ok: true }
  ]);
});

it("reports an apply that failed after another stack was selected", async () => {
  await replay([
    { kind: "plan" }, { kind: "answer", at: 0, ok: true }, { kind: "apply" },
    { kind: "select", stack: "stack-b" }, { kind: "answer", at: 0, ok: false }
  ]);
});
