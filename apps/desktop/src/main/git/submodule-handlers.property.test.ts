import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, expect, it } from "vitest";
import { CommandBus } from "../command-bus";
import type { DB } from "../persistence/db";
import { execGitRecords, gitProcessInvocation, type GitExec } from "./dugite";
import { registerSubmoduleHandlers } from "./submodule-handlers";
import { createSystemGit } from "./test-support/system-git";

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "PwrGit Test",
  GIT_AUTHOR_EMAIL: "test@pwrgit.com",
  GIT_AUTHOR_DATE: "2025-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "PwrGit Test",
  GIT_COMMITTER_EMAIL: "test@pwrgit.com",
  GIT_COMMITTER_DATE: "2025-01-01T00:00:00Z",
  GIT_ALLOW_PROTOCOL: "file"
};

function git(path: string, ...args: string[]): string {
  const invocation = gitProcessInvocation(["-c", "maintenance.auto=false", ...args], path);
  return execFileSync("git", invocation.args, {
    cwd: invocation.processCwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  }).trimEnd();
}

const submodulePath = "modules/codec";
const systemGit = createSystemGit({ env });
let root: string;

function setupBus(parent: string, git: GitExec, gitEnv: NodeJS.ProcessEnv): CommandBus {
  const db = {
    prepare: () => ({ get: () => ({ path: parent }) })
  } as unknown as DB;
  const bus = new CommandBus();
  registerSubmoduleHandlers(bus, db, git, (args, cwd, options) =>
    execGitRecords(args, cwd, { ...options, env: { ...gitEnv, ...options.env } })
  );
  return bus;
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "pwrgit-submodule-oracle-"));
  git(root, "init", "-q", "-b", "main", "source");
  git(join(root, "source"), "commit", "-q", "--allow-empty", "-m", "codec");
  git(root, "init", "-q", "-b", "main", "template");
  const template = join(root, "template");
  git(template, "submodule", "add", "-q", join(root, "source"), submodulePath);
  git(template, "commit", "-qm", "record codec");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

type Operation = "deinit" | "update";

async function replay(
  repoName: string,
  enclosingRepo: boolean,
  operations: readonly Operation[]
): Promise<void> {
  const fixture = mkdtempSync(join(root, "replay-"));
  try {
    const parent = join(fixture, repoName);
    const child = join(parent, submodulePath);
    cpSync(join(root, "template"), parent, { recursive: true });
    if (enclosingRepo) {
      const enclosing = join(parent, "modules");
      git(enclosing, "init", "-q", "-b", "enclosing");
      git(enclosing, "commit", "-q", "--allow-empty", "-m", "unrelated");
    }
    const bus = setupBus(parent, systemGit, env);
    const [pinnedCommit, indexCommit] = git(
      parent, "rev-parse", `HEAD:${submodulePath}`, `:${submodulePath}`
    ).split(/\r?\n/);
    const retainedGitDir = resolve(
      parent, git(parent, "rev-parse", "--git-path", `modules/${submodulePath}`)
    );

    // Git reports an empty checkout with '-' even when a repository above it
    // would make an unqualified 'git status' from that directory succeed.
    async function checkCheckout(): Promise<void> {
      const status = git(parent, "submodule", "status", "--", submodulePath);
      expect(status).toMatch(/^[ +U-][0-9a-f]+ /);
      const initialized = !status.startsWith("-");
      const expectedState = initialized
        ? "checked_out"
        : existsSync(retainedGitDir) ? "deinitialized" : "uninitialized";
      const expectedCommit = initialized ? git(child, "rev-parse", "HEAD") : undefined;
      const result = await bus.dispatch("submodules:list", { worktreeId: "fixture" });
      if (!result.ok) throw new Error(result.error.message);
      expect(result.value.submodules).toHaveLength(1);
      const [row] = result.value.submodules;
      expect(row).toMatchObject({ path: submodulePath, pinnedCommit, indexCommit });
      expect({
        checkoutState: row?.checkoutState,
        checkedOutCommit: row?.checkedOutCommit
      }).toEqual({
        checkoutState: expectedState,
        checkedOutCommit: expectedCommit
      });
    }

    await checkCheckout();
    for (const operation of operations) {
      const flags = operation === "update" ? ["--init"] : [];
      git(parent, "submodule", operation, "-q", ...flags, "--", submodulePath);
      await checkCheckout();
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
}

const colonPathSupported = process.platform !== "win32";

it("reports a deinitialized submodule separately from its enclosing repository", async () => {
  await replay("project", true, ["deinit"]);
});

it.skipIf(!colonPathSupported)("reports a deinitialized submodule below a parent path containing a colon", async () => {
  await replay("project:demo", false, ["deinit"]);
});

it("rejects the enclosing repository when a child has an invalid .git directory", async () => {
  const parent = join(root, "invalid-child");
  const child = join(parent, submodulePath);
  cpSync(join(root, "template"), parent, { recursive: true });
  git(parent, "submodule", "deinit", "-q", "--", submodulePath);
  mkdirSync(join(child, ".git"));
  expect(git(child, "rev-parse", "--show-prefix")).toBe(`${submodulePath}/`);

  const result = await setupBus(parent, systemGit, env)
    .dispatch("submodules:list", { worktreeId: "fixture" });
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.submodules[0]).toMatchObject({ checkoutState: "not_repository" });
  expect(result.value.submodules[0]?.checkedOutCommit).toBeUndefined();
});

it("honors Git's ownership check and the child's safe.directory exception", async () => {
  const parent = join(realpathSync.native(root), "ownership");
  const child = join(parent, submodulePath);
  cpSync(join(root, "template"), parent, { recursive: true });
  const pinned = git(parent, "rev-parse", `HEAD:${submodulePath}`);
  // Ask Git to exercise its ownership checks without requiring another OS user.
  const ownershipEnv = {
    ...env,
    LC_ALL: "C",
    GIT_TEST_ASSUME_DIFFERENT_OWNER: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: parent,
    GIT_CONFIG_KEY_1: "safe.directory",
    GIT_CONFIG_VALUE_1: child
  };
  const ownershipGit = createSystemGit({ env: ownershipEnv });
  const native = await ownershipGit(["status", "--porcelain"], child);
  expect(native).toMatchObject({
    ok: true,
    value: { exitCode: 128, stderr: expect.stringContaining("dubious ownership") }
  });

  const childCommands: string[][] = [];
  const bus = setupBus(parent, (args, cwd, options) => {
    if (cwd === child) childCommands.push(args);
    return ownershipGit(args, cwd, options);
  }, ownershipEnv);
  const request = { worktreeId: "fixture" };
  const rejected = await bus.dispatch("submodules:list", request);
  if (!rejected.ok) throw new Error(rejected.error.message);
  expect(rejected.value.submodules).toHaveLength(1);
  expect(rejected.value.submodules[0]).toMatchObject({
    path: submodulePath,
    pinnedCommit: pinned,
    checkoutState: "not_repository"
  });
  expect(rejected.value.submodules[0]?.checkedOutCommit).toBeUndefined();
  expect(childCommands.map(([command]) => command)).not.toContain("status");

  // Include the child's protected config entry on the next refresh.
  ownershipEnv.GIT_CONFIG_COUNT = "2";
  await expect(bus.dispatch("submodules:list", request)).resolves.toMatchObject({
    ok: true,
    value: {
      submodules: [{ checkoutState: "checked_out", checkedOutCommit: pinned }]
    }
  });
});

it("matches Git's checkout identity through deinit and update", async () => {
  const repoNames = ["project", "project demo"];
  if (colonPathSupported) repoNames.push("project:demo");
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(...repoNames),
      fc.boolean(),
      fc.array(fc.constantFrom<Operation>("deinit", "update"), { maxLength: 2 }),
      replay
    ),
    { numRuns: 6 }
  );
});
