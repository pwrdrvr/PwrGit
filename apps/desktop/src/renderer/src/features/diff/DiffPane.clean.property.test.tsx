// @vitest-environment jsdom

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { err, ok, type ChangeSet, type PartialFileDiff, type Result, type Worktree } from "@pwrgit/shared";
import fc from "fast-check";
import { act, useCallback, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { readChanges } from "../../../../main/git/git-service";
import { partialFileDiff } from "../../../../main/git/partial-staging";
import { createSystemGit, createSystemGitBinary } from "../../../../main/git/test-support/system-git";

type Listener = (payload: { worktreeId: string }) => void;
const listeners = new Map<string, Set<Listener>>();
const dispatch = vi.hoisted(() => vi.fn());

vi.mock("../../lib/pwrgit", () => ({
  dispatch,
  windowProfileId: () => null,
  subscribe(channel: string, listener: Listener) {
    const set = listeners.get(channel) ?? new Set();
    listeners.set(channel, set);
    set.add(listener);
    return () => set.delete(listener);
  }
}));
vi.mock("../rail/SubmodulePanel", () => ({ SubmodulePanel: () => null }));
vi.mock("../identity/useCommitIdentity", () => ({
  useCommitIdentity: () => ({ inspection: null, refresh: () => undefined })
}));

import { ChangesTab } from "../rail/ChangesTab";
import { DiffPane } from "./DiffPane";

const worktree = { id: "wt-1" } as Worktree;
const empty = { staged: [], unstaged: [] };
const unchanged: PartialFileDiff = {
  path: "README.md",
  staged: false,
  patch: "",
  fingerprint: "empty",
  capability: { available: false, reason: "no_changes", message: "No textual hunks." },
  hunks: [],
  counterpartChanges: false
};

function announce(worktreeId = worktree.id): void {
  for (const listener of listeners.get("changes:changed") ?? []) listener({ worktreeId });
}

async function mount(path: string) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  function View({ showChanges }: { showChanges: boolean }) {
    const [open, setOpen] = useState(true);
    const close = useCallback(() => setOpen(false), []);
    return <>
      {open ? <DiffPane
        worktreeId={worktree.id}
        target={{ kind: "file", path, staged: false }}
        onOpenFile={() => undefined}
        onOpenFileInsight={() => undefined}
        onClose={close}
        onCloseEmpty={close}
      /> : <div>Lineage</div>}
      {showChanges && <ChangesTab
        worktree={worktree}
        activeEmail="test@example.test"
        activeFile={null}
        onOpenDiff={() => undefined}
        onOpenFileInsight={() => undefined}
      />}
    </>;
  }
  const render = (showChanges: boolean) =>
    act(async () => root.render(<View showChanges={showChanges} />));
  await render(true);
  return {
    container,
    hideChanges: () => render(false),
    async cleanup() {
      await act(async () => root.unmount());
      container.remove();
    }
  };
}

it("uses the latest Git status after the Changes tab unmounts during a discard", async () => {
  const file = { path: "other.txt", status: "M" as const };
  const statuses = [
    ok(empty),
    ok({ staged: [{ ...file, staged: true }], unstaged: [] }),
    ok({ staged: [], unstaged: [{ ...file, staged: false }] }),
    err({ kind: "git", code: "status_failed", message: "Git status failed." })
  ] satisfies Result<ChangeSet>[];
  await fc.assert(fc.asyncProperty(
    fc.boolean(),
    fc.constantFrom(...statuses),
    fc.constantFrom(1, 2, 4),
    async (hideBeforeEvent, latestStatus, burstSize) => {
      let diff = { ...unchanged, patch: "nonempty file diff" };
      let list = Promise.resolve<Result<ChangeSet>>(ok({ ...empty, unstaged: [{ ...file, staged: false }] }));
      dispatch.mockReset().mockImplementation(async (command: string) => {
        if (command === "diff:fileSelection") return ok(diff);
        if (command === "changes:list") return list;
        return ok(null);
      });
      const view = await mount(unchanged.path);
      try {
        if (hideBeforeEvent) await view.hideChanges();
        let resolveOld!: (status: Result<ChangeSet>) => void;
        diff = unchanged;
        list = new Promise((resolve) => { resolveOld = resolve; });
        await act(async () => announce());
        if (!hideBeforeEvent) await view.hideChanges();
        expect(view.container.querySelector(".diff-pane")).not.toBeNull();

        let resolveLatest!: (status: Result<ChangeSet>) => void;
        list = new Promise((resolve) => { resolveLatest = resolve; });
        dispatch.mockClear();
        await act(async () => {
          announce("another-worktree");
          for (let event = 0; event < burstSize; event++) announce();
          // An obsolete clean result lands in the same turn as invalidation.
          resolveOld(ok(empty));
        });
        expect(view.container.querySelector(".diff-pane")).not.toBeNull();
        await act(async () => resolveLatest(latestStatus));
        const clean = latestStatus.ok && latestStatus.value === empty;
        expect(view.container.querySelector(".diff-pane") === null).toBe(clean);
        expect(dispatch.mock.calls.map(([command]) => command))
          .toEqual(["diff:fileSelection", "changes:list"]);
      } finally {
        await view.cleanup();
      }
    }
  ), { numRuns: 20 });
});

it("keeps the gitlink diff when the parent Changes list is clean and Git shows dirty child content", async () => {
  const root = mkdtempSync(join(tmpdir(), "pwrgit-clean-diff-"));
  const child = join(root, "child");
  const parent = join(root, "parent");
  const submodule = join(parent, "lib");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const run = (cwd: string, ...args: string[]) => execFileSync("git",
    ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.test", ...args],
    { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
  const git = createSystemGit({ env });
  const gitBinary = createSystemGitBinary({ env });

  try {
    run(root, "init", child);
    writeFileSync(join(child, "data.txt"), "original\n");
    run(child, "add", "data.txt");
    run(child, "commit", "-m", "Original child");
    const original = run(child, "rev-parse", "HEAD");
    run(root, "init", parent);
    run(parent, "-c", "protocol.file.allow=always", "submodule", "add", child, "lib");
    run(parent, "commit", "-m", "Pin child");
    run(submodule, "commit", "--allow-empty", "-m", "Update child");
    run(parent, "add", "lib");
    run(submodule, "checkout", "--detach", original);
    writeFileSync(join(submodule, "data.txt"), "child edit\n");

    const read = async () => ({
      diff: await partialFileDiff(git, gitBinary, parent, "lib", false),
      changes: await readChanges(git, parent)
    });
    let snapshot = await read();
    expect(snapshot.changes.ok && snapshot.changes.value.staged).toHaveLength(1);
    dispatch.mockReset().mockImplementation(async (command: string) => {
      if (command === "diff:fileSelection") return snapshot.diff;
      if (command === "changes:list") return snapshot.changes;
      return ok(null);
    });
    const view = await mount("lib");
    try {
      run(parent, "restore", "--source=HEAD", "--staged", "--worktree", "--", "lib");
      expect(run(parent, "status", "--porcelain=v2", "--ignore-submodules=dirty")).toBe("");
      const expected = run(parent, "diff", "--submodule=short", "--", "lib");
      expect(expected).toContain(`Subproject commit ${original}-dirty`);
      snapshot = await read();
      expect(snapshot.changes).toEqual(ok(empty));
      expect(snapshot.diff.ok && snapshot.diff.value.patch.trimEnd()).toBe(expected);
      await act(async () => announce());
      expect(view.container.querySelector(".diff-pane")?.textContent).toContain(`${original}-dirty`);
    } finally {
      await view.cleanup();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
