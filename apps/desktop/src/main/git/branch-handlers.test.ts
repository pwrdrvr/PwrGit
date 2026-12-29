import { beforeEach, describe, expect, it, vi } from "vitest";
import { err, ok } from "@pwrgit/shared";
import { CommandBus } from "../command-bus";
import { emitEvent } from "../ipc";
import type { DB } from "../persistence/db";
import type { SettingsService } from "../settings/settings-service";
import {
  ambiguousBranchTrackingRef,
  checkoutNewBranchAt,
  createBranchAt,
  readCheckoutDirtyCount,
  switchBranch,
  switchBranchCarryingChanges,
  switchBranchLeavingChanges,
  worktreeAdd
} from "./git-service";
import { deleteLocalBranch, renameLocalBranch } from "./branch-lifecycle";
import { registerBranchHandlers } from "./branch-handlers";
import { registerRemoteHandlers } from "./remote-handlers";
import { inspectForkTracking, repairForkTracking } from "./fork-tracking";
import { retrackBranch } from "./branch-tracking";
import type { RepoIndexer } from "./repo-indexer";
import type { WorktreeRefresher } from "./worktree-handlers";
import { WorktreeOperationQueue } from "./worktree-operation-queue";

vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));
vi.mock("./fork-tracking", () => ({
  inspectForkTracking: vi.fn(),
  repairForkTracking: vi.fn()
}));
vi.mock("./branch-tracking", async (importOriginal) => ({
  ...await importOriginal<typeof import("./branch-tracking")>(),
  retrackBranch: vi.fn()
}));
vi.mock("./branch-lifecycle", () => ({
  renameLocalBranch: vi.fn(),
  deleteLocalBranch: vi.fn()
}));
vi.mock("./git-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./git-service")>();
  return {
    ...actual,
    ambiguousBranchTrackingRef: vi.fn(),
    switchBranch: vi.fn(),
    switchBranchCarryingChanges: vi.fn(),
    switchBranchLeavingChanges: vi.fn(),
    createBranchAt: vi.fn(),
    checkoutNewBranchAt: vi.fn(),
    worktreeAdd: vi.fn(),
    readCheckoutDirtyCount: vi.fn()
  };
});

const worktreeRow = {
  path: "/repos/project",
  repo_id: "repo-1",
  repo_name: "project",
  repo_path: "/repos/project",
  profile_id: "profile-1"
};

/** A db whose reply depends on which statement was prepared. */
function fakeDb(addedWorktreeId: string | null = "worktree-2"): DB {
  return {
    prepare: vi.fn((sql: string) => ({
      get: vi.fn(() => {
        if (sql.includes("SELECT path, profile_id FROM repos")) {
          return { path: "/repos/project", profile_id: "profile-1" };
        }
        if (sql.includes("FROM worktrees WHERE repo_id")) {
          return addedWorktreeId === null
            ? undefined
            : { id: addedWorktreeId };
        }
        return worktreeRow;
      }),
      all: vi.fn(() => [{ id: "worktree-1" }, { id: "worktree-2" }])
    }))
  } as unknown as DB;
}

const fakeSettings = {
  get: () => ({ worktreeRoot: "/wt" })
} as unknown as SettingsService;

function harness(db: DB = fakeDb()): {
  bus: CommandBus;
  indexer: RepoIndexer;
  refresher: WorktreeRefresher;
  operations: WorktreeOperationQueue;
} {
  const indexer = {
    refreshRepoWorktrees: vi.fn().mockResolvedValue(undefined),
    renamePinnedBranch: vi.fn(),
    pinnedBranchNames: vi.fn().mockReturnValue(new Set<string>())
  } as unknown as RepoIndexer;
  const refresher = {
    refreshWorktree: vi.fn(),
    refreshRepoWorktrees: vi.fn()
  } satisfies WorktreeRefresher;
  const operations = new WorktreeOperationQueue();
  const bus = new CommandBus();
  registerBranchHandlers(bus, db, indexer, refresher, operations, fakeSettings);
  return { bus, indexer, refresher, operations };
}

const clean = ok(0);

describe("branch handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(switchBranch).mockResolvedValue(ok(undefined));
    vi.mocked(createBranchAt).mockResolvedValue(ok(undefined));
    vi.mocked(checkoutNewBranchAt).mockResolvedValue(ok(undefined));
    vi.mocked(worktreeAdd).mockResolvedValue(ok(undefined));
    vi.mocked(readCheckoutDirtyCount).mockResolvedValue(clean);
    vi.mocked(renameLocalBranch).mockResolvedValue(ok(undefined));
    vi.mocked(deleteLocalBranch).mockResolvedValue(ok(undefined));
  });

  describe.each(["merge", "leave"] as const)("%s switch lock ordering", (changes) => {
    it.each([
      "remote:inspectForkTracking",
      "remote:repairForkTracking",
      "remote:retrack"
    ] as const)("completes with %s queued behind a worktree read", async (command) => {
      // Both handler families share the production queue. A worktree-first
      // tracking request would hold this worktree while the switch holds the
      // repository, leaving both unable to enter their service callbacks.
      const db = {
        prepare: () => ({
          get: () => ({ ...worktreeRow, repoId: worktreeRow.repo_id })
        })
      } as unknown as DB;
      const { bus, operations, refresher } = harness(db);
      registerRemoteHandlers(bus, db, refresher, operations);
      vi.mocked(inspectForkTracking).mockResolvedValue(ok(null));
      vi.mocked(repairForkTracking).mockResolvedValue(ok(null));
      vi.mocked(retrackBranch).mockResolvedValue(ok({ moved: false, copied: null }));
      vi.mocked(switchBranchCarryingChanges).mockResolvedValue(ok({ carried: true }));
      vi.mocked(switchBranchLeavingChanges).mockResolvedValue(ok({ left: true }));

      let releaseRead!: () => void;
      const reading = operations.run("worktree-1", () => new Promise<void>((resolve) => {
        releaseRead = resolve;
      }));
      await Promise.resolve();
      const tracking = command === "remote:inspectForkTracking"
        ? bus.dispatch(command, { worktreeId: "worktree-1" })
        : command === "remote:repairForkTracking"
          ? bus.dispatch(command, { worktreeId: "worktree-1", branch: "main", upstream: "upstream/main" })
          : bus.dispatch(command, {
              worktreeId: "worktree-1", branch: "main", remote: "origin",
              remoteBranch: "main", head: "1".repeat(40), targetHead: "2".repeat(40),
              upstreamRef: "refs/remotes/upstream/main", move: "none"
            });
      const switching = bus.dispatch("branch:switch", {
        worktreeId: "worktree-1", branch: "feature", changes
      });
      let trackingFinished = false;
      let switchFinished = false;
      void tracking.then(() => { trackingFinished = true; });
      void switching.then(() => { switchFinished = true; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(trackingFinished).toBe(false);
      expect(switchFinished).toBe(false);
      await expect(operations.runRepository("repo-unrelated", async () => "ready"))
        .resolves.toBe("ready");

      releaseRead();
      // Drain runnable promise continuations without waiting for the test's
      // timeout to detect a queue cycle. All service mocks resolve immediately.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(trackingFinished).toBe(true);
      expect(switchFinished).toBe(true);
      const [tracked, switched] = await Promise.all([tracking, switching, reading]);
      expect(tracked.ok).toBe(true);
      expect(switched.ok).toBe(true);
      await expect(operations.runRepository("repo-1", () =>
        operations.run("worktree-1", async () => "ready")
      )).resolves.toBe("ready");
    });
  });

  it.each(["merge", "leave"] as const)("takes the repository lock before the worktree for a %s switch", async (changes) => {
    const { bus, operations } = harness();
    vi.mocked(switchBranchCarryingChanges).mockResolvedValue(ok({ carried: true }));
    vi.mocked(switchBranchLeavingChanges).mockResolvedValue(ok({ left: true }));
    let release!: () => void;
    const held = operations.runRepository("repo-1", () => new Promise<void>((resolve) => { release = resolve; }));
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const switching = bus.dispatch("branch:switch", { worktreeId: "worktree-1", branch: "feature", changes });
    // A pending repository lock must not occupy this worktree first.
    let worktreeRead = false;
    await operations.run("worktree-1", async () => { worktreeRead = true; });
    expect(worktreeRead).toBe(true);
    const started = vi.mocked(changes === "merge" ? switchBranchCarryingChanges : switchBranchLeavingChanges);
    expect(started).not.toHaveBeenCalled();
    release();
    await held;
    expect((await switching).ok).toBe(true);
  });

  it.each(["merge", "leave"] as const)("excludes a sibling stash producer for the complete %s switch", async (changes) => {
    const { bus, operations } = harness();
    let release!: () => void;
    if (changes === "merge") {
      vi.mocked(switchBranchCarryingChanges).mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(ok({ carried: true })); }));
    } else {
      vi.mocked(switchBranchLeavingChanges).mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(ok({ left: true })); }));
    }
    const switching = bus.dispatch("branch:switch", { worktreeId: "worktree-1", branch: "feature", changes });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    let siblingStarted = false;
    const sibling = operations.runRepository("repo-1", () => operations.run("worktree-2", async () => { siblingStarted = true; }));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(siblingStarted).toBe(false);
    release();
    await switching;
    await sibling;
    expect(siblingStarted).toBe(true);
  });

  it("serves a live child-aware dirty probe for switch confirmation", async () => {
    const { bus } = harness();
    vi.mocked(readCheckoutDirtyCount).mockResolvedValueOnce(ok(2));

    await expect(
      bus.dispatch("worktree:readDirty", { worktreeId: "worktree-1" })
    ).resolves.toEqual(ok({ dirty: 2 }));
    expect(readCheckoutDirtyCount).toHaveBeenCalledWith(
      expect.anything(),
      "/repos/project"
    );
  });

  it("holds the shared worktree queue for the complete branch switch", async () => {
    const { bus, indexer, refresher, operations } = harness();
    let finishSwitch!: () => void;
    vi.mocked(switchBranch).mockReturnValueOnce(
      new Promise((resolve) => {
        finishSwitch = () => resolve(ok(undefined));
      })
    );

    const switching = bus.dispatch("branch:switch", {
      worktreeId: "worktree-1",
      branch: "feature"
    });
    await vi.waitFor(() => expect(switchBranch).toHaveBeenCalledOnce());
    let statusStarted = false;
    const status = operations.run("worktree-1", async () => {
      statusStarted = true;
    });
    await Promise.resolve();
    expect(statusStarted).toBe(false);

    finishSwitch();
    await expect(switching).resolves.toEqual(
      ok({ carried: false, left: false })
    );
    await status;
    expect(statusStarted).toBe(true);
    expect(indexer.refreshRepoWorktrees).toHaveBeenCalledExactlyOnceWith(
      "repo-1"
    );
    expect(refresher.refreshWorktree).toHaveBeenCalledExactlyOnceWith(
      "worktree-1"
    );
  });

  // The carrying switch is four git commands with a rollback hanging off each.
  // Running it outside the queue would let another operation — a pull taking
  // its own auto-stash, say — land between the stash and the reapply, and the
  // two would reach for each other's entry.
  it("runs the carrying switch inside the same queue, not beside it", async () => {
    const { bus, operations } = harness();
    let finish!: () => void;
    vi.mocked(switchBranchCarryingChanges).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(ok({ carried: true }));
      })
    );

    const switching = bus.dispatch("branch:switch", {
      worktreeId: "worktree-1",
      branch: "feature",
      changes: "merge"
    });
    await vi.waitFor(() =>
      expect(switchBranchCarryingChanges).toHaveBeenCalledOnce()
    );
    expect(switchBranch).not.toHaveBeenCalled();

    let queued = false;
    const behind = operations.run("worktree-1", async () => {
      queued = true;
    });
    await Promise.resolve();
    expect(queued).toBe(false);

    finish();
    await expect(switching).resolves.toEqual(
      ok({ carried: true, left: false })
    );
    await behind;
    expect(queued).toBe(true);
  });

  // Same reason as the carrying switch: the stash, the switch and a rollback's
  // reapply must not have another operation's stash land between them.
  it("runs the leaving switch inside the same queue, not beside it", async () => {
    const { bus, operations } = harness();
    let finish!: () => void;
    vi.mocked(switchBranchLeavingChanges).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(ok({ left: true }));
      })
    );

    const switching = bus.dispatch("branch:switch", {
      worktreeId: "worktree-1",
      branch: "feature",
      changes: "leave"
    });
    await vi.waitFor(() =>
      expect(switchBranchLeavingChanges).toHaveBeenCalledOnce()
    );
    expect(switchBranch).not.toHaveBeenCalled();
    expect(switchBranchCarryingChanges).not.toHaveBeenCalled();

    let queued = false;
    const behind = operations.run("worktree-1", async () => {
      queued = true;
    });
    await Promise.resolve();
    expect(queued).toBe(false);

    finish();
    await expect(switching).resolves.toEqual(
      ok({ carried: false, left: true })
    );
    await behind;
    expect(queued).toBe(true);
    // The Stashes tab now has an entry to list.
    expect(emitEvent).toHaveBeenCalledWith("stash:changed", {
      repoId: "repo-1"
    });
  });

  // A leave whose rollback failed keeps the work in a stash entry the message
  // names, so the Stashes tab has to show it even though the switch failed.
  it("announces the stash when a leave could not put the work back", async () => {
    const { bus } = harness();
    vi.mocked(switchBranchLeavingChanges).mockResolvedValueOnce(
      err({
        kind: "repo",
        code: "leave_rollback_failed",
        message: "kept in the stash"
      })
    );
    const result = await bus.dispatch("branch:switch", {
      worktreeId: "worktree-1",
      branch: "feature",
      changes: "leave"
    });
    expect(!result.ok && result.error.code).toBe("leave_rollback_failed");
    expect(emitEvent).toHaveBeenCalledWith("stash:changed", {
      repoId: "repo-1"
    });
  });

  // `carried` is main's answer, not the renderer's expectation: a tree that
  // went clean in between carries nothing, and the UI must not say otherwise.
  it("reports carrying nothing when there was nothing to carry", async () => {
    const { bus } = harness();
    vi.mocked(switchBranchCarryingChanges).mockResolvedValueOnce(
      ok({ carried: false })
    );
    await expect(
      bus.dispatch("branch:switch", {
        worktreeId: "worktree-1",
        branch: "feature",
        changes: "merge"
      })
    ).resolves.toEqual(ok({ carried: false, left: false }));
  });

  // "Bring my changes" is a plain switch: Git carries what it can, and refuses
  // without touching anything when it cannot — no stash in the common case.
  it("leaves a plain switch plain when nothing else was asked for", async () => {
    const { bus } = harness();
    vi.mocked(switchBranch).mockResolvedValueOnce(ok(undefined));
    await expect(
      bus.dispatch("branch:switch", {
        worktreeId: "worktree-1",
        branch: "feature"
      })
    ).resolves.toEqual(ok({ carried: false, left: false }));
    expect(switchBranchCarryingChanges).not.toHaveBeenCalled();
    expect(switchBranchLeavingChanges).not.toHaveBeenCalled();
    expect(emitEvent).not.toHaveBeenCalledWith(
      "stash:changed",
      expect.anything()
    );
  });

  it.each([undefined, "leave", "merge"] as const)("names a remote for an ambiguous branch only when asked to (%s)", async (changes) => {
    const { bus } = harness();
    const ref = "refs/remotes/origin/main";
    vi.mocked(ambiguousBranchTrackingRef).mockReset().mockResolvedValue(ref);
    vi.mocked(switchBranch).mockReset().mockResolvedValue(ok(undefined));
    vi.mocked(switchBranchLeavingChanges).mockReset().mockResolvedValue(ok({ left: true }));
    vi.mocked(switchBranchCarryingChanges).mockReset().mockResolvedValue(ok({ carried: true }));
    const run = { leave: switchBranchLeavingChanges, merge: switchBranchCarryingChanges, plain: switchBranch }[changes ?? "plain"];
    const request = { worktreeId: "worktree-1", branch: "main", ...(changes === undefined ? {} : { changes }) };
    await bus.dispatch("branch:switch", request);
    // One remote's copy was named, so there is nothing to choose.
    await bus.dispatch("branch:switch", { ...request, resolveAmbiguous: true, trackingRef: "refs/remotes/fork/main" });
    expect(ambiguousBranchTrackingRef).not.toHaveBeenCalled();
    await bus.dispatch("branch:switch", { ...request, resolveAmbiguous: true });
    expect(vi.mocked(run).mock.calls.map((call) => call[3])).toEqual([undefined, "refs/remotes/fork/main", ref]);
  });

  it("passes a plain switch's refusal through with the files Git named", async () => {
    const { bus } = harness();
    vi.mocked(switchBranch).mockResolvedValueOnce(
      err({
        kind: "repo",
        code: "switch_would_overwrite",
        message: "error: Your local changes … would be overwritten",
        paths: ["shared.txt"]
      })
    );
    const result = await bus.dispatch("branch:switch", {
      worktreeId: "worktree-1",
      branch: "feature"
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("switch_would_overwrite");
    expect(result.error.paths).toEqual(["shared.txt"]);
  });

  describe("branch:create", () => {
    const request = {
      worktreeId: "worktree-1",
      branch: "fix/accounting",
      startPoint: "466c894"
    } as const;

    it("creates the ref alone and touches no working copy", async () => {
      const { bus, indexer } = harness();

      const result = await bus.dispatch("branch:create", {
        ...request,
        checkout: "none"
      });

      expect(result).toEqual(
        ok({ checkedOutWorktreeId: null, worktreePath: null })
      );
      expect(createBranchAt).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        "/repos/project",
        "fix/accounting",
        "466c894"
      );
      expect(worktreeAdd).not.toHaveBeenCalled();
      expect(checkoutNewBranchAt).not.toHaveBeenCalled();
      expect(indexer.refreshRepoWorktrees).toHaveBeenCalledExactlyOnceWith(
        "repo-1"
      );
    });

    it("adds a worktree at the commit and reports the indexed row", async () => {
      const { bus } = harness();

      const result = await bus.dispatch("branch:create", {
        ...request,
        checkout: "new-worktree"
      });

      expect(worktreeAdd).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        "/repos/project",
        expect.stringContaining("fix-accounting"),
        "fix/accounting",
        { newBranch: true, startPoint: "466c894" }
      );
      expect(createBranchAt).not.toHaveBeenCalled();
      expect(result.ok && result.value.checkedOutWorktreeId).toBe("worktree-2");
      expect(result.ok && result.value.worktreePath).toContain("fix-accounting");
    });

    it("reports no checkout target when the added worktree is not indexed yet", async () => {
      const { bus } = harness(fakeDb(null));

      const result = await bus.dispatch("branch:create", {
        ...request,
        checkout: "new-worktree"
      });

      expect(result.ok && result.value.checkedOutWorktreeId).toBeNull();
      expect(result.ok && result.value.worktreePath).toContain("fix-accounting");
    });

    it("checks out in place once the worktree is clean", async () => {
      const { bus, refresher } = harness();

      const result = await bus.dispatch("branch:create", {
        ...request,
        checkout: "here"
      });

      expect(checkoutNewBranchAt).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        "/repos/project",
        "fix/accounting",
        "466c894"
      );
      expect(result).toEqual(
        ok({ checkedOutWorktreeId: "worktree-1", worktreePath: null })
      );
      expect(refresher.refreshWorktree).toHaveBeenCalledExactlyOnceWith(
        "worktree-1"
      );
    });

    it("holds the queue across the dirty check and the checkout", async () => {
      const { bus, operations } = harness();
      let finishStatus!: () => void;
      vi.mocked(readCheckoutDirtyCount).mockReturnValueOnce(
        new Promise((resolve) => {
          finishStatus = () => resolve(clean);
        })
      );

      const creating = bus.dispatch("branch:create", {
        ...request,
        checkout: "here"
      });
      await vi.waitFor(() =>
        expect(readCheckoutDirtyCount).toHaveBeenCalledOnce()
      );
      // Anything that could dirty the tree between the check and the checkout —
      // a pull reapplying its auto-stash — must wait for both.
      let intervened = false;
      const other = operations.run("worktree-1", async () => {
        intervened = true;
      });
      await Promise.resolve();
      expect(intervened).toBe(false);

      finishStatus();
      await creating;
      await other;
      expect(intervened).toBe(true);
      expect(checkoutNewBranchAt).toHaveBeenCalledOnce();
    });

    it("refuses an in-place checkout while the worktree is dirty", async () => {
      const { bus } = harness();
      vi.mocked(readCheckoutDirtyCount).mockResolvedValue(ok(1));

      const result = await bus.dispatch("branch:create", {
        ...request,
        checkout: "here"
      });

      expect(result.ok).toBe(false);
      expect(!result.ok && result.error.code).toBe("dirty");
      expect(checkoutNewBranchAt).not.toHaveBeenCalled();
    });

    it("surfaces a failed creation without re-indexing", async () => {
      const { bus, indexer } = harness();
      vi.mocked(createBranchAt).mockResolvedValue(
        err({
          kind: "repo",
          code: "already_exists",
          message: "fatal: a branch named 'fix/accounting' already exists"
        })
      );

      const result = await bus.dispatch("branch:create", {
        ...request,
        checkout: "none"
      });

      expect(!result.ok && result.error.code).toBe("already_exists");
      expect(indexer.refreshRepoWorktrees).not.toHaveBeenCalled();
    });
  });

  describe("local branch lifecycle", () => {
    it("renames through the repository queue and refreshes every branch surface", async () => {
      const { bus, indexer } = harness();

      const result = await bus.dispatch("branch:rename", {
        repoId: "repo-1",
        branch: "feature/old",
        newBranch: "feature/new",
        expectedHead: "a".repeat(40)
      });

      expect(result).toEqual(ok(null));
      expect(renameLocalBranch).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        "/repos/project",
        { branch: "feature/old", expectedHead: "a".repeat(40) },
        "feature/new"
      );
      // The pin moves to the new name BEFORE the refresh prunes pins whose
      // branch git no longer lists — the old name.
      expect(indexer.renamePinnedBranch).toHaveBeenCalledExactlyOnceWith(
        "repo-1",
        "feature/old",
        "feature/new"
      );
      expect(indexer.refreshRepoWorktrees).toHaveBeenCalledExactlyOnceWith(
        "repo-1"
      );
      expect(emitEvent).toHaveBeenCalledWith("worktree:changed", {
        worktreeId: "worktree-1"
      });
      expect(emitEvent).toHaveBeenCalledWith("worktree:changed", {
        worktreeId: "worktree-2"
      });
      expect(emitEvent).toHaveBeenCalledWith("repo:changed", {
        profileId: "profile-1",
        repoIds: ["repo-1"]
      });
    });

    it("passes force only on an explicitly forced delete request", async () => {
      const { bus } = harness();
      const request = {
        repoId: "repo-1",
        branch: "feature/old",
        expectedHead: "b".repeat(40)
      } as const;

      await bus.dispatch("branch:delete", request);
      await bus.dispatch("branch:delete", { ...request, force: true });

      expect(deleteLocalBranch).toHaveBeenNthCalledWith(
        1,
        expect.anything(),
        "/repos/project",
        { branch: "feature/old", expectedHead: "b".repeat(40) },
        false
      );
      expect(deleteLocalBranch).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        "/repos/project",
        { branch: "feature/old", expectedHead: "b".repeat(40) },
        true
      );
    });

    it("does not refresh when the live Git safety check rejects deletion", async () => {
      const { bus, indexer } = harness();
      vi.mocked(deleteLocalBranch).mockResolvedValueOnce(
        err({
          kind: "repo",
          code: "branch_checked_out",
          message: "checked out elsewhere"
        })
      );

      const result = await bus.dispatch("branch:delete", {
        repoId: "repo-1",
        branch: "feature/held",
        expectedHead: "c".repeat(40)
      });

      expect(!result.ok && result.error.code).toBe("branch_checked_out");
      expect(indexer.refreshRepoWorktrees).not.toHaveBeenCalled();
    });

    it("refreshes every branch surface after a partial rename failure", async () => {
      const { bus, indexer } = harness();
      vi.mocked(renameLocalBranch).mockResolvedValueOnce(
        err({
          kind: "repo",
          code: "branch_rename_partial",
          message: "branch is renamed, but update of config-file failed"
        })
      );

      const result = await bus.dispatch("branch:rename", {
        repoId: "repo-1",
        branch: "feature/old",
        newBranch: "feature/new",
        expectedHead: "d".repeat(40)
      });

      expect(!result.ok && result.error.code).toBe("branch_rename_partial");
      expect(indexer.refreshRepoWorktrees).toHaveBeenCalledExactlyOnceWith(
        "repo-1"
      );
      expect(emitEvent).toHaveBeenCalledWith("worktree:changed", {
        worktreeId: "worktree-1"
      });
      expect(emitEvent).toHaveBeenCalledWith("worktree:changed", {
        worktreeId: "worktree-2"
      });
      expect(emitEvent).toHaveBeenCalledWith("repo:changed", {
        profileId: "profile-1",
        repoIds: ["repo-1"]
      });
    });
  });
});
