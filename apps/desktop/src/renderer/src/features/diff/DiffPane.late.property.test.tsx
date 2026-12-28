// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { err, ok, type PartialFileDiff, type Result } from "@pwrgit/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TooltipHandle } from "../../lib/useViewportTooltip";

const mocks = vi.hoisted(() => ({ dispatch: vi.fn(), showErrorToast: vi.fn(), rowDrawn: vi.fn(), changed: new Set<(payload: { worktreeId: string }) => void>() }));
vi.mock("../../lib/pwrgit", () => ({ dispatch: mocks.dispatch,
  subscribe: (_channel: string, handler: (payload: { worktreeId: string }) => void) => {
    mocks.changed.add(handler);
    return () => mocks.changed.delete(handler);
  },
  windowProfileId: () => null
}));
vi.mock("../../lib/toast", () => ({ showErrorToast: mocks.showErrorToast, showInfoToast: vi.fn() }));

// Each new-side line draws its blame tooltip once per draw of its row.
vi.mock("../../lib/useViewportTooltip", async (original) => {
  const real = await original<typeof import("../../lib/useViewportTooltip")>();
  return {
    ...real,
    hoverTooltip: (tip: TooltipHandle, content: ReactNode) => {
      if (typeof content === "string" && content.startsWith("Blame from line")) mocks.rowDrawn();
      return real.hoverTooltip(tip, content);
    }
  };
});

import { DiffPane } from "./DiffPane";

type Step =
  | { kind: "open"; path: "a.ts" | "b.ts"; worktree?: "wt-a" | "wt-b" }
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
  let worktree = "wt-a";
  let ticked = false;
  let failures = 0;
  mocks.showErrorToast.mockClear();
  mocks.dispatch.mockImplementation((name: string, req: { path: string }) =>
    name === "diff:fileSelection"
      ? Promise.resolve(ok(diff(req.path)))
      : new Promise((answer) => pending.push({ visit, answer })));
  const open = () => act(async () => root.render(
    <DiffPane worktreeId={worktree} target={{ kind: "file", path, staged: false }}
      onOpenFile={() => undefined} onOpenFileInsight={() => undefined} onClose={() => undefined} />
  ));
  const tick = () => container.querySelector<HTMLButtonElement>('[aria-label^="Select added line"]')!;
  const stage = () => [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === "Stage file")!;
  await act(async () => root.render(null));
  await open();
  for (const step of steps) {
    const busy = pending.some((op) => op.visit === visit);
    if (step.kind === "open") {
      const next = step.worktree ?? worktree;
      if (step.path !== path || next !== worktree) { visit += 1; ticked = false; }
      path = step.path;
      worktree = next;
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
    fc.record({ kind: fc.constant("open" as const), path: fc.constantFrom("a.ts" as const, "b.ts" as const), worktree: fc.constantFrom("wt-a" as const, "wt-b" as const) }),
    fc.record({ kind: fc.constant("tick" as const) }),
    fc.record({ kind: fc.constant("stage" as const) }),
    fc.record({ kind: fc.constant("answer" as const), at: fc.nat(3), ok: fc.boolean() })
  );
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 12 }), replay), { numRuns: 40 });
});

it("keeps the next file's ticks when the last file finishes staging", async () => {
  await replay([{ kind: "stage" }, { kind: "open", path: "b.ts" }, { kind: "tick" }, { kind: "answer", at: 0, ok: true }]);
});

it("does not leave the same path in another worktree waiting on the last one's answer", async () => {
  await replay([{ kind: "stage" }, { kind: "open", path: "a.ts", worktree: "wt-b" }, { kind: "answer", at: 0, ok: true }]);
});

it("says a refresh failed when the side on screen has nothing left", async () => {
  const settled = { ...diff("a.ts"), patch: "", hunks: [], counterpartChanges: true,
    capability: { available: false, reason: "no_changes", message: "" } };
  mocks.dispatch.mockImplementation(() => Promise.resolve(ok(settled)));
  await act(async () => root.render(
    <DiffPane worktreeId="wt-a" target={{ kind: "file", path: "a.ts", staged: false }}
      onOpenFile={() => undefined} onOpenFileInsight={() => undefined} onClose={() => undefined} />
  ));
  mocks.dispatch.mockImplementation(() => Promise.resolve(err({ kind: "git", code: "read_failed", message: "gone" })));
  await act(async () => { for (const handler of [...mocks.changed]) handler({ worktreeId: "wt-a" }); });
  expect(container.querySelector(".diff-selection-bar")?.textContent).toContain("Couldn’t refresh this diff");
});

it("redraws only the rows a tick or a sweep moves, and none for an unrelated edit, however long the diff", async () => {
  for (const count of [50, 100, 200]) {
    const lines = Array.from({ length: count }, (_, i) =>
      ({ id: `line-${i}`, kind: "add" as const, oldLine: null, newLine: i + 1, text: `row ${i}` }));
    mocks.dispatch.mockImplementation(() => Promise.resolve(ok({
      ...diff("a.ts"),
      patch: `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1,${count} @@\n${lines.map((line) => `+${line.text}`).join("\n")}\n`,
      hunks: [{ id: "h", header: `@@ -0,0 +1,${count} @@`, lineSelection: true, lines: lines.map((line) => ({ ...line })) }]
    })));
    await act(async () => root.render(null));
    await act(async () => root.render(
      <DiffPane worktreeId="wt-a" target={{ kind: "file", path: "a.ts", staged: false }}
        onOpenFile={() => undefined} onOpenFileInsight={() => undefined} onClose={() => undefined} />
    ));
    const rows = [...container.querySelectorAll<HTMLElement>(".diff-row")];
    expect(rows).toHaveLength(count);
    const ticks = () => container.querySelectorAll<HTMLButtonElement>(".diff-line-take");
    const drawnBy = async (gesture: () => void): Promise<number> => {
      mocks.rowDrawn.mockClear();
      await act(async () => gesture());
      return mocks.rowDrawn.mock.calls.length;
    };
    // The first tick also moves the whole hunk's rail to "part".
    await act(async () => ticks()[0]!.click());
    expect(await drawnBy(() => ticks()[1]!.click())).toBe(1);
    const mouse = (type: string, row: number, buttons: number) =>
      rows[row]!.querySelector(".diff-lane--line")!.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, buttons }));
    await act(async () => { mouse("mousedown", 5, 1); });
    expect(await drawnBy(() => mouse("mouseover", 6, 1))).toBe(1);
    expect(await drawnBy(() => mouse("mouseover", 8, 1))).toBe(2);
    await act(async () => { mouse("mouseup", 8, 0); });
    expect(ticks()[8]!.getAttribute("aria-pressed")).toBe("true");
    expect(await drawnBy(() => { for (const handler of [...mocks.changed]) handler({ worktreeId: "wt-a" }); })).toBe(0);
  }
});
