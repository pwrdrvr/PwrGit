import {
  linkSync,
  utimesSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { directorySize, directorySizeInWorker, pathSize } from "./dir-size";

describe("directorySize", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pwrgit-dir-size-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const file = (relative: string, size: number): void => {
    const at = join(root, relative);
    mkdirSync(join(at, ".."), { recursive: true });
    writeFileSync(at, "x".repeat(size));
  };

  it("observes nested ignored files and empty directories", async () => {
    file("node_modules/deep/build.js", 50);
    const future = new Date(Date.now() + 86_400_000);
    utimesSync(join(root, "node_modules/deep/build.js"), future, future);
    const measured = await directorySize(root, { trackActivity: true });
    expect(Date.parse(measured.lastTouchedAt!)).toBe(future.getTime());
    expect(measured.bytes).toBe(50);
    expect(measured.inaccessible).toBe(0);
    const later = new Date(future.getTime() + 86_400_000);
    mkdirSync(join(root, "empty"));
    utimesSync(join(root, "empty"), later, later);
    expect(Date.parse((await directorySize(root, { trackActivity: true })).lastTouchedAt!)).toBe(later.getTime());
    expect((await directorySize(root)).lastTouchedAt).toBeUndefined();
  });

  it("sums nested files and counts every entry it visits", async () => {
    file("a.txt", 100);
    file("deep/b.txt", 250);
    file("deep/deeper/c.txt", 1);
    const result = await directorySize(root);
    expect(result.bytes).toBe(351);
    // 2 directories + 3 files.
    expect(result.entries).toBe(5);
    expect(result.partial).toBe(false);
    expect(result.inaccessible).toBe(0);
  });

  it("counts a hard-linked file once, however many links point at it", async () => {
    // This is how pnpm fills node_modules: one store blob, hard-linked into
    // every package that depends on it. Counting per link turns a few hundred
    // MB into several GB, and that number is what the confirm promises to free.
    file("store/blob.js", 1000);
    mkdirSync(join(root, "pkg-a"), { recursive: true });
    mkdirSync(join(root, "pkg-b"), { recursive: true });
    linkSync(join(root, "store/blob.js"), join(root, "pkg-a/blob.js"));
    linkSync(join(root, "store/blob.js"), join(root, "pkg-b/blob.js"));
    file("own.txt", 7);

    const result = await directorySize(root);
    expect(result.bytes).toBe(1007);
    expect(result.hardLinks).toBe(2);
    // Every link is still an entry it had to visit.
    expect(result.entries).toBe(7);
  });

  it("counts a single-link file normally, with no dedupe bookkeeping", async () => {
    file("a.txt", 10);
    file("b.txt", 10);
    const result = await directorySize(root);
    expect(result.bytes).toBe(20);
    expect(result.hardLinks).toBe(0);
  });

  it("does not follow a symlink out of the tree", async () => {
    // A pnpm store lives outside the checkout; counting through the link would
    // attribute another directory's bytes to this worktree — or loop.
    const outside = mkdtempSync(join(tmpdir(), "pwrgit-dir-size-outside-"));
    try {
      writeFileSync(join(outside, "big.bin"), "x".repeat(5000));
      file("small.txt", 10);
      symlinkSync(outside, join(root, "linked"), "dir");
      const future = new Date(Date.now() + 86_400_000);
      utimesSync(join(outside, "big.bin"), future, future);
      const result = await directorySize(root, { trackActivity: true });
      expect(result.bytes).toBe(10);
      expect(Date.parse(result.lastTouchedAt!)).toBeLessThan(future.getTime());
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("stops at the entry ceiling and says the answer is a floor", async () => {
    for (let at = 0; at < 40; at += 1) file(`many/f${at}.txt`, 10);
    const capped = await directorySize(root, { entryCap: 5 });
    expect(capped.partial).toBe(true);
    expect(capped.bytes).toBeLessThan(400);
    const whole = await directorySize(root);
    expect(whole.partial).toBe(false);
    expect(whole.bytes).toBe(400);
  });

  it("stops on an aborted signal, reporting what it had", async () => {
    for (let at = 0; at < 20; at += 1) file(`many/f${at}.txt`, 10);
    const controller = new AbortController();
    controller.abort();
    const result = await directorySize(root, { signal: controller.signal });
    expect(result.partial).toBe(true);
    expect(result.bytes).toBe(0);
  });

  it("treats a missing root as empty rather than an error", async () => {
    const result = await directorySize(join(root, "never-existed"));
    expect(result.bytes).toBe(0);
    expect(result.inaccessible).toBe(1);
  });

  it("matches excludePaths case-insensitively on Windows", async () => {
    file("own.txt", 42);
    file(".Worktrees/Agent/nested.txt", 500);
    const mismatchedCaseExclude = join(root, ".worktrees", "agent");
    const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32", configurable: true });
    try {
      const asyncResult = await directorySize(root, {
        excludePaths: [mismatchedCaseExclude]
      });
      expect(asyncResult.bytes).toBe(42);
      const flag = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
      const workerResult = await directorySizeInWorker(root, flag, {
        trackActivity: false,
        excludePaths: [mismatchedCaseExclude]
      });
      expect(workerResult.bytes).toBe(42);
    } finally {
      if (originalPlatform !== undefined) {
        Object.defineProperty(process, "platform", originalPlatform);
      }
    }
  });

  it("marks partial when async directorySize aborts during the last-directory yield", async () => {
    // 24 directories total (root + 23 empty subdirs) hits YIELD_EVERY_DIRS on
    // the final iteration with an empty stack.
    for (let i = 0; i < 23; i += 1) mkdirSync(join(root, `d-${i}`));
    const controller = new AbortController();
    const originalSetImmediate = globalThis.setImmediate;
    const spy = vi.spyOn(globalThis, "setImmediate").mockImplementation(((
      fn: (...args: unknown[]) => void,
      ...args: unknown[]
    ) => {
      controller.abort();
      return originalSetImmediate(fn, ...args);
    }) as typeof setImmediate);
    try {
      const result = await directorySize(root, { signal: controller.signal });
      expect(result.partial).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("pathSize", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "pwrgit-path-size-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("sizes a file or a directory without the caller knowing which", async () => {
    writeFileSync(join(root, "one.txt"), "x".repeat(64));
    mkdirSync(join(root, "dir"));
    writeFileSync(join(root, "dir", "two.txt"), "x".repeat(32));
    expect((await pathSize(join(root, "one.txt"))).bytes).toBe(64);
    expect((await pathSize(join(root, "dir"))).bytes).toBe(32);
  });

  it("counts a symlink as nothing", async () => {
    writeFileSync(join(root, "target.txt"), "x".repeat(99));
    symlinkSync(join(root, "target.txt"), join(root, "link.txt"));
    expect((await pathSize(join(root, "link.txt"))).bytes).toBe(0);
  });

  it("reports a vanished path as inaccessible, not as a failure", async () => {
    const result = await pathSize(join(root, "gone"));
    expect(result.bytes).toBe(0);
    expect(result.inaccessible).toBe(1);
  });

  it("returns partial immediately when called with an already-aborted signal", async () => {
    const target = join(root, "one.txt");
    writeFileSync(target, "x".repeat(64));
    const controller = new AbortController();
    controller.abort();
    expect(await pathSize(target, { signal: controller.signal })).toEqual({
      bytes: 0,
      entries: 0,
      partial: true,
      inaccessible: 0,
      hardLinks: 0
    });
  });
});
