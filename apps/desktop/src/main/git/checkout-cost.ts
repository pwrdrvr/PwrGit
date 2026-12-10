import { closeSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  classifyCheckoutCost,
  type CheckoutCostEvidence
} from "@pwrgit/shared";
import { checkoutGitDir } from "./visible-refresh";

export type GitIndexHeader = {
  bytes: number;
  version: number | null;
  entries: number | null;
};

/**
 * Read a worktree's Git index size and exact entry count from its 12-byte
 * `DIRC` header using one stat + one 12-byte read. Never spawns Git and never
 * scans the working tree, so inspecting an 800k-file checkout takes < 1 ms.
 */
export function readGitIndexHeader(worktreePath: string): GitIndexHeader | null {
  const gitDir = checkoutGitDir(worktreePath);
  if (gitDir === null) return null;
  const indexPath = join(gitDir, "index");
  let bytes: number;
  try {
    bytes = statSync(indexPath).size;
  } catch {
    return null;
  }
  let fd: number | null = null;
  try {
    fd = openSync(indexPath, "r");
    const header = Buffer.allocUnsafe(12);
    const bytesRead = readSync(fd, header, 0, 12, 0);
    if (
      bytesRead < 12 ||
      header[0] !== 0x44 || // 'D'
      header[1] !== 0x49 || // 'I'
      header[2] !== 0x52 || // 'R'
      header[3] !== 0x43 // 'C'
    ) {
      return { bytes, version: null, entries: null };
    }
    const version = header.readUInt32BE(4);
    const entries = header.readUInt32BE(8);
    return { bytes, version, entries };
  } catch {
    return { bytes, version: null, entries: null };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close.
      }
    }
  }
}

/**
 * Records observed `git status` durations per worktree without spawning any
 * extra Git commands, and combines them with the cheap index header probe.
 *
 * Kept independent so future scheduled-CPU pause integration (e.g. PR #726)
 * can feed into or read from this tracker directly.
 */
function recordCost(
  costs: Map<string, number>,
  worktreeId: string,
  durationMs: number,
  failed: boolean
): void {
  if (!Number.isFinite(durationMs) || durationMs < 0) return;
  const rounded = Math.round(durationMs);
  const previous = costs.get(worktreeId);
  costs.set(
    worktreeId,
    failed && previous !== undefined ? Math.max(previous, rounded) : rounded
  );
}

export class CheckoutCostTracker {
  private readonly lastStatusDurationMs = new Map<string, number>();
  private readonly lastChangeSetDurationMs = new Map<string, number>();

  /**
   * A failed read (`failed`) may raise the recorded cost but never lower it:
   * a status that dies in 1ms (spawn refused, an early `fatal:`) says nothing
   * about the 16s a real read of that checkout takes.
   */
  recordStatusDuration(worktreeId: string, durationMs: number, failed = false): void {
    recordCost(this.lastStatusDurationMs, worktreeId, durationMs, failed);
  }

  /** The active worktree's `-uall` change-set status (`ChangeSetWatch`). */
  recordChangeSetDuration(worktreeId: string, durationMs: number, failed = false): void {
    recordCost(this.lastChangeSetDurationMs, worktreeId, durationMs, failed);
  }

  clear(worktreeId: string): void {
    this.lastStatusDurationMs.delete(worktreeId);
    this.lastChangeSetDurationMs.delete(worktreeId);
  }

  getLastStatusDurationMs(worktreeId: string): number | null {
    return this.lastStatusDurationMs.get(worktreeId) ?? null;
  }

  /**
   * What one active refresh costs: it runs the state status and the -uall
   * change-set status, so both count. Null until either has been measured.
   */
  getActiveRefreshCostMs(worktreeId: string): number | null {
    const state = this.lastStatusDurationMs.get(worktreeId);
    const changeSet = this.lastChangeSetDurationMs.get(worktreeId);
    if (state === undefined && changeSet === undefined) return null;
    return (state ?? 0) + (changeSet ?? 0);
  }

  assess(worktreeId: string, worktreePath: string): CheckoutCostEvidence {
    const header = readGitIndexHeader(worktreePath);
    return classifyCheckoutCost({
      indexEntries: header?.entries ?? null,
      indexBytes: header?.bytes ?? null,
      lastStatusDurationMs: this.getLastStatusDurationMs(worktreeId)
    });
  }
}
