import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { gitResourceCommand } from "../diagnostics/resource-usage";
import { mcpExecutablePath } from "../agent-access/mcp-executable";

const exec = promisify(execFile);
const SAMPLE_MS = 2_000;
const AUTOMATIC_SYNC_CPU_BUDGET_MS = 15_000;

type ProcessCpu = { pid: number; parent: number; cpuMs: number; started: string };
type Snapshot = (pids: readonly number[]) => Promise<ProcessCpu[]>;
type Cost = { cpuMs: number; command: string };
type Run = {
  active: boolean;
  cpuMs: number;
  commands: Map<string, number>;
  exceeded: (cost: Cost) => void;
  children: Set<GitProcess>;
};
type GitProcess = {
  pid: number;
  command: string;
  run: Run;
  identity?: string;
  seen: Map<string, number>;
};

export function parseProcessCpu(output: string, windows: boolean): ProcessCpu[] {
  const rows: ProcessCpu[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (match === null) continue;
    const [, pid, parent, time, started] = match;
    // macOS ps prints minutes:seconds.hundredths. Linux also has hours
    // and, for long-running tasks, a days- prefix.
    const clock = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(time!);
    const cpuMs = windows ? Number(time) : clock === null ? NaN
      : (Number(clock[1] ?? 0) * 86_400 + Number(clock[2] ?? 0) * 3_600 + Number(clock[3]) * 60 + Number(clock[4])) * 1_000;
    if (Number.isFinite(cpuMs) && cpuMs >= 0) {
      rows.push({ pid: Number(pid), parent: Number(parent), cpuMs: Math.round(cpuMs), started: started! });
    }
  }
  return rows;
}

async function readProcessCpu(pids: readonly number[]): Promise<ProcessCpu[]> {
  const windows = process.platform === "win32";
  const { stdout } = windows
    ? await exec(mcpExecutablePath(), ["--desktop-git-cpu", ...pids.map(String)], { windowsHide: true, timeout: SAMPLE_MS })
    : await exec("/bin/ps", ["-ax", "-o", "pid=", "-o", "ppid=", "-o", "time=", "-o", "lstart="], {
      env: { LC_ALL: "C" }, timeout: SAMPLE_MS
    });
  return parseProcessCpu(stdout, windows);
}

/** One process-table sample for all live scheduled Git commands. CPU times
 * are cumulative for each sampled process. A child that exits between samples
 * may be missed, so the budget uses observed CPU as a lower bound. */
export class GitCpuMonitor {
  private readonly scope = new AsyncLocalStorage<Run>();
  private readonly roots = new Map<number, GitProcess>();
  private readonly runsWithGit = new Set<Run>();
  private timer: NodeJS.Timeout | undefined;
  private sampling = false;

  constructor(private readonly snapshot: Snapshot = readProcessCpu) {}

  async measure<T>(work: () => Promise<T>, exceeded: (cost: Cost) => void): Promise<T> {
    const run: Run = { active: true, cpuMs: 0, commands: new Map(), exceeded, children: new Set() };
    try {
      return await this.scope.run(run, work);
    } finally {
      this.stop(run);
    }
  }

  observe(child: ChildProcess, args: readonly string[]): void {
    const run = this.scope.getStore();
    if (run?.active !== true || child.pid === undefined) return;
    const root: GitProcess = { pid: child.pid, command: gitResourceCommand(args), run, seen: new Map() };
    this.runsWithGit.add(run);
    run.children.add(root);
    this.roots.set(root.pid, root);
    const remove = () => this.remove(root);
    child.once("exit", remove);
    child.once("close", remove);
    this.schedule();
  }

  private remove(root: GitProcess): void {
    root.run.children.delete(root);
    if (this.roots.get(root.pid) === root) this.roots.delete(root.pid);
  }

  private stop(run: Run): void {
    run.active = false;
    for (const child of run.children) this.remove(child);
    this.runsWithGit.delete(run);
    if (this.runsWithGit.size === 0) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private schedule(): void {
    if (this.timer !== undefined || this.sampling || this.runsWithGit.size === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // Keep this deadline through gaps between Git commands. A tick with
      // no live Git has no process-table work to do.
      if (this.roots.size === 0) this.schedule();
      else void this.sample();
    }, SAMPLE_MS);
    this.timer.unref();
  }

  private async sample(): Promise<void> {
    this.sampling = true;
    const requested = new Map(this.roots);
    try {
      const rows = await this.snapshot([...requested.keys()]);
      const byPid = new Map(rows.map((row) => [row.pid, row]));
      const byParent = new Map<number, ProcessCpu[]>();
      for (const row of rows) {
        const siblings = byParent.get(row.parent) ?? [];
        siblings.push(row);
        byParent.set(row.parent, siblings);
      }
      const touched = new Set<Run>();
      for (const [pid, root] of requested) {
        const row = byPid.get(pid);
        if (this.roots.get(pid) !== root || row?.parent !== process.pid) continue;
        root.identity ??= row.started;
        if (root.identity !== row.started) continue;
        const pending = [row];
        const visited = new Set<number>();
        let cpuMs = 0;
        for (const member of pending) {
          if (visited.has(member.pid)) continue;
          visited.add(member.pid);
          const key = `${member.pid}:${member.started}`;
          const previous = root.seen.get(key) ?? 0;
          cpuMs += Math.max(0, member.cpuMs - previous);
          root.seen.set(key, Math.max(previous, member.cpuMs));
          for (const child of byParent.get(member.pid) ?? []) pending.push(child);
        }
        root.run.cpuMs += cpuMs;
        root.run.commands.set(root.command, (root.run.commands.get(root.command) ?? 0) + cpuMs);
        touched.add(root.run);
      }
      for (const run of touched) {
        if (run.cpuMs < AUTOMATIC_SYNC_CPU_BUDGET_MS) continue;
        this.stop(run);
        const command = [...run.commands].sort((a, b) => b[1] - a[1])[0]![0];
        run.exceeded({ command, cpuMs: run.cpuMs });
      }
    } catch {
      // An unavailable process table supplies no CPU evidence. Git continues.
    } finally {
      this.sampling = false;
      this.schedule();
    }
  }
}

export const gitCpuMonitor = new GitCpuMonitor();
