import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ok, type Result, type Res } from "@pwrgit/shared";
import {
  RemoteTipChecker,
  REMOTE_AMBIENT_BUCKET_CAPACITY,
  REMOTE_AMBIENT_BUCKET_REFILL_MS,
  REMOTE_CHECK_BACKOFF_STEPS_MS,
  REMOTE_SELECTED_FRESH_MS,
  REMOTE_VISIBLE_DEBOUNCE_MS,
  REMOTE_VISIBLE_INTERVAL_MS,
  type RemoteCheckReason,
  type RemoteCheckRequest
} from "./remote-tip-checker";

describe("RemoteTipChecker", () => {
  let checker: RemoteTipChecker;
  let focused: boolean;
  const check = vi.fn(
    async (_id: string, _request: { reason: RemoteCheckReason; userAction: boolean }): Promise<Result<Res<"remote:checkSelected">>> =>
      ok({ status: "checked" })
  );
  const checkBatch = async (ids: string[], request: RemoteCheckRequest) =>
    new Map(await Promise.all(ids.map(async (id) => [id, await check(id, request)] as const)));

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-15T00:00:00.000Z"));
    check.mockReset();
    check.mockResolvedValue(ok({ status: "checked" }));
    focused = true;
    checker = new RemoteTipChecker({ check: checkBatch, isFocused: () => focused });
  });

  afterEach(() => {
    checker.stop();
    vi.useRealTimers();
  });

  const settle = async (): Promise<void> => {
    await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_DEBOUNCE_MS);
  };

  it("checks only recently interacted rows left visible after scrolling past 120 repositories, capped by token bucket", async () => {
    // Only the last 5 interacted repos are eligible, and the burst token bucket caps at 3.
    for (let i = 115; i < 120; i += 1) checker.noteUserInteraction(`repo-${i}`);
    for (let i = 0; i < 120; i += 5) {
      checker.report(1, Array.from({ length: 5 }, (_, j) => `repo-${i + j}`));
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(check).not.toHaveBeenCalled();
    await settle();
    // Most recently interacted 3 run in the initial burst (119, 118, 117); untouched repos never run.
    expect(check.mock.calls.map(([id]) => id)).toEqual(["repo-119", "repo-118", "repo-117"]);
    expect(check).toHaveBeenCalledWith("repo-119", { reason: "visible", userAction: true });
  });

  it("backs off across repeated scrolling and focus changes and pauses after unchanged rounds", async () => {
    checker.noteUserInteraction("a");
    checker.report(1, ["a"]);
    await settle();
    expect(check).toHaveBeenCalledTimes(1);
    // Repeated scroll/focus churn inside the 5-minute backoff window fires nothing.
    for (let i = 0; i < 5; i += 1) {
      checker.report(1, []);
      await vi.advanceTimersByTimeAsync(30_000);
      checker.report(1, ["a"]);
      checker.focus();
      await settle();
    }
    expect(check).toHaveBeenCalledTimes(1);
    // Step 1 is 5 minutes (first check already incremented streak to 1).
    await vi.advanceTimersByTimeAsync(REMOTE_CHECK_BACKOFF_STEPS_MS[1]);
    checker.tick();
    await settle();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("remembers a check that finishes after its row leaves view", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    check.mockImplementation(async () => { await gate; return ok({ status: "checked" }); });
    checker.noteUserInteraction("a");
    checker.report(1, ["a"]);
    await settle();
    checker.report(1, []);
    release();
    await settle();
    checker.report(1, ["a"]);
    await settle();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("skips redundant selected checks within the freshness window and never fires SSH on hover", async () => {
    checker.noteUserInteraction("a");
    checker.report(1, ["a"]);
    await settle();
    expect(check).toHaveBeenCalledTimes(1);
    // Hover never runs SSH.
    expect(await checker.request("a", "hover").result).toEqual(ok({ status: "checked" }));
    expect(check).toHaveBeenCalledTimes(1);
    // Selection within REMOTE_SELECTED_FRESH_MS reuses the confirmed answer.
    expect(await checker.request("a", "selected").result).toEqual(ok({ status: "checked" }));
    expect(check).toHaveBeenCalledTimes(1);
    // Once freshness expires, explicit selection refreshes immediately.
    await vi.advanceTimersByTimeAsync(REMOTE_SELECTED_FRESH_MS);
    expect(await checker.request("a", "selected").result).toEqual(ok({ status: "checked" }));
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("keeps freshness separate across branch changes on direct selection", async () => {
    checker.stop();
    let branch = "main";
    checker = new RemoteTipChecker({
      check: checkBatch,
      isFocused: () => focused,
      keyFor: (id) => `${id}/${branch}`,
      repositoryFor: (id) => id
    });
    expect(await checker.request("a", "selected").result).toEqual(ok({ status: "checked" }));
    branch = "topic";
    expect(await checker.request("a", "selected").result).toEqual(ok({ status: "checked" }));
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("drops a debounced periodic check if an explicit selection already refreshed it", async () => {
    checker.noteUserInteraction("a");
    const periodic = checker.request("a", "periodic");
    expect(await checker.request("a", "selected").result).toEqual(ok({ status: "checked" }));
    await settle();
    expect(await periodic.result).toEqual(ok({ status: "superseded" }));
    const repeated = checker.request("a", "periodic");
    await settle();
    expect(await repeated.result).toEqual(ok({ status: "checked" }));
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("returns a thrown check's unavailable answer without blocking direct recovery", async () => {
    check.mockRejectedValueOnce(new Error("offline"));
    expect(await checker.request("a", "selected").result).toEqual(ok({ status: "unavailable" }));
    expect(check).toHaveBeenCalledTimes(1);
    // Inside the 2m ambient backoff, periodic reuses the cached unavailable status without hitting the remote.
    const cached = checker.request("a", "periodic");
    await settle();
    expect(await cached.result).toEqual(ok({ status: "unavailable" }));
    expect(check).toHaveBeenCalledTimes(1);
    // Direct selection does not treat "unavailable" as fresh and recovers immediately.
    expect(await checker.request("a", "selected").result).toEqual(ok({ status: "checked" }));
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("does not share completed answers across profile worktrees or branches", async () => {
    checker.stop();
    let branch = "main";
    checker = new RemoteTipChecker({
      check: checkBatch,
      isFocused: () => focused,
      keyFor: (id) => `${id}/${branch}`,
      repositoryFor: (id) => id
    });
    check.mockResolvedValueOnce(ok({ status: "unavailable" }));
    expect(await checker.request("profile-a/worktree", "selected").result).toEqual(ok({ status: "unavailable" }));
    checker.noteUserInteraction("profile-b/worktree");
    const otherProfile = checker.request("profile-b/worktree", "periodic");
    await settle();
    expect(await otherProfile.result).toEqual(ok({ status: "checked" }));
    branch = "topic";
    expect(await checker.request("profile-a/worktree", "selected").result).toEqual(ok({ status: "checked" }));
    expect(check).toHaveBeenCalledTimes(3);
  });

  it("discards a queued request for a branch the checkout no longer holds", async () => {
    checker.stop();
    let branch = "main";
    checker = new RemoteTipChecker({
      check: checkBatch,
      isFocused: () => focused,
      keyFor: (id) => `${id}/${branch}`,
      repositoryFor: (id) => id
    });
    checker.noteUserInteraction("a");
    const stale = checker.request("a", "visible");
    branch = "topic";
    await settle();
    expect(await stale.result).toEqual(ok({ status: "superseded" }));
    expect(check).not.toHaveBeenCalled();
    checker.report(1, ["a"]);
    await settle();
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("caps ambient bursts via token bucket and discards cancelled queued checks", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    check.mockImplementation(async () => { await gate; return ok({ status: "checked" }); });
    for (const id of ["a", "b", "cancel-me", "keep-me"]) checker.noteUserInteraction(id);
    checker.report(1, ["a", "b", "cancel-me", "keep-me"]);
    // Cancel before debounce settles; keep-me and two others remain within the 3-token burst.
    checker.report(1, ["a", "b", "keep-me"]);
    await settle();
    expect(check.mock.calls.map(([id]) => id)).toEqual(["keep-me", "b", "a"]);
    release();
    await settle();
  });

  it.each(["visible", "focus", "periodic"] as const)(
    "settles a %s check skipped after focus is lost during debounce and allows retry",
    async (reason) => {
      checker.noteUserInteraction("a");
      const handle = checker.request("a", reason);
      focused = false;
      await settle();
      expect(check).not.toHaveBeenCalled();
      expect(await handle.result).toEqual(ok({ status: "superseded" }));
      focused = true;
      const retry = checker.request("a", reason);
      await settle();
      expect(await retry.result).toEqual(ok({ status: "checked" }));
      expect(check).toHaveBeenCalledTimes(1);
    }
  );

  it("reschedules visible rows when focus returns after their checks were skipped", async () => {
    checker.noteUserInteraction("a");
    checker.report(1, ["a"]);
    focused = false;
    await settle();
    expect(check).not.toHaveBeenCalled();
    focused = true;
    checker.focus();
    await settle();
    expect(check).toHaveBeenCalledExactlyOnceWith("a", { reason: "focus", userAction: true });
  });

  it("allows selected to promote queued viewport work even after focus is lost", async () => {
    checker.noteUserInteraction("a");
    checker.report(1, ["a"]);
    focused = false;
    expect(await checker.request("a", "selected").result).toEqual(ok({ status: "checked" }));
    await settle();
    expect(check).toHaveBeenCalledExactlyOnceWith("a", { reason: "selected", userAction: true });
  });

  it("promotes selected ahead of an active background lane and cancels its old queued copy", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    check.mockImplementation(async (id) => {
      if (id !== "picked") await gate;
      return ok({ status: "checked" });
    });
    for (const id of ["a", "b", "c", "picked"]) checker.noteUserInteraction(id);
    checker.report(1, ["a", "b", "c"]);
    await settle();
    expect(check).toHaveBeenCalledTimes(3);
    expect(await checker.request("picked", "selected").result).toEqual(ok({ status: "checked" }));
    expect(check).toHaveBeenLastCalledWith("picked", { reason: "selected", userAction: true });
    release();
    await settle();
    expect(check).toHaveBeenCalledTimes(4);
  });

  it("distinguishes periodic checks from focus and viewport user actions", async () => {
    checker.noteUserInteraction("a");
    checker.report(1, ["a"]);
    await settle();
    checker.tick();
    await settle();
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(REMOTE_CHECK_BACKOFF_STEPS_MS[1]);
    focused = false;
    checker.tick();
    await settle();
    expect(check).toHaveBeenCalledTimes(1);
    focused = true;
    checker.focus();
    await settle();
    expect(check).toHaveBeenLastCalledWith("a", { reason: "focus", userAction: true });
    await vi.advanceTimersByTimeAsync(REMOTE_CHECK_BACKOFF_STEPS_MS[2]);
    checker.tick();
    await settle();
    expect(check).toHaveBeenLastCalledWith("a", { reason: "periodic", userAction: false });
  });

  it("keeps two profile windows separate and retains rows shared by two windows", async () => {
    checker.noteUserInteraction("profile-a/main");
    checker.noteUserInteraction("profile-b/main");
    checker.noteUserInteraction("shared");
    checker.report(1, ["profile-a/main", "shared"]);
    checker.report(2, ["profile-b/main", "shared"]);
    checker.releaseWebContents(1);
    await settle();
    expect(check.mock.calls.map(([id]) => id)).toEqual(["shared", "profile-b/main"]);
    checker.releaseWebContents(2);
    await vi.advanceTimersByTimeAsync(REMOTE_CHECK_BACKOFF_STEPS_MS[1]);
    checker.focus();
    checker.tick();
    await settle();
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("does not cancel a queued selection when its row leaves view", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    check.mockImplementation(async () => { await gate; return ok({ status: "checked" }); });
    const handles = ["a", "b", "selected"].map((id) => checker.request(id, "selected"));
    checker.report(1, ["selected"]);
    checker.report(1, []);
    release();
    await Promise.all(handles.map((handle) => handle.result));
    expect(check.mock.calls.map(([id]) => id)).toEqual(["a", "b", "selected"]);
  });

  it("does not reuse the previous branch's pending check after checkout", async () => {
    checker.stop();
    let branch = "main";
    checker = new RemoteTipChecker({
      check: checkBatch,
      isFocused: () => focused,
      keyFor: (id) => `${id}/${branch}`,
      repositoryFor: (id) => id
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    check.mockImplementation(async () => { await gate; return ok({ status: "checked" }); });
    const first = checker.request("a", "selected");
    await vi.advanceTimersByTimeAsync(0);
    branch = "topic";
    const second = checker.request("a", "selected");
    await vi.advanceTimersByTimeAsync(0);
    // Serialized per repository while first is in flight, then runs a fresh check for "topic".
    expect(check).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first.result, second.result]);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("settles cancelled handles and drops queued work on shutdown", async () => {
    checker.noteUserInteraction("a");
    const handle = checker.request("a", "visible");
    checker.stop();
    expect(await handle.result).toEqual(ok({ status: "superseded" }));
    await settle();
    expect(check).not.toHaveBeenCalled();
  });

  it("batches distinct visible branches of one interacted repository and backs off between rounds", async () => {
    checker.stop();
    const batch = vi.fn(async (ids: string[]) => new Map(ids.map((id) =>
      [id, ok({ status: id === "topic" ? "untracked" as const : "checked" as const })]
    )));
    checker = new RemoteTipChecker({
      check: batch,
      isFocused: () => focused,
      repositoryFor: (id) => (id === "other" ? "repo-b" : "repo-a")
    });
    checker.noteUserInteraction("repo-a");
    checker.noteUserInteraction("repo-b");
    checker.report(1, ["main", "topic", "other"]);
    await settle();
    expect(batch.mock.calls.map(([ids]) => ids)).toEqual([["other"], ["main", "topic"]]);

    checker.report(2, ["new-branch"]);
    checker.focus();
    await settle();
    expect(batch).toHaveBeenCalledTimes(2);

    const topic = checker.request("topic", "periodic");
    await settle();
    expect(await topic.result).toEqual(ok({ status: "untracked" }));

    // Selecting an unchecked branch of the same repo checks it directly.
    expect(await checker.request("new-branch", "selected").result).toEqual(ok({ status: "checked" }));
    expect(batch).toHaveBeenCalledTimes(3);

    // Next ambient round waits out repo-a's 2m initial step (after selection) and repo-b's 5m step.
    await vi.advanceTimersByTimeAsync(REMOTE_VISIBLE_INTERVAL_MS);
    checker.tick();
    await settle();
    expect(batch.mock.calls.slice(3).map(([ids]) => ids)).toEqual([["main", "topic", "new-branch"]]);
  });

  it("serializes batches of one repository and keeps its budget after a branch switches in flight", async () => {
    checker.stop();
    let branch = "main";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const batch = vi.fn(async (ids: string[]) => {
      await gate;
      return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
    });
    checker = new RemoteTipChecker({
      check: batch,
      isFocused: () => focused,
      repositoryFor: () => "repo",
      keyFor: (id) => `${id}/${branch}`
    });
    checker.noteUserInteraction("repo");
    const first = checker.request("main", "visible");
    await settle();
    const queued = checker.request("topic", "periodic");
    await settle();
    expect(batch).toHaveBeenCalledTimes(1);
    branch = "changed";
    release();
    await settle();
    expect(await first.result).toEqual(ok({ status: "superseded" }));
    expect(await queued.result).toEqual(ok({ status: "superseded" }));
    // Still inside backoff after the completed in-flight check.
    const changed = checker.request("main", "periodic");
    await settle();
    expect(await changed.result).toEqual(ok({ status: "superseded" }));
    expect(batch).toHaveBeenCalledTimes(1);
    // Direct selection still checks the new branch.
    expect(await checker.request("main", "selected").result).toEqual(ok({ status: "checked" }));
    expect(batch).toHaveBeenCalledTimes(2);
  });

  it("invalidates running and queued repository answers when an explicit Git operation intervenes", async () => {
    checker.stop();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const batch = vi.fn(async (ids: string[]) => {
      await gate;
      return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
    });
    checker = new RemoteTipChecker({ check: batch, isFocused: () => focused, repositoryFor: () => "repo" });
    const running = checker.request("main", "selected");
    await vi.advanceTimersByTimeAsync(0);
    const queued = checker.request("topic", "periodic");
    checker.invalidateRepository("repo");
    release();
    await settle();
    expect(await running.result).toEqual(ok({ status: "superseded" }));
    expect(await queued.result).toEqual(ok({ status: "superseded" }));
    const retry = checker.request("topic", "periodic");
    await settle();
    expect(await retry.result).toEqual(ok({ status: "checked" }));
    expect(batch).toHaveBeenCalledTimes(2);
  });

  it("refills ambient tokens gradually after draining the initial burst capacity", async () => {
    for (let i = 0; i < REMOTE_AMBIENT_BUCKET_CAPACITY + 2; i += 1) {
      checker.noteUserInteraction(`repo-${i}`);
    }
    checker.report(1, Array.from({ length: REMOTE_AMBIENT_BUCKET_CAPACITY + 2 }, (_, i) => `repo-${i}`));
    await settle();
    expect(check).toHaveBeenCalledTimes(REMOTE_AMBIENT_BUCKET_CAPACITY);

    // Before refill interval, ticking fires nothing.
    await vi.advanceTimersByTimeAsync(REMOTE_AMBIENT_BUCKET_REFILL_MS - 1_000);
    checker.tick();
    await settle();
    expect(check).toHaveBeenCalledTimes(REMOTE_AMBIENT_BUCKET_CAPACITY);

    // After 1 refill interval, exactly 1 more repo runs.
    await vi.advanceTimersByTimeAsync(1_000);
    checker.tick();
    await settle();
    expect(check).toHaveBeenCalledTimes(REMOTE_AMBIENT_BUCKET_CAPACITY + 1);
  });

  it("lockForRemoval aborts and drains in-flight checks and blocks new ones until released", async () => {
    let finishCheck!: () => void;
    const inFlightGate = new Promise<void>((resolve) => { finishCheck = resolve; });
    const batch = vi.fn(async (ids: string[]) => {
      if (batch.mock.calls.length === 1) await inFlightGate;
      return new Map(ids.map((id) => [id, ok({ status: "checked" as const })]));
    });
    const onLockForRemoval = vi.fn();
    checker = new RemoteTipChecker({
      check: batch,
      isFocused: () => focused,
      repositoryFor: () => "repo",
      onLockForRemoval
    });

    const running = checker.request("main", "selected");
    await vi.advanceTimersByTimeAsync(0);
    expect(batch).toHaveBeenCalledTimes(1);

    let lockAcquired = false;
    const lockPromise = checker.lockForRemoval("repo").then((release) => {
      lockAcquired = true;
      return release;
    });
    expect(onLockForRemoval).toHaveBeenCalledWith("repo");
    await Promise.resolve();
    expect(lockAcquired).toBe(false);

    const blocked = checker.request("topic", "selected");
    expect(await blocked.result).toEqual(ok({ status: "superseded" }));

    finishCheck();
    const release = await lockPromise;
    expect(lockAcquired).toBe(true);
    expect(await running.result).toEqual(ok({ status: "superseded" }));
    expect(batch).toHaveBeenCalledTimes(1);

    const stillBlocked = checker.request("topic", "selected");
    expect(await stillBlocked.result).toEqual(ok({ status: "superseded" }));
    release();

    const afterRelease = checker.request("topic", "selected");
    await settle();
    expect(await afterRelease.result).toEqual(ok({ status: "checked" }));
    expect(batch).toHaveBeenCalledTimes(2);
  });

  it("lockForRemoval rolls back its lock count if onLockForRemoval throws", async () => {
    const batch = vi.fn(async (ids: string[]) =>
      new Map(ids.map((id) => [id, ok({ status: "checked" as const })]))
    );
    let shouldThrow = true;
    checker = new RemoteTipChecker({
      check: batch,
      isFocused: () => focused,
      repositoryFor: () => "repo",
      onLockForRemoval: () => {
        if (shouldThrow) {
          shouldThrow = false;
          throw new Error("boom");
        }
      }
    });

    await expect(checker.lockForRemoval("repo")).rejects.toThrow("boom");

    const afterError = checker.request("main", "selected");
    await settle();
    expect(await afterError.result).toEqual(ok({ status: "checked" }));
    expect(batch).toHaveBeenCalledTimes(1);
  });
});
