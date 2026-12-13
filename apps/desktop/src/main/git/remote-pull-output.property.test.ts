import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { err, type PwrGitError, type RemoteActivity } from "@pwrgit/shared";
import { CommandBus } from "../command-bus";
import { emitEvent } from "../ipc";
import { logMain } from "../logs";
import type { DB } from "../persistence/db";
import {
  execGit,
  MAX_GIT_OUTPUT_DETAIL_CHARS,
  MAX_GIT_OUTPUT_DETAIL_LINES,
  sanitizeGitOutput
} from "./dugite";
import { fetchRemote, pullFastForward, pushRemote } from "./git-service";
import { registerRemoteHandlers } from "./remote-handlers";
import {
  REMOTE_ACTIVITY_EMIT_INTERVAL_MS,
  REMOTE_ACTIVITY_TAIL_LINES,
  RemoteActivityRegistry
} from "./remote-activity";
import { PULL_OPERATION_TIMEOUT_MS, PULL_STALL_TIMEOUT_MS } from "./pull-watchdog";
import type { WorktreeRefresher } from "./worktree-handlers";
import { WorktreeOperationQueue } from "./worktree-operation-queue";

vi.mock("./fork-tracking", () => ({
  inspectForkTracking: vi.fn(),
  repairForkTracking: vi.fn()
}));
vi.mock("./branch-tracking", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./branch-tracking")>()),
  retrackBranch: vi.fn()
}));
vi.mock("./git-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./git-service")>();
  return {
    ...actual,
    fetchRemote: vi.fn(),
    pullFastForward: vi.fn(),
    pushRemote: vi.fn()
  };
});
vi.mock("./dugite", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./dugite")>();
  return { ...actual, execGit: vi.fn(actual.execGit) };
});
vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));
vi.mock("../logs", () => ({ logMain: vi.fn() }));
vi.mock("./auto-remote-check", () => ({
  checkRemoteTips: vi.fn(async () => new Map()),
  ensureForkParentRemote: vi.fn()
}));
vi.mock("./ssh-remote-recovery", () => ({
  applySshRemoteRecovery: vi.fn(),
  inspectSshPushRecovery: vi.fn(),
  inspectSshRemoteRecovery: vi.fn(),
  inspectSshRemotesRecovery: vi.fn(),
  testSshRemoteRecovery: vi.fn()
}));

const db = {
  prepare: vi.fn(() => ({
    get: vi.fn(() => ({
      path: "/repos/PwrGit",
      repoId: "repo-1",
      name: "PwrGit",
      profileId: "profile-1",
      branch: "main",
      missing: 0
    }))
  }))
} as unknown as DB;

const refresher: WorktreeRefresher = {
  refreshWorktree: vi.fn(async () => undefined),
  refreshRepoWorktrees: vi.fn()
};

function emittedActivityLists(): RemoteActivity[][] {
  const lists: RemoteActivity[][] = [];
  for (const [channel, payload] of vi.mocked(emitEvent).mock.calls) {
    if (channel !== "remote:activity") continue;
    lists.push((payload as { activities: RemoteActivity[] }).activities);
  }
  return lists;
}

const diagnosticLineArb = fc
  .stringMatching(/^[A-Za-z0-9._:/() -]{4,48}$/)
  .map((line) => line.replace(/\s+/g, " ").trim())
  .filter(
    (line) =>
      line.length >= 4 &&
      !line.includes("SECRET_") &&
      !/^(?:Receiving|Resolving|Writing|Counting|Compressing) objects:/i.test(
        line
      )
  );

// Distinct prefix guarantees a generated secret never collides with an
// unrelated generated diagnostic line.
const secretArb = fc
  .stringMatching(/^[A-Za-z0-9]{10,16}$/)
  .map((raw) => `SECRET_${raw}`);

describe("remote pull Git output preservation (property)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("preserves sanitized multi-line Git stderr in error.detail and redacts credentials (including @ in passwords and GitLab/GitHub tokens)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "exit_128",
          "merge_failed",
          "stash_reapply_failed",
          "pull_rollback_failed"
        ),
        fc.constantFrom("fetch", "prepare", "fast_forward", "reapply" as const),
        fc.boolean(),
        fc.array(diagnosticLineArb, { minLength: 1, maxLength: 5 }),
        secretArb,
        secretArb,
        secretArb,
        secretArb,
        async (
          code,
          phase,
          isAuth,
          lines,
          atPass,
          tokenSecret,
          gitlabToken,
          bearerSecret
        ) => {
          vi.clearAllMocks();
          const authPrefix = isAuth
            ? [
                "git@github.com: Permission denied (publickey).",
                `fatal: Authentication failed for 'https://alice@corp.com:p@${atPass}@example.com/org/repo.git?private_token=${tokenSecret}'`,
                `remote: token glpat-${gitlabToken} rejected`,
                `Authorization: Bearer ${bearerSecret}`
              ]
            : [
                `fatal: (https://alice:p@${atPass}@example.com/org/repo.git?token=${tokenSecret})`,
                `remote: glpat-${gitlabToken}`,
                `Authorization: Bearer ${bearerSecret}`
              ];
          const rawMessage = [
            ...authPrefix,
            ...lines.map((line, index) =>
              index === 0
                ? `Receiving objects: 50% (1/2)\r\u001b[31m${line}\u001b[K\u001b[0m`
                : line
            )
          ].join("\n");

          vi.mocked(pullFastForward).mockImplementationOnce(
            async (_git, _path, onProgress) => {
              onProgress?.(phase);
              return err({ kind: "git", code, message: rawMessage });
            }
          );

          const bus = new CommandBus();
          registerRemoteHandlers(
            bus,
            db,
            refresher,
            new WorktreeOperationQueue()
          );

          const result = await bus.dispatch("remote:pull", {
            worktreeId: "worktree-1"
          });

          expect(result.ok).toBe(false);
          if (result.ok) return;

          // Promise: when Git produced stderr, safePullError keeps sanitized Git
          // output in `detail` and never leaves the card to repeat PwrGit's summary.
          expect(typeof result.error.detail).toBe("string");
          expect(result.error.detail).not.toBe("");
          expect(result.error.detail).not.toBe(result.error.message);

          const detailLines = (result.error.detail ?? "").split("\n");
          for (const line of lines) {
            expect(detailLines).toContain(line);
          }

          // Credentials must never leak into message, detail, or logs.
          const loggedText = vi
            .mocked(logMain)
            .mock.calls.map((call) => String(call[2] ?? ""))
            .join("\n");
          for (const secret of [atPass, tokenSecret, gitlabToken, bearerSecret]) {
            expect(result.error.message).not.toContain(secret);
            expect(result.error.detail).not.toContain(secret);
            expect(loggedText).not.toContain(secret);
          }
          expect(result.error.detail).toContain("https://[redacted]@example.com/org/repo.git");
          expect(result.error.detail).toContain("[redacted credential]");
          expect(result.error.detail).toContain("Authorization: [redacted]");
          expect(result.error.detail).not.toContain("\u001b[");
        }
      ),
      { numRuns: 60 }
    );
  });

  it("redacts credentials and collapses CR progress on remote:fetch and remote:push errors too", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("fetch", "push" as const),
        secretArb,
        secretArb,
        diagnosticLineArb,
        async (op, passSecret, ghToken, line) => {
          vi.clearAllMocks();
          const rawStderr = `Receiving objects: 20% (1/5)\rfatal: https://u:p@${passSecret}@host/r.git ghp_${ghToken}\n${line}`;
          if (op === "fetch") {
            vi.mocked(fetchRemote).mockResolvedValueOnce(
              err({ kind: "git", code: "exit_128", message: rawStderr })
            );
          } else {
            vi.mocked(pushRemote).mockResolvedValueOnce(
              err({
                kind: "remote",
                code: "push_failed",
                message: line,
                detail: rawStderr
              })
            );
          }

          const bus = new CommandBus();
          registerRemoteHandlers(
            bus,
            db,
            refresher,
            new WorktreeOperationQueue()
          );
          const result =
            op === "fetch"
              ? await bus.dispatch("remote:fetch", { worktreeId: "worktree-1" })
              : await bus.dispatch("remote:push", { worktreeId: "worktree-1" });

          expect(result.ok).toBe(false);
          if (result.ok) return;
          const surface = `${result.error.message}\n${result.error.detail ?? ""}`;
          expect(surface).not.toContain(passSecret);
          expect(surface).not.toContain(ghToken);
          expect(surface).not.toContain("Receiving objects: 20%");
          expect(surface).toContain(line);
        }
      ),
      { numRuns: 40 }
    );
  });

  it("never echoes PwrGit prose as Git output for app-authored pull failures, while preserving prior stderr when present", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(
          "pull_stalled",
          "pull_timed_out",
          "no_upstream",
          "fork_sync_stale",
          "detached_head",
          "remote_missing",
          "handler_throw" as const
        ),
        fc.array(diagnosticLineArb, { minLength: 0, maxLength: 3 }),
        fc.boolean(),
        async (mode, priorStderrLines, unterminatedLast) => {
          vi.clearAllMocks();
          vi.useFakeTimers();
          vi.setSystemTime(0);

          const emitPriorStderr = async (
            git: Parameters<typeof pullFastForward>[0],
            cwd: string
          ) => {
            if (priorStderrLines.length === 0) return;
            const raw = `${priorStderrLines.join("\n")}${unterminatedLast ? "" : "\n"}`;
            vi.mocked(execGit).mockImplementationOnce(
              async (_args, _cwd, options) => {
                options?.onStderr?.(raw);
                return { ok: true, value: { stdout: "", stderr: raw, exitCode: 0 } };
              }
            );
            await git(["fetch", "--progress"], cwd);
          };

          if (mode === "pull_stalled" || mode === "pull_timed_out") {
            vi.mocked(pullFastForward).mockImplementationOnce(
              (git, cwd, onProgress, control) =>
                new Promise((resolve) => {
                  onProgress?.("fetch");
                  void emitPriorStderr(git, cwd);
                  control?.signal?.addEventListener(
                    "abort",
                    () => resolve(err(control.signal?.reason as PwrGitError)),
                    { once: true }
                  );
                })
            );
          } else if (mode === "handler_throw") {
            vi.mocked(pullFastForward).mockImplementationOnce(
              async (git, cwd, onProgress) => {
                onProgress?.("fetch");
                await emitPriorStderr(git, cwd);
                throw new Error("unexpected handler crash");
              }
            );
          } else {
            vi.mocked(pullFastForward).mockImplementationOnce(
              async (git, cwd, onProgress) => {
                onProgress?.("fetch");
                await emitPriorStderr(git, cwd);
                return err({
                  kind: "remote",
                  code: mode,
                  message: `PwrGit app-authored message for ${mode}.`
                });
              }
            );
          }

          const bus = new CommandBus();
          registerRemoteHandlers(
            bus,
            db,
            refresher,
            new WorktreeOperationQueue()
          );

          const pull = bus.dispatch("remote:pull", {
            worktreeId: "worktree-1"
          });
          if (mode === "pull_stalled") {
            await vi.advanceTimersByTimeAsync(PULL_STALL_TIMEOUT_MS);
          } else if (mode === "pull_timed_out") {
            // Keep activity ticking past stall deadlines until operation timeout fires.
            const step = 60_000;
            for (let t = step; t <= PULL_OPERATION_TIMEOUT_MS; t += step) {
              await vi.advanceTimersByTimeAsync(step);
            }
          }
          const result = await pull;

          expect(result.ok).toBe(false);
          if (result.ok) return;

          if (priorStderrLines.length > 0) {
            expect(result.error.detail).toBe(priorStderrLines.join("\n"));
          } else {
            // Explicit empty string means "Git produced no output", so the renderer
            // never falls back to echoing PwrGit's own `message` as Git output.
            expect(result.error.detail).toBe("");
          }
          expect(result.error.detail).not.toContain("PwrGit app-authored message");
        }
      ),
      { numRuns: 40 }
    );
  });

  it("flushes buffered Git stderr before removing a fast-finishing activity even alongside concurrent activities", () => {
    fc.assert(
      fc.property(
        fc.array(diagnosticLineArb, { minLength: 1, maxLength: 12 }),
        fc.boolean(),
        fc.integer({ min: 0, max: REMOTE_ACTIVITY_EMIT_INTERVAL_MS - 1 }),
        fc.boolean(),
        (lines, trailingNewline, finishDelayMs, hasSibling) => {
          vi.useFakeTimers();
          vi.setSystemTime(0);
          const emitted: RemoteActivity[][] = [];
          const activities = new RemoteActivityRegistry({
            emit: (list) => emitted.push(list),
            emitIntervalMs: REMOTE_ACTIVITY_EMIT_INTERVAL_MS
          });
          const sibling = hasSibling
            ? activities.begin({
                kind: "fetch",
                profileId: "profile-1",
                repoId: "repo-2",
                repoName: "Other",
                worktreeId: "worktree-2",
                branch: "main"
              })
            : null;
          sibling?.onStderr("sibling line\n");

          const handle = activities.begin({
            kind: "pull",
            profileId: "profile-1",
            repoId: "repo-1",
            repoName: "PwrGit",
            worktreeId: "worktree-1",
            branch: "main"
          });
          handle.setPhase("fetch");

          const chunk = `${lines.join("\n")}${trailingNewline ? "\n" : ""}`;
          handle.onStderr(chunk);
          if (finishDelayMs > 0) {
            vi.advanceTimersByTime(finishDelayMs);
          }
          handle.finish();

          const lastWithOperation = [...emitted]
            .reverse()
            .find((list) => list.some((item) => item.id === handle.id));
          expect(lastWithOperation).toBeDefined();
          const record = lastWithOperation?.find((item) => item.id === handle.id);
          expect(record?.tail).toEqual(lines.slice(-REMOTE_ACTIVITY_TAIL_LINES));

          const afterFinish = emitted.at(-1) ?? [];
          expect(afterFinish.some((item) => item.id === handle.id)).toBe(false);
          if (sibling !== null) {
            expect(afterFinish.some((item) => item.id === sibling.id)).toBe(true);
            sibling.finish();
          }
          vi.useRealTimers();
        }
      ),
      { numRuns: 80 }
    );
  });

  it("pinned: fast SSH identity failure during pull preserves the real SSH error in detail, live tail, and failing command", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const sshLines = [
      "no such identity: /Users/huntharo/.ssh/id_ed25519_github_20260302: No such file or directory",
      "git@github.com: Permission denied (publickey).",
      "fatal: Could not read from remote repository.",
      "Please make sure you have the correct access rights",
      "and the repository exists."
    ];
    vi.mocked(pullFastForward).mockImplementationOnce(
      async (git, cwd, onProgress) => {
        onProgress?.("fetch");
        vi.mocked(execGit).mockImplementationOnce(async (_args, _cwd, options) => {
          options?.onStderr?.(`${sshLines.join("\n")}\n`);
          return {
            ok: true,
            value: {
              stdout: "",
              stderr: `${sshLines.join("\n")}\n`,
              exitCode: 128
            }
          };
        });
        await git(["fetch", "--prune", "--progress"], cwd);
        return err({
          kind: "git",
          code: "exit_128",
          message: sshLines.join("\n")
        });
      }
    );

    const bus = new CommandBus();
    registerRemoteHandlers(bus, db, refresher, new WorktreeOperationQueue());

    const result = await bus.dispatch("remote:pull", {
      worktreeId: "worktree-1"
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("authentication_required");
      expect(result.error.message).toContain(
        "Pull needs authentication during fetching"
      );
      expect(result.error.detail).toBe(sshLines.join("\n"));
    }

    const lists = emittedActivityLists();
    expect(lists.at(-1)).toEqual([]);
    const lastWithPull = [...lists]
      .reverse()
      .find((list) => list.some((item) => item.kind === "pull"));
    expect(lastWithPull?.[0]?.tail).toEqual(sshLines);
    expect(lastWithPull?.[0]?.command).toBe("git fetch --prune --progress");
  });

  it("scaling probe: sanitizeGitOutput and RemoteActivityRegistry stay bounded on huge progress bursts and newline-free chunks", () => {
    // 1. Backwards scan on n=2,000, 2n=4,000, 4n=8,000 lines of CR-heavy progress stderr.
    for (const lines of [2_000, 4_000, 8_000]) {
      const progressBurst =
        Array.from(
          { length: lines },
          (_, i) =>
            `Receiving objects: ${i % 100}% (${i}/${lines})\rResolving deltas: ${i % 100}% (${i}/${lines})`
        ).join("\n") +
        "\nfatal: early EOF\nfatal: index-pack failed\n";
      const output = sanitizeGitOutput(progressBurst);
      const outLines = output.split("\n");
      expect(outLines.length).toBeLessThanOrEqual(MAX_GIT_OUTPUT_DETAIL_LINES);
      expect(output.length).toBeLessThanOrEqual(MAX_GIT_OUTPUT_DETAIL_CHARS);
      expect(outLines.at(-2)).toBe("fatal: early EOF");
      expect(outLines.at(-1)).toBe("fatal: index-pack failed");
    }

    // 2. Unbounded newline-free chunk bursts stay capped in RemoteActivityRegistry.
    const activities = new RemoteActivityRegistry({ emit: () => undefined });
    const handle = activities.begin({
      kind: "pull",
      profileId: "profile-1",
      repoId: "repo-1",
      repoName: "PwrGit",
      worktreeId: "worktree-1",
      branch: "main"
    });
    const chunk = "x".repeat(4_096);
    for (let i = 0; i < 100; i += 1) {
      handle.onStderr(chunk);
    }
    handle.onStderr("TAIL_MARKER");
    const recent = handle.recentOutput();
    expect(recent.length).toBeLessThanOrEqual(MAX_GIT_OUTPUT_DETAIL_CHARS);
    expect(recent).toContain("TAIL_MARKER");
    handle.finish();
  });
});
