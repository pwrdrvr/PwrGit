import type { AutomaticSyncPause, BulkSyncMode } from "@pwrgit/shared";
import { emitEvent } from "../ipc";
import { logMain } from "../logs";
import type { DB } from "../persistence/db";
import { gitCpuMonitor } from "./git-cpu-monitor";
import { visibleRepoSql } from "./hidden-repos";

const SELECT_PAUSES = `
  SELECT r.id AS repoId, r.name AS repoName, p.paused_at_ms AS pausedAtMs,
         p.mode, p.cpu_ms AS cpuMs, p.command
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

  resume(profileId: string, repoId: string): boolean {
    const resumed = this.db.prepare(`DELETE FROM automatic_sync_pauses WHERE repo_id = (
      SELECT id FROM repos WHERE id = ? AND profile_id = ?
    )`).run(repoId, profileId).changes > 0;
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
    await gitCpuMonitor.measure(work, ({ cpuMs, command }) => {
      const pause: AutomaticSyncPause = {
        repoId: repo.id, repoName: repo.name, pausedAtMs: Date.now(), mode, cpuMs, command
      };
      try {
        const saved = this.db.prepare(`INSERT INTO automatic_sync_pauses
          (repo_id, paused_at_ms, mode, cpu_ms, command)
          SELECT id, ?, ?, ?, ? FROM repos WHERE id = ? AND profile_id = ?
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
