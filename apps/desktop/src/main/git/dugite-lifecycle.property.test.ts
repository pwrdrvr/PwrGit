import fc from "fast-check";
import { tmpdir } from "node:os";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { execGit, type GitProcessEvent } from "./dugite";
import { createSystemGit } from "./test-support/system-git";

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

async function assertTreeStops(parentExits: boolean, helperDetached = false): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "pwrgit-abort-tree-"));
  const fixture = join(root, "helper.cjs");
  const pidFile = join(root, "helper.pid");
  writeFileSync(fixture, `
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 1, 2], detached: process.argv[4] === 'detached' });
    child.once('spawn', () => {
      writeFileSync(process.argv[2], String(child.pid));
      child.unref();
      process.stderr.write('helper ready\\n');
      if (process.argv[3] === 'exit') process.exit(0);
      else setInterval(() => {}, 1000);
    });
  `);
  const controller = new AbortController();
  const reason = { kind: "remote" as const, code: "pull_stalled", message: "deadline" };
  let ready!: () => void;
  const readiness = new Promise<void>((resolve) => { ready = resolve; });
  const operation = execGit([
    "-c", `alias.stall=!${quote(process.execPath)} ${quote(fixture)} ${quote(pidFile)} ${parentExits ? "exit" : "wait"} ${helperDetached ? "detached" : "attached"}`,
    "stall"
  ], root, {
    signal: controller.signal, killSignal: "SIGKILL",
    onStderr: (chunk) => { if (!parentExits && chunk.includes("helper ready")) ready(); },
    onProcess: (event) => { if (parentExits && event.event === "exit") ready(); }
  });
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await readiness;
    controller.abort(reason);
    const settled = await Promise.race([
      operation.then(() => true),
      new Promise<boolean>((resolve) => { deadline = setTimeout(() => resolve(false), 500); })
    ]);
    expect(settled, "abort must settle even after Git exited with inherited pipes open").toBe(true);
    expect(await operation).toEqual({ ok: false, error: reason });
    const pid = readFileSync(pidFile, "utf8").trim();
    await vi.waitFor(() => {
      let alive = true;
      try {
        process.kill(Number(pid), 0);
        // Minimal Linux containers may leave killed orphans as zombies until
        // PID 1 reaps them; they no longer execute or hold the inherited pipes.
        if (process.platform === "linux") alive = !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "ESRCH" || (cause as NodeJS.ErrnoException).code === "ENOENT") alive = false;
        else throw cause;
      }
      expect(alive, "abort must kill its own group, preserve an external owner, and close inherited pipes in either case").toBe(helperDetached);
    });
  } finally {
    clearTimeout(deadline);
    controller.abort(reason);
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL"); } catch { /* Already stopped. */ }
    }
    await operation;
    rmSync(root, { recursive: true, force: true });
  }
}

describe("Git process lifecycle oracle", () => {
  // POSIX process groups: a helper can outlive Git and retain its pipes.
  // The real processes are the oracle, including the already-exited-parent case.
  it.skipIf(process.platform === "win32")("abort bounds any live or exited Git process and its inherited-pipe helper", async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), assertTreeStops), { numRuns: 10 });
  });

  it.skipIf(process.platform === "win32")("settles cancellation after Git exits while its helper keeps the pipes open", async () => {
    await assertTreeStops(true);
  });

  it.skipIf(process.platform === "win32")("closes retained pipes without killing an external shared connection owner", async () => {
    await assertTreeStops(true, true);
  });
  // The domain is finite (two executors x a zero and a non-zero exit), so it
  // is enumerated exhaustively: one real Git per case. Repeating identical
  // spawns added no coverage, and on a loaded Windows runner 20 sequential
  // launches alone exceeded the test timeout.
  // The fixture is built inside its test, so a bad PWRGIT_TEST_GIT fails
  // that case alone rather than the whole file at collection.
  const executors = [["production", () => execGit], ["fixture", () => createSystemGit()]] as const;
  // `-c help.autocorrect=never` stops Git listing every PATH directory to
  // suggest a command before exiting non-zero; that scan is not lifecycle.
  const commands = [
    { command: "--version", args: ["--version"], succeeds: true },
    { command: "not-a-git-command", args: ["-c", "help.autocorrect=never", "not-a-git-command"], succeeds: false }
  ] as const;
  const cases = executors.flatMap(([name, git]) =>
    commands.map((command) => ({ name, executor: git, ...command })));
  it.each(cases)("$name executor reports spawn, exit, and pipe closure in order: git $command", async ({ executor, args, succeeds }) => {
    const events: GitProcessEvent[] = [];
    let closeSeen = false;
    let closed!: () => void;
    const closure = new Promise<void>((resolve) => { closed = resolve; });
    const result = await executor()([...args], tmpdir(), { onProcess: (event) => {
      events.push(event);
      if (event.event === "close") { closeSeen = true; closed(); }
    } });
    // A spawn failure has no close to wait for; report it as itself.
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.error.message);
    // The fixture can settle once streams end and Git exits, before Node's
    // later close event. Settlement has already destroyed every pipe, so
    // closure is due at once: bound it, so a missing close reports the
    // lifecycle it saw instead of running into the suite timeout.
    // Timers run before the poll and close-callback phases, so after a
    // stalled loop the deadline can fire ahead of an already-queued close:
    // give those phases a few more turns before calling close missing.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      closure,
      new Promise<void>((resolve) => { deadline = setTimeout(resolve, 2_000); })
    ]);
    clearTimeout(deadline);
    for (let turn = 0; turn < 3 && !closeSeen; turn += 1) {
      await new Promise<void>((resolve) => { setImmediate(() => setTimeout(resolve, 0)); });
    }
    expect(closeSeen, `close never followed settlement; saw ${JSON.stringify(events)}`).toBe(true);
    expect(result.value.exitCode === 0).toBe(succeeds);
    expect(events.map((event) => event.event)).toEqual(["spawn", "exit", "close"]);
    expect(events[0]?.pid).toBeGreaterThan(0);
    expect(events.every((event) => event.pid === events[0]?.pid)).toBe(true);
    expect(events[1]?.exitCode).toBe(result.value.exitCode);
    expect(events[2]?.exitCode).toBe(result.value.exitCode);
  });
});
