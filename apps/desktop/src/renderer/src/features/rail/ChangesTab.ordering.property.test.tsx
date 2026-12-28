// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import {
  ok,
  type ChangeSet,
  type IgnoredSummary,
  type Result,
  type Worktree
} from "@pwrgit/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Listener = (payload: unknown) => void;
const channels = new Map<string, Set<Listener>>();

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  subscribe: vi.fn(),
  windowProfileId: vi.fn(() => "personal"),
  rowDrawn: vi.fn()
}));

// Each file row asks for its status chip once per draw.
vi.mock("../../lib/fileStatus", async (original) => {
  const real = await original<typeof import("../../lib/fileStatus")>();
  return { ...real, fileStatusChipProps: (status: string) => { mocks.rowDrawn(); return real.fileStatusChipProps(status); } };
});

vi.mock("../../lib/pwrgit", () => ({
  dispatch: mocks.dispatch,
  subscribe: mocks.subscribe,
  windowProfileId: () => null
}));
vi.mock("../../lib/toast", () => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn()
}));
vi.mock("../shell/dialogs", () => ({
  confirmDialog: vi.fn(),
  notifyDialog: vi.fn()
}));
vi.mock("./SubmodulePanel", () => ({ SubmodulePanel: () => null }));
vi.mock("../identity/useCommitIdentity", () => ({
  useCommitIdentity: () => ({ inspection: null, refresh: vi.fn() })
}));

import { ChangesTab } from "./ChangesTab";

function emit(channel: string, payload: unknown): void {
  for (const listener of [...(channels.get(channel) ?? [])]) {
    listener(payload);
  }
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  channels.clear();
  mocks.subscribe.mockImplementation((channel: string, listener: Listener) => {
    let set = channels.get(channel);
    if (set === undefined) {
      set = new Set();
      channels.set(channel, set);
    }
    set.add(listener);
    return () => set.delete(listener);
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const emptyChanges = (): ChangeSet => ({
  staged: [],
  unstaged: []
});

const dirtyChanges = (paths: string[]): ChangeSet => ({
  staged: [],
  unstaged: paths.map((path) => ({ path, status: "M" as const, staged: false }))
});

const emptyIgnored = (): IgnoredSummary => ({ count: 0, rules: [], worktreeCount: 1 });

describe("ChangesTab async ordering and equivalence properties", () => {
  // Git is the oracle: `disk` is what a read started now would see. Each
  // answer carries what the disk held when its read was asked for.
  it("ends on what Git last held, with one read in flight and none queued per event", async () => {
    type Step = { kind: "edit"; files: string[]; events: number } | { kind: "answer" };
    const replay = async (steps: readonly Step[]): Promise<void> => {
      let disk = ["start.ts"];
      let version = 0;
      const reads: { version: number; answer: () => void }[] = [];
      let summaries = 0;
      let asked = 0;
      mocks.dispatch.mockImplementation((name: string) => {
        if (name === "changes:ignoredSummary") { summaries += 1; return Promise.resolve(ok(emptyIgnored())); }
        if (name !== "changes:list") return Promise.resolve(ok(null));
        asked += 1;
        const seen = dirtyChanges(disk);
        return new Promise<Result<ChangeSet>>((resolve) => reads.push({ version, answer: () => resolve(ok(seen)) }));
      });
      let bursts = 1;
      const answer = () => act(async () => reads.shift()?.answer());
      try {
        await act(async () => root.render(
          <ChangesTab worktree={{ id: "wt-1" } as Worktree} activeEmail="test@example.test" activeFile={null}
            onOpenDiff={() => undefined} onOpenFileInsight={() => undefined} />
        ));
        for (const step of steps) {
          if (step.kind === "answer") await answer();
          else {
            disk = step.files;
            version += 1;
            bursts += 1;
            await act(async () => {
              for (let i = 0; i < step.events; i++) {
                emit(i % 2 === 0 ? "changes:changed" : "worktree:changed", { worktreeId: "wt-1" });
              }
            });
          }
          expect(reads.length).toBeLessThanOrEqual(1);
        }
        while (reads.length > 0) await answer();
        const shown = [...container.querySelectorAll(".file-path")].map((row) => row.textContent);
        expect(shown.sort()).toEqual([...disk].sort());
        // A burst costs one read of its own and one for what moved during it.
        expect(asked).toBeLessThanOrEqual(bursts * 2);
        expect(summaries).toBe(asked);
      } finally {
        await act(async () => root.unmount());
        root = createRoot(container);
      }
    };
    await fc.assert(fc.asyncProperty(fc.array(fc.oneof(
      fc.record({
        kind: fc.constant("edit" as const),
        files: fc.uniqueArray(fc.constantFrom("a.ts", "b.ts", "c.ts"), { maxLength: 3 }),
        events: fc.integer({ min: 1, max: 12 })
      }),
      fc.record({ kind: fc.constant("answer" as const) })
    ), { minLength: 1, maxLength: 10 }), replay), { numRuns: 40 });
    // The shrunk case: ten events behind one read.
    await replay([{ kind: "edit", files: ["a.ts"], events: 10 }]);
  });

  it("redraws no file row while the commit message is typed, whatever the number of files", async () => {
    for (const count of [50, 100, 200]) {
      const files = Array.from({ length: count }, (_, i) => `src/part-${i % 5}/file-${i}.ts`);
      mocks.dispatch.mockImplementation((name: string) => Promise.resolve(
        name === "changes:list" ? ok(dirtyChanges(files)) : name === "changes:ignoredSummary" ? ok(emptyIgnored()) : ok(null)));
      const render = (active: string | null) => act(async () => root.render(
        <ChangesTab worktree={{ id: `wt-${count}` } as Worktree} activeEmail="test@example.test"
          activeFile={active === null ? null : { path: active, staged: false }}
          onOpenDiff={() => undefined} onOpenFileInsight={() => undefined} />
      ));
      await render(null);
      const box = container.querySelector<HTMLTextAreaElement>('[aria-label="Commit message"]')!;
      mocks.rowDrawn.mockClear();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Tidy");
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(box.value).toBe("Tidy");
      expect(mocks.rowDrawn).not.toHaveBeenCalled();
      // Opening a file marks its row, and only its row.
      await render("src/part-0/file-0.ts");
      expect(mocks.rowDrawn).toHaveBeenCalledTimes(1);
    }
  });

  it("retains ignored summary when switching between worktrees with identical ignored payloads", async () => {
    const ignoredPayload: IgnoredSummary = {
      count: 3,
      rules: [
        {
          source: ".git/info/exclude",
          line: 1,
          pattern: "*.tmp",
          count: 3,
          destination: "exclude"
        }
      ],
      worktreeCount: 1
    };
    mocks.dispatch.mockImplementation((name: string) => {
      if (name === "changes:list") return Promise.resolve(ok(emptyChanges()));
      if (name === "changes:ignoredSummary") return Promise.resolve(ok(structuredClone(ignoredPayload)));
      return Promise.resolve(ok(null));
    });

    const renderWt = (id: string) =>
      act(async () => {
        root.render(
          <ChangesTab
            worktree={{
              id,
              repoId: "repo-1",
              path: `/sandbox/repo-1/${id}`,
              branch: "main",
              dirty: 0,
              ahead: 0,
              behind: 0,
              behindDefault: 0,
              defaultBranch: "main",
              mergedIntoDefault: false,
              divergedFromDefault: false,
              isDefaultBranch: true,
              isPrimary: id === "wt-1",
              pinned: false
            }}
            activeEmail="test@example.test"
            activeFile={null}
            onOpenDiff={() => undefined}
            onOpenFileInsight={() => undefined}
          />
        );
      });

    await renderWt("wt-1");
    expect(container.textContent).toContain("3 untracked files hidden by ignore rules");

    await renderWt("wt-2");
    expect(container.textContent).toContain("3 untracked files hidden by ignore rules");
  });
});
