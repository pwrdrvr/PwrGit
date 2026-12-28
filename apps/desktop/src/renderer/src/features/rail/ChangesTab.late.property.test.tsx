// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { err, ok, type PwrGitError, type Result, type Worktree } from "@pwrgit/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ dispatch: vi.fn(), showErrorToast: vi.fn() }));
vi.mock("../../lib/pwrgit", () => ({ dispatch: mocks.dispatch, subscribe: () => () => undefined, windowProfileId: () => null }));
vi.mock("../../lib/toast", () => ({ showErrorToast: mocks.showErrorToast, showInfoToast: vi.fn() }));
vi.mock("../shell/dialogs", () => ({ confirmDialog: vi.fn(), notifyDialog: vi.fn() }));
vi.mock("./SubmodulePanel", () => ({ SubmodulePanel: () => null }));
vi.mock("../identity/useCommitIdentity", () => ({ useCommitIdentity: () => ({ inspection: null, refresh: () => undefined }) }));

import { ChangesTab } from "./ChangesTab";

type Step =
  | { kind: "select"; worktree: "wt-a" | "wt-b" }
  | { kind: "type"; text: string }
  | { kind: "commit" }
  | { kind: "answer"; at: number; ok: boolean; hook?: boolean }
  /** Another rail tab is opened. */
  | { kind: "close" };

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

/** The message, Commit's state and the hook receipt belong to the worktree on
 *  screen, and to the commit it is waiting for: nothing else may move them. */
async function replay(steps: readonly Step[]): Promise<void> {
  const pending: { worktreeId: string; message: string; answer: (result: Result<unknown>) => void }[] = [];
  mocks.showErrorToast.mockClear();
  mocks.dispatch.mockImplementation((name: string, req: { worktreeId: string; message: string }) => {
    if (name === "changes:list") {
      return Promise.resolve(ok({ staged: [{ path: `${req.worktreeId}.ts`, status: "M", staged: true }], unstaged: [] }));
    }
    if (name === "changes:commit") {
      return new Promise((answer) => pending.push({ worktreeId: req.worktreeId, message: req.message, answer }));
    }
    return Promise.resolve(ok({ count: 0, rules: [], worktreeCount: 1 }));
  });
  const select = (id: string) => act(async () => root.render(
    <ChangesTab worktree={{ id } as Worktree} activeEmail="dev@example.test" activeFile={null}
      onOpenDiff={() => undefined} onOpenFileInsight={() => undefined} />
  ));
  const box = () => container.querySelector<HTMLTextAreaElement>('[aria-label="Commit message"]')!;
  const button = () => container.querySelector<HTMLButtonElement>(".commit-actions .commit-btn")!;
  const type = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(), text);
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });

  let selected = "wt-a";
  let message = "";
  let receipt = false;
  let failures = 0;
  await act(async () => root.render(null));
  await select(selected);
  for (const step of steps) {
    if (step.kind === "close") {
      selected = "";
      await act(async () => root.render(null));
    } else if (step.kind === "select") {
      if (step.worktree !== selected) { message = ""; receipt = false; }
      selected = step.worktree;
      await select(selected);
    } else if (step.kind === "type") {
      if (step.text !== message) receipt = false;
      message = step.text;
      await type(message);
    } else if (step.kind === "commit") {
      await act(async () => button().click());
    } else if (pending.length > 0) {
      const [commit] = pending.splice(step.at % pending.length, 1);
      if (!step.ok) failures += 1;
      if (commit!.worktreeId === selected) {
        receipt = step.ok;
        if (step.ok && message === commit!.message) message = "";
      }
      await act(async () => commit!.answer(step.ok
        ? ok({ hooks: [{ name: "pre-commit", path: "/demo/hook", exitCode: 0, elapsedMs: 5 }] })
        : err<PwrGitError>({ kind: "git", code: "commit_failed", message: "refused", ...(step.hook ? { hook: { name: "pre-commit", path: "/demo/hook", exitCode: 1, elapsedMs: 5 } } : {}) })));
    }
    if (selected === "") {
      expect(mocks.showErrorToast).toHaveBeenCalledTimes(failures);
      continue;
    }
    expect(box().value).toBe(message);
    expect(button().disabled).toBe(message === "" || pending.some((commit) => commit.worktreeId === selected));
    expect(container.querySelector(".discovery-commit-receipts") !== null).toBe(receipt);
    expect(mocks.showErrorToast).toHaveBeenCalledTimes(failures);
  }
}

it("keeps a commit's answer to the worktree and message it was made for", async () => {
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ kind: fc.constant("select" as const), worktree: fc.constantFrom("wt-a" as const, "wt-b" as const) }),
    fc.record({ kind: fc.constant("type" as const), text: fc.constantFrom("one", "two") }),
    fc.record({ kind: fc.constant("commit" as const) }),
    fc.record({ kind: fc.constant("answer" as const), at: fc.nat(3), ok: fc.boolean() })
  );
  await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 2, maxLength: 14 }), replay), { numRuns: 60 });
});

it("leaves the next worktree's message alone when the last one's commit finishes", async () => {
  await replay([
    { kind: "type", text: "one" }, { kind: "commit" }, { kind: "select", worktree: "wt-b" },
    { kind: "type", text: "two" }, { kind: "answer", at: 0, ok: true }
  ]);
});

it("keeps a message typed while the commit before it was running", async () => {
  await replay([{ kind: "type", text: "one" }, { kind: "commit" }, { kind: "type", text: "two" }, { kind: "answer", at: 0, ok: true }]);
});

it("says a hook refused a commit whose tab has been closed", async () => {
  await replay([{ kind: "type", text: "one" }, { kind: "commit" }, { kind: "close" }, { kind: "answer", at: 0, ok: false, hook: true }]);
});
