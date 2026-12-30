import { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import type { BigIntStats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { err, ok, type PullStashReview, type Result } from "@pwrgit/shared";
import { NO_OPTIONAL_LOCKS, requireExit0, type GitExec } from "./dugite";
import { detectOperation, readOperationState } from "./operation-service";
import { listStashes } from "./stash-service";
import { insideWorktree } from "./worktree-path";

const changed = () => err({
  kind: "git" as const,
  code: "pull_conflicts_changed",
  message: "Couldn’t verify that the pull conflicts are unchanged. Review the files in Changes and stage your resolutions."
});

async function query(git: GitExec, cwd: string, ...args: string[]): Promise<Result<string>> {
  const raw = await git(args, cwd, NO_OPTIONAL_LOCKS);
  if (!raw.ok) return raw;
  const result = requireExit0(raw.value, args);
  return result.ok ? ok(result.value.stdout) : result;
}

// Accept only regular files with base, current and stashed versions. In
// particular, never use a directory or a deletion as a restore pathspec.
function conflictPaths(index: string): string[] {
  const paths: string[] = [];
  const records = index.split("\0");
  if (records.pop() !== "" || records.length % 3 !== 0) return [];
  for (let i = 0; i < records.length; i++) {
    const match = /^100(?:644|755) [a-f0-9]+ ([123])\t(.+)$/.exec(records[i] ?? "");
    const path = match?.[2];
    if (!path || path.includes("\uFFFD") || Number(match?.[1]) !== i % 3 + 1) return [];
    if (i % 3 === 0) paths.push(path);
    else if (paths.at(-1) !== path) return [];
  }
  return paths;
}

function pathInput(paths: string[]): string {
  return paths.join("\0") + "\0";
}

// Reproduce Git's own merge, including its exact conflict markers. Only
// materialize the reviewed files. The temporary repository reads objects
// through an alternate and owns its refs, index and any new objects.
async function replay(
  git: GitExec, cwd: string, review: PullStashReview, index: string, restore: boolean
): Promise<Result<PullStashReview>> {
  const objects = await query(git, cwd, "rev-parse", "--path-format=absolute", "--git-path", "objects");
  if (!objects.ok) return objects;
  const config = ["-c", "core.hooksPath=/dev/null"];
  // Both line endings and marker style affect the bytes being compared.
  for (const key of ["core.autocrlf", "merge.conflictStyle"]) {
    const setting = await git(["config", "--get", key], cwd, NO_OPTIONAL_LOCKS);
    if (!setting.ok) return setting;
    if (setting.value.exitCode === 1) continue;
    if (setting.value.exitCode !== 0) return changed();
    config.push("-c", `${key}=${setting.value.stdout.trim()}`);
  }
  const scratch = await mkdtemp(join(tmpdir(), "pwrgit-pull-check-"));
  const { head, stash, paths } = review;
  const verified = new Map<string, BigIntStats>();
  const run = async (args: string[], input?: string) => {
    const result = await git([...config, ...args], scratch,
      input === undefined ? {} : { input });
    return result.ok && result.value.exitCode === 0;
  };
  try {
    const format = head.length === 64 ? "sha256" : "sha1";
    if (!await run(["init", "--quiet", "--template=", `--object-format=${format}`])) return changed();
    await writeFile(join(scratch, ".git/objects/info/alternates"), objects.value);
    if (!await run(["update-ref", "HEAD", head]) ||
        !await run(["read-tree", head]) ||
        !await run(["checkout-index", "-z", "--stdin"], pathInput(paths))) return changed();
    const applied = await git([...config, "stash", "apply", "--quiet", "--index", stash], scratch);
    if (!applied.ok || applied.value.exitCode !== 1) return changed();
    const reproduced = await query(git, scratch, "ls-files", "-u", "-z");
    if (!reproduced.ok || reproduced.value !== index) return changed();

    const live = await realpath(cwd);
    for (const path of paths) {
      const current = insideWorktree(live, path);
      const expected = insideWorktree(scratch, path);
      if (!current || !expected) return changed();
      const [a, b] = await Promise.all([
        lstat(current, { bigint: true }),
        lstat(expected, { bigint: true })
      ]);
      if (!a.isFile() || !b.isFile() || a.mode !== b.mode || a.size !== b.size ||
          a.size > 8 * 1024 * 1024 || await realpath(current) !== current ||
          !(await readFile(current)).equals(await readFile(expected))) return changed();
      verified.set(current, a);
    }
    const refs = await query(git, cwd, "rev-parse", "--absolute-git-dir", "HEAD", "refs/stash");
    if (!refs.ok) return changed();
    const [gitDir, liveHead, liveStash] = refs.value.trimEnd().split(/\r?\n/);
    if (!gitDir || liveHead !== head || liveStash !== stash || detectOperation(gitDir)) return changed();
    const currentIndex = await query(git, cwd, "ls-files", "-u", "-z");
    if (!currentIndex.ok || currentIndex.value !== index) return changed();
    for (const [file, before] of verified) {
      const after = await lstat(file, { bigint: true });
      if (after.dev !== before.dev || after.ino !== before.ino ||
          after.mode !== before.mode || after.size !== before.size ||
          after.ctimeNs !== before.ctimeNs || after.mtimeNs !== before.mtimeNs) return changed();
    }
    if (restore) {
      const result = await replaceConflicts(git, live, gitDir, scratch, review, index);
      if (!result.ok) return result;
    }
    return ok(review);
  } catch {
    return changed();
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Explicit review only. A matching patch or a stash label alone cannot prove
 * the saved work was already included in the checked-out history. */
async function verifyPullStash(
  git: GitExec, cwd: string, approved: PullStashReview | null
): Promise<Result<PullStashReview>> {
  const state = await readOperationState(git, cwd);
  if (!state.ok) return state;
  if (state.value.operation !== null || state.value.conflictCount === 0) return changed();
  const entries = await listStashes(git, cwd, { newestOnly: true });
  if (!entries.ok) return entries;
  const entry = entries.value[0];
  if (entry?.kind !== "pwrgit-pull-recovery") {
    return err({ kind: "git", code: "no_pull_stash", message: "The latest stash isn’t a Pull recovery copy. Resolve each conflict and stage the file." });
  }
  const stash = entry.hash;
  const trees = await query(git, cwd, "rev-parse", "HEAD", `${stash}^{tree}`, `${stash}^1^{tree}`, `${stash}^2^{tree}`);
  if (!trees.ok) return trees;
  const [head, saved, base, staged] = trees.value.trim().split(/\r?\n/);
  const untracked = await query(git, cwd, "ls-tree", "-z", `${stash}^3`);
  if (!head || !saved || !base || base !== staged || !untracked.ok || untracked.value !== "") {
    return err({ kind: "git", code: "pull_stash_extra_work", message: "Couldn’t rule out staged or untracked work in the stash. Review it in Stashes." });
  }
  // An undo can match an older tree without the pull having integrated it.
  // Only count descendants of the pre-pull commit on the way to HEAD.
  const history = await query(git, cwd, "log", "-1024", "--no-show-signature", "--format=%H %T",
    "--ancestry-path", `${entry.baseHash}..${head}`);
  if (!history.ok) return history;
  const includedCommit = history.value.split(/\r?\n/).find(line => line.endsWith(" " + saved))?.split(" ")[0];
  if (!includedCommit) {
    return err({ kind: "git", code: "pull_stash_not_in_history", message: "No exact match for the saved files in recent incoming commits. Review the stash and resolve conflicts manually." });
  }
  const index = await query(git, cwd, "ls-files", "-u", "-z");
  if (!index.ok) return index;
  const paths = conflictPaths(index.value);
  if (paths.length !== state.value.conflictCount) return changed();
  const review = { head, stash, includedCommit, paths };
  if (approved !== null && !isDeepStrictEqual(approved, review)) return changed();
  return replay(git, cwd, review, index.value, approved !== null);
}

export function checkPullStash(git: GitExec, cwd: string): Promise<Result<PullStashReview>> {
  return verifyPullStash(git, cwd, null);
}

export async function restorePullStashConflicts(
  git: GitExec, cwd: string, review: PullStashReview
): Promise<Result<null>> {
  if (!review) return changed();
  const result = await verifyPullStash(git, cwd, review);
  return result.ok ? ok(null) : result;
}

type CapturedFile = { live: string; original: string; incoming: string; replayed: string };

async function stillMatches({ original, replayed }: CapturedFile): Promise<boolean> {
  const [a, b] = await Promise.all([lstat(original), lstat(replayed)]);
  return a.isFile() && a.mode === b.mode && a.size === b.size &&
    (await readFile(original)).equals(await readFile(replayed));
}

// Never give Git permission to overwrite a working file. Render HEAD privately,
// rename the actual originals out of the way and verify what we captured. A
// concurrent editor creating a new file wins over link(), which cannot replace it.
async function replaceConflicts(
  git: GitExec, cwd: string, gitDir: string, scratch: string, review: PullStashReview, index: string
): Promise<Result<null>> {
  const root = await mkdtemp(join(gitDir, "pwrgit-pull-"));
  const prepared = join(root, "incoming");
  const backups = join(root, "originals");
  const captured: CapturedFile[] = [];
  let keep = false;
  const input = pathInput(review.paths);
  const args = ["--literal-pathspecs", "restore", `--source=${review.head}`,
    "--pathspec-from-file=-", "--pathspec-file-nul"];
  try {
    await mkdir(prepared);
    const render = await git([`--work-tree=${prepared}`, ...args, "--worktree"], cwd, { input });
    if (!render.ok) return render;
    if (render.value.exitCode !== 0) return changed();
    const current = await query(git, cwd, "ls-files", "-u", "-z");
    if (!current.ok || current.value !== index || detectOperation(gitDir)) return changed();

    const files: CapturedFile[] = [];
    for (const path of review.paths) {
      const live = insideWorktree(cwd, path);
      const original = insideWorktree(backups, path);
      const incoming = insideWorktree(prepared, path);
      const replayed = insideWorktree(scratch, path);
      if (!live || !original || !incoming || !replayed || await realpath(live) !== live ||
          !(await lstat(live)).isFile() || !(await lstat(incoming)).isFile()) return changed();
      await mkdir(dirname(original), { recursive: true });
      files.push({ live, original, incoming, replayed });
    }
    // Confirm hard-link support before moving any originals (e.g. exFAT).
    const first = files[0];
    if (!first) return changed();
    await link(first.incoming, join(root, "link-test"));
    for (const file of files) {
      await rename(file.live, file.original);
      captured.push(file);
      if (!await stillMatches(file)) throw new Error("Conflict edited");
    }
    for (const file of captured) await link(file.incoming, file.live);
    // Only the index changes here. An edit to a newly published file remains
    // unstaged, and an editor holding the old inode can still write the backup.
    const stage = await git([...args, "--staged"], cwd, { input });
    if (!stage.ok || stage.value.exitCode !== 0) throw new Error("Index update failed");
    for (const file of captured) {
      if (!await stillMatches(file)) throw new Error("Original changed during restore");
    }
    return ok(null);
  } catch {
    // Restore missing paths without overwriting anything published or saved
    // in the meantime. Keep the originals if any path has another occupant.
    for (const file of captured) {
      try {
        await link(file.original, file.live);
      } catch {
        keep = true;
      }
    }
    return keep ? err({
      kind: "git",
      code: "pull_restore_incomplete",
      message: `Review Changes before retrying. Original files are in ${backups}.`
    }) : changed();
  } finally {
    if (!keep) await rm(root, { recursive: true, force: true });
  }
}
