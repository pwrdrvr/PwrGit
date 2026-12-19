import type { ProfileId } from "@pwrgit/shared";
import type { DB } from "../persistence/db";
import { NO_OPTIONAL_LOCKS, type GitExec } from "./dugite";

/**
 * Each repository's root commit, read once and kept (`repos.root_commit`).
 *
 * Two checkouts with the same root are one project checked out twice
 * (`duplicate-checkouts.ts`). The root is the one the first-parent history
 * reaches: a merged-in unrelated history adds roots of its own, and the
 * first-parent walk keeps them out of the key.
 *
 * The walk is the only part that costs anything, so it runs here, off the
 * sidebar's path, one repository at a time, and only for rows that have never
 * been read. The renderer then pairs repositories in one pass over the list it
 * already holds.
 */
export class RepoRootIndex {
  private running: Promise<void> | null = null;
  private again = new Set<ProfileId>();

  constructor(
    private readonly db: DB,
    private readonly git: GitExec,
    private readonly announce: (profileId: ProfileId, repoIds: string[]) => void,
    private readonly compareDuplicates: (profileId: ProfileId) => Promise<void>
  ) {
    // An empty repository read as '' may have commits now.
    db.prepare("UPDATE repos SET root_commit = NULL WHERE root_commit = ''").run();
  }

  /** Read every unread root in `profileId`. Coalesces: a call while a pass
   *  runs queues one more pass for that profile. */
  fill(profileId: ProfileId): Promise<void> {
    this.again.add(profileId);
    if (this.running !== null) return this.running;
    this.running = (async () => {
      try {
        while (this.again.size > 0) {
          const [next] = this.again;
          this.again.delete(next!);
          await this.fillProfile(next!);
          await this.compareDuplicates(next!);
        }
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private async fillProfile(profileId: ProfileId): Promise<void> {
    const rows = this.db
      .prepare("SELECT id, path FROM repos WHERE profile_id = ? AND root_commit IS NULL")
      .all(profileId) as { id: string; path: string }[];
    if (rows.length === 0) return;
    const write = this.db.prepare("UPDATE repos SET root_commit = ? WHERE id = ?");
    const changed: string[] = [];
    for (const row of rows) {
      const root = await readRootCommit(this.git, row.path);
      // Unreadable (a missing folder, a broken repository): leave NULL and ask
      // again on the next pass rather than remember a guess.
      if (root === undefined) continue;
      write.run(root, row.id);
      if (root !== "") changed.push(row.id);
    }
    if (changed.length > 0) this.announce(profileId, changed);
  }
}

/**
 * The root commit HEAD's first-parent history reaches. `""` for a repository
 * with no commit yet; `undefined` when Git could not answer.
 */
export async function readRootCommit(git: GitExec, cwd: string): Promise<string | undefined> {
  const raw = await git(
    ["rev-list", "--max-parents=0", "--first-parent", "HEAD"],
    cwd,
    NO_OPTIONAL_LOCKS
  );
  if (!raw.ok) return undefined;
  if (raw.value.exitCode !== 0) {
    // An unborn HEAD is "no commits", not a failure.
    const unborn = await git(["rev-parse", "--verify", "--quiet", "HEAD"], cwd, NO_OPTIONAL_LOCKS);
    return unborn.ok && unborn.value.exitCode !== 0 &&
      (await git(["rev-parse", "--git-dir"], cwd, NO_OPTIONAL_LOCKS)).ok
      ? ""
      : undefined;
  }
  const lines = raw.value.stdout.split("\n").map((line) => line.trim()).filter((line) => line !== "");
  return lines[lines.length - 1] ?? "";
}
