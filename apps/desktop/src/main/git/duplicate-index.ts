import { preferredKeeper, type CheckoutRelation } from "@pwrgit/shared";
import type { DB } from "../persistence/db";
import { checkoutRelation } from "./consolidate";
import type { GitExec } from "./dugite";
import { visibleRepoSql } from "./hidden-repos";

type Row = { rootCommit: string; id: string; path: string; worktrees: number };
type Comparison = { reference: string; relation: CheckoutRelation; rootCommit: string };
const snapshots = new WeakMap<DB, Map<string, Map<string, Comparison>>>();

function groups(db: DB, profileId: string, roots?: Set<string>) {
  const rows = db.prepare(`
    WITH candidates AS (
      SELECT r.root_commit AS rootCommit, r.id, r.path,
             count(*) OVER (PARTITION BY r.root_commit) AS copies
      FROM repos r WHERE r.profile_id = ? AND r.root_commit IS NOT NULL
        AND r.root_commit <> '' AND ${visibleRepoSql("r")}
        ${roots ? "AND r.root_commit IN (SELECT value FROM json_each(?))" : ""}
    )
    SELECT rootCommit, id, path,
      (SELECT count(*) FROM worktrees w WHERE w.repo_id = c.id) AS worktrees
    FROM candidates c WHERE copies > 1 ORDER BY rootCommit, id
  `).all(profileId, ...(roots ? [JSON.stringify([...roots])] : [])) as Row[];
  const projects = new Map<string, Row[]>();
  for (const row of rows) {
    const group = projects.get(row.rootCommit) ?? [];
    group.push(row);
    projects.set(row.rootCommit, group);
  }
  return projects;
}

// Compare only duplicates, serially, during background root indexing. Find
// a possible maximal tip, then verify it against every peer (at most 2n-2
// comparisons, even when many forks have been checked out).
export async function indexDuplicateRelations(
  db: DB, git: GitExec, profileId: string, changed?: ReadonlySet<string>
) {
  const profiles = snapshots.get(db) ?? new Map<string, Map<string, Comparison>>();
  snapshots.set(db, profiles);
  const current = profiles.get(profileId);
  const roots = new Set<string>();
  if (changed && current) {
    for (const id of changed) {
      const cached = current.get(id);
      if (cached) roots.add(cached.rootCommit);
    }
    // Targeted changes never introduce new projects. A list change owns
    // membership, and the initial pass may still be queued at startup.
    if (!roots.size) return;
  }
  const next = new Map<string, Comparison>();
  for (const [rootCommit, rows] of groups(db, profileId, roots.size ? roots : undefined)) {
    let reference = rows[0]!;
    const compared = new Map<string, CheckoutRelation>();
    for (const row of rows.slice(1)) {
      const { relation } = await checkoutRelation(git, row.path, reference.path, true);
      if (relation === "contains") {
        compared.clear();
        compared.set(reference.id, "contained");
        reference = row;
      } else compared.set(row.id, relation);
    }
    for (const row of rows) {
      const relation = row === reference ? "identical" : compared.get(row.id)
        ?? (await checkoutRelation(git, row.path, reference.path, true)).relation;
      next.set(row.id, { reference: reference.id, relation, rootCommit });
    }
  }
  if (changed && current) {
    for (const id of changed) current.delete(id);
    for (const [id, comparison] of next) current.set(id, comparison);
  } else profiles.set(profileId, next);
}

export async function duplicateProjects(db: DB, profileId: string, permitted: (path: string) => Promise<boolean>) {
  const snapshot = snapshots.get(db)?.get(profileId);
  const projects = [];
  for (const [rootCommit, rows] of groups(db, profileId)) {
    const visible: Row[] = [];
    for (const row of rows) if (await permitted(row.path)) visible.push(row);
    if (visible.length < 2) continue;
    const reference = visible.find(row => snapshot?.get(row.id)?.reference === row.id) ?? visible[0]!;
    let keeper: Row | null = reference;
    const checkouts = [];
    for (const row of visible) {
      const cached = snapshot?.get(row.id);
      const relation = row === reference ? "identical" : cached?.rootCommit === rootCommit && cached.reference === reference.id ? cached.relation : null;
      if (!relation || relation === "diverged" || relation === "unrelated") keeper = null;
      else if (keeper && preferredKeeper(relation, row, keeper) === row.id) keeper = row;
      checkouts.push({ repoId: row.id, path: row.path, worktrees: row.worktrees, relation });
    }
    // Give the reference a meaningful comparison too, against its first
    // visible peer. Each row names the checkout it is compared to.
    const peer = checkouts.find(row => row.repoId !== reference.id)!;
    const inverse = peer.relation === "contained" ? "contains"
      : peer.relation === "contains" ? "contained" : peer.relation;
    projects.push({
      rootCommit, preferredKeeper: keeper?.id ?? null,
      checkouts: checkouts.map(row => row.repoId === reference.id
        ? { ...row, relation: inverse, comparedToRepoId: peer.repoId }
        : { ...row, comparedToRepoId: reference.id })
    });
  }
  return projects;
}
