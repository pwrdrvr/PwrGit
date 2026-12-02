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

    // Symlink inside allowedRoot pointing outside should be blocked by canonical path check.
    const escapeLink = join(allowedRoot, "escape-link");
    symlinkSync(outsideRoot, escapeLink, "dir");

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

    const workRepos = indexer.listRepos(firstProfile.id);
    const repo = workRepos[0]!;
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
    const appBackend = createAppBackend(db, profiles, indexer, bus);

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

      // Scoped writer is DENIED inspecting out-of-scope linked worktree AND second-profile repo.
      for (const [rId, wId] of [
        [repo.id, outsideWt.id],
        [privateRepo.id, privateWt.id]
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

      // Plan and apply restore full checkout on linkedAllowed.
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

      // Revoking writer session blocks apply immediately!
      policy.revokeSession(writerGrant.session.id);
      const revokedApply = await writerClient.callTool({
        name: "pwrgit_app_sparse_checkout_apply",
        arguments: {
          repoId: repo.id,
          worktreeId: allowedWt.id,
          action: { kind: "disable" },
          expectedFingerprint: restoreFp,
          confirm: true
        }
      });
      expect(revokedApply.isError).toBe(true);
      expect(JSON.stringify(revokedApply.content)).toContain("revoked");
    } finally {
      await readerClient.close();
      await writerClient.close();
      await readerServer.close();
      await writerServer.close();
      db.close();
    }
  });
});
