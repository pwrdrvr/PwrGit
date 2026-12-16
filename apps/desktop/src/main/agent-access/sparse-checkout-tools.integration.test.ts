import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createPwrGitMcpServer,
  McpPolicyStore,
  PolicyFileAuthorizer
} from "@pwrgit/mcp-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandBus } from "../command-bus";
import { CheckoutCostTracker } from "../git/checkout-cost";
import { RepoIndexer } from "../git/repo-indexer";
import { registerSparseCheckoutHandlers } from "../git/sparse-checkout-handlers";
import { createSystemGit } from "../git/test-support/system-git";
import { WorktreeOperationQueue } from "../git/worktree-operation-queue";
import { openDatabase } from "../persistence/db";
import { ProfileService } from "../profiles/profile-service";
import { createAppBackend } from "./app-backend";

vi.mock("../ipc", () => ({ emitEvent: vi.fn() }));

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function gitFixture(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    cwd: tmpdir(),
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"]
  });
}

function createFixtureRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  gitFixture(dir, ["init", "-q", "-b", "main"]);
  gitFixture(dir, ["config", "user.name", "Test"]);
  gitFixture(dir, ["config", "user.email", "test@example.org"]);
  gitFixture(dir, ["config", "commit.gpgSign", "false"]);
  gitFixture(dir, ["config", "core.autocrlf", "false"]);
  mkdirSync(join(dir, "manifests/p/PwrDrvr"), { recursive: true });
  mkdirSync(join(dir, "manifests/m/Mozilla"), { recursive: true });
  mkdirSync(join(dir, "packages/core"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "root\n");
  writeFileSync(join(dir, ".gitignore"), ".env\n");
  writeFileSync(join(dir, "manifests/p/PwrDrvr/pkg.yaml"), "pwrdrvr\n");
  writeFileSync(join(dir, "manifests/m/Mozilla/pkg.yaml"), "mozilla\n");
  writeFileSync(join(dir, "packages/core/index.ts"), "export const x = 1;\n");
  gitFixture(dir, ["add", "."]);
  gitFixture(dir, ["commit", "-q", "-m", "initial"]);
}

describe("MCP sparse-checkout tools integration", () => {
  it("enforces checkout permissions, repository scope, explicit intent, linked worktree isolation, and two-profile visibility", async () => {
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "pg-mcp-sparse-")));
    tempDirs.push(root);

    const allowedRoot = join(root, "allowed");
    const outsideRoot = join(root, "outside");
    const repoDir = join(allowedRoot, "winget");
    const linkedAllowed = join(allowedRoot, "winget-wt");
    const linkedOutside = join(outsideRoot, "winget-outside-wt");
    const secondProfileRepo = join(outsideRoot, "private-repo");
    mkdirSync(allowedRoot, { recursive: true });
    mkdirSync(outsideRoot, { recursive: true });

    createFixtureRepo(repoDir);
    gitFixture(repoDir, ["worktree", "add", "-q", "-b", "narrow", linkedAllowed]);
    gitFixture(repoDir, ["worktree", "add", "-q", "-b", "external", linkedOutside]);
    createFixtureRepo(secondProfileRepo);

    // Put an ignored .env inside a tracked directory in linkedAllowed to verify explicit opt-in.
    writeFileSync(join(linkedAllowed, "packages/core/.env"), "SECRET=1\n");

    // Symlink inside allowedRoot pointing outside must be blocked by canonical path checks.
    const escapeLink = join(allowedRoot, "escape-link");
    symlinkSync(outsideRoot, escapeLink, "dir");
    const symlinkedOutsideRepo = join(escapeLink, "private-repo");

    const db = openDatabase(":memory:");
    const profiles = new ProfileService(db);
    const firstProfile = profiles.create({
      name: "Work",
      email: "work@example.org",
      roots: [allowedRoot]
    });
    const secondProfile = profiles.create({
      name: "Private",
      email: "private@example.org",
      roots: [outsideRoot]
    });

    const git = createSystemGit();
    const indexer = new RepoIndexer(db, git);
    const bus = new CommandBus();
    const operations = new WorktreeOperationQueue();
    const costTracker = new CheckoutCostTracker();
    const refresher = { refreshWorktree: vi.fn().mockResolvedValue(undefined) };

    const indexedMain = await indexer.indexRepoAt(firstProfile.id, repoDir);
    expect(indexedMain.ok).toBe(true);
    const indexedSecond = await indexer.indexRepoAt(secondProfile.id, secondProfileRepo);
    expect(indexedSecond.ok).toBe(true);
    // Register a row whose stored path is under `allowedRoot` via symlink to `outsideRoot`.
    db.prepare(
      "INSERT INTO repos(id, profile_id, name, path) VALUES ('repo-escape', ?, 'escape', ?)"
    ).run(firstProfile.id, symlinkedOutsideRepo);
    db.prepare(
      "INSERT INTO worktrees(id, repo_id, branch, path, is_primary) VALUES ('wt-escape', 'repo-escape', 'main', ?, 1)"
    ).run(symlinkedOutsideRepo);

    const workRepos = indexer.listRepos(firstProfile.id);
    const repo = workRepos.find((r) => r.name === "winget")!;
    const primaryWt = repo.worktrees.find((w) => w.isPrimary)!;
    const allowedWt = repo.worktrees.find(
      (w) => realpathSync.native(w.path) === linkedAllowed
    )!;
    const outsideWt = repo.worktrees.find(
      (w) => realpathSync.native(w.path) === linkedOutside
    )!;
    const privateRepo = indexer.listRepos(secondProfile.id)[0]!;
    const privateWt = privateRepo.worktrees[0]!;

    registerSparseCheckoutHandlers(bus, db, git, operations, refresher, costTracker);
    const appBackend = createAppBackend(db, profiles, indexer, bus, () => null);

    const policy = new McpPolicyStore(join(root, "policy.json"));
    policy.initialize();

    // 1. Read-only role (`builtin.app-operator`) can inspect/list/plan, CANNOT apply.
    const readerGrant = policy.createNativeSession("Reader", "builtin.app-operator");
    // 2. Scoped writer role (restricted to `allowedRoot`, has `repository.clone`).
    const scopedWriterRole = policy.createRole({
      name: "Scoped sparse writer",
      description: "Read metadata and modify checkouts inside allowedRoot only.",
      permissions: ["repository.metadata.read", "repository.clone"],
      repositoryRoots: [allowedRoot]
    });
    const writerGrant = policy.createSession("Writer", scopedWriterRole.id);

    const readerServer = await createPwrGitMcpServer({
      appBackend,
      authorizer: new PolicyFileAuthorizer(policy.filePath, readerGrant.token)
    });
    const writerServer = await createPwrGitMcpServer({
      appBackend,
      authorizer: new PolicyFileAuthorizer(policy.filePath, writerGrant.token)
    });

    const readerClient = new Client({ name: "reader", version: "1" });
    const writerClient = new Client({ name: "writer", version: "1" });
    const [rc, rs] = InMemoryTransport.createLinkedPair();
    const [wc, ws] = InMemoryTransport.createLinkedPair();

    try {
      await readerServer.mcp.connect(rs);
      await readerClient.connect(rc);
      await writerServer.mcp.connect(ws);
      await writerClient.connect(wc);

      // Reader inspects linkedAllowed and lists top-level dirs.
      const inspected = await readerClient.callTool({
        name: "pwrgit_app_sparse_checkout_inspect",
        arguments: { repoId: repo.id, worktreeId: allowedWt.id }
      });
      expect(inspected.isError, JSON.stringify(inspected.content)).not.toBe(true);
      expect(inspected.structuredContent).toMatchObject({
        mode: "full",
        cones: [],
        siblingWorktreeCount: 2
      });

      const listedDirs = await readerClient.callTool({
        name: "pwrgit_app_sparse_checkout_list_dirs",
        arguments: { repoId: repo.id, worktreeId: allowedWt.id, parentDir: "manifests/p" }
      });
      expect(listedDirs.isError).not.toBe(true);
      expect(listedDirs.structuredContent).toMatchObject({
        entries: [{ path: "manifests/p/PwrDrvr", name: "PwrDrvr" }]
      });

      // Reader plans narrowing linkedAllowed -> manifests/p/PwrDrvr.
      const planned = await readerClient.callTool({
        name: "pwrgit_app_sparse_checkout_plan",
        arguments: {
          repoId: repo.id,
          worktreeId: allowedWt.id,
          action: { kind: "set_cones", directories: ["manifests/p/PwrDrvr"] }
        }
      });
      expect(planned.isError).not.toBe(true);
      const planData = planned.structuredContent as {
        fingerprint: string;
        requiresIgnoredRemovalConfirm: boolean;
      };
      expect(planData.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(planData.requiresIgnoredRemovalConfirm).toBe(true);

      // Reader is DENIED apply (lacks `repository.clone`).
      const deniedApply = await readerClient.callTool({
        name: "pwrgit_app_sparse_checkout_apply",
        arguments: {
          repoId: repo.id,
          worktreeId: allowedWt.id,
          action: { kind: "set_cones", directories: ["manifests/p/PwrDrvr"] },
          expectedFingerprint: planData.fingerprint,
          confirm: true,
          allowIgnoredRemoval: true
        }
      });
      expect(deniedApply.isError).toBe(true);
      expect(JSON.stringify(deniedApply.content)).toContain("repository.clone");

      // Scoped writer is DENIED inspecting out-of-scope linked worktree, second-profile repo,
      // and the symlinked repo under allowedRoot pointing into outsideRoot.
      for (const [rId, wId] of [
        [repo.id, outsideWt.id],
        [privateRepo.id, privateWt.id],
        ["repo-escape", "wt-escape"]
      ]) {
        const denied = await writerClient.callTool({
          name: "pwrgit_app_sparse_checkout_inspect",
          arguments: { repoId: rId, worktreeId: wId }
        });
        expect(denied.isError).toBe(true);
      }

      // Scoped writer cannot apply without allowIgnoredRemoval: true when ignored files would be deleted.
      const missingIgnoredOptIn = await writerClient.callTool({
        name: "pwrgit_app_sparse_checkout_apply",
        arguments: {
          repoId: repo.id,
          worktreeId: allowedWt.id,
          action: { kind: "set_cones", directories: ["manifests/p/PwrDrvr"] },
          expectedFingerprint: planData.fingerprint,
          confirm: true,
          allowIgnoredRemoval: false
        }
      });
      expect(missingIgnoredOptIn.isError).toBe(true);
      expect(JSON.stringify(missingIgnoredOptIn.content)).toContain(
        "ignored_removal_confirmation_required"
      );
      expect(existsSync(join(linkedAllowed, "packages/core/.env"))).toBe(true);

      // Scoped writer applies with confirm: true, fingerprint, and allowIgnoredRemoval: true!
      const applied = await writerClient.callTool({
        name: "pwrgit_app_sparse_checkout_apply",
        arguments: {
          repoId: repo.id,
          worktreeId: allowedWt.id,
          action: { kind: "set_cones", directories: ["manifests/p/PwrDrvr"] },
          expectedFingerprint: planData.fingerprint,
          confirm: true,
          allowIgnoredRemoval: true
        }
      });
      expect(applied.isError, JSON.stringify(applied.content)).not.toBe(true);
      expect(applied.structuredContent).toMatchObject({
        worktreeId: allowedWt.id,
        status: {
          mode: "cone",
          cones: ["manifests/p/PwrDrvr"],
          worktreeConfigEnabled: true
        }
      });
      // Linked worktree narrowed; primary worktree and outside linked worktree are completely untouched!
      expect(existsSync(join(linkedAllowed, "manifests/p/PwrDrvr/pkg.yaml"))).toBe(true);
      expect(existsSync(join(linkedAllowed, "manifests/m/Mozilla/pkg.yaml"))).toBe(false);
      expect(existsSync(join(repoDir, "manifests/m/Mozilla/pkg.yaml"))).toBe(true);
      expect(existsSync(join(linkedOutside, "manifests/m/Mozilla/pkg.yaml"))).toBe(true);

      const primaryAfter = await writerClient.callTool({
        name: "pwrgit_app_sparse_checkout_inspect",
        arguments: { repoId: repo.id, worktreeId: primaryWt.id }
      });
      expect(primaryAfter.structuredContent).toMatchObject({ mode: "full" });

      // Plan restore full checkout on linkedAllowed.
      const restorePlan = await writerClient.callTool({
        name: "pwrgit_app_sparse_checkout_plan",
        arguments: {
          repoId: repo.id,
          worktreeId: allowedWt.id,
          action: { kind: "disable" }
        }
      });
      const restoreFp = (restorePlan.structuredContent as { fingerprint: string })
        .fingerprint;

      // Exercise in-lock `destination_changed` rejection: hold the worktree queue lock so
      // pre-dispatch authorization succeeds, then repoint the worktree row to another directory
      // inside allowedRoot before releasing the lock. Must surface `destination_changed`, not `handler_threw`.
      const alternateDir = join(allowedRoot, "alternate-dir");
      mkdirSync(alternateDir, { recursive: true });
      let releaseLock!: () => void;
      const lockEntered = new Promise<void>((resolve) => {
        void operations.run(allowedWt.id, async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseLock = done;
          });
        });
      });
      await lockEntered;

      const destChangedCall = writerClient.callTool({
        name: "pwrgit_app_sparse_checkout_apply",
        arguments: {
          repoId: repo.id,
          worktreeId: allowedWt.id,
          action: { kind: "disable" },
          expectedFingerprint: restoreFp,
          confirm: true
        }
      });
      // Wait briefly so the call passes pre-dispatch auth and queues on the worktree lock.
      await new Promise((r) => setTimeout(r, 40));
      db.prepare("UPDATE worktrees SET path = ? WHERE id = ?").run(
        alternateDir,
        allowedWt.id
      );
      releaseLock();
      const destChangedRes = await destChangedCall;
      expect(destChangedRes.isError).toBe(true);
      const destChangedText = JSON.stringify(destChangedRes.content);
      expect(destChangedText).toContain("destination_changed");
      expect(destChangedText).not.toContain("handler_threw");
      // Restore DB path before testing in-lock revocation.
      db.prepare("UPDATE worktrees SET path = ? WHERE id = ?").run(
        allowedWt.path,
        allowedWt.id
      );

      // Exercise in-lock session revocation: hold the worktree lock while apply passes pre-dispatch
      // authorization, then revoke the session before releasing the lock. Must surface `revoked_session`,
      // not `handler_threw`, and leave linkedAllowed in cone mode.
      let releaseRevokeLock!: () => void;
      const revokeLockEntered = new Promise<void>((resolve) => {
        void operations.run(allowedWt.id, async () => {
          resolve();
          await new Promise<void>((done) => {
            releaseRevokeLock = done;
          });
        });
      });
      await revokeLockEntered;

      const inLockRevokedCall = writerClient.callTool({
        name: "pwrgit_app_sparse_checkout_apply",
        arguments: {
          repoId: repo.id,
          worktreeId: allowedWt.id,
          action: { kind: "disable" },
          expectedFingerprint: restoreFp,
          confirm: true
        }
      });
      await new Promise((r) => setTimeout(r, 40));
      policy.revokeSession(writerGrant.session.id);
      releaseRevokeLock();
      const revokedApply = await inLockRevokedCall;
      expect(revokedApply.isError).toBe(true);
      const revokedText = JSON.stringify(revokedApply.content);
      expect(revokedText).toContain("revoked_session");
      expect(revokedText).not.toContain("handler_threw");
      expect(existsSync(join(linkedAllowed, "manifests/m/Mozilla/pkg.yaml"))).toBe(false);
    } finally {
      await readerClient.close();
      await writerClient.close();
      await readerServer.close();
      await writerServer.close();
      db.close();
    }
  });
});
