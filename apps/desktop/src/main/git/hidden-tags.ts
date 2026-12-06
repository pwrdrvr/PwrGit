import { ok, TAG_PAGE_MAX, TAG_PREVIEW, type RepoRefs, type Result } from "@pwrgit/shared";
import type { DB } from "../persistence/db";
import type { GitExec } from "./dugite";
import { listTagPage } from "./git-service";
import { readLocalTagRefs, readRemoteConfig, tagSourcesFor } from "./tag-sources";
import { readTagVisibility } from "./tag-visibility";

/**
 * `repo:refs` with each remote's Tags setting applied: the setting and
 * `tagOpt` on every remote, and a hidden remote's tags left out of the
 * sidebar's preview rows and count (`hiddenTags` says how many, and whose).
 * A repository with no setting is returned as it came, with no Git run.
 */
export async function applyTagVisibility(
  git: GitExec,
  db: DB,
  repoId: string,
  cwd: string,
  refs: RepoRefs
): Promise<Result<RepoRefs>> {
  const visibility = readTagVisibility(db, repoId);
  if (visibility.size === 0) return ok(refs);
  const config = await readRemoteConfig(git, cwd);
  const tagOpts = new Map(
    (config.ok ? config.value : []).map((remote) => [remote.name, remote.tagOpt])
  );
  const remotes = refs.remotes.map((remote) => {
    const setting = visibility.get(remote.name);
    const tagOpt = tagOpts.get(remote.name);
    return {
      ...remote,
      ...(setting === undefined ? {} : { tagVisibility: setting }),
      ...(tagOpt === "--no-tags" ? { tagOpt: "no-tags" as const } : tagOpt === "--tags" ? { tagOpt: "all" as const } : {})
    };
  });
  const names = refs.remotes.map((remote) => remote.name);
  const store = tagSourcesFor(db).store;
  if (store.hidingRemotes(repoId, names).length === 0) return ok({ ...refs, remotes });
  const local = await readLocalTagRefs(git, cwd);
  // Tags are decoration: a refs/tags read that fails shows them all.
  if (!local.ok) return ok({ ...refs, remotes });
  const hidden = store.hidden(repoId, names, local.value.tags);
  if (hidden.size === 0) return ok({ ...refs, remotes });
  let preview = refs.previewTags.filter((tag) => !hidden.has(tag.name));
  // The preview is the newest few: hidden rows among them leave gaps that
  // the next visible tags fill.
  if (preview.length < refs.previewTags.length) {
    const wider = await listTagPage(git, cwd, { limit: Math.min(TAG_PREVIEW + hidden.size, TAG_PAGE_MAX) });
    if (wider.ok) preview = wider.value.rows.filter((tag) => !hidden.has(tag.name));
  }
  const previewTags = preview.slice(0, TAG_PREVIEW);
  // Rows the widening brought in need their moved marks too: `tagMoves` was
  // read for the preview as it came.
  const moves = store.moves(repoId, names, previewTags);
  const { tagMoves: _stale, ...rest } = refs;
  return ok({
    ...rest,
    ...(moves.size === 0 ? {} : { tagMoves: Object.fromEntries(moves) }),
    remotes,
    previewTags,
    tagCount: Math.max(0, refs.tagCount - hidden.size),
    hiddenTags: { count: hidden.size, remotes: [...new Set(hidden.values())].sort() }
  });
}
