import fc from "fast-check";
import { err, ok, type BulkSyncMode, type BulkSyncProgress } from "@pwrgit/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bulkSyncRepositories, watchedGit, type BulkSyncRepoInput } from "./bulk-sync";
import type { GitExec, GitExecOptions, GitProcessEvent } from "./dugite";
import { PULL_OPERATION_TIMEOUT_MS, PULL_STALL_TIMEOUT_MS } from "./pull-watchdog";
import { logMain } from "../logs";

vi.mock("../logs", () => ({ logMain: vi.fn() }));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function repository(index: number): BulkSyncRepoInput {
  return { id: `${index}`, name: `repo-${index}`, path: `/repos/${index}`, worktrees: [] };
}

/** A live Git child that settles only when its cancellation signal reaches it. */
function wedged(options: GitExecOptions | undefined): ReturnType<GitExec> {
  return new Promise((resolve) => {
    const abort = (): void => resolve(err({ kind: "git", code: "aborted", message: "stopped" }));
    if (options?.signal?.aborted) abort();
    else options?.signal?.addEventListener("abort", abort, { once: true });
  });
}

async function assertBatchTerminates(stalls: boolean[], concurrency: number, mode: BulkSyncMode): Promise<void> {
  const controller = new AbortController();
  const fetches: Array<{ cwd: string; remote: string; args: string[]; options?: GitExecOptions }> = [];
  const git: GitExec = async (args, cwd, options) => {
    if (args.includes("--show-ref-format")) return ok({ stdout: "", stderr: "", exitCode: 128 });
    if (args[0] === "remote") return ok({ stdout: "origin\nbackup\n", stderr: "", exitCode: 0 });
    if (args[0] === "config") return ok({ stdout: "", stderr: "", exitCode: 1 });
    if (args[0] !== "fetch") throw new Error(`Unexpected command: ${args[0]}`);
    const remote = args.at(-1)!;
    fetches.push({ cwd, remote, args, ...(options === undefined ? {} : { options }) });
    const index = Number(cwd.split("/").at(-1));
    if (stalls[index] && remote === "origin") return wedged(options);
    return ok({ stdout: "", stderr: "", exitCode: 0 });
  };
  let settled = false;
  const operation = bulkSyncRepositories(git, stalls.map((_, i) => repository(i)), {
    operationId: "stalled-batch", mode, concurrency, signal: controller.signal
  }).then((summary) => { settled = true; return summary; });
  try {
    // Even with one worker, every silent remote must fail and release its slot.
    await vi.advanceTimersByTimeAsync(PULL_STALL_TIMEOUT_MS * stalls.length + 1);
    expect(settled, "a silent remote must not keep the batch in flight indefinitely").toBe(true);
    const summary = await operation;
    expect(summary.cancelled).toBe(false);
    // Fetch counts fetched remotes as success; Try pull with no checkouts has
    // nothing to update, so it is skipped unless a remote failed.
    expect(summary.results.map((repo) => repo.outcome)).toEqual(stalls.map((stall) =>
      mode === "fetch" ? (stall ? "partial" : "success") : (stall ? "failed" : "skipped")
    ));
    for (const [index, repo] of summary.results.entries()) {
      expect(repo.remotes[0]).toMatchObject(stalls[index]
        ? { remote: "origin", outcome: "failed", reason: "fetch_failed", message: expect.stringContaining("no output") }
        : { remote: "origin", outcome: "fetched" });
      expect(repo.remotes[1]).toEqual({ remote: "backup", outcome: "fetched" });
    }
    expect(fetches).toHaveLength(stalls.length * 2);
    expect(fetches.every((fetch) => fetch.args.includes("--progress"))).toBe(true);
    expect(fetches.every((fetch) => fetch.options?.killSignal === "SIGKILL")).toBe(true);
  } finally {
    controller.abort();
    await operation;
  }
  expect(vi.getTimerCount()).toBe(0);
}

describe("bulk sync termination property", () => {
  // Rule: every silent Git command has a deadline, regardless of worker count,
  // mode or how many other repositories finish. Timeout is failure, not cancel;
  // subsequent remotes and repositories still get a turn.
  it("finishes any batch containing silent remotes and continues unrelated work", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }).filter((stalls) => stalls.some(Boolean)),
      fc.integer({ min: 1, max: 3 }),
      fc.constantFrom<BulkSyncMode>("fetch", "soft-pull"),
      assertBatchTerminates
    ));
  });

  it("retires the last two stuck SSH fetches after other repositories finish", async () => {
    await assertBatchTerminates([false, true, true], 3, "soft-pull");
  });

  it("releases a single worker for the next repository when its first remote hangs", async () => {
    await assertBatchTerminates([true, false], 1, "fetch");
  });

  it("bounds a continuously noisy fetch too", async () => {
    const controller = new AbortController();
    let tick: ReturnType<typeof setInterval> | undefined;
    let settled = false;
    const git: GitExec = async (args, _cwd, options) => {
      if (args.includes("--show-ref-format")) return ok({ stdout: "", stderr: "", exitCode: 128 });
      if (args[0] === "remote") return ok({ stdout: "origin\n", stderr: "", exitCode: 0 });
      if (args[0] === "config") return ok({ stdout: "", stderr: "", exitCode: 1 });
      tick = setInterval(() => options?.onActivity?.(), PULL_STALL_TIMEOUT_MS / 2);
      return wedged(options);
    };
    const operation = bulkSyncRepositories(git, [repository(0)], {
      operationId: "noisy-fetch", mode: "fetch", signal: controller.signal
    }).then((summary) => { settled = true; return summary; });
    try {
      await vi.advanceTimersByTimeAsync(PULL_OPERATION_TIMEOUT_MS + 1);
      expect(settled).toBe(true);
      const summary = await operation;
      expect(summary.results[0]?.remotes[0]).toMatchObject({
        outcome: "failed", reason: "fetch_failed", message: expect.stringContaining("operation limit")
      });
    } finally {
      clearInterval(tick);
      controller.abort();
      await operation;
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not let output from a healthy concurrent fetch extend a silent fetch's deadline", async () => {
    const controller = new AbortController();
    const progress: BulkSyncProgress[] = [];
    let tick: ReturnType<typeof setInterval> | undefined;
    let finishHealthy!: () => void;
    const git: GitExec = async (args, cwd, options) => {
      if (args.includes("--show-ref-format")) return ok({ stdout: "", stderr: "", exitCode: 128 });
      if (args[0] === "remote") return ok({ stdout: "origin\n", stderr: "", exitCode: 0 });
      if (args[0] === "config") return ok({ stdout: "", stderr: "", exitCode: 1 });
      if (cwd === "/repos/1") return wedged(options);
      tick = setInterval(() => options?.onActivity?.(), PULL_STALL_TIMEOUT_MS / 3);
      await new Promise<void>((resolve) => { finishHealthy = resolve; });
      return ok({ stdout: "", stderr: "", exitCode: 0 });
    };
    const operation = bulkSyncRepositories(git, [repository(0), repository(1)], {
      operationId: "independent-clocks", mode: "fetch", signal: controller.signal,
      onProgress: (event) => progress.push(event)
    });
    try {
      await vi.advanceTimersByTimeAsync(PULL_STALL_TIMEOUT_MS + 1);
      expect(progress.filter((event) => event.phase === "repo_completed").map((event) => event.repoId)).toEqual(["1"]);
      finishHealthy();
      const summary = await operation;
      expect(summary.cancelled).toBe(false);
      expect(summary.results.map((repo) => repo.outcome)).toEqual(["success", "failed"]);
    } finally {
      clearInterval(tick);
      controller.abort();
      finishHealthy();
      await operation;
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds silent local probes as well as network transfers", async () => {
    await fc.assert(fc.asyncProperty(fc.constantFrom("remote", "config"), async (stalledCommand) => {
      let release: (() => void) | undefined;
      let settled = false;
      const git: GitExec = async (args, _cwd, options) => {
        if (args[0] === stalledCommand) {
          const result = wedged(options);
          // Test cleanup must also work against implementations that omitted
          // the signal on read-only probes.
          return Promise.race([result, new Promise<Awaited<ReturnType<GitExec>>>((resolve) => {
            release = () => resolve(err({ kind: "git", code: "aborted", message: "cleanup" }));
          })]);
        }
        return ok({ stdout: "origin\n", stderr: "", exitCode: 0 });
      };
      const operation = bulkSyncRepositories(git, [repository(0)], {
        operationId: "local-probe", mode: "fetch"
      }).then((summary) => { settled = true; return summary; });
      try {
        await vi.advanceTimersByTimeAsync(PULL_STALL_TIMEOUT_MS + 1);
        expect(settled).toBe(true);
        expect((await operation).counts.repos.failed).toBe(1);
      } finally {
        release?.();
        await operation;
      }
      expect(vi.getTimerCount()).toBe(0);
    }));
  });

  it("records whether Git exited or stayed alive, with credential-safe stderr evidence", async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.stringMatching(/^[a-z]{8,15}$/), fc.nat(), fc.boolean(), async (exited, secret, split, complete) => {
      vi.mocked(logMain).mockClear();
      const controller = new AbortController();
      const git: GitExec = async (args, _cwd, options) => {
        if (args.includes("--show-ref-format")) return ok({ stdout: "", stderr: "", exitCode: 128 });
        if (args[0] === "remote") return ok({ stdout: "origin\n", stderr: "", exitCode: 0 });
        if (args[0] === "config") return ok({ stdout: "", stderr: "", exitCode: 1 });
        options?.onProcess?.({ event: "spawn", pid: 123, exitCode: null, signalCode: null });
        const output = `dropped old line\noutput 1\noutput 2\noutput 3\nremote: https://operator:${secret}${complete ? "@example.test/repo.git\n" : ""}`;
        const boundary = split % output.length;
        options?.onStderr?.(output.slice(0, boundary));
        options?.onStderr?.(output.slice(boundary));
        if (exited) options?.onProcess?.({ event: "exit", pid: 123, exitCode: 0, signalCode: null });
        return wedged(options);
      };
      const operation = bulkSyncRepositories(git, [repository(0)], {
        operationId: "diagnostics", mode: "fetch", signal: controller.signal
      });
      try {
        await vi.advanceTimersByTimeAsync(PULL_STALL_TIMEOUT_MS + 1);
        const calls = vi.mocked(logMain).mock.calls;
        const warning = calls.find(([level, scope]) => level === "warn" && scope === "remote")?.[2];
        const timeout = calls.find(([level, scope]) => level === "error" && scope === "remote")?.[2];
        expect(warning).toContain("bulk sync still waiting: git fetch");
        expect(timeout).toContain("direct Git termination requested");
        for (const evidence of [warning, timeout]) {
          expect(evidence).toContain(`pid=123 event=${exited ? "exit" : "spawn"} exit=${exited ? "0" : "none"}`);
          expect(evidence).toContain(complete
            ? "stderr tail: output 2 | output 3 | remote: https://[redacted]@example.test/repo.git"
            : "stderr tail: output 1 | output 2 | output 3;");
          if (!complete) expect(evidence).toContain("unfinished stderr withheld");
          expect(evidence).not.toContain(secret);
          expect(evidence).not.toContain("dropped old line");
        }
      } finally {
        controller.abort();
        await operation;
      }
      expect(vi.getTimerCount()).toBe(0);
    }));
  });
});

describe("bulk sync lifecycle logging property", () => {
  // Routine process events stay available to the watchdog and callers.
  // execGit owns logging for ordinary nonzero exits.
  async function assertQuietCompletion(pid: number, chunks: string[], exitCode: number): Promise<void> {
    vi.mocked(logMain).mockClear();
    const spawn: GitProcessEvent = { event: "spawn", pid, exitCode: null, signalCode: null };
    const exit: GitProcessEvent = { event: "exit", pid, exitCode, signalCode: null };
    const close: GitProcessEvent = { ...exit, event: "close" };
    const output = ok({ stdout: "", stderr: chunks.join(""), exitCode });
    const git = watchedGit(async (_args, _cwd, options) => {
      options?.onProcess?.(spawn);
      for (const chunk of chunks) {
        options?.onActivity?.();
        options?.onStderr?.(chunk);
      }
      options?.onProcess?.(exit);
      options?.onProcess?.(close);
      return output;
    }, undefined);
    const onProcess = vi.fn();
    const onActivity = vi.fn();
    const onStderr = vi.fn();
    expect(await git(["config", "--list"], "/repos/example", { onProcess, onActivity, onStderr })).toBe(output);
    expect(onProcess.mock.calls).toEqual([[spawn], [exit], [close]]);
    expect(onActivity).toHaveBeenCalledTimes(chunks.length);
    expect(onStderr.mock.calls).toEqual(chunks.map((chunk) => [chunk]));
    expect(logMain).not.toHaveBeenCalled();
  }

  it("keeps a successful config probe quiet", async () => {
    await assertQuietCompletion(1, [], 0);
  });

  it("forwards ordinary process events and output without lifecycle logs", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1 }), fc.array(fc.string()), fc.constantFrom(0, 1, 128), assertQuietCompletion
    ));
  });

  it.each(["abort", "signal"] as const)("keeps Git stderr out of diagnostics for an abnormal %s", async (outcome) => {
    vi.mocked(logMain).mockClear();
    const controller = new AbortController();
    const failure = err({ kind: "git" as const, code: outcome === "abort" ? "aborted" : "spawn_failed", message: "Git stopped." });
    const onProcess = vi.fn();
    let reportProcess: GitExecOptions["onProcess"];
    const close: GitProcessEvent = { event: "close", pid: 123, exitCode: null, signalCode: "SIGTERM" };
    const git = watchedGit(async (_args, _cwd, options) => {
      reportProcess = options?.onProcess;
      options?.onProcess?.({ event: "spawn", pid: 123, exitCode: null, signalCode: null });
      options?.onStderr?.("12:34:56.123456 http.c:0000 => Send header: X-Api-Key: fixture-secret\n");
      if (outcome === "abort") {
        controller.abort();
        expect(options?.signal?.aborted).toBe(true);
      } else {
        options?.onProcess?.({ event: "exit", pid: 123, exitCode: null, signalCode: "SIGTERM" });
        options?.onProcess?.(close);
      }
      return failure;
    }, undefined);
    expect(await git(["fetch", "origin"], "/repos/example", { signal: controller.signal, onProcess })).toBe(failure);
    const interruption = outcome === "abort"
      ? "bulk sync aborted: git fetch origin (/repos/example); pid=123 event=spawn exit=none signal=none"
      : "bulk sync Git stopped by signal: git fetch origin (/repos/example); pid=123 event=close exit=none signal=SIGTERM";
    expect(logMain).toHaveBeenCalledExactlyOnceWith(outcome === "abort" ? "debug" : "warn", "remote", interruption);
    if (outcome === "abort") {
      // Cancellation can settle before the child closes its streams.
      reportProcess?.({ ...close, event: "exit", signalCode: "SIGKILL" });
      reportProcess?.({ ...close, signalCode: "SIGKILL" });
      expect(onProcess.mock.calls.map(([event]) => event.event)).toEqual(["spawn", "exit", "close"]);
      expect(logMain).toHaveBeenCalledTimes(2);
      expect(logMain).toHaveBeenLastCalledWith("debug", "remote",
        "bulk sync Git closed after interruption: git fetch origin (/repos/example); pid=123 event=close exit=none signal=SIGKILL");
    }
  });

  // A child's exit can precede the watchdog deadline. Closure follows exit,
  // and GitExec's result can arrive before or after either event.
  const timeoutTraces = [
    ["exit", "timeout", "settle", "close"],
    ["timeout", "settle", "exit", "close"],
    ["timeout", "exit", "settle", "close"],
    ["exit", "timeout", "close", "settle"],
    ["timeout", "exit", "close", "settle"]
  ] as const;

  it.each(timeoutTraces.map((trace) => ({ order: trace.join(", "), trace })))("records timeout closure for $order", async ({ trace }) => {
    vi.mocked(logMain).mockClear();
    const onProcess = vi.fn();
    const settled = vi.fn();
    let child!: GitExecOptions;
    let complete!: () => void;
    const failure = err({ kind: "git" as const, code: "aborted", message: "Git stopped." });
    const git = watchedGit((_args, _cwd, options) => new Promise((resolve) => {
      child = options!;
      child.onProcess?.({ event: "spawn", pid: 123, exitCode: null, signalCode: null });
      complete = () => resolve(failure);
    }), undefined);
    const operation = git(["fetch", "origin"], "/repos/example", { onProcess }).then(settled);
    const exit: GitProcessEvent = trace[0] === "exit"
      ? { event: "exit", pid: 123, exitCode: 0, signalCode: null }
      : { event: "exit", pid: 123, exitCode: null, signalCode: "SIGKILL" };
    const close: GitProcessEvent = { ...exit, event: "close" };
    for (const [index, step] of trace.entries()) {
      if (step === "timeout") {
        await vi.advanceTimersByTimeAsync(PULL_STALL_TIMEOUT_MS + 1);
        expect(child.signal?.aborted).toBe(true);
      } else if (step === "settle") {
        complete();
        await vi.advanceTimersByTimeAsync(0);
        expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          ok: false, error: expect.objectContaining({ code: "pull_stalled" })
        }));
      } else {
        child.onProcess?.(step === "exit" ? exit : close);
      }
      const closeLogs = vi.mocked(logMain).mock.calls.filter(([, , message]) =>
        typeof message === "string" && message.includes("event=close")
      );
      expect(closeLogs).toEqual(index < trace.indexOf("close") ? [] : [[
        "debug", "remote", expect.stringContaining(`pid=123 event=close exit=${close.exitCode ?? "none"} signal=${close.signalCode ?? "none"}`)
      ]]);
    }
    await operation;
    expect(onProcess.mock.calls.map(([event]) => event.event)).toEqual(["spawn", "exit", "close"]);
  });
});

describe("bulk sync start order property", () => {
  // Rule: a pull starts every repository already known to have a pending
  // fast-forward before any other repository, whatever the worker count; each
  // group keeps its input order, and results stay in input order. A fetch has
  // no known work to favour and starts in input order.
  it("starts known pulls first and reports in input order", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
      fc.integer({ min: 1, max: 3 }),
      fc.constantFrom<BulkSyncMode>("fetch", "soft-pull"),
      async (pending, concurrency, mode) => {
        const repos = pending.map((flag, index) => ({
          ...repository(index),
          ...(flag ? { pullPending: true } : {})
        }));
        const started: string[] = [];
        const git: GitExec = async (args) => {
          if (args[0] === "remote") return ok({ stdout: "origin\n", stderr: "", exitCode: 0 });
          if (args[0] === "config") return ok({ stdout: "", stderr: "", exitCode: 1 });
          return ok({ stdout: "", stderr: "", exitCode: 0 });
        };
        const summary = await bulkSyncRepositories(git, repos, {
          operationId: "start-order", mode, concurrency,
          onProgress: (event) => {
            if (event.phase === "repo_started") started.push(event.repoId!);
          }
        });
        const ids = repos.map((repo) => repo.id);
        // Oracle: a stable partition of the input, computed independently.
        const expected = mode === "fetch"
          ? ids
          : [...ids.filter((_, i) => pending[i]), ...ids.filter((_, i) => !pending[i])];
        expect(started).toEqual(expected);
        expect(summary.results.map((result) => result.repoId)).toEqual(ids);
      }
    ));
  });
});

const sshFailures = [
  ["riser: invalid SSH identification", "Riser rejected"],
  ["Host key verification failed.", "host key verification failed"],
  ["ssh: Could not resolve hostname example.invalid", "could not resolve"],
  ["kex_exchange_identification: Connection closed", "SSH identification failed"],
  ["remote: riser: invalid SSH identification", "Git could not fetch"]
] as const;

async function checkSshFailures(
  mode: BulkSyncMode,
  count: number,
  failures: readonly (typeof sshFailures[number])[]
) {
  vi.mocked(logMain).mockClear();
  const names = failures.map((_, i) => ["origin", "upstream"][i] ?? `mirror${i}`);
  const fetches: string[] = [];
  const git: GitExec = async (args, cwd) => {
    if (args.includes("--show-ref-format")) return ok({ stdout: "", stderr: "", exitCode: 128 });
    if (args[0] === "remote") return ok({ stdout: names.join("\n") + "\n", stderr: "", exitCode: 0 });
    if (args[0] === "config") return ok({ stdout: "", stderr: "", exitCode: 1 });
    if (args[0] !== "fetch") throw new Error(`Unexpected command: ${args[0]}`);
    const remote = args.at(-1)!;
    fetches.push(`${cwd}/${remote}`);
    const [stderr] = failures[names.indexOf(remote)]!;
    return ok({ stdout: "", stderr: `${stderr}\nfatal: private-detail`, exitCode: 128 });
  };
  const repos = Array.from({ length: count }, (_, i) => repository(i));
  const summary = await bulkSyncRepositories(git, repos, { operationId: "ssh", mode });
  expect(fetches.sort()).toEqual(repos.flatMap(repo => names.map(name => `${repo.path}/${name}`)).sort());
  const warnings = vi.mocked(logMain).mock.calls.filter(([level]) => level === "warn");
  expect(warnings).toHaveLength(count * failures.length);
  for (const result of summary.results) {
    expect(result.remotes.map(r => r.remote)).toEqual(names);
    for (const [index, remote] of result.remotes.entries()) {
      const [, diagnosis] = failures[index]!;
      expect(remote).toMatchObject({ reason: "fetch_failed", message: expect.stringContaining(diagnosis) });
      expect(remote.message).not.toContain("private-detail");
      expect(warnings).toContainEqual(["warn", "remote",
        expect.stringContaining(`${remote.remote} (${result.path}), exit 128: ${remote.message}`)]);
    }
  }
  expect(JSON.stringify(warnings)).not.toContain("private-detail");
}

it("reports SSH identification failures once per fork and upstream without retrying", async () => {
  await checkSshFailures("soft-pull", 1, [sshFailures[0], sshFailures[0]]);
});

it("does not attribute remote output to the local SSH client", async () => {
  await checkSshFailures("fetch", 1, [sshFailures[0], sshFailures[4]]);
});

it("bounds SSH diagnostics by repository and remote count", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom("fetch" as const, "soft-pull" as const),
    fc.integer({ min: 1, max: 4 }),
    fc.array(fc.constantFrom(...sshFailures), { minLength: 1, maxLength: 8 }),
    checkSshFailures
  ), { seed: 1214, numRuns: 20 });
});
