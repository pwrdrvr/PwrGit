import type { RemoteTagMode, RemoteTagVisibility } from "@pwrgit/shared";
import type { DB } from "../persistence/db";

/**
 * A remote's Tags setting (Show / Hide / Don't fetch) and the rule for which
 * local tags are that remote's. Git keeps one `refs/tags/*` for every remote,
 * so provenance is worked out from PwrGit's stored listings (`remote_tags`).
 * Design: `design/Upstream Tags After Moving On - UX Review.dc.html`.
 */

type ListedObject = { objectId: string };

/**
 * The local tags that are a hidden remote's, each with that remote.
 *
 * A local tag is a remote's when the published remote's last successful
 * listing lacks its name AND that remote lists it at the same object.
 * Everything else stays visible:
 * - nothing at all while the publisher has no successful listing (`null`):
 *   "origin lacks it" is unknown, so hiding would risk the user's own tags;
 * - a tag the publisher lists, at any object (it is published here too);
 * - a tag no remote lists (the user's own, not pushed yet);
 * - a tag the hidden remote lists at a different object (not that tag);
 * - a hidden remote that never listed successfully (`null`);
 * - the publisher itself, which cannot be hidden.
 * The first hidden remote (in the map's order) that matches names the tag.
 */
export function hiddenRemoteTags(
  local: Iterable<{ name: string; objectId: string }>,
  publisher: string | null,
  published: ReadonlyMap<string, ListedObject> | null,
  hiddenListings: ReadonlyMap<string, ReadonlyMap<string, ListedObject> | null>
): Map<string, string> {
  const hidden = new Map<string, string>();
  if (published === null) return hidden;
  const listings = [...hiddenListings].filter(
    (entry): entry is [string, ReadonlyMap<string, ListedObject>] =>
      entry[0] !== publisher && entry[1] !== null
  );
  if (listings.length === 0) return hidden;
  for (const tag of local) {
    if (published.has(tag.name)) continue;
    for (const [remote, listing] of listings) {
      if (listing.get(tag.name)?.objectId === tag.objectId) {
        hidden.set(tag.name, remote);
        break;
      }
    }
  }
  return hidden;
}

type VisibilityRow = { remote: string; mode: RemoteTagMode; auto: number; tag_opt_set: number };

const toVisibility = (row: VisibilityRow): RemoteTagVisibility => ({
  mode: row.mode,
  auto: row.auto !== 0,
  tagOptSetByPwrGit: row.tag_opt_set !== 0
});

/** Every stored setting for the repository, by remote. No row means Show. */
export function readTagVisibility(db: DB, repoId: string): Map<string, RemoteTagVisibility> {
  const rows = db
    .prepare("SELECT remote, mode, auto, tag_opt_set FROM remote_tag_visibility WHERE repo_id = ?")
    .all(repoId) as VisibilityRow[];
  return new Map(rows.map((row) => [row.remote, toVisibility(row)]));
}

/** The remotes whose tags are hidden (Hide or Don't fetch), in name order. */
export function hidingRemotes(
  visibility: ReadonlyMap<string, RemoteTagVisibility>,
  configured: readonly string[]
): { remote: string; mode: "hide" | "skip"; auto: boolean }[] {
  return [...visibility]
    .filter(([remote, value]) => value.mode !== "show" && configured.includes(remote))
    .map(([remote, value]) => ({ remote, mode: value.mode as "hide" | "skip", auto: value.auto }))
    .sort((a, b) => a.remote.localeCompare(b.remote));
}

export function writeTagVisibility(
  db: DB,
  repoId: string,
  remote: string,
  value: RemoteTagVisibility
): void {
  db.prepare(
    `INSERT INTO remote_tag_visibility (repo_id, remote, mode, auto, tag_opt_set)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(repo_id, remote) DO UPDATE SET
       mode = excluded.mode, auto = excluded.auto, tag_opt_set = excluded.tag_opt_set`
  ).run(repoId, remote, value.mode, value.auto ? 1 : 0, value.tagOptSetByPwrGit ? 1 : 0);
}

export function clearTagVisibility(db: DB, repoId: string, remote: string): void {
  db.prepare("DELETE FROM remote_tag_visibility WHERE repo_id = ? AND remote = ?").run(repoId, remote);
}

/**
 * A remote renamed in place (same repository behind it): its setting follows
 * the name, as Git moves `remote.<name>.tagOpt` with it. A setting already
 * under the new name is replaced.
 */
export function renameTagVisibility(db: DB, repoId: string, from: string, to: string): void {
  if (from === to) return;
  db.transaction(() => {
    clearTagVisibility(db, repoId, to);
    db.prepare("UPDATE remote_tag_visibility SET remote = ? WHERE repo_id = ? AND remote = ?").run(to, repoId, from);
  })();
}

/**
 * The moved-on answer, applied to the source remote. Moving on hides the
 * source's tags only when the remote has no setting at all, so a setting the
 * user picked always wins. Changing the answer back ends a hide the answer
 * made, and nothing else. Returns true when the stored setting changed.
 */
export function noteMovedOn(db: DB, repoId: string, remote: string, movedOn: boolean): boolean {
  const current = readTagVisibility(db, repoId).get(remote);
  if (movedOn) {
    if (current !== undefined) return false;
    writeTagVisibility(db, repoId, remote, { mode: "hide", auto: true, tagOptSetByPwrGit: false });
    return true;
  }
  if (current === undefined || !current.auto) return false;
  clearTagVisibility(db, repoId, remote);
  return true;
}
