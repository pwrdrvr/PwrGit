// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { err, ok, type PartialFileDiff, type Result } from "@pwrgit/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ dispatch: vi.fn(), showErrorToast: vi.fn() }));
vi.mock("../../lib/pwrgit", () => ({ dispatch: mocks.dispatch, subscribe: () => () => undefined, windowProfileId: () => null }));
vi.mock("../../lib/toast", () => ({ showErrorToast: mocks.showErrorToast, showInfoToast: vi.fn() }));

import { DiffPane } from "./DiffPane";

type Step =
  | { kind: "open"; path: "a.ts" | "b.ts" }
  | { kind: "tick" }
  | { kind: "stage" }
  | { kind: "answer"; at: number; ok: boolean };

const diff = (path: string): PartialFileDiff => ({
  path, staged: false, fingerprint: path, counterpartChanges: false, capability: { available: true },
  patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -2 +2 @@\n-old\n+new\n`,
  hunks: [{
    id: "h:0:2:2", header: "@@ -2 +2 @@", lineSelection: true,
    lines: [
      { id: "h:0:2:2:d:2", kind: "delete", oldLine: 2, newLine: null, text: "old" },
      { id: "h:0:2:2:a:2", kind: "add", oldLine: null, newLine: 2, text: "new" }
    ]
  }]
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

/** The ticks and the busy state belong to the file on screen. */
async function replay(steps: readonly Step[]): Promise<void> {
  const pending: { visit: number; answer: (result: Result<unknown>) => void }[] = [];
  let visit = 0;
  let path = "a.ts";
  let ticked = false;
  let failures = 0;
  mocks.showErrorToast.mockClear();
  mocks.dispatch.mockImplementation((name: string, req: { path: string }) =>
    name === "diff:fileSelection"
      ? Promise.resolve(ok(diff(req.path)))
      : new Promise((answer) => pending.push({ visit, answer })));
  const open = () => act(async () => root.render(
    <DiffPane worktreeId="wt-a" target={{ kind: "file", path, staged: false }}
      onOpenFile={() => undefined} onOpenFileInsight={() => undefined} onClose={() => undefined} />
  ));
  const tick = () => container.querySelector<HTMLButtonElement>('[aria-label^="Select added line"]')!;
  const stage = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === "Stage file")!;
  await act(async () => root.render(null));
  await open();
  for (const step of steps) {
    const busy = pending.some((op) => op.visit === visit);
    if (step.kind === "open") {
      if (step.path !== path) { visit += 1; ticked = false; }
      path = step.path;
      await open();
    } else if (step.kind === "tick") {
      if (!busy) ticked = !ticked;
      await act(async () => tick().click());
    } else if (step.kind === "stage") {
      await act(async () => stage().click());
    } else if (pending.length > 0) {
      const [op] = pending.splice(step.at % pending.length, 1);
      if (!step.ok) failures += 1;
      if (op!.visit === visit) ticked = false;
      await act(async () => op!.answer(step.ok ? ok(undefined) : err({ kind: "git", code: "stage_failed", message: "refused" })));
    }
    expect(tick().getAttribute("aria-pressed")).toBe(String(ticked));
    expect(stage().disabled).toBe(pending.some((op) => op.visit === visit));
    expect(mocks.showErrorToast).toHaveBeenCalledTimes(failures);
  }
}

it("settles only the file that asked", async () => {
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ kind: fc.constant("open" as const), path: fc.constantFrom("a.ts" as const, "b.ts" as const) }),
    fc.record({ kind: fc.constant("tick" as const) }),
    fc.record({ kind: fc.constant("stage" as const) }),
    fc.record({ kind: fc.constant("answer" as const), at: fc.nat(3), ok: fc.boolean() })
  );
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 12 }), replay), { numRuns: 40 });
});

it("keeps the next file's ticks when the last file finishes staging", async () => {
  await replay([{ kind: "stage" }, { kind: "open", path: "b.ts" }, { kind: "tick" }, { kind: "answer", at: 0, ok: true }]);
});
