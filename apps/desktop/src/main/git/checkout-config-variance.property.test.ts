import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import {
  canConfigVaryAcrossWorktrees,
  parseGitConfigFile,
  parseScopedConfiguration
} from "./checkout-config-variance";

const dirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pwrgit-cfg-var-"));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe("checkout-config-variance", () => {
  it("property: identity-only conditional include trees never claim tracking config can vary", async () => {
    const safeSectionArb = fc.constantFrom("user", "commit", "gpg", "alias", "color", "diff");
    const safeKeyArb = fc.constantFrom("name", "email", "signingkey", "gpgsign", "format", "ui");
    const safeValArb = fc.stringMatching(/^[A-Za-z0-9@._ -]{1,24}$/);

    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.tuple(safeSectionArb, safeKeyArb, safeValArb), { minLength: 1, maxLength: 8 }),
        async (entries) => {
          const root = tempDir();
          const inc = join(root, "identity.conf");
          const lines = entries.map(([sec, key, val]) => `[${sec}]\n\t${key} = "${val}"\n`).join("");
          writeFileSync(inc, lines);
          const globalCfg = join(root, "gitconfig");
          const stdout =
            `global\0file:${globalCfg}\0includeif.gitdir:~/work/.path\n${inc}\0`;
          const parsed = parseScopedConfiguration(stdout);
          expect(parsed).not.toBeNull();
          expect(await canConfigVaryAcrossWorktrees(parsed!, root, { homeDir: root })).toBe(false);
        }
      ),
      { numRuns: 30 }
    );
  });

  it("property: any tracking/remote/layout key inside a conditional include tree fails closed (true)", async () => {
    const trackingKeyArb = fc.constantFrom(
      ["remote", "origin", "url", "https://example.test/repo.git"],
      ["remote", "origin", "fetch", "+refs/heads/*:refs/remotes/origin/*"],
      ["branch", "topic", "remote", "origin"],
      ["branch", "topic", "merge", "refs/heads/main"],
      ["url", "ssh://git@example.test/", "insteadOf", "https://example.test/"],
      ["core", null, "worktree", "/other/path"],
      ["extensions", null, "worktreeConfig", "true"]
    );

    await fc.assert(
      fc.asyncProperty(trackingKeyArb, fc.boolean(), async ([section, subsection, key, value], nested) => {
        const root = tempDir();
        const leaf = join(root, "leaf.conf");
        const header = subsection === null ? `[${section}]` : `[${section} "${subsection}"]`;
        writeFileSync(leaf, `${header}\n\t${key} = ${value}\n`);

        const top = join(root, "top.conf");
        if (nested) {
          writeFileSync(top, `[user]\n\temail = ok@example.test\n[include]\n\tpath = leaf.conf\n`);
        } else {
          writeFileSync(top, `${header}\n\t${key} = ${value}\n`);
        }

        const globalCfg = join(root, "gitconfig");
        const stdout = `global\0file:${globalCfg}\0includeif.onbranch:topic.path\n${top}\0`;
        const parsed = parseScopedConfiguration(stdout);
        expect(parsed).not.toBeNull();
        expect(await canConfigVaryAcrossWorktrees(parsed!, root, { homeDir: root })).toBe(true);
      }),
      { numRuns: 20 }
    );
  });

  it("handles include cycles, missing ENOENT targets, malformed config, and ~user fail-closed cases", async () => {
    const root = tempDir();
    const globalCfg = join(root, "gitconfig");

    // 1. Cyclic identity-only includes terminate cleanly and return false.
    const cycleA = join(root, "a.conf");
    const cycleB = join(root, "b.conf");
    writeFileSync(cycleA, `[user]\n\tname = A\n[include]\n\tpath = b.conf\n`);
    writeFileSync(cycleB, `[user]\n\temail = b@example.test\n[include]\n\tpath = a.conf\n`);
    const cycleCfg = parseScopedConfiguration(`global\0file:${globalCfg}\0includeif.gitdir:~/x/.path\n${cycleA}\0`)!;
    expect(await canConfigVaryAcrossWorktrees(cycleCfg, root, { homeDir: root })).toBe(false);

    // 2. Missing ENOENT include target is silently skipped by Git -> returns false.
    const missingCfg = parseScopedConfiguration(
      `global\0file:${globalCfg}\0includeif.gitdir:~/x/.path\n${join(root, "does-not-exist.conf")}\0`
    )!;
    expect(await canConfigVaryAcrossWorktrees(missingCfg, root, { homeDir: root })).toBe(false);

    // 3. Malformed syntax in conditional target fails closed -> returns true.
    const badFile = join(root, "bad.conf");
    writeFileSync(badFile, `[user\n\temail = broken\n`);
    const badCfg = parseScopedConfiguration(`global\0file:${globalCfg}\0includeif.gitdir:~/x/.path\n${badFile}\0`)!;
    expect(await canConfigVaryAcrossWorktrees(badCfg, root, { homeDir: root })).toBe(true);

    // 4. `~otheruser/...` include path fails closed -> returns true.
    const tildeUserCfg = parseScopedConfiguration(
      `global\0file:${globalCfg}\0includeif.gitdir:~/x/.path\n~otheruser/work.conf\0`
    )!;
    expect(await canConfigVaryAcrossWorktrees(tildeUserCfg, root, { homeDir: root })).toBe(true);

    // 5. Command-line includeIf origin fails closed -> returns true.
    const cmdOriginCfg = parseScopedConfiguration(
      `command\0command line:\0includeif.gitdir:~/x/.path\n${cycleA}\0`
    )!;
    expect(await canConfigVaryAcrossWorktrees(cmdOriginCfg, root, { homeDir: root })).toBe(true);

    // 6. parseGitConfigFile handles quotes, inline comments, line continuations, and valueless keys.
    const parsed = parseGitConfigFile(
      `\uFEFF# leading comment\n[user] ; inline\n\tname = "Ada \\"Lovelace\\"" # trailing\n\tmulti = hello \\\nworld\n[commit]\n\tgpgsign\n`
    );
    expect(parsed).toEqual([
      { section: "user", key: "name", value: 'Ada "Lovelace"' },
      { section: "user", key: "multi", value: "hello world" },
      { section: "commit", key: "gpgsign", value: null }
    ]);
  });

  it("property: redundant slashes after tilde (~//, ~///, ~\\/) resolve inside home and never fail open", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("~//", "~///", "~\\/", "~/\\"),
        async (prefix) => {
          const root = tempDir();
          writeFileSync(
            join(root, "override.conf"),
            `[remote "origin"]\n\turl = https://override.example/repo.git\n`
          );
          const globalCfg = join(root, "gitconfig");
          const stdout = `global\0file:${globalCfg}\0includeif.gitdir:~/linked/.path\n${prefix}override.conf\0`;
          const parsed = parseScopedConfiguration(stdout);
          expect(parsed).not.toBeNull();
          expect(await canConfigVaryAcrossWorktrees(parsed!, root, { homeDir: root })).toBe(true);
        }
      ),
      { numRuns: 10 }
    );
  });

  it("local extensions.worktreeConfig=true still fails closed even if command scope overrides it to false", async () => {
    const root = tempDir();
    const stdout =
      `local\0file:${join(root, ".git", "config")}\0extensions.worktreeconfig\ntrue\0` +
      `command\0command line:\0extensions.worktreeconfig\nfalse\0`;
    const parsed = parseScopedConfiguration(stdout);
    expect(parsed).not.toBeNull();
    expect(await canConfigVaryAcrossWorktrees(parsed!, root, { homeDir: root })).toBe(true);
  });
});
