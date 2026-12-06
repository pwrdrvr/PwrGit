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
