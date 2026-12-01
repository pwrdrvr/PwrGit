import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, expect, it } from "vitest";
import { CommandBus } from "../command-bus";
import type { DB } from "../persistence/db";
import { execGitRecords, gitProcessInvocation } from "./dugite";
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
    const db = {
      prepare: () => ({ get: () => ({ path: parent }) })
    } as unknown as DB;
    const bus = new CommandBus();
    registerSubmoduleHandlers(bus, db, systemGit, (args, cwd, options) =>
      execGitRecords(args, cwd, { ...options, env: { ...env, ...options.env } })
    );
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
