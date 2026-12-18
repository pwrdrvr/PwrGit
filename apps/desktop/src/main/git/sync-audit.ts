import { AsyncLocalStorage } from "node:async_hooks";
import type { ChildProcess } from "node:child_process";
import { extractGitSubcommand } from "@pwrgit/mcp-server";
import { currentResourceSource } from "../diagnostics/resource-usage";
import { logMain } from "../logs";
import type { DB } from "../persistence/db";

// Keep the originating command across awaits and repository locks. A timer
// or batched tip check supplies its own reason when the work actually runs.
const trigger = new AsyncLocalStorage<string>();

export function withSyncTrigger<T>(name: string, work: () => T): T {
  return trigger.run(name, work);
}

type Pause = { source: "cpu" | "manual"; path: string };
let lookup: ((cwd: string) => Pause | undefined) | undefined;

/** One main-process database. Both checkout path columns are unique indexes. */
export function installSyncAudit(db: DB): () => void {
  const query = db.prepare(`
    SELECT r.path, p.source FROM repos r JOIN automatic_sync_pauses p ON p.repo_id = r.id
    WHERE r.id IN (
      SELECT id FROM repos WHERE path = ?
      UNION ALL SELECT repo_id FROM worktrees WHERE path = ?
    )`);
  const find = (cwd: string) => db.open ? query.get(cwd, cwd) as Pause | undefined : undefined;
  lookup = find;
  return () => { if (lookup === find) lookup = undefined; };
}

function pauseAt(cwd: string): Pause | undefined {
  try {
    return lookup?.(cwd);
  } catch {
    // A diagnostic must not interrupt an already launched command.
    logMain("warn", "remote", "Could not read scheduled sync pause for Git activity");
    return undefined;
  }
}

export function manualSyncLabel(command: string, cwd: string): string {
  const pause = pauseAt(cwd);
  return `manual trigger=${command}${pause ? ` paused=${pause.source}` : ""}`;
}

/** Audit actual Git processes, including retries and indirect fetches. Never
 * log command arguments, which may contain authenticated URLs or config. */
export function observePausedSync(
  child: ChildProcess, args: readonly string[], cwd: string, purpose?: string
): void {
  if (!lookup) return;
  const command = args[0]?.startsWith("-") ? extractGitSubcommand(args) : args[0];
  if (command !== "fetch" && command !== "pull" && command !== "push" &&
      !(command === "merge" && args.includes("--ff-only"))) return;
  const pause = pauseAt(cwd);
  if (!pause) return;
  const reason = purpose === "mcp" ? "mcp" : trigger.getStore() ?? currentResourceSource() ?? "unknown";
  const label = `sync paused: git ${command}${command === "merge" ? " --ff-only" : ""}`;
  const context = `trigger=${reason} paused=${pause.source} pid=${child.pid} repo=${pause.path}` +
    (cwd === pause.path ? "" : ` checkout=${cwd}`);
  child.once("spawn", () => {
    logMain("info", "remote", `${label} started ${context}`);
    child.once("exit", (code, signal) => {
      const outcome = code === null ? `signal=${signal}` : `exit=${code}`;
      logMain(code === 0 ? "info" : "warn", "remote", `${label} ${outcome} ${context}`);
    });
  });
}
