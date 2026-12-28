// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { err, ok, type Result, type StashEntry, type Worktree } from "@pwrgit/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ dispatch: vi.fn(), showErrorToast: vi.fn(), showInfoToast: vi.fn() }));
vi.mock("../../lib/pwrgit", () => ({ dispatch: mocks.dispatch }));
vi.mock("../../lib/toast", () => ({ showErrorToast: mocks.showErrorToast, showInfoToast: mocks.showInfoToast }));
vi.mock("../shell/dialogs", () => ({ confirmDialog: async () => true }));

import { StashesTab } from "./StashesTab";

type Step =
  | { kind: "select"; worktree: "wt-a" | "wt-b" }
  | { kind: "name"; text: string }
  | { kind: "create" | "Apply" | "Pop" | "Drop" }
  | { kind: "answer"; at: number; ok: boolean };

const entry: StashEntry = {
  selector: "stash@{0}", hash: "1".repeat(40), occurrenceCount: 1, shortHash: "1111111", baseHash: "2".repeat(40),
  branch: "main", subject: "On main: work", name: "work", kind: "ordinary", createdAt: "2026-08-23T12:00:00Z"
};
const reload = async () => undefined;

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

/** An answer settles only the visit that asked, and a failure is always
 *  reported: a kept or conflicted stash is work the reader has to know about. */
async function replay(steps: readonly Step[]): Promise<void> {
  const pending: { visit: number; name: string | null; answer: (result: Result<unknown>) => void }[] = [];
  let visit = 0;
  let selected = "wt-a";
  let name = "";
  let failures = 0;
  mocks.showErrorToast.mockClear();
  mocks.dispatch.mockImplementation((command: string) =>
    new Promise((answer) => pending.push({ visit, name: command === "stash:create" ? name : null, answer })));
  const select = (id: string) => act(async () => root.render(
    <StashesTab worktree={{ id, repoId: "repo-1" } as Worktree} entries={[entry]} loading={false} error={null}
      reload={reload} onOpenPatch={() => undefined} />
  ));
  const field = () => container.querySelector<HTMLInputElement>("#stash-name")!;
  const button = (label: string) => [...container.querySelectorAll<HTMLButtonElement>("button")]
    .find((item) => item.textContent?.trim() === label)!;
  await act(async () => root.render(null));
  await select(selected);
  for (const step of steps) {
    if (step.kind === "select") {
      if (step.worktree !== selected) { visit += 1; name = ""; }
      selected = step.worktree;
      await select(selected);
    } else if (step.kind === "name") {
      name = step.text;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), name);
        field().dispatchEvent(new Event("input", { bubbles: true }));
      });
    } else if (step.kind === "answer") {
      if (pending.length === 0) continue;
      const [op] = pending.splice(step.at % pending.length, 1);
      if (!step.ok) failures += 1;
      if (step.ok && op!.visit === visit && op!.name === name) name = "";
      await act(async () => op!.answer(step.ok ? ok({ created: true }) : err({ kind: "git", code: "stash_failed", message: "stopped" })));
    } else {
      const wanted = step.kind === "create" ? "Stash changes" : step.kind;
      await act(async () => (button(wanted) ?? button("Stash changes")).click());
    }
    expect(field().value).toBe(name);
    expect(button("Stash changes").getAttribute("aria-disabled") === "true")
      .toBe(pending.some((op) => op.visit === visit));
    expect(mocks.showErrorToast).toHaveBeenCalledTimes(failures);
  }
}

it("settles only the visit that asked, and reports every failure", async () => {
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ kind: fc.constant("select" as const), worktree: fc.constantFrom("wt-a" as const, "wt-b" as const) }),
    fc.record({ kind: fc.constant("name" as const), text: fc.constantFrom("one", "two") }),
    fc.record({ kind: fc.constantFrom("create" as const, "Apply" as const, "Pop" as const, "Drop" as const) }),
    fc.record({ kind: fc.constant("answer" as const), at: fc.nat(3), ok: fc.boolean() })
  );
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 14 }), replay), { numRuns: 60 });
});

it("reports a stopped pop after moving to another worktree", async () => {
  await replay([{ kind: "Pop" }, { kind: "select", worktree: "wt-b" }, { kind: "answer", at: 0, ok: false }]);
});

it("does not free the buttons for an operation from an earlier visit", async () => {
  await replay([
    { kind: "create" }, { kind: "select", worktree: "wt-b" }, { kind: "select", worktree: "wt-a" },
    { kind: "create" }, { kind: "answer", at: 0, ok: true }
  ]);
});

it("keeps a name typed while a stash was being created", async () => {
  await replay([{ kind: "name", text: "one" }, { kind: "create" }, { kind: "name", text: "two" }, { kind: "answer", at: 0, ok: true }]);
});
