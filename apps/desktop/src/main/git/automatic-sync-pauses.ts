import type { AutomaticSyncPause, BulkSyncMode } from "@pwrgit/shared";
import { emitEvent } from "../ipc";
import { logMain } from "../logs";
import type { DB } from "../persistence/db";
import { gitCpuMonitor } from "./git-cpu-monitor";
import { visibleRepoSql } from "./hidden-repos";

const SELECT_PAUSES = `
  SELECT r.id AS repoId, r.name AS repoName, p.paused_at_ms AS pausedAtMs,
         p.source, p.mode, p.cpu_ms AS cpuMs, p.command
  FROM repos r JOIN automatic_sync_pauses p ON p.repo_id = r.id
  WHERE r.profile_id = ?`;

export class AutomaticSyncPauses {
  constructor(private readonly db: DB) {}

  list(profileId: string): AutomaticSyncPause[] {
    return this.db.prepare(`${SELECT_PAUSES} AND ${visibleRepoSql("r")}
      ORDER BY p.paused_at_ms DESC, r.id`).all(profileId) as AutomaticSyncPause[];
  }

  isPaused(repoId: string): boolean {
    const row = this.db.prepare("SELECT 1 AS paused FROM automatic_sync_pauses WHERE repo_id = ?")
      .get(repoId) as { paused: number } | undefined;
    return row?.paused === 1;
  }

  isAutoPauseDisabled(repoId: string): boolean {
    const row = this.db.prepare("SELECT 1 AS disabled FROM automatic_sync_auto_pause_overrides WHERE repo_id = ?")
      .get(repoId) as { disabled: number } | undefined;
    return row?.disabled === 1;
  }

  pause(profileId: string, repoId: string): AutomaticSyncPause | null {
    const existing = this.db.prepare(`${SELECT_PAUSES} AND r.id = ?`)
      .get(profileId, repoId) as AutomaticSyncPause | undefined;
    if (existing !== undefined) return existing;
    const repo = this.db.prepare("SELECT id, name FROM repos WHERE id = ? AND profile_id = ?")
      .get(repoId, profileId) as { id: string; name: string } | undefined;
    if (repo === undefined) return null;
    const pause: AutomaticSyncPause = {
      repoId: repo.id,
      repoName: repo.name,
      pausedAtMs: Date.now(),
      source: "manual",
      mode: "fetch",
      cpuMs: 0,
      command: ""
    };
    const saved = this.db.prepare(`INSERT INTO automatic_sync_pauses
      (repo_id, paused_at_ms, source, mode, cpu_ms, command)
      VALUES (?, ?, 'manual', 'fetch', 0, '')
      ON CONFLICT (repo_id) DO NOTHING`
    ).run(repo.id, pause.pausedAtMs).changes > 0;
    if (!saved) {
      return (this.db.prepare(`${SELECT_PAUSES} AND r.id = ?`)
        .get(profileId, repoId) as AutomaticSyncPause | undefined) ?? null;
    }
    logMain("info", "remote", `Paused scheduled sync for ${repo.name} (manual)`);
    emitEvent("remote:automaticSyncPauseChanged", { profileId, repoId: repo.id, pause });
    return pause;
  }

  resume(profileId: string, repoId: string): boolean {
    const resumed = this.db.transaction(() => {
      const owned = this.db.prepare("SELECT id FROM repos WHERE id = ? AND profile_id = ?")
        .get(repoId, profileId) as { id: string } | undefined;
      if (owned === undefined) return false;
      const deleted = this.db.prepare("DELETE FROM automatic_sync_pauses WHERE repo_id = ?")
        .run(owned.id).changes > 0;
      if (!deleted) return false;
      // Once the user explicitly resumes a repository, keep it resumed:
      // automatic CPU protection will not re-pause it on later scheduled runs.
      this.db.prepare(`INSERT INTO automatic_sync_auto_pause_overrides (repo_id, resumed_at_ms)
        VALUES (?, ?)
        ON CONFLICT (repo_id) DO UPDATE SET resumed_at_ms = excluded.resumed_at_ms`
      ).run(owned.id, Date.now());
      return true;
    })();
    if (resumed) emitEvent("remote:automaticSyncPauseChanged", { profileId, repoId, pause: null });
    return resumed;
  }

  async run(
    profileId: string,
    repo: { id: string; name: string },
    mode: BulkSyncMode,
    work: (pause?: AutomaticSyncPause) => Promise<void>
  ): Promise<void> {
    const existing = this.db.prepare(`${SELECT_PAUSES} AND r.id = ?`)
      .get(profileId, repo.id) as AutomaticSyncPause | undefined;
    if (existing !== undefined) return work(existing);
    if (this.isAutoPauseDisabled(repo.id)) return work();
    await gitCpuMonitor.measure(work, ({ cpuMs, command }) => {
      const pause: AutomaticSyncPause = {
        repoId: repo.id, repoName: repo.name, pausedAtMs: Date.now(), source: "cpu", mode, cpuMs, command
      };
      try {
        const saved = this.db.prepare(`INSERT INTO automatic_sync_pauses
          (repo_id, paused_at_ms, source, mode, cpu_ms, command)
          SELECT id, ?, 'cpu', ?, ?, ? FROM repos
          WHERE id = ? AND profile_id = ?
            AND NOT EXISTS (SELECT 1 FROM automatic_sync_auto_pause_overrides o WHERE o.repo_id = repos.id)
          ON CONFLICT (repo_id) DO NOTHING`
        ).run(pause.pausedAtMs, mode, cpuMs, command, repo.id, profileId).changes > 0;
        if (!saved) return;
        logMain("warn", "remote", `Paused scheduled sync for ${repo.name}: ${cpuMs} ms Git CPU (mostly ${command})`);
        emitEvent("remote:automaticSyncPauseChanged", { profileId, repoId: repo.id, pause });
      } catch (cause) {
        logMain("warn", "remote", "Could not save the automatic sync pause", cause);
      }
    });
  }
}
