import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bulkSyncRepositories, type BulkSyncRepoInput } from "./bulk-sync";
import type { GitExec } from "./dugite";
import { createSystemGit } from "./test-support/system-git";

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  LC_ALL: "C",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test"
};
const systemGit = createSystemGit({ env });
const upper = "team/faster-CI";
const lower = "team/faster-ci";
const tracked = (branch: string) => `refs/remotes/upstream/${branch}`;
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], {
    cwd: tmpdir(), env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
  }).trim();

let root: string;
let count = 0;
let remote: string;
let publisher: string;
let base: string;
let main: string;
let upperTip: string;
let lowerTip: string;
let caseInsensitive: boolean;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "pwrgit-bulk-ref-cases-"));
  writeFileSync(join(root, "CaseProbe"), "");
  caseInsensitive = existsSync(join(root, "caseprobe"));
  remote = join(root, "remote.git");
  publisher = join(root, "publisher");
  git(root, "init", "--bare", "-b", "main", remote);
  git(root, "clone", remote, publisher);
  git(publisher, "commit", "--allow-empty", "-m", "base");
  base = git(publisher, "rev-parse", "HEAD");
  git(publisher, "push", "origin", "main");
  const commit = (message: string) => git(
    publisher, "commit-tree", `${base}^{tree}`, "-p", base, "-m", message
  );
  main = commit("advance main");
  upperTip = commit("upper branch");
  lowerTip = commit("lower branch");
  const temporary = "refs/heads/team/temporary-lower";
  git(publisher, "push", "origin", `${main}:refs/heads/main`, `${upperTip}:refs/heads/${upper}`, `${lowerTip}:${temporary}`);
  // Both names are stored in one file, so the bare remote can advertise
  // distinct tips even on a case-insensitive filesystem. The order stays
  // sorted when team/temporary-lower becomes team/faster-ci.
  git(remote, "pack-refs", "--all");
  const packed = join(remote, "packed-refs");
  writeFileSync(packed, readFileSync(packed, "utf8").replace(temporary, `refs/heads/${lower}`));
  expect(git(remote, "show-ref", "--verify", `refs/heads/${upper}`)).toContain(upperTip);
  expect(git(remote, "show-ref", "--verify", `refs/heads/${lower}`)).toContain(lowerTip);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function checkout(url = remote) {
  const path = join(root, `local-${count++}`);
  git(root, "-c", "init.defaultRefFormat=files", "init", "-b", "main", path);
  git(path, "remote", "add", "upstream", url);
  git(path, "fetch", "--no-tags", "upstream", base);
  git(path, "update-ref", "refs/heads/main", base);
  git(path, "update-ref", tracked("main"), base);
  git(path, "update-ref", tracked("stale"), base);
  git(path, "branch", "--set-upstream-to=upstream/main");
  git(path, "update-ref", "refs/heads/user-saved", base);
  const input: BulkSyncRepoInput = {
    id: path, name: "Example", path, worktrees: [{ id: path, branch: "main", path }]
  };
  return { path, input };
}

describe("bulk sync with case-distinct refs, with Git as the oracle", () => {
  it.each(["fetch", "soft-pull"] as const)("syncs main during %s without choosing either colliding tip", async (mode) => {
    const { path, input } = checkout();
    git(path, "update-ref", tracked(upper), base);
    const topic = join(root, `topic-${count}`);
    git(path, "worktree", "add", "-b", "topic", topic);
    git(topic, "config", "branch.topic.remote", "upstream");
    git(topic, "config", "branch.topic.merge", `refs/heads/${lower}`);
    input.worktrees.push({ id: topic, branch: "topic", path: topic });

    const leftover = join(root, `leftover-${count}`);
    if (mode === "soft-pull") {
      // This tracking ref is absent from the remote and would tempt a
      // fast-forward if a partial fetch marked the whole remote fresh.
      const staleTip = git(path, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "old remote work");
      git(path, "update-ref", tracked("stale"), staleTip);
      git(path, "worktree", "add", "-b", "leftover", leftover);
      git(leftover, "branch", "--set-upstream-to=upstream/stale");
      input.worktrees.push({ id: leftover, branch: "leftover", path: leftover });
    }
    const stale = git(path, "rev-parse", tracked("stale"));

    if (caseInsensitive) {
      const raw = await systemGit(["fetch", "--atomic", "--prune", "upstream"], path);
      expect(raw).toMatchObject({ ok: true, value: {
        stderr: expect.stringMatching(/cannot lock ref.*faster-ci\.lock.*File exists/)
      } });
      if (raw.ok) expect(raw.value.exitCode).not.toBe(0);
      expect(git(path, "rev-parse", tracked("main"))).toBe(base);
      expect(git(path, "rev-parse", tracked("stale"))).toBe(stale);
      expect(existsSync(join(path, ".git", `${tracked(lower)}.lock`))).toBe(false);
    }

    const summary = await bulkSyncRepositories(systemGit, [input], { operationId: mode, mode });
    expect(git(path, "rev-parse", tracked("main"))).toBe(main);
    expect(git(path, "rev-parse", "HEAD")).toBe(mode === "soft-pull" ? main : base);
    expect(git(path, "rev-parse", "refs/heads/user-saved")).toBe(base);
    const result = summary.results[0]!;
    if (caseInsensitive) {
      expect(result.outcome).toBe("partial");
      expect(result.remotes[0]).toMatchObject({ outcome: "fetched", heldBackBranches: [upper, lower] });
      expect(git(path, "for-each-ref", "--format=%(refname) %(objectname)", tracked(upper), tracked(lower)))
        .toBe(`${tracked(upper)} ${base}`);
      expect(git(path, "rev-parse", tracked("stale"))).toBe(stale);
      expect(git(topic, "rev-parse", "HEAD")).toBe(base);
      if (mode === "soft-pull") {
        expect(result.worktrees[1]).toMatchObject({ outcome: "skipped", reason: "ref_case_collision" });
        expect(result.worktrees[2]).toMatchObject({ outcome: "skipped", reason: "upstream_not_fetched" });
        expect(git(leftover, "rev-parse", "HEAD")).toBe(base);
      }
    } else {
      expect(result.remotes[0]).toEqual({ outcome: "fetched", remote: "upstream" });
      expect(git(path, "rev-parse", tracked(upper))).toBe(upperTip);
      expect(git(path, "rev-parse", tracked(lower))).toBe(lowerTip);
      if (mode === "soft-pull") expect(git(topic, "rev-parse", "HEAD")).toBe(lowerTip);
    }
  });

  it("fetches both spellings on reftable", async () => {
    const path = join(root, `reftable-${count++}`);
    expect(await systemGit(["init", "--ref-format=reftable", "-b", "main", path], root))
      .toMatchObject({ ok: true, value: { exitCode: 0 } });
    expect(await systemGit(["remote", "add", "upstream", remote], path))
      .toMatchObject({ ok: true, value: { exitCode: 0 } });
    const input = { id: path, path, name: "Example", worktrees: [] };
    const summary = await bulkSyncRepositories(systemGit, [input], { operationId: "reftable", mode: "fetch" });
    expect(summary.results[0]?.remotes[0]).toEqual({ remote: "upstream", outcome: "fetched" });
    const refs = await systemGit(["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes"], path);
    expect(refs).toMatchObject({ ok: true, value: { stdout: expect.stringContaining(`${tracked(upper)} ${upperTip}`) } });
    expect(refs).toMatchObject({ ok: true, value: { stdout: expect.stringContaining(`${tracked(lower)} ${lowerTip}`) } });
  });

  it("preserves a local spelling when only its opposite case is advertised", async () => {
    const single = join(root, "only-lower.git");
    git(root, "clone", "--bare", "--single-branch", "--branch", "main", remote, single);
    git(publisher, "push", single, `${lowerTip}:refs/heads/${lower}`);
    const { path, input } = checkout(single);
    git(path, "update-ref", tracked(upper), base);
    git(path, "pack-refs", "--all");
    git(path, "config", "core.ignoreCase", String(!caseInsensitive));
    const summary = await bulkSyncRepositories(systemGit, [input], { operationId: "alias", mode: "fetch" });
    expect(git(path, "rev-parse", tracked("main"))).toBe(main);
    if (caseInsensitive) {
      expect(git(path, "rev-parse", tracked(upper))).toBe(base);
      expect(summary.results[0]?.remotes[0]?.heldBackBranches).toEqual([lower]);
    } else {
      expect(git(path, "rev-parse", tracked(lower))).toBe(lowerTip);
      expect(summary.results[0]?.remotes[0]?.heldBackBranches).toBeUndefined();
    }
  });

  it("reviews refs created by another client while waiting for the advertisement", async () => {
    const single = join(root, "concurrent-local.git");
    git(root, "clone", "--bare", "--single-branch", "--branch", "main", remote, single);
    git(publisher, "push", single, `${lowerTip}:refs/heads/${lower}`);
    const { path, input } = checkout(single);
    let changed = false;
    const sync: GitExec = async (args, cwd, options) => {
      const result = await systemGit(args, cwd, options);
      if (!changed && args[0] === "ls-remote") {
        git(path, "update-ref", tracked(upper), base);
        changed = true;
      }
      return result;
    };
    const summary = await bulkSyncRepositories(sync, [input], { operationId: "local-race", mode: "soft-pull" });
    expect(git(path, "rev-parse", "HEAD")).toBe(main);
    if (caseInsensitive) {
      expect(changed).toBe(true);
      expect(git(path, "for-each-ref", "--format=%(refname) %(objectname)", tracked(upper)))
        .toBe(`${tracked(upper)} ${base}`);
      expect(summary.results[0]?.remotes[0]?.heldBackBranches).toEqual([lower]);
    }
  });

  it("keeps the advertised tip when the publisher adds an alias after preflight", async () => {
    const single = join(root, "concurrent-remote.git");
    git(root, "clone", "--bare", "--single-branch", "--branch", "main", remote, single);
    git(publisher, "push", single, `${lowerTip}:refs/heads/temp-tip`);
    git(single, "pack-refs", "--all");
    const { path, input } = checkout(single);
    git(path, "fetch", "upstream", "main");
    const fetchHead = readFileSync(join(path, ".git", "FETCH_HEAD"), "utf8");
    const topic = join(root, `late-alias-${count}`);
    git(path, "worktree", "add", "-b", "late-alias", topic);
    git(topic, "config", "branch.late-alias.remote", "upstream");
    git(topic, "config", "branch.late-alias.merge", "refs/heads/MAIN");
    input.worktrees.push({ id: topic, branch: "late-alias", path: topic });
    let changed = false;
    const sync: GitExec = async (args, cwd, options) => {
      const result = await systemGit(args, cwd, options);
      if (!changed && args[0] === "ls-remote") {
        // Introduce MAIN with a different tip. Keep the packed inventory
        // sorted so the remote can represent both names on every filesystem.
        const packed = join(single, "packed-refs");
        const [header, ...refs] = readFileSync(packed, "utf8").trimEnd().split("\n");
        const added = `${lowerTip} refs/heads/MAIN`;
        writeFileSync(packed, [header, added, ...refs, ""].join("\n"));
        changed = true;
      }
      return result;
    };
    const summary = await bulkSyncRepositories(sync, [input], { operationId: "remote-race", mode: "soft-pull" });
    expect(git(path, "rev-parse", tracked("main"))).toBe(main);
    expect(git(path, "rev-parse", "HEAD")).toBe(main);
    if (caseInsensitive) {
      expect(changed).toBe(true);
      expect(readFileSync(join(path, ".git", "FETCH_HEAD"), "utf8")).toBe(fetchHead);
      expect(summary.results[0]?.remotes[0]?.outcome).toBe("fetched");
      expect(git(path, "for-each-ref", "--format=%(refname)", tracked("MAIN"))).toBe("");
      expect(git(topic, "rev-parse", "HEAD")).toBe(base);
      expect(summary.results[0]?.worktrees[1]).toMatchObject({ outcome: "skipped", reason: "no_upstream" });
    }
  });

  it("prunes against the reviewed tip and preserves a concurrent tracking-ref update", async () => {
    const single = join(root, "prune-race.git");
    git(root, "clone", "--bare", "--single-branch", "--branch", "main", remote, single);
    const { path, input } = checkout(single);
    if (!caseInsensitive) return; // The leased prune applies to the guarded files path.
    const newer = git(path, "commit-tree", `${base}^{tree}`, "-p", base, "-m", "updated elsewhere");
    const topic = join(root, `prune-topic-${count}`);
    git(path, "worktree", "add", "-b", "prune-topic", topic);
    git(topic, "branch", "--set-upstream-to=upstream/stale");
    input.worktrees.push({ id: topic, branch: "prune-topic", path: topic });
    const sync: GitExec = async (args, cwd, options) => {
      if (args[0] === "fetch") git(path, "update-ref", tracked("stale"), newer, base);
      return systemGit(args, cwd, options);
    };
    const summary = await bulkSyncRepositories(sync, [input], { operationId: "prune-race", mode: "soft-pull" });
    expect(git(path, "for-each-ref", "--format=%(objectname)", tracked("stale"))).toBe(newer);
    expect(git(path, "rev-parse", "HEAD")).toBe(main);
    expect(git(topic, "rev-parse", "HEAD")).toBe(base);
    expect(summary.results[0]?.remotes[0]).toMatchObject({ outcome: "fetched", reason: "prune_failed" });
  });

  it("leaves a genuine Git lock in place and reports a fetch failure", async () => {
    const unambiguous = join(root, "unambiguous.git");
    git(root, "clone", "--bare", "--single-branch", "--branch", "main", remote, unambiguous);
    const { path, input } = checkout(unambiguous);
    const child = spawn("git", ["-C", path, "update-ref", "--stdin"], { cwd: tmpdir(), env });
    const closed = once(child, "close");
    child.stdin.write(`start\nupdate ${tracked("main")} ${base} ${base}\nprepare\n`);
    try {
      let output = "";
      for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
        output += chunk.toString();
        if (output.includes("prepare: ok")) break;
      }
      expect(output).toContain("prepare: ok");
      const lock = join(path, ".git", `${tracked("main")}.lock`);
      const before = statSync(lock);
      const calls: string[][] = [];
      const exec: GitExec = (args, cwd, options) => {
        calls.push(args);
        return systemGit(args, cwd, options);
      };
      const summary = await bulkSyncRepositories(exec, [input], { operationId: "lock", mode: "fetch" });
      expect(summary.results[0]?.remotes[0]).toMatchObject({ outcome: "failed", reason: "fetch_failed" });
      expect(calls.filter((args) => args[0] === "fetch")).toHaveLength(1);
      expect(statSync(lock).ino).toBe(before.ino);
      expect(git(path, "rev-parse", tracked("main"))).toBe(base);
    } finally {
      child.stdin.end("abort\n");
      await closed;
    }
  });
});
