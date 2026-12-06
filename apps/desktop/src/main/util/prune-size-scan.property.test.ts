import { Dir, linkSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { logMain } from "../logs";
import { directorySize, directorySizeInWorker } from "./dir-size";
import { runDirectorySizeSession, runPruneSizeWorker } from "./prune-size-scan";

vi.mock("../logs", () => ({ logMain: vi.fn() }));

const entry = new URL("./prune-size-worker.ts", import.meta.url);
let root: string;
beforeEach(() => {
  vi.clearAllMocks();
  root = mkdtempSync(join(tmpdir(), "pwrgit-prune-size-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("matches filesystem metadata for generated trees and returns lower bounds at entry caps", async () => {
  let next = 0;
  const flag = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  await runPruneSizeWorker(entry, new AbortController().signal, async (measure) => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({
        size: fc.integer({ min: 0, max: 128 }),
        modified: fc.integer({ min: 0, max: 1_000 })
      }), { minLength: 1, maxLength: 40 }),
      fc.integer({ min: 0, max: 45 }),
      async (files, entryCap) => {
        const checkout = join(root, String(next++));
        const ignored = join(checkout, "node_modules");
        mkdirSync(ignored, { recursive: true });
        const paths = files.map(({ size, modified }, index) => {
          const path = join(ignored, String(index));
          writeFileSync(path, Buffer.alloc(size));
          const future = 2_000_000_000 + modified;
          utimesSync(path, future, future);
          return path;
        });
        const hardLink = join(checkout, "hard-link");
        const symlink = join(checkout, "loop");
        linkSync(paths[0]!, hardLink);
        symlinkSync(checkout, symlink, process.platform === "win32" ? "junction" : "dir");
        const stats = [checkout, ignored, hardLink, symlink, ...paths].map((path) => lstatSync(path));
        const latest = Math.max(...stats.flatMap((s) => [s.mtimeMs, s.ctimeMs, s.birthtimeMs]));
        const expected = {
          bytes: files.reduce((sum, { size }) => sum + size, 0),
          entries: files.length + 3,
          hardLinks: 1,
          inaccessible: 0,
          partial: false,
          lastTouchedAt: new Date(latest).toISOString()
        };
        expect(await measure(checkout)).toEqual(expected);
        const capped = await directorySizeInWorker(checkout, flag, entryCap);
        if (entryCap > expected.entries) {
          expect(capped).toEqual(expected);
        } else {
          // Directory handles enumerate in filesystem order, so a truncated
          // traversal may include a different subset of entries.
          expect(capped.entries).toBe(entryCap);
          expect(capped.bytes).toBeLessThanOrEqual(expected.bytes);
          expect(capped.partial).toBe(entryCap < expected.entries);
        }
      }
    ), { numRuns: 25 });
  });
  expect(logMain).not.toHaveBeenCalled();
});

it("bounds directory reads at the entry cap and closes the handle when cancelled during enumeration", async () => {
  for (let index = 0; index < 50; index += 1) {
    writeFileSync(join(root, String(index)), "file");
  }
  const read = Dir.prototype.readSync;
  await fc.assert(fc.asyncProperty(
    fc.integer({ min: 1, max: 16 }),
    fc.boolean(),
    async (limit, cancel) => {
      const flag = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
      let reads = 0;
      const readSpy = vi.spyOn(Dir.prototype, "readSync").mockImplementation(function (this: Dir) {
        const entry = read.call(this);
        reads += 1;
        if (cancel && reads === limit) Atomics.store(flag, 0, 1);
        return entry;
      });
      const closeSpy = vi.spyOn(Dir.prototype, "closeSync");
      try {
        const result = await directorySizeInWorker(root, flag, cancel ? 50 : limit);
        expect(result.partial).toBe(true);
        expect(result.entries).toBeLessThanOrEqual(limit);
        expect(reads).toBe(cancel ? limit : limit + 1);
        expect(closeSpy).toHaveBeenCalledTimes(1);
      } finally {
        readSpy.mockRestore();
        closeSpy.mockRestore();
      }
    }
  ));
});

it("starts the file-backed worker from its loaded module bytes", async () => {
  const modulePath = join(root, "worker.mjs");
  writeFileSync(modulePath, `
    import { parentPort } from "node:worker_threads";
    parentPort.once("message", () => {
      parentPort.postMessage({ bytes: import.meta.url.startsWith("data:") ? 1 : 0 });
    });
  `);
  await runPruneSizeWorker(modulePath, new AbortController().signal, async (measure) => {
    expect(await measure(root)).toMatchObject({ bytes: 1 });
  });
  expect(logMain).not.toHaveBeenCalled();
});

it("passes cancellation to a live worker and distinguishes missing directories", async () => {
  const controller = new AbortController();
  await runPruneSizeWorker(entry, controller.signal, async (measure) => {
    expect(await measure(join(root, "gone"))).toEqual({
      bytes: 0, entries: 0, hardLinks: 0, inaccessible: 1, partial: false
    });
    controller.abort();
    expect(await measure(root)).toEqual({
      bytes: 0, entries: 0, hardLinks: 0, inaccessible: 0, partial: true
    });
  });
  expect(logMain).not.toHaveBeenCalled();
});

it("falls back to the asynchronous walk when the worker cannot load", async () => {
  writeFileSync(join(root, "ignored"), "cache");
  const signal = new AbortController().signal;
  await runPruneSizeWorker(join(root, "missing-worker.mjs"), signal, async (measure) => {
    const expected = await directorySize(root, { trackActivity: true });
    expect(await measure(root)).toEqual(expected);
    expect(await measure(root)).toEqual(expected);
  });
  expect(logMain).toHaveBeenCalledTimes(1);
});

it("matches async directorySize and skips excludePaths without counting them toward entryCap", async () => {
  let next = 0;
  await runDirectorySizeSession(entry, undefined, async (session) => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: 200 }), { minLength: 1, maxLength: 12 }),
        fc.array(fc.integer({ min: 1, max: 200 }), { minLength: 1, maxLength: 12 }),
        async (ownSizes, excludedSizes) => {
          const checkout = join(root, `ex-${next++}`);
          const ownDir = join(checkout, "pkg");
          const excludedDir = join(checkout, ".worktrees", "nested");
          mkdirSync(ownDir, { recursive: true });
          mkdirSync(excludedDir, { recursive: true });

          ownSizes.forEach((size, index) => {
            writeFileSync(join(ownDir, `own-${index}.js`), Buffer.alloc(size));
          });
          excludedSizes.forEach((size, index) => {
            writeFileSync(join(excludedDir, `nested-${index}.js`), Buffer.alloc(size));
          });
          // Shared hard link between own and excluded must still count in own.
          linkSync(join(ownDir, "own-0.js"), join(excludedDir, "shared-hardlink.js"));

          const expectedBytes = ownSizes.reduce((sum, s) => sum + s, 0);
          // Entries under checkout excluding `.worktrees/nested`:
          // `pkg`, `.worktrees`, and `ownSizes.length` files. Give +1 headroom so
          // an empty `.worktrees` directory remaining on the stack can be opened
          // without triggering the cap, while staying well below `own + excluded`.
          const exactOwnEntries = ownSizes.length + 2;
          const cap = exactOwnEntries + 1;

          const asyncMeasured = await directorySize(checkout, {
            entryCap: cap,
            excludePaths: [excludedDir]
          });
          const workerMeasured = await session.measureDir(checkout, {
            entryCap: cap,
            trackActivity: false,
            excludePaths: [excludedDir]
          });

          expect(asyncMeasured).toEqual({
            bytes: expectedBytes,
            entries: exactOwnEntries,
            partial: false,
            inaccessible: 0,
            hardLinks: 0
          });
          expect(workerMeasured).toEqual(asyncMeasured);
        }
      ),
      { numRuns: 20 }
    );
  });
  expect(logMain).not.toHaveBeenCalled();
});

it("serializes concurrent session calls onto one lazy worker and handles files, symlinks, missing paths, and cancellation", async () => {
  const dirA = join(root, "dir-a");
  const dirB = join(root, "dir-b");
  const plainFile = join(root, "plain.bin");
  const linkFile = join(root, "link.bin");
  mkdirSync(dirA);
  mkdirSync(dirB);
  writeFileSync(join(dirA, "a.bin"), Buffer.alloc(120));
  writeFileSync(join(dirB, "b.bin"), Buffer.alloc(340));
  writeFileSync(plainFile, Buffer.alloc(77));
  symlinkSync(plainFile, linkFile);

  // Plain files and symlinks resolve without loading any worker module.
  await runDirectorySizeSession(join(root, "never-loaded-worker.mjs"), undefined, async (session) => {
    expect(await session.measurePath(plainFile)).toEqual({
      bytes: 77, entries: 1, partial: false, inaccessible: 0, hardLinks: 0
    });
    expect(await session.measurePath(linkFile)).toEqual({
      bytes: 0, entries: 1, partial: false, inaccessible: 0, hardLinks: 0
    });
    expect(await session.measurePath(join(root, "gone"))).toEqual({
      bytes: 0, entries: 0, partial: false, inaccessible: 1, hardLinks: 0
    });
  });
  expect(logMain).not.toHaveBeenCalled();

  // Concurrent measureDir/measurePath calls serialize safely through one worker.
  const controller = new AbortController();
  await runDirectorySizeSession(entry, controller.signal, async (session) => {
    const [a, b] = await Promise.all([
      session.measureDir(dirA, { trackActivity: false }),
      session.measurePath(dirB)
    ]);
    expect(a.bytes).toBe(120);
    expect(b.bytes).toBe(340);
    controller.abort();
    expect(await session.measureDir(dirA)).toEqual({
      bytes: 0, entries: 0, partial: true, inaccessible: 0, hardLinks: 0
    });
  });
  expect(logMain).not.toHaveBeenCalled();
});

it("resets the shared cancel flag after a per-call abort and still honors session aborts over a live call signal", async () => {
  const dirA = join(root, "per-call-a");
  const dirB = join(root, "per-call-b");
  mkdirSync(dirA);
  mkdirSync(dirB);
  for (let i = 0; i < 40; i += 1) {
    writeFileSync(join(dirA, `f-${i}.bin`), Buffer.alloc(10));
  }
  writeFileSync(join(dirB, "keep.bin"), Buffer.alloc(256));

  // Worker that pauses briefly before replying when first request arrives, so a
  // per-call AbortController can flip the shared cancel flag mid-call.
  const workerPath = join(root, "per-call-worker.mjs");
  writeFileSync(workerPath, `
    import { parentPort, workerData } from "node:worker_threads";
    const cancelled = workerData;
    let first = true;
    parentPort.on("message", ({ root }) => {
      if (first) {
        first = false;
        const deadline = Date.now() + 250;
        while (Atomics.load(cancelled, 0) === 0 && Date.now() < deadline) {
          Atomics.wait(cancelled, 0, 0, 5);
        }
      }
      const aborted = Atomics.load(cancelled, 0) !== 0;
      parentPort.postMessage({
        bytes: aborted ? 0 : 256,
        entries: aborted ? 0 : 1,
        partial: aborted,
        inaccessible: 0,
        hardLinks: 0
      });
    });
  `);

  const sessionController = new AbortController();
  await runDirectorySizeSession(workerPath, sessionController.signal, async (session) => {
    const callController = new AbortController();
    const first = session.measureDir(dirA, { signal: callController.signal });
    setTimeout(() => callController.abort(), 15);
    const firstResult = await first;
    expect(firstResult.partial).toBe(true);

    // Subsequent call on the same live session must NOT see a latched cancel flag.
    const second = await session.measureDir(dirB);
    expect(second).toEqual({
      bytes: 256,
      entries: 1,
      partial: false,
      inaccessible: 0,
      hardLinks: 0
    });

    // Once the session aborts, even a distinct non-aborted call signal must abort
    // rather than falling back to a main-thread walk.
    sessionController.abort();
    const freshCallController = new AbortController();
    const afterSessionAbort = await session.measureDir(dirB, {
      signal: freshCallController.signal
    });
    expect(afterSessionAbort).toEqual({
      bytes: 0,
      entries: 0,
      partial: true,
      inaccessible: 0,
      hardLinks: 0
    });
  });
  expect(logMain).not.toHaveBeenCalled();
});

it("guards against session teardown while a measurement is in flight without warning or fallback", async () => {
  const dirA = join(root, "teardown-a");
  mkdirSync(dirA);
  writeFileSync(join(dirA, "a.bin"), Buffer.alloc(64));

  const slowWorkerPath = join(root, "slow-worker.mjs");
  writeFileSync(slowWorkerPath, `
    import { parentPort, workerData } from "node:worker_threads";
    const cancelled = workerData;
    parentPort.on("message", () => {
      // Wait until terminated or cancelled.
      setTimeout(() => {
        if (Atomics.load(cancelled, 0) === 0) {
          parentPort.postMessage({ bytes: 64, entries: 1, partial: false, inaccessible: 0, hardLinks: 0 });
        }
      }, 200);
    });
  `);

  let dangling!: Promise<Awaited<ReturnType<typeof directorySize>>>;
  let capturedSession!: Parameters<Parameters<typeof runDirectorySizeSession>[2]>[0];
  await runDirectorySizeSession(slowWorkerPath, undefined, async (session) => {
    capturedSession = session;
    dangling = session.measureDir(dirA);
    // Let the session close while the measurement is still pending.
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  });

  const danglingResult = await dangling;
  expect(danglingResult.partial).toBe(true);
  expect(await capturedSession.measureDir(dirA)).toEqual({
    bytes: 0,
    entries: 0,
    partial: true,
    inaccessible: 0,
    hardLinks: 0
  });
  expect(logMain).not.toHaveBeenCalled();
});

it("survives randomized worker crashes, per-call aborts, session aborts, and early close without hanging", async () => {
  const dirA = join(root, "chaos-a");
  const dirB = join(root, "chaos-b");
  const fileC = join(root, "chaos-c.bin");
  const linkD = join(root, "chaos-d.link");
  mkdirSync(dirA);
  mkdirSync(dirB);
  writeFileSync(join(dirA, "f1"), Buffer.alloc(100));
  writeFileSync(join(dirB, "f2"), Buffer.alloc(200));
  writeFileSync(fileC, Buffer.alloc(50));
  symlinkSync(fileC, linkD);

  const workerPath = join(root, "chaos-worker.mjs");
  writeFileSync(
    workerPath,
    `
      import { parentPort, workerData } from "node:worker_threads";
      const cancelled = workerData;
      parentPort.on("message", ({ root }) => {
        if (root.endsWith("CRASH")) process.exit(1);
        const delayMs = root.endsWith("chaos-a") ? 5 : 1;
        setTimeout(() => {
          if (Atomics.load(cancelled, 0) !== 0) {
            parentPort.postMessage({ bytes: 0, entries: 0, partial: true, inaccessible: 0, hardLinks: 0 });
            return;
          }
          const bytes = root.endsWith("chaos-a") ? 100 : 200;
          parentPort.postMessage({ bytes, entries: 1, partial: false, inaccessible: 0, hardLinks: 0 });
        }, delayMs);
      });
    `
  );

  type Op =
    | { kind: "dirA"; abortCall: boolean }
    | { kind: "dirB"; abortCall: boolean }
    | { kind: "fileC" }
    | { kind: "linkD" }
    | { kind: "crash" }
    | { kind: "abortSession" };

  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.oneof(
          fc.record({ kind: fc.constant("dirA" as const), abortCall: fc.boolean() }),
          fc.record({ kind: fc.constant("dirB" as const), abortCall: fc.boolean() }),
          fc.record({ kind: fc.constant("fileC" as const) }),
          fc.record({ kind: fc.constant("linkD" as const) }),
          fc.record({ kind: fc.constant("crash" as const) }),
          fc.record({ kind: fc.constant("abortSession" as const) })
        ),
        { minLength: 1, maxLength: 7 }
      ),
      fc.boolean(),
      async (ops: Op[], closeEarly: boolean) => {
        vi.clearAllMocks();
        const sessionCtrl = new AbortController();
        const dangling: Promise<unknown>[] = [];

        await runDirectorySizeSession(workerPath, sessionCtrl.signal, async (session) => {
          let sessionAborted = false;
          for (const op of ops) {
            if (op.kind === "abortSession") {
              sessionCtrl.abort();
              sessionAborted = true;
              continue;
            }
            if (op.kind === "crash") {
              const pending = session.measureDir(join(root, "CRASH"));
              if (closeEarly) dangling.push(pending);
              else {
                const res = await pending;
                if (sessionAborted) expect(res.partial).toBe(true);
                else expect(res.inaccessible).toBe(1);
              }
              continue;
            }
            if (op.kind === "fileC") {
              const res = await session.measurePath(fileC);
              if (sessionAborted) expect(res.partial).toBe(true);
              else expect(res.bytes).toBe(50);
              continue;
            }
            if (op.kind === "linkD") {
              const res = await session.measurePath(linkD);
              if (sessionAborted) expect(res.partial).toBe(true);
              else expect(res.bytes).toBe(0);
              continue;
            }
            const target = op.kind === "dirA" ? dirA : dirB;
            const expectedBytes = op.kind === "dirA" ? 100 : 200;
            const callCtrl = op.abortCall ? new AbortController() : undefined;
            const pending = session.measureDir(
              target,
              callCtrl === undefined ? undefined : { signal: callCtrl.signal }
            );
            if (callCtrl !== undefined) setTimeout(() => callCtrl.abort(), 1);
            if (closeEarly) {
              dangling.push(pending);
            } else {
              const res = await pending;
              if (sessionAborted) expect(res.partial).toBe(true);
              else if (!op.abortCall) {
                expect(res.bytes).toBe(expectedBytes);
                expect(res.partial).toBe(false);
              }
            }
          }
        });

        const settled = await Promise.all(dangling);
        for (const res of settled) expect(res).toBeDefined();
      }
    ),
    { numRuns: 15 }
  );
});
