import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveHotCpuProfileConfig } from "./hot-cpu-profile-config";
import { createHotCpuProfileSession } from "./hot-cpu-profile-session";
import { resolveHeapMonitorConfig } from "./heap-monitor-config";
import { createHeapSession } from "./heap-session";
import { MainProcessHeapMonitor } from "./main-process-heap-monitor";
import { RendererHeapMonitor } from "./renderer-heap-monitor";

vi.mock("../logs", () => ({ logMain: vi.fn() }));
const logger = { info: () => {}, warn: () => {}, error: () => {} };
const versions = { appVersion: "test", electronVersion: "test", chromeVersion: "test", nodeVersion: process.version };

afterEach(() => { vi.useRealTimers(); });

async function session(root: string) {
  const config = resolveHotCpuProfileConfig({ enabled: true, outputRoot: root, env: {} });
  if (!config.enabled) throw new Error("enabled");
  const result = await createHotCpuProfileSession({ config, versions });
  if (!result.ok) throw new Error(result.message);
  return result.session;
}

it("restores active heap sampling without listing deleted snapshots", async () => {
  const root = await mkdtemp(join(tmpdir(), "pwrgit-heap-restore-"));
  try {
    const config = resolveHeapMonitorConfig({ enabled: true, outputRoot: root, env: {} });
    if (!config.enabled) throw new Error("enabled");
    const created = await createHeapSession({ config, label: "main", versions });
    if (!created.ok) throw new Error(created.message);
    const capture = created.session;
    await writeFile(join(capture.directoryPath, "old.heapsnapshot"), "old");
    await capture.registerSnapshotFile("old.heapsnapshot");
    await rm(root, { recursive: true });
    const sample = { source: "main" as const, capturedAt: new Date().toISOString(),
      usedSize: 1, totalSize: 2, deltaBytes: null, isBaseline: true };
    await capture.appendSample(sample);
    expect(JSON.parse(await readFile(capture.samplesPath, "utf8"))).toEqual(sample);
    expect(JSON.parse(await readFile(join(capture.directoryPath, "session.json"), "utf8")))
      .toMatchObject({ id: capture.id, snapshotFiles: [] });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["main", "renderer"])("recovers %s heap sampling when both output files are unwritable", async (label) => {
  const root = await mkdtemp(join(tmpdir(), "pwrgit-heap-retry-"));
  const config = resolveHeapMonitorConfig({ enabled: true, outputRoot: root, env: {} });
  if (!config.enabled) throw new Error("enabled");
  const created = await createHeapSession({ config, label, versions });
  if (!created.ok) throw new Error(created.message);
  let blocked = true;
  const appendSample = vi.fn(async () => { if (blocked) throw new Error("no space"); });
  const options = {
    config: { ...config, settleDelayMs: 0 }, logger,
    session: { ...created.session, appendSample, appendEvent: async () => {
      if (blocked) throw new Error("no space");
    } }
  };
  const monitor = label === "main" ? new MainProcessHeapMonitor(options) : new RendererHeapMonitor({
    ...options,
    target: {
      debugger: {
        attach: () => {}, detach: () => {}, on: () => {}, isAttached: () => false,
        sendCommand: async () => ({ usedSize: 5, totalSize: 10 })
      },
      takeHeapSnapshot: async () => {}
    }
  });
  vi.useFakeTimers();
  try {
    await monitor.start();
    blocked = false;
    await vi.advanceTimersByTimeAsync(config.intervalMs);
    expect(appendSample).toHaveBeenCalledTimes(2);
    blocked = true;
    await expect(monitor.stop()).resolves.toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    blocked = false;
    await monitor.stop();
    await rm(root, { recursive: true, force: true });
  }
});

it("bounds the live event log to two generations without deleting profiles", async () => {
  const root = await mkdtemp(join(tmpdir(), "pwrgit-cpu-log-size-"));
  try {
    const capture = await session(root);
    await writeFile(capture.createProfilePath(1), "saved");
    const payload = "x".repeat(1024 * 1024);
    for (let i = 0; i < 17; i++) {
      await capture.appendEvent({ type: "test", capturedAt: String(i), detail: { payload } });
    }
    const files = (await readdir(capture.directoryPath)).filter((file) => file.startsWith("events"));
    expect(files).toHaveLength(2);
    for (const file of files) {
      expect((await stat(join(capture.directoryPath, file))).size).toBeLessThanOrEqual(8 * 1024 * 1024);
    }
    expect(await readFile(capture.eventsPath, "utf8")).toContain('"capturedAt":"16"');
    expect(await readFile(capture.createProfilePath(1), "utf8")).toBe("saved");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("retries both concurrent writes without reviving deleted artifacts after each folder deletion", async () => {
  const root = await mkdtemp(join(tmpdir(), "pwrgit-cpu-restore-"));
  const capture = await session(root);
  const event = { type: "sample-skipped", capturedAt: new Date().toISOString() };
  const sample = { capturedAt: event.capturedAt, pid: 42, cpuPercent: 0, consecutiveHotSamples: 0 };
  try {
    for (let i = 0; i < 3; i++) {
      await writeFile(capture.createProfilePath(i), "old");
      await capture.registerArtifact(basename(capture.createProfilePath(i)));
      await rm(i % 2 ? capture.directoryPath : root, { recursive: true });
      await Promise.all([capture.appendSample(sample), capture.appendEvent(event)]);
      expect(JSON.parse(await readFile(capture.samplesPath, "utf8"))).toEqual(sample);
      expect(JSON.parse(await readFile(capture.eventsPath, "utf8"))).toEqual(event);
      expect(JSON.parse(await readFile(join(capture.directoryPath, "session.json"), "utf8")))
        .toMatchObject({ id: capture.id, target: "renderer", artifacts: [] });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
